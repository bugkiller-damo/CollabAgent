/**
 * 子进程 env 默认清空 + 显式白名单（改造方案 A2，见
 * docs/2026-08-18/03-slock-modification-plan.md §1.A2；评估报告 P0.4
 * 于 2026-08-25 将默认从 warn-only 翻正为 whitelist）。
 *
 * 问题：三处 spawn（PTY / PersistentClaude / claudePrint）历来用
 * `{ ...process.env, ...overrides }` 全量继承 daemon 环境——daemon 进程里有
 * server apiKey 等高敏感变量，会随 env 流向 agent 子进程及其再派生的
 * MCP 子进程（同机进程 env 可被跨进程读取）。buzz 侧的纪律是 env_clear() +
 * WINDOWS_SHELL_RESOLUTION_ENV 显式转发（见 02 对比文档 §1.4），本模块对齐。
 *
 * 模式：
 * - 默认 whitelist：转发 BASE_WHITELIST（含跨平台 HOME/USER/SHELL/LANG/TERM）
 *   + DEV_TOOLCHAIN_KEYS（A7.5 开发工具链：MSVC/Java/Rust/Go/Python 等）
 *   + LC_* / XDG_* / VSCMD_* 前缀键 + 已存在的代理键 + SLOCK_ENV_EXTRA 显式追加
 *   + 调用方 overrides。
 * - SLOCK_ENV_INHERIT=1：显式回到全量继承（排障回退；明文 token 仍剔除）。
 * - SLOCK_ENV_WHITELIST=1：兼容别名，与默认同为 whitelist（A2 灰度期开关，现为 no-op）。
 */

import type { ClaudePermissionMode } from "@collabagent/shared";
import { loadDaemonEnv } from "./config.js";

/** Windows 上 spawn claude.cmd / node / git 能正常工作的最小键集。
 *  每条键的理由写在注释里；新增键前先确认工具确实需要它（可用 `diffAgentEnv` 对照）。 */
const BASE_WHITELIST = new Set([
  "SYSTEMROOT", // cmd.exe / 大量 Win32 API 的定位锚，缺了 shell 直接起不来
  "SYSTEMDRIVE", // 部分安装器/路径解析引用
  "WINDIR", // 同 SYSTEMROOT 的另一约定名，老工具认这个
  "COMSPEC", // cmd.exe 路径，shell:true spawn 依赖
  "PATHEXT", // .cmd/.bat 可执行扩展名解析（claude.cmd 靠它）
  "PATH", // 可执行文件查找
  "APPDATA", // npm prefix（claude.cmd 所在）、claude 配置目录
  "LOCALAPPDATA", // 工具缓存目录
  "USERPROFILE", // HOME 的 Windows 等价物，git/ssh/node 都用
  "USERNAME", // 部分工具日志/路径拼接
  "HOMEDRIVE", // 兼容少数直接引用的工具
  "HOMEPATH", // 同上
  "TEMP", // 临时目录
  "TMP", // 同上（两个约定名都存在）
  "NUMBER_OF_PROCESSORS", // 并行度探测
  "OS", // 平台判定（Windows_NT）
  "PROGRAMFILES", // 装在 Program Files 下的工具自定位
  "PROGRAMFILES(X86)", // 同上（32 位）
  "PROGRAMW6432", // 同上（64 位重定向）
  "PROGRAMDATA", // 机器级配置目录
  "PUBLIC", // 公共目录，少数安装器引用
  // A7.5：跨平台基础键（POSIX 侧必需；Windows 上不存在则无影响）
  "HOME", // POSIX home，git/ssh/node 通用
  "USER", // POSIX 用户名
  "SHELL", // 登录 shell 路径
  "LANG", // locale（缺了 CLI 输出易乱码）
  "TERM", // 终端类型
]);

/**
 * A7.5：开发工具链键——agent 在本机跑构建/编译时需要工具链自定位，
 * 缺了这些 cl.exe/javac/cargo/go 等找不到自己的安装根。按大写精确匹配。
 */
const DEV_TOOLCHAIN_KEYS = new Set([
  "INCLUDE", // MSVC 头文件搜索路径（vsvars 注入）
  "LIB", // MSVC 库搜索路径
  "LIBPATH", // MSVC / .NET 引用程序集路径
  "VCINSTALLDIR", // VS 安装根
  "VCTOOLSINSTALLDIR", // VC 工具集根
  "WINDOWSSDKDIR", // Windows SDK 根
  "JAVA_HOME", // JDK 根（javac/maven/gradle）
  "CARGO_HOME", // cargo 家目录（registry/toolchain bin）
  "RUSTUP_HOME", // rustup toolchain 根
  "GOPATH", // go workspace
  "GOROOT", // go 安装根
  "VCPKG_ROOT", // vcpkg C++ 包管理根
  "CMAKE_PREFIX_PATH", // cmake 包查找前缀
  "PYTHONPATH", // python 模块搜索路径
  "CONDA_PREFIX", // conda 环境根
  "NVM_HOME", // nvm-windows 根
  "NODE_PATH", // node 全局模块路径
]);

/** A7.5：按前缀放行的键族（大写比较）——locale、XDG 目录、vsvars 动态键 */
const WHITELIST_PREFIXES = ["LC_", "XDG_", "VSCMD_"];

/**
 * P0-4：Provider 非敏感变量组（默认关；`host`/`full` 档或 `SLOCK_ENV_ALLOW_PROVIDER=1` 启用）。
 * 绝不含 API key / token / secret / custom headers——凭据必须走本机 `runtime-secrets.json`
 * （`claude-provider-env.ts`），不能从 daemon 环境隐式透传。
 */
const PROVIDER_ENV_KEYS = new Set([
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_REASONING_MODEL",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "ANTHROPIC_FOUNDRY_RESOURCE",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_PROFILE",
  "CLOUD_ML_REGION",
  "NODE_EXTRA_CA_CERTS",
]);

/** P0-4：Provider 非敏感前缀族——仍受 `isUnsafeEnvName` 拦截（如 `CLAUDE_CODE_OAUTH_TOKEN` 必被拒） */
const PROVIDER_ENV_PREFIXES = ["CLAUDE_CODE_", "VERTEX_REGION_CLAUDE_"];

/**
 * P0-4：开发对等非敏感变量组（默认关；`host`/`full` 档或 `SLOCK_ENV_ALLOW_DEV_PARITY=1` 启用）。
 * 让 `host`/`full` 下的 agent 与本机终端共享 SSH agent、Docker/Kube 上下文、CA 证书等非凭据环境。
 */
const DEV_PARITY_KEYS = new Set([
  "SSH_AUTH_SOCK",
  "GIT_SSH_COMMAND",
  "PSMODULEPATH",
  "EDITOR",
  "VISUAL",
  "KUBECONFIG",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "NODE_OPTIONS",
  "COLORTERM",
]);

/** P0-4：开发对等非敏感前缀族——仍受 `isUnsafeEnvName` 拦截（如 `NPM_CONFIG__AUTHTOKEN`/`DOCKER_AUTH_CONFIG` 必被拒） */
const DEV_PARITY_PREFIXES = ["DOCKER_", "NPM_CONFIG_"];

/**
 * A7.5 / P0-4：凭据/平台保留名拦截——`SLOCK_ENV_EXTRA` 与所有可选前缀族均受此闸约束，
 * 防止运维或前缀通配把密钥/令牌/密码误加白外泄给子进程。
 */
export const isUnsafeEnvName = (upper: string): boolean =>
  upper.startsWith("SLOCK_") ||
  upper.endsWith("_KEY") ||
  upper.endsWith("_TOKEN") ||
  upper.endsWith("_SECRET") ||
  upper.endsWith("_PASSWORD") ||
  upper.endsWith("_AUTH") ||
  upper.includes("AUTHTOKEN") ||
  upper.includes("AUTH_CONFIG") ||
  upper.includes("CREDENTIAL");

/** 代理变量：仅当 daemon 自身 env 里存在才转发（公司网络/本地代理场景） */
const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];

export type AgentEnvMode = "whitelist" | "inherit";

export interface AgentEnvOptions {
  /** P0-4：是否放行 provider 非敏感变量组（未传时回落 `SLOCK_ENV_ALLOW_PROVIDER === "1"`） */
  allowProvider?: boolean;
  /** P0-4：是否放行开发对等非敏感变量组（未传时回落 `SLOCK_ENV_ALLOW_DEV_PARITY === "1"`） */
  allowDevParity?: boolean;
}

/** 每次调用时读 env（仓内惯例：测试在 beforeEach 里改 process.env 即可生效） */
export const resolveAgentEnvMode = (): AgentEnvMode => (loadDaemonEnv().envInherit ? "inherit" : "whitelist");

/**
 * P0-4：按 Claude 权限档位与显式 env 开关解析可选白名单组。
 * - `whitelist`（默认安全基线）：两组默认均关，除非显式设 `SLOCK_ENV_ALLOW_PROVIDER=1` / `SLOCK_ENV_ALLOW_DEV_PARITY=1`；
 * - `host` / `full`（parity 档）：两组默认均开，可用 `=0` 显式关闭。
 */
export const resolveClaudeEnvOptions = (
  permissionMode?: ClaudePermissionMode,
  fullEnv: NodeJS.ProcessEnv = process.env,
): AgentEnvOptions => {
  const cfg = loadDaemonEnv(fullEnv);
  const isParityProfile = permissionMode === "host" || permissionMode === "full";
  return {
    allowProvider: cfg.envAllowProvider ?? isParityProfile,
    allowDevParity: cfg.envAllowDevParity ?? isParityProfile,
  };
};

/**
 * 构造白名单 env。Windows env 键大小写不敏感（Node 层已归一化，但防御性
 * 按大写比较），overrides 最后合并（SLOCK_* 由调用方显式给）。
 * O11 兜底：无论 overrides 带不带，结果里绝不含 SLOCK_AGENT_TOKEN 明文。
 */
export const buildAgentEnv = (
  overrides: Record<string, string>,
  fullEnv: NodeJS.ProcessEnv = process.env,
  opts?: AgentEnvOptions,
): Record<string, string> => {
  const daemonCfg = loadDaemonEnv(fullEnv);
  const allowProvider = opts?.allowProvider ?? daemonCfg.envAllowProvider === true;
  const allowDevParity = opts?.allowDevParity ?? daemonCfg.envAllowDevParity === true;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(fullEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    const inBase =
      BASE_WHITELIST.has(upper) || DEV_TOOLCHAIN_KEYS.has(upper) || WHITELIST_PREFIXES.some((p) => upper.startsWith(p));
    const inProvider =
      allowProvider &&
      !isUnsafeEnvName(upper) &&
      (PROVIDER_ENV_KEYS.has(upper) || PROVIDER_ENV_PREFIXES.some((p) => upper.startsWith(p)));
    const inDevParity =
      allowDevParity &&
      !isUnsafeEnvName(upper) &&
      (DEV_PARITY_KEYS.has(upper) || DEV_PARITY_PREFIXES.some((p) => upper.startsWith(p)));
    if (inBase || inProvider || inDevParity) {
      env[key] = value;
    }
  }
  for (const key of PROXY_KEYS) {
    const v = fullEnv[key];
    if (v !== undefined) env[key] = v;
  }
  // A7.5：SLOCK_ENV_EXTRA 显式追加的键名——在 fullEnv 里大小写不敏感查找并
  // 按原始拼写拷贝；SLOCK_* 开头 / 凭据后缀名字拒绝
  //（防止运维误把凭据变量加白外泄）。追加发生在 overrides 合并之前，
  // 调用方显式 overrides 仍然最后胜出。
  const extraNames = daemonCfg.agentEnvExtra;
  if (extraNames.length > 0) {
    const keyByUpper = new Map<string, string>();
    for (const key of Object.keys(fullEnv)) {
      const upper = key.toUpperCase();
      if (!keyByUpper.has(upper)) keyByUpper.set(upper, key);
    }
    for (const name of extraNames) {
      const upper = name.toUpperCase();
      if (isUnsafeEnvName(upper)) continue;
      const actual = keyByUpper.get(upper);
      if (actual === undefined) continue;
      const v = fullEnv[actual];
      if (v !== undefined) env[actual] = v;
    }
  }
  Object.assign(env, overrides);
  // O11：明文 token 不进子进程 env（经 token 文件传递，见 agent-token-file.ts）。
  // 正常路径调用方不会传，这里防御性剔除。
  delete env.SLOCK_AGENT_TOKEN;
  return env;
};

/** 对照用：返回「白名单模式下会被剔除」的键名列表（只返回键名，不碰值——值可能敏感） */
export const diffAgentEnv = (
  whitelisted: Record<string, string>,
  fullEnv: NodeJS.ProcessEnv = process.env,
): string[] => {
  const dropped: string[] = [];
  for (const key of Object.keys(fullEnv)) {
    if (!(key in whitelisted)) dropped.push(key);
  }
  return dropped.sort();
};

/**
 * 统一 spawn 入口：按模式返回最终给子进程的 env。
 * 默认 whitelist；`SLOCK_ENV_INHERIT=1` 才全量继承（明文 token 仍剔除）。
 */
export const applyAgentEnv = (
  overrides: Record<string, string>,
  label: string,
  opts?: AgentEnvOptions,
): Record<string, string> => {
  const mode = resolveAgentEnvMode();
  if (mode === "inherit") {
    console.warn(
      `[EnvWhitelist] (${label}) SLOCK_ENV_INHERIT=1: passing full daemon env (SLOCK_AGENT_TOKEN still stripped)`,
    );
    const full: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) full[key] = value;
    }
    Object.assign(full, overrides);
    // O11：继承模式是排障回退，不是安全回退——明文 token 仍不进子进程。
    delete full.SLOCK_AGENT_TOKEN;
    return full;
  }
  return buildAgentEnv(overrides, process.env, opts);
};
