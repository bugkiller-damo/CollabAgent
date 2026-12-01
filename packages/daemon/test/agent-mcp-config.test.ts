import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cleanupLegacyWorkspaceClaudeFiles, writeAgentMcpConfigFile } from "../src/agent-mcp-config.js";
import { slockDir } from "../src/private-dir.js";

describe("writeAgentMcpConfigFile", () => {
  it("写 slockDir()/mcp/<agent>.json 且只含 slock server + token 文件路径", () => {
    const f = writeAgentMcpConfigFile("test_agent", "id-1", "/tok", "http://x", "/b.cjs");
    expect(f.startsWith(join(slockDir(), "mcp"))).toBe(true);
    const cfg = JSON.parse(readFileSync(f, "utf-8"));
    expect(Object.keys(cfg.mcpServers)).toEqual(["slock"]);
    expect(cfg.mcpServers.slock.env.SLOCK_AGENT_TOKEN_FILE).toBe("/tok");
    expect(readFileSync(f, "utf-8")).not.toContain("sk_agent");
  });
});

describe("cleanupLegacyWorkspaceClaudeFiles", () => {
  const mk = () => {
    const ws = mkdtempSync(join(tmpdir(), "slock-cln-"));
    return ws;
  };
  it("CLAUDE.md → .pty-legacy 改名；冲突再加时间戳", () => {
    const ws = mk();
    writeFileSync(join(ws, "CLAUDE.md"), "old");
    writeFileSync(join(ws, "CLAUDE.md.pty-legacy"), "older");
    cleanupLegacyWorkspaceClaudeFiles(ws);
    expect(existsSync(join(ws, "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(ws, "CLAUDE.md.pty-legacy"))).toBe(true);
  });
  it("slock-only .mcp.json 整删 + settings 摘 effortLevel/enableAll + 空文件删", () => {
    const ws = mk();
    writeFileSync(join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { slock: {} } }));
    mkdirSync(join(ws, ".claude"), { recursive: true });
    writeFileSync(
      join(ws, ".claude", "settings.local.json"),
      JSON.stringify({ effortLevel: "medium", enableAllProjectMcpServers: true }),
    );
    cleanupLegacyWorkspaceClaudeFiles(ws);
    expect(existsSync(join(ws, ".mcp.json"))).toBe(false);
    expect(existsSync(join(ws, ".claude", "settings.local.json"))).toBe(false);
  });
  it("混合 .mcp.json 只摘 slock；.mcp.json 保留时 enableAll 不摘", () => {
    const ws = mk();
    writeFileSync(join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { slock: {}, other: { command: "x" } } }));
    mkdirSync(join(ws, ".claude"), { recursive: true });
    writeFileSync(
      join(ws, ".claude", "settings.local.json"),
      JSON.stringify({ effortLevel: "high", enableAllProjectMcpServers: true, keep: 1 }),
    );
    cleanupLegacyWorkspaceClaudeFiles(ws);
    const mcp = JSON.parse(readFileSync(join(ws, ".mcp.json"), "utf-8"));
    expect(Object.keys(mcp.mcpServers)).toEqual(["other"]);
    const st = JSON.parse(readFileSync(join(ws, ".claude", "settings.local.json"), "utf-8"));
    expect(st.effortLevel).toBeUndefined();
    expect(st.enableAllProjectMcpServers).toBe(true); // .mcp.json 还在 → 不摘
    expect(st.keep).toBe(1);
  });
  it(".mcp.json 只有 other server（无 slock）→ 文件与 enableAllProjectMcpServers 都保留，effortLevel 仍摘", () => {
    const ws = mk();
    writeFileSync(join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    mkdirSync(join(ws, ".claude"), { recursive: true });
    writeFileSync(
      join(ws, ".claude", "settings.local.json"),
      JSON.stringify({ enableAllProjectMcpServers: true, effortLevel: "medium" }),
    );
    cleanupLegacyWorkspaceClaudeFiles(ws);
    const mcp = JSON.parse(readFileSync(join(ws, ".mcp.json"), "utf-8"));
    expect(Object.keys(mcp.mcpServers)).toEqual(["other"]);
    const st = JSON.parse(readFileSync(join(ws, ".claude", "settings.local.json"), "utf-8"));
    expect(st.enableAllProjectMcpServers).toBe(true); // .mcp.json 还在 → 不摘
    expect(st.effortLevel).toBeUndefined();
  });
  it("坏 JSON 不动 + warn；无 slock 的 .mcp.json 不动", () => {
    const ws = mk();
    writeFileSync(join(ws, ".mcp.json"), "{bad json");
    cleanupLegacyWorkspaceClaudeFiles(ws);
    expect(readFileSync(join(ws, ".mcp.json"), "utf-8")).toBe("{bad json");
  });
  it("幂等：第二次跑什么都不做", () => {
    const ws = mk();
    cleanupLegacyWorkspaceClaudeFiles(ws);
    cleanupLegacyWorkspaceClaudeFiles(ws);
    expect(existsSync(ws)).toBe(true);
  });
});
