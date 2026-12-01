/**
 * P0-4：Claude provider 凭据与路由覆盖的本机显式通道——复用 `runtime-secret-store.ts`
 * （`<slockDir()>/runtime-secrets.json`，0600，不上传 server、不落 `.mcp.json`、不进日志值）。
 *
 * 桶约定（`slock runtime secret set|unset|list` 直接管理）：
 * - 共享默认桶：`claude`（本机全部 Claude agent 共享）
 * - 单 agent 覆盖桶：`claude:<agentName>`（同名键覆盖共享桶，支持多 agent 独立计费/中转站）
 *
 * 安全纪律：
 * - 只接受显式白名单 `CLAUDE_PROVIDER_SECRET_KEYS`（Anthropic/Bedrock/Vertex/Foundry 凭据与路由键）；
 * - 绝不放行 `SLOCK_*` 或任意未登记键（未登记键忽略并仅记键名，不打值）；
 * - 值只在 spawn 内存 env 注入，绝不落 `.mcp.json` / `system-prompt.md` / CLI 参数 / 日志。
 */

import { createRuntimeSecretStore, type IRuntimeSecretStore } from "./runtime-secret-store.js";

export const CLAUDE_SHARED_SECRET_BUCKET = "claude";

export const claudeAgentSecretBucket = (agentName: string): string => `claude:${agentName}`;

/** 允许经 `runtime-secrets.json` 注入到 Claude 子进程 env 的凭据键 */
export const CLAUDE_PROVIDER_AUTH_KEYS: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "ANTHROPIC_FOUNDRY_API_KEY",
]);

/** 允许经 `runtime-secrets.json` 一并配置给指定 agent 的 provider 路由/模型键（非敏感） */
export const CLAUDE_PROVIDER_ROUTING_KEYS: ReadonlySet<string> = new Set([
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

export const CLAUDE_PROVIDER_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  ...CLAUDE_PROVIDER_AUTH_KEYS,
  ...CLAUDE_PROVIDER_ROUTING_KEYS,
]);

export interface ResolvedClaudeProviderSecrets {
  /** 仅含白名单键的待注入 env（直接合入 spawn overrides，绝不打印值） */
  env: Record<string, string>;
  /** 实际注入的键名列表（脱敏，可用于日志） */
  injectedKeys: string[];
  /** 桶里存在但不在白名单中的键名（已忽略，仅用于 warn） */
  ignoredKeys: string[];
}

/**
 * 解析某个 Claude agent 的本机 secret store 注入项：
 * 先读共享桶 `claude`，若传了非空 `agentName` 再读 `claude:<agentName>` 覆盖。
 */
export const resolveClaudeProviderSecrets = (
  agentName?: string,
  store: IRuntimeSecretStore = createRuntimeSecretStore(),
): ResolvedClaudeProviderSecrets => {
  const buckets = [CLAUDE_SHARED_SECRET_BUCKET];
  if (agentName && agentName.trim()) {
    buckets.push(claudeAgentSecretBucket(agentName.trim()));
  }
  const env: Record<string, string> = {};
  const ignored = new Set<string>();
  for (const bucket of buckets) {
    const names = store.listNames(bucket);
    for (const name of names) {
      if (name.toUpperCase().startsWith("SLOCK_") || !CLAUDE_PROVIDER_ALLOWED_KEYS.has(name)) {
        ignored.add(name);
        continue;
      }
      const val = store.get(bucket, name);
      if (val !== undefined) env[name] = val;
    }
  }
  return {
    env,
    injectedKeys: Object.keys(env).sort(),
    ignoredKeys: [...ignored].sort(),
  };
};

export interface ClaudeSecretStoreSummary {
  configured: boolean;
  /** 含至少一个 Claude 鉴权键的桶名（`claude` 或 `claude:<agent>`） */
  buckets: string[];
  /** 去重后的已配置鉴权键名（仅键名，不含值） */
  authKeys: string[];
}

/**
 * 启动预检用：扫描 `runtime-secrets.json` 中 `claude` 与 `claude:*` 桶是否配置了 provider 鉴权键。
 * 只返回桶名与键名，绝不读取或暴露 secret 值。
 */
export const inspectClaudeSecretStore = (
  store: IRuntimeSecretStore = createRuntimeSecretStore(),
): ClaudeSecretStoreSummary => {
  const buckets: string[] = [];
  const authKeys = new Set<string>();
  for (const ep of store.listEntrypoints()) {
    if (ep !== CLAUDE_SHARED_SECRET_BUCKET && !ep.startsWith("claude:")) continue;
    const names = store.listNames(ep).filter((n) => CLAUDE_PROVIDER_AUTH_KEYS.has(n));
    if (names.length > 0) {
      buckets.push(ep);
      for (const n of names) authKeys.add(n);
    }
  }
  return {
    configured: buckets.length > 0,
    buckets: buckets.sort(),
    authKeys: [...authKeys].sort(),
  };
};
