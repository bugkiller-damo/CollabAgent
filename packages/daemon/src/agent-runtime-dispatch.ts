import { buildChannelContextEnvelope, buildThreadContextEnvelope } from "./agent-context-builder.js";
import { buildConversationId } from "./agent-conversation-id.js";
import { type CostGateDecision, evaluateCostGate, type ICostTracker } from "./agent-cost-tracker.js";
import {
  createAgentDispatchQueue,
  type DispatchQueueItem,
  type DispatchResolveRef,
  mergeQueueContextText,
  mergeQueueMessages,
} from "./agent-dispatch-queue.js";
import { createSeqAllocator, type ObservationBus } from "./agent-observation.js";
import type { ProgressTurn } from "./agent-progress.js";
import type { AgentRuntimeOptions } from "./agent-runtime.js";
import { createWorkerCrashGuard, type IWorkerCrashGuard } from "./agent-runtime-crash-guard.js";
import type { ICredentialsClient } from "./agent-runtime-credentials.js";
import { dispatchHeadlessTurn } from "./agent-runtime-dispatch-headless.js";
import { dispatchPtyTurn } from "./agent-runtime-dispatch-pty.js";
import { createStreamTurnHandler, type TurnGuard } from "./agent-runtime-dispatch-stream.js";
import type { AgentRuntimeRegistry, AgentRuntimeSession } from "./agent-runtime-driver.js";
import type { IExitChain } from "./agent-runtime-exit.js";
import type { IRuntimeInterruptStore } from "./agent-runtime-interrupt-store.js";
import { createRuntimeManifestLoader } from "./agent-runtime-manifest.js";
import {
  type AgentRegistrationInfo,
  assertResolvedAgentRuntimeProfile,
  type ResolvedAgentRuntimeProfile,
  resolveAgentRuntimeProfile,
} from "./agent-runtime-profile.js";
import type { SpawnPtyForAgent } from "./agent-runtime-spawn.js";
import type { IAgentStateMachine } from "./agent-runtime-state.js";
import type { ITurnTracker } from "./agent-runtime-turn-tracker.js";
import type { IAgentSessionStore } from "./agent-session-store.js";
import type { IThreadSessionStore } from "./agent-thread-sessions.js";
import {
  buildBridgeDmPrompt,
  buildBridgeMessagePrompt,
  buildBridgePatrolPrompt,
  buildBridgeReminderPrompt,
  buildBridgeTriagePrompt,
} from "./bridge-turn-prompt.js";
import { parseClaudeSlashCommand } from "./claude-slash-commands.js";
import { loadDaemonEnv } from "./config.js";
import { DispatchError, errMessage } from "./errors.js";
import type { IIdleReclaimer } from "./idle-reclaimer.js";
import type { PostStartInputWriter } from "./post-start-input-writer.js";
import { type SarpTurnMessage, sarpResumeDecisionText } from "./sarp-protocol.js";

/** reminder.fire 负载（T2：kind='patrol' 时带 instructions 走巡检 prompt 模板） */
export interface ReminderFirePayload {
  /** Phase 2：reminder 稳定 ID——conversationId 的 reminder 分桶键 */
  id?: string;
  title?: string;
  channel?: string;
  kind?: string;
  instructions?: string;
}

/**
 * T2 巡检 prompt 模板（纯函数，便于单测）。
 * 设计:docs/2026-08-19/02-t2-agent-patrol-design.md §T2.3：
 * 任务指令 + 产出约定 + 沉默协议（沉默是正常产出，防止 cron 每次触发都刷屏）；
 * 明示「不要自我续期」——调度由系统负责，防循环放大（D4 prompt 侧保险）。
 */
export function buildPatrolPrompt(reminder: ReminderFirePayload): string {
  const reportWhere = reminder.channel
    ? `用 \`send_message\` 工具发到 ${reminder.channel}（target 严格用该值），没有该工具时退回` +
      ` \`echo "内容" | slock message send --target "${reminder.channel}"\``
    : `按你 MEMORY.md 里的约定选择频道，用 \`send_message\` 工具发出`;
  return [
    `【定时巡检】${reminder.title || "(未命名任务)"}`,
    ``,
    `任务指令：${reminder.instructions || reminder.title || "(无指令)"}`,
    ``,
    `产出约定：`,
    `- 有值得报告的发现 → ${reportWhere}。`,
    `- 没有值得报告的发现 → 直接结束回合，不发任何消息（沉默是正常产出）。`,
    `- 也不要发「无事可报」「已保持沉默」之类的确认消息——零输出就是沉默。`,
    `- 之前轮次已经报告过的内容不要重复报告。`,
    `- 不要为延续本任务给自己创建新提醒；调度由系统负责。`,
  ].join("\n");
}

/**
 * T8 分诊 prompt 模板（纯函数，便于单测）。
 * 设计:docs/2026-08-19/03-t8-manager-triage-design.md §T8.4：
 * 自己回 / dispatch_task 派单 / 沉默三选一；沉默是正常产出（与 T2 共享模式）。
 */
export function buildTriagePrompt(input: {
  channelName: string;
  replyTarget: string;
  senderName: string;
  content: string;
}): string {
  return [
    `【频道分诊】#${input.channelName} 来了一条新消息，没有人 @ 任何 agent。`,
    `来自 @${input.senderName}：${input.content}`,
    ``,
    `你是本频道的经理 agent，请判断：`,
    `- 该你处理 → 用 \`send_message\`（target="${input.replyTarget}"）直接回复`,
    `- 该别的 agent 处理 → 用 \`dispatch_task\` 派给合适的成员 agent（对方会自动收到通知开工）`,
    `- 无需 agent 介入（人类闲聊/纯围观/与职责无关）→ 直接结束回合，不发任何消息`,
    `拿不准先读上下文再定。沉默是正常产出，不要因为"来了消息"就硬回复。`,
  ].join("\n");
}

/** T8：triageAgents 里挑本机托管的经理；没有则不分诊（多 daemon 拓扑下由托管方接）。 */
export function pickLocalTriageAgent(triageAgents: unknown, hasAgent: (name: string) => boolean): string | undefined {
  if (!Array.isArray(triageAgents)) return undefined;
  return triageAgents.find((n): n is string => typeof n === "string" && hasAgent(n));
}

/** 无 turnSeed 路径（nudge/直派）的进程内序号——ms 时间戳 + 序号防同毫秒撞号 */
let nextFallbackTurnId = 1;

export interface IDispatch {
  /**
   * A4：kind 标注消息语义——入桶判别（分诊/巡检/守卫追问不与 @ 消息合并）
   * 并随 item 传到 armTurnGuard。缺省 "message"。
   */
  dispatchToAgent(
    agentName: string,
    channelName: string,
    userMsg: string,
    threadId?: string,
    kind?: DispatchQueueItem["kind"],
    /** Phase 2：来源稳定 ID（reminder.id 等）→ conversationId 分桶 */
    sourceId?: string,
    /** Phase 2：人类发送者名 → SARP turn.start.source.sender */
    sender?: string,
    /** WP7：人类消息原文与结构化附件（仅 kind="message" 生效，其余丢弃） */
    message?: SarpTurnMessage,
    /** WP7：本条的注入历史信封文本（bridge 回合 turn.start.contextText） */
    contextText?: string,
    /**
     * WP10：interrupt:resolve 恢复回合——携带 pending 记录的精确身份
     * （conversationId+interruptId）与结构化决定；队列内硬边界条目。
     */
    resolve?: DispatchResolveRef,
  ): Promise<void>;
  runAgent(
    agentName: string,
    channelName: string,
    replyTarget: string,
    senderName: string,
    content: string,
    threadId?: string,
    messageId?: string,
    /** WP7：deliver 透传的原始消息（text=不含附件摘要的 m.content + 结构化附件） */
    message?: SarpTurnMessage,
  ): Promise<void>;
  runAgentDm(
    agentName: string,
    replyTarget: string,
    senderName: string,
    content: string,
    /** WP7：deliver 透传的原始消息（同 runAgent） */
    message?: SarpTurnMessage,
  ): Promise<void>;
  runAgentReminder(agentName: string, reminder: ReminderFirePayload): Promise<void>;
  runAgentTriage(
    agentName: string,
    channelName: string,
    replyTarget: string,
    senderName: string,
    content: string,
    threadId?: string,
    messageId?: string,
  ): Promise<void>;
  /** P0.3：丢弃某 agent 的 pending（stop/unregister）；返回丢弃条数 */
  clearAgentQueue(agentName: string): number;
  /** P0.3：daemon 关闭时清掉全部队列与退避定时器 */
  disposeQueue(): void;
  /** P0.5：常驻进程被停/回收后清会话累计基线，避免新进程少记成本 */
  forgetSessionCost(agentName: string): void;
}

export interface DispatchDeps {
  options: AgentRuntimeOptions;
  stateMachine: IAgentStateMachine;
  turnTracker: ITurnTracker;
  exitChain: IExitChain;
  idleReclaimer: IIdleReclaimer;
  credentialsClient: ICredentialsClient;
  postStartWriter: PostStartInputWriter;
  spawnPtyForAgent: SpawnPtyForAgent;
  usePty: boolean;
  resolveAgentId(agentName: string): string | null;
  /** P0.3：stop/unregister/stopAll 递增；doDispatch 跨 await 后对照，防止复活已停 agent */
  getStopGeneration?(agentName: string): number;
  /** P0.3：spawn 完成后才发现已被 stop 时，拆掉刚拉起的进程 */
  abortAgentProcess?(agentName: string): void;
  /** agentName -> displayName/description/model/runtime/entrypoint（PTY 环境准备 + profile 解析源） */
  agentInfo: Map<string, AgentRegistrationInfo>;
  /** agentName -> runId 缓存（常驻 PTY） */
  runIdByAgent: Map<string, string>;
  /**
   * Phase 1：runtimeId → driver 注册表。doDispatch 先解析 agent 的 runtime
   * profile（runtime/model/entrypoint + identity + 配置错误），再按
   * profile.runtime 从 registry 取 driver——未注册 runtime 抛
   * runtime-unsupported（permanent）。
   */
  runtimeRegistry: AgentRuntimeRegistry;
  /**
   * Phase 1：agent → resolved runtime profile。缺省实现按 agentInfo +
   * 本机 manifest 解析；生产由 agent-runtime 注入（与 registerAgent 的
   * 身份失效判定共用同一 manifest loader）。
   */
  resolveRuntimeProfile?: (agentName: string) => ResolvedAgentRuntimeProfile;
  /**
   * Phase 1：agent → 已开会话/续接引用的 profile identity。dispatch 用它
   * 在复用前判失效；缺省由工厂自建（测试注入时可不传）。
   */
  sessionIdentities?: Map<string, string>;
  /** headless 常驻会话（Phase 0 起为 provider 中立的 AgentRuntimeSession） */
  persistentSessions: Map<string, AgentRuntimeSession>;
  /**
   * P1.12：headless 会话创建单飞（可选；缺省由工厂自建）。
   * 测试注入时可不传。
   */
  sessionCreates?: Map<string, Promise<AgentRuntimeSession>>;
  /**
   * A5：agentName → scoped token 签发时间戳（ms）。生产由 agent-runtime
   * 注入并在 tearDown/回收时清条目；缺省由工厂自建（测试用）。
   */
  credentialIssuedAt?: Map<string, number>;
  /** one-shot runtime 会话的 sessionRef 缓存（agent→上次会话 id，下次 send resume 用） */
  agentSessions: Map<string, string>;
  /**
   * A2：agent→sessionId 持久化（daemon-agent-sessions.json）——persistent
   * 路径 spawn 的 --resume 数据源 + init 事件回写目标。测试可不传（不续接）。
   */
  agentSessionStore?: IAgentSessionStore;
  /**
   * 门控投递反馈：消息因 agent 忙碌被排队时回调一次（daemon-core 经 WS 上报
   * server → 浏览器 toast"已缓冲，空闲后投递"）。可选，测试注入时可以不传。
   */
  onDeliveryQueued?: (agentName: string, channelName: string) => void;
  /**
   * 死信上报（A1 派发队列）：消息重试耗尽或入队即判不可投递（agent stopped/无 id）
   * 时回调。daemon-core 经 WS 上报 server，由 server 决定如何呈现——不再静默丢消息。
   */
  onDeliveryDeadLetter?: (agentName: string, channelName: string, err: unknown) => void;
  /** B1：headless 观察帧总线（agent-runtime 创建，persistent 路径发布帧） */
  observationBus?: ObservationBus;
  /**
   * C1：agent 工具调用生命周期上报（stream-json tool_use/tool_result 事件源）。
   * daemon-core 经 WS 上报 server 审计流。仅 headless 路径有结构化事件源，
   * PTY 路径不会触发（已知窗口，见 03 方案 §3.C1）。
   */
  onToolCall?: (
    agentName: string,
    info: { toolName?: string; toolUseId?: string; status: "pending" | "completed"; text?: string },
  ) => void;
  /**
   * 回复守卫代发（headless）：回合结束但 agent 没调 send_message 时，由 daemon
   * 以 agent 身份把最终正文发到频道（daemon-core 实现：mint scoped token + POST
   * /internal/agent/:id/send）。比追问省一整轮 LLM 且确定性送达。
   */
  onReplyMissing?: (agentName: string, channel: string, content: string) => void;
  /** D3：成本落库（缺省则只观察不记账） */
  costTracker?: ICostTracker;
  /** D3：超预算时往频道发熔断消息 */
  onCircuitBreak?: (agentName: string, channel: string, content: string) => void;
  /** D2：threadId → sessionId（独立 JSON；测试可不传） */
  threadSessions?: IThreadSessionStore;
  /**
   * Phase 2：待恢复 interrupt 持久化（§11.4，bridge runtime 专属）。
   * 派发前按 (agentId, conversationId) 取 pending resumeToken 附进
   * turn.start；turn 成功消费删除，interrupted 写新记录，失败保留。
   */
  interruptStore?: IRuntimeInterruptStore;
  /** D4：按 agent 绑定进度条发/改/删 */
  createProgressPoster?: (agentName: string) => import("./agent-progress.js").ProgressPoster;
  /** T4：顶栏 headline（不落库） */
  onProgress?: (agentName: string, channelName: string, headline: string, phase: "start" | "update" | "end") => void;
  /**
   * Phase 5：跨消息 crash-loop 熔断器（§15）。缺省由工厂自建；测试可注入
   * 缩短冷却/阈值。键为 (agentName, profile.identity)——manifest 修订
   * 变化自动复位。
   */
  crashGuard?: IWorkerCrashGuard;
  /**
   * 批次 C（P1.5）：entrypoint 运行诊断——bridge dispatch 的 worker 失败
   * 记 lastError（DispatchError 消息已含脱敏 stderr 尾），恢复成功记
   * lastOkAt 并清错。缺省不打点（测试可不传）。
   */
  diagnostics?: import("./runtime-diagnostics.js").IRuntimeDiagnostics;
  /** P0-2：回合内同步挂起的实时审批（Claude host 档）——转发至 agent-runtime 内存表 */
  onLiveInterrupt?: (
    agentId: string,
    agentName: string,
    session: AgentRuntimeSession,
    prompt: import("./agent-runtime-driver.js").LiveControlPrompt,
  ) => void;
  /** P0-2：挂起的实时审批清理通知 */
  onLiveInterruptCleared?: (agentId: string, interruptId: string) => void;
}

/**
 * 消息分发核心（对应 Hive `team-operations.ts` 的角色）。
 * 见 doc `docs/2026-07-16/14-agent-runtime-split-plan.md` Step 6。
 */
export const createDispatch = (deps: DispatchDeps): IDispatch => {
  const {
    options,
    stateMachine,
    turnTracker,
    exitChain,
    idleReclaimer,
    credentialsClient,
    postStartWriter,
    spawnPtyForAgent,
    usePty,
    resolveAgentId,
    agentInfo,
    runIdByAgent,
    persistentSessions,
    agentSessions,
  } = deps;
  const sessionCreates = deps.sessionCreates ?? new Map<string, Promise<AgentRuntimeSession>>();
  const credentialIssuedAt = deps.credentialIssuedAt ?? new Map<string, number>();
  const sessionIdentities = deps.sessionIdentities ?? new Map<string, string>();
  // Phase 5：crash-loop 熔断器——agent 级跨消息累计 worker 启动/生命周期失败
  const crashGuard = deps.crashGuard ?? createWorkerCrashGuard();
  // 缺省解析器：与 agent-runtime 注入的同一语义（agentInfo + mtime 缓存 manifest）。
  const defaultManifestLoader = createRuntimeManifestLoader();
  const resolveRuntimeProfile =
    deps.resolveRuntimeProfile ??
    ((agentName: string) => resolveAgentRuntimeProfile(agentInfo.get(agentName) ?? {}, defaultManifestLoader()));
  // WP2：是否 bridge（SARP/1）runtime 的统一判别——与 dispatch-headless 的
  // runtime !== "claude" 一致。resolver 出错时返回带 error 的 profile（不抛），
  // 但注入的实现理论上可能抛——抛异常按非 bridge 处理（保守走 Claude 模板）。
  const isBridgeAgent = (agentName: string): boolean => {
    try {
      return resolveRuntimeProfile(agentName).runtime !== "claude";
    } catch {
      return false;
    }
  };
  const { transitionState, clearStartupTimer } = stateMachine;
  // P0.5：provider 的会话累计成本 → 本回合增量，换算在 driver 边界内
  //（claude-runtime 的 normalizer 持有基线）；forgetSessionCost 只做转发。
  // P0.3：stopAll/unregister 会先切到 stopped。in-flight 的 spawn 失败 / 超时 /
  // send reject / 成功进入 working 都不能再改状态，否则「已停止」被复活。
  const isStopped = (agentName: string): boolean => stateMachine.getState(agentName) === "stopped";
  const releaseToIdle = (agentName: string): void => {
    clearStartupTimer(agentName);
    if (isStopped(agentName)) return;
    transitionState(agentName, "idle");
  };
  const enterWorking = (agentName: string, expectedGen?: number): boolean => {
    if (isStopped(agentName)) {
      clearStartupTimer(agentName);
      deps.abortAgentProcess?.(agentName);
      return false;
    }
    if (expectedGen !== undefined && (deps.getStopGeneration?.(agentName) ?? 0) !== expectedGen) {
      clearStartupTimer(agentName);
      deps.abortAgentProcess?.(agentName);
      return false;
    }
    clearStartupTimer(agentName);
    transitionState(agentName, "working");
    return true;
  };
  const { mintAgentCredential } = credentialsClient;
  // B1：观察帧序号分配器（保证帧全局单调，便于排序/去重）
  const obsSeq = createSeqAllocator();
  /** D3：每个 agent 每个 UTC 日最多往频道发一条熔断消息，避免 @ 刷屏 */
  const circuitNotified = new Set<string>();
  /** D3/P0.6：熔断通知收口——入队门、drain 门、doDispatch 门共用一套去重与旁路 */
  const notifyCircuitBreak = (agentName: string, channelName: string, gate: CostGateDecision): void => {
    const key = `${agentName}\0${gate.day}`;
    if (circuitNotified.has(key) || !gate.message) return;
    circuitNotified.add(key);
    console.warn(`[Daemon] @${agentName} cost circuit-break — refusing dispatch (${gate.message})`);
    try {
      (deps.onCircuitBreak ?? deps.onReplyMissing)?.(agentName, channelName, gate.message);
    } catch {
      /* 熔断旁路不阻塞主链路 */
    }
  };

  // ---- 回复守卫（reply guard，headless 路径）----
  // 弱模型实证问题（2026-08-18 真机三次）：回合查到了答案但全程没调
  // send_message，最后纯文本输出答案甚至幻觉「已发送 ✅」——频道永远收不到。
  // headless 下观察帧能看到全部 tool_use，回合结束（result 事件）时检查本回合
  // 是否有发送动作，没有就自动追问一次补发。isNudge 防止追问本身再触发追问
  // （追问也没发 = 模型真的没救，不无限循环）。
  // SLOCK_REPLY_GUARD=0 可关闭（默认开启）。
  // 实现见 agent-runtime-dispatch-stream.ts（P1.9 抽出）。
  const turnGuards = new Map<string, TurnGuard>();
  const progressTurns = new Map<string, ProgressTurn>();
  // dispatchToAgent 在下方定义；stream handler 通过 nudge 晚绑定，避免循环引用。
  let dispatchToAgentRef: (
    agentName: string,
    channelName: string,
    userMsg: string,
    threadId?: string,
    kind?: DispatchQueueItem["kind"],
  ) => Promise<void> = async () => {};
  const handleStreamEvent = createStreamTurnHandler({
    observationBus: deps.observationBus,
    onToolCall: deps.onToolCall,
    onReplyMissing: deps.onReplyMissing,
    onProgress: deps.onProgress,
    costTracker: deps.costTracker,
    threadSessions: deps.threadSessions,
    agentSessionStore: deps.agentSessionStore,
    obsSeq,
    turnGuards,
    progressTurns,
    stateMachine,
    idleReclaimer,
    resolveAgentId,
    nudge: (agentName, channel, msg) => {
      void dispatchToAgentRef(agentName, channel, msg, undefined, "nudge").catch(() => {});
    },
  });

  const doDispatch = async (
    agentName: string,
    channelName: string,
    userMsg: string,
    threadId?: string,
    kind: DispatchQueueItem["kind"] = "message",
    /** Phase 2：队列 item 携带的回合种子（turnId 稳定 / attempt / 来源桶 / 发送者 / WP7 消息与信封） */
    turnSeed?: {
      turnId: string;
      attempt: number;
      sourceId?: string;
      resumeValue: string;
      sender?: string;
      /** WP7：合并批次的人类消息原文（mergeQueueMessages 产物；非人类消息批次缺省） */
      message?: SarpTurnMessage;
      /** WP7：合并批次的历史信封文本（仅 bridge 回合下发 turn.start.contextText） */
      contextText?: string;
      /** WP10：resolve 批次恒为单条——该条目锁定的 pending 身份与决定 */
      resolve?: DispatchResolveRef;
    },
  ): Promise<void> => {
    // P0.6：执行前成本门。队列 drain 已拦过一次，这里是兜底——覆盖
    // 「drain 检查后才耗尽预算」的竞态窗口。
    // 熔断是有意丢弃（已通知频道），不是投递错误，所以 return 而非 throw。
    const costGate = evaluateCostGate(deps.costTracker, agentName);
    if (costGate.blocked) {
      notifyCircuitBreak(agentName, channelName, costGate);
      return;
    }

    const agentId = resolveAgentId(agentName);
    if (!agentId) {
      // A1：抛错而非静默 return——队列靠 reject 触发死信。
      // P1.14：agent-unknown 是永久失败（retriable=false），队列首次失败即死信。
      throw new DispatchError("agent-unknown", `[Daemon] No agent id for @${agentName}, skip dispatch`);
    }

    if (isStopped(agentName)) {
      throw new DispatchError("agent-stopped", `[Daemon] @${agentName} is stopped, cannot dispatch`);
    }
    const haltGen = deps.getStopGeneration?.(agentName) ?? 0;
    const assertLive = (): void => {
      if (isStopped(agentName) || (deps.getStopGeneration?.(agentName) ?? 0) !== haltGen) {
        throw new DispatchError("agent-stopped", `[Daemon] @${agentName} is stopped, cannot dispatch`);
      }
    };

    // Phase 1：派发前解析 runtime profile——配置/清单错误是 permanent
    // DispatchError，首次失败即死信（不重试）。legacy 无 runtime 字段 → claude。
    const runtimeProfile = resolveRuntimeProfile(agentName);
    assertResolvedAgentRuntimeProfile(runtimeProfile);

    // Phase 2（§8.4/§11）：回合元数据——turnId 随队列 item（retry 复用），
    // conversationId 按 §11.1 分类法生成；同 conversation 有 pending
    // interrupt 时把 resumeToken 附进请求（下一条消息即 resume.value）。
    // WP10：resolve 条目自带 pending 的 conversationId——不派生（派生键可能
    // 与 pending 记录不一致，决定会错投到别的会话桶）。
    const resolve = turnSeed?.resolve;
    const conversationId =
      resolve?.conversationId ??
      buildConversationId({
        agentId,
        kind,
        channelName,
        threadId,
        sourceId: turnSeed?.sourceId,
      });
    const pendingInterrupt = deps.interruptStore?.take(
      agentId,
      conversationId,
      runtimeProfile.runtime,
      runtimeProfile.entrypoint,
      runtimeProfile.manifestRevision,
    );

    // WP10：结构化恢复前置校验——take() 是不消费的只读校验（§11.4.4 消耗在
    // 回合终态簿记）。pending 缺失/被顶替（interruptId 不符）/options 已
    // 声明却未包含该决定 → 不派发回合、不删别人的记录；推送最新快照让
    // 审批面收敛（行消失靠快照，无本地乐观移除）。按成功 settle——不是
    // 投递错误，不重试不死信。
    if (resolve) {
      const allowed =
        pendingInterrupt !== null &&
        pendingInterrupt !== undefined &&
        pendingInterrupt.interruptId === resolve.interruptId &&
        (pendingInterrupt.options?.decisions === undefined ||
          pendingInterrupt.options.decisions.includes(resolve.decision.type));
      if (!allowed) {
        console.warn(
          `[Daemon] @${agentName} interrupt resolve dropped: no matching pending ` +
            `(conv=${resolve.conversationId} interrupt=${resolve.interruptId} ` +
            `pending=${pendingInterrupt?.interruptId ?? "none"})`,
        );
        try {
          options.onInterruptsChange?.(deps.interruptStore?.list() ?? []);
        } catch {
          /* 快照推送是旁路，不阻断队列 */
        }
        return;
      }
    }

    const turn = {
      turnId: turnSeed?.turnId ?? `turn-${Date.now().toString(36)}-${nextFallbackTurnId++}`,
      conversationId,
      attempt: turnSeed?.attempt ?? 1,
      sender: turnSeed?.sender,
      // WP7：message 随种子透传（仅人类消息来源批次有值，其余 undefined）；
      // contextText 仅 bridge 回合下发——Claude 的 prompt 已内嵌同一信封。
      message: turnSeed?.message,
      contextText: runtimeProfile.runtime !== "claude" ? turnSeed?.contextText : undefined,
      resume: pendingInterrupt
        ? {
            interruptId: pendingInterrupt.interruptId,
            resumeToken: pendingInterrupt.resumeToken,
            // WP10：结构化决定的 resume.value 用决定的可读文本（approve/reject/
            // respond/edit → "【审批】…"），普通消息恢复沿用原文 merged。
            value: resolve ? sarpResumeDecisionText(resolve.decision) : (turnSeed?.resumeValue ?? userMsg),
            ...(resolve ? { decision: resolve.decision } : {}),
          }
        : undefined,
    };

    if (usePty) {
      // ❄️ PTY 冻结路径只接 claude——新 runtime 一律走 headless driver。
      if (runtimeProfile.runtime !== "claude") {
        throw new DispatchError(
          "pty-runtime-unsupported",
          `[Daemon] @${agentName} runtime ${runtimeProfile.runtime} is not supported on the PTY path`,
        );
      }
      // ---- PTY 模式 ----
      // ❄️ LEGACY / FROZEN（2026-08-20 Step 3）：本分支整体冻结保留，仅
      // SLOCK_USE_PTY=1 时进入。实现已原样迁到 agent-runtime-dispatch-pty.ts。
      await dispatchPtyTurn({
        agentName,
        agentId,
        channelName,
        userMsg,
        haltGen,
        serverUrl: options.serverUrl,
        apiKey: options.apiKey,
        stateMachine,
        turnTracker,
        exitChain,
        idleReclaimer,
        mintAgentCredential,
        postStartWriter,
        spawnPtyForAgent,
        agentInfo,
        runIdByAgent,
        enterWorking,
        releaseToIdle,
        assertLive,
      });
      // P1.11：PTY 没有 stream-json result，USD 记 0，只记回合次数，避免花钱黑盒。
      try {
        deps.costTracker?.recordTurn({
          agentName,
          agentId,
          channel: channelName,
          threadId,
          costUsd: 0,
        });
      } catch (err) {
        console.warn(`[Daemon] @${agentName} pty cost record failed:`, errMessage(err));
      }
      return;
    }

    await dispatchHeadlessTurn({
      agentName,
      agentId,
      channelName,
      userMsg,
      threadId,
      kind,
      turn,
      interruptStore: deps.interruptStore,
      crashGuard,
      diagnostics: deps.diagnostics,
      onLiveInterrupt: deps.onLiveInterrupt,
      onLiveInterruptCleared: deps.onLiveInterruptCleared,
      haltGen,
      serverUrl: options.serverUrl,
      apiKey: options.apiKey,
      stateMachine,
      idleReclaimer,
      mintAgentCredential,
      agentInfo,
      runtimeDriver: deps.runtimeRegistry.resolve(runtimeProfile.runtime),
      runtimeProfile,
      sessionIdentities,
      persistentSessions,
      sessionCreates,
      agentSessions,
      agentSessionStore: deps.agentSessionStore,
      credentialIssuedAt,
      forgetSessionCost: (name) => deps.runtimeRegistry.forgetAgent(name),
      threadSessions: deps.threadSessions,
      turnGuards,
      progressTurns,
      handleStreamEvent,
      createProgressPoster: deps.createProgressPoster,
      onProgress: deps.onProgress,
      enterWorking,
      releaseToIdle,
      assertLive,
    });
  };

  // 防失忆 reminder tail（仿照 hive `hive-team-guidance.ts` 验证过的模式）：
  // 每条流向 agent 的消息尾部附一段精简 XML 提醒。静态系统提示只在新 spawn 的
  // bootstrap 里出现一次，长会话中 Claude Code 的 /compact/auto-summarize 会把它
  // 压掉——agent 一旦忘记"必须用 send_message 回复、直接打字不会发出"，表现就是
  // "思考了但没消息发出来"。reminder 挂在尾部（recency 位置）对抗压缩，且在
  // dispatchToAgent 收口处统一追加，覆盖首次 spawn 和 PTY 复用两条写入路径。
  const REMINDER_TAIL = (agentName: string, channelName: string, threadId?: string): string => {
    // 本回合 target 一并附进 reminder——系统提示 A3 起去频道化，agent 的回合
    // 落点完全靠这条尾巴与【本回合语境】行（8.5/8.9e）。
    const target = channelName.startsWith("dm:") ? channelName : `#${channelName}${threadId ? `:${threadId}` : ""}`;
    return `\n\n<slock-reminder>你是 @${agentName}（CollabAgent 平台的 AI Agent）。对外回复只能用 \`send_message\` 工具（或 \`slock\` CLI），直接打字不会被发送；本回合回复 target 用 "${target}"；回合开始先读工作区里的 MEMORY.md。</slock-reminder>`;
  };

  // A1 派发队列（P1.16 起唯一路径）：doDispatch 作为投递执行器，重试/死信/
  // dedup/合并由队列负责。isDeliverable 把「agent stopped / 无 agentId」这类
  // 永久失败挡在入队时直接死信，不浪费重试。旧 SLOCK_DISPATCH_QUEUE=0 门控链
  // 已删除（评估报告 P1.16：两套错误处理/重试/死信逻辑并存，旧路径无退避与死信）。
  const envCfg = loadDaemonEnv();
  const dispatchQueue = createAgentDispatchQueue({
    // in-flight 告警阈值 6 分钟：persistent 路径的 deliver 是回合级的
    // （2026-08-18 起 await 到 turn.end 事件），正常回合轻松超过默认 60s。
    // A4/§8.13⑦：超时不再触发重投（回合大概率还在跑，重投=重复回合+守卫
    // 串台）——只打告警日志继续等真实 settle。真正的看门狗是 runtime 会话
    // 所在 provider driver 的沉默超时（claude-stream：PersistentClaude 300s
    // 无事件必杀 → reject → 那时重试才安全）。
    inflightMs: envCfg.dispatchInflightMs,
    maxRetries: envCfg.dispatchMaxRetries,
    deliver: async (agentName, items) => {
      // 合并重提示：多条积压拼成一条复合 prompt，reminder tail 只追加一次。
      // A4：批次同桶——channel/thread/kind 全批一致，取 items[0] 即代表整批。
      const merged = items.map((i) => i.content).join("\n\n");
      if (items.length > 1) {
        console.log(`[Daemon] @${agentName} merged ${items.length} queued messages into one dispatch`);
      }
      // WP2 / P1-9：REMINDER_TAIL 是普通 Claude 回合指令——bridge 与 slash 命令
      // （/compact 等需裸命令行触达 CLI）不追加。
      const tail =
        items.every((i) => i.bridge) || items[0].kind === "slash"
          ? ""
          : REMINDER_TAIL(agentName, items[0].channelName, items[0].threadId);
      // WP7：合并本批次的原始消息与信封——text "\n\n" 拼接、attachments 顺序
      // 拼接、messageId 取最后一条、sender 取第一条；contextText 取最后一条。
      const mergedMessage = mergeQueueMessages(items);
      const mergedContextText = mergeQueueContextText(items);
      await doDispatch(
        agentName,
        items[0].channelName,
        merged + tail,
        items[0].threadId,
        items[0].kind,
        // §8.4：turnId 随首 item（retry 复用）；attempt=历史失败数+1；
        // resumeValue 用未拼 tail 的用户文本（tail 是 daemon 指令，不是用户消息）。
        // WP7/G2：批次有人类消息原文时 resume.value 用原文合并值——不是
        // 组装后的 prompt（含平台指令/历史信封）；无原文退回 merged 兜底。
        {
          turnId: items[0].turnId,
          attempt: Math.max(...items.map((i) => i.attempts)) + 1,
          sourceId: items[0].sourceId,
          resumeValue: mergedMessage?.text ?? merged,
          sender: items[0].sender,
          message: mergedMessage,
          contextText: mergedContextText,
          // WP10：resolve 批次恒为单条（队列硬边界），items[0] 即该条目
          resolve: items[0].resolve,
        },
      );
    },
    isDeliverable: (agentName) => stateMachine.getState(agentName) !== "stopped" && resolveAgentId(agentName) !== null,
    // P0.6：drain 出队前再过一次成本门——入队时放行、排空时已熔断的积压/
    // 退避消息在此被拦下，熔断真正止血（不只拦截新入队）。
    deliveryGate: (agentName) => {
      const g = evaluateCostGate(deps.costTracker, agentName);
      return { blocked: g.blocked, reason: g.message ?? undefined };
    },
    onDeliveryBlocked: (agentName, items) => {
      const g = evaluateCostGate(deps.costTracker, agentName);
      if (g.blocked) notifyCircuitBreak(agentName, items[0]?.channelName ?? "", g);
    },
    onRetry: (agentName, item, err, nextDelayMs) => {
      console.warn(
        `[Daemon] @${agentName} dispatch attempt ${item.attempts} failed, retry in ${nextDelayMs}ms:`,
        errMessage(err),
      );
    },
    onDeadLetter: (agentName, item, err) => {
      try {
        deps.onDeliveryDeadLetter?.(agentName, item.channelName, err);
      } catch {
        /* 回调失败不阻塞队列 */
      }
    },
  });

  // 门控投递队列：同一 agent 的消息入 A1 队列串行执行——agent 忙时新消息在
  // 队列里缓冲（busy 合并 + 15s 去重），上一条 dispatch 完成后按序投递，不再
  // 丢消息。投递时机仍由 postStartWriter 的提示符就绪门控保证（写入会等到
  // Claude 出现输入提示符，思考/工具执行期间的输入由 Claude Code 自己排队处理）。
  const dispatchToAgent = (
    agentName: string,
    channelName: string,
    userMsg: string,
    threadId?: string,
    kind: DispatchQueueItem["kind"] = "message",
    sourceId?: string,
    sender?: string,
    /** WP7：人类消息原文与结构化附件（仅 kind="message" 入队保留） */
    message?: SarpTurnMessage,
    /** WP7：本条注入的历史信封文本（bridge 回合 turn.start.contextText 素材） */
    contextText?: string,
    /** WP10：interrupt:resolve 恢复回合的定位/决定（队列硬边界条目） */
    resolve?: DispatchResolveRef,
  ): Promise<void> => {
    const gate = evaluateCostGate(deps.costTracker, agentName);
    if (gate.blocked) {
      notifyCircuitBreak(agentName, channelName, gate);
      return Promise.resolve();
    }

    // 「已缓冲」toast 保持旧语义：只有 agent 确实在忙（在途/积压/退避中）才提示，
    // 空闲时队列会立即排空，不打扰用户
    const wasBusy = dispatchQueue.isBusy(agentName);
    const res = dispatchQueue.enqueue({
      agentName,
      channelName,
      content: userMsg,
      kind,
      threadId,
      sourceId,
      sender,
      // WP2：bridge 标记随 item——守卫追问（nudge）等所有入队路径统一判定，
      // deliver 据此决定是否追加 REMINDER_TAIL。
      bridge: isBridgeAgent(agentName),
      message,
      contextText,
      resolve,
    });
    if (wasBusy) {
      console.log(`[Daemon] @${agentName} busy — message queued (dispatch queue)`);
      try {
        deps.onDeliveryQueued?.(agentName, channelName);
      } catch {
        /* 回调失败不阻塞排队 */
      }
    }
    // await 语义：resolve = 投递完成（delivered 或死信完结），
    // 不 reject——错误经 onDeliveryDeadLetter 上报
    return res.status === "queued" ? res.done : Promise.resolve();
  };
  dispatchToAgentRef = dispatchToAgent;

  /**
   * 回合上下文注入（A3/§8.6 扩到顶层 @ 与 DM）：
   * - 有 threadId → 线程追问路径（buildThreadContextEnvelope，预算 40 条/8k，
   *   带隔离信封）；
   * - 无 threadId → 顶层频道 / DM 近期消息小预算注入（buildChannelContextEnvelope，
   *   默认 8 条/2000 字符，SLOCK_CONTEXT_TOPLEVEL_MAX_* 可调）。DM 的 channel
   *   参数传 "dm:@x" 目标。
   * 失败/关闭/无历史 → 裸 prompt，不阻断唤醒；注入量都记 recordContext 账。
   */
  const attachTurnContext = async (
    agentName: string,
    channelName: string,
    taskPrompt: string,
    threadId: string | undefined,
    content: string,
    messageId?: string,
    /** 无 threadId 时是否注入顶层/DM 小预算上下文（分诊/巡检等 nudge 关掉） */
    topLevel = true,
  ): Promise<{ userMsg: string; threadId?: string; contextText?: string }> => {
    const agentId = resolveAgentId(agentName);
    if (!agentId) return { userMsg: taskPrompt, threadId };
    const record = (built: { chars: number; kept: number; dropped: number }) => {
      try {
        deps.costTracker?.recordContext?.(agentName, agentId, channelName, {
          chars: built.chars,
          messages: built.kept,
          dropped: built.dropped,
          threadId,
        });
      } catch (err) {
        console.warn(`[Daemon] @${agentName} context cost record failed:`, errMessage(err));
      }
    };
    if (threadId) {
      const built = await buildThreadContextEnvelope({
        serverUrl: options.serverUrl,
        apiKey: options.apiKey,
        agentId,
        channelName,
        threadId,
        triggerId: messageId,
        triggerContent: content,
      });
      if (!built) return { userMsg: taskPrompt, threadId };
      record(built);
      console.log(
        `[Daemon] @${agentName} context packed thread ${threadId.slice(0, 8)} kept=${built.kept} dropped=${built.dropped} chars=${built.chars}`,
      );
      // WP7：envelope 同时作 contextText 返回——bridge 回合经
      // turn.start.contextText 单独下发（prompt 里那份保持内嵌不变）。
      return { userMsg: `${built.envelope}\n\n${taskPrompt}`, threadId: built.threadId, contextText: built.envelope };
    }
    if (!topLevel) return { userMsg: taskPrompt };
    const built = await buildChannelContextEnvelope({
      serverUrl: options.serverUrl,
      apiKey: options.apiKey,
      agentId,
      channelName,
      triggerId: messageId,
      triggerContent: content,
    });
    if (!built) return { userMsg: taskPrompt };
    record(built);
    console.log(
      `[Daemon] @${agentName} context packed channel ${channelName} kept=${built.kept} dropped=${built.dropped} chars=${built.chars}`,
    );
    return { userMsg: `${built.envelope}\n\n${taskPrompt}`, contextText: built.envelope };
  };

  /**
   * P1-9：Claude headless slash 命令入口（`/compact`、`/clear` 及白名单自定义命令）。
   * 返回 `true` 表示本条消息已按 slash 命令处理完毕（调用方直接 return）。
   */
  const tryHandleClaudeSlashCommand = async (
    agentName: string,
    channelName: string,
    replyTarget: string,
    senderName: string,
    rawText: string,
    threadId?: string,
  ): Promise<boolean> => {
    if (isBridgeAgent(agentName) || loadDaemonEnv().usePty) return false;
    const parsed = parseClaudeSlashCommand(rawText, agentName, loadDaemonEnv().claudeSlashCommands);
    if (!parsed) return false;

    if (parsed.command === "clear") {
      console.log(`[Daemon] @${agentName} executing /clear from @${senderName} in ${replyTarget}`);
      const existing = persistentSessions.get(agentName);
      if (existing) {
        try {
          existing.stop();
        } catch {
          /* ignore */
        }
        persistentSessions.delete(agentName);
      }
      sessionIdentities.delete(agentName);
      credentialIssuedAt.delete(agentName);
      agentSessions.delete(agentName);
      try {
        deps.runtimeRegistry.forgetAgent(agentName);
      } catch {
        /* ignore */
      }
      try {
        deps.agentSessionStore?.forget(agentName);
      } catch {
        /* ignore */
      }
      deps.observationBus?.publish({
        agentName,
        seq: obsSeq(),
        timestamp: Date.now(),
        kind: "system",
        turnId: null,
        payload: { text: "🧹 会话已清空（/clear），下一条消息将开启全新会话" },
      });
      try {
        deps.onReplyMissing?.(agentName, replyTarget, "🧹 已清空当前会话上下文（/clear），下一条消息将开启全新会话。");
      } catch {
        /* ignore */
      }
      return true;
    }

    console.log(`[Daemon] @${agentName} dispatching slash command ${parsed.rawLine} from @${senderName}`);
    await dispatchToAgent(agentName, channelName, parsed.rawLine, threadId, "slash", undefined, senderName);
    try {
      const ack =
        parsed.command === "compact" ? "🗜️ 上下文压缩完成（/compact）。" : `✅ 命令已执行（${parsed.rawLine}）。`;
      deps.onReplyMissing?.(agentName, replyTarget, ack);
    } catch {
      /* ignore */
    }
    return true;
  };

  const runAgent = async (
    agentName: string,
    channelName: string,
    replyTarget: string,
    senderName: string,
    content: string,
    threadId?: string,
    messageId?: string,
    /** WP7：deliver 透传的原始消息（text=不含附件摘要的 m.content + 结构化附件） */
    message?: SarpTurnMessage,
  ): Promise<void> => {
    if (
      await tryHandleClaudeSlashCommand(
        agentName,
        channelName,
        replyTarget,
        senderName,
        message?.text ?? content,
        threadId,
      )
    ) {
      return;
    }
    const inThread = Boolean(threadId) || replyTarget.includes(":");
    const where = inThread ? `#${channelName} 的一个线程里` : `#${channelName} 频道`;
    // WP2：bridge worker 用 neutral 模板（无 CLI 兜底/工作区约定；最终回答由
    // 平台代发）；Claude 分支保持 A3 工程师形态原文。
    const taskPrompt = isBridgeAgent(agentName)
      ? buildBridgeMessagePrompt({ channelName, replyTarget, senderName, content, inThread })
      : [
          `你在 ${where}被 @ 了。来自 @${senderName} 的消息：${content}`,
          ``,
          `把这条消息当成交给你的任务做完整：需要动手就动手（命令 / 文件 / 编译 / 网络都可以），产出按交付协议走（代码 / 长内容 → deliverables/ + upload_attachment）。`,
          `完成后用 \`send_message\` 工具（target="${replyTarget}"）在${inThread ? "该线程内" : "该频道"}发结果；没有该工具时退回 \`slock message send --target "${replyTarget}"\`（内容从 stdin 传入）。注意 target 必须严格用 "${replyTarget}"。`,
        ].join("\n");
    const packed = await attachTurnContext(agentName, channelName, taskPrompt, threadId, content, messageId);
    await dispatchToAgent(
      agentName,
      channelName,
      packed.userMsg,
      packed.threadId,
      undefined,
      undefined,
      senderName,
      message,
      packed.contextText,
    );
  };

  const runAgentDm = async (
    agentName: string,
    replyTarget: string,
    senderName: string,
    content: string,
    /** WP7：deliver 透传的原始消息（同 runAgent） */
    message?: SarpTurnMessage,
  ): Promise<void> => {
    if (await tryHandleClaudeSlashCommand(agentName, replyTarget, replyTarget, senderName, message?.text ?? content)) {
      return;
    }
    // WP2：bridge worker 用 neutral 模板（与 runAgent 同一判别）。
    const userMsg = isBridgeAgent(agentName)
      ? buildBridgeDmPrompt({ replyTarget, senderName, content })
      : [
          `你收到了一条来自 @${senderName} 的私信（DM）：${content}`,
          ``,
          `把这条私信当成交给你的任务做完整（需要动手就动手）。完成后用 \`send_message\` 工具（target="${replyTarget}"）直接回复；没有该工具时退回` +
            `\`slock message send --target "${replyTarget}"\`（内容从 stdin 传入）。`,
          `注意 target 必须严格用 "${replyTarget}"；私信是一对一的，无需被 @ 也应当回应。`,
        ].join("\n");
    // A3/§8.6：DM 注入小预算历史（channel 参数 = "dm:@x" 目标）
    const packed = await attachTurnContext(agentName, replyTarget, userMsg, undefined, content);
    await dispatchToAgent(
      agentName,
      replyTarget,
      packed.userMsg,
      undefined,
      undefined,
      undefined,
      senderName,
      message,
      packed.contextText,
    );
  };

  const runAgentReminder = async (agentName: string, reminder: ReminderFirePayload): Promise<void> => {
    const channelName = (reminder.channel || "").replace(/^#/, "").split(":")[0] || "general";
    // WP2：bridge 模板保留【定时巡检】/【提醒触发】语义——巡检前缀是回复守卫
    // isNudge 的判定锚（这类回合的最终回答不会被代发，沉默是合法产出）。
    const bridge = isBridgeAgent(agentName);
    if (reminder.kind === "patrol") {
      const prompt = bridge ? buildBridgePatrolPrompt(reminder) : buildPatrolPrompt(reminder);
      await dispatchToAgent(agentName, channelName, prompt, undefined, "reminder", reminder.id);
      return;
    }
    if (bridge) {
      await dispatchToAgent(
        agentName,
        channelName,
        buildBridgeReminderPrompt(reminder),
        undefined,
        "reminder",
        reminder.id,
      );
      return;
    }
    const where = reminder.channel
      ? `相关频道：${reminder.channel}。如需发消息，用 \`send_message\` 工具（target="${reminder.channel}"），没有该工具时退回` +
        `\`echo "内容" | slock message send --target "${reminder.channel}"\`。`
      : `没有指定频道；如需发消息，先用 \`slock server info\` 找到合适频道，或按你 MEMORY.md 里的约定。`;
    const userMsg = [
      `⏰ 你之前设置的提醒触发了：「${reminder.title || "(无标题)"}」。`,
      where,
      `请据此完成相应跟进；处理完即结束本回合。`,
    ].join("\n");
    await dispatchToAgent(agentName, channelName, userMsg, undefined, "reminder", reminder.id);
  };

  const runAgentTriage = async (
    agentName: string,
    channelName: string,
    replyTarget: string,
    senderName: string,
    content: string,
    threadId?: string,
    messageId?: string,
  ): Promise<void> => {
    // WP2：bridge 分诊模板保留【频道分诊】前缀（回复守卫 isNudge 判定锚）。
    const taskPrompt = isBridgeAgent(agentName)
      ? buildBridgeTriagePrompt({ channelName, replyTarget, senderName, content })
      : buildTriagePrompt({ channelName, replyTarget, senderName, content });
    // 分诊是 nudge 性质：只保留线程追问语境，不注顶层小预算上下文。
    // WP7：triage 非人类消息来源——不构造 message；contextText 仅在真有
    // 线程信封时透传（bridge 回合下发，Claude 忽略）。
    const packed = await attachTurnContext(agentName, channelName, taskPrompt, threadId, content, messageId, false);
    await dispatchToAgent(
      agentName,
      channelName,
      packed.userMsg,
      packed.threadId,
      "triage",
      undefined,
      senderName,
      undefined,
      packed.contextText,
    );
  };

  return {
    dispatchToAgent,
    runAgent,
    runAgentDm,
    runAgentReminder,
    runAgentTriage,
    clearAgentQueue: (agentName) => {
      return dispatchQueue.clear(agentName);
    },
    disposeQueue: () => {
      dispatchQueue.dispose();
    },
    forgetSessionCost: (agentName) => {
      deps.runtimeRegistry.forgetAgent(agentName);
    },
  };
};
