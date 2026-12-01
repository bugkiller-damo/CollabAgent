import { describe, expect, it, vi } from "vitest";
import { readClaudeInitSnapshot } from "../src/claude-init-snapshot.js";

/**
 * Phase 0：Claude runtime driver 适配器单测。
 *
 * - createClaudeEventNormalizer：Claude stream-json → AgentRuntimeEvent
 *   （块顺序 / session 映射 / tool_result 文本化 / 累计成本→本回合增量）。
 * - createClaudeRuntimeDriver：persistent 返回真实 PersistentClaude 实例、
 *   oneshot 包装 claudePrint 为 AgentRuntimeSession，两路共享 normalizer 状态。
 *
 * PersistentClaude / claudePrint 用 vi.mock 换成可控假实现（不启真实 claude）。
 */

const { FakePersistentClaude, claudePrintMock, claudePrintImpl } = vi.hoisted(() => {
  class FakePersistentClaude {
    static instances: FakePersistentClaude[] = [];
    static reset(): void {
      FakePersistentClaude.instances = [];
    }
    opts: any;
    sent: string[] = [];
    resolvedControls: Array<{ id: string; decision: unknown }> = [];
    dismissedMessages: Array<string | undefined> = [];
    nextOutcome: { cancelled?: boolean } = {};
    alive = true;
    stopped = false;
    constructor(opts: unknown) {
      this.opts = opts;
      FakePersistentClaude.instances.push(this);
    }
    send(text: string): Promise<void> {
      return this.sendTurn(text).then(() => undefined);
    }
    sendTurn(text: string): Promise<{ cancelled?: boolean }> {
      this.sent.push(text);
      return Promise.resolve(this.nextOutcome);
    }
    resolveControl(id: string, decision: unknown): boolean {
      this.resolvedControls.push({ id, decision });
      this.opts.onControlCleared?.(id, "resolved");
      return true;
    }
    dismissControls(msg?: string): boolean {
      this.dismissedMessages.push(msg);
      return true;
    }
    cancelTurn(): Promise<"cancelled" | "killed" | "idle"> {
      return Promise.resolve("cancelled");
    }
    /** 测试辅助：模拟一条原始 stream-json 事件到达 */
    emit(ev: unknown, meta?: { turnCancelled?: boolean }): void {
      this.opts.onStreamEvent?.(ev, meta);
    }
    /** 测试辅助：模拟收到一条 CLI `control_request` */
    emitControl(req: unknown): void {
      this.opts.onControlRequest?.(req);
    }
    stop(): void {
      this.stopped = true;
      this.alive = false;
    }
  }
  const claudePrintImpl = async (...args: unknown[]) => {
    const onStreamEvent = args[5];
    if (typeof onStreamEvent === "function") {
      (onStreamEvent as (ev: unknown) => void)({
        type: "result",
        subtype: "success",
        total_cost_usd: 0.02,
        duration_ms: 7,
        num_turns: 1,
      });
    }
    return { reply: "ok", sessionId: "sess-print-1" };
  };
  const claudePrintMock = vi.fn(claudePrintImpl);
  return { FakePersistentClaude, claudePrintMock, claudePrintImpl };
});

vi.mock("../src/drivers/persistent-claude.js", () => ({ PersistentClaude: FakePersistentClaude }));
vi.mock("../src/claude-print.js", () => ({ claudePrint: claudePrintMock }));

import {
  createClaudeEventNormalizer,
  createClaudeRuntimeDriver,
  formatClaudeControlPrompt,
  mapSarpDecisionToClaudeControl,
} from "../src/drivers/claude-runtime.js";

const openOpts = (overrides: Record<string, unknown> = {}) => ({
  agentName: "alice",
  mode: "persistent" as const,
  cwd: "D:/tmp",
  env: {},
  onEvent: vi.fn(),
  ...overrides,
});

/** Phase 2：send() 契约是 AgentTurnRequest；Claude 只消费 prompt 字段 */
const req = (prompt: string) => ({
  turnId: "turn-test",
  conversationId: "slock:v1:id-alice:channel:general",
  attempt: 1,
  prompt,
  source: { kind: "message" as const },
});

describe("createClaudeEventNormalizer", () => {
  it("system 事件 → session（保留 subtype/sessionRef/model）", () => {
    const n = createClaudeEventNormalizer();
    const out = n.normalize("alice", { type: "system", subtype: "init", session_id: "s1", model: "claude-x" });
    expect(out).toEqual([{ type: "session", subtype: "init", sessionRef: "s1", model: "claude-x" }]);
  });

  it("assistant 消息按块原序拆成 text / thinking / tool.start", () => {
    const n = createClaudeEventNormalizer();
    const out = n.normalize("alice", {
      type: "assistant",
      message: {
        id: "msg-1",
        content: [
          { type: "thinking", thinking: "想一下" },
          { type: "text", text: "你好" },
          { type: "tool_use", id: "tu-1", name: "Read", input: { file_path: "a.ts" } },
          { type: "text", text: "读完再说" },
        ],
      },
    });
    expect(out.map((e) => e.type)).toEqual(["thinking", "text", "tool.start", "text"]);
    expect(out.every((e) => e.turnId === "msg-1")).toBe(true);
    const toolStart = out[2]!;
    if (toolStart.type !== "tool.start") throw new Error("unreachable");
    expect(toolStart.toolName).toBe("Read");
    expect(toolStart.toolUseId).toBe("tu-1");
    expect(toolStart.input).toEqual({ file_path: "a.ts" });
  });

  it("user 消息的 tool_result → tool.end（字符串原样透传）", () => {
    const n = createClaudeEventNormalizer();
    const out = n.normalize("alice", {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "tu-1", content: "file contents" }] },
    });
    expect(out).toEqual([{ type: "tool.end", toolUseId: "tu-1", output: "file contents" }]);
  });

  it("tool_result 的块数组 content 按 text 拼接（blockText 语义保持）", () => {
    const n = createClaudeEventNormalizer();
    const out = n.normalize("alice", {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu-2",
            content: [
              { type: "text", text: "line1" },
              { type: "text", text: "line2" },
            ],
          },
        ],
      },
    });
    expect(out[0]).toMatchObject({ type: "tool.end", toolUseId: "tu-2", output: "line1\nline2" });
  });

  it("tool_result 的非字符串非数组 content 走 JSON 序列化", () => {
    const n = createClaudeEventNormalizer();
    const out = n.normalize("alice", {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "tu-3", content: { code: 42 } }] },
    });
    expect(out[0]).toMatchObject({ type: "tool.end", output: '{"code":42}' });
  });

  it("result → 恰好一条 turn.end；subtype 非 success 归一为 error 并保留原 subtype", () => {
    const n = createClaudeEventNormalizer();
    const ok = n.normalize("alice", {
      type: "result",
      subtype: "success",
      total_cost_usd: 0.01,
      duration_ms: 2300,
      num_turns: 2,
      result: "done",
    });
    expect(ok).toHaveLength(1);
    expect(ok[0]).toMatchObject({
      type: "turn.end",
      status: "success",
      subtype: "success",
      result: "done",
      usage: { costUsd: 0.01, durationMs: 2300, numTurns: 2 },
    });

    const bad = n.normalize("alice", { type: "result", subtype: "error_max_turns", result: "boom" });
    expect(bad[0]).toMatchObject({ type: "turn.end", status: "error", subtype: "error_max_turns", result: "boom" });
  });

  it("数值字段接受数字字符串；缺失/非法 → null", () => {
    const n = createClaudeEventNormalizer();
    const out = n.normalize("alice", {
      type: "result",
      subtype: "success",
      total_cost_usd: "0.5",
      duration_ms: "abc",
      // num_turns 缺省
    });
    const usage = out[0]!.type === "turn.end" ? out[0]!.usage : null;
    expect(usage).toEqual({ costUsd: 0.5, durationMs: null, numTurns: null });
  });

  it("会话累计成本换算本回合增量：0.05 → 0.12 记 0.05 → 0.07", () => {
    const n = createClaudeEventNormalizer();
    const first = n.normalize("alice", { type: "result", subtype: "success", total_cost_usd: 0.05 });
    const second = n.normalize("alice", { type: "result", subtype: "success", total_cost_usd: 0.12 });
    const u = (e: (typeof first)[number]) => (e.type === "turn.end" ? e.usage.costUsd : null);
    expect(u(first[0]!)).toBeCloseTo(0.05, 10);
    expect(u(second[0]!)).toBeCloseTo(0.07, 10);
  });

  it("forget 清基线：下一条累计按原值记（新进程首条）", () => {
    const n = createClaudeEventNormalizer();
    n.normalize("alice", { type: "result", subtype: "success", total_cost_usd: 0.05 });
    n.forget("alice");
    const out = n.normalize("alice", { type: "result", subtype: "success", total_cost_usd: 0.08 });
    const usage = out[0]!.type === "turn.end" ? out[0]!.usage.costUsd : null;
    // forget 后按「首条累计」记 0.08；若基线没清则是 0.08 − 0.05 = 0.03。
    expect(usage).toBeCloseTo(0.08, 10);
  });

  it("未知/旁路事件 → 空数组", () => {
    const n = createClaudeEventNormalizer();
    expect(n.normalize("alice", null as never)).toEqual([]);
    expect(n.normalize("alice", { type: "assistant", message: { content: "not-array" } })).toEqual([]);
  });
});

describe("createClaudeRuntimeDriver", () => {
  it("身份：driverId=claude-stream，runtimeIds=[claude]", () => {
    const driver = createClaudeRuntimeDriver();
    expect(driver.driverId).toBe("claude-stream");
    expect(driver.runtimeIds).toEqual(["claude"]);
  });

  it("persistent：返回真实 PersistentClaude 实例，resumeSessionRef→resumeSessionId，回调透传", () => {
    FakePersistentClaude.reset();
    const driver = createClaudeRuntimeDriver();
    const onResumeFailed = vi.fn();
    const onExit = vi.fn();
    const session = driver.openSession(
      openOpts({
        systemPromptFile: "prompt.md",
        label: "@alice",
        model: "haiku",
        resumeSessionRef: "sess-old",
        onResumeFailed,
        onExit,
      }),
    );

    expect(FakePersistentClaude.instances).toHaveLength(1);
    const inst = FakePersistentClaude.instances[0]!;
    expect(session).toBe(inst);
    expect(inst.opts.cwd).toBe("D:/tmp");
    expect(inst.opts.systemPromptFile).toBe("prompt.md");
    expect(inst.opts.label).toBe("@alice");
    expect(inst.opts.model).toBe("haiku");
    expect(inst.opts.resumeSessionId).toBe("sess-old");
    expect(inst.opts.onResumeFailed).toBe(onResumeFailed);
    expect(inst.opts.onExit).toBe(onExit);
    expect(session.alive).toBe(true);
  });

  it("persistent：原始 stream-json 事件经 normalizer 进 onEvent", () => {
    FakePersistentClaude.reset();
    const driver = createClaudeRuntimeDriver();
    const onEvent = vi.fn();
    driver.openSession(openOpts({ onEvent }));
    const inst = FakePersistentClaude.instances[0]!;

    inst.emit({ type: "system", subtype: "init", session_id: "s9", model: "m" });
    inst.emit({
      type: "result",
      subtype: "success",
      total_cost_usd: 0.03,
      duration_ms: 5,
      num_turns: 1,
    });

    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(onEvent.mock.calls[0]![0]).toEqual({ type: "session", subtype: "init", sessionRef: "s9", model: "m" });
    expect(onEvent.mock.calls[1]![0]).toMatchObject({
      type: "turn.end",
      status: "success",
      usage: { costUsd: 0.03, durationMs: 5, numTurns: 1 },
    });
  });

  it("oneshot：send 包装 claudePrint（原有位参数序），返回 { sessionRef }", async () => {
    claudePrintMock.mockReset().mockImplementation(claudePrintImpl);
    const driver = createClaudeRuntimeDriver();
    const onEvent = vi.fn();
    const session = driver.openSession(
      openOpts({
        mode: "oneshot",
        systemPromptFile: "p.md",
        env: { A: "1" },
        model: "sonnet",
        resumeSessionRef: "sess-prev",
        onEvent,
      }),
    );
    expect(session.alive).toBe(true);

    const result = await session.send({
      turnId: "turn-t1",
      conversationId: "slock:v1:id-alice:channel:general",
      attempt: 1,
      prompt: "hello",
      source: { kind: "message" },
    });
    expect(result).toEqual({ sessionRef: "sess-print-1" });
    expect(claudePrintMock).toHaveBeenCalledTimes(1);
    const [prompt, sid, promptFile, env, cwd, cb, model] = claudePrintMock.mock.calls[0]!;
    expect(prompt).toBe("hello");
    expect(sid).toBe("sess-prev");
    expect(promptFile).toBe("p.md");
    expect(env).toEqual({ A: "1" });
    expect(cwd).toBe("D:/tmp");
    expect(typeof cb).toBe("function");
    expect(model).toBe("sonnet");
    // 事件回调同样走 normalizer → onEvent
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "turn.end",
        status: "success",
        usage: expect.objectContaining({ costUsd: 0.02 }),
      }),
    );
    // 回合结束后会话即终结（one-shot 进程短命随 send 结束）
    expect(session.alive).toBe(false);
  });

  it("oneshot：claudePrint 无 sessionId 时返回 {}；send 后拒二次 send；stop() 幂等", async () => {
    claudePrintMock.mockReset().mockResolvedValue({ reply: "ok" });
    const driver = createClaudeRuntimeDriver();
    const session = driver.openSession(openOpts({ mode: "oneshot" }));
    const result = await session.send(req("hi"));
    expect(result).toEqual({});
    expect(session.alive).toBe(false);
    // 已完成的会话不能再起第二个 claudePrint 进程
    await expect(session.send(req("again"))).rejects.toThrow("runtime session stopped");
    expect(claudePrintMock).toHaveBeenCalledTimes(1);
    session.stop();
    session.stop();
    expect(session.alive).toBe(false);
  });

  it("oneshot：send 前 stop() 拒投且不 spawn 进程", async () => {
    claudePrintMock.mockReset().mockImplementation(claudePrintImpl);
    const driver = createClaudeRuntimeDriver();
    const session = driver.openSession(openOpts({ mode: "oneshot" }));
    session.stop();
    expect(session.alive).toBe(false);
    await expect(session.send(req("hi"))).rejects.toThrow("runtime session stopped");
    expect(claudePrintMock).not.toHaveBeenCalled();
  });

  it("persistent 与 oneshot 共享 normalizer 状态；forgetAgent 清基线", async () => {
    FakePersistentClaude.reset();
    claudePrintMock.mockReset().mockImplementation(claudePrintImpl);
    const driver = createClaudeRuntimeDriver();

    // persistent 回合记 0.03
    const onEventP = vi.fn();
    driver.openSession(openOpts({ onEvent: onEventP }));
    FakePersistentClaude.instances[0]!.emit({ type: "result", subtype: "success", total_cost_usd: 0.03 });

    // 同一 driver 的 oneshot 回合：claudePrint 报累计 0.02 < 基线 → 回退按原值记
    const onEventO = vi.fn();
    const os = driver.openSession(openOpts({ mode: "oneshot", onEvent: onEventO }));
    await os.send(req("x"));
    expect(onEventO).toHaveBeenCalledWith(
      expect.objectContaining({ type: "turn.end", usage: expect.objectContaining({ costUsd: 0.02 }) }),
    );

    // forgetAgent 后下一条累计按首条处理
    driver.forgetAgent("alice");
    FakePersistentClaude.instances[0]!.emit({ type: "result", subtype: "success", total_cost_usd: 0.04 });
    const last = onEventP.mock.calls.at(-1)![0];
    expect(last).toMatchObject({ type: "turn.end", usage: { costUsd: 0.04 } });
  });

  it("P0-1：permissionMode 透传——persistent 进 PersistentClaude opts，oneshot 作 claudePrint 尾参", async () => {
    FakePersistentClaude.reset();
    const driver = createClaudeRuntimeDriver();
    driver.openSession(openOpts({ permissionMode: "full" }));
    expect(FakePersistentClaude.instances).toHaveLength(1);
    expect(FakePersistentClaude.instances[0]!.opts.permissionMode).toBe("full");

    claudePrintMock.mockReset().mockImplementation(claudePrintImpl);
    const session = driver.openSession(openOpts({ mode: "oneshot", permissionMode: "full", onEvent: vi.fn() }));
    await session.send(req("hi"));
    expect(claudePrintMock).toHaveBeenCalledTimes(1);
    // 尾参序：(prompt, sessionId, promptFile, env, cwd, cb, model, permissionMode)
    expect(claudePrintMock.mock.calls[0]![7]).toBe("full");
  });

  it("P0-3：mcpConfigFile/addDirs/effort 透传——persistent 进 opts，oneshot 作 claudePrint 尾参", async () => {
    FakePersistentClaude.reset();
    const driver = createClaudeRuntimeDriver();
    driver.openSession(openOpts({ mcpConfigFile: "/mcp/a.json", addDirs: ["/d1"], effort: "xhigh" }));
    const inst = FakePersistentClaude.instances[0]!;
    expect(inst.opts.mcpConfigFile).toBe("/mcp/a.json");
    expect(inst.opts.addDirs).toEqual(["/d1"]);
    expect(inst.opts.effort).toBe("xhigh");

    claudePrintMock.mockReset().mockImplementation(claudePrintImpl);
    const session = driver.openSession(
      openOpts({ mode: "oneshot", mcpConfigFile: "/mcp/a.json", addDirs: ["/d1"], effort: "max", onEvent: vi.fn() }),
    );
    await session.send(req("hi"));
    // 尾参序续：…, permissionMode, mcpConfigFile, addDirs, effort
    expect(claudePrintMock.mock.calls[0]![8]).toBe("/mcp/a.json");
    expect(claudePrintMock.mock.calls[0]![9]).toEqual(["/d1"]);
    expect(claudePrintMock.mock.calls[0]![10]).toBe("max");
  });

  it("P0-2：normalizer 在 turnCancelled=true 时将 error_during_execution 映射为 status='cancelled'", () => {
    const n = createClaudeEventNormalizer();
    const cancelled = n.normalize(
      "alice",
      { type: "result", subtype: "error_during_execution", is_error: true, total_cost_usd: 0.01 },
      { turnCancelled: true },
    );
    expect(cancelled[0]).toMatchObject({ type: "turn.end", status: "cancelled", subtype: "error_during_execution" });

    const normalErr = n.normalize("alice", {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      total_cost_usd: 0.02,
    });
    expect(normalErr[0]).toMatchObject({ type: "turn.end", status: "error" });
  });

  it("P0-2：formatClaudeControlPrompt & mapSarpDecisionToClaudeControl 覆盖常规工具与 AskUserQuestion", () => {
    const writeReq = {
      requestId: "r-w",
      subtype: "can_use_tool",
      toolName: "Write",
      displayName: "Write",
      description: "out.txt",
      input: { file_path: "/ws/out.txt", content: "hi" },
      raw: {},
    };
    const wp = formatClaudeControlPrompt(writeReq);
    expect(wp.prompt).toContain("Write（out.txt）");
    expect(wp.options.decisions).toEqual(["approve", "reject"]);
    expect(mapSarpDecisionToClaudeControl(writeReq, { type: "approve" })).toEqual({
      behavior: "allow",
      updatedInput: { file_path: "/ws/out.txt", content: "hi" },
    });
    expect(mapSarpDecisionToClaudeControl(writeReq, { type: "reject", message: "不写" })).toEqual({
      behavior: "deny",
      message: "不写",
    });

    const askReq = {
      requestId: "r-q",
      subtype: "can_use_tool",
      toolName: "AskUserQuestion",
      input: {
        questions: [
          {
            question: "Which env?",
            options: [
              { label: "Staging", description: "staging" },
              { label: "Prod", description: "prod" },
            ],
          },
        ],
      },
      raw: {},
    };
    const ap = formatClaudeControlPrompt(askReq);
    expect(ap.options.decisions).toEqual(["respond", "reject"]);
    expect(ap.prompt).toContain("Which env?");
    expect(ap.prompt).toContain("1) Staging");
    // 输序号 "2" 精确命中第 2 个选项 label
    expect(mapSarpDecisionToClaudeControl(askReq, { type: "respond", message: "2" })).toEqual({
      behavior: "allow",
      updatedInput: { ...askReq.input, answers: { "Which env?": "Prod" } },
    });
    // 输自由文本原样带入 answers
    expect(mapSarpDecisionToClaudeControl(askReq, { type: "respond", message: "Canary" })).toEqual({
      behavior: "allow",
      updatedInput: { ...askReq.input, answers: { "Which env?": "Canary" } },
    });
  });

  it("P0-2：openSession live interrupt 往返 + send cancelled 返回 { status: 'cancelled' }", async () => {
    FakePersistentClaude.reset();
    const driver = createClaudeRuntimeDriver();
    const onLiveInterrupt = vi.fn();
    const onLiveInterruptCleared = vi.fn();
    const session = driver.openSession(openOpts({ permissionMode: "host", onLiveInterrupt, onLiveInterruptCleared }));
    const inst = FakePersistentClaude.instances[0]!;

    // 模拟挂起一轮 send 并在途中收到 control_request
    let releaseTurn!: (v: { cancelled?: boolean }) => void;
    vi.spyOn(inst, "sendTurn").mockImplementationOnce(
      () =>
        new Promise((res) => {
          releaseTurn = res;
        }),
    );
    const turnP = session.send({
      turnId: "t1",
      conversationId: "conv-1",
      attempt: 1,
      prompt: "do it",
      source: { kind: "message", channel: "general", threadId: "th-1" },
    });

    expect(session.getActiveTurnContext?.()).toEqual({
      conversationId: "conv-1",
      channel: "general",
      threadId: "th-1",
      kind: "message",
    });

    inst.emitControl({
      requestId: "ctrl-1",
      subtype: "can_use_tool",
      toolName: "Write",
      description: "x.txt",
      input: { file_path: "x.txt" },
      raw: {},
    });
    expect(onLiveInterrupt).toHaveBeenCalledTimes(1);
    expect(onLiveInterrupt.mock.calls[0]![0]).toMatchObject({
      interruptId: "ctrl-1",
      options: { decisions: ["approve", "reject"] },
    });

    expect(session.resolveLiveInterrupt?.("ctrl-1", { type: "approve" })).toBe(true);
    expect(inst.resolvedControls[0]).toEqual({
      id: "ctrl-1",
      decision: { behavior: "allow", updatedInput: { file_path: "x.txt" } },
    });
    expect(onLiveInterruptCleared).toHaveBeenCalledWith("ctrl-1");

    releaseTurn({ cancelled: true });
    await expect(turnP).resolves.toEqual({ status: "cancelled" });
    expect(session.getActiveTurnContext?.()).toBeNull();
  });

  it("P1-5：request.imageBlocks 存在时组装 content 块数组送入 PersistentClaude；缺省保持纯文本", async () => {
    FakePersistentClaude.reset();
    const driver = createClaudeRuntimeDriver();
    const session = driver.openSession(openOpts());
    const inst = FakePersistentClaude.instances[0]!;

    await session.send(req("plain text"));
    expect(inst.sent[0]).toBe("plain text");

    await session.send({
      ...req("describe image"),
      imageBlocks: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }],
    });
    expect(inst.sent[1]).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
      { type: "text", text: "describe image" },
    ]);
  });

  it("P1-8：init 元数据落盘快照 + permission_denials / compact_boundary / tool_progress / api_retry / rate_limit / hook 归一化", () => {
    const n = createClaudeEventNormalizer();

    // 1. init 全字段落盘快照并附带 metadata
    const initEvs = n.normalize("obs-agent", {
      type: "system",
      subtype: "init",
      session_id: "sess-obs-1",
      model: "claude-sonnet-4-6",
      cwd: "D:/repo",
      claude_code_version: "2.1.333",
      permissionMode: "default",
      apiKeySource: "ANTHROPIC_API_KEY",
      tools: ["Read", "Write", "Bash"],
      mcp_servers: [
        { name: "slock", status: "connected", source: "dynamic" },
        { name: "figma", status: "failed" },
      ],
      slash_commands: ["compact", "clear"],
      skills: ["tdd"],
      agents: ["Explore"],
    });
    expect(initEvs).toEqual([
      {
        type: "session",
        subtype: "init",
        sessionRef: "sess-obs-1",
        model: "claude-sonnet-4-6",
        metadata: {
          permissionMode: "default",
          apiKeySource: "ANTHROPIC_API_KEY",
          toolCount: 3,
          mcpConnected: 1,
          mcpTotal: 2,
          slashCommandCount: 2,
        },
      },
    ]);
    const snap = readClaudeInitSnapshot("obs-agent");
    expect(snap).toMatchObject({
      agentName: "obs-agent",
      sessionId: "sess-obs-1",
      version: "2.1.333",
      permissionMode: "default",
      apiKeySource: "ANTHROPIC_API_KEY",
      tools: ["Read", "Write", "Bash"],
      mcpServers: [
        { name: "slock", status: "connected", source: "dynamic" },
        { name: "figma", status: "failed" },
      ],
      slashCommands: ["compact", "clear"],
      skills: ["tdd"],
      agents: ["Explore"],
    });

    // 2. compact_boundary / permission_denied / api_retry / hook_response
    expect(
      n.normalize("obs-agent", {
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: { trigger: "manual", pre_tokens: 18400 },
      }),
    ).toEqual([{ type: "progress", message: "🗜️ 上下文已压缩（trigger=manual, pre_tokens=18400）" }]);

    expect(
      n.normalize("obs-agent", {
        type: "system",
        subtype: "permission_denied",
        tool_name: "Write",
        decision_reason: "not in allowedTools",
      }),
    ).toEqual([{ type: "warning", code: "permission_denied", message: "工具权限被拒：Write（not in allowedTools）" }]);

    expect(
      n.normalize("obs-agent", {
        type: "system",
        subtype: "api_retry",
        attempt: 2,
        max_retries: 10,
        error_status: 429,
        retry_delay_ms: 1500,
      }),
    ).toEqual([
      { type: "warning", code: "api_retry", message: "上游 API 重试（第 2/10 次，HTTP 429，1500ms 后重试）" },
    ]);

    expect(
      n.normalize("obs-agent", {
        type: "system",
        subtype: "hook_response",
        hook_event: "PreToolUse",
        hook_name: "GateGuard",
        outcome: "blocked",
        stderr: "rm -rf forbidden",
      }),
    ).toEqual([
      { type: "warning", code: "hook_blocked", message: "Hook PreToolUse:GateGuard (blocked) — rm -rf forbidden" },
    ]);

    // 3. tool_progress & rate_limit_event
    expect(n.normalize("obs-agent", { type: "tool_progress", tool_name: "Bash", elapsed_time_seconds: 30.2 })).toEqual([
      { type: "progress", message: "⏳ Bash 执行中（已耗时 30s）" },
    ]);
    expect(n.normalize("obs-agent", { type: "rate_limit_event", rate_limit_info: { status: "allowed" } })).toEqual([]);
    expect(
      n.normalize("obs-agent", {
        type: "rate_limit_event",
        rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour" },
      }),
    ).toEqual([{ type: "warning", code: "rate_limit", message: "上游限流提示（status=allowed_warning, five_hour）" }]);

    // 4. result.permission_denials → warning 在 turn.end 之前
    const resEvs = n.normalize("obs-agent", {
      type: "result",
      subtype: "success",
      total_cost_usd: 0.02,
      permission_denials: [
        { tool_name: "Write", tool_use_id: "tu1" },
        { tool_name: "Bash", tool_use_id: "tu2" },
        { tool_name: "Write", tool_use_id: "tu3" },
      ],
    });
    expect(resEvs).toHaveLength(2);
    expect(resEvs[0]).toEqual({
      type: "warning",
      code: "permission_denials",
      message: "本回合有 3 次工具调用被权限拦截：Write, Bash",
    });
    expect(resEvs[1]).toMatchObject({ type: "turn.end", status: "success" });

    // 5. P1-7：后台任务启停系统事件归一化为 progress
    expect(
      n.normalize("obs-agent", {
        type: "system",
        subtype: "task_started",
        task_id: "bg-1",
        description: "build project",
      }),
    ).toEqual([{ type: "progress", message: "🚀 后台任务已启动：build project" }]);
    expect(
      n.normalize("obs-agent", {
        type: "system",
        subtype: "task_notification",
        task_id: "bg-1",
        status: "completed",
        summary: "build succeeded",
      }),
    ).toEqual([{ type: "progress", message: "🔔 后台任务结束（completed）：build succeeded" }]);
  });
});
