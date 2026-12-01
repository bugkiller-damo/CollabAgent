/**
 * P1-5：Claude headless 多模态附件解析。
 *
 * - 图片附件（jpeg/png/gif/webp 且原始字节 ≤ MAX_INLINE_IMAGE_BYTES，单回合最多 MAX_INLINE_IMAGES_PER_TURN 张）：
 *   在持久化 stream-json 模式下下载字节 → base64 `image` content block，随 user 帧直达 Claude 视觉模型
 *   （2.1.325 探针 #4 实测原样透传 `/v1/messages`）。
 * - 非图片附件、超限图片、非支持图片格式（如 SVG/BMP），或 one-shot 模式下的图片：
 *   下载至 `<workspace>/inbox/<id>-<safeFilename>`，并在 prompt 尾追加本地路径指引，供 Claude 用 Read/脚本读取。
 *
 * 安全纪律：
 * - 严格同源校验（仅允许 `serverUrl` 同源的 `/api/attachments/<id>`）+ `redirect: "error"`，防止 SSRF 与 Bearer token 泄漏；
 * - 流式字节上限截断，不轻信元数据 `sizeBytes`；
 * - 任一附件下载失败仅 warn + 文本降级提示，绝不阻断整回合派发（既有 `[附件 N]` 摘要始终保留）。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { errMessage } from "./errors.js";
import type { SarpAttachment } from "./sarp-protocol.js";

export type ClaudeImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

export interface ClaudeImageBlock {
  type: "image";
  source: {
    type: "base64";
    media_type: ClaudeImageMediaType;
    data: string;
  };
}

export interface ClaudeTextBlock {
  type: "text";
  text: string;
}

export type ClaudeContentBlock = ClaudeImageBlock | ClaudeTextBlock;

export type ClaudeUserContent = string | ClaudeContentBlock[];

/** Anthropic API 图片块 base64 上限 5 MB → 原始字节上限 3.75 MB 留足余量 */
export const MAX_INLINE_IMAGE_BYTES = 3_750_000;
/** 单回合内联图片块数量上限，超出的图片降级到 workspace/inbox/ */
export const MAX_INLINE_IMAGES_PER_TURN = 5;
/** 下载至 workspace/inbox/ 的单文件上限（20 MiB） */
export const MAX_INBOX_FILE_BYTES = 20 * 1024 * 1024;
/** 单回合最多处理的附件总数 */
export const MAX_ATTACHMENTS_PER_TURN = 10;
/** 单个附件下载超时（ms） */
export const ATTACHMENT_FETCH_TIMEOUT_MS = 15_000;

const SUPPORTED_IMAGE_MIMES = new Set<ClaudeImageMediaType>(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const SAFE_ATTACHMENT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function normalizeImageMediaType(raw: string | undefined): ClaudeImageMediaType | null {
  if (!raw) return null;
  const base = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base === "image/jpg") return "image/jpeg";
  return SUPPORTED_IMAGE_MIMES.has(base as ClaudeImageMediaType) ? (base as ClaudeImageMediaType) : null;
}

/**
 * 构造同源、安全的附件下载 URL（防 SSRF / token 外泄）。
 * 只接受 `/api/attachments/<safeId>` 或与 `serverUrl` 同源的 `/api/attachments/...`；
 * 非法/外域 URL 返回 null。
 */
export function resolveSafeAttachmentUrl(serverUrl: string, att: Pick<SarpAttachment, "id" | "url">): string | null {
  let base: URL;
  try {
    base = new URL(serverUrl);
  } catch {
    return null;
  }
  const rawUrl = att.url?.trim();
  let candidate: URL;
  if (rawUrl) {
    try {
      candidate = new URL(rawUrl, base);
    } catch {
      return null;
    }
    if (candidate.origin !== base.origin) return null;
    if (!candidate.pathname.startsWith("/api/attachments/")) return null;
    return candidate.toString();
  }
  if (att.id && SAFE_ATTACHMENT_ID_RE.test(att.id)) {
    return new URL(`/api/attachments/${encodeURIComponent(att.id)}`, base).toString();
  }
  return null;
}

/** 清理附件文件名，防目录穿越与 Windows 非法字符，保留基础可读性 */
export function sanitizeInboxFilename(id: string, filename: string): string {
  const leaf = filename.replace(/\\/g, "/").split("/").pop() || "attachment";
  const withoutCtrl = [...leaf].map((ch) => (ch.charCodeAt(0) < 0x20 ? "_" : ch)).join("");
  const cleaned = withoutCtrl
    .replace(/[<>:"/\\|?*]+/g, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 80);
  const safeBase = cleaned || "attachment";
  const safeId = id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12);
  return safeId ? `${safeId}-${safeBase}` : safeBase;
}

async function readResponseBytesWithLimit(res: Response, maxBytes: number): Promise<Buffer | "too-large"> {
  const contentLen = Number(res.headers.get("content-length"));
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    return "too-large";
  }
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return "too-large";
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.byteLength > maxBytes ? "too-large" : buf;
}

function writeInboxFile(workspaceDir: string, id: string, filename: string, bytes: Buffer): string {
  const inboxDir = resolve(workspaceDir, "inbox");
  mkdirSync(inboxDir, { recursive: true });
  const dest = resolve(inboxDir, sanitizeInboxFilename(id, filename));
  if (!dest.startsWith(inboxDir + sep)) {
    throw new Error(`refusing inbox path outside ${inboxDir}`);
  }
  writeFileSync(dest, bytes);
  return dest;
}

export interface DownloadedInboxFile {
  id: string;
  filename: string;
  mimeType: string;
  localPath: string;
  sizeBytes: number;
}

export interface ResolvedClaudeAttachments {
  imageBlocks: ClaudeImageBlock[];
  inboxFiles: DownloadedInboxFile[];
  /** 失败/超限等非致命降级说明（附在 prompt 尾部） */
  notes: string[];
}

export interface ResolveClaudeAttachmentsOpts {
  attachments: SarpAttachment[];
  serverUrl: string;
  authToken: string;
  workspaceDir: string;
  /** true（persistent stream-json）时内联图片块；false（one-shot）时图片也落盘 inbox 供 Read 读取 */
  inlineImages?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxInlineImageBytes?: number;
  maxInlineImages?: number;
  maxInboxFileBytes?: number;
  maxAttachments?: number;
}

export async function resolveClaudeAttachments(opts: ResolveClaudeAttachmentsOpts): Promise<ResolvedClaudeAttachments> {
  const imageBlocks: ClaudeImageBlock[] = [];
  const inboxFiles: DownloadedInboxFile[] = [];
  const notes: string[] = [];

  if (!opts.attachments.length) return { imageBlocks, inboxFiles, notes };

  const fetchFn = opts.fetchImpl ?? fetch;
  const allowInline = opts.inlineImages !== false;
  const maxImgBytes = opts.maxInlineImageBytes ?? MAX_INLINE_IMAGE_BYTES;
  const maxImgs = opts.maxInlineImages ?? MAX_INLINE_IMAGES_PER_TURN;
  const maxFileBytes = opts.maxInboxFileBytes ?? MAX_INBOX_FILE_BYTES;
  const maxTotal = opts.maxAttachments ?? MAX_ATTACHMENTS_PER_TURN;
  const timeoutMs = opts.timeoutMs ?? ATTACHMENT_FETCH_TIMEOUT_MS;

  const list = opts.attachments.slice(0, maxTotal);
  if (opts.attachments.length > maxTotal) {
    notes.push(`[附件提示] 本回合共 ${opts.attachments.length} 个附件，仅自动拉取前 ${maxTotal} 个。`);
  }

  for (const att of list) {
    const url = resolveSafeAttachmentUrl(opts.serverUrl, att);
    if (!url) {
      notes.push(`[附件跳过] ${att.filename}：缺少同源下载路径，请按需用工具拉取。`);
      continue;
    }

    const declaredImgMime = normalizeImageMediaType(att.mimeType);
    const wantInlineImage = allowInline && declaredImgMime !== null && imageBlocks.length < maxImgs;
    // 元数据已明显超过两种上限：提前跳过，避免无效网络拉取
    if (att.sizeBytes > maxFileBytes) {
      notes.push(
        `[附件过大未自动下载] ${att.filename}（${(att.sizeBytes / 1024 / 1024).toFixed(1)} MB > ${(maxFileBytes / 1024 / 1024).toFixed(0)} MB 上限）`,
      );
      continue;
    }

    // 图片若声明大于内联上限但仍在 inbox 上限内，直接下载落盘 inbox
    const tryInline = wantInlineImage && att.sizeBytes <= maxImgBytes;
    const downloadCap = maxFileBytes;

    let bytes: Buffer | "too-large";
    let respContentType = "";
    try {
      const res = await fetchFn(url, {
        headers: { Authorization: `Bearer ${opts.authToken}` },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        console.warn(`[ClaudeAttachments] failed to download ${att.filename} (${att.id}): HTTP ${res.status}`);
        notes.push(`[附件下载失败] ${att.filename}（HTTP ${res.status}）`);
        continue;
      }
      respContentType = res.headers.get("content-type") ?? "";
      bytes = await readResponseBytesWithLimit(res, downloadCap);
    } catch (err) {
      console.warn(`[ClaudeAttachments] failed to download ${att.filename} (${att.id}): ${errMessage(err)}`);
      notes.push(`[附件下载失败] ${att.filename}（${errMessage(err)}）`);
      continue;
    }

    if (bytes === "too-large") {
      notes.push(
        `[附件过大未自动下载] ${att.filename}（实际字节超过 ${(maxFileBytes / 1024 / 1024).toFixed(0)} MB 上限）`,
      );
      continue;
    }

    if (bytes.byteLength === 0) {
      notes.push(`[附件为空] ${att.filename}`);
      continue;
    }

    // 校验响应 Content-Type（如果返回的是明确的非图片 HTML/JSON 错误体，不强塞进 image block）
    const respImgMime = normalizeImageMediaType(respContentType);
    const effectiveImgMime = respImgMime ?? (respContentType.includes("text/html") ? null : declaredImgMime);

    if (tryInline && effectiveImgMime && bytes.byteLength <= maxImgBytes) {
      imageBlocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: effectiveImgMime,
          data: bytes.toString("base64"),
        },
      });
      continue;
    }

    // 非图片 / 超出内联上限或张数 / one-shot：落盘 workspace/inbox/
    try {
      const localPath = writeInboxFile(opts.workspaceDir, att.id, att.filename, bytes);
      inboxFiles.push({
        id: att.id,
        filename: att.filename,
        mimeType: att.mimeType,
        localPath,
        sizeBytes: bytes.byteLength,
      });
    } catch (err) {
      console.warn(`[ClaudeAttachments] failed to save ${att.filename} to inbox: ${errMessage(err)}`);
      notes.push(`[附件落盘失败] ${att.filename}`);
    }
  }

  return { imageBlocks, inboxFiles, notes };
}

/** 将已落盘的 inbox 文件与降级提示拼接到 prompt 文本末尾（无内容时原样返回） */
export function appendAttachmentContextToPrompt(prompt: string, resolved: ResolvedClaudeAttachments): string {
  const lines: string[] = [];
  for (const f of resolved.inboxFiles) {
    lines.push(`[本地附件已下载] ${f.filename}（${f.mimeType}）→ ${join(f.localPath)}（可用 Read 工具或脚本读取）`);
  }
  for (const n of resolved.notes) {
    lines.push(n);
  }
  if (lines.length === 0) return prompt;
  return `${prompt}\n\n${lines.join("\n")}`;
}

/** 组装发送给 PersistentClaude stdin 的 user content（有图片块时用块数组，否则保持纯字符串） */
export function buildClaudeUserContent(prompt: string, imageBlocks?: ClaudeImageBlock[]): ClaudeUserContent {
  if (!imageBlocks || imageBlocks.length === 0) return prompt;
  return [...imageBlocks, { type: "text", text: prompt }];
}
