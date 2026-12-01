import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const resolveCommandOnPathMock = vi.fn();

vi.mock("../src/drivers/probe.js", () => ({
  resolveCommandOnPath: (...args: unknown[]) => resolveCommandOnPathMock(...args),
}));

const { findInDir, quoteForShell, resolveClaudeBinary } = await import("../src/command-resolver.js");

const tmpDirs: string[] = [];

afterEach(() => {
  resolveCommandOnPathMock.mockReset();
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("command-resolver（P2-10：.exe 优先避免 shell:true）", () => {
  it("findInDir 同目录同时存在 .cmd 与 .exe 时优先返回 .exe", () => {
    const dir = mkdtempSync(join(tmpdir(), "slock-cmdres-"));
    tmpDirs.push(dir);
    writeFileSync(join(dir, "claude.cmd"), "@echo hi\r\n");
    writeFileSync(join(dir, "claude.exe"), "MZ");
    expect(findInDir(dir, "claude")).toBe(join(dir, "claude.exe"));
  });

  it("resolveClaudeBinary 解包 .cmd shim 指向的真实 .exe（避开 cmd.exe 引号层）", () => {
    const dir = mkdtempSync(join(tmpdir(), "slock-cmdres-shim-"));
    tmpDirs.push(dir);
    const binDir = join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin");
    mkdirSync(binDir, { recursive: true });
    const realExe = join(binDir, "claude.exe");
    writeFileSync(realExe, "MZ");
    const shimPath = join(dir, "claude.cmd");
    writeFileSync(shimPath, '@ECHO off\r\n@"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n');

    resolveCommandOnPathMock.mockReturnValue(shimPath);
    expect(resolveClaudeBinary()).toBe(realExe);
  });

  it("resolveClaudeBinary：shim 无法解析时回退同目录 .exe；已解析到 .exe 时原样返回", () => {
    const dir = mkdtempSync(join(tmpdir(), "slock-cmdres-same-"));
    tmpDirs.push(dir);
    const sameExe = join(dir, "claude.exe");
    const shimPath = join(dir, "claude.cmd");
    writeFileSync(sameExe, "MZ");
    writeFileSync(shimPath, "@echo custom wrapper\r\n");

    resolveCommandOnPathMock.mockReturnValue(shimPath);
    expect(resolveClaudeBinary()).toBe(sameExe);

    resolveCommandOnPathMock.mockReturnValue(sameExe);
    expect(resolveClaudeBinary()).toBe(sameExe);
  });

  it("quoteForShell 含空格/引号时加双引号，普通路径原样返回", () => {
    expect(quoteForShell("C:/bin/claude.exe")).toBe("C:/bin/claude.exe");
    expect(quoteForShell("C:/Program Files/claude.exe")).toBe('"C:/Program Files/claude.exe"');
  });
});
