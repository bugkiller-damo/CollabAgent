import { createHash } from "node:crypto";
import {
  type AgentRuntimeProfile,
  type ClaudePermissionMode,
  isBridgeRuntime,
  normalizeRuntimeId,
  parseClaudePermissionMode,
} from "@collabagent/shared";
import type { RuntimeManifestSnapshot } from "./agent-runtime-manifest.js";
import { resolveClaudePermissionMode } from "./command-presets.js";
import { DispatchError, type DispatchErrorCode } from "./errors.js";

export interface RuntimeProfileIssue {
  code: DispatchErrorCode;
  message: string;
}

export interface AgentRegistrationInfo {
  displayName?: string;
  description?: string;
  model?: string;
  runtime?: string;
  entrypoint?: string;
  /** P0-1：claude 权限档位（whitelist|full；host 由 resolveClaudePermissionMode 回落） */
  permissionMode?: ClaudePermissionMode;
  /** P0-3：claude 专属——用户指定的项目工作目录（未校验；有效性在 spawn 时 resolve） */
  projectDir?: string;
  /** P0-3：claude 专属——附加可读目录（--add-dir） */
  addDirs?: string[];
  runtimeProfileError?: RuntimeProfileIssue | null;
}

export interface ResolvedAgentRuntimeProfile {
  runtime: string;
  model?: string;
  entrypoint?: string;
  /** 批次 C（P1.6）：manifest 条目的 MCP 工具暴露面收敛（空/undefined = 不收敛） */
  mcpToolAllowlist?: string[];
  /** WP2：manifest 条目的平台提示档位（缺省 neutral）——identity 不改（revision 已含） */
  promptProfile?: "neutral" | "agentic" | "none";
  /** P0-1/P0-2：claude 生效权限档位（仅 claude runtime 设置：whitelist|host|full） */
  permissionMode?: ClaudePermissionMode;
  /** P0-3：claude 专属——请求的 projectDir/addDirs 原值（有效性 spawn 时 resolve） */
  projectDir?: string;
  addDirs?: string[];
  identity: string;
  manifestRevision?: string;
  error?: RuntimeProfileIssue;
}

const clean = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed || undefined;
};

const identity = (...parts: Array<string | undefined>): string =>
  createHash("sha256")
    .update(parts.map((part) => part ?? "").join("\0"))
    .digest("hex");

const withError = (
  runtime: string,
  model: string | undefined,
  entrypoint: string | undefined,
  snapshot: RuntimeManifestSnapshot,
  code: DispatchErrorCode,
  message: string,
): ResolvedAgentRuntimeProfile => ({
  runtime,
  model,
  entrypoint,
  identity: identity(runtime, model, entrypoint, snapshot.revision, code),
  manifestRevision: snapshot.revision,
  error: { code, message },
});

export function parseAgentRuntimeProfile(value: unknown): AgentRuntimeProfile {
  if (!value) return {};
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const record = parsed as Record<string, unknown>;
  return {
    runtime: typeof record.runtime === "string" ? record.runtime : undefined,
    model: typeof record.model === "string" ? record.model : undefined,
    entrypoint: typeof record.entrypoint === "string" ? record.entrypoint : undefined,
    permissionMode: parseClaudePermissionMode(record.permissionMode),
    projectDir: typeof record.projectDir === "string" ? record.projectDir : undefined,
    addDirs: Array.isArray(record.addDirs)
      ? record.addDirs.filter((x): x is string => typeof x === "string")
      : undefined,
  };
}

export function resolveAgentRuntimeProfile(
  info: Pick<
    AgentRegistrationInfo,
    "runtime" | "model" | "entrypoint" | "permissionMode" | "projectDir" | "addDirs" | "runtimeProfileError"
  >,
  snapshot: RuntimeManifestSnapshot,
): ResolvedAgentRuntimeProfile {
  // WP6：入口即归一——langchain/langgraph 旧别名收敛为 "bridge"，不进入下游比较。
  const runtime = normalizeRuntimeId(info.runtime) ?? "claude";
  const requestedModel = clean(info.model);
  const entrypoint = clean(info.entrypoint);

  if (info.runtimeProfileError) {
    return withError(
      runtime,
      requestedModel,
      entrypoint,
      snapshot,
      info.runtimeProfileError.code,
      info.runtimeProfileError.message,
    );
  }

  if (runtime === "claude") {
    if (entrypoint) {
      return withError(
        runtime,
        requestedModel,
        entrypoint,
        snapshot,
        "entrypoint-not-allowed",
        "Runtime claude does not accept an entrypoint",
      );
    }
    // P0-1/P0-2：whitelist 档保持既有 identity 逐字节不变（不重建会话）；
    // full / host 把 "perm:full" / "perm:host" 并进 identity——argv 变化需要新的 warm process。
    const permissionMode = resolveClaudePermissionMode(info.permissionMode);
    // P0-3：projectDir/addDirs 是 argv 级参数——变化必须换 warm process。
    // 无目录设置时 identity 与之前逐字节一致（不重建会话）。
    const projectDir = clean(info.projectDir);
    const addDirs = info.addDirs?.map((d) => d.trim()).filter(Boolean);
    const identityParts: Array<string | undefined> = [runtime, requestedModel];
    if (permissionMode === "full") identityParts.push("perm:full");
    else if (permissionMode === "host") identityParts.push("perm:host");
    if (projectDir || addDirs?.length) {
      identityParts.push(`proj:${projectDir ?? ""}`);
      identityParts.push(`add:${[...(addDirs ?? [])].sort().join("|")}`);
    }
    return {
      runtime,
      model: requestedModel,
      permissionMode,
      projectDir,
      ...(addDirs?.length ? { addDirs } : {}),
      identity: identity(...identityParts),
    };
  }

  if (!isBridgeRuntime(runtime)) {
    return {
      runtime,
      model: requestedModel,
      entrypoint,
      identity: identity(runtime, requestedModel, entrypoint),
    };
  }

  if (!entrypoint) {
    return withError(
      runtime,
      requestedModel,
      undefined,
      snapshot,
      "entrypoint-required",
      `Runtime ${runtime} requires an entrypoint`,
    );
  }
  if (snapshot.fatalError) {
    return withError(runtime, requestedModel, entrypoint, snapshot, "manifest-invalid", "Runtime manifest is invalid");
  }
  if (snapshot.invalidEntries.has(entrypoint)) {
    return withError(
      runtime,
      requestedModel,
      entrypoint,
      snapshot,
      "manifest-invalid",
      "Runtime entrypoint is invalid",
    );
  }
  const manifestEntry = snapshot.entries.get(entrypoint);
  if (!manifestEntry) {
    return withError(
      runtime,
      requestedModel,
      entrypoint,
      snapshot,
      "entrypoint-not-found",
      "Runtime entrypoint is not configured",
    );
  }
  if (manifestEntry.runtime !== runtime) {
    return withError(
      runtime,
      requestedModel,
      entrypoint,
      snapshot,
      "entrypoint-runtime-mismatch",
      "Runtime entrypoint does not match the selected runtime",
    );
  }

  const model = requestedModel ?? manifestEntry.model.default;
  if (
    (manifestEntry.model.mode === "fixed" &&
      requestedModel !== undefined &&
      requestedModel !== manifestEntry.model.default) ||
    (manifestEntry.model.mode === "select" && !manifestEntry.model.allowed.includes(model))
  ) {
    return withError(
      runtime,
      requestedModel,
      entrypoint,
      snapshot,
      "model-not-allowed",
      "Model is not allowed by the runtime entrypoint",
    );
  }

  return {
    runtime,
    model,
    entrypoint,
    // P1.6：allowlist 进 identity——名单变化即换会话身份（旧会话带着旧
    // initialize 载荷复用会让名单编辑不生效），manifestEntry.revision 已含
    // 该字段（revision=全字段 hash），显式列出只是可读性。
    // `?.`：manifest 校验路径必给 []，但测试/反序列化的裸 entry 可能缺省
    ...(manifestEntry.mcpToolAllowlist?.length ? { mcpToolAllowlist: manifestEntry.mcpToolAllowlist } : {}),
    promptProfile: manifestEntry.promptProfile ?? "neutral",
    identity: identity(runtime, model, entrypoint, manifestEntry.revision),
    manifestRevision: manifestEntry.revision,
  };
}

export function assertResolvedAgentRuntimeProfile(profile: ResolvedAgentRuntimeProfile): void {
  if (profile.error) throw new DispatchError(profile.error.code, profile.error.message);
}
