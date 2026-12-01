/**
 * P0-3：per-agent projectDir / addDirs 解析（claude 专属）。
 *
 * server 侧只做形状校验（路径在 daemon 机上才有意义）——这里是真校验：
 * 绝对路径、存在、是目录、非文件系统根、不在 slockDir() 内/不含 slockDir()
 * （.slock 里有 token/状态文件，绝不能变成 agent 的工作/读取目录）。
 * realpath 归一后比较，挡住 `..`/符号链接绕法。无效项丢进 warnings 由调用方
 * 打 console.warn，绝不 throw——路径无效回落专属工作区是产品语义。
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, parse, relative, resolve } from "node:path";
import { slockDir } from "./private-dir.js";

export interface AgentProjectDirRequest {
  projectDir?: string;
  addDirs?: string[];
}

export interface ResolvedAgentProjectDirs {
  /** 有效 projectDir（realpath 归一）；无效/未设 = undefined → 回落专属工作区 */
  cwd?: string;
  /** 有效 addDirs（realpath 归一、去重、cap 10） */
  addDirs: string[];
  warnings: string[];
}

const MAX_ADD_DIRS = 10;
const FORBIDDEN_CHARS = /[\0\n\r"]/;

/** child 在 parent 内或等于 parent（win32 的 relative 大小写不敏感） */
const isInsideOrEqual = (child: string, parent: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** 单条路径校验 → realpath 或带原因 undefined */
const validateDir = (p: string, stateRoot: string): { dir?: string; reason?: string } => {
  if (FORBIDDEN_CHARS.test(p)) return { reason: "contains NUL/newline/quote" };
  if (!isAbsolute(p)) return { reason: "not an absolute path" };
  if (parse(p).root === p) return { reason: "filesystem root not allowed" };
  if (!existsSync(p)) return { reason: "path does not exist" };
  try {
    if (!statSync(p).isDirectory()) return { reason: "not a directory" };
  } catch {
    return { reason: "stat failed" };
  }
  const canon = real(p);
  // slockDir 内/等于 slockDir/包含 slockDir 一律拒（token、session、MCP 配置都在里面）。
  // path.relative 判别——win32 上大小写不敏感且原生反斜杠，前缀 startsWith 判不出。
  if (isInsideOrEqual(canon, stateRoot) || isInsideOrEqual(stateRoot, canon)) {
    return {
      reason: `inside or contains slock state dir (${stateRoot}); set SLOCK_STATE_DIR outside the project to use it`,
    };
  }
  return { dir: canon };
};

export const resolveAgentProjectDirs = (
  agentName: string,
  requested: AgentProjectDirRequest,
): ResolvedAgentProjectDirs => {
  const warnings: string[] = [];
  const stateRoot = real(slockDir());

  let cwd: string | undefined;
  const pd = requested.projectDir?.trim();
  if (pd) {
    const v = validateDir(pd, stateRoot);
    if (v.dir) cwd = v.dir;
    else warnings.push(`@${agentName} projectDir rejected (${v.reason}): ${pd} — falling back to workspace`);
  }

  const seen = new Set<string>();
  const addDirs: string[] = [];
  for (const raw of requested.addDirs ?? []) {
    const p = raw?.trim();
    if (!p) continue;
    const v = validateDir(p, stateRoot);
    if (!v.dir) {
      warnings.push(`@${agentName} addDir rejected (${v.reason}): ${p}`);
      continue;
    }
    if (v.dir === cwd || seen.has(v.dir)) continue;
    if (addDirs.length >= MAX_ADD_DIRS) {
      warnings.push(`@${agentName} addDir dropped (cap ${MAX_ADD_DIRS}): ${p}`);
      continue;
    }
    seen.add(v.dir);
    addDirs.push(v.dir);
  }
  return { cwd, addDirs, warnings };
};
