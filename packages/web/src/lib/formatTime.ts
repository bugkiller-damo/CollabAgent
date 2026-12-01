/** 智能时间格式化：根据距离当前时间的远近，选择合适的显示粒度 */
export function formatTime(iso: string | undefined | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  const now = new Date();
  const diffSec = Math.floor((now.getTime() - d.getTime()) / 1000);
  const diffDay = Math.floor(
    (Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) -
      Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())) /
      86400000,
  );

  const time = d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });

  // 不到 1 分钟 → "刚刚"
  if (diffSec < 60) return "刚刚";
  // 不到 1 小时 → "X 分钟前"
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  // 今天 → "HH:MM"
  if (diffDay === 0) return time;
  // 昨天 → "昨天 HH:MM"
  if (diffDay === 1) return `昨天 ${time}`;
  // 今年 → "M月D日 HH:MM"
  if (d.getFullYear() === now.getFullYear()) {
    const md = d.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
    return `${md} ${time}`;
  }
  // 往年 → "YYYY年M月D日"
  return d.toLocaleDateString("zh-CN", { year: "numeric", month: "numeric", day: "numeric" });
}

/** 按本地日历日生成分组 key（YYYY-MM-DD）；无效时间戳返回空串 */
export function messageDayKey(iso: string | undefined | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** 聊天日期分隔线文案：今天 / 昨天 / M月D日 / YYYY年M月D日 */
export function formatDateDivider(iso: string | undefined | null, now: Date = new Date()): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const diffDay = Math.floor(
    (Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) -
      Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())) /
      86400000,
  );
  if (diffDay === 0) return "今天";
  if (diffDay === 1) return "昨天";
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 将消息与待发队列组装为带日期分隔线的扁平列表（普通列表与虚拟列表共用） */
export function buildMessageListItems<M extends { time?: string; createdAt?: string; created_at?: string }, P>(
  messages: readonly M[],
  pending: readonly P[],
  now: Date = new Date(),
) {
  const items: Array<
    { kind: "date"; key: string; label: string } | { kind: "msg"; data: M } | { kind: "pending"; data: P }
  > = [];
  let prevDay = "";
  for (const m of messages) {
    const iso = m.time || m.createdAt || m.created_at;
    const day = messageDayKey(iso);
    if (day && day !== prevDay) {
      items.push({ kind: "date", key: `date:${day}`, label: formatDateDivider(iso, now) });
      prevDay = day;
    }
    items.push({ kind: "msg", data: m });
  }
  for (const p of pending) {
    items.push({ kind: "pending", data: p });
  }
  return items;
}
