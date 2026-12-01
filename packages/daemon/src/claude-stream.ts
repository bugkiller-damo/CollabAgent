/**
 * Claude Code `--output-format stream-json` 事件的保守联合类型（P1.13 + P1-8 观察性补齐）。
 *
 * 不走 Zod：热路径上每行 stdout 一次 parse，未知 type / 多余字段必须静默忽略
 * （`streamEventToFrames` 对 mystery/null 返回 []，单测锁死）。在 JSON.parse
 * 边界用 `asClaudeStreamEvent` 收成联合，之后不再 `ev: any`。
 */

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export type ClaudeStreamSystemEvent = {
  type: "system";
  subtype?: string;
  session_id?: string;
  model?: string;
  // P1-8：init 全字段建模（parity 自检快照）
  cwd?: string;
  claude_code_version?: string;
  permissionMode?: string;
  apiKeySource?: string;
  tools?: unknown;
  mcp_servers?: unknown;
  slash_commands?: unknown;
  skills?: unknown;
  plugins?: unknown;
  agents?: unknown;
  // P1-8：compact_boundary / permission_denied / api_retry / hook_* 观察字段
  compact_metadata?: unknown;
  tool_name?: string;
  decision_reason?: string;
  message?: string;
  attempt?: number;
  max_retries?: number;
  retry_delay_ms?: number;
  error_status?: number;
  error?: string;
  hook_name?: string;
  hook_event?: string;
  outcome?: string;
  stderr?: string;
  stdout?: string;
  // P1-7：后台任务生命周期事件（task_started / task_notification）
  task_id?: string;
  tool_use_id?: string;
  status?: string;
  summary?: string;
  description?: string;
};

export type ClaudeStreamAssistantEvent = {
  type: "assistant";
  message?: { id?: string; content?: unknown };
};

export type ClaudeStreamUserEvent = {
  type: "user";
  message?: { role?: string; content?: unknown };
};

export type ClaudeStreamPermissionDenial = {
  tool_name?: string;
  tool_use_id?: string;
  tool_input?: unknown;
};

export type ClaudeStreamResultEvent = {
  type: "result";
  subtype?: string;
  is_error?: boolean;
  duration_ms?: unknown;
  total_cost_usd?: unknown;
  num_turns?: unknown;
  result?: unknown;
  session_id?: string;
  /** P1-8：2.1.274 probe B 实测字段——记录本回合被权限拦截的工具列表 */
  permission_denials?: unknown;
};

/** P1-8：长工具执行中的心跳进度事件（2.1.274/2.1.333 实测约每 30s 一次） */
export type ClaudeStreamToolProgressEvent = {
  type: "tool_progress";
  tool_use_id?: string;
  tool_name?: string;
  elapsed_time_seconds?: number;
  parent_tool_use_id?: string | null;
};

/** P1-8：上游限流状态事件 */
export type ClaudeStreamRateLimitEvent = {
  type: "rate_limit_event";
  rate_limit_info?: {
    status?: string;
    resetsAt?: number;
    rateLimitType?: string;
    utilization?: number;
  };
};

export type ClaudeStreamEvent =
  | ClaudeStreamSystemEvent
  | ClaudeStreamAssistantEvent
  | ClaudeStreamUserEvent
  | ClaudeStreamResultEvent
  | ClaudeStreamToolProgressEvent
  | ClaudeStreamRateLimitEvent;

const KNOWN_TYPES = new Set(["system", "assistant", "user", "result", "tool_progress", "rate_limit_event"]);

/**
 * JSON.parse 之后的唯一收口。非对象 / 无 type / 未知 type → null
 *（调用方当旁路事件丢掉；PersistentClaude 仍按「任意合法 JSON」续命超时）。
 */
export const asClaudeStreamEvent = (u: unknown): ClaudeStreamEvent | null => {
  if (!isPlainObject(u) || typeof u.type !== "string" || !KNOWN_TYPES.has(u.type)) return null;
  return u as ClaudeStreamEvent;
};
