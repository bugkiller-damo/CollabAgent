import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyAgentEnv,
  buildAgentEnv,
  diffAgentEnv,
  resolveAgentEnvMode,
  resolveClaudeEnvOptions,
} from "../src/agent-env-whitelist.js";

/** 构造一个模拟的 daemon 全量 env（避免依赖测试进程真实 env） */
const fakeFullEnv = () =>
  ({
    PATH: "C:\\Windows;C:\\npm",
    SystemRoot: "C:\\Windows",
    COMSPEC: "C:\\Windows\\system32\\cmd.exe",
    PATHEXT: ".COM;.EXE;.CMD",
    APPDATA: "C:\\Users\\x\\AppData\\Roaming",
    TEMP: "C:\\Users\\x\\AppData\\Local\\Temp",
    SLOCK_API_KEY: "super-secret-api-key",
    AWS_SECRET_ACCESS_KEY: "another-secret",
    HTTP_PROXY: "http://proxy:8080",
    // A7.5：开发工具链键
    INCLUDE: "C:\\VC\\include",
    LIB: "C:\\VC\\lib",
    VCINSTALLDIR: "C:\\VS\\VC",
    VSCMD_ARG_TGT_ARCH: "x64",
    JAVA_HOME: "C:\\jdk",
    CARGO_HOME: "C:\\cargo",
    PYTHONPATH: "C:\\py\\lib",
    // A7.5：跨平台基础键与前缀族
    HOME: "C:\\Users\\x",
    USER: "x",
    SHELL: "/bin/bash",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    XDG_CONFIG_HOME: "C:\\Users\\x\\.config",
    // A7.5：仅经 SLOCK_ENV_EXTRA 显式追加才放行
    CUDA_PATH: "C:\\cuda",
    MY_CUSTOM: "custom-value",
    GITHUB_TOKEN: "ghp_secret",
    MY_SECRET: "topsecret",
  }) as NodeJS.ProcessEnv;

describe("agent-env-whitelist", () => {
  describe("buildAgentEnv", () => {
    it("白名单键保留，非白名单键剔除", () => {
      const env = buildAgentEnv({}, fakeFullEnv());
      expect(env.PATH).toBe("C:\\Windows;C:\\npm");
      expect(env.SystemRoot).toBe("C:\\Windows");
      expect(env.SLOCK_API_KEY).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    });

    it("代理变量仅当 daemon env 存在时转发", () => {
      const withProxy = buildAgentEnv({}, fakeFullEnv());
      expect(withProxy.HTTP_PROXY).toBe("http://proxy:8080");
      const noProxy = fakeFullEnv();
      delete noProxy.HTTP_PROXY;
      expect(buildAgentEnv({}, noProxy).HTTP_PROXY).toBeUndefined();
    });

    it("overrides 最后合并，优先级高于白名单继承", () => {
      const env = buildAgentEnv({ SLOCK_AGENT_ID: "a1", PATH: "C:\\custom" }, fakeFullEnv());
      expect(env.SLOCK_AGENT_ID).toBe("a1");
      expect(env.PATH).toBe("C:\\custom");
    });

    it("SLOCK_AGENT_TOKEN 明文绝不出现在结果中（O11 兜底）", () => {
      const env = buildAgentEnv({ SLOCK_AGENT_TOKEN: "leak-attempt" }, fakeFullEnv());
      expect(env.SLOCK_AGENT_TOKEN).toBeUndefined();
    });

    it("白名单匹配大小写不敏感（Windows env 约定）", () => {
      const env = buildAgentEnv({}, { path: "C:\\lower" } as NodeJS.ProcessEnv);
      expect(env.path).toBe("C:\\lower");
    });

    it("A7.5：开发工具链键放行（MSVC/Java/Rust/Python 等）", () => {
      const env = buildAgentEnv({}, fakeFullEnv());
      expect(env.INCLUDE).toBe("C:\\VC\\include");
      expect(env.LIB).toBe("C:\\VC\\lib");
      expect(env.VCINSTALLDIR).toBe("C:\\VS\\VC");
      expect(env.VSCMD_ARG_TGT_ARCH).toBe("x64");
      expect(env.JAVA_HOME).toBe("C:\\jdk");
      expect(env.CARGO_HOME).toBe("C:\\cargo");
      expect(env.PYTHONPATH).toBe("C:\\py\\lib");
    });

    it("A7.5：跨平台基础键与前缀族放行", () => {
      const env = buildAgentEnv({}, fakeFullEnv());
      expect(env.HOME).toBe("C:\\Users\\x");
      expect(env.USER).toBe("x");
      expect(env.SHELL).toBe("/bin/bash");
      expect(env.LANG).toBe("en_US.UTF-8");
      expect(env.LC_ALL).toBe("en_US.UTF-8");
      expect(env.XDG_CONFIG_HOME).toBe("C:\\Users\\x\\.config");
    });

    it("A7.5：未配置 SLOCK_ENV_EXTRA 时，非白名单键仍被剔除", () => {
      const env = buildAgentEnv({}, fakeFullEnv());
      expect(env.SLOCK_API_KEY).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.CUDA_PATH).toBeUndefined();
      expect(env.MY_CUSTOM).toBeUndefined();
      expect(env.GITHUB_TOKEN).toBeUndefined();
    });

    it("A7.5：SLOCK_ENV_EXTRA 放行安全名，拒绝 SLOCK_*/_KEY/_TOKEN/_SECRET", () => {
      const full = { ...fakeFullEnv(), SLOCK_ENV_EXTRA: "CUDA_PATH,MY_CUSTOM,SLOCK_API_KEY,GITHUB_TOKEN,MY_SECRET" };
      const env = buildAgentEnv({}, full);
      expect(env.CUDA_PATH).toBe("C:\\cuda");
      expect(env.MY_CUSTOM).toBe("custom-value");
      // 名字本身就是凭据形态——即使显式追加也拒绝
      expect(env.SLOCK_API_KEY).toBeUndefined();
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.MY_SECRET).toBeUndefined();
    });

    it("A7.5：extra 中不存在的键与非法名静默忽略", () => {
      const full = { ...fakeFullEnv(), SLOCK_ENV_EXTRA: "NOT_PRESENT,FOO-BAR,CUDA_PATH" };
      const env = buildAgentEnv({}, full);
      expect(env.CUDA_PATH).toBe("C:\\cuda");
      expect(env.NOT_PRESENT).toBeUndefined();
      expect(env["FOO-BAR"]).toBeUndefined();
    });

    it("A7.5：extra 大小写不敏感查找；overrides 仍最后胜出", () => {
      const full = { ...fakeFullEnv(), SLOCK_ENV_EXTRA: "cuda_path,my_custom" };
      const env = buildAgentEnv({ MY_CUSTOM: "override-value" }, full);
      // 请求名大小写不同也能命中 fullEnv 里的键，按原始拼写拷贝
      expect(env.CUDA_PATH).toBe("C:\\cuda");
      // overrides 覆盖 extra 拷贝的值
      expect(env.MY_CUSTOM).toBe("override-value");
    });
  });

  describe("diffAgentEnv", () => {
    it("返回会被剔除的键名（不含值）", () => {
      const whitelisted = buildAgentEnv({}, fakeFullEnv());
      const dropped = diffAgentEnv(whitelisted, fakeFullEnv());
      expect(dropped).toContain("SLOCK_API_KEY");
      expect(dropped).toContain("AWS_SECRET_ACCESS_KEY");
      expect(dropped).not.toContain("PATH");
    });
  });

  describe("applyAgentEnv 模式", () => {
    const originalApiKey = process.env.SLOCK_API_KEY;
    const originalAws = process.env.AWS_SECRET_ACCESS_KEY;
    const originalInherit = process.env.SLOCK_ENV_INHERIT;
    const originalWhitelist = process.env.SLOCK_ENV_WHITELIST;

    beforeEach(() => {
      delete process.env.SLOCK_ENV_WHITELIST;
      delete process.env.SLOCK_ENV_INHERIT;
      process.env.SLOCK_API_KEY = "super-secret-api-key";
      process.env.AWS_SECRET_ACCESS_KEY = "another-secret";
    });

    afterEach(() => {
      vi.restoreAllMocks();
      if (originalApiKey === undefined) delete process.env.SLOCK_API_KEY;
      else process.env.SLOCK_API_KEY = originalApiKey;
      if (originalAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = originalAws;
      if (originalInherit === undefined) delete process.env.SLOCK_ENV_INHERIT;
      else process.env.SLOCK_ENV_INHERIT = originalInherit;
      if (originalWhitelist === undefined) delete process.env.SLOCK_ENV_WHITELIST;
      else process.env.SLOCK_ENV_WHITELIST = originalWhitelist;
    });

    it("默认 whitelist：只转发白名单 + overrides，剔除 daemon secrets 与明文 token", () => {
      expect(resolveAgentEnvMode()).toBe("whitelist");
      const env = applyAgentEnv({ SLOCK_AGENT_TOKEN: "x", SLOCK_AGENT_ID: "a1" }, "test");
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.SLOCK_AGENT_ID).toBe("a1");
      expect(env.SLOCK_AGENT_TOKEN).toBeUndefined();
      expect(env.SLOCK_API_KEY).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(Object.keys(env).length).toBeLessThan(Object.keys(process.env).length);
    });

    it("SLOCK_ENV_WHITELIST=1：兼容别名，仍是 whitelist", () => {
      process.env.SLOCK_ENV_WHITELIST = "1";
      expect(resolveAgentEnvMode()).toBe("whitelist");
      const env = applyAgentEnv({ SLOCK_AGENT_ID: "a1" }, "test");
      expect(env.SLOCK_AGENT_ID).toBe("a1");
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.SLOCK_API_KEY).toBeUndefined();
    });

    it("SLOCK_ENV_INHERIT=1：显式回到全量继承，但仍剔除明文 token", () => {
      process.env.SLOCK_ENV_INHERIT = "1";
      expect(resolveAgentEnvMode()).toBe("inherit");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const env = applyAgentEnv({ SLOCK_AGENT_ID: "a1", SLOCK_AGENT_TOKEN: "x" }, "test");
      expect(env.SLOCK_AGENT_ID).toBe("a1");
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.SLOCK_API_KEY).toBe("super-secret-api-key");
      expect(env.SLOCK_AGENT_TOKEN).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("SLOCK_ENV_INHERIT=1"));
    });

    it("SLOCK_ENV_INHERIT=1 优先于 SLOCK_ENV_WHITELIST=1", () => {
      process.env.SLOCK_ENV_INHERIT = "1";
      process.env.SLOCK_ENV_WHITELIST = "1";
      expect(resolveAgentEnvMode()).toBe("inherit");
    });
  });

  describe("P0-4：provider 与开发对等可选组", () => {
    const parityFullEnv = () =>
      ({
        ...fakeFullEnv(),
        // provider 非敏感组
        ANTHROPIC_BASE_URL: "https://relay.example.com/anthropic",
        ANTHROPIC_MODEL: "claude-sonnet-4-6",
        ANTHROPIC_SMALL_FAST_MODEL: "claude-haiku-4-5",
        CLAUDE_CODE_USE_BEDROCK: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        AWS_REGION: "us-east-1",
        AWS_PROFILE: "dev",
        ANTHROPIC_VERTEX_PROJECT_ID: "my-gcp-proj",
        NODE_EXTRA_CA_CERTS: "/etc/ssl/corp.pem",
        // provider 敏感凭据（绝不可通过白名单组隐式放行）
        ANTHROPIC_API_KEY: "sk-ant-should-stay-blocked",
        ANTHROPIC_AUTH_TOKEN: "tok-should-stay-blocked",
        ANTHROPIC_CUSTOM_HEADERS: "Authorization: Bearer secret",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth-should-stay-blocked",
        // 开发对等非敏感组
        SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
        GIT_SSH_COMMAND: "ssh -i /home/u/.ssh/id_ed25519",
        PSModulePath: "C:\\Modules",
        EDITOR: "code --wait",
        DOCKER_HOST: "npipe:////./pipe/docker_engine",
        DOCKER_BUILDKIT: "1",
        KUBECONFIG: "/home/u/.kube/config",
        SSL_CERT_FILE: "/etc/ssl/cert.pem",
        REQUESTS_CA_BUNDLE: "/etc/ssl/cert.pem",
        NPM_CONFIG_REGISTRY: "https://registry.npmjs.org",
        // 开发对等里的敏感项（前缀通配也必须拦截）
        DOCKER_AUTH_CONFIG: '{"auths":{}}',
        NPM_CONFIG__AUTHTOKEN: "npm_secret_token",
      }) as NodeJS.ProcessEnv;

    it("默认 whitelist 不放行 provider 与开发对等组（安全基线不变）", () => {
      const env = buildAgentEnv({}, parityFullEnv());
      expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(env.ANTHROPIC_MODEL).toBeUndefined();
      expect(env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
      expect(env.AWS_REGION).toBeUndefined();
      expect(env.NODE_EXTRA_CA_CERTS).toBeUndefined();
      expect(env.SSH_AUTH_SOCK).toBeUndefined();
      expect(env.DOCKER_HOST).toBeUndefined();
      expect(env.KUBECONFIG).toBeUndefined();
      expect(env.PSModulePath).toBeUndefined();
      // 凭据同样剔除
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    });

    it("allowProvider=true 仅放行非敏感 provider 组，凭据键与 custom headers 仍拒绝", () => {
      const env = buildAgentEnv({}, parityFullEnv(), { allowProvider: true });
      expect(env.ANTHROPIC_BASE_URL).toBe("https://relay.example.com/anthropic");
      expect(env.ANTHROPIC_MODEL).toBe("claude-sonnet-4-6");
      expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBe("claude-haiku-4-5");
      expect(env.CLAUDE_CODE_USE_BEDROCK).toBe("1");
      expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
      expect(env.AWS_REGION).toBe("us-east-1");
      expect(env.AWS_PROFILE).toBe("dev");
      expect(env.ANTHROPIC_VERTEX_PROJECT_ID).toBe("my-gcp-proj");
      expect(env.NODE_EXTRA_CA_CERTS).toBe("/etc/ssl/corp.pem");
      // 凭据绝不隐式透传
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.SLOCK_API_KEY).toBeUndefined();
      // 开发对等组未开启
      expect(env.DOCKER_HOST).toBeUndefined();
      expect(env.SSH_AUTH_SOCK).toBeUndefined();
    });

    it("allowDevParity=true 放行非敏感开发对等组，拦截 DOCKER_AUTH_CONFIG 与 NPM_CONFIG__AUTHTOKEN", () => {
      const env = buildAgentEnv({}, parityFullEnv(), { allowDevParity: true });
      expect(env.SSH_AUTH_SOCK).toBe("/tmp/ssh-agent.sock");
      expect(env.GIT_SSH_COMMAND).toBe("ssh -i /home/u/.ssh/id_ed25519");
      expect(env.PSModulePath).toBe("C:\\Modules");
      expect(env.EDITOR).toBe("code --wait");
      expect(env.DOCKER_HOST).toBe("npipe:////./pipe/docker_engine");
      expect(env.DOCKER_BUILDKIT).toBe("1");
      expect(env.KUBECONFIG).toBe("/home/u/.kube/config");
      expect(env.SSL_CERT_FILE).toBe("/etc/ssl/cert.pem");
      expect(env.REQUESTS_CA_BUNDLE).toBe("/etc/ssl/cert.pem");
      expect(env.NPM_CONFIG_REGISTRY).toBe("https://registry.npmjs.org");
      // 前缀通配里的凭据必须被拒
      expect(env.DOCKER_AUTH_CONFIG).toBeUndefined();
      expect(env.NPM_CONFIG__AUTHTOKEN).toBeUndefined();
      expect(env.SLOCK_API_KEY).toBeUndefined();
      // provider 组未开启
      expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    });

    it("SLOCK_ENV_ALLOW_PROVIDER=1 / SLOCK_ENV_ALLOW_DEV_PARITY=1 在未传 opts 时生效", () => {
      const full = {
        ...parityFullEnv(),
        SLOCK_ENV_ALLOW_PROVIDER: "1",
        SLOCK_ENV_ALLOW_DEV_PARITY: "1",
      };
      const env = buildAgentEnv({}, full);
      expect(env.ANTHROPIC_BASE_URL).toBe("https://relay.example.com/anthropic");
      expect(env.DOCKER_HOST).toBe("npipe:////./pipe/docker_engine");
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.SLOCK_API_KEY).toBeUndefined();
    });

    it("resolveClaudeEnvOptions：whitelist 默认关、host/full 默认开，显式 1/0 覆盖", () => {
      expect(resolveClaudeEnvOptions("whitelist", {})).toEqual({ allowProvider: false, allowDevParity: false });
      expect(resolveClaudeEnvOptions(undefined, {})).toEqual({ allowProvider: false, allowDevParity: false });
      expect(resolveClaudeEnvOptions("host", {})).toEqual({ allowProvider: true, allowDevParity: true });
      expect(resolveClaudeEnvOptions("full", {})).toEqual({ allowProvider: true, allowDevParity: true });
      // whitelist 显式开
      expect(resolveClaudeEnvOptions("whitelist", { SLOCK_ENV_ALLOW_PROVIDER: "1" })).toEqual({
        allowProvider: true,
        allowDevParity: false,
      });
      // host 显式关
      expect(
        resolveClaudeEnvOptions("host", { SLOCK_ENV_ALLOW_PROVIDER: "0", SLOCK_ENV_ALLOW_DEV_PARITY: "0" }),
      ).toEqual({
        allowProvider: false,
        allowDevParity: false,
      });
    });
  });
});
