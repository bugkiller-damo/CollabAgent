/**
 * P1-8：Claude `system/init` 元数据落盘快照（parity 自检面）。
 *
 * 每次 Claude 会话启动吐出 `system(subtype:"init")` 时，提取该 agent 实际拿到的
 * `tools` / `mcp_servers`（含连接状态）/ `slash_commands` / `skills` / `agents` /
 * `permissionMode` / `apiKeySource` / `model` / `cwd` / `version`，原子落盘至
 * `<slockDir()>/claude-init-snapshots/<safeAgentName>.json`（0600），便于运维与
 * 排障核查「这个 agent 实际拿到了什么能力」。
 */

import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { safeAgentDirName } from "./agent-dir-name.js";
import { type ClaudeStreamSystemEvent, isPlainObject } from "./claude-stream.js";
import { mkdirPrivateSync, slockDir } from "./private-dir.js";

export interface ClaudeInitMcpServerInfo {
  name: string;
  status: string;
  source?: string;
}

export interface ClaudeInitSnapshot {
  agentName: string;
  updatedAt: string;
  sessionId?: string;
  model?: string;
  cwd?: string;
  version?: string;
  permissionMode?: string;
  apiKeySource?: string;
  tools: string[];
  mcpServers: ClaudeInitMcpServerInfo[];
  slashCommands: string[];
  skills: string[];
  agents: string[];
}

const asStringArray = (v: unknown, cap = 500): string[] => {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim());
      if (out.length >= cap) break;
    }
  }
  return out;
};

const asMcpServers = (v: unknown): ClaudeInitMcpServerInfo[] => {
  if (!Array.isArray(v)) return [];
  const out: ClaudeInitMcpServerInfo[] = [];
  for (const item of v) {
    if (!isPlainObject(item) || typeof item.name !== "string" || !item.name.trim()) continue;
    out.push({
      name: item.name.trim(),
      status: typeof item.status === "string" && item.status.trim() ? item.status.trim() : "unknown",
      ...(typeof item.source === "string" && item.source.trim() ? { source: item.source.trim() } : {}),
    });
    if (out.length >= 200) break;
  }
  return out;
};

export function claudeInitSnapshotPath(agentName: string): string {
  return join(slockDir(), "claude-init-snapshots", `${safeAgentDirName(agentName)}.json`);
}

export function extractClaudeInitSnapshot(
  agentName: string,
  ev: ClaudeStreamSystemEvent,
  now = new Date().toISOString(),
): ClaudeInitSnapshot {
  return {
    agentName,
    updatedAt: now,
    ...(typeof ev.session_id === "string" && ev.session_id ? { sessionId: ev.session_id } : {}),
    ...(typeof ev.model === "string" && ev.model ? { model: ev.model } : {}),
    ...(typeof ev.cwd === "string" && ev.cwd ? { cwd: ev.cwd } : {}),
    ...(typeof ev.claude_code_version === "string" && ev.claude_code_version
      ? { version: ev.claude_code_version }
      : {}),
    ...(typeof ev.permissionMode === "string" && ev.permissionMode ? { permissionMode: ev.permissionMode } : {}),
    ...(typeof ev.apiKeySource === "string" && ev.apiKeySource ? { apiKeySource: ev.apiKeySource } : {}),
    tools: asStringArray(ev.tools),
    mcpServers: asMcpServers(ev.mcp_servers),
    slashCommands: asStringArray(ev.slash_commands),
    skills: asStringArray(ev.skills),
    agents: asStringArray(ev.agents),
  };
}

/** 原子落盘 init 自检快照（best-effort 旁路，不阻断主链路） */
export function saveClaudeInitSnapshot(
  snapshot: ClaudeInitSnapshot,
  filePath = claudeInitSnapshotPath(snapshot.agentName),
): boolean {
  try {
    mkdirPrivateSync(dirname(filePath));
    const tmp = `${filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2), "utf-8");
    try {
      chmodSync(tmp, 0o600);
    } catch {
      /* Windows best-effort */
    }
    renameSync(tmp, filePath);
    try {
      chmodSync(filePath, 0o600);
    } catch {
      /* Windows best-effort */
    }
    return true;
  } catch {
    return false;
  }
}

export function readClaudeInitSnapshot(
  agentName: string,
  filePath = claudeInitSnapshotPath(agentName),
): ClaudeInitSnapshot | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = JSON.parse(readFileSync(filePath, "utf-8"));
    if (!isPlainObject(raw) || typeof raw.agentName !== "string") return null;
    return raw as unknown as ClaudeInitSnapshot;
  } catch {
    return null;
  }
}
