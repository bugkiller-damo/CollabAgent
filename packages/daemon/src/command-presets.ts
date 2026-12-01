import type { ClaudePermissionMode } from "@collabagent/shared";
import { discoverClaudeMcpServerNames, mcpToolPrefix } from "./claude-user-mcp.js";
import { DEFAULT_AGENT_ALLOWED_TOOLS, loadDaemonEnv } from "./config.js";
import { DispatchError } from "./errors.js";
import type { CommandPreset } from "./types/index.js";

/**
 * O12：claude 主路径权限收敛——从「--dangerously-skip-permissions 全放行」改为
 * 显式工具白名单。白名单内的工具免确认执行；配置集合之外的工具在默认
 * headless 路径会即时返回 permission_denied（A0/A7.4 实测，不挂回合），冻结
 * PTY 路径可能弹确认但无人值守最终 fail-closed。MCP slock 工具的放行由
 * .claude/settings.local.json 的 enableAllProjectMcpServers 承担，与本白名单正交。
 *
 * 默认集合 = 协作开发最小工具面（对照 buzz-dev-mcp 只暴露 shell+文件编辑）：
 * Bash 任意命令（agent 要跑构建/测试/git，收不了）+ 文件读写检索 + 待办
 * + `mcp__slock`（slock MCP server 全部工具——2026-08-17 真机验证：漏配它会在
 * 每次 send_message 弹「Do you want to proceed?」无人应答，agent 答完发不出去；
 * enableAllProjectMcpServers 只免「信任此项目」启动确认，不免逐次工具权限）。
 * 运维可用 SLOCK_AGENT_ALLOWED_TOOLS 覆盖（逗号/空格分隔，claude CLI 两种都收）。
 * 默认集合定义在 config.ts（P1.10），本文件 re-export 保持既有 import 路径。
 */
export { DEFAULT_AGENT_ALLOWED_TOOLS };

/** full 档 argv（P0-1）。STEP 0 实机探针（2.1.274）：`--permission-mode bypassPermissions`
 *  单独即可生效；`--allow-dangerously-skip-permissions` 作为双保险带上——没有
 *  `skipDangerousModePermissionPrompt` 用户设置的机器上非交互模式仍可能被拦。 */
const FULL_PERMISSION_ARGS = ["--permission-mode", "bypassPermissions", "--allow-dangerously-skip-permissions"];

/** P0-1/P0-2：请求档位 → 生效档位（whitelist|host|full）。
 *  P0-2 落地后 host 档正式生效（经 `--permission-prompt-tool stdio` + control 协议应答）；
 *  未显式请求时取 daemon env 默认档。 */
export function resolveClaudePermissionMode(
  requested: ClaudePermissionMode | undefined,
): "whitelist" | "host" | "full" {
  const mode = requested ?? loadDaemonEnv().claudePermissionProfile;
  if (mode === "full") return "full";
  if (mode === "host") return "host";
  return "whitelist";
}

/** 每次调用读一次 env（测试可在 beforeEach 直接改 process.env 生效）。
 *  P0-1/P0-2：
 *  - opts.mode = "full" → bypassPermissions；
 *  - opts.mode = "host" → `--allowedTools` +（`stdioControl !== false` 时）`--permission-prompt-tool stdio`
 *    （2.1.325 实机探针 #2a/#3：单传 `--permission-prompts host` 不发 control_request，
 *    必须传 `--permission-prompt-tool stdio`，同时解锁 AskUserQuestion/Plan 模式）；
 *  - whitelist/缺省 → `--allowedTools`（allowUserMcp 开启时把发现的用户 MCP server 前缀并入）；
 *  `SLOCK_AGENT_DISALLOWED_TOOLS` 对所有档位追加 `--disallowedTools`。
 *  零参调用保持 whitelist 语义（冻结 PTY 路径在用）；one-shot 传 `stdioControl: false` 降级回 whitelist。 */
export function getClaudePermissionArgs(
  opts: { mode?: ClaudePermissionMode; cwd?: string; stdioControl?: boolean } = {},
): string[] {
  const env = loadDaemonEnv();
  const args: string[] = [];
  if (opts.mode === "full") {
    args.push(...FULL_PERMISSION_ARGS);
  } else {
    let list = env.agentAllowedTools;
    if (env.allowUserMcp) {
      const existing = new Set(list.split(/[\s,]+/).filter(Boolean));
      const extra = discoverClaudeMcpServerNames(opts.cwd)
        .map(mcpToolPrefix)
        .filter((prefix) => !existing.has(prefix));
      if (extra.length > 0) list = `${list},${extra.join(",")}`;
    }
    args.push(`--allowedTools=${list}`);
    if (opts.mode === "host" && opts.stdioControl !== false) {
      args.push("--permission-prompt-tool", "stdio");
    }
  }
  if (env.agentDisallowedTools) args.push(`--disallowedTools=${env.agentDisallowedTools}`);
  return args;
}

/**
 * 各 CLI 的参数预设表。
 *
 * 每种 agent CLI 都有自己独特的命令行约定：
 * - claude: 已收敛为 --allowedTools 白名单（O12，见 getClaudePermissionArgs）/ --resume
 * - codex: --dangerously-bypass-approvals-and-sandbox / resume
 * - gemini: --yolo / --resume
 * - opencode: 无 yolo（默认放开） / --session
 */
export const COMMAND_PRESETS: Record<string, CommandPreset> = {
  claude: {
    command: "claude",
    // 静态默认（不含 env 覆盖）；真实 spawn 路径走 getClaudePermissionArgs() 动态求值
    yoloArgs: [`--allowedTools=${DEFAULT_AGENT_ALLOWED_TOOLS}`],
    resumeArgsTemplate: "--resume {session_id}",
    sessionIdCapture: { source: "claude_project_jsonl_dir" },
  },
  codex: {
    command: "codex",
    yoloArgs: ["--dangerously-bypass-approvals-and-sandbox"],
    resumeArgsTemplate: "resume {session_id}",
    sessionIdCapture: null,
  },
  gemini: {
    command: "gemini",
    yoloArgs: ["--yolo"],
    resumeArgsTemplate: "--resume {session_id}",
    sessionIdCapture: null,
  },
  opencode: {
    command: "opencode",
    yoloArgs: [],
    resumeArgsTemplate: "--session {session_id}",
    sessionIdCapture: null,
  },
};

/** 查找预设；未注册 runtime/CLI 抛 permanent runtime-unsupported（Phase 0：不再回退 claude） */
export function getCommandPreset(name: string): CommandPreset {
  const preset = COMMAND_PRESETS[name];
  if (!preset) {
    throw new DispatchError("runtime-unsupported", `Unsupported runtime: ${name}`);
  }
  return preset;
}

/** 渲染 resume 参数（替换 {session_id} 占位符） */
export function renderResumeArgs(preset: CommandPreset, sessionId: string): string[] {
  if (!preset.resumeArgsTemplate) return [];
  const rendered = preset.resumeArgsTemplate.replace("{session_id}", sessionId);
  return rendered.split(/\s+/).filter(Boolean);
}
