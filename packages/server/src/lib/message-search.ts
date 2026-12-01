/**
 * 消息内容搜索匹配（ILIKE 子串语义）。
 *
 * 为什么不用 tsvector/to_tsvector：'simple' 配置不会切分 CJK——一段无空格中文
 * 只产出整句 token（'这个我做不到，下次再说' → '这个我做不到' / '下次再说'），
 * 只有整词查询能命中，"这个我" 这类子串查询永远落空。ILIKE 是子串匹配，
 * CJK/英文一视同仁且大小写不敏感；多词按空白切分后 AND 连接（全部命中才算匹配）。
 * 配合 migration 036 的 pg_trgm GIN 索引（idx_messages_content_trgm）可走索引。
 */

const MAX_TERMS = 8;

// Postgres LIKE 默认转义符是反斜杠：\ 先行，再 % 和 _，避免二次转义
function escapeLike(term: string): string {
  return term.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

/**
 * 把查询串转成 `(<column> ILIKE $n AND ...)` 片段 + 参数。
 * 空白切分、去重、封顶 8 词；无有效词返回 null（调用方短路返回空结果）。
 */
export function buildContentMatch(
  q: string | undefined,
  startIndex: number,
  column = "m.content",
): { clause: string; params: string[] } | null {
  const terms = Array.from(new Set((q ?? "").split(/\s+/).filter(Boolean))).slice(0, MAX_TERMS);
  if (terms.length === 0) return null;
  const clause = `(${terms.map((_, i) => `${column} ILIKE $${startIndex + i}`).join(" AND ")})`;
  return { clause, params: terms.map((t) => `%${escapeLike(t)}%`) };
}
