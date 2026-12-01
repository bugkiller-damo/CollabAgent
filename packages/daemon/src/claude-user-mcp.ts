/**
 * P0-1：发现用户侧 Claude MCP server，把它们的工具前缀并入 `--allowedTools`。
 *
 * 来源有三个，全失败静默（best-effort，绝不阻断 spawn）：
 *  1. `~/.claude.json` 顶层 `mcpServers`（用户级 server）。
 *  2. `~/.claude.json` 的 `projects[<cwd>].mcpServers`（项目级 server）。
 *  3. 学习缓存 `<slockDir()>/claude-mcp-servers.json`——plugin 提供的 server
 *     （如实测的 `plugin:ecc:chrome-devtools`）永远不会写进 ~/.claude.json，
 *     init.mcp_servers 是唯一信源；本轮观察到的名字落缓存后，从下一次
 *     spawn 起进白名单。
 *
 * `slock` 自己被显式排除——`mcp__slock` 已在默认白名单里，不走发现路径。
 *
 * 测试隔离：CLAUDE_CONFIG_DIR / SLOCK_STATE_DIR 由 vitest setup 指向临时目录。
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirPrivateSync, slockDir } from "./private-dir.js";

/** `~/.claude.json` 的实际位置（CLAUDE_CONFIG_DIR 优先）。 */
export function claudeConfigFile(): string {
  return join(process.env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json");
}

/**
 * MCP server 名 → `--allowedTools` 前缀。
 * 名字归一规则为推断值（2.1.274 探针里 init.mcp_servers 的
 * `plugin:ecc:chrome-devtools` 未进入工具列表，未直接观察到前缀）：
 * 非 `[A-Za-z0-9_-]` 一律替换成 `_`——与 Claude Code 常见的 MCP 工具命名
 * （`mcp__<server>__<tool>`）一致。
 */
export function mcpToolPrefix(serverName: string): string {
  return `mcp__${serverName.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

const MCP_CACHE_FILE = () => join(slockDir(), "claude-mcp-servers.json");
const MCP_CACHE_CAP = 200;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** mcpServers 字段容忍两种形态：对象（键=server 名）或数组（项的 .name 字符串）。 */
function mcpServerNames(v: unknown): string[] {
  if (isPlainObject(v)) return Object.keys(v);
  if (Array.isArray(v))
    return v
      .map((item) => (isPlainObject(item) ? item.name : undefined))
      .filter((n): n is string => typeof n === "string" && n.length > 0);
  return [];
}

function readClaudeJson(): Record<string, unknown> {
  try {
    const file = claudeConfigFile();
    if (!existsSync(file)) return {};
    const parsed = JSON.parse(readFileSync(file, "utf-8"));
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** 项目键匹配：`\`→`/`、去尾 `/`、大小写不敏感（Windows 路径大小写不稳）。 */
function normalizeProjectKey(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function readCache(): string[] {
  try {
    const file = MCP_CACHE_FILE();
    if (!existsSync(file)) return [];
    const parsed = JSON.parse(readFileSync(file, "utf-8"));
    return Array.isArray(parsed?.servers)
      ? parsed.servers.filter((s: unknown): s is string => typeof s === "string")
      : [];
  } catch {
    return [];
  }
}

function writeCache(servers: string[]): void {
  try {
    const file = MCP_CACHE_FILE();
    mkdirPrivateSync(slockDir());
    writeFileSync(file, JSON.stringify({ servers }, null, 2));
  } catch {
    // best-effort：缓存写失败只意味着下次 spawn 再学一遍
  }
}

/**
 * 发现当前可用的用户 MCP server 名（不含 slock）。
 * cwd 传 spawn 工作目录——项目级 mcpServers 按项目键匹配。
 */
export function discoverClaudeMcpServerNames(cwd?: string): string[] {
  const names = new Set<string>();
  const cfg = readClaudeJson();
  for (const n of mcpServerNames(cfg.mcpServers)) names.add(n);
  if (cwd && isPlainObject(cfg.projects)) {
    const want = normalizeProjectKey(cwd);
    for (const [projectPath, entry] of Object.entries(cfg.projects)) {
      if (normalizeProjectKey(projectPath) !== want || !isPlainObject(entry)) continue;
      for (const n of mcpServerNames(entry.mcpServers)) names.add(n);
    }
  }
  for (const n of readCache()) names.add(n);
  names.delete("slock");
  return [...names].sort();
}

/**
 * 合并 init.mcp_servers 观察到的 server 名进学习缓存；
 * 返回本次新增的名字（用于 warn 日志）。cap 200 防爆。
 */
export function recordObservedMcpServers(names: string[]): string[] {
  const observed = [...new Set(names.filter((n) => typeof n === "string" && n.length > 0 && n !== "slock"))];
  if (observed.length === 0) return [];
  const prev = new Set(readCache());
  const fresh = observed.filter((n) => !prev.has(n));
  if (fresh.length === 0) return [];
  const merged = [...prev, ...observed];
  const unique = [...new Set(merged)].sort().slice(0, MCP_CACHE_CAP);
  writeCache(unique);
  return fresh;
}
