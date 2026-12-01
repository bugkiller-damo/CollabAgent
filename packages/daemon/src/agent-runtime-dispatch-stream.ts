import type { CostGateDecision, ICostTracker } from "./agent-cost-tracker.js";
import { type createSeqAllocator, type ObservationBus, renderFrame, streamEventToFrames } from "./agent-observation.js";
import { createProgressTurn, type ProgressTurn } from "./agent-progress.js";
import type { AgentRuntimeEvent } from "./agent-runtime-events.js";
import type { IAgentStateMachine } from "./agent-runtime-state.js";
import type { IAgentSessionStore } from "./agent-session-store.js";
import type { IThreadSessionStore } from "./agent-thread-sessions.js";
import { loadDaemonEnv } from "./config.js";
import { errMessage } from "./errors.js";
import type { IIdleReclaimer } from "./idle-reclaimer.js";
import { appendHeadlessTurnLog } from "./terminal-log.js";

/** 回复守卫追问前缀：isNudge 防止追问本身再触发追问 */
export const REPLY_GUARD_PREFIX = "[slock-reply-guard]";

export interface TurnGuard {
  channel: string;
  hadSend: boolean;
  isNudge: boolean;
  /** A4：队列 item kind（message/triage/reminder/nudge/dispatch）——观测与调试用 */
  kind?: string;
  /** 本回合最后一段正文（text 帧）——回合结束未发送时由 daemon 直接代发 */
  lastText?: string;
  /** 触发本回合的原始用户文本（截断存）——nudge 追问时带上，
   *  防崩溃/失败回合未落 checkpoint 导致追问回合看不到原始问题 */
  userMsg?: string;
  /** D1/D2：本回合所属线程（无则顶层/DM/巡检） */
  threadId?: string;
  /** D4：本回合频道内进度条 */
  progress?: ProgressTurn;
  /** WP4：bridge（SARP/1）回合——finalText 是正式回复通道，代发不受
   *  SLOCK_REPLY_GUARD 开关影响；空文本不追问（会话层会判 empty-success） */
  bridge?: boolean;
}

export interface StreamTurnHandlerOpts {
  observationBus?: ObservationBus;
  onToolCall?: (
    agentName: string,
    info: { toolName?: string; toolUseId?: string; status: "pending" | "completed"; text?: string },
  ) => void;
  onReplyMissing?: (agentName: string, channel: string, content: string) => void;
  onProgress?: (agentName: string, channelName: string, headline: string, phase: "start" | "update" | "end") => void;
  costTracker?: ICostTracker;
  threadSessions?: IThreadSessionStore;
  /** A2：agent→sessionId 持久化（daemon-agent-sessions.json；测试可不传） */
  agentSessionStore?: IAgentSessionStore;
  obsSeq: ReturnType<typeof createSeqAllocator>;
  turnGuards: Map<string, TurnGuard>;
  progressTurns: Map<string, ProgressTurn>;
  stateMachine: IAgentStateMachine;
  idleReclaimer: IIdleReclaimer;
  resolveAgentId: (agentName: string) => string | null;
  /** 回复守卫追问：由 createDispatch 晚绑定到 dispatchToAgent，避免循环定义 */
  nudge: (agentName: string, channel: string, msg: string) => void;
  /** P1-8：headless 回合 transcript 落盘回调（默认 observationBus 存在时写入 terminal-log） */
  appendTurnLog?: (agentName: string, turnSummary: string, transcript: string) => void;
}

export const isSendToolFrame = (frame: { payload: { toolName?: string; text?: string } }): boolean => {
  const name = frame.payload.toolName ?? "";
  if (name.includes("send_message")) return true; // mcp__slock__send_message
  // CLI 兜底路径：Bash 里跑 slock message send
  if (name === "Bash" && (frame.payload.text ?? "").includes("slock message send")) return true;
  return false;
};

/** onExit / doDispatch catch：拆掉本回合进度条与守卫，不走回复守卫代发 */
export const abortTurnGuards = (
  agentName: string,
  turnGuards: Map<string, TurnGuard>,
  progressTurns: Map<string, ProgressTurn>,
  onProgress?: (agentName: string, channelName: string, headline: string, phase: "start" | "update" | "end") => void,
): void => {
  const g = turnGuards.get(agentName);
  turnGuards.delete(agentName);
  progressTurns.delete(agentName);
  void g?.progress?.abort();
  if (g) {
    try {
      onProgress?.(agentName, g.channel, "", "end");
    } catch {
      /* ignore */
    }
  }
};

/** 回复守卫登记（headless persistent）：本回合结束时检查是否有 send_message */
export const armTurnGuard = (opts: {
  agentName: string;
  channelName: string;
  userMsg: string;
  threadId?: string;
  /** A4：队列 item kind——nudge/triage 直接判 isNudge，不再只靠 prompt 前缀嗅探 */
  kind?: string;
  /** WP4：bridge runtime 回合——代发不受 SLOCK_REPLY_GUARD 影响、空文本不追问 */
  bridge?: boolean;
  turnGuards: Map<string, TurnGuard>;
  progressTurns: Map<string, ProgressTurn>;
  createProgressPoster?: (agentName: string) => import("./agent-progress.js").ProgressPoster;
  onProgress?: (agentName: string, channelName: string, headline: string, phase: "start" | "update" | "end") => void;
}): void => {
  const { agentName, channelName, userMsg, threadId, kind, turnGuards, progressTurns } = opts;
  // A4：kind 显式判 nudge/triage；前缀嗅探保留——巡检走 kind:"reminder"
  // 但【定时巡检】prompt 命中前缀（沉默是合法产出，语义不变），普通 ⏰ 提醒
  // 仍受守卫（旧行为：提醒触发后无声无息要追一次）。
  const isNudge =
    kind === "nudge" ||
    kind === "triage" ||
    kind === "slash" ||
    userMsg.startsWith(REPLY_GUARD_PREFIX) ||
    userMsg.startsWith("【频道分诊】") ||
    userMsg.startsWith("【定时巡检】") ||
    userMsg.includes("【频道分诊】") ||
    userMsg.includes("【定时巡检】");
  const progress = createProgressTurn({
    agentName,
    channel: channelName,
    threadId,
    // 分诊/巡检不往频道写进度条（沉默是合法产出），仍推顶栏；
    // SLOCK_CHANNEL_PROGRESS=0 关频道进度（顶栏仍走 onHeadline）。
    enabled: !isNudge && loadDaemonEnv().channelProgress,
    poster: opts.createProgressPoster?.(agentName) ?? {
      async post() {
        return undefined;
      },
      async edit() {
        return false;
      },
      async remove() {
        return false;
      },
    },
    onHeadline: (headline) => {
      try {
        opts.onProgress?.(agentName, channelName, headline, "update");
      } catch {
        /* ignore */
      }
    },
  });
  try {
    opts.onProgress?.(agentName, channelName, "思考", "start");
  } catch {
    /* ignore */
  }
  const guard: TurnGuard = {
    channel: channelName,
    hadSend: false,
    threadId,
    isNudge,
    kind,
    progress,
    bridge: opts.bridge === true,
    userMsg: userMsg.length > 400 ? `${userMsg.slice(0, 400)}…` : userMsg,
  };
  turnGuards.set(agentName, guard);
  progressTurns.set(agentName, progress);
};

/**
 * B1/C1：persistent 路径的规范化事件处理——发布观察帧 + 工具审计 + 精确回合边界。
 * 含回复守卫判定（代发 / 追问一次）与 D3 成本落库（turn.end.usage 已是 driver
 * 边界换算好的本回合增量）。
 *
 * A8：工具审计（onToolCall pending/completed）、回复守卫簿记与进度条更新是安全
 * 边界，独立于可选的 observationBus（UI 围观通道）——bus 缺席只意味着不发布
 * 观察帧，绝不跳过审计与守卫语义。
 */
export const createStreamTurnHandler = (
  opts: StreamTurnHandlerOpts,
): ((agentName: string, ev: AgentRuntimeEvent) => void) => {
  const {
    observationBus,
    onToolCall,
    onReplyMissing,
    onProgress,
    costTracker,
    threadSessions,
    agentSessionStore,
    obsSeq,
    turnGuards,
    progressTurns,
    stateMachine,
    idleReclaimer,
    resolveAgentId,
    nudge,
  } = opts;
  const { transitionState } = stateMachine;
  // P1-8：按 agent 暂存当前回合的渲染行，turn.end 时一次性落盘 terminal-log（上限 500 行防大回合占内存）
  const turnLogLines = new Map<string, string[]>();
  const flushTurnLog = opts.appendTurnLog ?? (observationBus ? appendHeadlessTurnLog : undefined);
  const MAX_TURN_LOG_LINES = 500;

  return (agentName: string, ev: AgentRuntimeEvent): void => {
    // A8：观察帧发布受 observationBus 节制（可选 UI 旁路），但守卫簿记 /
    // 工具审计 / 进度更新无条件执行——审计边界不随围观 UI 缺席而消失。
    let lastTurnEndSummary: string | undefined;
    for (const frame of streamEventToFrames(agentName, ev, obsSeq)) {
      observationBus?.publish(frame);
      if (flushTurnLog) {
        let lines = turnLogLines.get(agentName);
        if (!lines) {
          lines = [];
          turnLogLines.set(agentName, lines);
        }
        if (lines.length < MAX_TURN_LOG_LINES) lines.push(renderFrame(frame));
        if (frame.kind === "turn_end") lastTurnEndSummary = frame.payload.summary ?? ev.type;
      }
      // 回复守卫：记录本回合出现过发送动作。
      // §7：bridge 的稳定信号是 provider="slock" + operation="send_message"
      // （不依赖工具名字符串）；名称匹配是 claude/Bash 兜底路径。
      if (frame.kind === "tool_use") {
        const guard = turnGuards.get(agentName);
        const slockSend =
          isSendToolFrame(frame) ||
          (ev.type === "tool.start" && ev.provider === "slock" && ev.operation === "send_message");
        if (guard && slockSend) guard.hadSend = true;
      }
      // 回复守卫：记下最后一段正文（代发的内容来源）
      if (frame.kind === "text") {
        const guard = turnGuards.get(agentName);
        if (guard && frame.payload.text?.trim()) guard.lastText = frame.payload.text;
      }
      // C1：工具调用生命周期（pending = tool_use 出现，completed = tool_result 回灌）
      if (frame.kind === "tool_use" || frame.kind === "tool_result") {
        try {
          onToolCall?.(agentName, {
            toolName: frame.payload.toolName,
            toolUseId: frame.payload.toolUseId,
            status: frame.kind === "tool_use" ? "pending" : "completed",
            text: frame.payload.text,
          });
        } catch {
          /* 审计旁路不阻塞主链路 */
        }
      }
      // D4：节流聚合进频道进度条（分诊/巡检 isNudge 不写频道，但仍推顶栏）
      try {
        (progressTurns.get(agentName) ?? turnGuards.get(agentName)?.progress)?.note(frame);
      } catch {
        /* 进度旁路不阻塞 */
      }
    }
    // D3：turn.end.usage 已是 driver 边界换算好的本回合增量（Claude 的
    // 会话累计→差值在 claude-runtime 完成），此处原样落库。无 tracker 时跳过。
    // 必须在 turnGuards.delete 之前取 channel。
    if (ev.type === "turn.end" && costTracker) {
      try {
        const guard = turnGuards.get(agentName);
        const channel = guard?.channel ?? "unknown";
        costTracker.recordTurn({
          agentName,
          agentId: resolveAgentId(agentName),
          channel,
          threadId: guard?.threadId,
          costUsd: ev.usage.costUsd,
          durationMs: ev.usage.durationMs,
          numTurns: ev.usage.numTurns,
          inputTokens: ev.usage.inputTokens,
          outputTokens: ev.usage.outputTokens,
          totalTokens: ev.usage.totalTokens,
        });
      } catch (err) {
        console.warn(`[Daemon] @${agentName} cost record failed:`, errMessage(err));
      }
    }
    // D2：session 事件带 sessionRef 时记下本回合 thread 的亲和（无 thread 则跳过）。
    if (ev.type === "session" && ev.sessionRef) {
      // A2：agent→sessionId 持久化——常驻会话下次 spawn（空闲回收 /
      // daemon 重启后）以 --resume 温启动的数据源。one-shot 路径也经本 handler，
      // 顺手记上无害（其自身 resume 仍走 threadSessions/agentSessions）。
      try {
        agentSessionStore?.remember(agentName, ev.sessionRef);
      } catch (err) {
        console.warn(`[Daemon] @${agentName} session-store remember failed:`, errMessage(err));
      }
      const tid = turnGuards.get(agentName)?.threadId;
      if (tid) {
        try {
          threadSessions?.remember(agentName, tid, ev.sessionRef);
        } catch (err) {
          console.warn(`[Daemon] @${agentName} thread-session remember failed:`, errMessage(err));
        }
      }
    }
    // P1-8：turn.end 时把本回合观察 transcript 落盘 `.slock/terminal-logs/<agent>.log`
    if (ev.type === "turn.end" && flushTurnLog) {
      const lines = turnLogLines.get(agentName);
      turnLogLines.delete(agentName);
      if (lines && lines.length > 0) {
        try {
          flushTurnLog(agentName, lastTurnEndSummary ?? ev.status, lines.join("\n"));
        } catch {
          /* 日志落盘旁路不阻塞主链路 */
        }
      }
    }
    // turn.end 事件即精确回合边界（替代 PTY 路径的 ❯ 启发式）：
    // 回合结束立刻回 idle，终端面板的状态列/空闲回收都靠这个状态。
    if (ev.type === "turn.end" && stateMachine.getState(agentName) === "working") {
      transitionState(agentName, "idle");
      idleReclaimer.touch(agentName);
      console.log(`[Daemon] @${agentName} round-end (runtime turn.end)`);

      // 回复守卫判定：整回合没有发送动作且不是追问本身 → 优先代发，其次追问
      const guard = turnGuards.get(agentName);
      turnGuards.delete(agentName);
      progressTurns.delete(agentName);
      // Phase 2：bridge worker 的规范 finalText 走 turn.end.result（不是 text
      // 帧）——作为守卫代发源补上。interrupted/cancelled 是刻意终态
      // （等 resume / 被停），不走代发/追问。
      if (guard && ev.status === "success" && ev.result?.trim() && !guard.lastText) {
        guard.lastText = ev.result;
      }
      const terminalWait = ev.status === "interrupted" || ev.status === "cancelled";
      // error 终态不走守卫：队列死信已上报失败，再代发残文本/追问只会让
      // agent 在缺上下文的新回合里乱猜（实机踩坑：error 回合触发的 nudge
      // 让模型翻历史复述了无关旧答案）。
      const guardSkip = terminalWait || ev.status === "error";
      void (async () => {
        let rewritten = false;
        if (guard?.progress) {
          const answer = !guardSkip && !guard.hadSend && !guard.isNudge ? guard.lastText?.trim() : undefined;
          try {
            const fin = await guard.progress.finish({
              hadSend: guardSkip || guard.hadSend || guard.isNudge,
              rewrite: answer || undefined,
            });
            rewritten = fin.rewritten;
          } catch {
            /* 进度收尾失败不阻断回复守卫 */
          }
          try {
            onProgress?.(agentName, guard.channel, "", "end");
          } catch {
            /* ignore */
          }
        }
        // WP4：bridge 的 finalText 是规范回复通道——代发不受
        // SLOCK_REPLY_GUARD 开关影响（switch 只控 Claude 路径）。
        if (guard && !guardSkip && !guard.hadSend && !guard.isNudge && (guard.bridge || loadDaemonEnv().replyGuard)) {
          const answer = guard.lastText?.trim();
          if (answer && rewritten) {
            console.warn(
              `[Daemon] @${agentName} reply-guard: reused progress message as final reply (${answer.length} chars)`,
            );
          } else if (answer && onReplyMissing) {
            console.warn(
              guard.bridge
                ? `[Daemon] @${agentName} bridge finalText auto-posted (${answer.length} chars)`
                : `[Daemon] @${agentName} reply-guard: turn ended without send_message, auto-posting final text (${answer.length} chars)`,
            );
            try {
              onReplyMissing(agentName, guard.channel, answer);
            } catch {
              /* 代发失败走 console，不再追问 */
            }
          } else if (!answer && !guard.bridge) {
            // bridge 空文本不追问：消息类回合没文本也没发消息时，会话层
            // 已会按 empty-success 判死信，追问只会空转一轮。
            console.warn(
              `[Daemon] @${agentName} reply-guard: turn ended without send_message and no text, nudging once`,
            );
            const nudgeMsg =
              `${REPLY_GUARD_PREFIX} 系统检测到你上一个回合没有调用 send_message（或 slock message send）——` +
              `你直接打的字不会送到频道，对方还在等回复。请现在把上一条问题的答案用 ` +
              `\`mcp__slock__send_message\`（target="${guard.channel}"）补发出去。` +
              (guard.userMsg ? `上一条问题是：「${guard.userMsg}」。` : "") +
              `（触发于 ${new Date().toISOString()}）`;
            nudge(agentName, guard.channel, nudgeMsg);
          }
        }
      })();
    }
  };
};

/** 仅供类型收口：熔断通知签名与主文件共用 */
export type NotifyCircuitBreak = (agentName: string, channelName: string, gate: CostGateDecision) => void;
