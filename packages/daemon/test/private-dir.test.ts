import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { slockDir } from "../src/private-dir.js";

/**
 * H6：`.slock` 状态树根解析——默认 cwd/.slock，`SLOCK_STATE_DIR` 整体搬迁。
 * P0-1：setup-env 为测试隔离注入 SLOCK_STATE_DIR——本文件测「未设」语义，
 * beforeEach 先清掉再继续（也是「除非测试显式覆盖」的用例）。
 */
describe("slockDir", () => {
  beforeEach(() => {
    delete process.env.SLOCK_STATE_DIR;
  });
  afterEach(() => {
    delete process.env.SLOCK_STATE_DIR;
  });

  it("未设 SLOCK_STATE_DIR 时返回 cwd/.slock", () => {
    expect(slockDir()).toBe(join(process.cwd(), ".slock"));
  });

  it("SLOCK_STATE_DIR 覆盖整棵状态树", () => {
    // 用本机真实绝对路径——硬编码 "D:\..." 在 POSIX 上是相对路径，
    // resolve 会把它拼到 cwd 后面（CI Linux leg 挂过）。
    const abs = resolve(join(tmpdir(), "slock-state-test"));
    process.env.SLOCK_STATE_DIR = abs;
    expect(slockDir()).toBe(abs);
  });

  it("相对路径的 SLOCK_STATE_DIR resolve 成绝对路径；空白值回落默认", () => {
    process.env.SLOCK_STATE_DIR = "state-dir-rel";
    const p = slockDir();
    expect(isAbsolute(p)).toBe(true);
    expect(p.endsWith("state-dir-rel")).toBe(true);

    process.env.SLOCK_STATE_DIR = "   ";
    expect(slockDir()).toBe(join(process.cwd(), ".slock"));
  });
});
