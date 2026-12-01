import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendAttachmentContextToPrompt,
  buildClaudeUserContent,
  normalizeImageMediaType,
  resolveClaudeAttachments,
  resolveSafeAttachmentUrl,
  sanitizeInboxFilename,
} from "../src/claude-attachments.js";

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const makeWorkspace = () => {
  const d = mkdtempSync(join(tmpdir(), "slock-p15-ws-"));
  tmpDirs.push(d);
  return d;
};

// 最小 1x1 PNG 字节
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

describe("claude-attachments（P1-5 多模态附件解析）", () => {
  it("normalizeImageMediaType 只接受 Anthropic 支持的四类图片 MIME（兼容 image/jpg）", () => {
    expect(normalizeImageMediaType("image/png")).toBe("image/png");
    expect(normalizeImageMediaType("IMAGE/JPEG; charset=binary")).toBe("image/jpeg");
    expect(normalizeImageMediaType("image/jpg")).toBe("image/jpeg");
    expect(normalizeImageMediaType("image/gif")).toBe("image/gif");
    expect(normalizeImageMediaType("image/webp")).toBe("image/webp");
    expect(normalizeImageMediaType("image/svg+xml")).toBeNull();
    expect(normalizeImageMediaType("application/pdf")).toBeNull();
    expect(normalizeImageMediaType(undefined)).toBeNull();
  });

  it("resolveSafeAttachmentUrl 严格同源校验（防 SSRF / 凭证外泄）", () => {
    expect(resolveSafeAttachmentUrl("http://127.0.0.1:3001", { id: "a1", url: "/api/attachments/a1" })).toBe(
      "http://127.0.0.1:3001/api/attachments/a1",
    );
    expect(resolveSafeAttachmentUrl("http://127.0.0.1:3001", { id: "a1" })).toBe(
      "http://127.0.0.1:3001/api/attachments/a1",
    );
    expect(
      resolveSafeAttachmentUrl("http://127.0.0.1:3001", {
        id: "a1",
        url: "http://127.0.0.1:3001/api/attachments/a1",
      }),
    ).toBe("http://127.0.0.1:3001/api/attachments/a1");
    // 跨域 SSRF 拒绝
    expect(
      resolveSafeAttachmentUrl("http://127.0.0.1:3001", {
        id: "a1",
        url: "http://169.254.169.254/api/attachments/a1",
      }),
    ).toBeNull();
    // 非 /api/attachments/ 路径拒绝
    expect(resolveSafeAttachmentUrl("http://127.0.0.1:3001", { id: "a1", url: "/api/admin/users" })).toBeNull();
  });

  it("sanitizeInboxFilename 剥离路径穿越与非法字符并附加短 id 防撞名", () => {
    expect(sanitizeInboxFilename("att-123", "../../etc/passwd")).toBe("att-123-passwd");
    expect(sanitizeInboxFilename("att-123", "C:\\foo\\bar:baz?.png")).toBe("att-123-bar_baz_.png");
    expect(sanitizeInboxFilename("a1", "截图 1.png")).toBe("a1-截图 1.png");
  });

  it("图片转 base64 image block，非图片落盘 workspace/inbox/，并携带 Bearer token 与 redirect:error", async () => {
    const ws = makeWorkspace();
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      expect((init?.headers as Record<string, string>)?.Authorization).toBe("Bearer sk_machine_test");
      expect(init?.redirect).toBe("error");
      if (url.endsWith("/att-img")) {
        return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url.endsWith("/att-pdf")) {
        return new Response(Buffer.from("%PDF-1.4 fake"), {
          status: 200,
          headers: { "content-type": "application/pdf" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const resolved = await resolveClaudeAttachments({
      attachments: [
        {
          id: "att-img",
          filename: "shot.png",
          mimeType: "image/png",
          sizeBytes: TINY_PNG.byteLength,
          url: "/api/attachments/att-img",
        },
        {
          id: "att-pdf",
          filename: "spec.pdf",
          mimeType: "application/pdf",
          sizeBytes: 13,
          url: "/api/attachments/att-pdf",
        },
      ],
      serverUrl: "http://127.0.0.1:3001",
      authToken: "sk_machine_test",
      workspaceDir: ws,
      fetchImpl: fetchMock,
    });

    expect(resolved.imageBlocks).toEqual([
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: TINY_PNG.toString("base64"),
        },
      },
    ]);
    expect(resolved.inboxFiles).toHaveLength(1);
    expect(resolved.inboxFiles[0]!.filename).toBe("spec.pdf");
    expect(existsSync(resolved.inboxFiles[0]!.localPath)).toBe(true);
    expect(readFileSync(resolved.inboxFiles[0]!.localPath, "utf-8")).toBe("%PDF-1.4 fake");
    expect(resolved.notes).toEqual([]);

    const prompt = appendAttachmentContextToPrompt("请看图和 PDF", resolved);
    expect(prompt).toContain("[本地附件已下载] spec.pdf（application/pdf）→");
    const content = buildClaudeUserContent(prompt, resolved.imageBlocks);
    expect(Array.isArray(content)).toBe(true);
    expect((content as unknown[]).length).toBe(2);
  });

  it("超内联尺寸/超张数/one-shot 图片自动降级落盘 inbox；超总上限或下载失败优雅降级不抛错", async () => {
    const ws = makeWorkspace();
    const bigImg = Buffer.alloc(100, 0x41);
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/img1") || url.endsWith("/img2")) {
        return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url.endsWith("/big-img")) {
        return new Response(bigImg, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url.endsWith("/huge-stream")) {
        // 元数据谎报 10B，实际流超 maxInboxFileBytes(200B)
        return new Response(Buffer.alloc(300, 0x42), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      return new Response("boom", { status: 403 });
    }) as unknown as typeof fetch;

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await resolveClaudeAttachments({
        attachments: [
          {
            id: "img1",
            filename: "1.png",
            mimeType: "image/png",
            sizeBytes: TINY_PNG.byteLength,
            url: "/api/attachments/img1",
          },
          {
            id: "img2",
            filename: "2.png",
            mimeType: "image/png",
            sizeBytes: TINY_PNG.byteLength,
            url: "/api/attachments/img2",
          },
          {
            id: "big-img",
            filename: "big.png",
            mimeType: "image/png",
            sizeBytes: 100,
            url: "/api/attachments/big-img",
          },
          {
            id: "huge-stream",
            filename: "huge.bin",
            mimeType: "application/octet-stream",
            sizeBytes: 10,
            url: "/api/attachments/huge-stream",
          },
          {
            id: "denied",
            filename: "secret.txt",
            mimeType: "text/plain",
            sizeBytes: 5,
            url: "/api/attachments/denied",
          },
        ],
        serverUrl: "http://127.0.0.1:3001",
        authToken: "tok",
        workspaceDir: ws,
        fetchImpl: fetchMock,
        maxInlineImages: 1,
        maxInlineImageBytes: 90,
        maxInboxFileBytes: 200,
      });

      // img1 内联，img2（超张数）与 big-img（超内联上限）降级落盘 inbox
      expect(res.imageBlocks).toHaveLength(1);
      expect(res.inboxFiles.map((f) => f.filename)).toEqual(["2.png", "big.png"]);
      // huge-stream 实际字节超限 + denied 403 → 记录降级提示，不抛错
      expect(res.notes).toHaveLength(2);
      expect(res.notes[0]).toContain("huge.bin");
      expect(res.notes[1]).toContain("HTTP 403");

      // inlineImages=false（one-shot）时图片也走 inbox
      const oneshot = await resolveClaudeAttachments({
        attachments: [
          {
            id: "img1",
            filename: "1.png",
            mimeType: "image/png",
            sizeBytes: TINY_PNG.byteLength,
            url: "/api/attachments/img1",
          },
        ],
        serverUrl: "http://127.0.0.1:3001",
        authToken: "tok",
        workspaceDir: ws,
        inlineImages: false,
        fetchImpl: fetchMock,
      });
      expect(oneshot.imageBlocks).toHaveLength(0);
      expect(oneshot.inboxFiles).toHaveLength(1);
      expect(buildClaudeUserContent("hi", oneshot.imageBlocks)).toBe("hi");
    } finally {
      warn.mockRestore();
    }
  });
});
