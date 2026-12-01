import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  claudeConfigFile,
  discoverClaudeMcpServerNames,
  mcpToolPrefix,
  recordObservedMcpServers,
} from "../src/claude-user-mcp.js";
import { slockDir } from "../src/private-dir.js";

// setup-env.ts 已把 CLAUDE_CONFIG_DIR / SLOCK_STATE_DIR 指到每轮临时目录；
// 这里每个用例再开独立子目录，互不串扰。

const touched: string[] = [];
function useDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "slock-cum-"));
  process.env.CLAUDE_CONFIG_DIR = dir;
  touched.push(dir);
  return dir;
}
function writeCfg(dir: string, cfg: unknown): void {
  writeFileSync(join(dir, ".claude.json"), JSON.stringify(cfg));
}
function writeCache(servers: string[]): void {
  mkdirSync(slockDir(), { recursive: true });
  writeFileSync(join(slockDir(), "claude-mcp-servers.json"), JSON.stringify({ servers }));
}

afterEach(() => {
  delete process.env.CLAUDE_CONFIG_DIR;
});

describe("claude-user-mcp", () => {
  it("claudeConfigFile 跟随 CLAUDE_CONFIG_DIR", () => {
    const dir = useDir();
    expect(claudeConfigFile()).toBe(join(dir, ".claude.json"));
  });

  it("mcpToolPrefix：归一化非 [A-Za-z0-9_-] 为 _（推断规则）", () => {
    expect(mcpToolPrefix("my-server")).toBe("mcp__my-server");
    expect(mcpToolPrefix("plugin:ecc:chrome-devtools")).toBe("mcp__plugin_ecc_chrome-devtools");
    expect(mcpToolPrefix("a b.c/d")).toBe("mcp__a_b_c_d");
  });

  it("discover：顶层对象 mcpServers + 匹配 cwd 的项目级键，排除 slock", () => {
    const dir = useDir();
    writeCfg(dir, {
      mcpServers: { a: {}, slock: {} },
      projects: {
        "D:/code/proj": { mcpServers: { p1: {} } },
        "D:/other": { mcpServers: { p2: {} } },
      },
    });
    expect(discoverClaudeMcpServerNames("D:\\code\\proj")).toEqual(["a", "p1"]);
    expect(discoverClaudeMcpServerNames("d:/code/proj/")).toEqual(["a", "p1"]);
    expect(discoverClaudeMcpServerNames()).toEqual(["a"]);
  });

  it("discover：mcpServers 数组形态取 .name；坏 JSON/缺文件静默空集", () => {
    const dir = useDir();
    writeCfg(dir, { mcpServers: [{ name: "arr" }, { name: 7 }, "str"] });
    expect(discoverClaudeMcpServerNames()).toEqual(["arr"]);
    writeFileSync(join(dir, ".claude.json"), "{not json");
    expect(discoverClaudeMcpServerNames()).toEqual([]);
    const empty = mkdtempSync(join(tmpdir(), "slock-cum-none-"));
    process.env.CLAUDE_CONFIG_DIR = empty;
    expect(discoverClaudeMcpServerNames()).toEqual([]);
  });

  it("discover：并入学习缓存中的名字", () => {
    const dir = useDir();
    writeCfg(dir, { mcpServers: { a: {} } });
    writeCache(["cached-srv", "a"]);
    expect(discoverClaudeMcpServerNames()).toEqual(["a", "cached-srv"]);
  });

  it("recordObservedMcpServers：合并去重排序、返回新名、排除 slock、cap 200", () => {
    useDir();
    writeCache(["b"]);
    const fresh = recordObservedMcpServers(["a", "b", "slock", "a"]);
    expect(fresh).toEqual(["a"]);
    expect(recordObservedMcpServers(["a"])).toEqual([]); // 已学，无新
    const many = Array.from({ length: 300 }, (_, i) => `s${i}`);
    recordObservedMcpServers(many);
    const cacheFile = JSON.parse(readFileSync(join(slockDir(), "claude-mcp-servers.json"), "utf-8")) as {
      servers: string[];
    };
    expect(cacheFile.servers.length).toBeLessThanOrEqual(200);
  });
});
