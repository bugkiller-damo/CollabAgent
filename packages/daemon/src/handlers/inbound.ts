/**
 * server → daemon WS 入站收口（P1.13）。
 *
 * `WsToDaemonMessage` 已在 shared（S2.2）；这里不再 `as Record` 后满地 `as string`。
 * 线协议有松散变体：`thread_id` 蛇形、`agent:deliver` 的 `message || 自身`、
 * `agent:start` 三种嵌套、缺字段。本函数归一化成联合成员，handlers 吃收窄后的类型。
 * 未知 type / 非对象 → null（与旧 switch 落空一致，静默忽略）。
 */

import type {
  AgentDuty,
  AgentRuntimeProfile,
  AttachmentRef,
  SarpResumeDecision,
  WsAgentStartAgent,
  WsAgentStartConfig,
  WsDeliverMessage,
  WsReminderFire,
  WsToDaemonMessage,
} from "@collabagent/shared";
import { parseClaudePermissionMode } from "@collabagent/shared";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const asString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

const asFiniteNumber = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

const asStringList = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined;

const readRuntimeProfile = (v: unknown): AgentRuntimeProfile | undefined => {
  if (!isRecord(v)) return undefined;
  return {
    runtime: asString(v.runtime),
    model: asString(v.model),
    entrypoint: asString(v.entrypoint),
    permissionMode: parseClaudePermissionMode(v.permissionMode),
    projectDir: asString(v.projectDir),
    addDirs: asStringList(v.addDirs),
  };
};

const readAgentStartAgent = (v: unknown): WsAgentStartAgent | undefined => {
  if (!isRecord(v)) return undefined;
  return {
    id: asString(v.id),
    name: asString(v.name),
    displayName: asString(v.displayName),
    description: asString(v.description),
    runtime: asString(v.runtime),
    model: asString(v.model),
    entrypoint: asString(v.entrypoint),
    runtime_profile: readRuntimeProfile(v.runtime_profile),
  };
};

const readAgentStartConfig = (v: unknown): WsAgentStartConfig | undefined => {
  if (!isRecord(v)) return undefined;
  return {
    name: asString(v.name),
    displayName: asString(v.displayName),
    description: asString(v.description),
    runtime: asString(v.runtime),
    model: asString(v.model),
    entrypoint: asString(v.entrypoint),
    permissionMode: parseClaudePermissionMode(v.permissionMode),
    projectDir: asString(v.projectDir),
    addDirs: asStringList(v.addDirs),
    runtime_profile: readRuntimeProfile(v.runtime_profile),
  };
};

/**
 * F6/F8：deliver 消息携带的附件数组。线上载荷字段是 `filename`（server 侧
 * query-fragments.ts / agents-messages.ts 同口径），`name` 仅为旧载荷兼容兜底。
 * 缺 id/filename/mimeType 的畸形项丢弃；url 缺省填 ""（F7 起 server 恒下发，
 * 空串只出现在旧 server/畸形载荷）。空数组归一为 undefined（「无附件」与
 * 「字段缺失」同义，不占下游判断）。
 */
const readAttachments = (v: unknown): AttachmentRef[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const out: AttachmentRef[] = [];
  for (const item of v) {
    if (!isRecord(item)) continue;
    const id = asString(item.id);
    const filename = asString(item.filename) ?? asString(item.name);
    const mimeType = asString(item.mimeType);
    if (!id || !filename || !mimeType) continue;
    out.push({
      id,
      filename,
      mimeType,
      sizeBytes: asFiniteNumber(item.sizeBytes) ?? 0,
      url: asString(item.url) ?? "",
      thumbnailUrl: asString(item.thumbnailUrl),
    });
  }
  return out.length > 0 ? out : undefined;
};

/** `message` 优先；旧/测试载荷可能把字段摊在顶层。`mentionAgents` 缺省 ≠ 空数组。 */
export const readDeliverMessage = (raw: Record<string, unknown>): WsDeliverMessage => {
  const src = isRecord(raw.message) ? raw.message : raw;
  const senderType = src.senderType === "agent" || src.senderType === "system" ? src.senderType : "human";
  return {
    id: asString(src.id) ?? "",
    seq: asFiniteNumber(src.seq) ?? 0,
    channelId: asString(src.channelId) ?? "general",
    senderId: asString(src.senderId) ?? "",
    senderName: asString(src.senderName) ?? "",
    senderHandle: asString(src.senderHandle),
    senderType,
    content: asString(src.content) ?? "",
    time: asString(src.time) ?? "",
    threadId: asString(src.threadId) ?? asString(src.thread_id) ?? null,
    attachments: readAttachments(src.attachments),
    mentionAgents: asStringList(src.mentionAgents),
    dm: src.dm === true,
    dmAgentRecipients: asStringList(src.dmAgentRecipients),
    dmPeerHandle: asString(src.dmPeerHandle),
    forceDeliverTo: asString(src.forceDeliverTo),
    triageAgents: asStringList(src.triageAgents),
  };
};

const readReminder = (v: unknown): WsReminderFire => {
  const r = isRecord(v) ? v : {};
  return {
    id: asString(r.id) ?? "",
    title: asString(r.title) ?? "",
    channel: asString(r.channel) ?? null,
    kind: asString(r.kind) ?? "reminder",
    instructions: asString(r.instructions) ?? null,
  };
};

/**
 * WP10：interrupt:resolve 的 decision 归一化——白名单重建（防畸形对象/注入
 * 未知字段进 turn.start.resume.decision）。respond.message 必填、edit.args
 * 必填（undefined → 整条丢弃）；非法返回 undefined → 整帧丢弃。
 */
const readResumeDecision = (v: unknown): SarpResumeDecision | undefined => {
  if (!isRecord(v)) return undefined;
  switch (v.type) {
    case "approve":
      return { type: "approve" };
    case "reject":
      return { type: "reject", ...(asString(v.message) !== undefined ? { message: asString(v.message) } : {}) };
    case "respond": {
      const message = asString(v.message);
      return message ? { type: "respond", message } : undefined;
    }
    case "edit":
      return v.args !== undefined ? { type: "edit", args: v.args } : undefined;
    default:
      return undefined;
  }
};

export const parseWsToDaemonMessage = (raw: unknown): WsToDaemonMessage | null => {
  if (!isRecord(raw) || typeof raw.type !== "string") return null;

  switch (raw.type) {
    case "connected":
      return { type: "connected", serverTime: asString(raw.serverTime) ?? "" };
    case "ping":
      return { type: "ping" };
    case "agent:start":
      return {
        type: "agent:start",
        agentId: asString(raw.agentId),
        agent: readAgentStartAgent(raw.agent),
        config: readAgentStartConfig(raw.config),
      };
    case "agent:stop":
      return { type: "agent:stop", agentId: asString(raw.agentId) ?? "" };
    // WP11：停止当前回合（browser → server → daemon；daemon 侧只对 bridge/SARP
    // 常驻会话生效，无活动回合即 no-op）
    case "agent:cancel-turn":
      return { type: "agent:cancel-turn", agentId: asString(raw.agentId) ?? "" };
    case "agent:duty": {
      const duty: AgentDuty = raw.duty === "off" ? "off" : "on";
      return {
        type: "agent:duty",
        agentId: asString(raw.agentId) ?? "",
        name: asString(raw.name) ?? "",
        duty,
      };
    }
    case "agent:deliver":
      return {
        type: "agent:deliver",
        seq: asFiniteNumber(raw.seq),
        message: readDeliverMessage(raw),
      };
    case "reminder.fire":
      return {
        type: "reminder.fire",
        agentId: asString(raw.agentId) ?? "",
        reminder: readReminder(raw.reminder),
      };
    case "terminal:watch":
      return { type: "terminal:watch", agentName: asString(raw.agentName) ?? "" };
    case "terminal:unwatch":
      return { type: "terminal:unwatch", agentName: asString(raw.agentName) ?? "" };
    case "terminal:history":
      return { type: "terminal:history", agentName: asString(raw.agentName) ?? "" };
    case "terminal:resize":
      return {
        type: "terminal:resize",
        agentName: asString(raw.agentName) ?? "",
        cols: asFiniteNumber(raw.cols),
        rows: asFiniteNumber(raw.rows),
      };
    case "workspace:read":
      return {
        type: "workspace:read",
        requestId: asString(raw.requestId) ?? "",
        agentName: asString(raw.agentName) ?? "",
        path: asString(raw.path),
      };
    case "interrupt:dismiss":
      return {
        type: "interrupt:dismiss",
        agentId: asString(raw.agentId) ?? "",
        conversationId: asString(raw.conversationId) ?? "",
      };
    case "interrupt:resolve": {
      // decision 是结构化载荷——畸形即整帧丢弃（半决定比丢帧更糟）
      const decision = readResumeDecision(raw.decision);
      if (!decision) return null;
      return {
        type: "interrupt:resolve",
        agentId: asString(raw.agentId) ?? "",
        conversationId: asString(raw.conversationId) ?? "",
        interruptId: asString(raw.interruptId) ?? "",
        decision,
        approver: asString(raw.approver),
      };
    }
    default:
      return null;
  }
};
