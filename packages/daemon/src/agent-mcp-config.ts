/**
 * Agent workspace 的 MCP 配置写入（headless + PTY 共用）。
 *
 * P0.7（2026-08-25）：从冻结的 agent-runtime-spawn.ts 迁出——headless 路径
 * （agent-runtime-dispatch.ts）也要用它，不该为一个非冻结函数 import 冻结文件。
 * 本文件不在 PTY 冻结范围，正常维护。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { safeAgentDirName } from "./agent-dir-name.js";
import { loadDaemonEnv } from "./config.js";
import { mkdirPrivateSync, slockDir } from "./private-dir.js";

/**
 * 写入项目级 `.mcp.json`（Claude Code 在 cwd 里自动发现的 MCP server 配置，
 * 见 docs/2026-07-16/12-mcp-server-plan.md）+ `.claude/settings.local.json`
 * 里的 `enableAllProjectMcpServers: true`。
 *
 * 后者是为了跳过 Claude Code 首次遇到新 `.mcp.json` 时弹出的"是否信任这个
 * 项目的 MCP server"确认对话框——这类一次性信任对话框和 bug 1 的
 * Accept-Permissions 对话框是同一类风险：如果 bootstrap 消息在对话框还开着
 * 的时候被写入，会被对话框当输入吃掉，永久丢失。**这条路径还没做过真机
 * 验证**：如果之后实测发现仍然弹出信任对话框，需要在
 * agent-runtime-terms-dialog.ts 里加一个同类的检测 + 自动确认分支，而不是
 * 继续猜测配置项名称。
 */
export const writeMcpConfig = (
  workspace: string,
  agentId: string,
  agentTokenFile: string,
  serverUrl: string,
  mcpBundlePath: string,
): void => {
  // O11：.mcp.json 只放 token 文件路径（非敏感），不再内嵌明文 token；
  // MCP server 启动时按 SLOCK_AGENT_TOKEN_FILE 读文件取 token（见 mcp/slock-mcp-server.ts）
  const mcpConfig = {
    mcpServers: {
      slock: {
        command: "node",
        args: [mcpBundlePath],
        env: {
          SLOCK_AGENT_ID: agentId,
          SLOCK_AGENT_TOKEN_FILE: agentTokenFile,
          SLOCK_SERVER_URL: serverUrl,
        },
      },
    },
  };
  writeFileSync(join(workspace, ".mcp.json"), JSON.stringify(mcpConfig, null, 2));

  const claudeDir = join(workspace, ".claude");
  mkdirSync(claudeDir, { recursive: true });
  const settingsPath = join(claudeDir, "settings.local.json");
  let settings: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    try {
      settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    } catch {
      // 坏 JSON（比如手工改坏了）——直接覆盖，不阻塞 MCP 信任配置生效
    }
  }
  settings.enableAllProjectMcpServers = true;
  // effort 降档：Claude Code 2.1.x 会话默认 high effort，thinking token 照付
  // （2026-07-29 实测：haiku agent 屏幕显示 "● high · /effort"，Thought for 22s）。
  // 协作平台的 agent 以执行类任务为主，medium 足够；SLOCK_AGENT_EFFORT 可覆盖。
  // H7/A0.3（2026-09-19 真机验证）：合法键名是 `effortLevel`（low|medium|high|xhigh），
  // 此前写的 `effort` 不是合法 settings 键、被静默忽略。
  const effort = loadDaemonEnv().agentEffort;
  if (settings.effortLevel === undefined) {
    settings.effortLevel = effort;
  }
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
};

/**
 * P0-3：MCP 配置改经 `--mcp-config` 注入——写到 slockDir()/mcp/<agent>.json
 * （.slock 状态树内），不再污染 spawn cwd。内容与 writeMcpConfig 的
 * .mcp.json 相同（仍是 token 文件路径非明文）。返回文件路径供 argv 使用。
 */
export const writeAgentMcpConfigFile = (
  agentName: string,
  agentId: string,
  agentTokenFile: string,
  serverUrl: string,
  mcpBundlePath: string,
): string => {
  const dir = join(slockDir(), "mcp");
  mkdirPrivateSync(dir);
  const file = join(dir, `${safeAgentDirName(agentName)}.json`);
  const mcpConfig = {
    mcpServers: {
      slock: {
        command: "node",
        args: [mcpBundlePath],
        env: {
          SLOCK_AGENT_ID: agentId,
          SLOCK_AGENT_TOKEN_FILE: agentTokenFile,
          SLOCK_SERVER_URL: serverUrl,
        },
      },
    },
  };
  writeFileSync(file, JSON.stringify(mcpConfig, null, 2), { mode: 0o600 });
  return file;
};

/**
 * P0-3/G5：清理专属工作区里 PTY/旧 headless 时代 writeMcpConfig 写入的注入文件。
 * headless 现在经 --mcp-config/--effort 注入，这些文件只会带来陈旧冲突
 * （G5：旧 CLAUDE.md 与系统提示打架；G7：effortLevel 写死一次永不更新）。
 * 只在 headless claude spawn 的专属工作区上调用——绝不对 projectDir/addDirs
 * 跑（那是用户的项目目录）。每个文件失败独立 warn 不阻塞；冻结 PTY spawn
 * 仍会经 writeMcpConfig 重建它们（无害）。
 */
export const cleanupLegacyWorkspaceClaudeFiles = (workspace: string): void => {
  // 1) CLAUDE.md → 改名备份（不删——用户决定留回滚可能）
  const claudeMd = join(workspace, "CLAUDE.md");
  if (existsSync(claudeMd)) {
    let target = join(workspace, "CLAUDE.md.pty-legacy");
    if (existsSync(target)) target = join(workspace, `CLAUDE.md.pty-legacy.${Date.now()}`);
    try {
      renameSync(claudeMd, target);
      console.log(`[Daemon] workspace cleanup: renamed CLAUDE.md -> ${target}`);
    } catch (err) {
      console.warn(`[Daemon] workspace cleanup: CLAUDE.md rename failed: ${(err as Error).message}`);
    }
  }

  // 2) .mcp.json：只含 slock → 整删；混有其它 server → 只摘 slock 重写
  const mcpJson = join(workspace, ".mcp.json");
  let mcpJsonGone = !existsSync(mcpJson);
  if (!mcpJsonGone) {
    try {
      const parsed = JSON.parse(readFileSync(mcpJson, "utf-8"));
      const servers =
        parsed && typeof parsed === "object" && parsed.mcpServers && typeof parsed.mcpServers === "object"
          ? (parsed.mcpServers as Record<string, unknown>)
          : {};
      const names = Object.keys(servers);
      if (!names.includes("slock")) {
        // 不是本 daemon 注入的——文件仍在，enableAllProjectMcpServers 不摘
        mcpJsonGone = false;
        console.warn("[Daemon] workspace cleanup: .mcp.json has no slock server, left untouched");
      } else if (names.length === 1) {
        rmSync(mcpJson);
        mcpJsonGone = true;
        console.log("[Daemon] workspace cleanup: deleted slock-only .mcp.json");
      } else {
        delete servers.slock;
        writeFileSync(mcpJson, JSON.stringify(parsed, null, 2));
        console.log("[Daemon] workspace cleanup: removed slock server from .mcp.json");
      }
    } catch (err) {
      console.warn(`[Daemon] workspace cleanup: .mcp.json left untouched (${(err as Error).message})`);
      mcpJsonGone = false;
    }
  }

  // 3) .claude/settings.local.json：摘 effortLevel；.mcp.json 已无时顺带摘
  //    enableAllProjectMcpServers；摘空 → 删文件（目录留着）
  const settingsPath = join(workspace, ".claude", "settings.local.json");
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf-8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const settings = parsed as Record<string, unknown>;
        let changed = false;
        if ("effortLevel" in settings) {
          delete settings.effortLevel;
          changed = true;
        }
        if (mcpJsonGone && "enableAllProjectMcpServers" in settings) {
          delete settings.enableAllProjectMcpServers;
          changed = true;
        }
        if (changed) {
          if (Object.keys(settings).length === 0) {
            rmSync(settingsPath);
            console.log("[Daemon] workspace cleanup: deleted emptied settings.local.json");
          } else {
            writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
            console.log("[Daemon] workspace cleanup: pruned injected keys from settings.local.json");
          }
        }
      } else {
        console.warn("[Daemon] workspace cleanup: settings.local.json not an object, left untouched");
      }
    } catch (err) {
      console.warn(`[Daemon] workspace cleanup: settings.local.json left untouched (${(err as Error).message})`);
    }
  }
};
