import { describe, expect, it } from "vitest";
import { buildSearchParams, DEFAULT_FILTERS, hasActiveFilters, timeRangeSince } from "./searchFilters";

const NOW = new Date("2026-11-05T15:30:00+08:00");

describe("timeRangeSince", () => {
  it("today = now 的本地零点", () => {
    const d = new Date(NOW);
    d.setHours(0, 0, 0, 0);
    expect(timeRangeSince("today", NOW)).toBe(d.toISOString());
  });
  it("7d / 30d 相对偏移", () => {
    expect(timeRangeSince("7d", NOW)).toBe(new Date(NOW.getTime() - 7 * 86400_000).toISOString());
    expect(timeRangeSince("30d", NOW)).toBe(new Date(NOW.getTime() - 30 * 86400_000).toISOString());
  });
  it("any → null", () => {
    expect(timeRangeSince("any", NOW)).toBeNull();
  });
});

describe("buildSearchParams", () => {
  it("关键词 trim 进 q；全默认时仅 q", () => {
    expect(buildSearchParams("  hello  ", { ...DEFAULT_FILTERS }, NOW)).toEqual({ q: "hello" });
  });
  it("无关键词且无筛选 → null", () => {
    expect(buildSearchParams("   ", { ...DEFAULT_FILTERS }, NOW)).toBeNull();
    expect(buildSearchParams("", { ...DEFAULT_FILTERS }, NOW)).toBeNull();
  });
  it("仅筛选无关键词也出参（server 支持纯筛选）", () => {
    const p = buildSearchParams("", { ...DEFAULT_FILTERS, scope: "human" }, NOW);
    expect(p).toEqual({ scope: "human" });
  });
  it("sender 展开成 senderId + senderType", () => {
    const p = buildSearchParams("x", { ...DEFAULT_FILTERS, sender: { id: "u-1", type: "agent" } }, NOW);
    expect(p).toEqual({ q: "x", senderId: "u-1", senderType: "agent" });
  });
  it("scope=all / channelId=null / time=any 一律省略", () => {
    const p = buildSearchParams("x", { sender: null, scope: "all", channelId: null, time: "any" }, NOW);
    expect(p).toEqual({ q: "x" });
  });
  it("满筛选：q + sender + scope + channelId + since", () => {
    const p = buildSearchParams(
      "k",
      {
        sender: { id: "u-9", type: "human" },
        scope: "mentions",
        channelId: "ch-1",
        time: "7d",
      },
      NOW,
    )!;
    expect(p.q).toBe("k");
    expect(p.senderId).toBe("u-9");
    expect(p.senderType).toBe("human");
    expect(p.scope).toBe("mentions");
    expect(p.channelId).toBe("ch-1");
    expect(p.since).toBe(new Date(NOW.getTime() - 7 * 86400_000).toISOString());
  });
});

describe("hasActiveFilters", () => {
  it("默认态 false", () => {
    expect(hasActiveFilters({ ...DEFAULT_FILTERS })).toBe(false);
  });
  it("任一非默认 true", () => {
    expect(hasActiveFilters({ ...DEFAULT_FILTERS, sender: { id: "a", type: "human" } })).toBe(true);
    expect(hasActiveFilters({ ...DEFAULT_FILTERS, scope: "mentions" })).toBe(true);
    expect(hasActiveFilters({ ...DEFAULT_FILTERS, channelId: "c" })).toBe(true);
    expect(hasActiveFilters({ ...DEFAULT_FILTERS, time: "today" })).toBe(true);
  });
});
