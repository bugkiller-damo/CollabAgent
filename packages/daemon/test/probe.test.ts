import { afterEach, describe, expect, it, vi } from "vitest";

const execFileSync = vi.fn();
const existsSync = vi.fn();

vi.mock("node:child_process", () => ({ execFileSync }));
vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>();
  return { ...actual, existsSync };
});

const { probeBinary, probeClaude, probeClaudeAuth, probeRuntimes } = await import("../src/drivers/probe.js");

afterEach(() => {
  execFileSync.mockReset();
  existsSync.mockReset();
});

describe("probeBinary", () => {
  it("未找到命令 → unavailable", () => {
    existsSync.mockReturnValue(false);
    execFileSync.mockImplementation(() => {
      throw new Error("not found");
    });
    expect(probeBinary("codex")).toEqual({ available: false });
  });

  it("where 命中后读 --version", () => {
    existsSync.mockReturnValue(false);
    execFileSync.mockImplementation((cmd: string) => {
      if (cmd === "where") return "C:/bin/claude.exe\n";
      return "1.2.3\n";
    });
    expect(probeClaude()).toEqual({ available: true, version: "1.2.3" });
  });
});

describe("probeRuntimes", () => {
  it("四格都列出；未装 = not_installed；claude 已装 = installed；其它已装 = installed_unsupported", () => {
    existsSync.mockImplementation((p: unknown) => {
      const s = String(p).replace(/\\/g, "/");
      return /\/(claude|codex)(\.cmd)?$/.test(s);
    });
    execFileSync.mockImplementation((cmd: string) => {
      if (cmd === "where" || cmd === "which") throw new Error("missing");
      if (typeof cmd === "string" && (cmd.includes("claude") || cmd.includes("codex"))) return "9.9.9";
      throw new Error("missing");
    });
    const map = Object.fromEntries(probeRuntimes().map((r) => [r.id, r]));
    expect(Object.keys(map).sort()).toEqual(["claude", "codex", "gemini", "opencode"]);
    expect(map.claude).toMatchObject({ status: "installed", version: "9.9.9" });
    expect(map.codex).toMatchObject({ status: "installed_unsupported", version: "9.9.9" });
    expect(map.gemini?.status).toBe("not_installed");
    expect(map.opencode?.status).toBe("not_installed");
  });
});

describe("probeClaudeAuth（P0-4 启动登录态预检）", () => {
  it("解析 claude auth status 的 JSON 输出（loggedIn=true）且不向子进程透传 SLOCK_API_KEY", () => {
    existsSync.mockReturnValue(false);
    let capturedEnv: Record<string, string | undefined> | undefined;
    execFileSync.mockImplementation((cmd: string, args?: string[], opts?: { env?: Record<string, string> }) => {
      if (cmd === "where") return "C:/bin/claude.exe\n";
      if (args?.[0] === "auth" && args?.[1] === "status") {
        capturedEnv = opts?.env;
        return JSON.stringify({ loggedIn: true, authMethod: "oauth_token", apiProvider: "firstParty" });
      }
      return "";
    });
    const res = probeClaudeAuth({
      sourceEnv: { PATH: "C:/bin", SLOCK_API_KEY: "daemon-secret-must-strip" },
      extraEnv: { ANTHROPIC_API_KEY: "sk-ant-from-store" },
    });
    expect(res).toEqual({
      checked: true,
      loggedIn: true,
      authMethod: "oauth_token",
      apiProvider: "firstParty",
    });
    expect(capturedEnv?.SLOCK_API_KEY).toBeUndefined();
    expect(capturedEnv?.ANTHROPIC_API_KEY).toBe("sk-ant-from-store");
  });

  it("非零退出但 stdout 含结构化 JSON（loggedIn=false）→ 正常返回 checked=true, loggedIn=false", () => {
    existsSync.mockReturnValue(false);
    execFileSync.mockImplementation((cmd: string, args?: string[]) => {
      if (cmd === "where") return "C:/bin/claude.exe\n";
      if (args?.[0] === "auth" && args?.[1] === "status") {
        const err = Object.assign(new Error("Command failed"), {
          stdout: JSON.stringify({ loggedIn: false, authMethod: "none" }),
        });
        throw err;
      }
      return "";
    });
    expect(probeClaudeAuth({ sourceEnv: { PATH: "C:/bin" }, extraEnv: {} })).toEqual({
      checked: true,
      loggedIn: false,
      authMethod: "none",
    });
  });

  it("命令超时或输出非 JSON → checked=false，不抛错阻断启动", () => {
    existsSync.mockReturnValue(false);
    execFileSync.mockImplementation((cmd: string, args?: string[]) => {
      if (cmd === "where") return "C:/bin/claude.exe\n";
      if (args?.[0] === "auth" && args?.[1] === "status") {
        throw Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" });
      }
      return "";
    });
    const res = probeClaudeAuth({ sourceEnv: { PATH: "C:/bin" }, extraEnv: {} });
    expect(res).toEqual({ checked: false, loggedIn: false, error: "timed out" });
  });
});
