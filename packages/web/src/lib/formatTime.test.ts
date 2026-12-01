import { describe, expect, it } from "vitest";
import { buildMessageListItems, formatDateDivider, messageDayKey } from "./formatTime";

describe("formatTime 日期分隔线辅助函数", () => {
  const now = new Date(2026, 10, 30, 15, 0, 0); // 2026-11-30 本地时间

  it("messageDayKey 按本地日历输出 YYYY-MM-DD，非法输入返回空串", () => {
    expect(messageDayKey(new Date(2026, 10, 30, 9, 5).toISOString())).toBe("2026-11-30");
    expect(messageDayKey("")).toBe("");
    expect(messageDayKey("not-a-date")).toBe("");
  });

  it("formatDateDivider 区分今天 / 昨天 / 同年 / 跨年", () => {
    expect(formatDateDivider(new Date(2026, 10, 30, 8, 0).toISOString(), now)).toBe("今天");
    expect(formatDateDivider(new Date(2026, 10, 29, 23, 59).toISOString(), now)).toBe("昨天");
    expect(formatDateDivider(new Date(2026, 9, 5, 12, 0).toISOString(), now)).toBe("10月5日");
    expect(formatDateDivider(new Date(2025, 11, 31, 12, 0).toISOString(), now)).toBe("2025年12月31日");
  });

  it("buildMessageListItems 跨天插分隔线、同天合并、待发消息挂尾部", () => {
    const m1 = { id: "1", time: new Date(2026, 10, 29, 10, 0).toISOString() };
    const m2 = { id: "2", time: new Date(2026, 10, 29, 11, 0).toISOString() };
    const m3 = { id: "3", createdAt: new Date(2026, 10, 30, 9, 0).toISOString() };
    const p1 = { tempId: "t1" };

    const items = buildMessageListItems([m1, m2, m3], [p1], now);
    expect(items).toEqual([
      { kind: "date", key: "date:2026-11-29", label: "昨天" },
      { kind: "msg", data: m1 },
      { kind: "msg", data: m2 },
      { kind: "date", key: "date:2026-11-30", label: "今天" },
      { kind: "msg", data: m3 },
      { kind: "pending", data: p1 },
    ]);
  });
});
