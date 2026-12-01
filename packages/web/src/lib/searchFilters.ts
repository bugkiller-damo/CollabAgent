/** 消息搜索筛选状态（SearchView）：发送者 / 范围 / 频道 / 时间，全部单选 */

export type SearchScope = "all" | "mentions" | "human" | "agent";
export type TimeRange = "any" | "today" | "7d" | "30d";

export interface SenderRef {
  id: string;
  type: "human" | "agent";
}

export interface SearchFilters {
  sender: SenderRef | null;
  scope: SearchScope;
  channelId: string | null;
  time: TimeRange;
}

export const DEFAULT_FILTERS: SearchFilters = {
  sender: null,
  scope: "all",
  channelId: null,
  time: "any",
};

/**
 * 时间范围 → since ISO（server 端 m.created_at >= since）：
 * today = now 的本地零点；7d/30d = now 往前 7/30 天；any = null。
 */
export function timeRangeSince(range: TimeRange, now: Date): string | null {
  switch (range) {
    case "today": {
      const d = new Date(now);
      d.setHours(0, 0, 0, 0);
      return d.toISOString();
    }
    case "7d":
      return new Date(now.getTime() - 7 * 86400_000).toISOString();
    case "30d":
      return new Date(now.getTime() - 30 * 86400_000).toISOString();
    default:
      return null;
  }
}

export function hasActiveFilters(f: SearchFilters): boolean {
  return f.sender !== null || f.scope !== "all" || f.channelId !== null || f.time !== "any";
}

/**
 * 组合 GET /api/messages/search 的 query 参数：默认值/空值一律省略；
 * 关键词 trim 后为空且无有效筛选时返回 null（调用方清空结果不发请求）。
 */
export function buildSearchParams(q: string, f: SearchFilters, now: Date): Record<string, string> | null {
  const params: Record<string, string> = {};
  const kw = q.trim();
  if (kw) params.q = kw;
  if (f.sender) {
    params.senderId = f.sender.id;
    params.senderType = f.sender.type;
  }
  if (f.scope !== "all") params.scope = f.scope;
  if (f.channelId) params.channelId = f.channelId;
  const since = timeRangeSince(f.time, now);
  if (since) params.since = since;
  return Object.keys(params).length > 0 ? params : null;
}
