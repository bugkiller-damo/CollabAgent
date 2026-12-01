import { afterEach, describe, expect, it } from "vitest";
import {
  DAEMON_ENV_DEFAULTS,
  DEFAULT_AGENT_ALLOWED_TOOLS,
  isValidClaudeModel,
  loadDaemonEnv,
  parseCostBudgetUsd,
  parseNonNegativeInt,
  parsePositiveInt,
} from "../src/config.js";

const KEYS = [
  "SLOCK_USE_PTY",
  "SLOCK_ONESHOT_CLAUDE",
  "SLOCK_REPLY_GUARD",
  "SLOCK_CHANNEL_PROGRESS",
  "SLOCK_CONTEXT_BUILDER",
  "SLOCK_SESSION_RESUME",
  "SLOCK_ENV_INHERIT",
  "SLOCK_VERBOSE_PTY",
  "SLOCK_IDLE_RECLAIM_MS",
  "SLOCK_STUCK_WARN_MS",
  "SLOCK_QUIESCE_MS",
  "SLOCK_DISPATCH_INFLIGHT_MS",
  "SLOCK_DISPATCH_MAX_RETRIES",
  "SLOCK_PERSISTENT_TURN_MS",
  "SLOCK_RESUME_GRACE_MS",
  "SLOCK_SESSION_CAPTURE_DELAY_MS",
  "SLOCK_CONTEXT_MAX_MESSAGES",
  "SLOCK_CONTEXT_MAX_CHARS",
  "SLOCK_CONTEXT_TOPLEVEL_MAX_MESSAGES",
  "SLOCK_CONTEXT_TOPLEVEL_MAX_CHARS",
  "SLOCK_PROGRESS_THROTTLE_MS",
  "SLOCK_COST_BUDGET_USD",
  "SLOCK_AGENT_ALLOWED_TOOLS",
  "SLOCK_AGENT_EFFORT",
  "SLOCK_ENV_EXTRA",
] as const;

const snapshot: Record<string, string | undefined> = {};

const capture = (): void => {
  for (const k of KEYS) snapshot[k] = process.env[k];
};

const restore = (): void => {
  for (const k of KEYS) {
    if (snapshot[k] === undefined) delete process.env[k];
    else process.env[k] = snapshot[k];
  }
};

const clearAll = (): void => {
  for (const k of KEYS) delete process.env[k];
};

describe("config / loadDaemonEnv", () => {
  capture();
  afterEach(restore);

  it("empty env yields documented defaults", () => {
    expect(loadDaemonEnv({})).toEqual({ ...DAEMON_ENV_DEFAULTS });
  });

  it('opt-in flags only flip on exact "1"', () => {
    expect(loadDaemonEnv({ SLOCK_USE_PTY: "1" }).usePty).toBe(true);
    expect(loadDaemonEnv({ SLOCK_USE_PTY: "true" }).usePty).toBe(false);
    expect(loadDaemonEnv({ SLOCK_ONESHOT_CLAUDE: "1" }).oneshotClaude).toBe(true);
    expect(loadDaemonEnv({ SLOCK_ENV_INHERIT: "1" }).envInherit).toBe(true);
    expect(loadDaemonEnv({ SLOCK_FORWARD_SUBAGENT_TEXT: "1" }).forwardSubagentText).toBe(true);
    expect(loadDaemonEnv({ SLOCK_INCLUDE_HOOK_EVENTS: "1" }).includeHookEvents).toBe(true);
    expect(loadDaemonEnv({ SLOCK_VERBOSE_PTY: "1" }).verbosePty).toBe(true);
    expect(loadDaemonEnv({ SLOCK_VERBOSE_PTY: "1" }).logPtyBus).toBe(true);
  });

  it('opt-out flags stay on unless exactly "0"', () => {
    expect(loadDaemonEnv({ SLOCK_REPLY_GUARD: "0" }).replyGuard).toBe(false);
    expect(loadDaemonEnv({ SLOCK_CHANNEL_PROGRESS: "0" }).channelProgress).toBe(false);
    expect(loadDaemonEnv({ SLOCK_CONTEXT_BUILDER: "0" }).contextBuilder).toBe(false);
    expect(loadDaemonEnv({ SLOCK_MULTIMODAL_ATTACHMENTS: "0" }).multimodalAttachments).toBe(false);
    expect(loadDaemonEnv({ SLOCK_SESSION_RESUME: "0" }).sessionResume).toBe(false);
    expect(loadDaemonEnv({ SLOCK_VERBOSE_PTY: "0" }).logPtyBus).toBe(false);
    expect(loadDaemonEnv({ SLOCK_VERBOSE_PTY: "0" }).verbosePty).toBe(false);
  });

  it("invalid / non-positive numbers fall back (no NaN leak)", () => {
    const env = {
      SLOCK_IDLE_RECLAIM_MS: "nope",
      SLOCK_STUCK_WARN_MS: "0",
      SLOCK_QUIESCE_MS: "-5",
      SLOCK_DISPATCH_INFLIGHT_MS: "",
      SLOCK_DISPATCH_MAX_RETRIES: "NaN",
      SLOCK_PERSISTENT_TURN_MS: "Infinity",
    };
    const cfg = loadDaemonEnv(env);
    expect(cfg.idleReclaimMs).toBe(DAEMON_ENV_DEFAULTS.idleReclaimMs);
    expect(cfg.stuckWarnMs).toBe(DAEMON_ENV_DEFAULTS.stuckWarnMs);
    expect(cfg.quiesceMs).toBe(DAEMON_ENV_DEFAULTS.quiesceMs);
    expect(cfg.dispatchInflightMs).toBe(DAEMON_ENV_DEFAULTS.dispatchInflightMs);
    expect(cfg.dispatchMaxRetries).toBe(DAEMON_ENV_DEFAULTS.dispatchMaxRetries);
    expect(cfg.persistentTurnMs).toBe(DAEMON_ENV_DEFAULTS.persistentTurnMs);
    expect(Number.isFinite(cfg.stuckWarnMs)).toBe(true);
  });

  it("valid numbers are floored positives", () => {
    const cfg = loadDaemonEnv({
      SLOCK_IDLE_RECLAIM_MS: "1500.9",
      SLOCK_CONTEXT_MAX_MESSAGES: "10",
      SLOCK_CONTEXT_MAX_CHARS: "100",
      SLOCK_DISPATCH_MAX_RETRIES: "1",
      SLOCK_PROGRESS_THROTTLE_MS: "0",
    });
    expect(cfg.idleReclaimMs).toBe(1500);
    expect(cfg.contextMaxMessages).toBe(10);
    expect(cfg.contextMaxChars).toBe(100);
    // A3/§8.6：顶层 @ / DM 小预算上下文（默认 8 条 / 2000 字符）
    expect(loadDaemonEnv({}).contextToplevelMaxMessages).toBe(8);
    expect(loadDaemonEnv({}).contextToplevelMaxChars).toBe(2000);
    const top = loadDaemonEnv({
      SLOCK_CONTEXT_TOPLEVEL_MAX_MESSAGES: "4",
      SLOCK_CONTEXT_TOPLEVEL_MAX_CHARS: "600",
    });
    expect(top.contextToplevelMaxMessages).toBe(4);
    expect(top.contextToplevelMaxChars).toBe(600);
    expect(cfg.dispatchMaxRetries).toBe(1);
    expect(cfg.progressThrottleMs).toBe(0);
  });

  it("cost budget is opt-in: unset / non-positive → null", () => {
    expect(loadDaemonEnv({}).costBudgetUsd).toBeNull();
    expect(loadDaemonEnv({ SLOCK_COST_BUDGET_USD: "0" }).costBudgetUsd).toBeNull();
    expect(loadDaemonEnv({ SLOCK_COST_BUDGET_USD: "-1" }).costBudgetUsd).toBeNull();
    expect(loadDaemonEnv({ SLOCK_COST_BUDGET_USD: "1.5" }).costBudgetUsd).toBe(1.5);
    expect(parseCostBudgetUsd(undefined)).toBeNull();
    expect(parseCostBudgetUsd("1.5")).toBe(1.5);
  });

  it("agentEffort accepts low/medium/high and falls back otherwise", () => {
    expect(loadDaemonEnv({ SLOCK_AGENT_EFFORT: "HIGH" }).agentEffort).toBe("high");
    expect(loadDaemonEnv({ SLOCK_AGENT_EFFORT: "low" }).agentEffort).toBe("low");
    expect(loadDaemonEnv({ SLOCK_AGENT_EFFORT: "ultra" }).agentEffort).toBe("medium");
    expect(loadDaemonEnv({}).agentEffort).toBe("medium");
  });

  it("agentAllowedTools overrides default; blank falls back", () => {
    expect(loadDaemonEnv({}).agentAllowedTools).toBe(DEFAULT_AGENT_ALLOWED_TOOLS);
    expect(loadDaemonEnv({ SLOCK_AGENT_ALLOWED_TOOLS: "Bash,Read" }).agentAllowedTools).toBe("Bash,Read");
    expect(loadDaemonEnv({ SLOCK_AGENT_ALLOWED_TOOLS: "   " }).agentAllowedTools).toBe(DEFAULT_AGENT_ALLOWED_TOOLS);
  });

  it("agentEnvExtra parses comma/space lists, dedupes, drops invalid names, defaults []", () => {
    expect(loadDaemonEnv({}).agentEnvExtra).toEqual([]);
    expect(loadDaemonEnv({ SLOCK_ENV_EXTRA: "CUDA_PATH,MY_CUSTOM" }).agentEnvExtra).toEqual(["CUDA_PATH", "MY_CUSTOM"]);
    // 空格 / 混合分隔 + 去重
    expect(loadDaemonEnv({ SLOCK_ENV_EXTRA: "A B,C  A,,B" }).agentEnvExtra).toEqual(["A", "B", "C"]);
    // 非法变量名（数字开头 / 含符号）静默丢弃
    expect(loadDaemonEnv({ SLOCK_ENV_EXTRA: "1BAD,GOOD,X-Y,_OK" }).agentEnvExtra).toEqual(["GOOD", "_OK"]);
  });

  it("re-reads process.env on each call (no module-level freeze)", () => {
    clearAll();
    expect(loadDaemonEnv().usePty).toBe(false);
    process.env.SLOCK_USE_PTY = "1";
    expect(loadDaemonEnv().usePty).toBe(true);
    delete process.env.SLOCK_USE_PTY;
    expect(loadDaemonEnv().usePty).toBe(false);
  });
});

describe("parsePositiveInt / parseNonNegativeInt", () => {
  it("parsePositiveInt rejects 0 / NaN / negative", () => {
    expect(parsePositiveInt(undefined, 7)).toBe(7);
    expect(parsePositiveInt("0", 7)).toBe(7);
    expect(parsePositiveInt("x", 7)).toBe(7);
    expect(parsePositiveInt("8.9", 7)).toBe(8);
  });

  it("parseNonNegativeInt accepts 0", () => {
    expect(parseNonNegativeInt("0", 7)).toBe(0);
    expect(parseNonNegativeInt("-1", 7)).toBe(7);
    expect(parseNonNegativeInt("2.2", 7)).toBe(2);
  });
});

describe("P0-3：effort 五值解析", () => {
  it("SLOCK_AGENT_EFFORT 收 low/medium/high/xhigh/max，非法回落 medium", () => {
    for (const v of ["low", "medium", "high", "xhigh", "max"]) {
      expect(loadDaemonEnv({ SLOCK_AGENT_EFFORT: v }).agentEffort).toBe(v);
    }
    expect(loadDaemonEnv({ SLOCK_AGENT_EFFORT: "bogus" }).agentEffort).toBe("medium");
    expect(loadDaemonEnv({}).agentEffort).toBe("medium");
  });

  it("P0-2：SLOCK_APPROVAL_TIMEOUT_MS 默认 600000，正整数覆盖，非法回落默认", () => {
    expect(loadDaemonEnv({}).approvalTimeoutMs).toBe(600_000);
    expect(loadDaemonEnv({ SLOCK_APPROVAL_TIMEOUT_MS: "45000" }).approvalTimeoutMs).toBe(45_000);
    expect(loadDaemonEnv({ SLOCK_APPROVAL_TIMEOUT_MS: "0" }).approvalTimeoutMs).toBe(600_000);
    expect(loadDaemonEnv({ SLOCK_APPROVAL_TIMEOUT_MS: "bad" }).approvalTimeoutMs).toBe(600_000);
  });

  it("P0-4：SLOCK_ENV_ALLOW_PROVIDER / SLOCK_ENV_ALLOW_DEV_PARITY 三态解析（1/0/未设→null）", () => {
    expect(loadDaemonEnv({}).envAllowProvider).toBeNull();
    expect(loadDaemonEnv({}).envAllowDevParity).toBeNull();
    expect(loadDaemonEnv({ SLOCK_ENV_ALLOW_PROVIDER: "1" }).envAllowProvider).toBe(true);
    expect(loadDaemonEnv({ SLOCK_ENV_ALLOW_PROVIDER: "0" }).envAllowProvider).toBe(false);
    expect(loadDaemonEnv({ SLOCK_ENV_ALLOW_PROVIDER: "yes" }).envAllowProvider).toBeNull();
    expect(loadDaemonEnv({ SLOCK_ENV_ALLOW_DEV_PARITY: "1" }).envAllowDevParity).toBe(true);
    expect(loadDaemonEnv({ SLOCK_ENV_ALLOW_DEV_PARITY: "0" }).envAllowDevParity).toBe(false);
  });

  it("P1-6 / P1-7：模型别名校验（[1m]/Bedrock）、fallbackModel、persistentToolMs 与 startupTimeoutMs", () => {
    expect(isValidClaudeModel("sonnet[1m]")).toBe(true);
    expect(isValidClaudeModel("claude-sonnet-4-6[1m]")).toBe(true);
    expect(isValidClaudeModel("us.anthropic.claude-sonnet-4-6-v1:0")).toBe(true);
    expect(isValidClaudeModel("--evil")).toBe(false);
    expect(isValidClaudeModel("sonnet; rm -rf /")).toBe(false);
    expect(isValidClaudeModel("sonnet 1m")).toBe(false);

    expect(loadDaemonEnv({}).agentFallbackModel).toBeNull();
    expect(loadDaemonEnv({ SLOCK_AGENT_FALLBACK_MODEL: "haiku" }).agentFallbackModel).toBe("haiku");
    expect(loadDaemonEnv({ SLOCK_AGENT_FALLBACK_MODEL: "sonnet[1m]" }).agentFallbackModel).toBe("sonnet[1m]");
    expect(loadDaemonEnv({ SLOCK_AGENT_FALLBACK_MODEL: "--bad" }).agentFallbackModel).toBeNull();

    expect(loadDaemonEnv({}).persistentToolMs).toBe(1_800_000);
    expect(loadDaemonEnv({ SLOCK_PERSISTENT_TOOL_MS: "90000" }).persistentToolMs).toBe(90_000);
    expect(loadDaemonEnv({}).startupTimeoutMs).toBe(15_000);
    expect(loadDaemonEnv({ SLOCK_STARTUP_TIMEOUT_MS: "30000" }).startupTimeoutMs).toBe(30_000);

    // P1-9 / P2-10
    expect(loadDaemonEnv({}).replayUserMessages).toBe(false);
    expect(loadDaemonEnv({ SLOCK_REPLAY_USER_MESSAGES: "1" }).replayUserMessages).toBe(true);
    expect(loadDaemonEnv({}).claudeSlashCommands).toEqual(["compact", "clear"]);
    expect(loadDaemonEnv({ SLOCK_CLAUDE_SLASH_COMMANDS: "/compact, review,clear" }).claudeSlashCommands).toEqual([
      "compact",
      "review",
      "clear",
    ]);
    expect(loadDaemonEnv({ SLOCK_CLAUDE_SLASH_COMMANDS: "none" }).claudeSlashCommands).toEqual([]);
  });
});
