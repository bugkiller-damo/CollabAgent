import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  COMMAND_PRESETS,
  DEFAULT_AGENT_ALLOWED_TOOLS,
  getClaudePermissionArgs,
  getCommandPreset,
  renderResumeArgs,
  resolveClaudePermissionMode,
} from "../src/command-presets.js";
import { DispatchError } from "../src/errors.js";

describe("command-presets", () => {
  describe("COMMAND_PRESETS", () => {
    it("包含四种 CLI 预设", () => {
      expect(Object.keys(COMMAND_PRESETS).sort()).toEqual(["claude", "codex", "gemini", "opencode"]);
    });

    it("claude preset 已收敛为 --allowedTools 白名单（O12），无 --dangerously-skip-permissions", () => {
      const args = COMMAND_PRESETS.claude!.yoloArgs;
      expect(args.some((a) => a.startsWith("--allowedTools="))).toBe(true);
      expect(args.join(" ")).not.toContain("--dangerously-skip-permissions");
      expect(args.join(" ")).not.toContain("bypassPermissions");
    });

    it("codex preset 使用 --dangerously-bypass-approvals-and-sandbox", () => {
      expect(COMMAND_PRESETS.codex?.yoloArgs).toContain("--dangerously-bypass-approvals-and-sandbox");
    });

    it("gemini preset 使用 --yolo", () => {
      expect(COMMAND_PRESETS.gemini?.yoloArgs).toContain("--yolo");
    });

    it("opencode preset 没有 yolo args", () => {
      expect(COMMAND_PRESETS.opencode?.yoloArgs).toEqual([]);
    });
  });

  describe("getClaudePermissionArgs（O12）", () => {
    it("默认输出 --allowedTools 白名单，含最小工具面且不含危险旗标", () => {
      delete process.env.SLOCK_AGENT_ALLOWED_TOOLS;
      const args = getClaudePermissionArgs();
      expect(args).toEqual([`--allowedTools=${DEFAULT_AGENT_ALLOWED_TOOLS}`]);
      const joined = args.join(" ");
      for (const tool of [
        "Bash",
        "Read",
        "Write",
        "Edit",
        "Glob",
        "Grep",
        "Task",
        "WebFetch",
        "WebSearch",
        "NotebookEdit",
        "NotebookRead",
        "mcp__slock",
      ]) {
        expect(joined).toContain(tool);
      }
      // P0-1：默认集合扩进 2.1.274 实测的新工具名
      for (const tool of ["Skill", "TaskOutput", "TaskStop", "WaitForMcpServers"]) {
        expect(joined).toContain(tool);
      }
      expect(joined).not.toContain("--dangerously-skip-permissions");
    });

    it("P0-1：full 档输出 bypassPermissions 组合，不带 --allowedTools", () => {
      delete process.env.SLOCK_AGENT_ALLOWED_TOOLS;
      expect(getClaudePermissionArgs({ mode: "full" })).toEqual([
        "--permission-mode",
        "bypassPermissions",
        "--allow-dangerously-skip-permissions",
      ]);
    });

    it("P0-1：SLOCK_AGENT_DISALLOWED_TOOLS 在 whitelist 与 full 两档都追加", () => {
      process.env.SLOCK_AGENT_DISALLOWED_TOOLS = "Write,Edit";
      try {
        expect(getClaudePermissionArgs()).toEqual([
          `--allowedTools=${DEFAULT_AGENT_ALLOWED_TOOLS}`,
          "--disallowedTools=Write,Edit",
        ]);
        expect(getClaudePermissionArgs({ mode: "full" })).toEqual([
          "--permission-mode",
          "bypassPermissions",
          "--allow-dangerously-skip-permissions",
          "--disallowedTools=Write,Edit",
        ]);
      } finally {
        delete process.env.SLOCK_AGENT_DISALLOWED_TOOLS;
      }
    });

    it("P0-1：CLAUDE_CONFIG_DIR 的 mcpServers 前缀并进白名单（对象形态 + 项目级）", () => {
      const dir = mkdtempSync(join(tmpdir(), "slock-mcp-cfg-"));
      mkdirSync(dir, { recursive: true });
      const cwd = "C:\\work\\proj";
      writeFileSync(
        join(dir, ".claude.json"),
        JSON.stringify({
          mcpServers: { "my-server": {}, "plugin:ecc:chrome-devtools": {} },
          projects: { [cwd.toLowerCase()]: { mcpServers: { "proj-srv": {} } } },
        }),
      );
      process.env.CLAUDE_CONFIG_DIR = dir;
      try {
        const args = getClaudePermissionArgs({ cwd });
        expect(args).toHaveLength(1);
        const list = args[0]!;
        expect(list).toContain("mcp__my-server");
        expect(list).toContain("mcp__plugin_ecc_chrome-devtools");
        // 项目键按 `\`→`/` + 大小写不敏感匹配
        expect(list).toContain("mcp__proj-srv");
        // slock 不重复（默认名单已有 mcp__slock）
        expect(list.match(/mcp__slock/g)).toHaveLength(1);
      } finally {
        delete process.env.CLAUDE_CONFIG_DIR;
      }
    });

    it("P0-1：mcpServers 数组形态按 .name 取；SLOCK_AGENT_ALLOW_USER_MCP=0 不并前缀", () => {
      const dir = mkdtempSync(join(tmpdir(), "slock-mcp-arr-"));
      writeFileSync(join(dir, ".claude.json"), JSON.stringify({ mcpServers: [{ name: "arr-srv" }] }));
      process.env.CLAUDE_CONFIG_DIR = dir;
      try {
        expect(getClaudePermissionArgs()[0]).toContain("mcp__arr-srv");
        process.env.SLOCK_AGENT_ALLOW_USER_MCP = "0";
        expect(getClaudePermissionArgs()[0]).not.toContain("mcp__arr-srv");
      } finally {
        delete process.env.CLAUDE_CONFIG_DIR;
        delete process.env.SLOCK_AGENT_ALLOW_USER_MCP;
      }
    });

    it("P0-2：host 档输出 --allowedTools + --permission-prompt-tool stdio；stdioControl:false 退回纯白名单", () => {
      delete process.env.SLOCK_AGENT_ALLOWED_TOOLS;
      expect(getClaudePermissionArgs({ mode: "host" })).toEqual([
        `--allowedTools=${DEFAULT_AGENT_ALLOWED_TOOLS}`,
        "--permission-prompt-tool",
        "stdio",
      ]);
      expect(getClaudePermissionArgs({ mode: "host", stdioControl: false })).toEqual([
        `--allowedTools=${DEFAULT_AGENT_ALLOWED_TOOLS}`,
      ]);
    });

    it("resolveClaudePermissionMode：未请求时吃 env 默认；whitelist/host/full 三档全生效", () => {
      try {
        delete process.env.SLOCK_CLAUDE_PERMISSION_PROFILE;
        expect(resolveClaudePermissionMode(undefined)).toBe("whitelist");
        process.env.SLOCK_CLAUDE_PERMISSION_PROFILE = "full";
        expect(resolveClaudePermissionMode(undefined)).toBe("full");
        process.env.SLOCK_CLAUDE_PERMISSION_PROFILE = "host";
        expect(resolveClaudePermissionMode(undefined)).toBe("host");
        expect(resolveClaudePermissionMode("whitelist")).toBe("whitelist");
        delete process.env.SLOCK_CLAUDE_PERMISSION_PROFILE;
        expect(resolveClaudePermissionMode("host")).toBe("host");
      } finally {
        delete process.env.SLOCK_CLAUDE_PERMISSION_PROFILE;
      }
    });

    it("SLOCK_AGENT_ALLOWED_TOOLS 覆盖默认集合", () => {
      process.env.SLOCK_AGENT_ALLOWED_TOOLS = "Bash,Read";
      try {
        expect(getClaudePermissionArgs()).toEqual(["--allowedTools=Bash,Read"]);
      } finally {
        delete process.env.SLOCK_AGENT_ALLOWED_TOOLS;
      }
    });
  });

  describe("getCommandPreset", () => {
    it("返回已注册 CLI 的 preset", () => {
      expect(getCommandPreset("claude").command).toBe("claude");
      expect(getCommandPreset("codex").command).toBe("codex");
    });

    it("未知 runtime 抛 permanent DispatchError（Phase 0：不再回退 claude）", () => {
      try {
        getCommandPreset("nonexistent");
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(DispatchError);
        const de = err as DispatchError;
        expect(de.code).toBe("runtime-unsupported");
        expect(de.retriable).toBe(false);
        expect(de.message).toContain("nonexistent");
      }
    });
  });

  describe("renderResumeArgs", () => {
    it("替换 {session_id} 占位符", () => {
      const args = renderResumeArgs(COMMAND_PRESETS.claude!, "abc-123");
      expect(args).toEqual(["--resume", "abc-123"]);
    });

    it("无 resume 模板时返回空数组", () => {
      const fakePreset = { ...COMMAND_PRESETS.claude!, resumeArgsTemplate: null };
      expect(renderResumeArgs(fakePreset, "abc")).toEqual([]);
    });

    it("codex 使用 resume 子命令", () => {
      const args = renderResumeArgs(COMMAND_PRESETS.codex!, "xyz-789");
      expect(args).toEqual(["resume", "xyz-789"]);
    });

    it("opencode 使用 --session flag", () => {
      const args = renderResumeArgs(COMMAND_PRESETS.opencode!, "sess-1");
      expect(args).toEqual(["--session", "sess-1"]);
    });
  });
});
