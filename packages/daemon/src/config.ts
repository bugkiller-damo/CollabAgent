/**
 * P1.10 统一配置层：daemon 进程级 `SLOCK_*` 的读取 / 校验 / 默认值。
 *
 * 评估报告（docs/2026-08-24/01-daemon-evaluation-report.md）P1.10：
 * 环境变量原先散落在 15+ 文件，缺默认值、类型与校验的集中来源。
 *
 * 纪律：
 * - **不在模块顶层冻成常量**。每次 `loadDaemonEnv()` 读一次传入的 env
 *   （默认 `process.env`），测试 `beforeEach` 改 `process.env` 即生效，
 *   不需要 `vi.resetModules()`。
 * - 非法 / 非正数回落到默认值（`Number.isFinite`），避免 `NaN` 静默关掉超时。
 * - 子进程注入键（`SLOCK_AGENT_ID` / `TOKEN` / `SERVER_URL` 等）不在此列：
 *   它们由 spawn 路径显式写入，MCP server / slock CLI 作为独立进程各自读取。
 * - `SLOCK_STATE_DIR`（H6，`.slock` 状态树整体搬迁）由 `private-dir.ts`
 *   的 `slockDir()` 在调用时直读——路径解析不是行为开关，不进本表。
 *
 * 不读的历史别名：`SLOCK_PERSISTENT_CLAUDE=1`（2026-08-18 起与默认 headless
 * 等价，保留兼容但不消费）；`SLOCK_ENV_WHITELIST=1`（P0.4 后与默认同为
 * whitelist，no-op）。
 */

import type { ClaudePermissionMode } from "@collabagent/shared";
import { parseClaudePermissionMode } from "@collabagent/shared";

// P0-3/G7：2.1.274 实测 `--effort` 接受 low|medium|high|xhigh|max 全五值
export type AgentEffort = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * P1-6：Claude `--model` / `--fallback-model` 合法值校验——
 * 放宽支持 `[1m]` 上下文别名（2.1.325 探针 #6 实测接受 `sonnet[1m]`）以及 Bedrock/Vertex
 * 模型 ID 中的 `:` / `/`；仍禁止以 `-` 开头（防旗标注入）及一切空白/shell 元字符。
 */
export const CLAUDE_MODEL_RE = /^[a-z0-9][a-z0-9._:/[\]-]{0,127}$/i;
export const isValidClaudeModel = (raw: string | undefined): raw is string =>
  typeof raw === "string" && CLAUDE_MODEL_RE.test(raw);

/** claude `--allowedTools` 默认集合（O12）。`SLOCK_AGENT_ALLOWED_TOOLS` 可覆盖。
 *  A7.4：补 Task/WebFetch/WebSearch/NotebookEdit/NotebookRead——A0 实测权限
 *  拒绝会即时返回（不挂回合），放行这些工具不再有无响应风险。
 *  P0-1：补 Skill/TaskOutput/TaskStop/WaitForMcpServers——2.1.274 实机探针
 *  显示 init.tools 的真实名是 TaskOutput/TaskStop（旧名 BashOutput/KillShell
 *  在该版本不存在，故不补）；保留所有旧名以兼容老版本 CLI。 */
export const DEFAULT_AGENT_ALLOWED_TOOLS =
  "Bash,Read,Write,Edit,MultiEdit,Glob,Grep,LS,TodoWrite,Task,WebFetch,WebSearch,NotebookEdit,NotebookRead,Skill,TaskOutput,TaskStop,WaitForMcpServers,mcp__slock";

export const DAEMON_ENV_DEFAULTS = {
  usePty: false,
  oneshotClaude: false,
  replyGuard: true,
  channelProgress: true,
  contextBuilder: true,
  multimodalAttachments: true,
  sessionResume: true,
  envInherit: false,
  envAllowProvider: null as boolean | null,
  envAllowDevParity: null as boolean | null,
  verbosePty: false,
  logPtyBus: true,
  idleReclaimMs: 1_800_000,
  stuckWarnMs: 90_000,
  quiesceMs: 20_000,
  dispatchInflightMs: 360_000,
  dispatchMaxRetries: 3,
  persistentTurnMs: 300_000,
  persistentToolMs: 1_800_000,
  startupTimeoutMs: 15_000,
  approvalTimeoutMs: 600_000,
  resumeGraceMs: 3_000,
  sessionCaptureDelayMs: 5_000,
  contextMaxMessages: 40,
  contextMaxChars: 8_000,
  contextToplevelMaxMessages: 8,
  contextToplevelMaxChars: 2_000,
  progressThrottleMs: 2_000,
  costBudgetUsd: null as number | null,
  costReport: true,
  agentAllowedTools: DEFAULT_AGENT_ALLOWED_TOOLS,
  agentDisallowedTools: "",
  claudePermissionProfile: "whitelist" as ClaudePermissionMode,
  allowUserMcp: true,
  agentEffort: "medium" as AgentEffort,
  agentFallbackModel: null as string | null,
  agentEnvExtra: [] as string[],
  forwardSubagentText: false,
  includeHookEvents: false,
  replayUserMessages: false,
  claudeSlashCommands: ["compact", "clear"] as string[],
  experimentalBridgeRuntimes: false,
  runtimeManifestPath: null as string | null,
} as const;

export type DaemonEnv = {
  /** `SLOCK_USE_PTY=1`：启用冻结的 PTY fallback（默认 headless） */
  usePty: boolean;
  /** `SLOCK_ONESHOT_CLAUDE=1`：headless 退到 claudePrint 一次性模式 */
  oneshotClaude: boolean;
  /** `SLOCK_REPLY_GUARD=0` 关闭「回合结束未发消息则代发」（WP4：只控
   *  Claude 路径——bridge runtime 的 finalText 代发不受此开关影响） */
  replyGuard: boolean;
  /** `SLOCK_CHANNEL_PROGRESS=0` 关频道内 ⏳ 进度（顶栏仍在） */
  channelProgress: boolean;
  /** `SLOCK_CONTEXT_BUILDER=0` 关闭线程追问历史注入 */
  contextBuilder: boolean;
  /** `SLOCK_MULTIMODAL_ATTACHMENTS=0` 关闭 P1-5 多模态图片内联与非图片附件自动下载到 inbox（默认开） */
  multimodalAttachments: boolean;
  /** `SLOCK_SESSION_RESUME=0` 关闭 `--resume`（PTY 与 headless persistent 共用；捕获仍开） */
  sessionResume: boolean;
  /** `SLOCK_ENV_INHERIT=1`：子进程全量继承 daemon env（排障回退） */
  envInherit: boolean;
  /**
   * P0-4：`SLOCK_ENV_ALLOW_PROVIDER=1|0`——显式开/关 provider 非敏感 env 组
   * （`ANTHROPIC_BASE_URL`/`ANTHROPIC_MODEL`/Bedrock/Vertex/`NODE_EXTRA_CA_CERTS`/非敏感 `CLAUDE_CODE_*`）。
   * 未设（`null`）时按权限档位决定：`whitelist` 默认关，`host`/`full` 默认开。
   */
  envAllowProvider: boolean | null;
  /**
   * P0-4：`SLOCK_ENV_ALLOW_DEV_PARITY=1|0`——显式开/关开发对等非敏感 env 组
   * （`SSH_AUTH_SOCK`/`GIT_SSH_COMMAND`/`PSModulePath`/`EDITOR`/非敏感 `DOCKER_*`/`KUBECONFIG`/`SSL_CERT_FILE` 等）。
   * 未设（`null`）时按权限档位决定：`whitelist` 默认关，`host`/`full` 默认开。
   */
  envAllowDevParity: boolean | null;
  /** `SLOCK_VERBOSE_PTY=1`：把 PTY 字节镜像到 stdout（PTY only，headless 无效） */
  verbosePty: boolean;
  /** `SLOCK_VERBOSE_PTY=0` 关闭 daemon-core 的 PTY bus 就绪日志；默认开（PTY only） */
  logPtyBus: boolean;
  /** `SLOCK_IDLE_RECLAIM_MS`：空闲回收超时 */
  idleReclaimMs: number;
  /** `SLOCK_STUCK_WARN_MS`：PTY working 过久警告（PTY only，headless 无效） */
  stuckWarnMs: number;
  /** `SLOCK_QUIESCE_MS`：PTY 静默兜底回合结束窗口（PTY only，headless 无效） */
  quiesceMs: number;
  /** `SLOCK_DISPATCH_INFLIGHT_MS`：A1 队列 in-flight 截止（默认 6min） */
  dispatchInflightMs: number;
  /** `SLOCK_DISPATCH_MAX_RETRIES`：A1 队列最大尝试次数 */
  dispatchMaxRetries: number;
  /** `SLOCK_PERSISTENT_TURN_MS`：PersistentClaude 沉默超时 */
  persistentTurnMs: number;
  /** `SLOCK_PERSISTENT_TOOL_MS`：P1-7 工具开洞期间（tool_use 未配 tool_result）的沉默看门狗阈值（默认 30min） */
  persistentToolMs: number;
  /** `SLOCK_STARTUP_TIMEOUT_MS`：P1-7 headless spawn 启动保护超时（默认 15s） */
  startupTimeoutMs: number;
  /** `SLOCK_APPROVAL_TIMEOUT_MS`：P0-2 host 档审批挂起超时（默认 10min；超时自动 deny 解挂） */
  approvalTimeoutMs: number;
  /** `SLOCK_RESUME_GRACE_MS`：resume 快速失败判定窗口（PTY 与 headless persistent 共用；测试向） */
  resumeGraceMs: number;
  /** `SLOCK_SESSION_CAPTURE_DELAY_MS`：捕获 sessionId 前等待（PTY only——headless 从流事件学 id，无捕获延迟；测试向） */
  sessionCaptureDelayMs: number;
  /** `SLOCK_CONTEXT_MAX_MESSAGES`：D1 线程历史条数上限 */
  contextMaxMessages: number;
  /** `SLOCK_CONTEXT_MAX_CHARS`：D1 线程历史字符上限 */
  contextMaxChars: number;
  /** `SLOCK_CONTEXT_TOPLEVEL_MAX_MESSAGES`：A3/§8.6 顶层 @ / DM 小预算上下文条数上限 */
  contextToplevelMaxMessages: number;
  /** `SLOCK_CONTEXT_TOPLEVEL_MAX_CHARS`：顶层 @ / DM 小预算上下文字符上限 */
  contextToplevelMaxChars: number;
  /** `SLOCK_PROGRESS_THROTTLE_MS`：频道进度条刷新节流 */
  progressThrottleMs: number;
  /** `SLOCK_COST_BUDGET_USD`：每 agent 每 UTC 日预算；未设 / 非正数 → 不熔断 */
  costBudgetUsd: number | null;
  /** `SLOCK_COST_REPORT=0`：关闭 daemon→server 成本上报（P1.24，默认开） */
  costReport: boolean;
  /** `SLOCK_AGENT_ALLOWED_TOOLS`：覆盖默认 `--allowedTools` */
  agentAllowedTools: string;
  /** `SLOCK_AGENT_DISALLOWED_TOOLS`：追加 `--disallowedTools`（P0-1，逗号分隔，所有档位生效） */
  agentDisallowedTools: string;
  /** `SLOCK_CLAUDE_PERMISSION_PROFILE`：daemon 默认档位 whitelist/host/full，非法/空 → whitelist */
  claudePermissionProfile: ClaudePermissionMode;
  /** `SLOCK_AGENT_ALLOW_USER_MCP=0`：关掉「用户 MCP server 前缀自动进白名单」（P0-1，默认开） */
  allowUserMcp: boolean;
  /** `SLOCK_AGENT_EFFORT`：`low` / `medium` / `high` / `xhigh` / `max`，非法回落 medium */
  agentEffort: AgentEffort;
  /** `SLOCK_AGENT_FALLBACK_MODEL`：P1-6 主模型过载/不可用时传给 `--fallback-model`（经 isValidClaudeModel 校验） */
  agentFallbackModel: string | null;
  /**
   * `SLOCK_ENV_EXTRA`：逗号/空格分隔的额外 env 键名白名单（A7.5）——
   * 在 agent-env-whitelist 基础上追加放行这些键的当前值；`SLOCK_*` 开头或
   * `_KEY`/`_TOKEN`/`_SECRET` 结尾的名字会被拒（防凭据外泄）。
   */
  agentEnvExtra: string[];
  /** P1-8：`SLOCK_FORWARD_SUBAGENT_TEXT=1` 传 `--forward-subagent-text`，让 Task 子代理文本/思考流进入观察帧 */
  forwardSubagentText: boolean;
  /** P1-8：`SLOCK_INCLUDE_HOOK_EVENTS=1` 传 `--include-hook-events`，让用户 hook 生命周期事件进入观察帧 */
  includeHookEvents: boolean;
  /** P2-10：`SLOCK_REPLAY_USER_MESSAGES=1` 传 `--replay-user-messages`，让 CLI 在 stdout 回显已投递的 user 帧作回执 */
  replayUserMessages: boolean;
  /** P1-9：`SLOCK_CLAUDE_SLASH_COMMANDS` 允许经 Slock 透传给 Claude 的 slash 命令白名单（默认 compact,clear；设 none 关闭） */
  claudeSlashCommands: string[];
  /** `SLOCK_EXPERIMENTAL_BRIDGE_RUNTIMES=1`：上报本机 bridge entrypoint probe */
  experimentalBridgeRuntimes: boolean;
  /** `SLOCK_RUNTIME_MANIFEST`：覆盖 `<slockDir()>/runtimes.json` */
  runtimeManifestPath: string | null;
};

/** 正整数（含「必须 >0」的毫秒/条数）。非法 / ≤0 → fallback。 */
export const parsePositiveInt = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

/** 非负整数（0 合法，如节流关到 0）。非法 / <0 → fallback。 */
export const parseNonNegativeInt = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};

/** 未设置 / 非正数 → 不熔断（opt-in）。 */
export const parseCostBudgetUsd = (raw: string | undefined = process.env.SLOCK_COST_BUDGET_USD): number | null => {
  if (raw == null || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** A7.5：解析 `SLOCK_ENV_EXTRA` 这类「键名列表」env——逗号/空格分隔、
 *  去重、只保留合法环境变量名（`[A-Za-z_][A-Za-z0-9_]*`），非法项静默丢弃。 */
export const parseEnvNameList = (raw: string | undefined): string[] => [
  ...new Set(
    (raw ?? "")
      .split(/[\s,]+/)
      .map((v) => v.trim())
      .filter((v) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(v)),
  ),
];

const AGENT_EFFORTS: readonly AgentEffort[] = ["low", "medium", "high", "xhigh", "max"];

const parseAgentEffort = (raw: string | undefined): AgentEffort => {
  const v = (raw || DAEMON_ENV_DEFAULTS.agentEffort).toLowerCase() as AgentEffort;
  return AGENT_EFFORTS.includes(v) ? v : DAEMON_ENV_DEFAULTS.agentEffort;
};

const parseOptionalBool = (raw: string | undefined): boolean | null => {
  if (raw === "1") return true;
  if (raw === "0") return false;
  return null;
};

/**
 * 从 env 解析完整 daemon 配置。调用方可传入伪造 env（测试）；
 * 缺省读 `process.env`。
 */
export const loadDaemonEnv = (env: NodeJS.ProcessEnv = process.env): DaemonEnv => {
  const tools = (env.SLOCK_AGENT_ALLOWED_TOOLS || DEFAULT_AGENT_ALLOWED_TOOLS).trim();
  return {
    usePty: env.SLOCK_USE_PTY === "1",
    oneshotClaude: env.SLOCK_ONESHOT_CLAUDE === "1",
    replyGuard: env.SLOCK_REPLY_GUARD !== "0",
    channelProgress: env.SLOCK_CHANNEL_PROGRESS !== "0",
    contextBuilder: env.SLOCK_CONTEXT_BUILDER !== "0",
    multimodalAttachments: env.SLOCK_MULTIMODAL_ATTACHMENTS !== "0",
    sessionResume: env.SLOCK_SESSION_RESUME !== "0",
    envInherit: env.SLOCK_ENV_INHERIT === "1",
    envAllowProvider: parseOptionalBool(env.SLOCK_ENV_ALLOW_PROVIDER),
    envAllowDevParity: parseOptionalBool(env.SLOCK_ENV_ALLOW_DEV_PARITY),
    verbosePty: env.SLOCK_VERBOSE_PTY === "1",
    logPtyBus: env.SLOCK_VERBOSE_PTY !== "0",
    idleReclaimMs: parsePositiveInt(env.SLOCK_IDLE_RECLAIM_MS, DAEMON_ENV_DEFAULTS.idleReclaimMs),
    stuckWarnMs: parsePositiveInt(env.SLOCK_STUCK_WARN_MS, DAEMON_ENV_DEFAULTS.stuckWarnMs),
    quiesceMs: parsePositiveInt(env.SLOCK_QUIESCE_MS, DAEMON_ENV_DEFAULTS.quiesceMs),
    dispatchInflightMs: parsePositiveInt(env.SLOCK_DISPATCH_INFLIGHT_MS, DAEMON_ENV_DEFAULTS.dispatchInflightMs),
    dispatchMaxRetries: parsePositiveInt(env.SLOCK_DISPATCH_MAX_RETRIES, DAEMON_ENV_DEFAULTS.dispatchMaxRetries),
    persistentTurnMs: parsePositiveInt(env.SLOCK_PERSISTENT_TURN_MS, DAEMON_ENV_DEFAULTS.persistentTurnMs),
    persistentToolMs: parsePositiveInt(env.SLOCK_PERSISTENT_TOOL_MS, DAEMON_ENV_DEFAULTS.persistentToolMs),
    startupTimeoutMs: parsePositiveInt(env.SLOCK_STARTUP_TIMEOUT_MS, DAEMON_ENV_DEFAULTS.startupTimeoutMs),
    approvalTimeoutMs: parsePositiveInt(env.SLOCK_APPROVAL_TIMEOUT_MS, DAEMON_ENV_DEFAULTS.approvalTimeoutMs),
    resumeGraceMs: parsePositiveInt(env.SLOCK_RESUME_GRACE_MS, DAEMON_ENV_DEFAULTS.resumeGraceMs),
    sessionCaptureDelayMs: parsePositiveInt(
      env.SLOCK_SESSION_CAPTURE_DELAY_MS,
      DAEMON_ENV_DEFAULTS.sessionCaptureDelayMs,
    ),
    contextMaxMessages: parsePositiveInt(env.SLOCK_CONTEXT_MAX_MESSAGES, DAEMON_ENV_DEFAULTS.contextMaxMessages),
    contextMaxChars: parsePositiveInt(env.SLOCK_CONTEXT_MAX_CHARS, DAEMON_ENV_DEFAULTS.contextMaxChars),
    contextToplevelMaxMessages: parsePositiveInt(
      env.SLOCK_CONTEXT_TOPLEVEL_MAX_MESSAGES,
      DAEMON_ENV_DEFAULTS.contextToplevelMaxMessages,
    ),
    contextToplevelMaxChars: parsePositiveInt(
      env.SLOCK_CONTEXT_TOPLEVEL_MAX_CHARS,
      DAEMON_ENV_DEFAULTS.contextToplevelMaxChars,
    ),
    progressThrottleMs: parseNonNegativeInt(env.SLOCK_PROGRESS_THROTTLE_MS, DAEMON_ENV_DEFAULTS.progressThrottleMs),
    costBudgetUsd: parseCostBudgetUsd(env.SLOCK_COST_BUDGET_USD),
    costReport: env.SLOCK_COST_REPORT !== "0",
    agentAllowedTools: tools.length > 0 ? tools : DEFAULT_AGENT_ALLOWED_TOOLS,
    agentDisallowedTools: (env.SLOCK_AGENT_DISALLOWED_TOOLS ?? "").trim(),
    claudePermissionProfile: parseClaudePermissionMode(env.SLOCK_CLAUDE_PERMISSION_PROFILE) ?? "whitelist",
    allowUserMcp: env.SLOCK_AGENT_ALLOW_USER_MCP !== "0",
    agentEffort: parseAgentEffort(env.SLOCK_AGENT_EFFORT),
    agentFallbackModel: (() => {
      const v = env.SLOCK_AGENT_FALLBACK_MODEL?.trim();
      return v && isValidClaudeModel(v) ? v : null;
    })(),
    agentEnvExtra: parseEnvNameList(env.SLOCK_ENV_EXTRA),
    forwardSubagentText: env.SLOCK_FORWARD_SUBAGENT_TEXT === "1",
    includeHookEvents: env.SLOCK_INCLUDE_HOOK_EVENTS === "1",
    replayUserMessages: env.SLOCK_REPLAY_USER_MESSAGES === "1",
    claudeSlashCommands: (() => {
      const raw = env.SLOCK_CLAUDE_SLASH_COMMANDS;
      if (raw === undefined) return [...DAEMON_ENV_DEFAULTS.claudeSlashCommands];
      const trimmed = raw.trim().toLowerCase();
      if (!trimmed || trimmed === "none" || trimmed === "0") return [];
      return [
        ...new Set(
          trimmed
            .split(/[\s,]+/)
            .map((v) => v.replace(/^\//, "").trim())
            .filter((v) => /^[a-z][a-z0-9_-]{0,31}$/.test(v)),
        ),
      ];
    })(),
    experimentalBridgeRuntimes: env.SLOCK_EXPERIMENTAL_BRIDGE_RUNTIMES === "1",
    runtimeManifestPath: env.SLOCK_RUNTIME_MANIFEST?.trim() || null,
  };
};
