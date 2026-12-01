import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { ClaudePermissionMode } from "@collabagent/shared";
import { applyAgentEnv, resolveClaudeEnvOptions } from "../agent-env-whitelist.js";
import type { CancelTurnResult } from "../agent-runtime-driver.js";
import { isValidSessionId } from "../agent-sessions.js";
import type { ClaudeUserContent } from "../claude-attachments.js";
import { asClaudeStreamEvent, type ClaudeStreamEvent, isPlainObject } from "../claude-stream.js";
import { recordObservedMcpServers } from "../claude-user-mcp.js";
import { getClaudePermissionArgs } from "../command-presets.js";
import { resolveClaudeBinary } from "../command-resolver.js";
import { isValidClaudeModel, loadDaemonEnv } from "../config.js";
import { DispatchError, errMessage } from "../errors.js";

/** P0-2：cancelTurn 等待 CLI 回合终态的默认宽限上限（与 bridge WP11 对齐） */
const CANCEL_TURN_GRACE_MS = 5000;

export interface ClaudeControlRequest {
  requestId: string;
  subtype: string;
  toolName?: string;
  displayName?: string;
  toolUseId?: string;
  description?: string;
  input?: Record<string, unknown>;
  decisionReason?: string;
  requiresUserInteraction?: boolean;
  raw: Record<string, unknown>;
}

export type ClaudeControlDecision =
  | { behavior: "allow"; updatedInput?: Record<string, unknown> }
  | { behavior: "deny"; message?: string };

export type ClaudeControlClearReason = "resolved" | "timeout" | "cancelled" | "exit";

export interface PersistentTurnOutcome {
  cancelled?: boolean;
}

// A1.2：Windows 的 .cmd/.bat shim 与裸命令名必须经 shell 启动；已解析到真实
// 可执行文件（或非 Windows）时直接 spawn，避开 cmd.exe 引号转义层（评估 2.4）。
const needsShell = (cmd: string): boolean =>
  process.platform === "win32" && (cmd === "claude" || /\.(cmd|bat)$/i.test(cmd));
function q(s: string): string {
  return /\s/.test(s) ? `"${s}"` : s;
}

/**
 * A2：stream-json 事件的 error 判定（resume 首事件探测用）。
 * 覆盖 `result.is_error` 与任何 `subtype` 含 error 的形态；
 * `system/permission_denied` 之类正常事件不误判。
 */
const isStreamErrorEvent = (ev: ClaudeStreamEvent): boolean => {
  const sub = (ev as { subtype?: unknown }).subtype;
  if (typeof sub === "string" && /error/i.test(sub)) return true;
  return (ev as { is_error?: unknown }).is_error === true;
};

export interface PersistentClaudeOpts {
  cwd: string;
  systemPromptFile?: string;
  env: Record<string, string>;
  label?: string; // 日志用
  /** A1.1 / P1-6：runtime_profile.model（支持 sonnet[1m] 等别名）→ --model */
  model?: string;
  /** P1-6：主模型过载时的降级模型 → --fallback-model（缺省读 SLOCK_AGENT_FALLBACK_MODEL） */
  fallbackModel?: string;
  /** P0-1/P0-2：生效权限档位（undefined/whitelist = --allowedTools；host = +stdio 审批；full = bypassPermissions） */
  permissionMode?: ClaudePermissionMode;
  /** P0-3：`--mcp-config` 文件路径（slockDir()/mcp/<agent>.json；不写 cwd .mcp.json） */
  mcpConfigFile?: string;
  /** P0-3：`--add-dir` 目录列表（扩展读侧 working-dir 范围） */
  addDirs?: string[];
  /** G7：`--effort` 每 spawn 都带（settings.local.json 写一次的旧通道已废） */
  effort?: string;
  /**
   * A2：会话续接——首次 spawn 时带 `--resume <id>` 的 stream-json session_id
   *（来自 daemon-agent-sessions.json）。进程在 resumeGraceMs 内退出、或首个
   * 流事件为 error → 判 resume 失败：清 id、回调 onResumeFailed（上层清
   * store）、在途回合回队后由全新会话继续（不 reject 给 A1 重试）。
   * spawn 成功后 init 学到的 session_id 会更新内部值，同实例 crash/被杀后的
   * 下一次 spawn 也续接同一会话。
   */
  resumeSessionId?: string;
  /** A2：resume 判失败时回调（参数为被丢弃的 sessionId；上层应 forget store） */
  onResumeFailed?: (sessionId: string) => void;
  /** A2：resume 早退判定窗口（默认 SLOCK_RESUME_GRACE_MS=3000；测试可调小） */
  resumeGraceMs?: number;
  turnTimeoutMs?: number; // 单回合卡死保护（默认 300s，SLOCK_PERSISTENT_TURN_MS 覆盖）
  /** P1-7：工具开洞期间（tool_use 未配 tool_result）的沉默看门狗阈值（默认 30min，SLOCK_PERSISTENT_TOOL_MS 覆盖） */
  toolTimeoutMs?: number;
  /** P1-7：后台任务跟踪记录的安全 TTL（默认 2h），防止异常孤儿后台任务永久阻塞空闲回收 */
  bgTaskMaxAgeMs?: number;
  /** P0-2：host 审批挂起超时（默认 10min，SLOCK_APPROVAL_TIMEOUT_MS 覆盖；超时自动 deny 解挂） */
  approvalTimeoutMs?: number;
  /** P0-2：cancelTurn 等待 CLI 吐出 result 的宽限（默认 5s；测试可调小） */
  cancelGraceMs?: number;
  startupDelayMs?: number; // 启动后等待时间（默认 1s）
  /**
   * B1：每个解析出的 stream-json 事件回调（观察帧数据源）。
   * 回调抛错由 driver 吞掉——观察是旁路，不能影响主链路。
   * P0-2：当本回合因主动 cancelTurn 结束时，meta.turnCancelled=true 供 normalizer 映射 status="cancelled"。
   */
  onStreamEvent?: (ev: ClaudeStreamEvent, meta?: { turnCancelled?: boolean }) => void;
  /** P0-2：host 档收到 CLI 的 `control_request`（`can_use_tool` / `AskUserQuestion`）时触发 */
  onControlRequest?: (req: ClaudeControlRequest) => void;
  /** P0-2：挂起的 `control_request` 已被应答/超时/取消/进程退出清理时通知上层同步移除审批卡 */
  onControlCleared?: (requestId: string, reason: ClaudeControlClearReason) => void;
  /**
   * 当前进程退出回调（崩溃 / OOM / 外部 kill）。headless 路径的回合边界靠
   * result 事件，但进程死了就不会有 result——上层靠这个回调把状态机从
   * working 解封（2026-08-18 真机：进程死后状态永久卡 working，STUCK 警告刷屏）。
   *
   * 仅当前进程退出时触发。沉默超时路径自己 settle 回合（dispatch catch 解封
   * 状态机），不走本回调；被替换的旧进程迟到 exit 也不得调用——否则会把新
   * 回合的状态机/进度条一并拆掉（P0.1）。
   */
  onExit?: () => void;
}

// 常驻的交互式 Claude 进程（--input-format stream-json）。
// 进程保持温热，逐条把用户消息写入 stdin，避免每条消息冷启动。串行执行（一回合结束再发下一条）。
interface QueuedTurn {
  content: ClaudeUserContent;
  resolve: (outcome: PersistentTurnOutcome) => void;
  reject: (err: Error) => void;
  /** 回合进入 in-flight 时绑定的进程代次；排队中为 undefined。 */
  gen?: number;
  /** 防止 timeout / error / exit / result 多路径重复 settle。 */
  settled?: boolean;
  /** P0-2：本回合已发送过 `control_request(interrupt)`（幂等防重发 + result 终态映射） */
  cancelSent?: boolean;
  /** P0-2：cancelTurn 挂载的结算观察者（ok=true 表示经 resolve 收口，false 表示 reject） */
  settleWaiters?: Array<(ok: boolean) => void>;
}

export class PersistentClaude {
  private proc: ChildProcess | null = null;
  /**
   * 当前进程代次。每次 spawn 递增；exit/error/stdout 闭包捕获自己的 gen，
   * 与 this.procGen 不一致即视为已被替换的旧进程（P0.1 kill→exit 竞态）。
   */
  private procGen = 0;
  /**
   * P1.12：当前进程上我们挂的监听。cleanup 必须成对卸掉，否则每次
   * kill/超时都会留下一组闭包（高频率重启时内存累积）。
   * 已入队的 emit 仍可能在 off 之后弹出——isCurrent/gen 守卫继续有效。
   */
  private bound: {
    proc: ChildProcess;
    onStdout: (d: Buffer | string) => void;
    onStderr: (d: Buffer | string) => void;
    onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
    onError: (err: Error) => void;
  } | null = null;
  private busy = false;
  private starting = false;
  /** A2：下次 spawn 要 --resume 的会话 id（init 学到后更新；resume 失败清零） */
  private sessionId: string | undefined;
  /** A2：本次 spawn 实际带上的 --resume id（早退/首事件判定用）；undefined = 全新会话 */
  private spawnResumeId: string | undefined;
  private spawnedAt = 0;
  /** A2：本次 spawn 是否已见首个合法流事件（首事件 error 判定用） */
  private spawnSawEvent = false;
  private spawnResumeLogged = false;
  // 回合级交付（2026-08-18 真机修正）：send() 返回的 Promise 挂在回合上——
  // result 事件 resolve，进程 mid-turn 退出 reject。此前「写入 stdin 即返回」
  // 导致 A1 派发队列的 in-flight 窗口不覆盖真实回合：busy 检测/合并/重试全部
  // 失效，进程被杀后消息被静默吞掉（队列以为早 delivered 了）。
  private queue: QueuedTurn[] = [];
  private activeTurn: QueuedTurn | null = null;
  private buf = "";
  private turnTimer: ReturnType<typeof setTimeout> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  /** P0-2：本实例出向 control_request 递增序号 */
  private ctrlSeq = 0;
  /** P0-2：当前回合挂起等待机主应答的入向 `control_request`（requestId → 条目） */
  private pendingControls = new Map<string, { req: ClaudeControlRequest; timer: ReturnType<typeof setTimeout> }>();
  /** P1-7：当前回合尚未闭合的 tool_use id 集合——非空时看门狗切到长工具阈值（默认 30min） */
  private openToolUseIds = new Set<string>();
  /** P1-7：进程内登记的存活后台任务（run_in_background / task_started）——空闲回收守卫 */
  private activeBgTasks = new Map<string, { startedAt: number; label: string }>();
  private bgSeq = 0;
  alive = false;

  constructor(private opts: PersistentClaudeOpts) {
    this.sessionId = opts.resumeSessionId;
  }

  private tag(): string {
    return `[Persistent${this.opts.label ? " " + this.opts.label : ""}]`;
  }

  /**
   * P0-1：init 事件观察——记录生效 permissionMode；mcp_servers 里的 plugin
   * server 永远不进 ~/.claude.json，这里是唯一信源。新观察到的名字落学习
   * 缓存（下一轮 spawn 才进白名单）；本轮 spawn 的 argv 已定，whitelist 档
   * 对未放行前缀打 warn；allowUserMcp=0 只记日志不并名单（缓存仍记）。
   */
  private observeInit(ev: { permissionMode?: unknown; mcp_servers?: unknown }): void {
    if (typeof ev.permissionMode === "string") {
      console.log(`${this.tag()} init permissionMode=${ev.permissionMode}`);
    }
    if (!Array.isArray(ev.mcp_servers)) return;
    const names = ev.mcp_servers
      .map((s) => (s && typeof s === "object" ? (s as { name?: unknown }).name : undefined))
      .filter((n): n is string => typeof n === "string" && n.length > 0);
    if (names.length === 0) return;
    const fresh = recordObservedMcpServers(names);
    if (this.opts.permissionMode === "full") return;
    if (!loadDaemonEnv().allowUserMcp) {
      console.warn(`${this.tag()} MCP servers denied by allowUserMcp=0: ${names.join(", ")}`);
      return;
    }
    if (fresh.length > 0) {
      console.warn(
        `${this.tag()} MCP servers not allowed in this session (will be allowed from next spawn): ${fresh.join(", ")}`,
      );
    }
  }

  private isCurrent(proc: ChildProcess, gen: number): boolean {
    return this.proc === proc && this.procGen === gen;
  }

  private settleTurn(
    turn: QueuedTurn | null | undefined,
    action: "resolve" | "reject",
    err?: Error,
    outcome: PersistentTurnOutcome = {},
  ): void {
    if (!turn || turn.settled) return;
    turn.settled = true;
    const ok = action === "resolve";
    if (turn.settleWaiters) {
      for (const w of turn.settleWaiters) w(ok);
      turn.settleWaiters = undefined;
    }
    if (ok) turn.resolve(outcome);
    else turn.reject(err ?? new Error("persistent turn failed"));
  }

  private spawnProc(): boolean {
    const cmd = resolveClaudeBinary();
    // O12：显式工具白名单替代 --dangerously-skip-permissions（见 command-presets.ts）
    // P0-1：full 档换 bypassPermissions；whitelist 档按 cwd 并用户 MCP 前缀。
    if (this.opts.permissionMode === "full") {
      console.warn(
        `${this.tag()} WARNING: permission profile FULL (--permission-mode bypassPermissions): agent can run any tool with the machine owner's privileges`,
      );
    }
    const args = [
      // P2-10：显式传 `-p` 对齐 CLI help 文档形态（2.1.325/2.1.333 实测与多回合 stream-json 完全兼容）
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      ...getClaudePermissionArgs({ mode: this.opts.permissionMode, cwd: this.opts.cwd }),
    ];
    // P0-3/G7：MCP/目录/effort 走旗标注入，不落 cwd 文件（2.1.274 实机：
    // --mcp-config 免信任连接、--add-dir 扩展读侧范围、--effort 五值全收）
    if (this.opts.mcpConfigFile) args.push(`--mcp-config=${this.opts.mcpConfigFile}`);
    for (const d of this.opts.addDirs ?? []) args.push(`--add-dir=${d}`);
    if (this.opts.effort) args.push("--effort", this.opts.effort);
    // P1-8 / P2-10：观察级与协议回执开关（2.1.333 实测验证）
    const obsCfg = loadDaemonEnv();
    if (obsCfg.forwardSubagentText) args.push("--forward-subagent-text");
    if (obsCfg.includeHookEvents) args.push("--include-hook-events");
    if (obsCfg.replayUserMessages) args.push("--replay-user-messages");
    // A1.1 / P1-6：放宽接受 `sonnet[1m]` 等别名与 Bedrock/Vertex 模型 ID，仍防注入/坏值。
    const configuredModel = this.opts.model;
    let appliedModel: string | undefined;
    if (configuredModel && isValidClaudeModel(configuredModel)) {
      args.push("--model", configuredModel);
      appliedModel = configuredModel;
      console.log(`${this.tag()} spawning with --model ${configuredModel}`);
    } else if (configuredModel) {
      console.warn(`${this.tag()} ignoring invalid --model value: ${configuredModel}`);
    }
    const configuredFallback = this.opts.fallbackModel ?? obsCfg.agentFallbackModel ?? undefined;
    if (configuredFallback && isValidClaudeModel(configuredFallback) && configuredFallback !== appliedModel) {
      args.push("--fallback-model", configuredFallback);
      console.log(`${this.tag()} spawning with --fallback-model ${configuredFallback}`);
    } else if (configuredFallback && !isValidClaudeModel(configuredFallback)) {
      console.warn(`${this.tag()} ignoring invalid --fallback-model value: ${configuredFallback}`);
    }
    // A2：温启动——恢复上次 stream-json 会话（空闲回收 / daemon 重启 / crash
    // 后不走全量失忆冷启动）。SLOCK_SESSION_RESUME=0 关闭（与 PTY 同语义）。
    // id 非法等同 resume 必失败，直接丢弃走全新会话（onResumeFailed 让上层清 store）。
    this.spawnedAt = Date.now();
    this.spawnResumeId = undefined;
    this.spawnSawEvent = false;
    this.spawnResumeLogged = false;
    const resumeId = this.sessionId;
    let usingResume = false;
    if (resumeId && obsCfg.sessionResume) {
      if (isValidSessionId(resumeId)) {
        args.push("--resume", resumeId);
        this.spawnResumeId = resumeId;
        usingResume = true;
        console.log(`${this.tag()} spawning with --resume ${resumeId.slice(0, 8)}`);
      } else {
        console.warn(`${this.tag()} ignoring invalid resume session id: ${resumeId}`);
        this.sessionId = undefined;
        try {
          this.opts.onResumeFailed?.(resumeId);
        } catch {
          /* 上层清理是旁路 */
        }
      }
    }
    if (!usingResume) {
      // P2-10：全新会话由 daemon 确定性指派 `--session-id <uuid>`（2.1.333 实测 init 原样回显）
      args.push("--session-id", randomUUID());
    }
    if (this.opts.systemPromptFile && existsSync(this.opts.systemPromptFile)) {
      args.push("--append-system-prompt-file", this.opts.systemPromptFile);
    }
    const env = applyAgentEnv(
      this.opts.env,
      `Persistent${this.opts.label ? " " + this.opts.label : ""}`,
      resolveClaudeEnvOptions(this.opts.permissionMode),
    );
    this.procGen += 1;
    const gen = this.procGen;
    try {
      this.proc = needsShell(cmd)
        ? spawn([q(cmd), ...args.map(q)].join(" "), {
            cwd: this.opts.cwd,
            shell: true,
            windowsHide: true,
            // A2 / P0.4：默认 whitelist；SLOCK_ENV_INHERIT=1 才全量继承。
            env,
          })
        : spawn(cmd, args, {
            cwd: this.opts.cwd,
            windowsHide: true,
            env,
          });
    } catch (err) {
      console.error(`${this.tag()} spawn error:`, errMessage(err));
      this.proc = null;
      return false;
    }
    const proc = this.proc;
    this.alive = true;
    // 换进程前卸掉上一组（正常路径 cleanup 已卸；这里是防御）。
    this.detachProcListeners();
    // 所有监听都闭包捕获本次 spawn 的 proc/gen：事件可能在 cleanup/kill 之后
    // 才从事件队列弹出（off 拦不住已入队的 emit）。
    const onStdout = (d: Buffer | string) => {
      if (!this.isCurrent(proc, gen)) return;
      this.onStdout(d.toString());
    };
    const onStderr = (d: Buffer | string) => {
      if (!this.isCurrent(proc, gen)) return;
      const t = d.toString().trim();
      if (t) console.error(`${this.tag()} stderr: ${t.slice(0, 160)}`);
    };
    const onExit = (code: number | null, _signal: NodeJS.Signals | null) => this.handleProcExit(proc, gen, code);
    const onError = (err: Error) => this.handleProcError(proc, gen, err);
    proc.stdout?.on("data", onStdout);
    proc.stderr?.on("data", onStderr);
    proc.on("exit", onExit);
    proc.on("error", onError);
    this.bound = { proc, onStdout, onStderr, onExit, onError };
    return true;
  }

  /**
   * P0.1：旧进程迟到的 exit 只结算绑定到该代次的回合，不得：
   * - reject 新进程上的 activeTurn
   * - cleanup 掉新进程
   * - 对仍在跑的新回合触发 onExit（会把状态机打回 idle、拆掉进度条）
   * - pump 打断新回合
   */
  private handleProcExit(proc: ChildProcess, gen: number, code: number | null): void {
    const turnForGen = this.activeTurn?.gen === gen ? this.activeTurn : null;
    if (!this.isCurrent(proc, gen)) {
      if (turnForGen) {
        this.activeTurn = null;
        this.settleTurn(turnForGen, "reject", new Error(`persistent process exited mid-turn (code=${code})`));
      }
      return;
    }
    // A2：带 --resume 的进程在宽限期内、且还没吐出任何合法流事件就退出 =
    // resume 失败（坏/过期 session id，Claude Code 打错误立即退出）。清 id +
    // 在途回合放回队首——随后的 pump 用全新会话重 spawn，用户消息不经 A1 重试
    // 照常送达；上层状态机/守卫/进度条无感（不触发 onExit，否则会把刚 arm 的
    // 回合守卫拆掉）。spawnSawEvent 已亮说明会话确实打开过——那是普通 crash，
    // 保留已学到的 sessionId 让下次 spawn 继续续接。
    const resumeFailed =
      this.spawnResumeId !== undefined && !this.spawnSawEvent && Date.now() - this.spawnedAt < this.resumeGraceMs();
    if (resumeFailed) this.discardFailedResume(`exited within ${this.resumeGraceMs()}ms (code=${code})`);
    const wasBusy = this.busy;
    console.log(
      `${this.tag()} exited code=${code}${wasBusy ? (resumeFailed ? " (mid-turn, requeued after failed resume)" : " (mid-turn, turn rejected for retry)") : ""}`,
    );
    this.activeTurn = null;
    this.cleanup();
    if (resumeFailed) {
      this.requeueTurn(turnForGen);
    } else {
      if (wasBusy || turnForGen) {
        this.settleTurn(turnForGen, "reject", new Error(`persistent process exited mid-turn (code=${code})`));
      }
      try {
        this.opts.onExit?.();
      } catch {
        /* 回调失败不阻断退出处理 */
      }
    }
    this.pump();
  }

  private handleProcError(proc: ChildProcess, gen: number, err: Error): void {
    if (!this.isCurrent(proc, gen)) {
      const turnForGen = this.activeTurn?.gen === gen ? this.activeTurn : null;
      if (turnForGen) {
        this.activeTurn = null;
        this.settleTurn(turnForGen, "reject", err);
      }
      return;
    }
    console.error(`${this.tag()} proc error:`, err.message);
    // 防御「只 error 不 exit」导致回合 Promise 永久挂起。先 cleanup 让随后
    // 的 exit 走 stale 分支，因此本路径必须自己 onExit + pump。
    // A2：resume 宽限期内的 error 视同 resume 失败（同 handleProcExit 早退
    // 路径）；已见合法流事件的按普通 crash 处理，保留 sessionId 续接。
    const resumeFailed =
      this.spawnResumeId !== undefined && !this.spawnSawEvent && Date.now() - this.spawnedAt < this.resumeGraceMs();
    if (resumeFailed) this.discardFailedResume(`proc error: ${err.message}`);
    const turn = this.activeTurn?.gen === gen ? this.activeTurn : null;
    this.activeTurn = null;
    this.cleanup();
    if (resumeFailed) {
      this.requeueTurn(turn);
    } else {
      this.settleTurn(turn, "reject", err);
      try {
        this.opts.onExit?.();
      } catch {
        /* 回调失败不阻断错误处理 */
      }
    }
    this.pump();
  }

  private resumeGraceMs(): number {
    return this.opts.resumeGraceMs ?? loadDaemonEnv().resumeGraceMs;
  }

  /**
   * A2：resume 失败判定收口——清本实例持有的 id 并通知上层清 store；
   * spawnResumeId 清零后下一次 spawnProc 自然落全新会话。
   */
  private discardFailedResume(why: string): void {
    const failed = this.spawnResumeId;
    this.spawnResumeId = undefined;
    if (!failed) return;
    if (this.sessionId === failed) this.sessionId = undefined;
    console.warn(
      `${this.tag()} resume of session ${failed.slice(0, 8)} failed (${why}); continuing with a fresh session`,
    );
    try {
      this.opts.onResumeFailed?.(failed);
    } catch {
      /* 上层清理是旁路 */
    }
  }

  /** A2：resume 失败时在途回合不放逐——放回队首，由 fresh spawn 继续送达。 */
  private requeueTurn(turn: QueuedTurn | null): void {
    if (turn && !turn.settled) this.queue.unshift(turn);
  }

  /** P1.12：卸掉当前进程上我们挂的监听。已入队 emit 仍靠 isCurrent/gen 忽略。 */
  private detachProcListeners(): void {
    const b = this.bound;
    if (!b) return;
    this.bound = null;
    b.proc.stdout?.off("data", b.onStdout);
    b.proc.stderr?.off("data", b.onStderr);
    b.proc.off("exit", b.onExit);
    b.proc.off("error", b.onError);
  }

  private clearTurnTimer(): void {
    if (this.turnTimer) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
    }
  }

  private clearAllPendingControls(reason: ClaudeControlClearReason): void {
    if (this.pendingControls.size === 0) return;
    const ids = [...this.pendingControls.keys()];
    for (const [, entry] of this.pendingControls) {
      clearTimeout(entry.timer);
    }
    this.pendingControls.clear();
    for (const id of ids) {
      try {
        this.opts.onControlCleared?.(id, reason);
      } catch {
        /* 旁路回调抛错不影响主链路 */
      }
    }
  }

  private writeControlResponse(
    requestId: string,
    decision: ClaudeControlDecision,
    fallbackInput?: Record<string, unknown>,
  ): boolean {
    const stdin = this.proc?.stdin;
    if (!stdin || !this.alive) return false;
    const responsePayload =
      decision.behavior === "allow"
        ? { behavior: "allow", updatedInput: decision.updatedInput ?? fallbackInput ?? {} }
        : { behavior: "deny", message: decision.message || "Denied by owner in Slock" };
    const line =
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: responsePayload,
        },
      }) + "\n";
    try {
      stdin.write(line);
      return true;
    } catch (err) {
      console.warn(`${this.tag()} control_response write failed:`, errMessage(err));
      return false;
    }
  }

  private cleanup() {
    this.clearTurnTimer();
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    this.clearAllPendingControls("exit");
    this.openToolUseIds.clear();
    this.activeBgTasks.clear();
    this.detachProcListeners();
    this.proc = null;
    this.alive = false;
    this.busy = false;
    this.starting = false;
    this.buf = "";
  }

  // 入队一条用户消息（串行执行）。返回回合级 Promise：
  // result 事件 → resolve；进程 mid-turn 退出 / spawn 失败 → reject（供 A1 队列重试）。
  // P1-5：支持纯文本或 content 块数组（含 base64 image block）。
  send(userContent: ClaudeUserContent): Promise<void> {
    return this.sendTurn(userContent).then(() => undefined);
  }

  /** P0-2 / P1-5：回合级发送并携带完整终态元数据（cancelled=true 供 claude-runtime 映射 status="cancelled"） */
  sendTurn(userContent: ClaudeUserContent): Promise<PersistentTurnOutcome> {
    return new Promise<PersistentTurnOutcome>((resolve, reject) => {
      this.queue.push({ content: userContent, resolve, reject });
      this.pump();
    });
  }

  /**
   * P0-2：机主应答挂起的 `can_use_tool` / `AskUserQuestion`。
   * 返回 true 表示已成功写入 stdin；所有挂起项清空后自动恢复沉默看门狗。
   */
  resolveControl(requestId: string, decision: ClaudeControlDecision): boolean {
    const entry = this.pendingControls.get(requestId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pendingControls.delete(requestId);
    const ok = this.writeControlResponse(requestId, decision, entry.req.input);
    try {
      this.opts.onControlCleared?.(requestId, "resolved");
    } catch {
      /* ignore */
    }
    if (this.busy && this.pendingControls.size === 0) {
      this.armTurnTimer();
    }
    return ok;
  }

  /** P0-2：驳回当前挂起的全部 `control_request`（发 deny 解挂 CLI，不杀会话） */
  dismissControls(message = "Dismissed by owner in Slock"): boolean {
    if (this.pendingControls.size === 0) return false;
    const ids = [...this.pendingControls.keys()];
    let any = false;
    for (const id of ids) {
      if (this.resolveControl(id, { behavior: "deny", message })) any = true;
    }
    return any;
  }

  /**
   * P1-7：判断当前常驻进程是否存在存活中的后台任务（`run_in_background` / `task_started`）。
   * 超过 `bgTaskMaxAgeMs`（默认 2h）的陈旧条目自动过期，防异常孤儿任务永久阻断空闲回收。
   */
  hasActiveBackgroundTasks(now = Date.now()): boolean {
    if (!this.alive || this.activeBgTasks.size === 0) return false;
    const maxAge = this.opts.bgTaskMaxAgeMs ?? 2 * 60 * 60 * 1000;
    for (const [id, entry] of this.activeBgTasks.entries()) {
      if (now - entry.startedAt > maxAge) this.activeBgTasks.delete(id);
    }
    return this.activeBgTasks.size > 0;
  }

  /** P1-7：跟踪流事件中的工具开闭（tool_use/tool_result）与后台任务启停（run_in_background/task_*） */
  private trackToolAndBgLifecycle(ev: ClaudeStreamEvent): boolean {
    const hadOpenTools = this.openToolUseIds.size > 0;
    if (ev.type === "assistant") {
      const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
      for (const b of blocks) {
        if (!isPlainObject(b) || b.type !== "tool_use") continue;
        const toolId = typeof b.id === "string" && b.id ? b.id : undefined;
        const toolName = typeof b.name === "string" ? b.name : "";
        const input = isPlainObject(b.input) ? b.input : undefined;
        if (toolId) this.openToolUseIds.add(toolId);
        if (input?.run_in_background === true) {
          const bgKey = toolId ?? `bg_${++this.bgSeq}`;
          this.activeBgTasks.set(bgKey, { startedAt: Date.now(), label: toolName || "background" });
        }
        if (toolName === "TaskStop" && typeof input?.task_id === "string" && input.task_id) {
          this.activeBgTasks.delete(input.task_id);
        }
      }
    } else if (ev.type === "user") {
      const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
      for (const b of blocks) {
        if (!isPlainObject(b) || b.type !== "tool_result") continue;
        if (typeof b.tool_use_id === "string" && b.tool_use_id) {
          this.openToolUseIds.delete(b.tool_use_id);
        }
      }
    } else if (ev.type === "system") {
      if (ev.subtype === "task_started") {
        if (typeof ev.tool_use_id === "string" && ev.tool_use_id) {
          this.activeBgTasks.delete(ev.tool_use_id);
        }
        const taskId = typeof ev.task_id === "string" && ev.task_id ? ev.task_id : `bg_${++this.bgSeq}`;
        const label =
          typeof ev.description === "string" && ev.description ? ev.description : (ev.summary ?? "background task");
        this.activeBgTasks.set(taskId, { startedAt: Date.now(), label });
      } else if (
        ev.subtype === "task_notification" ||
        ev.subtype === "task_completed" ||
        ev.subtype === "task_stopped"
      ) {
        if (typeof ev.task_id === "string" && ev.task_id) this.activeBgTasks.delete(ev.task_id);
        if (typeof ev.tool_use_id === "string" && ev.tool_use_id) this.activeBgTasks.delete(ev.tool_use_id);
      }
    } else if (ev.type === "result") {
      this.openToolUseIds.clear();
    }
    return hadOpenTools !== this.openToolUseIds.size > 0;
  }

  /**
   * P0-2：停止当前回合但保留温进程（对齐 bridge WP11 契约）：
   * - 无活动回合 → `"idle"`；
   * - 向 stdin 写 `control_request(subtype:"interrupt")`（同回合幂等只发一次），
   *   清理所有挂起审批；宽限期内收到 `result`（2.1.325 实测 ~50-400ms 返回
   *   `error_during_execution`）→ 回合以 `{ cancelled: true }` 正常收口，返回 `"cancelled"`；
   * - 进程中途死亡 / 宽限超时 → 杀进程并 reject（`agent-stopped` 不触发 A1 重试），返回 `"killed"`。
   */
  async cancelTurn(_reason: string): Promise<CancelTurnResult> {
    const turn = this.activeTurn;
    if (!turn || turn.settled) return "idle";
    if (!this.proc || !this.alive || !this.proc.stdin) return "killed";
    if (!turn.cancelSent) {
      turn.cancelSent = true;
      // 2.1.325 实测：发 interrupt 会立即在 CLI 侧取消挂起的 can_use_tool（~51ms），无需再补 deny
      this.clearAllPendingControls("cancelled");
      const reqId = `int_${++this.ctrlSeq}`;
      const frame =
        JSON.stringify({ type: "control_request", request_id: reqId, request: { subtype: "interrupt" } }) + "\n";
      try {
        this.proc.stdin.write(frame);
      } catch (err) {
        const proc = this.proc;
        this.activeTurn = null;
        this.settleTurn(
          turn,
          "reject",
          new DispatchError("agent-stopped", `stdin write failed on interrupt: ${errMessage(err)}`),
        );
        this.cleanup();
        try {
          proc?.kill();
        } catch {
          /* ignore */
        }
        this.pump();
        return "killed";
      }
    }
    const grace = this.opts.cancelGraceMs ?? CANCEL_TURN_GRACE_MS;
    let settledAs: "resolved" | "rejected" | null = null;
    await new Promise<void>((res) => {
      const timer = setTimeout(() => {
        if (settledAs === null) res();
      }, grace);
      (turn.settleWaiters ??= []).push((ok) => {
        settledAs = ok ? "resolved" : "rejected";
        clearTimeout(timer);
        res();
      });
    });
    if (settledAs === "resolved") return "cancelled";
    if (settledAs === "rejected") return "killed";
    // 宽限超时：CLI 未吐出 result → 杀进程兜底；用非重试码 agent-stopped 防止已取消消息被 A1 重投
    if (this.activeTurn === turn && !turn.settled) {
      const proc = this.proc;
      this.activeTurn = null;
      this.settleTurn(
        turn,
        "reject",
        new DispatchError("agent-stopped", `cancelTurn not answered within ${grace}ms — killing claude process`),
      );
      this.cleanup();
      try {
        proc?.kill();
      } catch {
        /* ignore */
      }
      this.pump();
    }
    return "killed";
  }

  private pump(): void {
    if (this.busy || this.starting) return;
    const next = this.queue.shift();
    if (next === undefined) return;
    if (!this.proc || !this.alive) {
      if (!this.spawnProc()) {
        console.error(`${this.tag()} cannot spawn, rejecting turn`);
        this.settleTurn(next, "reject", new Error("cannot spawn persistent claude process"));
        return;
      }
      this.starting = true;
      this.queue.unshift(next); // 放回队列，启动就绪后重试
      if (this.startupTimer) clearTimeout(this.startupTimer);
      this.startupTimer = setTimeout(() => {
        this.startupTimer = null;
        this.starting = false;
        this.pump();
      }, this.opts.startupDelayMs ?? 1000);
      return;
    }
    const stdin = this.proc?.stdin;
    if (!stdin) {
      console.error(`${this.tag()} no stdin`);
      this.settleTurn(next, "reject", new Error("persistent process has no stdin"));
      return;
    }
    this.busy = true;
    this.openToolUseIds.clear();
    next.gen = this.procGen;
    this.activeTurn = next;
    const payload = JSON.stringify({ type: "user", message: { role: "user", content: next.content } }) + "\n";
    stdin.write(payload);
    this.armTurnTimer();
  }

  /**
   * 不活跃超时（卡死保护）：默认 300s（SLOCK_PERSISTENT_TURN_MS 覆盖），
   * **每个 stream-json 事件到达都会重置**——语义是「沉默超时」而非「回合绝对
   // 时长上限」。理由（2026-08-18 真机两轮测试）：
   * - 绝对时长两头不讨好：正常多工具回合超阈值被误杀（第一轮 60s 的教训），
   *   而 curl 无 --max-time 挂死又要等满整个阈值才恢复（第二轮实测）。
   * - stream-json verbose 模式下干活的 agent 几乎持续有事件（assistant block /
   *   tool_result / result），沉默 N 秒 ≈ 工具调用挂死，是强卡死信号。
   * - Claude Code 2.1.274 在长 Bash 工具执行中约每 30s 发一次 `tool_progress`
   *   JSON 心跳（40s Bash 实测）；重置发生在 `asClaudeStreamEvent` 收窄之前，
   *   这类未知心跳类型同样能续命回合，300s 默认不变。
   * 已知边界：单个超大 thinking block 若超过阈值无输出会被误杀——真遇到了
   * 调大 SLOCK_PERSISTENT_TURN_MS，不要改回绝对时长。
   *
   * P0-2：当存在挂起的 host 审批（`pendingControls.size > 0`）时，沉默看门狗暂停，
   * 改由每条审批各自的 `approvalTimeoutMs` 接管（超时自动 deny 解挂，不误杀进程）。
   *
   * P0.1：超时只负责 settle 当前回合 + cleanup + kill。后续 pump 可以立刻换
   * 新进程；旧进程迟到的 exit/error/stdout 凭 gen 校验全部忽略。
   * 不在这里调 onExit——send() reject 后由 dispatch catch 解封状态机；若此时
   * 已有新回合 in-flight，onExit 会误伤它。
   */
  private armTurnTimer(): void {
    this.clearTurnTimer();
    if (this.pendingControls.size > 0) return;
    const baseTimeout = this.opts.turnTimeoutMs ?? loadDaemonEnv().persistentTurnMs;
    const toolTimeout = this.opts.toolTimeoutMs ?? loadDaemonEnv().persistentToolMs;
    // P1-7：存在未闭合 tool_use 时启用工具感知长阈值（默认 30min），避免 relay 无心跳误杀长命令
    const timeout = this.openToolUseIds.size > 0 ? Math.max(baseTimeout, toolTimeout) : baseTimeout;
    const turn = this.activeTurn;
    const gen = this.procGen;
    this.turnTimer = setTimeout(() => {
      // 过期回调可能在 clearTimeout 之前已入队；必须仍是「同一回合 + 同一进程代次」。
      // 只比 gen 不够：同进程上下一回合也会绑同一个 gen。
      if (this.procGen !== gen || this.activeTurn !== turn) return;
      console.warn(`${this.tag()} no stream events for ${timeout / 1000}s mid-turn, killing process`);
      const proc = this.proc;
      this.activeTurn = null;
      this.settleTurn(turn, "reject", new Error("persistent process exited mid-turn (silence-timeout)"));
      // 先 cleanup（this.proc=null）再 kill：同步/同 tick 的 exit 走 stale 分支，
      // 不会 onExit / 不会误伤随后 pump 出来的新回合。
      this.cleanup();
      try {
        proc?.kill();
      } catch {
        /* ignore */
      }
      this.pump();
    }, timeout);
  }

  /** P0-2：处理 CLI 发来的 `control_request`（如 `can_use_tool` / `AskUserQuestion`） */
  private handleInboundControlRequest(parsed: Record<string, unknown>): void {
    this.spawnSawEvent = true;
    const requestId = typeof parsed.request_id === "string" ? parsed.request_id : "";
    const reqObj = isPlainObject(parsed.request) ? parsed.request : null;
    if (!requestId || !reqObj) return;
    const subtype = typeof reqObj.subtype === "string" ? reqObj.subtype : "";
    if (
      subtype !== "can_use_tool" ||
      this.opts.permissionMode !== "host" ||
      !this.opts.onControlRequest ||
      !this.activeTurn ||
      this.activeTurn.cancelSent
    ) {
      this.writeControlResponse(requestId, {
        behavior: "deny",
        message: "Permission prompt denied (no interactive host handler)",
      });
      return;
    }
    const ctrlReq: ClaudeControlRequest = {
      requestId,
      subtype,
      toolName: typeof reqObj.tool_name === "string" ? reqObj.tool_name : undefined,
      displayName: typeof reqObj.display_name === "string" ? reqObj.display_name : undefined,
      toolUseId: typeof reqObj.tool_use_id === "string" ? reqObj.tool_use_id : undefined,
      description: typeof reqObj.description === "string" ? reqObj.description : undefined,
      input: isPlainObject(reqObj.input) ? reqObj.input : undefined,
      decisionReason: typeof reqObj.decision_reason === "string" ? reqObj.decision_reason : undefined,
      requiresUserInteraction:
        typeof reqObj.requires_user_interaction === "boolean" ? reqObj.requires_user_interaction : undefined,
      raw: reqObj,
    };
    // 审批挂起期间暂停 300s 沉默看门狗，换挂单条审批超时（到期自动 deny 解挂，不杀进程）
    this.clearTurnTimer();
    const approvalTimeout = this.opts.approvalTimeoutMs ?? loadDaemonEnv().approvalTimeoutMs;
    const gen = this.procGen;
    const timer = setTimeout(() => {
      if (this.procGen !== gen || !this.pendingControls.has(requestId)) return;
      this.pendingControls.delete(requestId);
      console.warn(
        `${this.tag()} approval ${requestId.slice(0, 8)} timed out after ${approvalTimeout}ms, auto-denying`,
      );
      this.writeControlResponse(requestId, { behavior: "deny", message: "Approval timed out in Slock" }, ctrlReq.input);
      try {
        this.opts.onControlCleared?.(requestId, "timeout");
      } catch {
        /* ignore */
      }
      if (this.busy && this.pendingControls.size === 0) {
        this.armTurnTimer();
      }
    }, approvalTimeout);
    this.pendingControls.set(requestId, { req: ctrlReq, timer });
    try {
      this.opts.onControlRequest(ctrlReq);
    } catch (err) {
      console.warn(`${this.tag()} onControlRequest threw, auto-denying:`, errMessage(err));
      clearTimeout(timer);
      this.pendingControls.delete(requestId);
      this.writeControlResponse(requestId, { behavior: "deny", message: "Host approval handler error" }, ctrlReq.input);
      if (this.busy && this.pendingControls.size === 0) {
        this.armTurnTimer();
      }
    }
  }

  private onStdout(chunk: string): void {
    this.buf += chunk;
    // 防无换行异常输出无限增长，最多保留尾部 1MB
    const MAX_BUF = 1024 * 1024;
    if (this.buf.length > MAX_BUF) {
      console.warn(`${this.tag()} stdout buffer >1MB, truncating`);
      this.buf = this.buf.slice(-MAX_BUF);
    }
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        // P0-2：control_request / control_response 在 stream-json 窄联合之外先拦截处理
        if (isPlainObject(parsed)) {
          if (parsed.type === "control_request") {
            this.handleInboundControlRequest(parsed);
            continue;
          }
          if (parsed.type === "control_response") {
            this.spawnSawEvent = true;
            if (this.busy && this.pendingControls.size === 0) this.armTurnTimer();
            continue;
          }
        }
        // 不活跃超时续命：回合进行中且无挂起审批时，任何合法 JSON 行都重置计时（见 armTurnTimer 注释）。
        // 重置刻意发生在 asClaudeStreamEvent 收窄之前——Claude Code 2.1.274 的
        // `tool_progress` 心跳（长 Bash 约 30s 一次）不在已知联合内，若先收窄
        // 再重置，长工具会被误判沉默而误杀。
        if (this.busy && this.pendingControls.size === 0) this.armTurnTimer();
        const ev = asClaudeStreamEvent(parsed);
        if (ev) {
          // A2：resume 的进程首个流事件就是 error = 会话没打开（坏 --resume 的
          // 另一种失败形态，与「宽限期内退出」等价）。清 id、杀进程、在途回合
          // 回队——pump 换全新会话。该 error 事件不上抛：尤其 result 形 error
          // 会被当成回合边界误 resolve 在途回合。
          // P0-2：若本回合已主动发过 cancelSent，首事件 error_during_execution 是中断结果而非坏 resume。
          if (this.spawnResumeId && !this.spawnSawEvent && !this.activeTurn?.cancelSent && isStreamErrorEvent(ev)) {
            this.discardFailedResume("first stream event is an error");
            const turn = this.activeTurn;
            this.activeTurn = null;
            const proc = this.proc;
            this.cleanup();
            this.requeueTurn(turn);
            try {
              proc?.kill();
            } catch {
              /* ignore */
            }
            this.pump();
            return;
          }
          this.spawnSawEvent = true;
          // P1-7：跟踪 tool_use/tool_result 开闭与后台任务启停；若工具开闭态切换则按新阈值重装看门狗
          const toolStateChanged = this.trackToolAndBgLifecycle(ev);
          if (toolStateChanged && this.busy && this.pendingControls.size === 0 && ev.type !== "result") {
            this.armTurnTimer();
          }
          // A2：学到本进程 session_id——之后若进程被杀（沉默超时 / crash），
          // 下一次 spawnProc 用 --resume 接回同一会话，不丢记忆。
          if (ev.type === "system" && typeof ev.session_id === "string" && ev.session_id) {
            // 每个 system 事件都带 session_id——确认日志只在首个 system 事件打一次。
            // 注意不能用 !this.sessionId 判首次：resume 合法时 sessionId 仍持有目标 id。
            if (this.spawnResumeId && !this.spawnResumeLogged) {
              this.spawnResumeLogged = true;
              if (ev.session_id === this.spawnResumeId) {
                console.log(`${this.tag()} resumed session ${ev.session_id.slice(0, 8)}`);
              } else {
                console.warn(
                  `${this.tag()} resume produced new session ${ev.session_id.slice(0, 8)} (expected ${this.spawnResumeId.slice(0, 8)})`,
                );
              }
            }
            this.sessionId = ev.session_id;
          }
          // P0-1：init 观察——学到 permissionMode + mcp_servers（plugin server 只在这
          // 出现，落学习缓存后下次 spawn 自动进白名单）。旁路性质，全 try/catch。
          if (ev.type === "system" && (ev as { subtype?: string }).subtype === "init") {
            try {
              this.observeInit(ev as { permissionMode?: unknown; mcp_servers?: unknown });
            } catch {
              /* 观察旁路不影响主链路 */
            }
          }
          const turnCancelled = Boolean(
            ev.type === "result" && this.activeTurn?.cancelSent && ev.subtype !== "success",
          );
          if (this.opts.onStreamEvent) {
            try {
              this.opts.onStreamEvent(ev, turnCancelled ? { turnCancelled: true } : undefined);
            } catch {
              /* 观察旁路抛错不影响主链路 */
            }
          }
          if (ev.type === "result") {
            // 一个用户回合结束——resolve 回合 Promise（A1 队列的 in-flight 至此完结）
            this.clearTurnTimer();
            this.clearAllPendingControls("exit");
            const turn = this.activeTurn;
            this.activeTurn = null;
            this.busy = false;
            this.settleTurn(turn, "resolve", undefined, turnCancelled ? { cancelled: true } : {});
            this.pump();
          }
        }
      } catch {
        /* 非 JSON 行忽略 */
      }
    }
  }

  stop(): void {
    const proc = this.proc;
    const err = new Error("persistent session stopped");
    this.settleTurn(this.activeTurn, "reject", err);
    this.activeTurn = null;
    for (const t of this.queue) this.settleTurn(t, "reject", err);
    this.queue = [];
    this.cleanup();
    try {
      proc?.kill();
    } catch {
      /* ignore */
    }
  }
}
