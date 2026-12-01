import { describe, expect, it } from "vitest";
import type { RuntimeManifestEntry, RuntimeManifestSnapshot } from "../src/agent-runtime-manifest.js";
import {
  assertResolvedAgentRuntimeProfile,
  parseAgentRuntimeProfile,
  resolveAgentRuntimeProfile,
} from "../src/agent-runtime-profile.js";
import { DispatchError, isRetriableError } from "../src/errors.js";

/**
 * Phase 1：agent runtime profile 的解析契约。
 * runtime = 显式值归一 ?? "claude"（WP6：langchain/langgraph 是 bridge 的输入别名，
 * 入口归一后参与全部比较）；claude 拒收 entrypoint；bridge 必须有 manifest 内
 * 匹配的 entrypoint；model 受 manifest fixed/allowlist 约束。
 * identity 随 runtime/model/entrypoint/manifest 修订变化——dispatch 据此失效会话。
 */

const entry = (over: Partial<RuntimeManifestEntry> = {}): RuntimeManifestEntry => ({
  id: "ep-1",
  runtime: "bridge",
  declaredRuntime: "bridge",
  label: "Graph",
  command: "python",
  args: [],
  cwd: "/tmp/w",
  env: {},
  secretEnv: [],
  model: { mode: "fixed", default: "gpt-4o", allowed: [] },
  requireDurableThreads: false,
  startupTimeoutMs: 15_000,
  silenceTimeoutMs: 300_000,
  shutdownTimeoutMs: 10_000,
  revision: "rev-a",
  ...over,
});

const manifest = (...entries: RuntimeManifestEntry[]): RuntimeManifestSnapshot => ({
  path: "<test>",
  revision: "snap-rev",
  entries: new Map(entries.map((e) => [e.id, e])),
  invalidEntries: new Map(),
});

const INVALID_MANIFEST: RuntimeManifestSnapshot = {
  path: "<test>",
  revision: "bad",
  entries: new Map(),
  invalidEntries: new Map(),
  fatalError: "manifest-invalid",
};

const expectError = (
  info: Parameters<typeof resolveAgentRuntimeProfile>[0],
  snap: RuntimeManifestSnapshot,
  code: string,
) => {
  const p = resolveAgentRuntimeProfile(info, snap);
  expect(p.error?.code).toBe(code);
  expect(() => assertResolvedAgentRuntimeProfile(p)).toThrow(DispatchError);
  try {
    assertResolvedAgentRuntimeProfile(p);
    expect.unreachable();
  } catch (err) {
    expect(isRetriableError(err)).toBe(false); // 全部 permanent——profile 错不重试
  }
};

describe("resolveAgentRuntimeProfile", () => {
  it("无 runtime 字段 → claude（legacy 兼容），identity 稳定", () => {
    const p = resolveAgentRuntimeProfile({}, manifest());
    expect(p.runtime).toBe("claude");
    expect(p.error).toBeUndefined();
    expect(p.identity).toBe(resolveAgentRuntimeProfile({}, manifest()).identity);
  });

  it("runtime 大小写/空白归一；显式 claude 与缺省同 identity", () => {
    const a = resolveAgentRuntimeProfile({ runtime: " Claude " }, manifest());
    expect(a.runtime).toBe("claude");
    expect(a.identity).toBe(resolveAgentRuntimeProfile({}, manifest()).identity);
  });

  it("claude + entrypoint → entrypoint-not-allowed", () => {
    expectError({ runtime: "claude", entrypoint: "ep-1" }, manifest(), "entrypoint-not-allowed");
  });

  it("上游冲突 → runtime-profile-conflict 直通", () => {
    expectError(
      { runtimeProfileError: { code: "runtime-profile-conflict", message: "conflict" } },
      manifest(),
      "runtime-profile-conflict",
    );
  });

  it("bridge 无 entrypoint → entrypoint-required；旧别名归一后同码", () => {
    expectError({ runtime: "bridge" }, manifest(), "entrypoint-required");
    // WP6 别名兼容：langgraph/langchain 输入归一为 bridge，走同一条校验路径
    expectError({ runtime: "langgraph" }, manifest(), "entrypoint-required");
  });

  it("entrypoint 不在 manifest → entrypoint-not-found", () => {
    expectError({ runtime: "bridge", entrypoint: "ghost" }, manifest(entry()), "entrypoint-not-found");
  });

  it("WP6：旧别名与 bridge 归一为同一 runtime —— 混用不触发 entrypoint-runtime-mismatch", () => {
    for (const runtime of ["langchain", "langgraph", "bridge", " LangGraph "]) {
      const p = resolveAgentRuntimeProfile({ runtime, entrypoint: "ep-1" }, manifest(entry()));
      expect(p.error, `runtime=${runtime}`).toBeUndefined();
      expect(p.runtime).toBe("bridge");
    }
  });

  it("entrypoint 的 runtime 与所选不符 → entrypoint-runtime-mismatch（防御分支）", () => {
    // 正规路径已不可达——manifest 归一后 entry.runtime 恒为 "bridge"；防御分支
    // 仍守「反序列化出来的非 bridge 条目」（如手绕 validateEntry 的测试产物）。
    const odd = entry() as RuntimeManifestEntry;
    (odd as { runtime: string }).runtime = "not-a-runtime";
    expectError({ runtime: "bridge", entrypoint: "ep-1" }, manifest(odd), "entrypoint-runtime-mismatch");
  });

  it("manifest fatal → manifest-invalid；invalidEntries 命中同码", () => {
    expectError({ runtime: "bridge", entrypoint: "ep-1" }, INVALID_MANIFEST, "manifest-invalid");
    const snap = manifest();
    (snap.invalidEntries as Map<string, { code: string }>).set("ep-1", { code: "entry-command-invalid" });
    expectError({ runtime: "bridge", entrypoint: "ep-1" }, snap, "manifest-invalid");
  });

  it("model mode=fixed：请求 ≠ default → model-not-allowed；相等 → 通过", () => {
    const snap = manifest(entry());
    expectError({ runtime: "bridge", entrypoint: "ep-1", model: "other" }, snap, "model-not-allowed");
    const ok = resolveAgentRuntimeProfile({ runtime: "bridge", entrypoint: "ep-1", model: "gpt-4o" }, snap);
    expect(ok.error).toBeUndefined();
    expect(ok.model).toBe("gpt-4o");
  });

  it("model mode=select：缺省取 default；非 allowlist → model-not-allowed", () => {
    const snap = manifest(entry({ model: { mode: "select", default: "a", allowed: ["a", "b"] } }));
    expect(resolveAgentRuntimeProfile({ runtime: "bridge", entrypoint: "ep-1" }, snap).model).toBe("a");
    expect(resolveAgentRuntimeProfile({ runtime: "bridge", entrypoint: "ep-1", model: "b" }, snap).model).toBe("b");
    expectError({ runtime: "bridge", entrypoint: "ep-1", model: "c" }, snap, "model-not-allowed");
  });

  it("server 不能绕过 fixed model 约束（manifest 是本机唯一权威）", () => {
    expectError(
      { runtime: "bridge", entrypoint: "ep-1", model: "attacker-model" },
      manifest(entry()),
      "model-not-allowed",
    );
  });

  it("未知非 bridge runtime（codex 等）不产 profile 错误——留给 registry 判 runtime-unsupported", () => {
    const p = resolveAgentRuntimeProfile({ runtime: "codex" }, manifest());
    expect(p.runtime).toBe("codex");
    expect(p.error).toBeUndefined();
  });

  it("promptProfile：manifest 缺省 → neutral；显式值透传", () => {
    const def = resolveAgentRuntimeProfile({ runtime: "bridge", entrypoint: "ep-1" }, manifest(entry()));
    expect(def.promptProfile).toBe("neutral");
    const explicit = resolveAgentRuntimeProfile(
      { runtime: "bridge", entrypoint: "ep-1" },
      manifest(entry({ promptProfile: "none" })),
    );
    expect(explicit.promptProfile).toBe("none");
    const agentic = resolveAgentRuntimeProfile(
      { runtime: "bridge", entrypoint: "ep-1" },
      manifest(entry({ promptProfile: "agentic" })),
    );
    expect(agentic.promptProfile).toBe("agentic");
  });

  it("identity 随 runtime/model/entrypoint/manifest 修订变化", () => {
    const base = resolveAgentRuntimeProfile({ runtime: "bridge", entrypoint: "ep-1" }, manifest(entry()));
    const byModel = resolveAgentRuntimeProfile(
      { runtime: "bridge", entrypoint: "ep-1", model: "gpt-4o" },
      manifest(entry()),
    );
    // fixed 模式 requestedModel===default → 解析后 model 相同 → identity 相同
    expect(byModel.identity).toBe(base.identity);
    // WP6：旧别名与 bridge 归一为同一 runtime → identity 相同（不无谓重启）
    const byAlias = resolveAgentRuntimeProfile({ runtime: "langgraph", entrypoint: "ep-1" }, manifest(entry()));
    expect(byAlias.identity).toBe(base.identity);
    const byRevision = resolveAgentRuntimeProfile(
      { runtime: "bridge", entrypoint: "ep-1" },
      manifest(entry({ revision: "rev-b" })),
    );
    expect(byRevision.identity).not.toBe(base.identity); // manifest 修订 → 换身份
    // 非 bridge 的不同 runtime（如 codex）→ 不同身份（旧别名已不能表达差异）
    const byRuntime = resolveAgentRuntimeProfile({ runtime: "codex", entrypoint: "ep-1" }, manifest(entry()));
    expect(byRuntime.identity).not.toBe(base.identity);
    const byEntrypoint = resolveAgentRuntimeProfile(
      { runtime: "bridge", entrypoint: "ep-2" },
      manifest(entry({ id: "ep-2" })),
    );
    expect(byEntrypoint.identity).not.toBe(base.identity);
    // claude：model 变化 → 换身份（registerAgent 据此失效旧会话）
    expect(resolveAgentRuntimeProfile({ model: "haiku" }, manifest()).identity).not.toBe(
      resolveAgentRuntimeProfile({}, manifest()).identity,
    );
  });
});

describe("parseAgentRuntimeProfile", () => {
  it("对象/JSON 字符串/垃圾输入", () => {
    expect(parseAgentRuntimeProfile({ runtime: "claude", model: "sonnet" })).toEqual({
      runtime: "claude",
      model: "sonnet",
      entrypoint: undefined,
    });
    expect(parseAgentRuntimeProfile('{"runtime":"langgraph","entrypoint":"ep-1"}')).toEqual({
      runtime: "langgraph",
      model: undefined,
      entrypoint: "ep-1",
    });
    expect(parseAgentRuntimeProfile("not json")).toEqual({});
    expect(parseAgentRuntimeProfile(null)).toEqual({});
    expect(parseAgentRuntimeProfile([1])).toEqual({});
    expect(parseAgentRuntimeProfile({ runtime: 42 })).toEqual({
      runtime: undefined,
      model: undefined,
      entrypoint: undefined,
    });
  });
});

describe("P0-1 permissionMode", () => {
  it("whitelist/未设置 → identity 与基线逐字节一致，permissionMode=whitelist", () => {
    const base = resolveAgentRuntimeProfile({}, manifest());
    const wl = resolveAgentRuntimeProfile({ permissionMode: "whitelist" }, manifest());
    expect(wl.identity).toBe(base.identity);
    expect(wl.permissionMode).toBe("whitelist");
  });

  it("full → identity 变化（换新会话）且 permissionMode=full", () => {
    const base = resolveAgentRuntimeProfile({}, manifest());
    const full = resolveAgentRuntimeProfile({ permissionMode: "full" }, manifest());
    expect(full.permissionMode).toBe("full");
    expect(full.identity).not.toBe(base.identity);
  });

  it("P0-2：host → permissionMode=host，identity 与 whitelist/full 均不同", () => {
    const base = resolveAgentRuntimeProfile({}, manifest());
    const full = resolveAgentRuntimeProfile({ permissionMode: "full" }, manifest());
    const host = resolveAgentRuntimeProfile({ permissionMode: "host" }, manifest());
    expect(host.permissionMode).toBe("host");
    expect(host.identity).not.toBe(base.identity);
    expect(host.identity).not.toBe(full.identity);
  });

  it("env 默认档 SLOCK_CLAUDE_PERMISSION_PROFILE=full 在未显式请求时生效", () => {
    process.env.SLOCK_CLAUDE_PERMISSION_PROFILE = "full";
    try {
      expect(resolveAgentRuntimeProfile({}, manifest()).permissionMode).toBe("full");
      // 显式 whitelist 请求压过 env 默认
      expect(resolveAgentRuntimeProfile({ permissionMode: "whitelist" }, manifest()).permissionMode).toBe("whitelist");
    } finally {
      delete process.env.SLOCK_CLAUDE_PERMISSION_PROFILE;
    }
  });

  it("bridge runtime 忽略 permissionMode（不携带字段）", () => {
    const p = resolveAgentRuntimeProfile(
      { runtime: "bridge", entrypoint: "ep-1", permissionMode: "full" },
      manifest(entry()),
    );
    expect(p.permissionMode).toBeUndefined();
  });

  it("parseAgentRuntimeProfile 解析合法档位、丢弃非法值", () => {
    expect(parseAgentRuntimeProfile({ permissionMode: "full" }).permissionMode).toBe("full");
    expect(parseAgentRuntimeProfile({ permissionMode: "host" }).permissionMode).toBe("host");
    expect(parseAgentRuntimeProfile({ permissionMode: "bogus" }).permissionMode).toBeUndefined();
    expect(parseAgentRuntimeProfile({ permissionMode: 1 }).permissionMode).toBeUndefined();
  });
});

describe("P0-3：projectDir/addDirs 进 identity", () => {
  it("无目录时 identity 与旧值一致；设目录后 identity 变化且字段透出", () => {
    const base = resolveAgentRuntimeProfile({ runtime: "claude", model: "sonnet" }, manifest());
    const withDir = resolveAgentRuntimeProfile(
      { runtime: "claude", model: "sonnet", projectDir: "D:/x", addDirs: ["D:/y"] },
      manifest(),
    );
    expect(withDir.identity).not.toBe(base.identity);
    expect(withDir.projectDir).toBe("D:/x");
    expect(withDir.addDirs).toEqual(["D:/y"]);
    expect(base.projectDir).toBeUndefined();
  });
});
