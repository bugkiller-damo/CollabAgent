import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PendingInterruptSummary, WsFromDaemonMessage } from "@collabagent/shared";
import { WebSocket } from "ws";
import { createJsonCostTracker, defaultCostStorePath } from "./agent-cost-tracker.js";
import { createJsonRunStore, defaultStorePath } from "./agent-run-store.js";
import { createAgentRuntime, type IAgentRuntime } from "./agent-runtime.js";
import type { PendingRuntimeInterrupt } from "./agent-runtime-interrupt-store.js";
import { createJsonAgentSessionStore, defaultAgentSessionStorePath } from "./agent-session-store.js";
import { createJsonThreadSessionStore, defaultThreadSessionStorePath } from "./agent-thread-sessions.js";
import { inspectClaudeSecretStore } from "./claude-provider-env.js";
import { loadDaemonEnv } from "./config.js";
import { type CostReporter, createCostReporter } from "./cost-reporter.js";
import { probeClaude, probeClaudeAuth } from "./drivers/probe.js";
import { errMessage } from "./errors.js";
import { dispatchDaemonMessage, type HandlerContext, parseWsToDaemonMessage } from "./handlers/index.js";
import { createLiveRunRegistry } from "./live-run-registry.js";
import { resolveMachineUuid } from "./machine-id.js";
import { mkdirPrivateSync, slockDir } from "./private-dir.js";
import { buildReadyPayload, probeBridgeEntrypoints } from "./ready-payload.js";
import { redactSecrets } from "./redact.js";
// 批次 C（P1.5）：entrypoint 运行诊断——dispatch 打点在 agent-runtime 内部，
// 这里持实例只为给 entrypoint refresher 供数据源 + 变更时触发重推。
import {
  attachDiagnostics,
  createRuntimeDiagnostics,
  defaultDiagnosticsPath,
  type IRuntimeDiagnostics,
} from "./runtime-diagnostics.js";
import { createEntrypointRefresher, type EntrypointRefresher } from "./runtime-entrypoint-refresh.js";
import type { SarpInterruptOptions } from "./sarp-protocol.js";
import { setupSlockWrapper } from "./setup-slock-wrapper.js";
import type { DaemonConfig } from "./types/index.js";

export class DaemonCore {
  private ws: WebSocket | null = null;
  private serverUrl: string;
  private apiKey: string;
  /** 本机稳定身份（~/.slock/machine-id 或 config/env 覆盖）——ready 上报，server 侧定位 computers 行 */
  private machineUuid: string;
  /** --server 声明：服务端比对 token scope 一致性；undefined = 未声明（旧行为） */
  private serverName?: string;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = 1000;
  private authFailed = false;
  private runtime: IAgentRuntime;
  /** P1.24：成本上报（null = SLOCK_COST_REPORT=0 关闭，tracker 原样透传） */
  private costReporter: CostReporter | null;
  private agentId = "00000000-0000-0000-0000-000000000001";
  /** 崩溃前处于 starting/running 状态的 agent（autostart 方案 A 用），见 constructor 里的采集顺序说明 */
  private autostartCandidates: { agentId: string; agentName: string }[] = [];
  /** 终端观察（G3）：agentName -> 推帧定时器；agentName -> 上次推过的帧（去重） */
  private terminalWatchers = new Map<string, ReturnType<typeof setInterval>>();
  private terminalLastFrame = new Map<string, string>();
  /** B1：观看期间的观察帧转发订阅（agentName → unsubscribe） */
  private terminalObsUnsubs = new Map<string, () => void>();
  /** 批次 B：manifest 变更 watcher——CRUD 后重跑 probe 并推 entrypoints:refresh */
  private entrypointRefresher: EntrypointRefresher | null = null;
  /** 批次 C（P1.5）：entrypoint 运行诊断 store（dispatch 打点经 runtime 注入） */
  private diagnostics: IRuntimeDiagnostics;
  /** 批次 C（P1.4）：诊断 store 的变更订阅（stop 时退订） */
  private diagnosticsUnsub: (() => void) | null = null;

  constructor(private config: DaemonConfig) {
    this.serverUrl = config.serverUrl;
    this.apiKey = config.apiKey;
    this.serverName = config.serverName?.trim() || undefined;
    this.machineUuid = resolveMachineUuid(config.machineUuid);
    const liveRunRegistry = createLiveRunRegistry();
    const runStore = createJsonRunStore(defaultStorePath());
    const costTracker = createJsonCostTracker(defaultCostStorePath());
    // P1.24：成本上报——包装 tracker（记账照旧 + 标脏），定时把脏键的当日累计
    // 绝对值批量 POST /api/agent-costs/sync；server UPSERT GREATEST 单调收敛，
    // 重试/重放不重复计费。SLOCK_COST_REPORT=0 关闭（tracker 原样透传）。
    this.costReporter = loadDaemonEnv().costReport
      ? createCostReporter({ tracker: costTracker, serverUrl: this.serverUrl, apiKey: this.apiKey })
      : null;
    const threadSessions = createJsonThreadSessionStore(defaultThreadSessionStorePath());
    // A2：agent→sessionId 续接盘（headless persistent 的 --resume 数据源）；
    // daemon 重启不丢——这正是 autostartCrashedAgents 注释里「上下文由
    // session resume 保住」的默认路径实现。
    const agentSessionStore = createJsonAgentSessionStore(defaultAgentSessionStorePath());
    // P1.5：诊断 store 在 runtime 之前建好——既注入 dispatch 打点，也供
    // entrypoint refresher 合并上报（同一实例两路消费）。
    this.diagnostics = createRuntimeDiagnostics(defaultDiagnosticsPath());
    // 「计划内重启」标记（supervisor watch 重启 / 上次优雅 stop 写入）：
    // 有标记说明上次不是崩溃——run 记录虽然是 stale 的，但那是故意停掉的，
    // 不该触发 autostart 把 agent 全部拉起一遍（2026-07-18 实测：热重启后
    // agent 没被提问就自动 spawn，用户困惑）。
    const plannedMarker = join(slockDir(), "planned-restart");
    const isPlannedRestart = existsSync(plannedMarker);
    if (isPlannedRestart) {
      try {
        unlinkSync(plannedMarker);
      } catch {
        /* ignore */
      }
      console.log("[Daemon] Planned restart detected (marker file) — skipping autostart");
    }
    // 必须在 markUnfinishedRunsStale() 之前采集——那个方法会把这些记录的
    // status 改写成 "error"，先后顺序反了 listActiveAgents() 就永远查到空列表
    // （见 docs/2026-07-16/13-autostart-session-resume-plan.md 方案 A）。
    this.autostartCandidates = isPlannedRestart ? [] : runStore.listActiveAgents();
    // 崩溃恢复：上次进程若被硬杀（未走到正常 exit 清理），遗留的 starting/running
    // 记录会一直卡在那，把它们标记为 error，避免重启摘要里显示"永远在启动中"
    const staleCount = runStore.markUnfinishedRunsStale();
    if (staleCount > 0) {
      console.warn(`[Daemon] Marked ${staleCount} unfinished run(s) as stale (previous crash)`);
    }
    this.runtime = createAgentRuntime(
      {
        serverUrl: this.serverUrl,
        apiKey: this.apiKey,
        // 门控投递反馈：消息排队时经 WS 告诉 server（server 中继给浏览器 toast）。
        // 注意 connect() 在 start() 里先于 loadExistingAgents 调用，但回调触发
        // 只在消息到达后，此时 this.ws 必然已就绪；ws 未 OPEN 时静默丢弃即可。
        onDeliveryQueued: (agentName, channelName) => {
          this.sendWs({ type: "agent:delivery-queued", agentName, channelName });
        },
        // A1 派发队列死信：重试耗尽/不可投递的消息经 WS 上报 server，
        // 由 server 标记 delivery_failed（不自动重投，避免死信循环）。
        onDeliveryDeadLetter: (agentName, channelName, err) => {
          this.sendWs({
            type: "agent:delivery-dead-letter",
            agentName,
            channelName,
            error: errMessage(err).slice(0, 300),
          });
        },
        // C1：agent 本地工具调用生命周期进审计流（仅 headless 路径有结构化事件源）。
        // 参数/结果摘要已在上游截断（agent-observation.ts 的 truncate 纪律），
        // 完整内容留在本地 run 历史，不上 WS。
        onToolCall: (agentName, info) => {
          this.sendWs({
            type: "agent:tool-call",
            agentName,
            // server 审计链需要稳定 actorId（名字可改，id 不变）
            agentId: this.runtime.resolveAgentId(agentName) || agentName,
            toolName: info.toolName ?? null,
            toolUseId: info.toolUseId ?? null,
            status: info.status,
            text: info.text ?? null,
            time: new Date().toISOString(),
          });
        },
        // 回复守卫代发 / D3 成本熔断 / D4 进度：daemon 以 machine token 调
        // /internal/agent/:id/send（不 mint scoped token，避免覆盖 MCP 凭证）。
        onReplyMissing: (agentName, channel, content) => {
          void this.postAsAgent(agentName, channel, content, "reply-guard");
        },
        onCircuitBreak: (agentName, channel, content) => {
          void this.postAsAgent(agentName, channel, content, "cost-circuit");
        },
        onProgress: (agentName, channelName, headline, phase) => {
          this.sendWs({ type: "agent:progress", agentName, channelName, headline, phase });
        },
        createProgressPoster: (agentName) => ({
          post: (channel, content, threadId) => this.postAsAgent(agentName, channel, content, "progress", threadId),
          edit: (messageId, content) => this.editAsAgent(agentName, messageId, content, "progress"),
          remove: (messageId) => this.deleteAsAgent(agentName, messageId, "progress"),
        }),
        costTracker: this.costReporter?.tracker ?? costTracker,
        threadSessions,
        agentSessionStore,
        diagnostics: this.diagnostics,
        // P1.4：pending interrupt 集合变更 → 全量快照推 server（resumeToken
        // 在此被剥掉——sendInterruptsState 只映射安全摘要字段）。
        onInterruptsChange: (records) => this.sendInterruptsState(records),
      },
      liveRunRegistry,
      runStore,
    );
  }

  /**
   * 以 agent 身份往频道发/改/删消息。用账号级 machine token（this.apiKey），
   * 不 mint scoped token——回合中 mint 会覆盖 MCP 子进程正在用的凭证。
   * requireOwnAgent 认 machine token（user.sub === agent.user_id）。
   */
  private async postAsAgent(
    agentName: string,
    channel: string,
    content: string,
    reason: string,
    threadId?: string,
  ): Promise<string | undefined> {
    try {
      const agentId = this.runtime.resolveAgentId(agentName);
      if (!agentId) {
        console.warn(`[Daemon] ${reason}: no agentId for @${agentName}`);
        return undefined;
      }
      const res = await fetch(`${this.serverUrl}/internal/agent/${agentId}/send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ target: channel, content, ...(threadId ? { threadId } : {}) }),
      });
      if (!res.ok) throw new Error(`send ${res.status} ${await res.text().catch(() => "")}`);
      const body = (await res.json().catch(() => ({}))) as { messageId?: string };
      console.log(`[Daemon] ${reason} posted for @${agentName} -> ${channel} (${content.length} chars)`);
      return body.messageId;
    } catch (err) {
      console.error(`[Daemon] ${reason} post failed for @${agentName}:`, errMessage(err));
      return undefined;
    }
  }

  private async editAsAgent(agentName: string, messageId: string, content: string, reason: string): Promise<boolean> {
    try {
      const agentId = this.runtime.resolveAgentId(agentName);
      if (!agentId) return false;
      const res = await fetch(`${this.serverUrl}/internal/agent/${agentId}/messages/${messageId}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ content }),
      });
      if (!res.ok) throw new Error(`edit ${res.status} ${await res.text().catch(() => "")}`);
      return true;
    } catch (err) {
      console.error(`[Daemon] ${reason} edit failed for @${agentName}:`, errMessage(err));
      return false;
    }
  }

  private async deleteAsAgent(agentName: string, messageId: string, reason: string): Promise<boolean> {
    try {
      const agentId = this.runtime.resolveAgentId(agentName);
      if (!agentId) return false;
      const res = await fetch(`${this.serverUrl}/internal/agent/${agentId}/messages/${messageId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${this.apiKey}` },
      });
      if (!res.ok) throw new Error(`delete ${res.status} ${await res.text().catch(() => "")}`);
      return true;
    } catch (err) {
      console.error(`[Daemon] ${reason} delete failed for @${agentName}:`, errMessage(err));
      return false;
    }
  }

  async start(): Promise<void> {
    console.log(`[Daemon] Starting with server ${this.config.serverUrl}`);
    console.log(
      `[Daemon] Machine ${this.machineUuid.slice(0, 8)}…` +
        (this.serverName ? `，scope: ${this.serverName}` : "，scope: token 内置（未声明 --server）"),
    );
    this.checkClaude();
    await this.setupSlockWrapper();
    this.connect();
    await this.runtime.loadExistingAgents();
    this.wireAgentOutput();
    this.startStatusReporter();
    this.startEntrypointRefresher();
    this.costReporter?.start();
    await this.autostartCrashedAgents();
  }

  /**
   * Agent 状态上报（G7 轻量版，照搬 hive last_pty_line 模式）：每 3s 轮询所有
   * 已注册 agent 的「状态 + 最后一行终端输出」，有变化才上报。server 中继给
   * 浏览器后，侧边栏 Agent 状态栏就能实时显示每个 agent 正在干什么。
   */
  private statusReporter: ReturnType<typeof setInterval> | null = null;
  private lastReportedByAgent = new Map<string, string>();

  private startStatusReporter(): void {
    if (this.statusReporter) return;
    const tick = () => {
      if (!this.ws || this.ws.readyState !== this.ws.OPEN) return;
      const manager = this.runtime.__getAgentManager();
      for (const name of this.runtime.listAgentNames()) {
        const runId = this.runtime.__getRunId(name);
        const run = runId ? manager.getRun(runId) : undefined;
        const state = this.runtime.getAgentState(name) ?? "unknown";
        const status = run || (state !== "stopped" && state !== "uninit" && state !== "unknown") ? state : "offline";
        // 最后一行非空终端输出（last_pty_line）；headless 用观察帧摘要
        let lastLine = "";
        if (run?.screenText) {
          const lines = run.screenText.split("\n");
          for (let i = lines.length - 1; i >= 0; i--) {
            const t = lines[i]!.trim();
            if (t) {
              lastLine = t.slice(0, 80);
              break;
            }
          }
        } else {
          const t = this.runtime.__getObservationBus().transcript(name, 400).trim();
          if (t) {
            const lines = t.split("\n");
            lastLine = (lines[lines.length - 1] ?? "").slice(0, 80);
          }
        }
        const key = status + "|" + lastLine;
        if (this.lastReportedByAgent.get(name) === key) continue;
        this.lastReportedByAgent.set(name, key);
        const agentId = this.runtime.resolveAgentId(name);
        this.sendWs({
          type: "agent:status",
          agentId: agentId || name,
          agentName: name,
          status,
          detail: lastLine,
        });
      }
    };
    this.statusReporter = setInterval(tick, 3000);
    if (typeof this.statusReporter.unref === "function") this.statusReporter.unref();
  }

  /**
   * 批次 B（P1.2）：manifest 变更 watcher——`slock runtime add|edit|remove`
   * 或手写改 runtimes.json 后，mtime loader 观察 revision 迁移 → 重跑
   * `probeRuntimeEntrypoints` → `entrypoints:refresh` 推送 server meta，
   * 不依赖 daemon 重启重发 ready。flag 关闭时不上报（与 ready 同纪律）。
   */
  private startEntrypointRefresher(): void {
    if (this.entrypointRefresher || !loadDaemonEnv().experimentalBridgeRuntimes) return;
    this.entrypointRefresher = createEntrypointRefresher({
      loader: this.runtime.__getManifestLoader(),
      send: (probes) => this.sendWs({ type: "entrypoints:refresh", entrypoints: probes }),
      diagnostics: this.diagnostics,
    });
    // P1.5：诊断状态迁移（新错误 / 错误→恢复）即重推最近一份 probe 摘要——
    // 不重跑 probe（那是真 spawn），server meta 携带最新 lastError/lastOkAt。
    this.diagnosticsUnsub = this.diagnostics.subscribe(() => this.entrypointRefresher?.resend());
    this.entrypointRefresher.start();
  }

  /**
   * WP7：interrupt.options → 出站安全摘要。
   * - decisions 原样透传（worker 已白名单过滤，且枚举本身无敏感面）；
   * - actions 只保留 name/argsPreview/description——args 先 JSON.stringify、
   *   再过 redactSecrets、最后截断 ≤500 字符（顺序固定：先脱敏后截断，
   *   保证截断边界不外泄密钥片段）；原始 args 不出 daemon。
   */
  private summarizeInterruptOptions(o: SarpInterruptOptions): PendingInterruptSummary["options"] {
    const out: NonNullable<PendingInterruptSummary["options"]> = {};
    if (o.decisions?.length) out.decisions = [...o.decisions];
    if (o.actions?.length) {
      out.actions = o.actions.slice(0, 10).map((a) => {
        const action: { name: string; argsPreview?: string; description?: string } = { name: a.name };
        if (a.args !== undefined) {
          action.argsPreview = redactSecrets(JSON.stringify(a.args)).slice(0, 500);
        }
        if (a.description) action.description = a.description;
        return action;
      });
    }
    return out.decisions || out.actions ? out : undefined;
  }

  /**
   * 批次 C（P1.4）：pending interrupt → 安全摘要 → interrupts:state。
   * resumeToken/secret 一律不出 daemon；prompt 过 redact + 截断；
   * 过期未惰性清除的记录在此过滤掉。
   * WP7：options 一并下发（decisions 透传，actions[].args → argsPreview
   * 脱敏截断——原始 args 不出 daemon）。
   */
  private sendInterruptsState(records?: PendingRuntimeInterrupt[]): void {
    const now = Date.now();
    const list =
      records ??
      (typeof this.runtime.listPendingInterrupts === "function"
        ? [
            ...this.runtime.__getInterruptStore().list(),
            ...this.runtime.listPendingInterrupts().filter((r) => r.runtime === "claude"),
          ]
        : this.runtime.__getInterruptStore().list());
    const interrupts: PendingInterruptSummary[] = list
      .filter((r) => r.expiresAt > now)
      .map((r) => ({
        agentId: r.agentId,
        ...(r.agentName ? { agentName: r.agentName } : {}),
        conversationId: r.conversationId,
        interruptId: r.interruptId,
        prompt: redactSecrets(r.prompt).slice(0, 500),
        runtime: r.runtime,
        ...(r.channel ? { channel: r.channel } : {}),
        ...(r.threadId ? { threadId: r.threadId } : {}),
        ...(r.options ? { options: this.summarizeInterruptOptions(r.options) } : {}),
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
      }));
    this.sendWs({ type: "interrupts:state", interrupts });
  }

  /**
   * 崩溃恢复（原 Autostart 方案 A，见 docs/2026-07-16/13-autostart-session-resume-plan.md）。
   *
   * 2026-07-29 起**不再主动拉起**：旧实现给每个候选 agent 注入一条"系统重启，
   * 安静等待"的恢复消息，但这是一条完整的 agent 回合（实测 55k 输出、1m23s），
   * 且 99% 的结论都是"没有真实消息，静默等待"——纯烧 token。新行为：只记日志，
   * agent 保持 lazy 注册，下一条真实消息到来时再 spawn。会话上下文不丢：
   * headless 默认路径经 A2 续接盘（daemon-agent-sessions.json 记 stream-json
   * session_id，spawn 时 `--resume` 温启动；SLOCK_SESSION_RESUME=0 可关）；
   * 冻结 PTY fallback 则是 runStore lastSessionId + restart-summary 注入。
   */
  private async autostartCrashedAgents(): Promise<void> {
    if (!this.autostartCandidates.length) return;
    console.log(
      `[Daemon] ${this.autostartCandidates.length} agent(s) were active before last crash/restart — ` +
        `skipping eager autostart (they will lazy-spawn with session resume on their next real message)`,
    );
  }

  /**
   * 接入 agent-manager 的 PtyOutputBus。
   *
   * 实际的 PTY 输出转发已经在 agent-runtime 内部按需订阅（每个新 run 自动挂订阅）。
   * 这里仅做接入检查：确认 bus 已就绪、记录已建立的订阅者数。
   * 通过 `SLOCK_VERBOSE_PTY=0` 可关闭本日志。
   */
  private wireAgentOutput(): void {
    if (!loadDaemonEnv().logPtyBus) return;
    const manager = this.runtime.__getAgentManager();
    const bus = manager.getOutputBus();
    console.log(`[Daemon] PTY output bus ready (type=${typeof bus.subscribe})`);
  }

  // 启动预检：本机 claude CLI 是否可用 + P0-4 本地登录态/secret store 检查。
  // 缺失/未登录不阻断启动（daemon 仍连服务器），但打印清晰指引，避免用户在 agent 被 @ 时才遇到静默失败。
  private checkClaude(): void {
    const { available, version } = probeClaude();
    if (!available) {
      console.warn(
        [
          "",
          "──────────────────────────────────────────────",
          "[Daemon] ⚠️  未检测到本机 Claude CLI",
          "  daemon 会照常连上服务器，但 Agent 被 @ 时无法响应。",
          "  请先安装并登录 Claude Code：",
          "    1. 安装： npm install -g @anthropic-ai/claude-code",
          "    2. 登录： claude  （首次运行按提示完成登录）",
          "    3. 验证： claude --version",
          "  完成后重启本 daemon 即可。",
          "──────────────────────────────────────────────",
          "",
        ].join("\n"),
      );
      return;
    }

    const secretSummary = inspectClaudeSecretStore();
    const auth = probeClaudeAuth();
    const secretHint = secretSummary.configured
      ? `；本机 secret store 已配置桶 ${secretSummary.buckets.join(", ")}（键：${secretSummary.authKeys.join(", ")}）`
      : "";

    if (auth.checked && auth.loggedIn) {
      console.log(
        `[Daemon] ✅ 已检测到本机 Claude CLI（${version}），本地鉴权就绪` +
          `（method=${auth.authMethod ?? "unknown"}, provider=${auth.apiProvider ?? "unknown"}${secretHint}；` +
          `注：仅校验本地配置，不探测远端 API 有效性）`,
      );
      return;
    }

    if (secretSummary.configured) {
      console.log(`[Daemon] ✅ 已检测到本机 Claude CLI（${version}）${secretHint}（共享默认态未登录，将按桶注入凭据）`);
      return;
    }

    if (auth.checked && !auth.loggedIn) {
      console.warn(
        [
          "",
          "──────────────────────────────────────────────",
          `[Daemon] ⚠️  已检测到本机 Claude CLI（${version}），但未检测到有效登录态`,
          "  daemon 会照常连上服务器，但 Claude Agent 被 @ 时将因未鉴权失败。",
          "  任选其一完成鉴权：",
          "    方式 1（本机 OAuth 登录）： claude auth login",
          "    方式 2（本机 secret store，不经 env 透传）：",
          "      slock runtime secret set claude ANTHROPIC_API_KEY --value <key>",
          "      （单 agent 独立凭据可用桶名 claude:<agentName>）",
          "──────────────────────────────────────────────",
          "",
        ].join("\n"),
      );
      return;
    }

    console.log(
      `[Daemon] ✅ 已检测到本机 Claude CLI（${version}），本地鉴权探测跳过（${auth.error ?? "unsupported"}）`,
    );
  }

  private async setupSlockWrapper() {
    await setupSlockWrapper(this.agentId, this.serverUrl);
  }

  /** daemon→server 出站消息唯一出口：OPEN 检查 + 线协议类型（S2.3，shared WsFromDaemonMessage） */
  private sendWs(ev: WsFromDaemonMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(ev));
  }

  private connect(): void {
    const url = new URL("/ws", this.config.serverUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    this.ws = new WebSocket(url.toString(), {
      headers: { Authorization: `Bearer ${this.config.apiKey}` },
    });
    this.ws.on("open", () => {
      console.log("[Daemon] Connected to server");
      this.reconnectDelay = 1000;
      const entrypoints = probeBridgeEntrypoints();
      this.sendWs(
        buildReadyPayload(
          undefined,
          { machineUuid: this.machineUuid, serverName: this.serverName },
          // P1.5：ready 的 probe 摘要同样带运行诊断（上次会话遗留的错误
          // 不该等第一次 dispatch/refresh 才浮出水面）。
          entrypoints ? attachDiagnostics(entrypoints, this.diagnostics) : undefined,
        ),
      );
      // P1.4：重连后补发 pending interrupt 快照——onChange 只推增量事件，
      // 断线期间的变更靠这次全量对齐（与 ready 的 entrypoints 同纪律）。
      if (loadDaemonEnv().experimentalBridgeRuntimes) this.sendInterruptsState();
    });
    this.ws.on("message", (data) => {
      try {
        const parsed: unknown = JSON.parse(data.toString());
        void this.handleMessage(parsed);
      } catch (err) {
        console.error("[Daemon] WS message parse/handle error:", errMessage(err));
      }
    });
    this.ws.on("close", (code, reason) => {
      // 4001 = 服务端鉴权拒绝（机器令牌无效/被吊销/--server 与 token scope 不符）。
      // 无限重连无意义，直接退出并提示。
      if (code === 4001) {
        console.error(
          [
            "",
            "──────────────────────────────────────────────",
            "[Daemon] ❌ 鉴权失败：机器令牌无效、已被吊销，或 --server 与令牌所属 server 不符。",
            `  服务端关闭原因：${reason?.toString() || "unauthorized"}`,
            `  本次声明：--server ${this.serverName ?? "(未携带)"}`,
            "  daemon 不会重连。请核对 --server 参数，或在网页端",
            "  为目标 server 重新生成机器令牌后用新的 --api-key 重启。",
            "──────────────────────────────────────────────",
            "",
          ].join("\n"),
        );
        this.authFailed = true;
        void this.stop();
        process.exitCode = 1;
        return;
      }
      console.log("[Daemon] Disconnected, reconnecting...");
      this.scheduleReconnect();
    });
    this.ws.on("error", (err) => console.error("[Daemon] WebSocket error:", err.message));
  }

  private scheduleReconnect(): void {
    if (this.authFailed) return; // 鉴权失败后不再重连
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, 30000);
      this.connect();
    }, this.reconnectDelay);
  }

  private async handleMessage(raw: unknown): Promise<void> {
    const msg = parseWsToDaemonMessage(raw);
    if (!msg) return;
    await dispatchDaemonMessage(this.handlerCtx(), msg);
  }

  private handlerCtx(): HandlerContext {
    return {
      runtime: this.runtime,
      sendWs: (ev) => this.sendWs(ev),
      agentId: this.agentId,
      terminalWatchers: this.terminalWatchers,
      terminalLastFrame: this.terminalLastFrame,
      terminalObsUnsubs: this.terminalObsUnsubs,
    };
  }

  async stop(): Promise<void> {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.statusReporter) {
      clearInterval(this.statusReporter);
      this.statusReporter = null;
    }
    this.entrypointRefresher?.stop();
    this.entrypointRefresher = null;
    this.diagnosticsUnsub?.();
    this.diagnosticsUnsub = null;
    for (const timer of this.terminalWatchers.values()) clearInterval(timer);
    this.terminalWatchers.clear();
    this.terminalLastFrame.clear();
    for (const unsub of this.terminalObsUnsubs.values()) unsub();
    this.terminalObsUnsubs.clear();
    // 优雅停止也写「计划内重启」标记：用户主动停掉 daemon 后下次启动，
    // 同样不该把停掉的 agent 当崩溃恢复自动拉起。
    try {
      mkdirPrivateSync(slockDir());
      writeFileSync(join(slockDir(), "planned-restart"), String(Date.now()));
    } catch {
      /* best-effort */
    }
    // P1.24：退出前补投一轮成本（3s 兜底，失败不阻塞退出——账本仍在本地，
    // 下次启动按绝对值同步自然补齐）
    if (this.costReporter) {
      try {
        await Promise.race([
          this.costReporter.stop(),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 3000);
            if (typeof t.unref === "function") t.unref();
          }),
        ]);
      } catch {
        /* 补投失败不阻塞退出 */
      }
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.runtime.stopAll();
    console.log("[Daemon] Stopped");
  }
}
