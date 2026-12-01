// ============================================================
// CollabAgent — 共享类型定义
// 基于 Slock 数据模型逆向分析
// ============================================================

import type { AgentDuty, AgentPresence } from "./presence.js";

// ---- 基础类型 ----

export type UUID = string;
export type ISO8601 = string;
export type Email = string;

// ---- 消息 ----

export type MessageType = "human" | "agent" | "system";

export type TargetKind = "channel" | "dm" | "thread";

export interface MessageTarget {
  kind: TargetKind;
  channel?: string; // "#general"
  peer?: string; // "@alice" (DM)
  threadId?: string; // 线程短 ID (8 字符)
}

export interface Message {
  id: UUID;
  seq: number; // 全局递增序列号
  channelId: UUID;
  senderId: UUID;
  senderName: string;
  /** users.handle / agents.name；点开档案用。历史消息可能缺省 */
  senderHandle?: string;
  senderType: MessageType;
  content: string; // Markdown
  time: ISO8601;
  threadId?: UUID; // 所属线程的父消息 ID (NULL = top-level)
  replyTarget?: string;
  // 任务扩展
  taskNumber?: number;
  taskStatus?: TaskStatus;
  taskAssignee?: UUID;
  // 附件
  attachments?: AttachmentRef[];
  // 反应
  reactions?: Reaction[];
  // Trace
  traceparent?: string;
}

export interface Reaction {
  emoji: string;
  userId: UUID;
  createdAt: ISO8601;
}

export interface AttachmentRef {
  id: UUID;
  /** 线上 wire 字段名（server attachmentsJson / send 载荷、web chat/types 同口径）。F8 由 name 更名对齐 */
  filename: string;
  mimeType: string;
  sizeBytes: number;
  /** 下载地址：/api/attachments/<id>（ACL 端点）。F7 起 server 恒下发，F8 收口为必填 */
  url: string;
  /** 缩略图 URL（批次二 F11 占位；未生成时不下发） */
  thumbnailUrl?: string;
}

// ---- 频道 ----

export type ChannelVisibility = "public" | "private";

export interface Channel {
  id: UUID;
  serverId: UUID;
  name: string; // "#general"
  description?: string;
  visibility: ChannelVisibility;
  joined?: boolean; // 当前用户/agent 是否已加入
  archived: boolean;
  memberCount: number;
  createdAt: ISO8601;
  /** T8：频道经理自动分诊开关（DB 列 manager_triage_enabled；默认关） */
  managerTriageEnabled?: boolean;
}

export type MemberRole = "owner" | "admin" | "member";
export type MemberType = "human" | "agent";

export interface ChannelMember {
  channelId: UUID;
  memberId: UUID;
  memberType: MemberType;
  role: MemberRole;
  joinedAt: ISO8601;
}

// ---- 成员档案（GET /api/people/:handle）----

export interface PersonChannelContext {
  id: string;
  role: string | null;
  isManager: boolean;
  joinedAt: string | null;
}

export interface PersonChannelMembership {
  id: string;
  name: string;
  role: string | null;
  isManager?: boolean;
  /** public / private / dm；旧数据可能缺省 */
  type?: "public" | "private" | "dm";
  description?: string | null;
  /** DM 对端 handle，用于跳转 /dm/:handle */
  peerHandle?: string | null;
}

export interface PersonComputerRef {
  id: string;
  name: string;
  online: boolean;
}

/** Agent 档案的创建人（agents.user_id → users）；人类档案无此字段 */
export interface PersonCreatorRef {
  id: UUID;
  handle: string;
  displayName: string | null;
  avatarUrl: string | null;
}

/** 人类档案的「创建的 Agent」条目（当前 server 范围内该用户名下的 agent） */
export interface PersonAgentRef {
  id: UUID;
  /** agent name（@handle 口径） */
  handle: string;
  displayName: string | null;
  avatarUrl: string | null;
}

export interface PersonStats {
  messages: number;
  tasksOpen: number;
  tasksDone: number;
  costUsd?: number | null;
  /** §14.2：窗口内 USD 未计量回合数（>0 时 costUsd 不是全貌，UI 标「未计量」） */
  unmeteredTurns?: number;
  /** 窗口内 token 合计（无 USD 计量时的主要用量观测面） */
  totalTokens?: number;
}

export interface PersonProfile {
  type: MemberType;
  id: string;
  handle: string;
  displayName: string | null;
  description: string | null;
  avatarUrl: string | null;
  createdAt: string;
  lastMessageAt?: string | null;
  runtime?: string;
  model?: string;
  /** Phase 4：bridge runtime 的本机 manifest entrypoint id（非 bridge 为空） */
  entrypoint?: string;
  /** P0-1：claude 权限档位（缺省 = whitelist） */
  permissionMode?: ClaudePermissionMode;
  /** P0-3：claude 项目目录/附加目录——仅向 agent owner 透出（路径是机主隐私） */
  projectDir?: string;
  addDirs?: string[];
  /** @deprecated 用 presence；值为值班且办公室开门 */
  isOnline?: boolean;
  duty?: AgentDuty;
  presence?: AgentPresence;
  ownedByMe?: boolean;
  computer?: PersonComputerRef | null;
  createdBy?: PersonCreatorRef | null;
  /** 人类档案：该用户在请求 server 语境下创建的 agent 列表 */
  agents?: PersonAgentRef[];
  channel?: PersonChannelContext | null;
  channels: PersonChannelMembership[];
  channelsHasMore?: boolean;
  channelsCapped?: boolean;
}

// ---- 用户 ----

export interface User {
  id: UUID;
  handle: string; // @mention 唯一标识
  displayName: string;
  description?: string;
  avatarUrl?: string;
  createdAt: ISO8601;
}

// ---- Agent ----

export type AgentStatus = "active" | "inactive" | "sleeping";

export interface Agent {
  id: UUID;
  userId: UUID;
  serverId: UUID;
  name: string; // stable @handle
  displayName: string;
  description?: string;
  avatarUrl?: string;
  status: AgentStatus;
  duty?: AgentDuty;
  presence?: AgentPresence;
  runtime: string; // "claude" | "codex" | "kimi" | ...
  model: string;
  capabilities: string[]; // ["send", "read", "tasks", ...]
  createdAt: ISO8601;
}

// ---- 任务 ----

export type TaskStatus = "todo" | "in_progress" | "in_review" | "done";

export interface Task {
  number: number; // 频道内自增
  messageId: UUID;
  channelId: UUID;
  title: string;
  status: TaskStatus;
  assignee?: UUID; // agent ID
  createdAt: ISO8601;
  updatedAt: ISO8601;
}

// ---- 提醒 ----

export type ReminderStatus = "scheduled" | "fired" | "canceled";

export type RepeatRule = string; // "every:15m" | "daily@09:00" | "weekly:mon,fri@09:00"

// T2:kind='patrol' 时为 agent 定时巡检任务(设计:docs/2026-08-19/02-t2-agent-patrol-design.md)
export type ReminderKind = "reminder" | "patrol";

export interface Reminder {
  id: UUID;
  ownerId: UUID;
  kind?: ReminderKind;
  title: string;
  instructions?: string;
  fireAt: ISO8601;
  repeatRule?: RepeatRule;
  channelRef?: string;
  anchorMsgId?: UUID;
  status: ReminderStatus;
  paused?: boolean;
  consecutiveSilent?: number;
  maxConsecutiveSilent?: number;
  createdAt: ISO8601;
}

export type ReminderEventType =
  | "created"
  | "fired"
  | "snoozed"
  | "updated"
  | "canceled"
  | "dismissed"
  | "paused"
  | "resumed"
  | "auto_paused";

export interface ReminderEvent {
  id: UUID;
  reminderId: UUID;
  eventType: ReminderEventType;
  detail?: Record<string, unknown>;
  createdAt: ISO8601;
}

// ---- 附件 ----

export interface Attachment {
  id: UUID;
  uploaderId: UUID;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  storageKey: string;
  storageUrl: string;
  createdAt: ISO8601;
}

// ---- 认证 ----

export type ClientMode = "managed-runner" | "self-hosted-runner" | "legacy-machine";

export interface AuthContext {
  agentId: UUID;
  serverUrl: string;
  serverId: UUID | null;
  token: string;
  clientMode: ClientMode;
  capabilities: string[];
}

export interface MachineToken {
  id: UUID;
  userId: UUID;
  serverId: UUID;
  tokenHash: string;
  tokenPrefix: string; // "sk_machine_"
  scope: Record<string, unknown>;
  expiresAt?: ISO8601;
  revokedAt?: ISO8601;
}

// ---- 操作卡片 ----

export type ActionType = "channel:create" | "agent:create";

export interface ActionCard {
  id: UUID;
  channelId: UUID;
  createdBy: UUID; // agent ID
  targetUser: UUID;
  actionType: ActionType;
  actionData: Record<string, unknown>;
  status: "pending" | "approved" | "rejected";
  createdAt: ISO8601;
}

// ---- 集成 ----

export interface Integration {
  id: UUID;
  serviceId: string;
  name: string;
  provider: string;
  config: Record<string, unknown>;
}

export interface AgentLogin {
  id: UUID;
  agentId: UUID;
  integrationId: UUID;
  status: "active" | "expired" | "revoked";
  expiresAt?: ISO8601;
}

// ---- WebSocket 线协议 ----
// 2026-08-20 按实际收发代码重写（S2.2）：依据 packages/server/src/ws/handler.ts 与
// packages/daemon/src/daemon-core.ts 的真实线协议，四个 union 按方向命名。
// 心跳走 WS 协议层（ws.ping()/pong 事件）；JSON ping/pong 为遗留兼容（daemon 收到
// JSON ping 回 pong；browser 发的 pong 被 server 忽略）。
// ⚠️ 曾用名 WsServerMessage/WsClientMessage 已与实际漂移（agent:deliver:ack、
// reminder.upsert/cancel/snapshot、agent:activity_probe 均不在线上），保留为
// deprecated 别名，web 过渡期后删除。

// ---------- 共享构件 ----------

/** agent:deliver 的 message 载荷（messages.ts / agents-dispatch.ts / agents-messages.ts 组装） */
export interface WsDeliverMessage {
  id: UUID;
  seq: number;
  /** "#general" 或 "dm:<uuid>"（daemon 端剥 # 前缀解析频道名） */
  channelId: string;
  /** 消息所属 server（web 端按 <serverId>:#name 消歧跨 server 同名频道的本地缓存） */
  serverId?: UUID;
  senderId: UUID;
  senderName: string;
  senderHandle?: string;
  senderType: MessageType;
  content: string;
  time: ISO8601;
  threadId?: UUID | null;
  attachments?: AttachmentRef[];
  /** O15：回显给发送方，对账本地待确认消息 */
  clientNonce?: string;
  /** server 预过滤的「有权回应的 agent」handle 列表；空数组 = 有人被@但无人有权回应 */
  mentionAgents?: string[];
  /** DM 标记 + agent 接收方（无需 @ 唤醒） */
  dm?: boolean;
  dmAgentRecipients?: string[];
  dmPeerHandle?: string;
  /** 经理/worker 派发通知的显式路由目标（绕开 daemon 防自环） */
  forceDeliverTo?: string;
  /** T8：无 @ 顶层消息的单选分诊经理（server 按 is_manager 最早加入者选出） */
  triageAgents?: string[];
}

/** B1 结构化观察帧——规范定义在 shared，daemon agent-observation.ts 从此 re-export */
export interface ObservationFrame {
  agentName: string;
  /** 总线内自增序号（跨 agent 全局唯一，便于排序/去重） */
  seq: number;
  timestamp: number;
  kind: "system" | "text" | "thinking" | "tool_use" | "tool_result" | "turn_start" | "turn_end" | "error";
  /** 回合标识：stream-json 里 assistant message 的 id（没有则为 null） */
  turnId: string | null;
  payload: {
    text?: string;
    toolName?: string;
    toolUseId?: string;
    toolInput?: unknown;
    /** turn_end 时的结果摘要（耗时/cost/成功与否） */
    summary?: string;
  };
}

/** claude agent 权限档位（P0-1）：whitelist=现状默认 / host=人工审批（需 P0-2）/ full=bypassPermissions */
export type ClaudePermissionMode = "whitelist" | "host" | "full";
export const CLAUDE_PERMISSION_MODES: readonly ClaudePermissionMode[] = ["whitelist", "host", "full"];
export function parseClaudePermissionMode(v: unknown): ClaudePermissionMode | undefined {
  return v === "whitelist" || v === "host" || v === "full" ? v : undefined;
}

export interface AgentRuntimeProfile {
  runtime?: string;
  model?: string;
  entrypoint?: string;
  permissionMode?: ClaudePermissionMode;
  /** P0-3：claude 专属——agent 工作目录（本机绝对路径；无效时 daemon 回落专属工作区） */
  projectDir?: string;
  /** P0-3：claude 专属——附加可读目录（--add-dir；cap 10） */
  addDirs?: string[];
}

/** agent:start 的 config 变体（agents.ts 创建 / agents-public.ts PATCH） */
export interface WsAgentStartConfig {
  name?: string;
  displayName?: string;
  description?: string;
  runtime?: string;
  model?: string;
  entrypoint?: string;
  permissionMode?: ClaudePermissionMode;
  projectDir?: string;
  addDirs?: string[];
  runtime_profile?: AgentRuntimeProfile;
}

/** agent:start 的 agent 变体（agents-public.ts 公开注册） */
export interface WsAgentStartAgent {
  id?: UUID;
  name?: string;
  displayName?: string;
  description?: string;
  runtime?: string;
  model?: string;
  entrypoint?: string;
  runtime_profile?: AgentRuntimeProfile;
}

/** reminder.fire 的 reminder 载荷（reminder-scheduler.ts 组装） */
export interface WsReminderFire {
  id: UUID;
  title: string;
  channel: string | null;
  kind: string; // "reminder" | "patrol"
  instructions: string | null;
}

/** notification.new 的 notification 载荷（notifications.ts createNotification 组装） */
export interface WsNotification {
  id: UUID;
  type: string;
  actorId?: UUID;
  actorName?: string | null;
  channelId?: UUID | null;
  messageId?: UUID | null;
  title: string;
  body?: string | null;
  metadata?: unknown;
  read?: boolean;
  createdAt?: ISO8601;
}

// ---------- server → daemon ----------

/**
 * WP10：interrupt:resolve 的结构化审批决定（与 daemon sarp-protocol.ts 的
 * SarpResumeDecision 同形状——这里是 browser↔server↔daemon 的 WS 线契约）。
 * worker 侧按框架需要自行映射（LangGraph HITL decisions / 纯文本等）。
 */
export type SarpResumeDecision =
  | { type: "approve" }
  | { type: "reject"; message?: string }
  | { type: "respond"; message: string }
  | { type: "edit"; args: unknown };

export type WsToDaemonMessage =
  | { type: "connected"; serverTime: ISO8601 }
  | { type: "agent:start"; agentId?: UUID; agent?: WsAgentStartAgent; config?: WsAgentStartConfig }
  | { type: "agent:stop"; agentId: UUID }
  | { type: "agent:duty"; agentId: UUID; name: string; duty: AgentDuty }
  | { type: "agent:deliver"; seq?: number; message: WsDeliverMessage }
  | { type: "reminder.fire"; agentId: UUID; reminder: WsReminderFire }
  | { type: "terminal:watch"; agentName: string }
  | { type: "terminal:unwatch"; agentName: string }
  | { type: "terminal:history"; agentName: string }
  | { type: "terminal:resize"; agentName: string; cols?: number; rows?: number }
  | { type: "workspace:read"; requestId: string; agentName: string; path?: string }
  // 批次 C（P1.4）：web 审批面驳回一个 pending interrupt——daemon 按
  // (agentId, conversationId) 清除本地 pending 记录（resumeToken 作废）。
  | { type: "interrupt:dismiss"; agentId: string; conversationId: string }
  // WP10：web 审批面结构化决定——daemon 校验 pending 后派发 resume 回合
  // （turn.start.resume.decision）。approver = 审批人 handle，由 server 填
  // （不信浏览器自带字段），进 turn.start.source.sender。
  | {
      type: "interrupt:resolve";
      agentId: string;
      conversationId: string;
      interruptId: string;
      decision: SarpResumeDecision;
      approver?: string;
    }
  // WP11：取消 agent 当前回合（不杀常驻 worker 进程）——server 属主校验后
  // 路由到托管 daemon；daemon 侧对 bridge/SARP 会话写 turn.cancel，超时回退
  // 既有 kill 路径；无活动回合/不支持的 runtime → no-op。
  | { type: "agent:cancel-turn"; agentId: string }
  | { type: "ping" };

// ---------- daemon → server ----------

/** Computer 能力地图：已装 / 未装 / 配置错误 / 协议不兼容 / 已装但平台未接线 */
export type RuntimeProbeStatus =
  | "installed"
  | "not_installed"
  | "misconfigured"
  | "protocol_incompatible"
  | "installed_unsupported";

export interface RuntimeProbe {
  id: string;
  status: RuntimeProbeStatus;
  version?: string;
}

export interface RuntimeCapabilityProbe {
  persistentProcess?: boolean;
  streamingText?: boolean;
  toolEvents?: boolean;
  durableThreads?: boolean;
  interrupts?: boolean;
  mcp?: boolean;
  usage?: "none" | "tokens" | "cost";
  pty?: boolean;
  maxConcurrency?: number;
  /** WP11：worker 声明支持 turn.cancel（回合中取消，进程保留） */
  cancel?: boolean;
}

/**
 * 批次 C（P1.5）：entrypoint 运行诊断摘要——最近 dispatch 错误（含脱敏
 * stderr 尾）与最近成功时间。由 daemon 随 ready/entrypoints:refresh 附在
 * probe 条目上；只有安全元数据，无命令/路径/secret。
 */
export interface EntrypointDiagnostics {
  lastError?: { code?: string; message: string; at: string };
  lastOkAt?: string;
}

export interface RuntimeEntrypointProbe {
  id: string;
  /** manifest 校验失败的条目可能连 runtime 都不可信——此时缺省，由 status/errorCode 表达 */
  runtime?: BridgeRuntimeId;
  label: string;
  status: RuntimeProbeStatus;
  version?: string;
  /** WP6：worker 握手上报的框架版本（langgraph 1.x 等），替代已合并的 runtime 双标签作展示 */
  framework?: string;
  /** WP6：worker 握手上报的 bridge SDK 版本（slock-runtime/x.y） */
  bridgeVersion?: string;
  models?: string[];
  defaultModel?: string;
  modelMode: "fixed" | "select";
  capabilities?: RuntimeCapabilityProbe;
  errorCode?: string;
  errorMessage?: string;
  diagnostics?: EntrypointDiagnostics;
}

/**
 * 批次 C（P1.4）：待审批 interrupt 的安全摘要。daemon 上报 / server 中继 /
 * web 展示共用同一形状——不含 resumeToken（一次性恢复凭证，永不离开 daemon）。
 */
export interface PendingInterruptSummary {
  agentId: string;
  agentName?: string;
  conversationId: string;
  interruptId: string;
  /** worker 的审批请求文本（daemon 已截断 + 脱敏） */
  prompt: string;
  runtime?: string;
  /** WP7（R-UF 可选）：worker 声明的审批选项与待审批动作预览。
   *  decisions = worker 接受的决定类型；actions[].argsPreview 由 daemon
   *  脱敏 + 截断（≤500 字符）后填入，web 审批面据此渲染结构化按钮。 */
  options?: {
    decisions?: string[];
    actions?: Array<{ name: string; argsPreview?: string; description?: string }>;
  };
  /** 会话归属（频道名 / dm:<peer> / 线程 id）——web 按它挂到对应会话的审批门 */
  channel?: string;
  threadId?: string;
  createdAt: number;
  expiresAt: number;
}

export const RUNTIME_CATALOG_IDS = ["claude", "codex", "gemini", "opencode"] as const;
export type RuntimeCatalogId = (typeof RUNTIME_CATALOG_IDS)[number];

/** P0 已接线、创建 picker 可收的 runtime */
export const WIRED_RUNTIME_IDS = ["claude"] as const;

/** Phase 1：manifest entrypoint 驱动的 bridge runtime（daemon 侧 JSONL worker 协议）。
 *  WP6：runtime 标识统一为单一值 "bridge"——daemon 对框架零感知，行为分流由
 *  worker 握手 capabilities 决定；框架归属展示用 ready.frameworkVersion。 */
export const BRIDGE_RUNTIME_ID = "bridge" as const;
/** 旧标识：只作输入别名（manifest/server API/SDK initialize），入口处归一为
 *  BRIDGE_RUNTIME_ID，不得以别名形式进入身份比较或持久化。 */
export const LEGACY_BRIDGE_RUNTIME_IDS = ["langchain", "langgraph"] as const;
export const BRIDGE_RUNTIME_IDS = [BRIDGE_RUNTIME_ID] as const;
export type BridgeRuntimeId = typeof BRIDGE_RUNTIME_ID;

/** runtime 标识归一：空值 → undefined；旧 bridge 别名（大小写/空白不敏感）→ "bridge"；其余原样返回。 */
export function normalizeRuntimeId(id: string | null | undefined): string | undefined {
  const v = id?.trim().toLowerCase();
  if (!v) return undefined;
  return (LEGACY_BRIDGE_RUNTIME_IDS as readonly string[]).includes(v) ? BRIDGE_RUNTIME_ID : v;
}

export const isBridgeRuntime = (id: string | null | undefined): boolean => normalizeRuntimeId(id) === BRIDGE_RUNTIME_ID;

export type WsFromDaemonMessage =
  | {
      type: "ready";
      capabilities: string[];
      /** 新 daemon 发 RuntimeProbe[]；旧 daemon / 测试仍可能发 string[]，server 会归一化 */
      runtimes: RuntimeProbe[] | string[];
      /** Phase 1：本机 manifest entrypoint 的安全能力摘要；不含命令、路径或 secret */
      entrypoints?: RuntimeEntrypointProbe[];
      hostname: string;
      daemonVersion: string;
      os?: string;
      arch?: string;
      /** server-scoped computers：本机稳定身份（.slock/machine-id 首启生成）；缺省按 legacy 单机处理 */
      machineUuid?: string;
      /** daemon --server 参数声明：server 端比对 token scope，不一致拒连 */
      serverName?: string;
    }
  | { type: "agent:status"; agentId: string; agentName: string; status: string; detail: string }
  // 批次 B（P1.2）：manifest CRUD 后 daemon 重跑 probe 的增量上报——不随 ready
  // 全量重发，只更新本连接对应 computer 行的 entrypoints 摘要（server meta + DB）。
  | { type: "entrypoints:refresh"; entrypoints?: RuntimeEntrypointProbe[] }
  // 批次 C（P1.4）：pending interrupt 全量快照（store 每次变更即推）——
  // 安全摘要，resumeToken 从不出 daemon。
  | { type: "interrupts:state"; interrupts: PendingInterruptSummary[] }
  | { type: "agent:delivery-queued"; agentName: string; channelName: string }
  | { type: "agent:delivery-dead-letter"; agentName: string; channelName: string; error: string }
  | {
      type: "agent:tool-call";
      agentName: string;
      agentId: string;
      toolName: string | null;
      toolUseId: string | null;
      status: "pending" | "completed";
      text: string | null;
      time: ISO8601;
    }
  | { type: "terminal:frame"; agentName: string; screen: string; status: string; time: ISO8601 }
  | { type: "terminal:obs-frame"; agentName: string; frame: ObservationFrame }
  | { type: "terminal:obs-history"; agentName: string; frames: ObservationFrame[] }
  | { type: "terminal:history"; agentName: string; text: string }
  | {
      type: "agent:progress";
      agentName: string;
      channelName: string;
      headline: string;
      phase: "start" | "update" | "end";
    }
  | {
      type: "workspace:result";
      requestId: string;
      agentName: string;
      exists: boolean;
      files?: { path: string; bytes: number; mtime: string }[];
      path?: string;
      content?: string;
      bytes?: number;
      error?: string;
    }
  | { type: "pong" };

// ---------- server → browser ----------

export type WsToBrowserMessage =
  | { type: "connected"; time: ISO8601 }
  // P1.21：应用层心跳——web 看门狗（70s 无 onmessage 即重连）感知不了协议层 ping/pong，
  // 连接建立即发一条 + 每 30s 广播（仅 browser 面；web wsManager 特判 ping→回 pong 喂狗，
  // pong 类型早在 WsFromBrowserMessage 预留）。
  | { type: "ping" }
  | { type: "agent:deliver"; seq?: number; message: WsDeliverMessage }
  | { type: "message:update"; message: { id: UUID; content: string; editedAt: ISO8601 } }
  | { type: "message:delete"; message: { id: UUID } }
  | { type: "notification.new"; notification: WsNotification }
  // P1.25：已读广播——notifications 路由标记已读后 sendToUser 给该用户全部浏览器
  // 连接（多标签页同步；发起端 store 已乐观更新，消费端按 ids/all 幂等套用）。
  // all=true 表示「全部已读」（此时 ids 恒 null），否则 ids 为本次标记的 id 列表。
  | { type: "notification.read"; ids: UUID[] | null; all: boolean }
  // ---- 以下为 daemon 上报、server 中继 ----
  | { type: "agent:status"; agentId: string; agentName: string; status: string; detail: string }
  | {
      type: "agent:presence";
      agentId: UUID;
      agentName: string;
      duty: AgentDuty;
      computerOnline: boolean;
      presence: AgentPresence;
    }
  | { type: "agent:delivery-queued"; agentName: string; channelName: string }
  // 资料变更广播：PATCH /agents/:id 与 PATCH /profile 成功后推送最新 handle/
  // displayName/avatarUrl——web 端就地回写 channelStore.membersByChannelId，
  // 成员面板/AgentStatusBar/消息行头像不落刷新即同步（memberId = users.id 或
  // agents.id，与 channel_members.member_id 同口径）
  | {
      type: "profile:update";
      memberType: "human" | "agent";
      memberId: UUID;
      handle: string;
      displayName: string;
      avatarUrl: string | null;
    }
  // P1.26：reason 可选——daemon 上报的 A1 死信不带（重试耗尽语义）；server 侧
  // dispatch 离线告警带 "daemon-offline"（目标 agent 的 owner daemon 未连接，
  // 消息不会实时送达也不会被唤醒），web 据此区分 toast 文案。
  | { type: "agent:delivery-dead-letter"; agentName: string; channelName: string; error: string; reason?: string }
  | { type: "terminal:history"; agentName: string; text: string }
  | { type: "terminal:obs-history"; agentName: string; frames: ObservationFrame[] }
  | { type: "terminal:frame"; agentName: string; screen: string; status: string; time: ISO8601 }
  | { type: "terminal:obs-frame"; agentName: string; frame: ObservationFrame }
  | {
      type: "agent:progress";
      agentName: string;
      channelName: string;
      headline: string;
      phase: "start" | "update" | "end";
    }
  | {
      type: "workspace:result";
      requestId: string;
      agentName: string;
      exists: boolean;
      files?: { path: string; bytes: number; mtime: string }[];
      path?: string;
      content?: string;
      bytes?: number;
      error?: string;
    }
  // 批次 C（P1.4）：daemon 的 pending interrupt 快照中继给属主浏览器
  // （channel/thread 详情位据此渲染审批门；machineUuid 标识来源机器）
  | { type: "agent:interrupts"; machineUuid: string | null; interrupts: PendingInterruptSummary[] };

// ---------- browser → server ----------

export type WsFromBrowserMessage =
  | { type: "terminal:watch"; agentName: string }
  | { type: "terminal:unwatch"; agentName: string }
  | { type: "terminal:history"; agentName: string }
  | { type: "terminal:resize"; agentName: string; cols?: number; rows?: number }
  // 批次 C（P1.4）：审批面驳回 pending interrupt——server 校验属主后路由到
  // 托管 daemon（agentId+conversationId 定位 daemon 侧 pending 记录）
  | { type: "interrupt:dismiss"; agentId: string; conversationId: string }
  // WP10：审批面结构化决定（approve/reject/respond/edit）——server 校验属主
  // 并注入 approver handle 后路由到托管 daemon；interruptId 防误消费同会话
  // 里后来顶替的旧 pending。
  | {
      type: "interrupt:resolve";
      agentId: string;
      conversationId: string;
      interruptId: string;
      decision: SarpResumeDecision;
    }
  // WP11：取消 agent 当前回合（停止当前回合按钮）——server 属主校验后
  // 转发托管 daemon；只对 bridge/SARP 常驻会话生效。
  | { type: "agent:cancel-turn"; agentId: string }
  | { type: "pong" };

export interface AgentWorkspaceFile {
  path: string;
  bytes: number;
  mtime: string;
}

export interface AgentWorkspaceSnapshot {
  exists: boolean;
  files: AgentWorkspaceFile[];
  path?: string;
  content?: string;
  bytes?: number;
  error?: string;
}

/** broadcast(channelId, …) 允许的频道广播事件子集（server 路由组包发频道成员） */
export type WsChannelBroadcast = Extract<
  WsToBrowserMessage,
  { type: "agent:deliver" | "message:update" | "message:delete" }
>;

// ---------- 兼容别名（@deprecated：web 过渡期保留，后续删除）----------

/** @deprecated 用 WsToBrowserMessage */
export type WsServerMessage = WsToBrowserMessage;
/** @deprecated 用 WsFromBrowserMessage */
export type WsClientMessage = WsFromBrowserMessage;
/** @deprecated 用 WsToBrowserMessage["type"] */
export type WsServerMessageType = WsServerMessage["type"];
/** @deprecated 用 WsFromBrowserMessage["type"] */
export type WsClientMessageType = WsClientMessage["type"];

export {
  type AgentDuty,
  type AgentPresence,
  type AgentRuntimeHint,
  agentListFields,
  composePresence,
  PRESENCE_LABEL,
  parseAgentDuty,
  presenceIsOnline,
} from "./presence.js";
export {
  channelProgressEnabled,
  DEFAULT_PROGRESS_THROTTLE_MS,
  formatProgressMessage,
  isProgressContent,
  labelTool,
  PROGRESS_PREFIX,
  type ProgressFrame,
  type ProgressSnapshot,
  type ProgressToolItem,
  readProgressThrottleMs,
  summarizeProgress,
} from "./progress.js";

// ---- API 响应 ----

export interface ApiError {
  ok: false;
  code: string;
  message: string;
}

export interface ApiOk<T = unknown> {
  ok: true;
  data: T;
}

export type ApiResponse<T = unknown> = ApiOk<T> | ApiError;

// ---- 分页 ----

export interface PaginationOpts {
  before?: number; // seq
  after?: number;
  around?: UUID; // message UUID
  limit?: number; // 默认 50
}
