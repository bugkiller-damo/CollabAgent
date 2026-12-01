import { composePresence, type Message } from "@collabagent/shared";
import {
  threadBufferKey,
  useAgentStore,
  useAuthStore,
  useChannelStore,
  useInterruptStore,
  useMessageStore,
  useServerStore,
} from "../stores";
import type { AgentActivity } from "../stores/agentStore";
import { useNotificationStore } from "../stores/notificationStore";
import { useTerminalStore } from "../stores/terminalStore";
import { toast } from "../stores/toastStore";
import type {
  AgentDeliverEvent,
  AgentDeliveryDeadLetterEvent,
  AgentDeliveryQueuedEvent,
  AgentInterruptsEvent,
  AgentPresenceEvent,
  AgentProgressEvent,
  AgentStatusEvent,
  MessageDeleteEvent,
  MessageUpdateEvent,
  NotificationNewEvent,
  NotificationReadEvent,
  ProfileUpdateEvent,
  TerminalFrameEvent,
  TerminalHistoryEvent,
  TerminalObsFrameEvent,
  TerminalObsHistoryEvent,
  WsServerEvent,
} from "../types";

/**
 * WS 事件路由（O16 从 AppLayout 抽出的 onMessage switch）——store 只消费事件，
 * 不感知连接。需在 Pinia 激活后调用（AppLayout 在 setup 内装配，天然满足）。
 */
export function dispatchWsEvent(msg: WsServerEvent): void {
  const messageStore = useMessageStore();
  const channelStore = useChannelStore();
  const authStore = useAuthStore();
  const agentStore = useAgentStore();
  const notificationStore = useNotificationStore();
  const terminalStore = useTerminalStore();
  const serverStore = useServerStore();
  const interruptStore = useInterruptStore();

  // 统一按 string 取 type：WsServerEvent 是多个来源的并集（shared WsServerMessage +
  // LocalWsEvent + AgentStatusEvent），直接解构会被 TS 收窄成单一 union 而误报无可比性
  const type = (msg as { type?: string }).type;

  if (type === "notification.new") {
    const ev = msg as unknown as NotificationNewEvent;
    notificationStore.prependNotification(ev.notification);
  }
  // P1.25：已读多端同步——任一标签页标记已读后 server 广播回来（发起端 store 已
  // 乐观更新，markAsRead/markAllAsRead 幂等：已读行直接跳过/计数不重复减）。
  if (type === "notification.read") {
    const m = msg as unknown as NotificationReadEvent;
    if (m.all) notificationStore.markAllAsRead();
    else if (Array.isArray(m.ids)) for (const id of m.ids) notificationStore.markAsRead(id);
  }
  // 终端观察（G3）：daemon 推来的终端帧写入 terminalStore
  if (type === "terminal:frame") {
    const f = msg as unknown as TerminalFrameEvent;
    terminalStore.setFrame(f.agentName, {
      screen: f.screen || "",
      status: f.status || "unknown",
      time: f.time,
    });
  }
  // B1 结构化观察帧：事件流面板消费（obs-history 整体置换，obs-frame 逐条追加）
  if (type === "terminal:obs-frame") {
    const f = msg as unknown as TerminalObsFrameEvent;
    if (f.agentName && f.frame) terminalStore.appendObsFrame(f.agentName, f.frame);
  }
  if (type === "terminal:obs-history") {
    const f = msg as unknown as TerminalObsHistoryEvent;
    if (f.agentName && Array.isArray(f.frames)) terminalStore.setObsHistory(f.agentName, f.frames);
  }
  if (type === "terminal:history") {
    const f = msg as unknown as TerminalHistoryEvent;
    if (f.agentName && typeof f.text === "string") terminalStore.setHistory(f.agentName, f.text);
  }
  if (type === "agent:progress") {
    const p = msg as unknown as AgentProgressEvent;
    if (p.phase === "end") agentStore.clearProgress(p.channelName || "", p.agentName);
    else if (p.agentName && p.channelName) agentStore.setProgress(p.channelName, p.agentName, p.headline || "思考");
  }
  if (type === "agent:presence") {
    const p = msg as unknown as AgentPresenceEvent;
    if (p.agentName) {
      const duty = p.duty === "off" ? "off" : "on";
      const computerOnline = !!p.computerOnline;
      agentStore.applyPresence({
        agentName: p.agentName,
        agentId: p.agentId,
        duty,
        computerOnline,
        presence: p.presence ?? composePresence(duty, computerOnline),
      });
    }
  }
  if (type === "agent:status" || type === "agent:activity") {
    const a = msg as unknown as AgentStatusEvent;
    // daemon 上报带 agentName（G7 last_pty_line）；旧消息只有 agentId，兜底
    const id = a.agentName || a.agentId || "agent";
    const status = type === "agent:status" ? a.status || "idle" : "working";
    agentStore.updateStatus(id, status as AgentActivity, a.detail || "");
  }
  // 批次 C（P1.4）：daemon 的 pending interrupt 全量快照（per-machine 置换；
  // daemon 断连 server 推空表清条目）。审批门组件读 interruptStore 按会话过滤。
  if (type === "agent:interrupts") {
    const m = msg as unknown as AgentInterruptsEvent;
    interruptStore.setMachine(m.machineUuid, Array.isArray(m.interrupts) ? m.interrupts : []);
  }
  // 门控投递反馈：daemon 把发给忙碌 agent 的消息排队了（agent 空闲后按序投递，不丢）
  if (type === "agent:delivery-queued") {
    const q = msg as unknown as AgentDeliveryQueuedEvent;
    toast.info(`@${q.agentName} 正在工作，消息已缓冲，将在其空闲后自动投递`);
  }
  // A1 派发队列死信：重试多次仍投递失败（或 agent 已停止）——消息确认丢失，需人工介入
  if (type === "agent:delivery-dead-letter") {
    const m = msg as unknown as AgentDeliveryDeadLetterEvent;
    // P1.26：server 侧 dispatch 离线告警（reason="daemon-offline"）——目标 agent 的
    // owner daemon 未连接，消息不会实时送达也不会被唤醒（重连不补拉）。与 daemon
    // 上报的 A1 死信（重试耗尽）区分文案。
    if (m.reason === "daemon-offline") {
      toast.warning(`发给 @${m.agentName} 的消息暂未送达（对方 daemon 离线）：${m.error || "对方设备未连接"}`);
    } else {
      toast.error(`发给 @${m.agentName} 的消息投递失败（已自动重试多次）：${m.error || "未知原因"}，请重新发送`);
    }
  }
  // 资料变更（头像/显示名/handle）：就地回写所有频道成员缓存——成员面板 /
  // AgentStatusBar / 消息行头像读 membersByChannelId，不落刷新即同步。
  // 自己的人类资料在别处改动时顺带同步会话缓存（侧栏头像、多标签页一致）。
  if (type === "profile:update") {
    const p = msg as unknown as ProfileUpdateEvent;
    if (p.memberId) {
      const memberType = p.memberType === "agent" ? "agent" : "human";
      channelStore.applyMemberProfile({
        memberType,
        memberId: String(p.memberId),
        handle: typeof p.handle === "string" ? p.handle : undefined,
        displayName: typeof p.displayName === "string" ? p.displayName : undefined,
        avatarUrl: p.avatarUrl ?? null,
      });
      if (memberType === "human" && String(p.memberId) === String(authStore.user?.id)) {
        authStore.updateUser({
          ...(typeof p.displayName === "string" ? { displayName: p.displayName } : {}),
          // null → null 显式清空（侧栏头像回字母兜底）；缺字段时 ?? null 与下发口径一致
          avatarUrl: p.avatarUrl ?? null,
        });
      }
    }
  }
  if (type === "message:update") {
    const ev = msg as unknown as MessageUpdateEvent;
    if (ev.message) messageStore.applyMessageUpdate(ev.message.id, ev.message.content, ev.message.editedAt);
  }
  if (type === "message:delete") {
    const ev = msg as unknown as MessageDeleteEvent;
    if (ev.message) {
      const id = ev.message.id;
      // D4 进度条硬删：从列表拿掉，不留「已删除」占位
      const wasProgress = Object.values(messageStore.messagesByTarget).some((list) =>
        list.some((m) => m.id === id && String(m.content ?? "").startsWith("⏳")),
      );
      messageStore.applyMessageDelete(id, { remove: wasProgress });
    }
  }
  if (type === "agent:deliver") {
    const ev = msg as unknown as AgentDeliverEvent;
    const m = ev.message;
    if (!m) return;
    // 乐观行调和（O15）：回执带上发送时的 clientNonce，先清掉本地对应的 pending 乐观行
    if (m.clientNonce) messageStore.ackPendingByNonce(m.clientNonce);
    // server 广播统一发 camelCase threadId（messages.ts / agents-messages.ts /
    // agents-dispatch.ts 三处同口径）；snake 仅作兜底
    const threadId = m.threadId || m.thread_id || null;
    // server 三处广播（messages.ts / agents-messages.ts / agents-dispatch.ts）的 channelId
    // 统一为 "#name" / "dm:<uuid>"；频道类 target 再前缀 serverId 作本地 key——
    // 跨 server 同名频道（两边都有 general）在缓冲区/未读计数里必须消歧（guild 化）
    const msgServerId = m.serverId ?? null;
    const targetKey =
      typeof m.channelId === "string" && m.channelId.startsWith("#") && msgServerId
        ? `${msgServerId}:${m.channelId}`
        : m.channelId;
    const normalized: Message & { senderHandle?: string } = {
      id: m.id,
      seq: m.seq,
      channelId: targetKey,
      senderId: m.senderId,
      senderName: m.senderName || "unknown",
      senderHandle: m.senderHandle,
      senderType: m.senderType || "human",
      content: m.content,
      time: m.time || new Date().toISOString(),
      attachments: m.attachments || [],
      // P0-2 修复①：透传 threadId——receiveMessage 的「threadId 不入主列表」守卫
      // 据此拦截线程回复（此前显式构造丢弃该字段，线程回复漏进主频道列表，还推进
      // 主列表 lastSeenSeq，重连 backfill 会跳过其间未到达的顶层消息）
      threadId: threadId ?? undefined,
    };
    messageStore.receiveMessage(normalized);
    // P0-2 修复②③：线程回复绕开主列表守卫、直写线程缓冲区；key 与 ThreadView
    // 路由参数同口径（不带 #，threadBufferKey 统一约定）
    if (threadId) {
      messageStore.receiveThreadReply(threadBufferKey(targetKey, threadId), normalized, targetKey, threadId);
    }
    // P1-9 未读计数：仅频道消息计入。key 为 (serverId, 频道名)——其他 server 的同名
    // 频道消息进对应 server 的未读桶；当前正在看的频道（同 server 同名）才不计。
    // DM 不计：全站无 per-DM 未读徽标消费方，计入只推高聚合值且无任何清除路径；
    // DM 提醒由独立通知链路覆盖（server 发 type:"dm" 通知 → notificationStore）
    if (typeof m.channelId === "string" && m.channelId.startsWith("#")) {
      const name = m.channelId.slice(1);
      const isViewing = msgServerId === (serverStore.activeServerId ?? null) && name === channelStore.activeChannelName;
      if (!isViewing) channelStore.incrementUnread(msgServerId, name);
    }
  }
}
