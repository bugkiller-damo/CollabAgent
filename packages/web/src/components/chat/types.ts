// chat 组件族共享类型。
// React 版分别从 PendingRow.tsx / VirtualMessageList.tsx / AttachmentView.tsx 导出，
// 这里集中到 chat/types.ts，供各组件与页面层按 `import type { ... } from "./chat/types"` 引用。

export interface Attachment {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
  /** F11：缩略图地址（webp，inline）。仅图片且 server 已生成时下发；lightbox 仍用原图 url */
  thumbnailUrl?: string;
}

export interface PendingItem {
  tempId: string;
  // 幂等键：随发送请求带 clientNonce，重试沿用同一 nonce，重复投递由服务端去重兜底
  nonce: string;
  content: string;
  status: "sending" | "failed" | "queued";
  attachmentIds?: string[];
  /** W-A3：失败原因（server 400/403 文案或网络错误），failed 态展示用；离开 failed 时清除 */
  failReason?: string;
}

export type ListItem =
  | { kind: "date"; key: string; label: string }
  | { kind: "msg"; data: any }
  | { kind: "pending"; data: PendingItem };
