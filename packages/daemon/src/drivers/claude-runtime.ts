/**
 * Phase 0：Claude runtime driver——`PersistentClaude`（常驻 stream-json 会话）与
 * `claudePrint`（one-shot）的统一适配器，是全仓唯一同时 import 二者的模块。
 *
 * 两件事都在本边界内完成：
 * 1. Claude stream-json 事件 → `AgentRuntimeEvent`（createClaudeEventNormalizer）。
 *    原 agent-observation.ts 的 block 拆帧与 blockText 工具结果文本化随事件一起
 *    迁到这里——观察层从此只认规范化事件。
 * 2. `result.total_cost_usd` 会话累计 → 本回合差值（createSessionCostDelta，
 *    P0.5）。turn.end.usage.costUsd 落的就是增量；进程被停/回收后经
 *    `driver.forgetAgent` / `normalizer.forget` 清基线，新进程首条按原值记。
 */

import { createSessionCostDelta } from "../agent-cost-tracker.js";
import type { DispatchKind } from "../agent-dispatch-queue.js";
import type { AgentRuntimeDriver, AgentRuntimeOpenOptions, AgentRuntimeSession } from "../agent-runtime-driver.js";
import type { AgentRuntimeEvent, AgentSessionInitMetadata } from "../agent-runtime-events.js";
import { buildClaudeUserContent } from "../claude-attachments.js";
import { extractClaudeInitSnapshot, saveClaudeInitSnapshot } from "../claude-init-snapshot.js";
import { claudePrint } from "../claude-print.js";
import { type ClaudeStreamEvent, isPlainObject } from "../claude-stream.js";
import { loadDaemonEnv } from "../config.js";
import type { SarpInterruptOptions, SarpResumeDecision } from "../sarp-protocol.js";
import { type ClaudeControlDecision, type ClaudeControlRequest, PersistentClaude } from "./persistent-claude.js";

interface AskQuestionOption {
  label: string;
  description?: string;
}

interface AskQuestionItem {
  question: string;
  header?: string;
  options: AskQuestionOption[];
}

function parseAskQuestions(input: Record<string, unknown> | undefined): AskQuestionItem[] {
  const raw = input?.questions;
  if (!Array.isArray(raw)) return [];
  const out: AskQuestionItem[] = [];
  for (const q of raw) {
    if (!isPlainObject(q) || typeof q.question !== "string" || !q.question.trim()) continue;
    const opts: AskQuestionOption[] = [];
    if (Array.isArray(q.options)) {
      for (const o of q.options) {
        if (isPlainObject(o) && typeof o.label === "string" && o.label.trim()) {
          opts.push({
            label: o.label.trim(),
            ...(typeof o.description === "string" && o.description.trim() ? { description: o.description.trim() } : {}),
          });
        }
      }
    }
    out.push({
      question: q.question.trim(),
      ...(typeof q.header === "string" && q.header.trim() ? { header: q.header.trim() } : {}),
      options: opts,
    });
  }
  return out;
}

function matchAnswerToOption(rawAnswer: string, options: AskQuestionOption[]): string {
  const trimmed = rawAnswer.trim();
  if (!trimmed || options.length === 0) return trimmed;
  // 支持输入序号（"1"、"2"）直接命中选项 label
  if (/^\d+$/.test(trimmed)) {
    const idx = Number(trimmed) - 1;
    if (idx >= 0 && idx < options.length) return options[idx]!.label;
  }
  const lower = trimmed.toLowerCase();
  const exact = options.find((o) => o.label.toLowerCase() === lower);
  return exact ? exact.label : trimmed;
}

/**
 * P0-2：Claude `control_request` → Slock 审批面 `prompt` + `options`（纯函数，单测直测）。
 * - `AskUserQuestion`：展示问题与编号选项，声明 `["respond", "reject"]`；
 * - 常规 `can_use_tool`（Write/Bash/ExitPlanMode/跨目录 Read/MCP 等）：展示工具名与描述，声明 `["approve", "reject"]`。
 */
export function formatClaudeControlPrompt(req: ClaudeControlRequest): {
  prompt: string;
  options: SarpInterruptOptions;
} {
  if (req.toolName === "AskUserQuestion") {
    const questions = parseAskQuestions(req.input);
    const parts = questions.map((q, qi) => {
      const prefix = questions.length > 1 ? `${qi + 1}. ` : "";
      if (q.options.length === 0) return `${prefix}${q.question}`;
      const optStr = q.options
        .map((o, oi) => `${oi + 1}) ${o.label}${o.description ? ` — ${o.description}` : ""}`)
        .join("；");
      return `${prefix}${q.question}（可选：${optStr}）`;
    });
    const prompt = parts.length > 0 ? `提问：${parts.join(" ｜ ")}` : "Agent 请求你的补充回复";
    return {
      prompt,
      options: {
        decisions: ["respond", "reject"],
        actions: [
          {
            name: "AskUserQuestion",
            args: req.input,
            ...(req.description ? { description: req.description } : {}),
          },
        ],
      },
    };
  }

  const label = req.displayName || req.toolName || "tool";
  const desc = req.description ? `（${req.description}）` : "";
  const reason = req.decisionReason ? ` [${req.decisionReason}]` : "";
  return {
    prompt: `允许执行 ${label}${desc}？${reason}`,
    options: {
      decisions: ["approve", "reject"],
      actions: [
        {
          name: req.toolName || "tool",
          args: req.input,
          ...(req.description ? { description: req.description } : {}),
        },
      ],
    },
  };
}

/**
 * P0-2：Slock 结构化审批决定 → Claude `control_response` 载荷（纯函数，单测直测）。
 */
export function mapSarpDecisionToClaudeControl(
  req: ClaudeControlRequest,
  decision: SarpResumeDecision,
): ClaudeControlDecision {
  if (decision.type === "reject") {
    return { behavior: "deny", message: decision.message || "Denied by owner in Slock" };
  }
  if (decision.type === "edit") {
    return {
      behavior: "allow",
      updatedInput: isPlainObject(decision.args) ? decision.args : (req.input ?? {}),
    };
  }
  if (req.toolName === "AskUserQuestion") {
    const questions = parseAskQuestions(req.input);
    const answers: Record<string, string> = {};
    if (decision.type === "respond") {
      if (questions.length <= 1) {
        if (questions[0]) {
          answers[questions[0].question] = matchAnswerToOption(decision.message, questions[0].options);
        }
      } else {
        // 多问题支持按换行或分号分段作答；未分段时所有问题填同一回复
        const segments = decision.message
          .split(/[\n;；]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        questions.forEach((q, idx) => {
          const seg = segments.length === questions.length ? segments[idx]! : decision.message;
          answers[q.question] = matchAnswerToOption(seg, q.options);
        });
      }
    } else {
      // approve 兜底：每题默认选第一项
      for (const q of questions) {
        answers[q.question] = q.options[0]?.label ?? "Approved";
      }
    }
    return {
      behavior: "allow",
      updatedInput: { ...(req.input ?? {}), answers },
    };
  }
  return {
    behavior: "allow",
    updatedInput: req.input ?? {},
  };
}

/** result 事件上的数值字段：数字或数字字符串照收，缺失/非法 → null（不填 0 冒充已计量）。 */
const asFiniteNumber = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
};

/** tool_result 的 content 文本化（自 agent-observation.ts 迁入，行为不变）。 */
const blockText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((c) => (isPlainObject(c) ? String(c.text ?? "") : "")).join("\n");
  }
  return JSON.stringify(content ?? "");
};

export interface ClaudeEventNormalizer {
  normalize(agentName: string, ev: ClaudeStreamEvent, meta?: { turnCancelled?: boolean }): AgentRuntimeEvent[];
  /** 清该 agent 的成本基线（session 被停/回收后新进程按首条累计原值记账）。 */
  forget(agentName: string): void;
}

export const createClaudeEventNormalizer = (): ClaudeEventNormalizer => {
  const costDelta = createSessionCostDelta();
  return {
    normalize(agentName, ev, meta) {
      switch (ev?.type) {
        case "system": {
          if (ev.subtype === "init") {
            const snap = extractClaudeInitSnapshot(agentName, ev);
            const hasRichInit =
              snap.tools.length > 0 ||
              snap.mcpServers.length > 0 ||
              snap.slashCommands.length > 0 ||
              snap.permissionMode !== undefined ||
              snap.apiKeySource !== undefined ||
              snap.version !== undefined ||
              snap.cwd !== undefined;
            let metadata: AgentSessionInitMetadata | undefined;
            if (hasRichInit) {
              saveClaudeInitSnapshot(snap);
              const mcpConnected = snap.mcpServers.filter((s) => s.status === "connected").length;
              metadata = {
                ...(snap.permissionMode ? { permissionMode: snap.permissionMode } : {}),
                ...(snap.apiKeySource ? { apiKeySource: snap.apiKeySource } : {}),
                ...(snap.tools.length > 0 ? { toolCount: snap.tools.length } : {}),
                ...(snap.mcpServers.length > 0 ? { mcpConnected, mcpTotal: snap.mcpServers.length } : {}),
                ...(snap.slashCommands.length > 0 ? { slashCommandCount: snap.slashCommands.length } : {}),
              };
            }
            return [
              {
                type: "session",
                subtype: ev.subtype,
                sessionRef: typeof ev.session_id === "string" ? ev.session_id : undefined,
                model: typeof ev.model === "string" ? ev.model : undefined,
                ...(metadata ? { metadata } : {}),
              },
            ];
          }
          if (ev.subtype === "compact_boundary") {
            const cm = isPlainObject(ev.compact_metadata) ? ev.compact_metadata : undefined;
            const trigger = typeof cm?.trigger === "string" ? cm.trigger : "auto";
            const preTokens = asFiniteNumber(cm?.pre_tokens);
            const detail = preTokens != null ? `trigger=${trigger}, pre_tokens=${preTokens}` : `trigger=${trigger}`;
            return [{ type: "progress", message: `🗜️ 上下文已压缩（${detail}）` }];
          }
          if (ev.subtype === "permission_denied") {
            const tool = typeof ev.tool_name === "string" && ev.tool_name ? ev.tool_name : "unknown";
            const reason =
              typeof ev.decision_reason === "string" && ev.decision_reason
                ? ev.decision_reason
                : typeof ev.message === "string" && ev.message
                  ? ev.message
                  : "not allowed";
            return [{ type: "warning", code: "permission_denied", message: `工具权限被拒：${tool}（${reason}）` }];
          }
          if (ev.subtype === "api_retry") {
            const attempt = asFiniteNumber(ev.attempt);
            const maxRetries = asFiniteNumber(ev.max_retries);
            const status = asFiniteNumber(ev.error_status);
            const delayMs = asFiniteNumber(ev.retry_delay_ms);
            const parts = [
              attempt != null && maxRetries != null ? `第 ${attempt}/${maxRetries} 次` : null,
              status != null ? `HTTP ${status}` : typeof ev.error === "string" && ev.error ? ev.error : null,
              delayMs != null ? `${Math.round(delayMs)}ms 后重试` : null,
            ].filter(Boolean);
            return [
              {
                type: "warning",
                code: "api_retry",
                message: `上游 API 重试${parts.length ? `（${parts.join("，")}）` : ""}`,
              },
            ];
          }
          if (ev.subtype === "hook_response") {
            const hookLabel =
              [ev.hook_event, ev.hook_name].filter((x) => typeof x === "string" && x).join(":") || "hook";
            const outcome = typeof ev.outcome === "string" && ev.outcome ? ev.outcome : "completed";
            const detail = typeof ev.stderr === "string" && ev.stderr.trim() ? ` — ${ev.stderr.trim()}` : "";
            if (outcome === "error" || outcome === "blocked") {
              return [{ type: "warning", code: "hook_blocked", message: `Hook ${hookLabel} (${outcome})${detail}` }];
            }
            return [{ type: "progress", message: `🪝 Hook ${hookLabel} (${outcome})${detail}` }];
          }
          if (ev.subtype === "task_started") {
            const desc =
              typeof ev.description === "string" && ev.description
                ? ev.description
                : typeof ev.task_id === "string" && ev.task_id
                  ? ev.task_id
                  : "background";
            return [{ type: "progress", message: `🚀 后台任务已启动：${desc}` }];
          }
          if (ev.subtype === "task_notification" || ev.subtype === "task_completed" || ev.subtype === "task_stopped") {
            const status = typeof ev.status === "string" && ev.status ? ev.status : ev.subtype;
            const summary =
              typeof ev.summary === "string" && ev.summary
                ? ev.summary
                : typeof ev.task_id === "string" && ev.task_id
                  ? ev.task_id
                  : "background";
            return [{ type: "progress", message: `🔔 后台任务结束（${status}）：${summary}` }];
          }
          return [
            {
              type: "session",
              subtype: ev.subtype,
              sessionRef: typeof ev.session_id === "string" ? ev.session_id : undefined,
              model: typeof ev.model === "string" ? ev.model : undefined,
            },
          ];
        }
        case "tool_progress": {
          const tool = typeof ev.tool_name === "string" && ev.tool_name ? ev.tool_name : "tool";
          const elapsed = asFiniteNumber(ev.elapsed_time_seconds);
          const msg = elapsed != null ? `⏳ ${tool} 执行中（已耗时 ${Math.round(elapsed)}s）` : `⏳ ${tool} 执行中`;
          return [{ type: "progress", message: msg }];
        }
        case "rate_limit_event": {
          const info = isPlainObject(ev.rate_limit_info) ? ev.rate_limit_info : undefined;
          const status = typeof info?.status === "string" ? info.status : "";
          if (!status || status === "allowed") return [];
          const limitType =
            typeof info?.rateLimitType === "string" && info.rateLimitType ? `, ${info.rateLimitType}` : "";
          return [
            {
              type: "warning",
              code: "rate_limit",
              message: `上游限流提示（status=${status}${limitType}）`,
            },
          ];
        }
        case "assistant": {
          const turnId = typeof ev.message?.id === "string" ? ev.message.id : undefined;
          const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
          const out: AgentRuntimeEvent[] = [];
          for (const b of blocks) {
            if (!isPlainObject(b)) continue;
            if (b.type === "text" && typeof b.text === "string") {
              out.push({ type: "text", turnId, text: b.text });
            } else if (b.type === "thinking" && typeof b.thinking === "string") {
              out.push({ type: "thinking", turnId, text: b.thinking });
            } else if (b.type === "tool_use") {
              out.push({
                type: "tool.start",
                turnId,
                toolName: typeof b.name === "string" ? b.name : "?",
                toolUseId: typeof b.id === "string" ? b.id : undefined,
                input: b.input,
              });
            }
          }
          return out;
        }
        case "user": {
          // stream-json 里工具结果以 user 消息回灌
          const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
          const out: AgentRuntimeEvent[] = [];
          for (const b of blocks) {
            if (!isPlainObject(b)) continue;
            if (b.type === "tool_result") {
              out.push({
                type: "tool.end",
                toolUseId: typeof b.tool_use_id === "string" ? b.tool_use_id : undefined,
                output: blockText(b.content),
              });
            }
          }
          return out;
        }
        case "result": {
          const out: AgentRuntimeEvent[] = [];
          // P1-8：result.permission_denials 透出为警告帧，方便在观察面板与终端回放一眼定位权限拦截
          if (Array.isArray(ev.permission_denials) && ev.permission_denials.length > 0) {
            const deniedNames = [
              ...new Set(
                ev.permission_denials
                  .map((d) => (isPlainObject(d) && typeof d.tool_name === "string" ? d.tool_name : "unknown"))
                  .filter(Boolean),
              ),
            ];
            out.push({
              type: "warning",
              code: "permission_denials",
              message: `本回合有 ${ev.permission_denials.length} 次工具调用被权限拦截：${deniedNames.join(", ")}`,
            });
          }
          out.push({
            type: "turn.end",
            status: meta?.turnCancelled ? "cancelled" : ev.subtype === "success" ? "success" : "error",
            subtype: ev.subtype,
            result: ev.result == null ? undefined : String(ev.result),
            usage: {
              costUsd: costDelta.next(agentName, asFiniteNumber(ev.total_cost_usd)),
              durationMs: asFiniteNumber(ev.duration_ms),
              numTurns: asFiniteNumber(ev.num_turns),
            },
          });
          return out;
        }
        default:
          return [];
      }
    },
    forget(agentName) {
      costDelta.forget(agentName);
    },
  };
};

/**
 * one-shot 会话包装：每次 send 起一个新的 `claude --print` 进程。
 * stop() 幂等（只能标记——claudePrint 不暴露子进程句柄，进程短命本就随 send 结束）。
 */
const createClaudeOneshotSession = (
  options: AgentRuntimeOpenOptions,
  normalizer: ClaudeEventNormalizer,
): AgentRuntimeSession => {
  let stopped = false;
  return {
    get alive() {
      return !stopped;
    },
    async send(request) {
      if (stopped) throw new Error("runtime session stopped");
      try {
        const result = await claudePrint(
          request.prompt,
          options.resumeSessionRef,
          options.systemPromptFile,
          options.env,
          options.cwd,
          (ev) => {
            for (const normalized of normalizer.normalize(options.agentName, ev)) {
              options.onEvent(normalized);
            }
          },
          options.model,
          options.permissionMode,
          options.mcpConfigFile,
          options.addDirs,
          options.effort,
        );
        return result.sessionId ? { sessionRef: result.sessionId } : {};
      } finally {
        stopped = true;
      }
    },
    stop() {
      stopped = true;
    },
  };
};

export const createClaudeRuntimeDriver = (): AgentRuntimeDriver => {
  // 同一 driver 内 persistent / oneshot 共享一份 normalizer——agent 的成本基线
  // 与会话形态无关，只按 agentName 累计。
  const normalizer = createClaudeEventNormalizer();
  return {
    driverId: "claude-stream",
    runtimeIds: ["claude"],
    openSession(options) {
      if (options.mode === "oneshot") {
        return createClaudeOneshotSession(options, normalizer);
      }
      let activeTurnCtx: {
        conversationId: string;
        channel?: string;
        threadId?: string;
        kind?: DispatchKind;
      } | null = null;
      const liveRequests = new Map<string, ClaudeControlRequest>();
      const pc = new PersistentClaude({
        cwd: options.cwd,
        systemPromptFile: options.systemPromptFile,
        env: options.env,
        label: options.label,
        model: options.model,
        // P0-1/P0-2：生效权限档位（undefined = whitelist 语义，host 启用 stdio control）
        permissionMode: options.permissionMode,
        // P0-3：MCP/目录/effort 注入（P0-3 起 .mcp.json 改写经 --mcp-config）
        mcpConfigFile: options.mcpConfigFile,
        addDirs: options.addDirs,
        effort: options.effort,
        // A2：温启动——resumeSessionRef → --resume（来源 daemon-agent-sessions.json）
        resumeSessionId: options.resumeSessionRef,
        onResumeFailed: options.onResumeFailed,
        onStreamEvent: (ev, meta) => {
          for (const normalized of normalizer.normalize(options.agentName, ev, meta)) {
            options.onEvent(normalized);
          }
        },
        onControlRequest: (req) => {
          liveRequests.set(req.requestId, req);
          const { prompt, options: promptOpts } = formatClaudeControlPrompt(req);
          options.onLiveInterrupt?.({
            interruptId: req.requestId,
            prompt,
            options: promptOpts,
            expiresAt: Date.now() + loadDaemonEnv().approvalTimeoutMs,
          });
        },
        onControlCleared: (requestId) => {
          liveRequests.delete(requestId);
          options.onLiveInterruptCleared?.(requestId);
        },
        onExit: options.onExit,
      });
      // 实例本身即 session（dispatch 以实例身份做复用/失效判定），own-property
      // 挂载适配器方法——类上的 cancelTurn / stop 保持直通。
      const innerSend = pc.send.bind(pc);
      const session = pc as unknown as AgentRuntimeSession;
      session.send = async (request) => {
        activeTurnCtx = {
          conversationId: request.conversationId,
          channel: request.source.channel,
          threadId: request.source.threadId,
          kind: request.source.kind,
        };
        try {
          const content = buildClaudeUserContent(request.prompt, request.imageBlocks);
          if (typeof pc.sendTurn === "function") {
            const out = await pc.sendTurn(content);
            return out?.cancelled ? { status: "cancelled" } : undefined;
          }
          await innerSend(content);
          return undefined;
        } finally {
          activeTurnCtx = null;
          liveRequests.clear();
        }
      };
      session.resolveLiveInterrupt = (interruptId, decision) => {
        const req = liveRequests.get(interruptId);
        if (!req) return false;
        return pc.resolveControl(interruptId, mapSarpDecisionToClaudeControl(req, decision));
      };
      session.dismissLiveInterrupts = (message) => pc.dismissControls(message);
      session.getActiveTurnContext = () => activeTurnCtx;
      return session;
    },
    forgetAgent(agentName) {
      normalizer.forget(agentName);
    },
  };
};
