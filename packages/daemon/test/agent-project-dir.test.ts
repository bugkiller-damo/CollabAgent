import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// SLOCK_STATE_DIR 必须在 import 源模块前指向我们造的目录——slockDir() 读 env。
// 真实临时目录 + 平台原生分隔符（win32 下 realpath 返回反斜杠路径）。
const tmp = mkdtempSync(join(tmpdir(), "slock-pdir-"));
const stateDir = join(tmp, "state");
const dirA = join(tmp, "a");
const dirB = join(tmp, "b");
const sibling = join(tmp, "sibling");
for (const d of [stateDir, dirA, dirB, sibling]) mkdirSync(d, { recursive: true });
const prevStateDir = process.env.SLOCK_STATE_DIR;
process.env.SLOCK_STATE_DIR = stateDir;

const { resolveAgentProjectDirs } = await import("../src/agent-project-dir.js");
const { slockDir } = await import("../src/private-dir.js");

afterAll(() => {
  if (prevStateDir === undefined) delete process.env.SLOCK_STATE_DIR;
  else process.env.SLOCK_STATE_DIR = prevStateDir;
});

describe("resolveAgentProjectDirs", () => {
  it("空请求 → cwd undefined、无 warnings", () => {
    const r = resolveAgentProjectDirs("a", {});
    expect(r.cwd).toBeUndefined();
    expect(r.addDirs).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it("有效绝对目录 → 返回 realpath；无效 → 回落 + warning", () => {
    const r = resolveAgentProjectDirs("a", { projectDir: dirA, addDirs: [dirB] });
    expect(r.cwd).toBe(resolve(dirA));
    expect(r.addDirs).toEqual([resolve(dirB)]);
    expect(r.warnings).toEqual([]);
    expect(resolveAgentProjectDirs("a", { projectDir: "rel/path" }).warnings.length).toBe(1);
    const r2 = resolveAgentProjectDirs("a", { projectDir: join(tmp, "missing-xyz") });
    expect(r2.cwd).toBeUndefined();
    expect(r2.warnings[0]).toContain("does not exist");
    const f = join(tmp, "file.txt");
    writeFileSync(f, "x");
    expect(resolveAgentProjectDirs("a", { projectDir: f }).warnings[0]).toContain("not a directory");
  });

  it("文件系统根拒绝", () => {
    const root = process.platform === "win32" ? `${resolve(tmp).split(/[\\/]/)[0]}\\` : "/";
    const r = resolveAgentProjectDirs("a", { projectDir: root });
    expect(r.cwd).toBeUndefined();
    expect(r.warnings[0]).toContain("root");
  });

  it("state dir 本身/子目录/父目录(contains)/非子目录", () => {
    // state dir 本身 → contains 方向命中
    const self = resolveAgentProjectDirs("a", { projectDir: slockDir() });
    expect(self.cwd).toBeUndefined();
    expect(self.warnings[0]).toContain("slock state dir");
    // state 的子目录 → inside
    const child = join(stateDir, "child");
    mkdirSync(child, { recursive: true });
    expect(resolveAgentProjectDirs("a", { projectDir: child }).cwd).toBeUndefined();
    // state 的父目录 → contains state
    const parent = resolveAgentProjectDirs("a", { projectDir: tmp });
    expect(parent.cwd).toBeUndefined();
    expect(parent.warnings[0]).toContain("slock state dir");
    // 同级兄弟目录 → 通过
    expect(resolveAgentProjectDirs("a", { projectDir: sibling }).cwd).toBe(resolve(sibling));
  });

  it("win32：子目录的大小写变体也拒（relative 大小写不敏感）", () => {
    if (process.platform !== "win32") return;
    const variant = join(stateDir, "child").toUpperCase();
    expect(resolveAgentProjectDirs("a", { projectDir: variant }).cwd).toBeUndefined();
  });

  it("addDirs：去重、过滤 cwd 本身、cap 10", () => {
    const many = Array.from({ length: 12 }, (_, i) => join(dirB, `d${i}`));
    for (const d of many) mkdirSync(d, { recursive: true });
    const r = resolveAgentProjectDirs("a", { projectDir: dirA, addDirs: [dirA, dirB, dirB, ...many] });
    expect(r.addDirs).toContain(resolve(dirB));
    expect(r.addDirs.length).toBeLessThanOrEqual(10);
    expect(r.addDirs).not.toContain(r.cwd);
  });
});
