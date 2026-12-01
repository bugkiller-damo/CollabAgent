import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildAgentEnv } from "../src/agent-env-whitelist.js";
import { writeAgentMcpConfigFile, writeMcpConfig } from "../src/agent-mcp-config.js";
import { buildPtyEnv } from "../src/agent-runtime-spawn.js";
import { resolveClaudeProviderSecrets } from "../src/claude-provider-env.js";
import { createRuntimeSecretStore } from "../src/runtime-secret-store.js";

// O11：子进程边界的凭据脱敏——PTY env 不含明文 token；.mcp.json 只含 token 文件路径
const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("buildPtyEnv（O11 脱敏）", () => {
  it("剥离 SLOCK_AGENT_TOKEN，保留 SLOCK_AGENT_TOKEN_FILE 等非敏感项", () => {
    const env = buildPtyEnv({
      SLOCK_AGENT_ID: "agent-1",
      SLOCK_AGENT_TOKEN: "sk_agent_secret",
      SLOCK_AGENT_TOKEN_FILE: "/tmp/ws/.slock/agent-token",
      SLOCK_SERVER_URL: "http://localhost:3001",
      PATH: "/usr/bin",
    });
    expect(env.SLOCK_AGENT_TOKEN).toBeUndefined();
    expect(env.SLOCK_AGENT_TOKEN_FILE).toBe("/tmp/ws/.slock/agent-token");
    expect(env.SLOCK_AGENT_ID).toBe("agent-1");
    expect(env.PATH).toBe("/usr/bin");
    // PTY 渲染必需项不受影响
    expect(env.TERM).toBe("xterm-256color");
    expect(env.FORCE_COLOR).toBe("1");
  });

  it("不改动入参对象（纯函数语义）", () => {
    const base = { SLOCK_AGENT_TOKEN: "sk_agent_secret" };
    buildPtyEnv(base);
    expect(base.SLOCK_AGENT_TOKEN).toBe("sk_agent_secret");
  });
});

describe("writeMcpConfig（O11）", () => {
  it(".mcp.json 含 SLOCK_AGENT_TOKEN_FILE 路径，无任何明文 token", () => {
    const ws = mkdtempSync(join(tmpdir(), "slock-mcpcfg-"));
    tmpDirs.push(ws);
    writeMcpConfig(ws, "agent-1", "/tmp/ws/.slock/agent-token", "http://localhost:3001", "/tmp/bundle.cjs");
    const raw = readFileSync(join(ws, ".mcp.json"), "utf-8");
    const cfg = JSON.parse(raw);
    const env = cfg.mcpServers.slock.env;
    expect(env.SLOCK_AGENT_TOKEN_FILE).toBe("/tmp/ws/.slock/agent-token");
    expect(env.SLOCK_AGENT_TOKEN).toBeUndefined();
    expect(env.SLOCK_AGENT_ID).toBe("agent-1");
    expect(raw).not.toContain("sk_agent_");
  });

  it("settings.local.json 写入 enableAllProjectMcpServers（MCP 信任免弹窗，回归保护）", () => {
    const ws = mkdtempSync(join(tmpdir(), "slock-mcpcfg-"));
    tmpDirs.push(ws);
    writeMcpConfig(ws, "agent-1", "/f", "http://x", "/b.cjs");
    const settings = JSON.parse(readFileSync(join(ws, ".claude", "settings.local.json"), "utf-8"));
    expect(settings.enableAllProjectMcpServers).toBe(true);
  });
});

describe("P0-4：Claude provider 凭据通道隔离", () => {
  it("runtime-secrets.json 凭据只进子进程 env overrides，绝不落 --mcp-config 文件且 daemon env 中的 ANTHROPIC_API_KEY 不隐式透传", () => {
    const dir = mkdtempSync(join(tmpdir(), "slock-p04-"));
    tmpDirs.push(dir);
    const store = createRuntimeSecretStore(join(dir, "runtime-secrets.json"));
    store.set("claude:coder", "ANTHROPIC_API_KEY", "sk-ant-isolated-secret");
    store.set("claude:coder", "ANTHROPIC_BASE_URL", "https://isolated.example.com/anthropic");

    const resolved = resolveClaudeProviderSecrets("coder", store);
    const childEnv = buildAgentEnv(
      {
        ...resolved.env,
        SLOCK_AGENT_ID: "agent-1",
        SLOCK_AGENT_TOKEN_FILE: "/tmp/ws/.slock/agent-token",
        SLOCK_SERVER_URL: "http://localhost:3001",
      },
      {
        PATH: "/usr/bin",
        SLOCK_API_KEY: "daemon-master-key",
        ANTHROPIC_API_KEY: "daemon-env-key-must-not-leak",
      } as NodeJS.ProcessEnv,
    );

    expect(childEnv.ANTHROPIC_API_KEY).toBe("sk-ant-isolated-secret");
    expect(childEnv.ANTHROPIC_BASE_URL).toBe("https://isolated.example.com/anthropic");
    expect(childEnv.SLOCK_API_KEY).toBeUndefined();
    expect(childEnv.SLOCK_AGENT_TOKEN).toBeUndefined();

    // 若未设 secret store，即使 daemon env 有 ANTHROPIC_API_KEY 也不会进入子进程
    const noStoreEnv = buildAgentEnv(
      {},
      { PATH: "/usr/bin", ANTHROPIC_API_KEY: "daemon-env-key-must-not-leak" } as NodeJS.ProcessEnv,
      { allowProvider: true, allowDevParity: true },
    );
    expect(noStoreEnv.ANTHROPIC_API_KEY).toBeUndefined();

    // --mcp-config 文件只含 SLOCK_* 指针，不含任何 provider secret
    const prevStateDir = process.env.SLOCK_STATE_DIR;
    process.env.SLOCK_STATE_DIR = dir;
    try {
      const mcpPath = writeAgentMcpConfigFile(
        "coder",
        "agent-1",
        "/tmp/ws/.slock/agent-token",
        "http://localhost:3001",
        "/tmp/bundle.cjs",
      );
      const raw = readFileSync(mcpPath, "utf-8");
      expect(raw).not.toContain("sk-ant-isolated-secret");
      expect(raw).not.toContain("ANTHROPIC_API_KEY");
    } finally {
      if (prevStateDir === undefined) delete process.env.SLOCK_STATE_DIR;
      else process.env.SLOCK_STATE_DIR = prevStateDir;
    }
  });
});
