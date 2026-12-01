/**
 * P1-9：Claude headless slash 命令解析（`/compact`、`/clear` 及白名单自定义命令）。
 *
 * 规则：
 * - 允许频道内 `@agent /compact`、`@agent /clear` 或 DM 内直接 `/compact`、`/clear`；
 * - 整条消息去掉开头的 `@<agentName>` 后必须是单行 `/<cmd>` 或 `/<cmd> <args>`；
 * - `<cmd>` 必须命中 `allowlist`（默认 `["compact", "clear"]`，可用 `SLOCK_CLAUDE_SLASH_COMMANDS` 配置）；
 * - 拒绝多行文本或 `/etc/hosts`、`/api/v1` 等路径形态（命令名不得含 `/`）。
 */

export const DEFAULT_CLAUDE_SLASH_COMMANDS = ["compact", "clear"] as const;

export interface ParsedClaudeSlashCommand {
  /** 归一化后的小写命令名（不含 `/`），例如 `"compact"` / `"clear"` */
  command: string;
  /** 紧随命令后的可选参数（已 trim） */
  args: string;
  /** 发给 Claude stdin 的裸命令行，例如 `"/compact"` 或 `"/compact 保留接口契约"` */
  rawLine: string;
}

const SLASH_CMD_RE = /^\/([a-z][a-z0-9_-]{0,31})(?:\s+(.*))?$/i;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parseClaudeSlashCommand(
  rawText: string,
  agentName: string,
  allowlist: readonly string[] = DEFAULT_CLAUDE_SLASH_COMMANDS,
): ParsedClaudeSlashCommand | null {
  if (!rawText || allowlist.length === 0) return null;
  let body = rawText.trim();
  if (!body) return null;
  // 剥离频道消息开头的 @<agentName>（兼容多个连续空格或冒号/逗号）
  if (agentName) {
    const mentionRe = new RegExp(`^@${escapeRegExp(agentName)}(?:[\\s,:：，]+|$)`, "i");
    body = body.replace(mentionRe, "").trim();
  }
  if (!body.startsWith("/") || /[\r\n]/.test(body)) return null;
  const m = SLASH_CMD_RE.exec(body);
  if (!m) return null;
  const command = m[1]!.toLowerCase();
  const allowed = new Set(allowlist.map((c) => c.toLowerCase()));
  if (!allowed.has(command)) return null;
  const args = (m[2] ?? "").trim();
  return {
    command,
    args,
    rawLine: args ? `/${command} ${args}` : `/${command}`,
  };
}
