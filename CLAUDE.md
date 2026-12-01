# Slock Daemon — 仓库工作指南

## 项目定位

AI-native team collaboration platform. The daemon (`packages/daemon/`) is a local Node.js
process that connects to the Slock server via WebSocket, spawns agent runtime processes
(Claude Code by default; LangChain/LangGraph 等经 SARP/1 bridge worker), and routes
messages between them.

## 当前状态（2026-09-19 核查）

**已非早期单体**：`packages/daemon/src/` 92 个源文件（含 cli/ handlers/ drivers/ mcp/）+ `test/` 47 个测试文件。
2026-07-15 路线图（26 项）与 2026-08-18 计划（A1/A2/B1/C1/B2/C2 等）**已全部落地**
（存档：`.claude/goal-progress.json`，currentTask = ALL-DONE）。

核心架构事实：

- **headless 为默认**（2026-08-18 起）：`drivers/persistent-claude.ts` 常驻进程 +
  `-p --input-format/--output-format stream-json`（P2-10：显式 `-p`、全新会话确定性 `--session-id <uuid>`、
  可选 `SLOCK_REPLAY_USER_MESSAGES=1` `--replay-user-messages`、Windows `.exe` 优先），`result` 事件 = 精确回合边界，
  回合级 Promise + 沉默超时（300s，P1-7 工具开洞期间自动放宽至 `SLOCK_PERSISTENT_TOOL_MS` 默认 30min；
  `SLOCK_STARTUP_TIMEOUT_MS` 默认 15s；活跃后台任务跳过空闲回收）。`SLOCK_ONESHOT_CLAUDE=1` 退到 one-shot。
  P1-9（2026-12-01）：`claude-slash-commands.ts` 支持 DM/频道 `@agent /compact` `/clear` 及白名单命令
  （`SLOCK_CLAUDE_SLASH_COMMANDS` 默认 `compact,clear`；`/clear` 同步 `agentSessionStore.forget`）。
  P1-6（2026-12-01）：`--model` 支持 `sonnet[1m]` 等别名与 Bedrock/Vertex 模型 ID，支持 `SLOCK_AGENT_FALLBACK_MODEL`（`--fallback-model`）。
  P1-5（2026-12-01）：支持多模态 `content` 块数组——`claude-attachments.ts` 将 jpeg/png/gif/webp
  图片附件（≤3.75 MB、单回合 ≤5 张）转 base64 `image` block 随 stdin 直传，非图片/超限/one-shot
  附件下载至 `<workspace>/inbox/` 并附本地路径（严格同源 + `redirect: "error"` 防 SSRF；`SLOCK_MULTIMODAL_ATTACHMENTS=0` 可关）。
- **PTY 是冻结保留的兜底**（2026-08-20 Step 3）：`SLOCK_USE_PTY=1` 启用（调试/回退用），
  启用时启动日志打 legacy 警告；代码❄️冻结不删（headless 未过长期验证），
  删除评估 2026-09 底，见 tracker Step 3。
- **A1 派发队列**：`agent-dispatch-queue.ts` 串行派发 + 指数退避重试 + 死信上报 +
  15s 去重 + 忙碌合并。
- **安全**：scoped runtime token（server 侧 mint/吊销 + `agent-token-file.ts` 0600；
  本地 `agent-tokens.ts` 注册表已删——`issue()` 零调用，吊销全由 server 承担，2026-09-20 H1）、
  `--allowedTools` 白名单 fail-closed（`command-presets.ts`；P0-1 2026-11-04 + P0-2 2026-12-01：per-agent
  `runtime_profile.permissionMode` `whitelist|host|full` 三档齐全，`host` = 白名单 + `--permission-prompt-tool stdio`
  经 `PersistentClaude` control 协议走 Slock 机主实时审批卡（含 `AskUserQuestion`/Plan 模式，`SLOCK_APPROVAL_TIMEOUT_MS`
  默认 10min 超时自动 deny 且挂起期暂停沉默看门狗），`full` = `--permission-mode bypassPermissions`，三档常驻会话均支持
  `cancelTurn`（`control_request/interrupt` 不杀温进程）；owner-only PATCH + 审计 `agent.permission_mode.change`；
  whitelist/host 档自动并入用户 MCP 前缀 `claude-user-mcp.ts`；旋钮 `SLOCK_CLAUDE_PERMISSION_PROFILE` /
  `SLOCK_AGENT_DISALLOWED_TOOLS` / `SLOCK_AGENT_ALLOW_USER_MCP=0`）、env 白名单默认开启（A2 / P0.4；
  P0-4 2026-12-01：`agent-env-whitelist.ts` 新增 provider 与开发对等两组非敏感可选放行，`whitelist` 默认关、
  `host`/`full` 默认开，`SLOCK_ENV_ALLOW_PROVIDER=1|0` / `SLOCK_ENV_ALLOW_DEV_PARITY=1|0` 可显式覆写，
  `*_KEY`/`_TOKEN`/`_SECRET`/`_PASSWORD`/`AUTHTOKEN`/`AUTH_CONFIG`/`CREDENTIAL` 仍严拒；
  Claude provider 凭据/路由覆盖复用本机 `runtime-secrets.json`（`claude-provider-env.ts`，桶 `claude` 与
  `claude:<agentName>`，`slock runtime secret set/unset/list` 管理，只进子进程内存 env、绝不落 `.mcp.json` 或日志值）；
  启动预检 `daemon-core.ts:checkClaude` 升级接入 `probeClaudeAuth`（`claude auth status`）+ secret store 扫描；
  `SLOCK_ENV_INHERIT=1` 仍为排障回退）。
- **Claude spawn 注入（P0-3，2026-11-04）**：headless 不再往 cwd 写 `.mcp.json` / `.claude/settings.local.json`——
  MCP 经 `--mcp-config=<slockDir>/mcp/<agent>.json`、effort 经每 spawn `--effort`（`SLOCK_AGENT_EFFORT`
  low|medium|high|xhigh|max，默认 medium）；spawn 时 `cleanupLegacyWorkspaceClaudeFiles` 清专属工作区遗留文件
  （CLAUDE.md → `CLAUDE.md.pty-legacy`，不删）。per-agent `runtime_profile.projectDir` / `addDirs`（owner-only PATCH +
  审计 `agent.project_dir.change`，路径仅 owner 可见）→ cwd=项目 + `--add-dir=`（专属工作区随之 add-dir）；
  daemon 侧 `agent-project-dir.ts` 校验，无效回落专属工作区；不得在 slock 状态目录内/包含它（从仓库根跑 daemon
  时要把 `SLOCK_STATE_DIR` 指到项目外）。冻结 PTY 路径不认 projectDir，仍写旧文件。
- **状态机**：`agent-runtime-state.ts` 五态（uninit/idle/starting/working/stopped）。
- **观察**：stream-json 事件 → `agent-observation.ts` 观察帧 → WS 进 web 面板；
  tool_call 经 C1 进审计流。P1-8（2026-12-01）：`claude-stream.ts` 扩收 `tool_progress` /
  `rate_limit_event` 与 `init` 全字段/`permission_denials`/`compact_boundary`/`api_retry`/`hook_response`；
  `claude-init-snapshot.ts` 按 agent 落盘 `.slock/claude-init-snapshots/<agent>.json`；
  `SLOCK_FORWARD_SUBAGENT_TEXT=1` / `SLOCK_INCLUDE_HOOK_EVENTS=1` 按需开启子代理与 hook 观察旗标；
  headless 每回合 `turn.end` 经 `terminal-log.ts:appendHeadlessTurnLog` 脱敏落盘 `.slock/terminal-logs/<agent>.log`。
- **成本记账（D3，2026-08-20 Step 4；P0.5 2026-08-25）**：`agent-cost-tracker.ts` 按
  (agent, channel, UTC day) 累计；`result.total_cost_usd` 是会话累计，落库前做
  「本次 − 上次」差值（`createSessionCostDelta`）；`SLOCK_COST_BUDGET_USD` 超限 →
  A1 拒投 + 频道熔断消息；`slock cost show` 查近 7 天（P1.11：`--channel`/`--day`/`--thread`/`--group`；one-shot 记真实 USD，PTY 记零美元回合）。
- **Context Builder（D1，2026-08-21 Step 6）**：线程追问入队前拉该线程历史并截断注入；
  顶层 @ / DM / 巡检不注入。D2 本批仅 prompt 隔离 + `daemon-thread-sessions.json`
  （不拆 (agent, thread) 进程池）。
- **观察帧产品化（T4/D4，2026-08-21 Step 7）**：stream-json 帧聚合成人类可读进度；
  频道内一条 ⏳ 消息节流原地更新（结束删/改写）；顶栏 `agent:progress`；
  `SLOCK_CHANNEL_PROGRESS=0` 关频道进度。
- **Agent 回话通道**：`mcp/slock-mcp-server.ts`（agent 经 MCP 工具调 server API 发消息/
  派单/读历史），`mcp-bundle.ts` 随运行时注入。
- **多 runtime / SARP/1 bridge（2026-09-21 Phase 0~5 + 2026-10-13 WP1~WP12 全落地）**：
  daemon 派发层 provider 中立；Claude 只是默认 driver。**runtime 身份规范值为
  `bridge`**（manifest `runtime`、agent profile、worker `runtime_id` 都写它；
  `langchain`/`langgraph` 仅是输入别名，握手按归一值比对）。bridge runtime 走本机
  manifest（`.slock/runtimes.json`：command/args/cwd/secretEnv/secretRefs/model/
  promptProfile 策略）spawn 用户自有 worker 进程，stdin/stdout 跑
  `slock.agent-runtime` v1 JSONL 协议（initialize/runtime.ready/turn.\*/assistant.\*/
  tool.\*/usage/turn.interrupt/turn.end/turn.cancel/shutdown/runtime.stopped）。
  Python SDK 在 `bridges/python/slock_runtime/`——**推荐统一入口 `serve_agent`**
  （按对象类型自动分派 CompiledStateGraph / LangChain Runnable / 工厂；
  `serve_langchain`/`serve_langgraph` 为强制路径 stable 别名）+ MCP client +
  journal 幂等 + resume token 单次消耗 + `interrupt.options` 结构化审批 +
  `turn.cancel` 协作取消。实验开关：server `SLOCK_BRIDGE_RUNTIMES=1` +
  daemon `SLOCK_EXPERIMENTAL_BRIDGE_RUNTIMES=1`；实测手册与协议规范见设计文档索引。
  Phase 5 硬化：写工具幂等键 `<turnId>:<tool>:<seq>` + server 去重、token-only 记
  unmetered 不伪造 USD 0、crash-loop 熔断（`agent-runtime-crash-guard.ts`）、runtime
  身份含 manifest revision（LangGraph thread 命名空间
  `entrypoint:revision:model:conversationId`）、manifest 审计日志、
  进程树终止（`process-tree.ts`：POSIX pgid / Windows taskkill /T）、
  `sarp-conformance.ts` 合规 runner。

模块速查（`packages/daemon/src/`）：

| 分组 | 文件 |
|------|------|
| 入口 | `index.ts` / `cli.ts`（薄入口）+ `cli/*.ts`（按域） / `daemon-core.ts`（WS + auth）+ `handlers/*`（消息路由，P1.13：`inbound.ts` 归一化） / `config.ts`（P1.10：`SLOCK_*` 统一读取） |
| 协议类型 | `claude-stream.ts`（stream-json 联合） / `errors.ts`（`errMessage` + P1.14 `DispatchError` 可重试分类） |
| 运行时编排 | `agent-runtime.ts`（核心）+ `agent-runtime-dispatch.ts`（工厂）+ `agent-runtime-dispatch-{pty,headless,stream}.ts` + `-spawn/-exit/-state/-credentials/-turn-tracker/-terms-dialog.ts` |
| 驱动 | `drivers/persistent-claude.ts`（默认）/ `claude-print.ts`（one-shot）/ `drivers/probe.ts` / `claude-attachments.ts`（P1-5 多模态附件） |
| bridge runtime（SARP/1） | `agent-runtime-driver.ts`（driver/session 契约，`cancelTurn`）/ `agent-runtime-events.ts`（规范化事件）/ `drivers/jsonl-bridge-runtime.ts`（driver 工厂）/ `drivers/persistent-jsonl-worker.ts`（worker 会话）/ `agent-runtime-manifest.ts` + `runtime-manifest-manager.ts`（本机 manifest+probe+审计+CRUD）/ `agent-runtime-profile.ts`（profile 解析+promptProfile）/ `bridge-turn-prompt.ts`（平台/回合 prompt）/ `agent-runtime-interrupt-store.ts`（pending interrupt+resume token+options）/ `runtime-secret-store.ts`（secretRefs 取值）/ `runtime-probe-snapshot.ts` + `runtime-entrypoint-refresh.ts` + `runtime-diagnostics.ts`（probe 快照/刷新/诊断）/ `agent-conversation-id.ts`（稳定 conversationId）/ `agent-runtime-crash-guard.ts`（熔断）/ `process-tree.ts`（进程树杀）/ `sarp-conformance.ts`（合规 runner）/ `sarp-protocol.ts`（帧类型） |
| 队列与生命周期 | `agent-dispatch-queue.ts` / `live-run-registry.ts` / `agent-run-store.ts` / `agent-cost-tracker.ts`（D3） / `agent-context-builder.ts`（D1） / `agent-thread-sessions.ts`（D2） / `agent-progress.ts`（D4 进度条） / `idle-reclaimer.ts` / `supervisor.ts` |
| 安全 | `agent-token-file.ts` / `agent-env-whitelist.ts` / `claude-provider-env.ts`（P0-4） / `command-presets.ts` / `command-resolver.ts` / `auth.ts` / `redact.ts`（P1.15：`sk_agent_/sk_machine_` 出口脱敏） / `private-dir.ts`（P1.15：`.slock` 0700；H6：`slockDir()` 状态树根，可用 `SLOCK_STATE_DIR` 覆盖） |
| 启动与提示 | `agent-startup.ts` / `system-prompt.ts` / `setup-slock-wrapper.ts` / `restart-summary.ts` / `agent-mcp-config.ts` / `agent-workspace.ts` / `mcp-bundle.ts` + `mcp/`（slock-mcp-server / message-split / upload-payload） |
| PTY 兜底（❄️冻结保留） | `agent-manager.ts` / `agent-manager-support.ts` / `post-start-input-writer.ts` / `pty-output-bus.ts` / `terminal-state.ts` / `terminal-log.ts`* |
| 会话 | `agent-sessions.ts`（sessionId 捕获/恢复）/ `agent-session-store.ts`（A2：agent→sessionId 持久化，`--resume` 温启动）/ `agent-dir-name.ts` |
| 其他 | `client.ts` / `proxy.ts` / `exit-coordinator.ts` / `exit-handler.ts` / `output.ts` / `types/index.ts` |

\* `terminal-log.ts` 为共享文件（headless 的 `terminal:history` 也用它读落盘日志），不在冻结范围。
P0.7（2026-08-25）解耦：`agent-manager-lazy.ts` 把真实 PTY manager 推迟到首次 spawn 才动态
import（headless 全程不加载 node-pty）；`agent-runtime-spawn.ts` 已纯化为全冻结（`writeMcpConfig`
迁出到非冻结的 `agent-mcp-config.ts`，headless/PTY 共用）。

## 当前执行跟踪

**推进状态以 `docs/2026-08-20/02-daemon-evolution-tracker.md` 为准**（当前焦点 + 勾选清单）。
方案依据：`docs/2026-08-20/01-daemon-evolution-plan.md`（还债批 P0 + 扩建批 D1~D7）。

常用验证命令：

```
npx tsc --noEmit -p packages/daemon/tsconfig.json
pnpm vitest run          # packages/daemon 测试（47 文件 / 497 用例）
```

## 历史档案（已完结，勿再按此工作）

- **原 Goal Mode 协议已完结**：2026-07-15 启动的自主重构目标已全部完成
  （goal-progress.json：41 项 done / 0 pending / ALL-DONE）。原协议中的
  ScheduleWakeup/SendMessage 工作流不再适用。
- `docs/2026-07-15/01-current-state-inventory.md` 描述的是重构前单体时代，
  已被 2026-08-20 核查取代（文首有归档标注），仅作历史参照。

## 设计文档索引

近期（有效）：

| 文档 | 用途 |
|------|------|
| `docs/2026-12-01/01-p2-11-sdk-spike-and-p0-2-design.md` | **P2-11 Agent SDK vs 自研选型 Spike + 探针 #2~#8 实机闭环 + P0-2（control 协议 / host 审批 / AskUserQuestion / cancelTurn）设计与验收报告** |
| `docs/2026-10-29/01-claude-cli-parity-analysis.md` | **daemon ↔ Claude CLI 能力对齐分析：G1~G12 差距（白名单/control 协议/env/cwd/多模态等）+ P0~P2 优化方案 + whitelist/host/full profile 矩阵 + 实机探针清单**（原始取证 `_claude-cli-raw-findings.md`） |
| `docs/2026-10-27/01-bridge-runtime-内部开发者指南.md` | **bridge runtime（SARP/1）内部开发者指南：架构/协议生命周期/SDK API/manifest/排障全解 + 实机输出** |
| `docs/2026-10-23/01-daemon-global-install-distribution.md` | **daemon 全局安装与分发设计（raft 式 `irm|iex` + 全局 `slock`；S1 产物化 + S2 npm 全局装已落地，S3~S5 未动工）** |
| `docs/2026-10-13/01-bridge-runtime统一与自建agent改造方案.md` | **bridge runtime 统一（langchain/langgraph → `bridge`）+ 自建 agent 适配缺口修复（WP1~WP12，已落地）** |
| `docs/2026-09-20/01-daemon-claude-decoupling-audit.md` | Claude 耦合度审计（Phase 0 依据） |
| `docs/2026-09-20/02-daemon-langchain-langgraph-runtime-design.md` | **多 runtime 设计全书（Phase 0~5 已全部落地）** |
| `docs/2026-09-21/01-bridge-runtime-实机测试手册.md` | bridge runtime 实机测试操作手册（flag/manifest/验证路径/失败速查） |
| `docs/2026-09-21/02-sarp1-protocol.md` | **SARP/1 worker 协议规范**（conformance runner 判定依据） |
| `docs/2026-09-19/02-daemon-completion-report.md` | **daemon 完成情况盘点 + Agent 体验专项审计（下一批 A0~A6 依据）** |
| `docs/2026-09-19/_daemon-inventory-raw.md` | 上文的原始采集数据（清单/tsc/vitest/env/CLI/MCP/WS/git） |
| `docs/2026-08-23/01-member-profile-design.md` | 成员档案（Human/Agent 一等公民；P0 已落地） |
| `docs/2026-08-23/02-computer-onboarding-design.md.md` | Computer 一等公民（P0 已落地：一人一机 /computers） |
| `docs/2026-08-23/04-admin-agent-ia-split.md` | Admin Agent IA 拆分（Step A/B 已落地：创建在计算机，配置/巡检/删除在档案） |
| `docs/2026-08-23/05-agent-duty-design.md` | Agent 值班（duty on/off；意愿与进程分层；Step A+B 已落地） |
| `docs/2026-08-22/01-web-two-column-sidebar-design.md` | Web 侧栏两列化（rail + 可折叠 pane；图标进独立主区页） |
| `docs/2026-08-22/02-raft-ui-visual-alignment.md` | ~~Raft 视觉对齐~~ **已废弃**（不仿 Raft UI） |
| `docs/2026-08-21/01-d1-d2-context-session-design.md` | Step 6 D1/D2 设计（prompt 隔离，线程追问） |
| `docs/2026-08-21/02-t4-observation-product-design.md` | Step 7 T4/D4 观察帧产品化 |
| `docs/2026-08-20/01-daemon-evolution-plan.md` | daemon 演进方案（还债+扩建） |
| `docs/2026-08-20/02-daemon-evolution-tracker.md` | **执行跟踪（以此为准）** |
| `docs/2026-08-19/01-buzz-borrowing-todo.md` | 产品能力 backlog（T1~T8 + L1~L5） |
| `docs/2026-08-19/02-t2-agent-patrol-design.md` | T2 agent 巡检设计（已落地） |
| `docs/2026-08-19/03-t8-manager-triage-design.md` | T8 经理分诊设计 |
| `docs/2026-08-18/01-pty-keyboard-vs-structured-channels.md` | O13：PTY vs 结构化通道收敛对照 |
| `docs/2026-08-18/03-slock-modification-plan.md` | A1/A2/B1/C1 改造方案（已落地） |
| `docs/2026-08-16/02-buzz-vs-slock-optimization-plan.md` | O1~O20 工程优化（已落地） |

历史（参考价值，部分已被取代）：

| 文档 | 用途 |
|------|------|
| `docs/2026-07-15/02-architecture-decision-records.md` | 7 个架构决策（注意：ADR-001 PTY 决策已被 08-18 headless pivot 推翻） |
| `docs/2026-07-15/03-state-machine.md` | 状态机设计（已落地于 agent-runtime-state.ts） |
| `docs/2026-07-15/04-module-decomposition.md` | 模块拆分目标（已达成并演进） |
| `docs/2026-07-15/05-security-model.md` | Token 生命周期（已落地） |
| `docs/2026-07-15/06-priority-roadmap.md` | 5 Phase 路线图（已完成） |
| `docs/2026-07-15/07-pty-upgrade-plan.md` | PTY 升级计划（已被 headless pivot 取代） |

## 参考代码

### Hive 对应源文件（`D:\code\hive-main\src\server\`，2026-08-20 核实全部存在）

| 模块 | Hive 参考 | 行数 |
|------|-----------|------|
| Token | ~~`agent-tokens.ts`~~ | ~40（本地注册表已删：H1，2026-09-20；吊销走 server） |
| Live Run Registry | `live-run-registry.ts` | ~80 |
| Agent Runtime | `agent-runtime.ts` + `agent-runtime-contract.ts` | ~200 |
| Agent Manager (PTY) | `agent-manager.ts` | ~160 |
| Post-start writer | `post-start-input-writer.ts` | ~170 |
| Stdin dispatcher | `agent-stdin-dispatcher.ts` | ~190 |
| Startup instructions | `agent-startup-instructions.ts` | ~90 |
| Exit handler | `agent-run-exit-handler.ts` | ~45 |
| Command presets | `command-preset-defaults.ts` | ~80 |
| Command resolver | `agent-command-resolver.ts` | ~120 |
| Restart policy | `restart-policy.ts` | ~70 |
