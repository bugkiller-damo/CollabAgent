import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
import { discoverClaudeMcpServerNames } from "../src/claude-user-mcp.js";
import { PersistentClaude, type PersistentClaudeOpts } from "../src/drivers/persistent-claude.js";

/**
 * PersistentClaude 回合级语义（以 src/drivers/persistent-claude.ts 实现为准）：
 * - send() 返回回合级 Promise：stream-json `result` 事件 → resolve；
 * - 进程 mid-turn 退出（含沉默超时 kill）→ reject（供 A1 队列重试）；
 * - stop() 拒绝活跃回合 + 全部排队消息；
 * - 每实例串行：一回合结束再发下一条。
 *
 * spawn 全 mock，不需要真 Claude CLI；用真实短延时计时器（同 dispatch-queue 测试风格）。
 */

class FakeProc extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = { write: vi.fn() };
  kill = vi.fn(); // 真实 kill 后 exit 异步到达——测试里由用例显式 emit("exit")
}

const spawnMock = vi.mocked(spawn);
let procs: FakeProc[];
let drivers: PersistentClaude[];

const flush = (ms = 30) => new Promise((r) => setTimeout(r, ms));

const makeDriver = (overrides: Partial<PersistentClaudeOpts> = {}) => {
  const d = new PersistentClaude({
    cwd: "D:\\tmp",
    env: {},
    label: "T",
    turnTimeoutMs: 5000, // 默认给足，避免误触发沉默超时；超时用例会显式覆盖
    startupDelayMs: 1,
    ...overrides,
  });
  drivers.push(d);
  return d;
};

const lastProc = () => procs[procs.length - 1]!;

const emitLine = (proc: FakeProc, ev: unknown) => {
  proc.stdout.emit("data", `${JSON.stringify(ev)}\n`);
};

/** spawn 第 0/1 参拼成可检索文本：shell 模式下 [0] 是整行命令；非 shell 下 [0]=bin、[1]=args 数组。 */
const spawnArgvText = (callIdx = 0): string => {
  const c = spawnMock.mock.calls[callIdx]!;
  return [String(c[0]), ...(Array.isArray(c[1]) ? c[1].map(String) : [])].join(" ");
};

/** P1.12：cleanup 必须卸掉我们挂的 4 个监听，避免 kill/超时后闭包堆积。 */
const expectDetached = (proc: FakeProc): void => {
  expect(proc.listenerCount("exit")).toBe(0);
  expect(proc.listenerCount("error")).toBe(0);
  expect(proc.stdout.listenerCount("data")).toBe(0);
  expect(proc.stderr.listenerCount("data")).toBe(0);
};

describe("PersistentClaude", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    procs = [];
    drivers = [];
    spawnMock.mockReset();
    spawnMock.mockImplementation(() => {
      const p = new FakeProc();
      procs.push(p);
      return p as never;
    });
  });

  afterEach(() => {
    for (const d of drivers) d.stop();
    vi.restoreAllMocks();
  });

  it("result 事件 resolve 回合 Promise；stdin 收到 stream-json user 帧", async () => {
    const d = makeDriver();
    const p1 = d.send("m1");
    await flush(20);
    expect(procs).toHaveLength(1);
    expect(lastProc().stdin.write).toHaveBeenCalledTimes(1);
    const payload = String(lastProc().stdin.write.mock.calls[0]![0]);
    expect(JSON.parse(payload)).toEqual({ type: "user", message: { role: "user", content: "m1" } });

    emitLine(lastProc(), { type: "assistant", message: { content: [] } }); // 回合中事件
    emitLine(lastProc(), { type: "result" });
    await expect(p1).resolves.toBeUndefined();
    d.stop();
  });

  it("串行：上一回合未 result，下一条不写 stdin；result 后自动排空", async () => {
    const d = makeDriver();
    const p1 = d.send("m1");
    const p2 = d.send("m2");
    await flush(20);
    expect(lastProc().stdin.write).toHaveBeenCalledTimes(1); // 只有 m1

    emitLine(lastProc(), { type: "result" }); // m1 完结 → m2 写出
    await expect(p1).resolves.toBeUndefined();
    await flush(5);
    expect(lastProc().stdin.write).toHaveBeenCalledTimes(2);

    emitLine(lastProc(), { type: "result" });
    await expect(p2).resolves.toBeUndefined();
    d.stop();
  });

  it("进程 mid-turn 退出：回合 Promise reject 并触发 onExit", async () => {
    const onExit = vi.fn();
    const d = makeDriver({ onExit });
    const p1 = d.send("m1");
    await flush(20);
    lastProc().emit("exit", 1);
    await expect(p1).rejects.toThrow(/mid-turn/);
    expect(onExit).toHaveBeenCalledTimes(1);
    expectDetached(lastProc());
    d.stop();
  });

  it("沉默超时 kill：立即 reject 当前回合；后续消息换新进程继续排空", async () => {
    const d = makeDriver({ turnTimeoutMs: 80 });
    const p1 = d.send("m1");
    const p1Rejected = expect(p1).rejects.toThrow(/mid-turn/);
    await flush(20); // m1 in-flight，80ms 沉默计时启动
    await flush(100); // 超时 → settle + kill，不再等 exit
    expect(lastProc().kill).toHaveBeenCalledTimes(1);
    expectDetached(lastProc());
    await p1Rejected;

    // 后续消息应触发一次新 spawn（旧进程已死）
    const p2 = d.send("m2");
    await flush(30);
    expect(procs).toHaveLength(2);
    emitLine(lastProc(), { type: "result" });
    await expect(p2).resolves.toBeUndefined();
    d.stop();
  });

  it("P0.1：旧进程迟到的 exit/stdout 不得 reject/resolve 新回合，也不得触发 onExit", async () => {
    const onExit = vi.fn();
    const onStreamEvent = vi.fn();
    // 200ms 超时：给「杀旧 → 启新 → 灌迟到事件 → result」留出窗口，避免新回合自己超时
    const d = makeDriver({ turnTimeoutMs: 200, startupDelayMs: 1, onExit, onStreamEvent });
    const p1 = d.send("m1");
    const p2 = d.send("m2");
    const p1Rejected = expect(p1).rejects.toThrow(/silence-timeout|mid-turn/);
    await flush(20);
    const oldProc = lastProc();
    expect(procs).toHaveLength(1);

    await flush(220); // 沉默超时：settle m1、kill P1、pump 换 P2
    await p1Rejected;
    await flush(30); // 等 P2 spawn + startupDelay + 写出 m2
    expect(procs).toHaveLength(2);
    const newProc = lastProc();
    expect(newProc).not.toBe(oldProc);
    expect(newProc.stdin.write).toHaveBeenCalledTimes(1);

    // 旧进程迟到事件（真实 kill 后 exit/stdout 可能在新回合 in-flight 之后才到）
    oldProc.emit("exit", 143);
    emitLine(oldProc, { type: "result" });
    await flush(10);

    expect(onExit).not.toHaveBeenCalled();
    // 新回合必须仍可正常完结——若旧 exit 误 reject / 旧 result 误 resolve，这里会失败
    emitLine(newProc, { type: "result" });
    await expect(p2).resolves.toBeUndefined();
    expect(onStreamEvent).toHaveBeenCalled();
    d.stop();
  });

  it("P0.1：旧进程迟到 exit 发生在新进程 starting 窗口内，不得 cleanup 掉新进程", async () => {
    const onExit = vi.fn();
    const d = makeDriver({ turnTimeoutMs: 80, startupDelayMs: 80, onExit });
    const p1 = d.send("m1");
    const p2 = d.send("m2");
    const p1Rejected = expect(p1).rejects.toThrow(/mid-turn/);
    await flush(20);
    const oldProc = lastProc();

    await flush(100); // 超时 → pump → spawn P2，但 80ms startup 尚未结束
    await p1Rejected;
    expect(procs).toHaveLength(2);
    const newProc = lastProc();

    oldProc.emit("exit", 143); // starting 窗口内的迟到 exit
    await flush(10);
    expect(onExit).not.toHaveBeenCalled();

    await flush(100); // 等 startupDelay 结束并写出 m2
    expect(newProc.stdin.write).toHaveBeenCalledTimes(1);
    emitLine(newProc, { type: "result" });
    await expect(p2).resolves.toBeUndefined();
    d.stop();
  });

  it("P0.1：同进程下一回合不被上一回合迟到的沉默超时误杀", async () => {
    // 200ms 给 m2 足够窗口；m1 result 后等 100ms 越过「若只比 gen、旧 timer 回调已入队」的窗口
    const d = makeDriver({ turnTimeoutMs: 200 });
    const p1 = d.send("m1");
    const p2 = d.send("m2");
    await flush(20);
    emitLine(lastProc(), { type: "result" }); // m1 完结，同进程立刻写 m2 并重新武装 timer
    await expect(p1).resolves.toBeUndefined();
    await flush(5);
    expect(procs).toHaveLength(1);
    expect(lastProc().stdin.write).toHaveBeenCalledTimes(2);

    await flush(100);
    expect(lastProc().kill).not.toHaveBeenCalled();
    emitLine(lastProc(), { type: "result" });
    await expect(p2).resolves.toBeUndefined();
    d.stop();
  });

  it("沉默超时被事件续命：持续有事件则不 kill", async () => {
    const d = makeDriver({ turnTimeoutMs: 40 });
    const p1 = d.send("m1");
    await flush(20);
    // 每 20ms 一个事件，跨 80ms 窗口——每次事件都重置 40ms 计时
    for (let i = 0; i < 4; i++) {
      emitLine(lastProc(), { type: "assistant", message: { content: [] } });
      await flush(20);
    }
    expect(lastProc().kill).not.toHaveBeenCalled();
    emitLine(lastProc(), { type: "result" });
    await expect(p1).resolves.toBeUndefined();
    d.stop();
  });

  it("A7.6 / P1-8：未知心跳类型与已建模 tool_progress 均续命沉默超时，前者不进观察、后者进 onStreamEvent", async () => {
    const onStreamEvent = vi.fn();
    const d = makeDriver({ turnTimeoutMs: 40, onStreamEvent });
    const p1 = d.send("m1");
    await flush(20);
    // 每 ~20ms 一个未知 JSON 心跳，跨 >80ms（>2 个超时窗口）——计时器在收窄之前重置
    for (let i = 0; i < 4; i++) {
      emitLine(lastProc(), { type: "mystery_heartbeat", seq: i });
      await flush(20);
    }
    expect(lastProc().kill).not.toHaveBeenCalled();
    // 未知类型不进 onStreamEvent 观察旁路（收窄后丢弃），但回合仍被续命
    expect(onStreamEvent).not.toHaveBeenCalled();
    // P1-8：tool_progress 已纳入联合——既续命又进 onStreamEvent
    emitLine(lastProc(), { type: "tool_progress", tool_name: "Bash", elapsed_time_seconds: 30 });
    await flush(20);
    expect(lastProc().kill).not.toHaveBeenCalled();
    expect(onStreamEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "tool_progress", tool_name: "Bash", elapsed_time_seconds: 30 }),
      undefined,
    );
    emitLine(lastProc(), { type: "result" });
    await expect(p1).resolves.toBeUndefined();
    d.stop();
  });

  it("A1.1：opts.model 拼进 --model 启动参数", async () => {
    const d = makeDriver({ model: "haiku" });
    const p1 = d.send("m1");
    await flush(20);
    expect(spawnArgvText()).toContain("--model");
    expect(spawnArgvText()).toContain("haiku");
    emitLine(lastProc(), { type: "result" });
    await expect(p1).resolves.toBeUndefined();
    d.stop();
  });

  it("A1.1：未配置 model 不带 --model；非法值被忽略", async () => {
    const d = makeDriver();
    const p1 = d.send("m1");
    await flush(20);
    expect(spawnArgvText()).not.toContain("--model");
    emitLine(lastProc(), { type: "result" });
    await expect(p1).resolves.toBeUndefined();
    d.stop();

    spawnMock.mockClear();
    const d2 = makeDriver({ model: "bad model; rm -rf" });
    const p2 = d2.send("m2");
    await flush(20);
    expect(spawnArgvText()).not.toContain("--model");
    emitLine(lastProc(), { type: "result" });
    await expect(p2).resolves.toBeUndefined();
    d2.stop();
  });

  it("stop() 拒绝活跃回合与全部排队消息", async () => {
    const d = makeDriver();
    const p1 = d.send("m1"); // 将成 in-flight
    const p2 = d.send("m2"); // 排队
    await flush(20);
    d.stop();
    await expect(p1).rejects.toThrow(/stopped/);
    await expect(p2).rejects.toThrow(/stopped/);
    expect(lastProc().kill).toHaveBeenCalled();
    expectDetached(lastProc());
  });

  it("P1.12：沉默超时 cleanup 卸掉旧进程监听；迟到 emit 不再进入 handler", async () => {
    const onExit = vi.fn();
    const d = makeDriver({ turnTimeoutMs: 80, onExit });
    const p1 = d.send("m1");
    const p1Rejected = expect(p1).rejects.toThrow(/mid-turn/);
    await flush(20);
    const oldProc = lastProc();
    await flush(100);
    await p1Rejected;
    expectDetached(oldProc);

    // 监听已卸：迟到 exit/stdout 连 handler 都进不去（P0.1 的 gen 守卫是第二道）
    oldProc.emit("exit", 143);
    emitLine(oldProc, { type: "result" });
    expect(onExit).not.toHaveBeenCalled();
    d.stop();
  });

  it("spawn 抛错：回合 reject「cannot spawn」", async () => {
    spawnMock.mockImplementation(() => {
      throw new Error("ENOENT");
    });
    const d = makeDriver();
    await expect(d.send("m1")).rejects.toThrow(/cannot spawn/);
  });

  it("stdout 分片到达：跨 chunk 的 JSON 行正确解析", async () => {
    const d = makeDriver();
    const p1 = d.send("m1");
    await flush(20);
    const line = `${JSON.stringify({ type: "result" })}\n`;
    lastProc().stdout.emit("data", line.slice(0, 5));
    lastProc().stdout.emit("data", line.slice(5));
    await expect(p1).resolves.toBeUndefined();
    d.stop();
  });

  it("非 JSON 行被忽略，不污染回合", async () => {
    const d = makeDriver();
    const p1 = d.send("m1");
    await flush(20);
    lastProc().stdout.emit("data", "this is not json\n");
    emitLine(lastProc(), { type: "result" });
    await expect(p1).resolves.toBeUndefined();
    d.stop();
  });

  // ---- A2：会话续接（--resume） ----
  // isValidSessionId = /^[0-9a-f-]{8,64}$/i —— 测试 id 只用 hex 字符。
  const SID = "67f1f0e9-aaaa-4bbb-8ccc-dddddddddddd";
  const SID2 = "cafef00d-1111-4222-8333-abcdefabcdef";
  const BAD_SID = "badcafe0-dead-4ead-beef-000000000001";

  it("A2：resumeSessionId → spawn args 带 --resume；init 回显同 id 打 resumed 日志", async () => {
    const d = makeDriver({ resumeSessionId: SID });
    const p1 = d.send("m1");
    await flush(20);
    expect(spawnArgvText()).toContain("--resume");
    expect(spawnArgvText()).toContain(SID);

    emitLine(lastProc(), { type: "system", subtype: "init", session_id: SID });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`resumed session ${SID.slice(0, 8)}`));
    emitLine(lastProc(), { type: "result" });
    await expect(p1).resolves.toBeUndefined();
    d.stop();
  });

  it("A2：SLOCK_SESSION_RESUME=0 时不带 --resume", async () => {
    process.env.SLOCK_SESSION_RESUME = "0";
    try {
      const d = makeDriver({ resumeSessionId: SID });
      const p1 = d.send("m1");
      await flush(20);
      expect(spawnArgvText()).not.toContain("--resume");
      emitLine(lastProc(), { type: "result" });
      await expect(p1).resolves.toBeUndefined();
      d.stop();
    } finally {
      delete process.env.SLOCK_SESSION_RESUME;
    }
  });

  it("A2：非法 session id 不拼 --resume，并回调 onResumeFailed 清掉它", async () => {
    const onResumeFailed = vi.fn();
    const d = makeDriver({ resumeSessionId: "not-a-session-id!", onResumeFailed });
    const p1 = d.send("m1");
    await flush(20);
    expect(spawnArgvText()).not.toContain("--resume");
    expect(onResumeFailed).toHaveBeenCalledWith("not-a-session-id!");
    emitLine(lastProc(), { type: "result" });
    await expect(p1).resolves.toBeUndefined();
    d.stop();
  });

  it("A2：resume 进程宽限期内退出 → 清 id 重 spawn 一次，在途回合不 reject", async () => {
    const onResumeFailed = vi.fn();
    const onExit = vi.fn();
    const d = makeDriver({ resumeSessionId: BAD_SID, onResumeFailed, onExit, startupDelayMs: 1 });
    const p1 = d.send("m1");
    await flush(20); // spawn（带 --resume）+ startup 后 turn 已写出（in-flight）
    expect(spawnArgvText(0)).toContain(BAD_SID);

    lastProc().emit("exit", 1); // 宽限期（默认 3000ms）内退出 = resume 失败
    await flush(30); // pump → 全新 spawn → startup → 回合重写

    expect(onResumeFailed).toHaveBeenCalledTimes(1);
    expect(onResumeFailed).toHaveBeenCalledWith(BAD_SID);
    expect(onExit).not.toHaveBeenCalled(); // 对上层透明——不是真 exit
    expect(procs).toHaveLength(2);
    expect(spawnArgvText(1)).not.toContain("--resume");
    emitLine(lastProc(), { type: "result" });
    await expect(p1).resolves.toBeUndefined(); // 回合在全新会话上完成
    d.stop();
  });

  it("A2：resume 首事件为 error → 同样清 id 换新会话（error 事件不上抛误触回合边界）", async () => {
    const onResumeFailed = vi.fn();
    const d = makeDriver({ resumeSessionId: BAD_SID, onResumeFailed });
    const p1 = d.send("m1");
    await flush(20);

    emitLine(lastProc(), { type: "result", subtype: "error_during_execution", is_error: true });
    await flush(30);

    expect(onResumeFailed).toHaveBeenCalledWith(BAD_SID);
    expect(procs).toHaveLength(2);
    expect(spawnArgvText(1)).not.toContain("--resume");
    emitLine(lastProc(), { type: "result" });
    await expect(p1).resolves.toBeUndefined(); // 没被 error result 提前 resolve
    d.stop();
  });

  it("A2：resume 进程先吐合法 init 再于宽限期内退出 → 按普通 crash（非 resume 失败），id 保留续接", async () => {
    const onResumeFailed = vi.fn();
    const onExit = vi.fn();
    const d = makeDriver({ resumeSessionId: SID, onResumeFailed, onExit, startupDelayMs: 1 });
    const p1 = d.send("m1");
    const p1Rejected = expect(p1).rejects.toThrow(/mid-turn/);
    await flush(20); // in-flight

    // init 回显同一 id = resume 确实成功；之后才退出不算 resume 失败
    emitLine(lastProc(), { type: "system", subtype: "init", session_id: SID });
    lastProc().emit("exit", 1);
    await p1Rejected;
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(onResumeFailed).not.toHaveBeenCalled();

    // 下次 spawn 仍拿保留的 sessionId 续接，而不是被误清后冷启动
    const p2 = d.send("m2");
    await flush(30);
    expect(procs).toHaveLength(2);
    expect(spawnArgvText(1)).toContain("--resume");
    expect(spawnArgvText(1)).toContain(SID);
    emitLine(lastProc(), { type: "result" });
    await expect(p2).resolves.toBeUndefined();
    d.stop();
  });

  it("A2：宽限期后退出不算 resume 失败——正常 mid-turn reject + onExit", async () => {
    const onResumeFailed = vi.fn();
    const onExit = vi.fn();
    const d = makeDriver({ resumeSessionId: SID, onResumeFailed, onExit, resumeGraceMs: 30 });
    const p1 = d.send("m1");
    const p1Rejected = expect(p1).rejects.toThrow(/mid-turn/);
    await flush(60); // 越过 30ms 宽限窗口
    lastProc().emit("exit", 1);
    await p1Rejected;
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(onResumeFailed).not.toHaveBeenCalled();
    d.stop();
  });

  it("A2：init 学到的 session_id 用于同实例下一次 spawn（进程被杀后续接）", async () => {
    const d = makeDriver({ turnTimeoutMs: 80 });
    const p1 = d.send("m1");
    await flush(20);
    emitLine(lastProc(), { type: "system", subtype: "init", session_id: SID2 });
    emitLine(lastProc(), { type: "result" });
    await expect(p1).resolves.toBeUndefined();

    // 沉默超时杀掉进程（无排队回合，不立即重 spawn）
    const p2 = d.send("m2");
    const p2Rejected = expect(p2).rejects.toThrow(/silence-timeout|mid-turn/);
    await flush(120);
    await p2Rejected;
    expect(procs).toHaveLength(1);

    // 下一条消息触发新 spawn → 用 init 学到的 id 续接
    const p3 = d.send("m3");
    await flush(30);
    expect(procs).toHaveLength(2);
    expect(spawnArgvText(1)).toContain("--resume");
    expect(spawnArgvText(1)).toContain(SID2);
    emitLine(lastProc(), { type: "result" });
    await expect(p3).resolves.toBeUndefined();
    d.stop();
  });
});

describe("PersistentClaude P0-1 permissionMode", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    procs = [];
    drivers = [];
    spawnMock.mockReset();
    spawnMock.mockImplementation(() => {
      const p = new FakeProc();
      procs.push(p);
      return p as never;
    });
  });
  afterEach(() => {
    for (const d of drivers) d.stop();
    vi.restoreAllMocks();
  });

  it("full 档 argv = bypassPermissions 组合，不带 --allowedTools", async () => {
    const d = makeDriver({ permissionMode: "full" });
    const p1 = d.send("m1");
    await flush(20);
    const argv = spawnArgvText();
    expect(argv).toContain("--permission-mode");
    expect(argv).toContain("bypassPermissions");
    expect(argv).toContain("--allow-dangerously-skip-permissions");
    expect(argv).not.toContain("--allowedTools");
    emitLine(lastProc(), { type: "result" });
    await expect(p1).resolves.toBeUndefined();
  });

  it("init.mcp_servers 落学习缓存 + whitelist 档 warn 未放行前缀", async () => {
    const d = makeDriver();
    const p1 = d.send("m1");
    await flush(20);
    emitLine(lastProc(), {
      type: "system",
      subtype: "init",
      session_id: "s-init",
      permissionMode: "default",
      mcp_servers: [{ name: "plugin:p01-probe:x", status: "pending" }],
    });
    // 学习缓存已含 → 下次 spawn 的 discover 能看到
    expect(discoverClaudeMcpServerNames()).toContain("plugin:p01-probe:x");
    const warns = (console.warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(warns.some((w) => w.includes("will be allowed from next spawn"))).toBe(true);
    expect(warns.some((w) => w.includes("init permissionMode=default"))).toBe(false); // info 走 console.log
    const logs = (console.log as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(logs.some((l) => l.includes("init permissionMode=default"))).toBe(true);
    emitLine(lastProc(), { type: "result" });
    await expect(p1).resolves.toBeUndefined();
  });
});

describe("P0-3：spawn argv 旗标注入", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    procs = [];
    spawnMock.mockReset();
    spawnMock.mockImplementation(() => {
      const p = new FakeProc();
      procs.push(p);
      return p as unknown as ReturnType<typeof spawn>;
    });
  });
  it("--effort/--mcp-config/--add-dir 全进 argv", async () => {
    const d = new PersistentClaude({
      cwd: "/ws",
      env: {},
      permissionMode: "whitelist",
      mcpConfigFile: "/mcp/a.json",
      addDirs: ["/d1", "/d2"],
      effort: "xhigh",
      startupDelayMs: 1,
    });
    void d.send("m1").catch(() => {});
    await flush(30);
    const a = spawnArgvText(0);
    // = 形式（探针验证过的写法）：variadic 旗标不会吞后续参数
    expect(a).toContain("--effort xhigh");
    expect(a).toContain("--mcp-config=/mcp/a.json");
    expect(a).toContain("--add-dir=/d1");
    expect(a).toContain("--add-dir=/d2");
    d.stop();
  });
});

describe("P0-2：control 协议（can_use_tool / AskUserQuestion / interrupt / 沉默看门狗暂停）", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    procs = [];
    drivers = [];
    spawnMock.mockReset();
    spawnMock.mockImplementation(() => {
      const p = new FakeProc();
      procs.push(p);
      return p as never;
    });
  });

  afterEach(() => {
    for (const d of drivers) d.stop();
    vi.restoreAllMocks();
  });

  const writtenFrames = (proc: FakeProc): Array<Record<string, unknown>> =>
    proc.stdin.write.mock.calls.map((c) => JSON.parse(String(c[0]).trim()));

  it("host 档 argv 带 --permission-prompt-tool stdio；can_use_tool allow/deny 往返闭环", async () => {
    const onControlRequest = vi.fn();
    const onControlCleared = vi.fn();
    const d = makeDriver({ permissionMode: "host", onControlRequest, onControlCleared });
    const p1 = d.sendTurn("write file");
    await flush(20);
    expect(spawnArgvText()).toContain("--permission-prompt-tool stdio");

    // 1) allow 路径
    emitLine(lastProc(), {
      type: "control_request",
      request_id: "req-allow-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "Write",
        display_name: "Write",
        description: "a.txt",
        input: { file_path: "/ws/a.txt", content: "ok" },
      },
    });
    expect(onControlRequest).toHaveBeenCalledTimes(1);
    expect(onControlRequest.mock.calls[0]![0]).toMatchObject({
      requestId: "req-allow-1",
      toolName: "Write",
      description: "a.txt",
    });

    expect(
      d.resolveControl("req-allow-1", { behavior: "allow", updatedInput: { file_path: "/ws/a.txt", content: "ok" } }),
    ).toBe(true);
    expect(onControlCleared).toHaveBeenCalledWith("req-allow-1", "resolved");
    expect(writtenFrames(lastProc()).at(-1)).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "req-allow-1",
        response: { behavior: "allow", updatedInput: { file_path: "/ws/a.txt", content: "ok" } },
      },
    });

    // 2) deny 路径
    emitLine(lastProc(), {
      type: "control_request",
      request_id: "req-deny-2",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "rm -rf /" },
      },
    });
    expect(d.resolveControl("req-deny-2", { behavior: "deny", message: "禁止危险命令" })).toBe(true);
    expect(writtenFrames(lastProc()).at(-1)).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "req-deny-2",
        response: { behavior: "deny", message: "禁止危险命令" },
      },
    });

    emitLine(lastProc(), { type: "result", subtype: "success" });
    await expect(p1).resolves.toEqual({});
  });

  it("挂起审批期间暂停沉默看门狗（超 turnTimeoutMs 不误杀进程）；应答后恢复看门狗", async () => {
    const d = makeDriver({
      permissionMode: "host",
      turnTimeoutMs: 45,
      approvalTimeoutMs: 2000,
      onControlRequest: vi.fn(),
    });
    const p1 = d.sendTurn("wait for human");
    await flush(15);

    emitLine(lastProc(), {
      type: "control_request",
      request_id: "req-hold",
      request: { subtype: "can_use_tool", tool_name: "Write", input: { file_path: "x" } },
    });
    // 等待远超 turnTimeoutMs（45ms），挂起审批期间不得误杀进程
    await flush(100);
    expect(lastProc().kill).not.toHaveBeenCalled();
    expect(d.alive).toBe(true);

    // 应答后完成回合
    expect(d.resolveControl("req-hold", { behavior: "allow" })).toBe(true);
    emitLine(lastProc(), { type: "result", subtype: "success" });
    await expect(p1).resolves.toEqual({});
  });

  it("审批超时（approvalTimeoutMs）自动写 deny 解挂且不杀进程", async () => {
    const onControlCleared = vi.fn();
    const d = makeDriver({
      permissionMode: "host",
      turnTimeoutMs: 5000,
      approvalTimeoutMs: 35,
      onControlRequest: vi.fn(),
      onControlCleared,
    });
    const p1 = d.sendTurn("slow human");
    await flush(15);
    emitLine(lastProc(), {
      type: "control_request",
      request_id: "req-exp",
      request: { subtype: "can_use_tool", tool_name: "Write", input: {} },
    });
    await flush(65);
    expect(onControlCleared).toHaveBeenCalledWith("req-exp", "timeout");
    expect(lastProc().kill).not.toHaveBeenCalled();
    expect(writtenFrames(lastProc()).at(-1)).toMatchObject({
      type: "control_response",
      response: {
        request_id: "req-exp",
        response: { behavior: "deny", message: "Approval timed out in Slock" },
      },
    });
    emitLine(lastProc(), { type: "result", subtype: "success" });
    await expect(p1).resolves.toEqual({});
  });

  it("whitelist 档意外收到 control_request → 立即自动 deny，不挂回合", async () => {
    const d = makeDriver({ permissionMode: "whitelist" });
    const p1 = d.sendTurn("m1");
    await flush(15);
    emitLine(lastProc(), {
      type: "control_request",
      request_id: "req-unexp",
      request: { subtype: "can_use_tool", tool_name: "Write", input: {} },
    });
    expect(writtenFrames(lastProc()).at(-1)).toMatchObject({
      type: "control_response",
      response: { request_id: "req-unexp", response: { behavior: "deny" } },
    });
    emitLine(lastProc(), { type: "result", subtype: "success" });
    await expect(p1).resolves.toEqual({});
  });

  it("cancelTurn：无活动回合回 'idle'；活动回合写 interrupt（幂等）+ 清挂起审批 + error_during_execution 按 cancelled 收口并保活接下一回合", async () => {
    const onStreamEvent = vi.fn();
    const onControlCleared = vi.fn();
    const d = makeDriver({
      permissionMode: "host",
      onStreamEvent,
      onControlRequest: vi.fn(),
      onControlCleared,
    });
    await expect(d.cancelTurn("stop")).resolves.toBe("idle");

    const p1 = d.sendTurn("long bash");
    await flush(15);
    emitLine(lastProc(), {
      type: "control_request",
      request_id: "req-pending",
      request: { subtype: "can_use_tool", tool_name: "Write", input: {} },
    });

    const c1 = d.cancelTurn("stop 1");
    const c2 = d.cancelTurn("stop 2"); // 同回合幂等，不重复写帧
    await flush(10);
    expect(onControlCleared).toHaveBeenCalledWith("req-pending", "cancelled");
    const intFrames = writtenFrames(lastProc()).filter((f) => f.type === "control_request");
    expect(intFrames).toHaveLength(1);
    expect(intFrames[0]).toMatchObject({
      type: "control_request",
      request: { subtype: "interrupt" },
    });

    // 模拟 2.1.325 实测的中断响应与终态
    emitLine(lastProc(), {
      type: "control_response",
      response: { subtype: "success", request_id: intFrames[0]!.request_id, response: { still_queued: [] } },
    });
    emitLine(lastProc(), { type: "result", subtype: "error_during_execution", is_error: true });

    await expect(c1).resolves.toBe("cancelled");
    await expect(c2).resolves.toBe("cancelled");
    await expect(p1).resolves.toEqual({ cancelled: true });
    expect(onStreamEvent.mock.calls.at(-1)).toEqual([
      { type: "result", subtype: "error_during_execution", is_error: true },
      { turnCancelled: true },
    ]);
    expect(lastProc().kill).not.toHaveBeenCalled();
    expect(d.alive).toBe(true);

    // 同一温进程继续接第 2 回合
    const p2 = d.sendTurn("turn 2");
    await flush(10);
    expect(procs).toHaveLength(1);
    emitLine(lastProc(), { type: "result", subtype: "success" });
    await expect(p2).resolves.toEqual({});
  });

  it("cancelTurn：CLI 宽限超时无应答 → 杀进程 + reject DispatchError(agent-stopped) + 返回 'killed'", async () => {
    const d = makeDriver({ cancelGraceMs: 35 });
    const p1 = d.sendTurn("hung bash");
    const rejected = expect(p1).rejects.toMatchObject({ code: "agent-stopped", retriable: false });
    await flush(15);
    const c = d.cancelTurn("force");
    await rejected;
    await expect(c).resolves.toBe("killed");
    expect(lastProc().kill).toHaveBeenCalledTimes(1);
    expect(d.alive).toBe(false);
  });

  it("P1-5：sendTurn 支持 content 块数组（image + text），stdin 写出完整多模态 user 帧", async () => {
    const d = makeDriver();
    const p = d.sendTurn([
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
      },
      { type: "text", text: "请分析这张截图" },
    ]);
    await flush(15);
    const written = writtenFrames(lastProc());
    expect(written[0]).toEqual({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
          },
          { type: "text", text: "请分析这张截图" },
        ],
      },
    });
    emitLine(lastProc(), { type: "result", subtype: "success" });
    await expect(p).resolves.toEqual({});
  });

  it("P1-8：SLOCK_FORWARD_SUBAGENT_TEXT=1 / SLOCK_INCLUDE_HOOK_EVENTS=1 按需追加观察级旗标", async () => {
    const prevSub = process.env.SLOCK_FORWARD_SUBAGENT_TEXT;
    const prevHook = process.env.SLOCK_INCLUDE_HOOK_EVENTS;
    try {
      delete process.env.SLOCK_FORWARD_SUBAGENT_TEXT;
      delete process.env.SLOCK_INCLUDE_HOOK_EVENTS;
      const d1 = makeDriver();
      const p1 = d1.sendTurn("t1");
      await flush(15);
      const args1 = spawnArgvText(0);
      expect(args1).not.toContain("--forward-subagent-text");
      expect(args1).not.toContain("--include-hook-events");
      emitLine(lastProc(), { type: "result", subtype: "success" });
      await p1;
      d1.stop();

      process.env.SLOCK_FORWARD_SUBAGENT_TEXT = "1";
      process.env.SLOCK_INCLUDE_HOOK_EVENTS = "1";
      const d2 = makeDriver();
      const p2 = d2.sendTurn("t2");
      await flush(15);
      const args2 = spawnArgvText(1);
      expect(args2).toContain("--forward-subagent-text");
      expect(args2).toContain("--include-hook-events");
      emitLine(lastProc(), { type: "result", subtype: "success" });
      await p2;
      d2.stop();
    } finally {
      if (prevSub === undefined) delete process.env.SLOCK_FORWARD_SUBAGENT_TEXT;
      else process.env.SLOCK_FORWARD_SUBAGENT_TEXT = prevSub;
      if (prevHook === undefined) delete process.env.SLOCK_INCLUDE_HOOK_EVENTS;
      else process.env.SLOCK_INCLUDE_HOOK_EVENTS = prevHook;
    }
  });

  it("P1-6：支持 sonnet[1m] 括号别名与 --fallback-model（同主模型时不重复传）", async () => {
    const d1 = makeDriver({ model: "sonnet[1m]", fallbackModel: "haiku" });
    const p1 = d1.sendTurn("hi");
    await flush(15);
    const argv1 = spawnArgvText(0);
    expect(argv1).toContain("--model sonnet[1m]");
    expect(argv1).toContain("--fallback-model haiku");
    emitLine(lastProc(), { type: "result", subtype: "success" });
    await p1;
    d1.stop();

    const d2 = makeDriver({ model: "sonnet[1m]", fallbackModel: "sonnet[1m]" });
    const p2 = d2.sendTurn("hi");
    await flush(15);
    expect(spawnArgvText(1)).not.toContain("--fallback-model");
    emitLine(lastProc(), { type: "result", subtype: "success" });
    await p2;
    d2.stop();
  });

  it("P1-7：工具感知看门狗——tool_use 开洞期间放宽至 toolTimeoutMs 不误杀，tool_result 闭合后恢复 turnTimeoutMs", async () => {
    const d = makeDriver({ turnTimeoutMs: 45, toolTimeoutMs: 400 });
    const p1 = d.sendTurn("long tool");
    await flush(15);
    // 发出 tool_use 进入工具开洞状态
    emitLine(lastProc(), {
      type: "assistant",
      message: { id: "m1", content: [{ type: "tool_use", id: "tu-long", name: "Bash", input: { command: "sleep" } }] },
    });
    // 等待远超 turnTimeoutMs(45ms)，但未超 toolTimeoutMs(400ms) → 进程不得被杀
    await flush(110);
    expect(lastProc().kill).not.toHaveBeenCalled();
    expect(d.alive).toBe(true);

    // 回灌 tool_result 闭合工具 → 恢复 45ms 常规看门狗；随后立刻沉默 >80ms 触发超时保护
    const p1Rejected = expect(p1).rejects.toThrow(/silence-timeout/);
    emitLine(lastProc(), {
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-long", content: "done" }] },
    });
    await flush(90);
    await p1Rejected;
    expect(lastProc().kill).toHaveBeenCalledTimes(1);
  });

  it("P1-7：后台任务跟踪（run_in_background / task_started / task_notification / TTL 过期）", async () => {
    const d = makeDriver({ bgTaskMaxAgeMs: 1000 });
    const p1 = d.sendTurn("bg job");
    await flush(15);
    expect(d.hasActiveBackgroundTasks()).toBe(false);

    // 1. run_in_background 登记
    emitLine(lastProc(), {
      type: "assistant",
      message: {
        id: "m1",
        content: [
          { type: "tool_use", id: "tu-bg-1", name: "Bash", input: { command: "npm run dev", run_in_background: true } },
        ],
      },
    });
    expect(d.hasActiveBackgroundTasks()).toBe(true);

    // 2. task_started 接管为正式 task_id；回合结束后仍保持存活标记
    emitLine(lastProc(), {
      type: "system",
      subtype: "task_started",
      task_id: "bg-task-1",
      tool_use_id: "tu-bg-1",
      description: "dev server",
    });
    emitLine(lastProc(), { type: "result", subtype: "success" });
    await p1;
    expect(d.hasActiveBackgroundTasks()).toBe(true);

    // 3. task_notification 到达后清空标记
    emitLine(lastProc(), {
      type: "system",
      subtype: "task_notification",
      task_id: "bg-task-1",
      status: "completed",
      summary: "ok",
    });
    expect(d.hasActiveBackgroundTasks()).toBe(false);

    // 4. 陈旧条目超 bgTaskMaxAgeMs 自动过期
    emitLine(lastProc(), { type: "system", subtype: "task_started", task_id: "bg-stale", description: "orphan" });
    expect(d.hasActiveBackgroundTasks(Date.now())).toBe(true);
    expect(d.hasActiveBackgroundTasks(Date.now() + 2000)).toBe(false);
    d.stop();
  });

  it("P2-10：显式传 -p；全新会话传确定性 --session-id <uuid>；SLOCK_REPLAY_USER_MESSAGES=1 传 --replay-user-messages", async () => {
    const prevReplay = process.env.SLOCK_REPLAY_USER_MESSAGES;
    try {
      delete process.env.SLOCK_REPLAY_USER_MESSAGES;
      const d1 = makeDriver();
      const p1 = d1.sendTurn("fresh");
      await flush(15);
      const argv1 = spawnArgvText(0);
      expect(argv1).toMatch(/(?:^|\s)-p\s/);
      expect(argv1).toMatch(/--session-id [0-9a-f-]{36}/i);
      expect(argv1).not.toContain("--resume");
      expect(argv1).not.toContain("--replay-user-messages");
      emitLine(lastProc(), { type: "result", subtype: "success" });
      await p1;
      d1.stop();

      process.env.SLOCK_REPLAY_USER_MESSAGES = "1";
      const d2 = makeDriver({ resumeSessionId: "11111111-1111-4111-8111-111111111111" });
      const p2 = d2.sendTurn("resumed");
      await flush(15);
      const argv2 = spawnArgvText(1);
      expect(argv2).toContain("--resume 11111111-1111-4111-8111-111111111111");
      expect(argv2).not.toContain("--session-id");
      expect(argv2).toContain("--replay-user-messages");
      emitLine(lastProc(), { type: "result", subtype: "success" });
      await p2;
      d2.stop();
    } finally {
      if (prevReplay === undefined) delete process.env.SLOCK_REPLAY_USER_MESSAGES;
      else process.env.SLOCK_REPLAY_USER_MESSAGES = prevReplay;
    }
  });
});
