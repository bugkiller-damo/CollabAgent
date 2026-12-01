-- 消息搜索 ILIKE 支撑：pg_trgm GIN 索引
-- /api/messages/search 与 /internal/agent/:agentId/search 改用 m.content ILIKE
-- 子串匹配（'simple' 分词不切分 CJK，中文只能整词命中）；本索引让
-- content ILIKE '%term%' 走 trigram 索引而非全表扫描。
-- pg_trgm 为 contrib 扩展，managed PG 一般可用；不可用时降级为顺序扫描，不阻断启动。
DO $$
BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS pg_trgm;
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_messages_content_trgm
        ON messages USING gin (content gin_trgm_ops)';
    RAISE NOTICE 'pg_trgm enabled: messages.content ILIKE search indexed';
  EXCEPTION WHEN OTHERS THEN
    -- 扩展不可用，不阻断启动，仅记录警告
    RAISE NOTICE 'pg_trgm not available: ILIKE search will seq-scan. Hint: enable pg_trgm for indexed search.';
  END;
END
$$;
