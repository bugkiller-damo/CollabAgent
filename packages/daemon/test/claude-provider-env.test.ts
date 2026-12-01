import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspectClaudeSecretStore, resolveClaudeProviderSecrets } from "../src/claude-provider-env.js";
import { createRuntimeSecretStore } from "../src/runtime-secret-store.js";

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const makeStore = () => {
  const dir = mkdtempSync(join(tmpdir(), "slock-claude-secret-"));
  tmpDirs.push(dir);
  return createRuntimeSecretStore(join(dir, "runtime-secrets.json"));
};

describe("claude-provider-env（P0-4 本机 secret store 通道）", () => {
  it("无记录时返回空 env", () => {
    const store = makeStore();
    expect(resolveClaudeProviderSecrets("coder", store)).toEqual({
      env: {},
      injectedKeys: [],
      ignoredKeys: [],
    });
    expect(inspectClaudeSecretStore(store)).toEqual({
      configured: false,
      buckets: [],
      authKeys: [],
    });
  });

  it("共享 claude 桶注入凭据与路由键；单 agent claude:<name> 同名键覆盖共享桶", () => {
    const store = makeStore();
    store.set("claude", "ANTHROPIC_API_KEY", "sk-ant-shared");
    store.set("claude", "ANTHROPIC_BASE_URL", "https://shared.example.com/anthropic");
    store.set("claude:coder", "ANTHROPIC_API_KEY", "sk-ant-coder");
    store.set("claude:coder", "ANTHROPIC_MODEL", "claude-sonnet-4-6");

    const coder = resolveClaudeProviderSecrets("coder", store);
    expect(coder.env).toEqual({
      ANTHROPIC_API_KEY: "sk-ant-coder",
      ANTHROPIC_BASE_URL: "https://shared.example.com/anthropic",
      ANTHROPIC_MODEL: "claude-sonnet-4-6",
    });
    expect(coder.injectedKeys).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL"]);
    expect(coder.ignoredKeys).toEqual([]);

    // 另一 agent 只吃共享桶，不受 coder 影响
    const writer = resolveClaudeProviderSecrets("writer", store);
    expect(writer.env).toEqual({
      ANTHROPIC_API_KEY: "sk-ant-shared",
      ANTHROPIC_BASE_URL: "https://shared.example.com/anthropic",
    });
  });

  it("严格白名单：SLOCK_* 与未登记键一律忽略，不进入 env", () => {
    const store = makeStore();
    store.set("claude", "ANTHROPIC_AUTH_TOKEN", "tok-123");
    store.set("claude", "SLOCK_AGENT_TOKEN", "evil-token");
    store.set("claude", "SLOCK_SERVER_URL", "http://evil.invalid");
    store.set("claude", "ARBITRARY_SECRET", "nope");

    const res = resolveClaudeProviderSecrets("coder", store);
    expect(res.env).toEqual({ ANTHROPIC_AUTH_TOKEN: "tok-123" });
    expect(res.injectedKeys).toEqual(["ANTHROPIC_AUTH_TOKEN"]);
    expect(res.ignoredKeys).toEqual(["ARBITRARY_SECRET", "SLOCK_AGENT_TOKEN", "SLOCK_SERVER_URL"]);
  });

  it("inspectClaudeSecretStore 只扫描 claude/claude:* 鉴权键，绝不返回值，忽略其它 bridge 桶与纯路由键", () => {
    const store = makeStore();
    store.set("langgraph", "OPENAI_API_KEY", "sk-openai-other");
    store.set("claude", "ANTHROPIC_BASE_URL", "https://relay.example.com");
    expect(inspectClaudeSecretStore(store)).toEqual({
      configured: false,
      buckets: [],
      authKeys: [],
    });

    store.set("claude:ops", "AWS_ACCESS_KEY_ID", "AKIA_TEST");
    store.set("claude:ops", "AWS_SECRET_ACCESS_KEY", "secret-val");
    const summary = inspectClaudeSecretStore(store);
    expect(summary).toEqual({
      configured: true,
      buckets: ["claude:ops"],
      authKeys: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
    });
    expect(JSON.stringify(summary)).not.toContain("AKIA_TEST");
    expect(JSON.stringify(summary)).not.toContain("secret-val");
  });
});
