import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { RuntimeProbe } from "@collabagent/shared";
import { RUNTIME_CATALOG_IDS, WIRED_RUNTIME_IDS } from "@collabagent/shared";
import { buildAgentEnv, resolveClaudeEnvOptions } from "../agent-env-whitelist.js";
import { resolveClaudeProviderSecrets } from "../claude-provider-env.js";
import { loadDaemonEnv } from "../config.js";

export function resolveCommandOnPath(command: string): string | null {
  const appData = process.env.APPDATA || "C:/Users/" + (process.env.USERNAME || "Default") + "/AppData/Roaming";
  const winPaths = [
    appData + "/npm/" + command + ".cmd",
    appData + "/npm/" + command,
    "C:/Program Files/Claude Code/" + command + ".cmd",
    "C:/Users/" + (process.env.USERNAME || "Default") + "/AppData/Local/Programs/claude/" + command + ".cmd",
    "C:/Users/" + (process.env.USERNAME || "Default") + "/AppData/Roaming/npm/" + command + ".cmd",
    "C:/Users/" + (process.env.USERNAME || "Default") + "/AppData/Roaming/npm/" + command,
  ];
  for (const p of winPaths) {
    if (existsSync(p)) return p;
  }
  try {
    const result = execFileSync("where", [command], { encoding: "utf-8" });
    const lines = result
      .trim()
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length > 0) {
      // npm 全局安装会同时落 `claude`（POSIX sh 壳）与 `claude.cmd`；where 按目录序
      // 返回，裸名排在 .cmd 前——直接取 lines[0] 会把 sh 脚本当可执行文件，Windows 上
      // spawn 直接失败。P2-10：优先原生 .exe/.com，再回退 .cmd/.bat，尽量避免 shell:true。
      const nativeExe = lines.find((l) => /\.(exe|com)$/i.test(l));
      const wrapper = lines.find((l) => /\.(cmd|bat)$/i.test(l));
      return (nativeExe ?? wrapper ?? lines[0]).replace(/\\/g, "/");
    }
  } catch {
    /* not on PATH */
  }
  try {
    const result = execFileSync("which", [command], { encoding: "utf-8" });
    const t = result.trim();
    if (t) return t.replace(/\\/g, "/");
  } catch {
    /* not available */
  }
  return null;
}

export function probeBinary(command: string): { available: boolean; version?: string } {
  const cmd = resolveCommandOnPath(command);
  if (!cmd) return { available: false };
  try {
    // Windows 的 .cmd/.bat 包装器无法用 execFileSync 直接 spawn（Node 18+ 抛 EINVAL），
    // 必须经 shell；命令路径用引号包裹以兼容含空格的安装目录。
    const isWrapper = /\.(cmd|bat)$/i.test(cmd);
    const version = isWrapper
      ? execFileSync(`"${cmd}"`, ["--version"], { encoding: "utf-8", shell: true }).trim()
      : execFileSync(cmd, ["--version"], { encoding: "utf-8" }).trim();
    return { available: true, version: version || "unknown" };
  } catch {
    return { available: false };
  }
}

export function probeClaude(): { available: boolean; version?: string } {
  return probeBinary("claude");
}

export interface ClaudeAuthStatus {
  /** 是否成功从 `claude auth status` 解析到结构化登录态 */
  checked: boolean;
  /** 本地配置是否处于已登录/已提供凭据状态（注：CLI 本地检查，不向远端 API 发起验证） */
  loggedIn: boolean;
  authMethod?: string;
  apiProvider?: string;
  /** 未能完成探测时的简短原因（脱敏，不含任何凭据） */
  error?: string;
}

const parseClaudeAuthJson = (raw: string): ClaudeAuthStatus | null => {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed !== "object" || parsed === null || typeof parsed.loggedIn !== "boolean") {
      return null;
    }
    return {
      checked: true,
      loggedIn: parsed.loggedIn,
      ...(typeof parsed.authMethod === "string" && parsed.authMethod ? { authMethod: parsed.authMethod } : {}),
      ...(typeof parsed.apiProvider === "string" && parsed.apiProvider ? { apiProvider: parsed.apiProvider } : {}),
    };
  } catch {
    return null;
  }
};

/**
 * P0-4：启动预检探测本机 `claude auth status`（2.1.325 实机探针 #8 证实默认输出 JSON）。
 * 使用与 daemon 派发一致的白名单 env + 共享 `claude` secret 桶，反映子进程实际看到的鉴权视图。
 * 纯本地配置检查，不发远端请求，不阻断启动（默认 5s 超时）。
 */
export function probeClaudeAuth(opts?: {
  timeoutMs?: number;
  sourceEnv?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string>;
}): ClaudeAuthStatus {
  const cmd = resolveCommandOnPath("claude");
  if (!cmd) return { checked: false, loggedIn: false, error: "claude binary not found" };

  const sourceEnv = opts?.sourceEnv ?? process.env;
  const daemonCfg = loadDaemonEnv(sourceEnv);
  const sharedSecrets = opts?.extraEnv ?? resolveClaudeProviderSecrets().env;
  const childEnv = buildAgentEnv(
    sharedSecrets,
    sourceEnv,
    resolveClaudeEnvOptions(daemonCfg.claudePermissionProfile, sourceEnv),
  );
  const timeout = opts?.timeoutMs ?? 5_000;
  const isWrapper = /\.(cmd|bat)$/i.test(cmd);
  try {
    const out = isWrapper
      ? execFileSync(`"${cmd}"`, ["auth", "status"], {
          encoding: "utf-8",
          shell: true,
          timeout,
          windowsHide: true,
          env: childEnv,
        })
      : execFileSync(cmd, ["auth", "status"], {
          encoding: "utf-8",
          timeout,
          windowsHide: true,
          env: childEnv,
        });
    return (
      parseClaudeAuthJson(out) ?? {
        checked: false,
        loggedIn: false,
        error: "unexpected non-JSON auth status output",
      }
    );
  } catch (err) {
    const e = err as { stdout?: string | Buffer; code?: string; message?: string };
    const stdoutText =
      typeof e?.stdout === "string" ? e.stdout : Buffer.isBuffer(e?.stdout) ? e.stdout.toString("utf-8") : "";
    const parsed = parseClaudeAuthJson(stdoutText);
    if (parsed) return parsed;
    const reason = e?.code === "ETIMEDOUT" ? "timed out" : (e?.message?.split("\n")[0] ?? "auth status failed");
    return { checked: false, loggedIn: false, error: reason.slice(0, 120) };
  }
}

const WIRED = new Set<string>(WIRED_RUNTIME_IDS);

/** 四格能力地图：未装也列出；已装未接线标 installed_unsupported */
export function probeRuntimes(): RuntimeProbe[] {
  return RUNTIME_CATALOG_IDS.map((id) => {
    const { available, version } = probeBinary(id);
    if (!available) return { id, status: "not_installed" as const };
    if (!WIRED.has(id)) return { id, status: "installed_unsupported" as const, version };
    return { id, status: "installed" as const, version };
  });
}
