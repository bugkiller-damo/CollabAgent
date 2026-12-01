# Daemon ↔ Claude CLI 能力对齐（parity）分析

> 日期：2026-10-29 · 依据：`docs/2026-10-29/_claude-cli-raw-findings.md`（原始取证，含 `claude --help` 2.1.274 全文）
> 范围：`packages/daemon`（headless 默认路径为主，one-shot 与冻结 PTY 作对照）
> 引用约定：无包名前缀的路径相对 `packages/daemon/src/`；`docs/…` 相对仓库根。
> 目标：**让 daemon 拉起的 agent 达到与直接运行 `claude` CLI 相同的效果**。
> 前提声明：现状是**有意拿 parity 换安全**（O12 工具白名单、A2/P0.4 env 白名单）。
> 「不受限」的准确含义 = agent 以**机主全部权限**运行、由频道成员的 Slock 消息驱动——
> 即「频道里的任何文本 → 机主机上任意代码执行」（prompt injection 直达 shell）。
> 因此本文的推荐不是翻转默认值，而是**机主可选的 per-agent parity profile**（见 §4/§5）。
>
> **2026-11-04：P0-1 已落地，见 §4 P0-1 与 §7**（whitelist 自动放行用户 MCP/Skill、
> `full` 档 bypassPermissions、server PATCH/审计、web 「权限档位」行）。
>
> **2026-11-04：G5/G7 快修 + P0-3 已落地，见 §4 P0-3 与 §7**（`--mcp-config`/`--add-dir`/
> `--effort` 旗标注入、遗留工作区清理、per-agent projectDir/addDirs + server/web 闭环）。
>
> **2026-12-01：全部 11/11 项 parity 路线图与 10/10 实机探针已全部落地闭环**，详见 `docs/2026-12-01/01-p2-11-sdk-spike-and-p0-2-design.md` 与本文 §4 / §7
> （P0-1~P0-4、P1-5~P1-9、P2-10~P2-11 全部完成并经真实 `claude.exe 2.1.325/2.1.333` 与真实 Postgres 实测验证；剩余已知边界如实记录在各节 §7）。

## 0. 结论摘要（TL;DR）

daemon 已经在「进程形态」上对齐了 CLI：常驻进程、stream-json I/O、`--resume` 温启动、
append（非替换）系统提示、MCP 回话通道、Task/WebFetch/WebSearch 工具放开。
**但与「直接在终端跑 claude」仍有四层真实差距**：① 工具面被 `--allowedTools`
收敛成白名单，白名单外（含用户自己的 MCP server、Skill、AskUserQuestion、后台
shell 工具）一律 permission_denied；② stdin/stdout 只用了一半的 stream-json
协议——无 control_request（不能打断、不能应答权限/提问）、输入帧纯文本（无图片）；
③ env 白名单剥掉了 provider 凭据与配置，agent 只能骑机主的 OAuth，无法独立配
API key / Bedrock / Vertex / relay；④ cwd 是 `.slock/workspaces/<agent>` 隔离
工作区，项目 CLAUDE.md/.claude/git 上下文全部缺席，且 daemon 往 cwd 里写
`.mcp.json`/`settings.local.json` 的注入方式挡住了「把 cwd 指向真实项目」这条路。

| 维度 | 评级 | 一句话 |
|---|---|---|
| 常驻会话 / 续接 | ✅ | 常驻进程 + `--resume` + 失败兜底已完整（persistent-claude.ts:166-181,254-256） |
| 工具权限 | ✅ | P0-1+P0-2：`whitelist`/`host`/`full` 三档齐全；`host` 档白名单外工具走 Slock 机主审批卡（command-presets.ts） |
| 用户 MCP servers | ⚠️ | `~/.claude.json` 用户/项目级自动放行；plugin server 从 init 学习、下次 spawn 起放行；前缀归一规则为推断（claude-user-mcp.ts） |
| Skills / 插件 | ⚠️ | `Skill` 工具已放行（2.1.274 实名为 Skill）；`--plugin-dir` 未用 |
| 交互工具（AskUserQuestion/Plan） | ✅（host/full） | P0-2：`host` 档 `--permission-prompt-tool stdio` 解锁 `AskUserQuestion`/`EnterPlanMode`/`ExitPlanMode`，经 Slock 审批面应答 |
| 打断（interrupt） | ✅ | P0-2：Claude 常驻会话实现 `cancelTurn`（`control_request/interrupt`），实测 ~74ms 停当前回合并保活温进程 |
| 多模态输入 | ✅ | P1-5：persistent stream-json 图片附件转 base64 `image` content block 直传；非图片/超限/one-shot 落盘 `<workspace>/inbox/` 并附本地路径（`claude-attachments.ts`） |
| 工作目录 / 项目上下文 | ✅（opt-in） | P0-3：per-agent projectDir + addDirs（owner 配置），cwd=项目、读项目 CLAUDE.md；默认仍专属工作区；冻结 PTY 不支持 |
| 鉴权 / provider | ✅（opt-in） | P0-4：本机 `runtime-secrets.json`（`claude` / `claude:<agent>` 桶）显式注入 API key/Bedrock/Vertex/relay；`host`/`full` 或 `SLOCK_ENV_ALLOW_*` 放行非敏感 provider 与开发对等 env；启动预检接入 `claude auth status` |
| effort / 模型 | ✅ | P0-3+P1-6：`--effort` 五值 + `--model` 支持 `[1m]`/Bedrock 别名 + `SLOCK_AGENT_FALLBACK_MODEL`（`--fallback-model`） |
| 长任务 | ✅ | P1-7：工具感知看门狗——`tool_use` 未闭合期间自动切 `SLOCK_PERSISTENT_TOOL_MS`（默认 30min），闭合回 300s；`SLOCK_STARTUP_TIMEOUT_MS` 入 config |
| 后台任务 | ✅ | P1-7：跟踪 `run_in_background`/`task_started`/`task_notification`/`TaskStop`，活跃后台任务跳过空闲回收（含 2h 防孤儿 TTL），完成事件进观察流 |
| slash 命令 / compact | ✅ | P1-9：支持 `@agent /compact` / `/clear` 及白名单自定义命令；`/compact` 裸行直达触发真实 `compact_boundary`，`/clear` 同步 `agentSessionStore.forget` 清空温进程（`claude-slash-commands.ts`） |
| 观察性 | ✅ | P1-8：init 全字段快照落盘 + 观察帧展示；`permission_denials`/`tool_progress`/`compact_boundary`/`api_retry`/`rate_limit_event`/`hook_response` 建模；headless 回合落盘 `terminal-log`（`claude-init-snapshot.ts`） |
| 子代理（Task） | ✅（opt-in） | Task 已放行；P1-8 补 `SLOCK_FORWARD_SUBAGENT_TEXT=1`（`--forward-subagent-text`）与 `SLOCK_INCLUDE_HOOK_EVENTS=1`（`--include-hook-events`）观察开关 |

## 1. 现状：接入链路全景

三条 spawn 路径：**headless persistent（默认）** → `drivers/persistent-claude.ts`；
**one-shot**（`SLOCK_ONESHOT_CLAUDE=1`）→ `claude-print.ts`；**PTY**（❄️冻结，
`SLOCK_USE_PTY=1`）→ `agent-runtime-spawn.ts` + `agent-manager.ts`（node-pty 键盘模拟）。

headless 完整 argv（`persistent-claude.ts:141-184`）：

```
claude --input-format stream-json --output-format stream-json --verbose
       --allowedTools=<config.ts:27 集合 或 SLOCK_AGENT_ALLOWED_TOOLS>
       [--model <runtime_profile.model，正则 ^[a-z0-9._-]+$/i>]
       [--resume <daemon-agent-sessions.json 里的 sessionId>]
       [--append-system-prompt-file .slock/sysprompt-<agent>.md]
```

- **cwd** = `.slock/workspaces/<safe-agent-name>/`（`agent-startup.ts:91-93`；`slockDir()` = `process.cwd()/.slock` 或 `SLOCK_STATE_DIR`，`private-dir.ts:11-14`）。
- **env** = `applyAgentEnv({SLOCK_AGENT_ID,SLOCK_AGENT_TOKEN_FILE,SLOCK_SERVER_URL})`（`agent-runtime-dispatch-headless.ts:312-316` + `persistent-claude.ts:185`）——默认白名单，见 G3。
- **stdin 帧** = `{"type":"user","message":{"role":"user","content":"<纯文本>"}}`（`persistent-claude.ts:405`）。
- **binary 解析**：`resolveClaudeBinary()`（`command-resolver.ts:120-136`）→ `probe.ts:6-34`（Windows 固定路径 + where/which）→ `.cmd` shim 解包出真 `.exe`（`command-resolver.ts:94-113`）；Windows 下裸名/`.cmd` 走 `shell:true` + 简易引号（`persistent-claude.ts:13-17,189-201`）。

**one-shot**（`SLOCK_ONESHOT_CLAUDE=1`，`claude-print.ts:25-69`）：`--print --output-format stream-json --verbose --allowedTools=… [--resume] [--model] [--append-system-prompt-file]`；prompt 经 stdin 传入（`:121-126`）；**120s 硬 kill**（`:73-77`）；每回合新进程，`--resume` 数据源是 `threadSessions`/`agentSessions`（`agent-runtime-dispatch-headless.ts:600-616`）。

**PTY**（❄️冻结，`SLOCK_USE_PTY=1`）：`node-pty spawn(resolvedClaudePath, [--allowedTools, --model?, --resume?], {cwd:workspace, env:buildPtyEnv(whitelist), name:"xterm-256color"})`（`agent-manager.ts:48-54`；`agent-runtime-spawn.ts:221-227,98-108`）；无 `--append-system-prompt-file`——系统提示写 `workspace/CLAUDE.md` + bootstrap 文本键盘注入（`agent-runtime-spawn.ts:384-415`）；回合边界靠 `❯` 提示符启发式（`agent-runtime-spawn.ts:286-321`）。

**回合内 daemon 注入的三层 prompt**（headless，spawn/回合两个粒度）：
① 系统提示文件 `.slock/sysprompt-<agent>.md`（`agent-startup.ts:75-88` → `--append-system-prompt-file`，spawn 时读一次）；
② 每回合 `<slock-reminder>` 尾 + `【本回合语境】` 行（`agent-runtime-dispatch.ts:626-631`；`agent-startup.ts:58-67`）；
③ 线程/频道历史信封（`agent-context-builder.ts`：线程 40 条/8k，顶层 8 条/2k）。
另有「MCP 配置 + token 文件 + 系统提示」**仅 spawn 时**写入（`agent-runtime-dispatch-headless.ts:285-374`）；token 24h TTL <1h 余量重 mint 覆写（`:160-166,290-292`）。

```
Slock 消息 → handlers/deliver.ts → A1 队列（分桶合并/去重/退避/死信，agent-dispatch-queue.ts）
  → dispatchHeadlessTurn（mint token→workspace→sysprompt→.mcp.json，仅 spawn 时）
  → PersistentClaude.stdin（user 帧，回合级 Promise）
  → claude 进程 stdout stream-json（行 parse → 收窄 4 型 → 沉默计时重置）
  → normalizer（claude-runtime.ts:43-117 → session/text/thinking/tool.start/tool.end/turn.end）
  → streamEventToFrames → 观察帧总线 → terminal:obs-frame / 频道进度条 / 成本差值落库
  → result 事件 = 回合边界 → idle / 回复守卫（代发 or 追问）
```

## 2. 已经做对的（与 CLI 等价的部分）

- **常驻温热进程**：`--input-format/--output-format stream-json`，回合串行、`result` 事件作精确回合边界，避免每条消息冷启动（`persistent-claude.ts:69-70,524-535`）。
- **`--resume` 温启动 + 失败兜底链**：宽限期（3s）早退 / 首事件 error → 清 id、回合回队、全新会话续送（`persistent-claude.ts:254-256,319-337,483-497`）；session_id 从 `system` 事件学回并持久化（`agent-runtime-dispatch-stream.ts:251-268`）。A0.2 真机验证 stream-json+resume+append 三件套并存可行。
- **系统提示 append 而非替换**：`--append-system-prompt-file`（`persistent-claude.ts:182-184`）——Claude Code 默认工程师提示原样保留，daemon 段是增量（这是与 CLI 同构的关键决定）。
- **MCP 回话通道**：`.mcp.json` 注入 slock MCP server（17 工具）+ `enableAllProjectMcpServers` 免信任弹窗（`agent-mcp-config.ts:34-60`）；token 走文件而非 env 明文。
- **主要工程工具已放行**：Bash/Task/WebFetch/WebSearch/NotebookEdit 在白名单内（`config.ts:27-28`，A7.4）。
- **用户 `~/.claude` 可见**：HOME/USERPROFILE/APPDATA 透传（`agent-env-whitelist.ts:25-53`）→ 用户 settings/CLAUDE.md/hooks/agents/skills/plugins/凭据全部加载（这是「继承」也是 G3/G4 的缠绕点）。
- **沉默超时设计正确**：按「无流事件」而非绝对时长判死，任意 JSON 行（含 `tool_progress` 心跳）续命（`persistent-claude.ts:429-455,470-477`，A7.6 实测）。
- **成本差值记账**：`total_cost_usd` 会话累计 → 本回合增量（`claude-runtime.ts:21-26`）；熔断三门。
- **崩溃/竞态硬化**：`procGen` 代次守卫（P0.1）、crash-loop 熔断（`agent-runtime-crash-guard.ts`）、单飞会话创建（`agent-runtime-dispatch-headless.ts:131-158`）。

## 3. 差距清单（现象 → 根因 → 对 parity 的影响）

> G 编号与 §4 的 P 编号一一对应修复对象。

### G1 · 工具白名单 = 权限闸门，「继承 ~/.claude」对工具是半张皮

- **现象/根因**：`--allowedTools=<15 项>`（`config.ts:27-28`；`command-presets.ts:23-25` 每 spawn 求值）。无 `--permission-mode`/host 应答 ⇒ 白名单外工具在 headless **约 8.7s 内返回 `system/permission_denied` + `is_error` tool_result**，回合不挂（report §A0.5，`docs/2026-09-19/02-daemon-completion-report.md:457`）。
- **不显眼的后果**：
  - (a) 用户 `~/.claude` 里的其它 MCP server **会被加载，但 `mcp__<name>__*` 全被拒**——白名单只有 `mcp__slock` 一条通配。用户装的 github/figma/postgres MCP 对 agent 形同虚设。
  - (b) Skills/plugins 文件可见；`Skill` 工具名 2.1.274 实机确认存在（init.tools，probe A），P0-1 已放行。
  - (c) **2.1.274 实名更正**（probe A init.tools 25 项实测）：`Task, Bash, CronCreate, CronDelete, CronList, DesignSync, Edit, EnterWorktree, ExitWorktree, Glob, Grep, ListAgents, NotebookEdit, Read, ReportFindings, ScheduleWakeup, SendMessage, Skill, TaskOutput, TaskStop, WaitForMcpServers, WebFetch, WebSearch, Workflow, Write`——**没有 `BashOutput`/`KillShell`**（后台 shell 工具实名为 `TaskOutput`/`TaskStop`，P0-1 已放行）；`LS`/`MultiEdit`/`TodoWrite`/`NotebookRead` 也不在 2.1.274 init.tools（白名单里保留它们只为兼容旧版 CLI）。`AskUserQuestion`/`ExitPlanMode` 确实不在 init.tools（交互通道仍缺，见 G9 条）。
  - (d) **`--disallowedTools` 与「不在白名单」机制不同**（probe D vs B 实测）：disallowed 把工具**从 init.tools 整个移除**，调用返回 `<tool_use_error>No such tool available: Write. Write is disabled for this session, in subagents as well as here.</tool_use_error>`，`result.permission_denials` 为空；而「不在 allowedTools」的工具仍在列表里、走 permission_denied + `permission_denials` 记录。
- **影响**：用户在 CLI 里「装了就能用」的一切扩展，agent 里全部失效。（P0-1 后：用户/项目级 MCP + plugin server + Skill/后台工具已放行；AskUserQuestion/Plan/打断仍缺。）

### G2 · 无 control 协议：不能打断、不能应答权限/提问、不能运行时改配置 —— ✅ P0-2 已解（2026-12-01）

- **已解**：`PersistentClaude` 已实现双向 `control_request`/`control_response`（`drivers/persistent-claude.ts`）：① 出向 `interrupt` 打通三档通用 `cancelTurn`（实测 ~74ms 停当前回合、温进程保活续接下一回合）；② `host` 档经 `--permission-prompt-tool stdio` 接入入向 `can_use_tool`（同时解锁 `AskUserQuestion`/`EnterPlanMode`/`ExitPlanMode`），在 `agent-runtime.ts` 以内存态 `liveInterrupts` 直写 stdin 解挂（避开 A1 队列死锁）并复用 Web `PendingInterruptBanner`；审批挂起期暂停 300s 沉默看门狗。
- **原根因**（历史保留）：此前 `PersistentClaude` 只写 user 帧、只认 stdout 事件，`cancelTurn` 恒 `"idle"`；单传 `--permission-prompts host` 在 2.1.325 实测不会发 `control_request`，必须配 `--permission-prompt-tool stdio`。
- **残留说明**：运行时 `set_model`/`set_permission_mode` 已在探针 #2c 验证可用但暂未接线（切档/切模型仍走 identity 变化换温进程）；one-shot 与冻结 PTY 不支持交互 control（`host` 在这两路降级回 `whitelist`）。

### G3 · env 白名单剥掉 provider 凭据与配置 ⇒ 只能骑机主 OAuth，无法独立 provider —— ✅ P0-4 已解（2026-12-01）

- **已解**：不放松默认 `whitelist` 安全基线，分两条显式通道解决：① **凭据与独立路由**复用本机 `runtime-secrets.json`（`claude-provider-env.ts`，桶 `claude` 共享默认 + `claude:<agentName>` 单 agent 覆盖，`slock runtime secret set|unset|list` 管理），严格限制在 `CLAUDE_PROVIDER_ALLOWED_KEYS` 白名单内，仅进 headless Claude spawn 内存 env（绝不落 `--mcp-config` 或日志值、绝不覆写 `SLOCK_*`）；② **非敏感 provider 组**（`ANTHROPIC_BASE_URL`/`ANTHROPIC_MODEL`/Bedrock/Vertex/`NODE_EXTRA_CA_CERTS`/非敏感 `CLAUDE_CODE_*`）与**开发对等组**（`SSH_AUTH_SOCK`/`GIT_SSH_COMMAND`/`PSModulePath`/`EDITOR`/非敏感 `DOCKER_*`/`NPM_CONFIG_*`/`KUBECONFIG`/`SSL_CERT_FILE` 等）在 `whitelist` 默认关闭、在 `host`/`full` 默认开启，并支持 `SLOCK_ENV_ALLOW_PROVIDER=1|0`、`SLOCK_ENV_ALLOW_DEV_PARITY=1|0` 显式覆写；所有前缀通配与 `SLOCK_ENV_EXTRA` 均经 `isUnsafeEnvName` 拦截 `SLOCK_*`/`*_KEY`/`*_TOKEN`/`*_SECRET`/`*_PASSWORD`/`*_AUTH`/`*AUTHTOKEN*`/`*AUTH_CONFIG*`/`*CREDENTIAL*`。
- **启动预检升级**：`drivers/probe.ts` 新增 `probeClaudeAuth()`（用与派发一致的白名单 env + 共享 `claude` 桶运行 `claude auth status`，5s 超时）；`daemon-core.ts:checkClaude()` 同步检查本机登录态与 `inspectClaudeSecretStore()`，并明确标注 `claude auth status` 为纯本地检查（不探测远端 API 401）。
- **残留说明**：凭据注入走子进程内存 env（Claude CLI 无凭据文件句柄参数）；冻结 PTY 路径不接入 `claude-provider-env.ts`。

### G4 · cwd 是隔离工作区：项目上下文全缺，且注入方式挡住了「指向真实项目」—— ✅ P0-3 已解（opt-in，2026-11-04）

- **更正（probe G/G2，2.1.274）**：allowed `Write`/`Edit` **不受** working-dir 限制——G2 无 `--add-dir` 时往 cwd 外 Write 仍成功；受 working-dir 限制的是**读侧**工具（Glob/Read 越界 → `permission_denied`，`decision_reason_type:"workingDir"`）。所以真实的 cwd 差距是**读上下文 + 项目 CLAUDE.md/.claude 不加载**，`--add-dir` 修的是读侧视野。
- **根因**（原判保留）：cwd 恒为 `.slock/workspaces/<agent>/`（`agent-startup.ts:91-93`）；无 `--add-dir` ⇒ 项目的 `CLAUDE.md`、`.claude/`（settings/commands/agents）、git 状态、源码树全部不进视野。
- **缠绕点**（已解）：daemon 曾往 cwd 写 `.mcp.json` + `.claude/settings.local.json`（`agent-mcp-config.ts:47-70`）注入 MCP/effort——P0-3 起 headless 改经 `--mcp-config`/`--effort` 旗标注入（`agent-runtime-dispatch-headless.ts:385-402`），cwd 里不再落 daemon 配置文件，「cwd 指向用户项目」不再污染仓库。
- **影响**：「频道 agent = 本机 claude」最实质的差距——现在 owner 可把 `projectDir` 指到真实项目（opt-in；未设 = 原沙盒语义不变）。

### G5 · 工作区 CLAUDE.md 陈旧冲突—— ✅ 已解（2026-11-04）

- **已解**：headless spawn 时把专属工作区 `CLAUDE.md` 改名为 `CLAUDE.md.pty-legacy`（冲突时 `.<Date.now()>` 时间戳后缀），不删内容——见 `cleanupLegacyWorkspaceClaudeFiles`（`agent-mcp-config.ts:117-194`，清理只对专属工作区跑，绝不碰 projectDir/addDirs）。`.pty-legacy` 非 `.md` 后缀，不会出现在工作区 web 文件列表（`isAllowedWorkspaceRel` 只放 `MEMORY.md`/`deliverables/**`）。
- **根因**（原判保留）：只有冻结 PTY 路径写 `workspace/CLAUDE.md`（`agent-runtime-spawn.ts:393`）；headless **从不写/刷新**。PTY 时代遗留的 CLAUDE.md 会被每个会话自动加载，与 `--append-system-prompt-file` 的实际内容冲突（report A0.4④，`docs/2026-09-19/02-daemon-completion-report.md:464`）。
- **残留说明**：冻结 PTY spawn 仍会经 `writeMcpConfig` 重建 CLAUDE.md/.mcp.json（无害，且 PTY 本就冻结）。

### G6 · 输入纯文本：图片/文件永远不会以真实形态到达模型 —— ✅ P1-5 已解（2026-12-01）

- **已解**：新增 `claude-attachments.ts` 并在 `agent-runtime-dispatch-headless.ts` / `drivers/claude-runtime.ts` / `drivers/persistent-claude.ts` 接通完整链路：① `PersistentClaude` stdin `content` 扩展为 `string | ClaudeContentBlock[]`（无图片时保持纯字符串 100% 向后兼容）；② persistent 模式下支持的图片（`image/jpeg`、`image/png`、`image/gif`、`image/webp`，单张原始字节 ≤ 3.75 MB、单回合 ≤ 5 张）由 daemon 进程内使用同源 `/api/attachments/<id>` + Bearer token 下载并转 base64 `image` block 直传模型（2.1.333 实机验证原样进入 `/v1/messages`）；③ 非图片、超内联上限/张数的图片、非支持图片格式及 one-shot 下的图片自动下载到 `<workspace>/inbox/<id>-<safeFilename>`（单文件上限 20 MiB，防路径穿越 + 防 SSRF `redirect: "error"`），并将本地路径追加到 prompt 供 `Read`/脚本直接读取；④ 下载失败/超限优雅降级为文本提示，绝不阻断回合，`SLOCK_MULTIMODAL_ATTACHMENTS=0` 可一键关闭。
- **原根因**（历史保留）：此前 stdin 帧只写纯字符串 `content`，附件仅折成 `[附件 i]` 文本摘要，`claude-runtime.ts` 忽略 `request.message.attachments`。
- **残留说明**：冻结 PTY 路径不接入；PDF 未做原生 Anthropic `document` block（当前走 `workspace/inbox/` + Claude `Read` 工具读取）。

### G7 · effort / 模型通道残缺且有一处潜在 bug —— ✅ 已解（effort 2026-11-04 / 模型 2026-12-01）

- **effort（已解）**：write-once bug 已修——headless **每 spawn 传 `--effort`**（persistent 与 one-shot 同路），`SLOCK_AGENT_EFFORT` 支持 `low|medium|high|xhigh|max` 全五值，旧 `effortLevel` 键由遗留清理摘除。
- **模型（已解，P1-6）**：`config.ts` 新增 `isValidClaudeModel`（正则 `/^[a-z0-9][a-z0-9._:/[\]-]{0,127}$/i`），支持 `sonnet[1m]` 等括号别名及 Bedrock/Vertex 模型 ID，仍严禁空白/shell 元字符与 `-` 开头；新增 `SLOCK_AGENT_FALLBACK_MODEL` 经 `--fallback-model` 接入 persistent 与 one-shot（与主模型相同时自动跳过）。

### G8 · 长任务边界：沉默看门狗 + one-shot 120s + 启动 15s —— ✅ P1-7 已解（2026-12-01）

- **已解**：① `PersistentClaude` 跟踪回合内未闭合 `tool_use` id 集合，开洞期间看门狗自动切换为 `SLOCK_PERSISTENT_TOOL_MS`（默认 30min，覆盖 relay 无心跳长命令），`tool_result` 闭合后即时恢复 `SLOCK_PERSISTENT_TURN_MS`（默认 300s）；② 启动保护 15s 接入 `SLOCK_STARTUP_TIMEOUT_MS`（收口 report §8.9i）。
- **残留说明**：one-shot 仍为 120s 绝对上限（仅排障模式，非默认）。

### G9 · 后台任务无生命周期跟踪 —— ✅ P1-7 已解（2026-12-01）

- **已解**：`PersistentClaude` 跟踪 `run_in_background: true` 的 `tool_use`、`system/task_started`、`system/task_notification`（含 `task_completed`/`task_stopped`）及 `TaskStop`，暴露 `hasActiveBackgroundTasks()`（含默认 2h 安全 TTL 防孤儿）；`idle-reclaimer.ts:reclaimIdleAgent` 在回收前检查并跳过有存活后台任务的会话（保留跟踪等待任务完成后再回收）；`claude-runtime.ts` 将后台启停事件规范化为 `progress` 观察帧（`result` 之后到达同样可见）。
- **实机确认（2.1.333）**：实测 `Bash(run_in_background:true)` 真实触发 `system:task_started` → `system:task_notification` + `system:background_tasks_changed`。

### G10 · slash 命令 / compact 无入口 —— ✅ P1-9 已解（2026-12-01）

- **已解**：新增 `claude-slash-commands.ts`（默认白名单 `["compact", "clear"]`，`SLOCK_CLAUDE_SLASH_COMMANDS` 可配置/设 `none` 关闭），支持 DM `/compact`/`/clear` 与频道 `@agent /compact`/`/clear`：① `/clear` 直接停掉温进程并调用 `agentSessionStore.forget(agentName)` + 清内存会话状态 + 发确认回复（零 LLM 消耗）；② `/compact` 及自定义白名单命令以独立 `kind: "slash"` 入队（不合并、不去重、不加 `REMINDER_TAIL`、不加角色语境行），裸命令行直达 `PersistentClaude` stdin，触发真实 `system/compact_boundary` 并规范化进观察流，完成后自动回复确认。
- **残留说明**：冻结 PTY 路径与 bridge runtime 不走该入口。

### G11 · 观察性：最有诊断价值的元数据全丢 —— ✅ P1-8 已解（2026-12-01）

- **已解**：① `claude-stream.ts` 扩展建模 `system/init` 诊断字段（`tools`/`mcp_servers`/`slash_commands`/`skills`/`agents`/`permissionMode`/`apiKeySource`/`cwd`/`claude_code_version`）、`compact_boundary`/`permission_denied`/`api_retry`/`hook_response`、`result.permission_denials`，以及 `tool_progress` 与 `rate_limit_event` 两个独立事件型；② 新增 `claude-init-snapshot.ts`，每次 init 原子落盘 `<slockDir()>/claude-init-snapshots/<agent>.json`（0600），且在 `session(init)` 观察帧呈现 `perm`/`tools`/`mcp`/`auth` 摘要；③ `result.permission_denials`、`permission_denied`、`api_retry`、`rate_limit_event`（非 allowed）与阻断类 `hook_response` 规范化为 `warning` → `error` 帧，`tool_progress` 与 `compact_boundary` 规范化为 `progress` → `system` 帧；④ `config.ts` / `persistent-claude.ts` 新增 `SLOCK_FORWARD_SUBAGENT_TEXT=1`（`--forward-subagent-text`）与 `SLOCK_INCLUDE_HOOK_EVENTS=1`（`--include-hook-events`）观察开关；⑤ `terminal-log.ts` 新增 `appendHeadlessTurnLog`，`agent-runtime-dispatch-stream.ts` 在每回合 `turn.end` 把脱敏渲染后的 headless 观察帧落盘 `.slock/terminal-logs/<agent>.log`（复通 `terminal:history` 重启后回放）。
- **残留说明**：Web 档案页尚未新增展示 `claude-init-snapshots/<agent>.json` 内容的专用 UI 卡片（当前数据已在 daemon 本地落盘且关键摘要直入观察面板与 `terminal:history`）。

### G12 · 协议健壮性：两处未文档化依赖 + Windows 引号脆弱点 —— ✅ P2-10 已解（2026-12-01）

- **已解**：① `PersistentClaude` 显式传 `-p` 对齐 CLI help 文档形态（2.1.325/2.1.333 实测常驻多回合完全兼容）；② 全新会话（无 `--resume`）由 daemon 确定性指派 `--session-id <uuid>`（2.1.333 实测 `init` 原样回显）；③ 新增 `SLOCK_REPLAY_USER_MESSAGES=1` 按需开启 `--replay-user-messages` 投递回执；④ Windows 侧 `command-resolver.ts` 与 `drivers/probe.ts` 优先解析原生 `.exe`/`.com` 再回退 `.cmd`/`.bat` 并配 `.cmd` shim 解包（新增 `command-resolver.test.ts` 锁定），最大限度避开 `shell: true`；⑤ P0-3 已将 MCP 注入改为 `--mcp-config=<file>` 文件参数。
- **残留说明**：`--append-system-prompt-file` 仍依赖 CLI 隐藏旗标（实测 2.1.333 稳定工作，未来若移除可切回内联或临时规则文件）。

## 4. 优化方案（按优先级）

> 原则：**默认白名单不变**；新增 per-agent `permissionProfile`（机主可控）承载 parity；
> 每项给 目标 / 改法 / 风险 / 验证方式。标注「待实机验证」处必须先做 §6 探针。

| 方案 | 修的差距 | 主要触及文件 |
|---|---|---|
| P0-1 权限档位 | G1、G2(半) | `agent-runtime-profile.ts`、`config.ts`、`command-presets.ts`、三处 spawn |
| P0-2 control 协议 | G2、G1(host 档)、部分 G9 | `persistent-claude.ts`、`agent-runtime-driver.ts`、`claude-runtime.ts`、interrupt store/handlers |
| P0-3 注入解耦+真项目 cwd | G4、G5、G7(写一次 bug) | `agent-mcp-config.ts`、`agent-runtime-dispatch-headless.ts`、`agent-startup.ts` |
| P0-4 provider env | G3 | `agent-env-whitelist.ts`、`runtime-secret-store.ts`、`daemon-core.ts` |
| P1-5 多模态 | G6 | `persistent-claude.ts`、`claude-runtime.ts`、`handlers/deliver.ts` |
| P1-6 effort/模型 | G7 | `config.ts`、`persistent-claude.ts`、`claude-print.ts` |
| P1-7 长/后台任务 | G8、G9 | `persistent-claude.ts`、`idle-reclaimer.ts`、`config.ts` |
| P1-8 观察性 | G11 | `claude-stream.ts`、`claude-runtime.ts`、`agent-observation.ts`、`terminal-log.ts` |
| P1-9 slash 命令 | G10 | `agent-runtime-dispatch.ts`、`agent-session-store.ts` |
| P2-10 协议硬化 | G12 | `persistent-claude.ts`、`command-resolver.ts`、`agent-sessions.ts` |
| P2-11 SDK 评估 | G2/G6 架构层 | （决策项，非代码） |

### P0-1 · per-agent 权限档位（whitelist / host / full） — ✅ 已落地（2026-11-04）

- **argv 各档**（`command-presets.ts:24-66`）：
  - `whitelist`（默认）：`--allowedTools=<默认集 + 用户 MCP 前缀>`（`getClaudePermissionArgs({mode,cwd})`）；
  - `full`：`--permission-mode bypassPermissions --allow-dangerously-skip-permissions`——probe C 实测 bypass 单旗已够，第二旗为双保险（probe E 验证无害，兼容无 `skipDangerousModePermissionPrompt` 的机器）；
  - `host`：回落 `whitelist` + 每进程 warn 一次（P0-2 未落地，`resolveClaudePermissionMode`）；
  - 所有档位追加可选 `--disallowedTools`。
- **旋钮**：`SLOCK_CLAUDE_PERMISSION_PROFILE`（daemon 默认档 whitelist|host|full）、`SLOCK_AGENT_DISALLOWED_TOOLS`、`SLOCK_AGENT_ALLOW_USER_MCP=0`（`config.ts`）。解析序：agent profile → env 默认 → whitelist。
- **identity**：whitelist 档 identity 逐字节不变（不重建会话）；full 档 `identity(runtime, model, "perm:full")`——切档换 warm process，`--resume` 继续原会话（`agent-runtime-profile.ts`）。
- **用户 MCP 自动放行**（`claude-user-mcp.ts`）：`~/.claude.json` 顶层 `mcpServers`（对象取键 / 数组取 `.name`）+ `projects[<cwd>]`（`\`→`/`、尾 `/`、大小写不敏感匹配）+ 学习缓存 `.slock/claude-mcp-servers.json`（init.mcp_servers 落缓存、cap 200）——plugin server 只从 init 学到，**下一次 spawn 起放行**；`slock` 排除；前缀归一 `[^A-Za-z0-9_-]→_` 为推断（probe E 模型列 `NONE`）。
- **server PATCH 契约**（`agents-public.ts`）：`permissionMode` — undefined 保留 / `null`|`""` 清除 / `whitelist`|`full` 设置；400 codes：`permission_mode_unsupported`（host）/`permission_mode_invalid`/`permission_mode_runtime`（非 claude 显式设档）；runtime 切非 claude 静默丢键；model-only PATCH 保留；生效变化记 `agent.permission_mode.change`（`{name, from, to}`，与 UPDATE 同事务，`appendEvent`）；`agent:start` config 携带；people profile 响应透出 `permissionMode`。
- **web**：「权限档位」行（`MemberProfileBody.vue` + `InlineAgentField.vue`）——仅 ownedByMe + claude；full 选项保存前 window.confirm 风险提示；host 显示禁用。
- **与用户敲定的取舍**：server 侧 owner-only 门（`requireOwnAgent`），无额外 daemon 侧确认 env；whitelist 档默认自动放行用户 MCP。
- **文件**：`config.ts`、`claude-user-mcp.ts`（新）、`command-presets.ts`、`agent-runtime-profile.ts`、`handlers/inbound.ts`、`handlers/agent.ts`、`agent-runtime.ts`、`agent-runtime-driver.ts`、`drivers/claude-runtime.ts`、`agent-runtime-dispatch-headless.ts`、`drivers/persistent-claude.ts`（+init 观察 `observeInit`）、`claude-print.ts`、`agents-public.ts`、`people.ts`、shared `index.ts`、`InlineAgentField.vue`、`MemberProfileBody.vue`。
- **已知限制**：plugin MCP server 需第二次 spawn 才放行（init 学习滞后一拍）；前缀归一规则未实证；**冻结 PTY 路径忽略档位**（`getClaudePermissionArgs()` 零参恒 whitelist）；host 档需 P0-2；full 档不改 env 白名单（P0-4 未做），provider/dev env 缺口依旧。

### P0-2 · 实现 stream-json control 协议（interrupt / can_use_tool / AskUserQuestion） — ✅ 已落地（2026-12-01）

- **argv 与档位解锁**（`command-presets.ts`、`agent-runtime-profile.ts`）：
  - `resolveClaudePermissionMode` 正式放开 `"host"`，`identity` 追加 `"perm:host"`（与 `whitelist`/`full` 互切自动换温进程）；
  - `host` 档输出 `--allowedTools=<默认集+用户 MCP>` + **`--permission-prompt-tool stdio`**（2.1.325 实测：单传 `--permission-prompts host` 不会吐 `control_request`；加 `--permission-prompt-tool stdio` 同时解锁 `AskUserQuestion`/`EnterPlanMode`/`ExitPlanMode`）；one-shot 传 `stdioControl: false` 降级回 `whitelist` 并打 warn。
- **`PersistentClaude` control 通道**（`drivers/persistent-claude.ts`）：
  - 入向拦截 `control_request(subtype:"can_use_tool")`：非 `host` 档或无回调时立即自动回 `deny`（fail-closed 防挂死）；`host` 档挂入 `pendingControls`，**暂停 300s 沉默看门狗**，改挂单条审批超时（`SLOCK_APPROVAL_TIMEOUT_MS`，默认 10min，超时自动回 `deny` 解挂而不杀进程）；
  - `resolveControl` / `dismissControls`：写 `control_response` 至 stdin，清空挂起项后自动恢复沉默看门狗；
  - `cancelTurn`（三档常驻通用）：写 `control_request(subtype:"interrupt")`（同回合幂等）并清理挂起审批；CLI 返回 `result(error_during_execution)` 时标记 `turnCancelled: true` 使 `claude-runtime.ts` 归一化为 `status: "cancelled"`（不触发回复守卫或 A1 重试），温进程保留可接后续回合；5s 宽限超时兜底杀进程并抛非重试 `DispatchError("agent-stopped")`。
- **防死锁审批分流与 `AskUserQuestion` 映射**（`drivers/claude-runtime.ts`、`agent-runtime.ts`、`daemon-core.ts`、`handlers/index.ts`）：
  - `formatClaudeControlPrompt` / `mapSarpDecisionToClaudeControl`：常规工具映射为 `["approve", "reject"]`；`AskUserQuestion` 展示问题与编号选项、声明 `["respond", "reject"]`，支持输入序号（`"1"`/`"2"`）匹配选项 label 或自由文本合成 `updatedInput.answers`；
  - `agent-runtime.ts` 维护纯内存 `liveInterrupts`（进程死即随 `tearDownAgentProcess` 清理，不落盘防孤儿）；`resolveInterrupt` / `dismissInterrupt` 命中活跃 Claude 审批时**直调 `session.resolveLiveInterrupt` 写 stdin**，绝不走 `dispatchToAgent` 入队（避免与 in-flight 回合死锁）；仅机主可通过 server `resolveInterruptTarget` 校验操作审批卡。
- **server & web 闭环**：
  - `agents-public.ts` 移除 `permission_mode_unsupported`，`PATCH { permissionMode: "host" }` 存续并记 `agent.permission_mode.change` 同事务审计；
  - `AgentOverviewTab.vue` 启用「人工审批（推荐：白名单外弹审批卡）」选项；`PendingInterruptBanner.vue` 补充 Claude 实时审批提示文案；`agent-turn-cancel.ts` 对 working 态自有 Claude agent 开放「停止当前回合」按钮。
- **已知限制**：one-shot 与冻结 PTY 降级为 `whitelist`；`AskUserQuestion` 在 Web 端通过输入序号或文本作答（未做独立单选/多选组件）；`edit` 修改工具入参 UI 仍留后续。

### P0-3 · daemon 注入配置与 cwd 解耦 → 允许真实项目 cwd —— ✅ 已落地（2026-11-04）

- **argv（persistent + one-shot 同路，`persistent-claude.ts:194-198` / `claude-print.ts:56-59`）**：
  - `--mcp-config=<slockDir>/mcp/<safe-agent-name>.json`——由 `writeAgentMcpConfigFile`（`agent-mcp-config.ts:80-105`）写入，`mkdirPrivateSync` + `0600`，内容仍是 `{mcpServers:{slock:{...}}}`、token 只含文件路径不含明文。
  - 每个附加目录一个 `--add-dir=<dir>`——projectDir 生效时**专属工作区排在首位**（MEMORY.md/deliverables/token 文件仍需可达），随后是 resolved addDirs。
  - `--effort <v>` 每 spawn 都传（G7，见上）。
  - variadic 旗标统一 `=` 形式（G12 加固）。
- **不需要 `--settings`**：probe F 证实 `--mcp-config` 加载的 server 是 `source:"dynamic"`、`status:"connected"`、**无信任提示**——`enableAllProjectMcpServers` 等价物不必要；effort 走旗标。**不加 `--strict-mcp-config`**（用户 MCP 保持加载 = parity）。项目自己的 `.mcp.json` 遵循用户既有 approvals（不强制信任）——**未实机验证**。
- **遗留清理（G5，`cleanupLegacyWorkspaceClaudeFiles`，`agent-mcp-config.ts:117-194`）**：只在 headless claude spawn（`needsSpawn`）时对 `agentWorkspacePath` 执行，**绝不对 projectDir/addDirs**——
  - `CLAUDE.md` → 改名 `CLAUDE.md.pty-legacy`（冲突 +`.<ts>`），不删内容；
  - `.mcp.json`：`mcpServers` 仅 `slock` → 整删；slock + 其它 → 只摘 `slock` 重写；无 slock / 不可解析 → 原样保留 + warn（review 修复：此时 `enableAllProjectMcpServers` **不摘**）；
  - `.claude/settings.local.json`：摘 `effortLevel`；`.mcp.json` 已无时顺带摘 `enableAllProjectMcpServers`；摘空 → 删文件（目录留着）。
  - 冻结 PTY spawn 仍会经 `writeMcpConfig` 重建这些文件（无害——PTY 冻结保留）。
- **projectDir/addDirs（daemon 侧校验，`agent-project-dir.ts`）**：绝对路径、无 NUL/换行/引号、存在且是目录、非文件系统根、realpath 归一、不得在 slockDir() 内/等于/包含 slockDir（`path.relative` 判别，win32 大小写不敏感——review 修复的 startsWith bug）；addDirs 去重、滤掉与 cwd 相同项、cap 10。**无效 projectDir → 回落专属工作区 + daemon warn 日志**（回落是产品语义，不报错）。实操注意：daemon 从仓库根运行时其状态目录是 `<repo>/.slock`——**该仓库本身不能作 projectDir**，要用请把 `SLOCK_STATE_DIR` 指到项目外。
- **identity/会话**：无目录设置时 identity 与旧值逐字节一致（不重建会话）；设了 projectDir/addDirs 追加 `proj:<dir>` / `add:<sorted|>` 段（排在 `perm:full` 后，`agent-runtime-profile.ts:138-155`）。identity 变化 → `invalidateOnIdentityChange`（`agent-runtime.ts:557-567`）已含 `agentSessionStore.forget(name)`——Claude 会话按 cwd 分桶，跨 cwd `--resume` 必失败，旧 id 必须丢（这不是新增代码，是既有路径已覆盖）。
- **系统提示项目模式**（`system-prompt.ts:64-71,82-84,99-101,118-120,139-156`）：`dirs.projectDir` 生效时切项目叙述——cwd 是用户项目（遵循项目自身 CLAUDE.md/约定）、持久工作区是绝对路径 `workspacePath`（MEMORY.md/`deliverables/` 恒绝对路径）；不传 dirs 时输出与旧版**逐字节一致**（测试锁定）。
- **server PATCH（`agents-public.ts`）**：`projectDir`（string|null|""）、`addDirs`（string[]|null|[]）；只校形状（POSIX `/`、Windows 盘符、UNC、≤1024、无 NUL/换行/引号）→ `project_dir_invalid`；显式非空值设到非 claude → `project_dir_runtime`；runtime 切到非 claude 静默丢键；与 permissionMode 共用 preserve 逻辑（无关 PATCH 全保留）；审计 `agent.project_dir.change` `{name, from:{projectDir,addDirs}, to:{...}}` 与 UPDATE **同事务**（permission_mode 变化共用同一 tx，各一条事件）；agent:start config 携带两键。**隐私**：路径是机主隐私——GET /agents 对非属主行摘键（daemon 用 `mine=1` 不受影响）；people 档案仅 `ownedByMe` 透出（`people.ts:502-503`）。
- **web**（`MemberProfileBody.vue` / `InlineAgentField.vue`）：仅自己的 claude agent 显示「项目目录」（空=专属工作区默认，清空→null）与「附加目录」（逗号/换行分隔 → `string[]`，空→null）；`toPatchValue` 通用 prop 做草稿→非字符串值转换。
- **review 捕获并修复的 bug**：① win32 下 startsWith 判别不出 slockDir containment（realpath 返回反斜杠）→ `path.relative` 判别；② `.mcp.json` 无 slock 时误摘 `enableAllProjectMcpServers`；③ web `addDirs` saved 回调存原始字符串致 `join` TypeError → 共用 `parseAddDirsDraft`。
- **已知限制**：冻结 PTY 忽略 projectDir（不接线）；无效路径只在 daemon 日志有 warn（web 无反馈）；多 agent 同 projectDir 可并发改文件（无锁）；deliverables/MEMORY.md 恒在专属工作区（不随项目）；项目 `.mcp.json` 信任行为未实机验证；隐私无第二用户测试（infra 不支持，owner 闸是两个一行条件）。

### P0-4 · provider / 鉴权 env 的显式通道 — ✅ 已落地（2026-12-01）

- **两套非敏感可选 env 组**（`agent-env-whitelist.ts`、`config.ts`）：
  - **provider 组**：`ANTHROPIC_BASE_URL`、`ANTHROPIC_MODEL`、`ANTHROPIC_SMALL_FAST_MODEL`、`ANTHROPIC_DEFAULT_*_MODEL`、`ANTHROPIC_REASONING_MODEL`、`ANTHROPIC_VERTEX_PROJECT_ID`、`ANTHROPIC_FOUNDRY_*`、`CLAUDE_CODE_USE_BEDROCK`/`VERTEX`/`FOUNDRY`、`AWS_REGION`/`AWS_DEFAULT_REGION`/`AWS_PROFILE`、`CLOUD_ML_REGION`、`NODE_EXTRA_CA_CERTS` 及非敏感 `CLAUDE_CODE_*`/`VERTEX_REGION_CLAUDE_*`（`ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_CUSTOM_HEADERS`/`CLAUDE_CODE_OAUTH_TOKEN` 绝不隐式透传）；
  - **开发对等组**：`SSH_AUTH_SOCK`、`GIT_SSH_COMMAND`、`PSModulePath`、`EDITOR`/`VISUAL`、`KUBECONFIG`、`SSL_CERT_FILE`/`SSL_CERT_DIR`/`REQUESTS_CA_BUNDLE`/`CURL_CA_BUNDLE`、`NODE_OPTIONS`、`COLORTERM` 及非敏感 `DOCKER_*`/`NPM_CONFIG_*`（`DOCKER_AUTH_CONFIG`/`NPM_CONFIG__AUTHTOKEN` 等经 `isUnsafeEnvName` 拦截）；
  - **开关与默认策略**（`resolveClaudeEnvOptions`）：`whitelist` 默认两组全关（安全基线 100% 不变），`host`/`full` 默认两组全开；`SLOCK_ENV_ALLOW_PROVIDER=1|0` 与 `SLOCK_ENV_ALLOW_DEV_PARITY=1|0` 可显式覆写（`PersistentClaude` 与 `claudePrint` 均已接线）。
- **本机 secret store 显式凭据通道**（`claude-provider-env.ts`、`agent-runtime-dispatch-headless.ts`、`cli/runtime.ts`）：
  - 复用 `<slockDir()>/runtime-secrets.json`（0600，已有 `slock runtime secret set|unset|list` 命令），支持共享默认桶 `claude` 与单 agent 覆盖桶 `claude:<agentName>`；
  - 仅放行显式白名单 `CLAUDE_PROVIDER_ALLOWED_KEYS`（Anthropic/Bedrock/Vertex/Foundry 凭据与路由键），忽略 `SLOCK_*` 及任意未登记键并仅记脱敏键名；
  - 在 headless Claude spawn 时合并进内存 `env`（`SLOCK_*` 后合并防覆写；bridge runtime 不读取 Claude 桶；绝不落 `--mcp-config` 或日志明文值）。
- **启动登录态预检**（`drivers/probe.ts`、`daemon-core.ts`）：
  - 新增 `probeClaudeAuth()`（用白名单 env + 共享 `claude` 桶调 `claude auth status`，解析 JSON，5s 超时、不阻断启动）；
  - `checkClaude()` 同时汇总 `probeClaudeAuth()` 与 `inspectClaudeSecretStore()`，未登录时输出 `claude auth login` 与 `slock runtime secret set claude ANTHROPIC_API_KEY` 双路径指引，并如实注明 `claude auth status` 为纯本地检查（不校验远端 API 401）。

### P1-5 · 多模态输入 — ✅ 已落地（2026-12-01）

- **附件解析与安全边界**（`claude-attachments.ts`、`config.ts`）：
  - **图片内联**（persistent stream-json）：仅接受 `image/jpeg`、`image/png`、`image/gif`、`image/webp`（兼容 `image/jpg`），单张原始字节上限 `3.75 MB`（保证 base64 ≤ Anthropic 5 MB 上限），单回合最多 5 张；超出上限/张数或 one-shot 模式下自动降级落盘 `inbox/`；
  - **非图片落盘**：单文件上限 `20 MiB`（流式字节截断，不轻信元数据 `sizeBytes`），写入 `<workspace>/inbox/<id>-<safeFilename>`（剥离路径穿越/控制字符与 Windows 非法字符，校验落盘路径不越界），在 prompt 尾追加 `[本地附件已下载] ... → <absPath>`；
  - **防 SSRF 与凭据安全**：由 daemon 进程内使用机主 `apiKey`（`GET /api/attachments/:id` 仅支持 `sk_machine_*` 与用户鉴权，且与 `sk_agent_*` 解析到同一 `userId` ACL）拉取，**严格同源校验**（仅允许 `serverUrl` 同源 `/api/attachments/...`）+ `redirect: "error"` + 15s 单文件超时；单附件失败仅 warn + 降级提示，绝不阻断回合；新增 `SLOCK_MULTIMODAL_ATTACHMENTS=0` 关闭开关（默认开）。
- **协议与编排接线**（`agent-runtime-driver.ts`、`drivers/persistent-claude.ts`、`drivers/claude-runtime.ts`、`agent-runtime-dispatch-headless.ts`）：
  - `PersistentClaude.send` / `sendTurn` 扩展接受 `ClaudeUserContent = string | ClaudeContentBlock[]`；有 `imageBlocks` 时写出 `[...imageBlocks, { type: "text", text: prompt }]`，无图片时保持纯字符串向后兼容；
  - bridge runtime 不走此路径（继续经 SARP `turn.start.message.attachments` 自行消费）。

### P1-6 · effort / 模型参数完整化 — ✅ 全部落地（effort 2026-11-04 / 模型 2026-12-01）

- **effort（2026-11-04，并入 P0-3/G7）**：`--effort` 每 spawn 传入（全 5 值，默认 `medium`，`SLOCK_AGENT_EFFORT` 覆盖）；`settings.local.json` 写一次通道已废。
- **模型（2026-12-01）**：`config.ts` 新增 `isValidClaudeModel`（接受 `sonnet[1m]` 类括号别名与 Bedrock/Vertex `:`/`/`，禁 `-` 开头与 shell 元字符）和 `SLOCK_AGENT_FALLBACK_MODEL`；`persistent-claude.ts` 与 `claude-print.ts` 均接入 `--fallback-model`（与主模型相同时不重复传）。

### P1-7 · 长任务 / 后台任务生命周期 — ✅ 已落地（2026-12-01）

- **工具感知看门狗**（`config.ts`、`drivers/persistent-claude.ts`）：新增 `SLOCK_PERSISTENT_TOOL_MS`（默认 30min）；`PersistentClaude` 跟踪 `openToolUseIds`（`tool_use` 登记、`tool_result`/`result` 清除），存在未闭合工具时切换至长工具阈值，闭合后即时恢复 300s 常规看门狗。
- **启动超时入配置**（`config.ts`、`agent-runtime-dispatch-headless.ts`）：新增 `SLOCK_STARTUP_TIMEOUT_MS`（默认 15s）替换硬编码 15000ms。
- **后台任务跟踪与防回收**（`drivers/persistent-claude.ts`、`agent-runtime-driver.ts`、`idle-reclaimer.ts`、`drivers/claude-runtime.ts`、`claude-stream.ts`）：跟踪 `run_in_background:true` / `system/task_started` / `system/task_notification` / `TaskStop`，暴露 `hasActiveBackgroundTasks()`（含 2h 防孤儿 TTL）；`reclaimIdleAgent` 在有活跃后台任务时返回 `false` 跳过回收；`task_started`/`task_notification` 规范化为 `progress` 观察帧。

### P1-8 · 观察性补齐（parity 自检面） — ✅ 已落地（2026-12-01）

- **流事件建模与自检快照**（`claude-stream.ts`、`claude-init-snapshot.ts`、`agent-runtime-events.ts`、`drivers/claude-runtime.ts`、`agent-observation.ts`）：
  - `asClaudeStreamEvent` 扩收 `tool_progress` 与 `rate_limit_event`（未知类型仍返回 `null` 静默忽略，同时保持沉默看门狗在收窄前续命）；
  - `system(subtype:"init")` 提取并原子落盘 `<slockDir()>/claude-init-snapshots/<agent>.json`（含 `tools`/`mcpServers`/`slashCommands`/`skills`/`agents`/`permissionMode`/`apiKeySource`/`version`/`cwd`），并在 `session(init)` 观察帧透出 `perm`/`tools`/`mcp`/`auth` 摘要；
  - `result.permission_denials`、`system/permission_denied`、`system/api_retry`、非 `allowed` 的 `rate_limit_event`、阻断类 `hook_response` 规范化为 `warning` 观察帧；`tool_progress`、`system/compact_boundary` 与正常 `hook_response` 规范化为 `progress` 观察帧。
- **观察级 CLI 开关**（`config.ts`、`drivers/persistent-claude.ts`）：
  - `SLOCK_FORWARD_SUBAGENT_TEXT=1` → `--forward-subagent-text`、`SLOCK_INCLUDE_HOOK_EVENTS=1` → `--include-hook-events`（默认关闭，2.1.333 `--help` 与实机启动双重验证有效）。
- **headless `terminal-log` 落盘**（`terminal-log.ts`、`agent-runtime-dispatch-stream.ts`）：
  - 新增 `appendHeadlessTurnLog()`，每回合 `turn.end` 将脱敏渲染后的观察帧追加至 `.slock/terminal-logs/<agent>.log`（复用 512KB→256KB 滚动裁剪），daemon 重启后 `terminal:history` 仍可完整回看。

### P1-9 · slash 命令 / compact 入口 — ✅ 已落地（2026-12-01）

- **命令解析与白名单**（`claude-slash-commands.ts`、`config.ts`）：`SLOCK_CLAUDE_SLASH_COMMANDS` 默认 `["compact", "clear"]`（支持自定义命令列表或 `none` 关闭）；剥离频道 `@agent` 前缀后严格校验单行 `/<cmd> [args]`（拒多行与文件路径）。
- **执行链路**（`agent-dispatch-queue.ts`、`agent-runtime-dispatch.ts`、`agent-runtime-dispatch-headless.ts`、`agent-runtime-dispatch-stream.ts`）：
  - `/clear`：停掉温进程、调用 `agentSessionStore.forget(agentName)` 与成本/会话清理、发确认回复（零 LLM 消耗，下条消息新起会话）；
  - `/compact` 及白名单命令：以 `kind: "slash"` 独立硬边界入队（不合并、不去重、不拼 `REMINDER_TAIL` / 角色语境行），裸命令行直达 `PersistentClaude` stdin，触发真实 `compact_boundary` 并自动回执确认。

### P2-10 · 协议硬化 — ✅ 已落地（2026-12-01）

- **显式 `-p` + `--session-id <uuid>` + `--replay-user-messages`**（`drivers/persistent-claude.ts`、`config.ts`）：`PersistentClaude` 显式传 `-p` 对齐文档形态；全新会话（无 `--resume`）由 daemon 确定性生成并传入 `--session-id <uuid>`；新增 `SLOCK_REPLAY_USER_MESSAGES=1` 按需开启 `--replay-user-messages` 投递回执。
- **Windows `.exe` 优先解析**（`command-resolver.ts`、`drivers/probe.ts`、`test/command-resolver.test.ts`）：`WINDOWS_EXTS` 与 `where` 匹配均优先原生 `.exe`/`.com`，再回退 `.cmd`/`.bat` 并保持 shim 解包，新增 `command-resolver.test.ts` 锁定回归。

### P2-11 · 战略选项：换官方 Claude Agent SDK — ✅ 已完成 Spike（2026-12-01，结论：不切换，自研 control 通道）

- **实证结论**（详报告 `docs/2026-12-01/01-p2-11-sdk-spike-and-p0-2-design.md`）：
  - `@anthropic-ai/claude-agent-sdk@0.3.333` 主包 5.26MB + 8 个平台原生二进制 `optionalDependencies`（仅 `win32-x64` 达 **416MB**），且为 Anthropic 商业许可，与 `packages/daemon` 零依赖单文件 `esbuild` CJS 打包（S4-D `pack-npm.mjs`）冲突；
  - 实机验证 `PersistentClaude` 所需 control 协议极小（仅 `control_request`/`control_response` + `can_use_tool`/`interrupt`），且保留现有 `procGen`/resume 兜底/沉默看门狗资产。
- **拍板**：**P0-2 在 `PersistentClaude` 上自研 control 协议**，并保留本地 Mock `/v1/messages` 探针做 CLI 升级回归。

## 5. 安全边界与建议的 profile 矩阵

| 维度 | `whitelist`（默认） | `host` | `full` |
|---|---|---|---|
| 权限参数 | `--allowedTools=<默认集+用户 MCP 前缀>`（`command-presets.ts`） | 白名单 + `--permission-prompt-tool stdio` + control 应答（P0-2 ✅） | `--permission-mode bypassPermissions --allow-dangerously-skip-permissions`（probe C/E 实测） |
| 工具面 | 默认集内置 + mcp__slock + 用户 MCP 前缀 | 白名单外工具经 Slock 审批卡放行（含 `AskUserQuestion`/Plan） | 全部（含用户 MCP/Skill/AskUserQuestion） |
| env | 现白名单（`agent-env-whitelist.ts`，`SLOCK_ENV_ALLOW_*` 可显式开）+ 本机 `runtime-secrets.json` 显式凭据桶（P0-4 ✅） | + provider/开发对等非敏感组默认开（`SLOCK_ENV_ALLOW_*=0` 可关）+ secret store 凭据桶（P0-4 ✅） | 同 host（P0-4 ✅） |
| settings 源 | user+project+local（CLI 默认） | 同左，或 `--setting-sources` 收敛 | 同左 |
| cwd | 专属工作区（默认）或 owner 配置的 `projectDir` + `--add-dir`（P0-3 ✅） | 同 whitelist（PTY 冻结不支持 projectDir） | 同 whitelist |
| 谁能开 | 任何人（默认） | **机主**（server `requireOwnAgent`） | **机主**（server `requireOwnAgent`），建议仅私有 agent/DM |
| 审计 | tool_use/tool_result 审计流（C1） | + 审批决定落审计 | + 变更事件 `agent.permission_mode.change`（同事务）+ spawn warn + web 确认 |
| 风险定位 | 现状安全基线 | 「近似 parity + 人在环」**推荐档** | prompt injection = 机主机上任意执行 |

**建议**：`host` 是「能力近 parity、危险动作有人确认」的推荐形态；`full` 只在「这个频道里只有机主自己会发消息」的前提下才合理。

**非目标（本批不做）**：不给冻结 PTY 层加任何 parity 能力（新 runtime/新能力一律 headless，decoupling audit §4.5）；不动 A1 队列/状态机/成本门等已 runtime 无关的编排层；不把 `SLOCK_ENV_INHERIT=1` 当产品通道（它是排障回退，全量 env 泄给子进程）；不在 whitelist 档追求「假装 parity」——白名单档的定位是安全基线，parity 需求走 `host`/`full` 显式选择。

## 6. 建议落地顺序与验证计划

### 顺序

1. **零风险快修**（先做，不等 profile 机制）：~~允许列表自动扩 `mcp__<名>`+`Skill`~~ ✅ P0-1 已做（2026-11-04，实名 `TaskOutput`/`TaskStop`）；~~清陈旧 `CLAUDE.md`（G5）与 `effortLevel` write-once（G7）~~ ✅ P0-3 已做（2026-11-04）。
2. ~~**P0-3**（cwd/注入解耦——是 G4 的前置，也清掉 G5 根因）~~ ✅ 已落地（2026-11-04，见 §4 P0-3）。
3. ~~**P2-11 spike（1 天）→ 决定 P0-2 走 SDK 还是自研**~~ ✅ 已拍板（2026-12-01，见 `docs/2026-12-01/01-p2-11-sdk-spike-and-p0-2-design.md`：自研 `PersistentClaude` control 协议）。
4. ~~**P0-2**（control 协议，parity 核心）~~ ✅ 已落地（2026-12-01，见 §4 P0-2 与 §7）。
5. ~~**P0-4**（provider env + 本机 secret store + 登录态预检）~~ ✅ 已落地（2026-12-01，见 §4 P0-4 与 §7）。
6. ~~**P1-5**（多模态图片输入 + 非图片附件落盘 `workspace/inbox/`）~~ ✅ 已落地（2026-12-01，见 §4 P1-5 与 §7）。
7. ~~**P1-8**（观察性补齐：init 快照 / `permission_denials` / 进度与限流事件 / headless `terminal-log`）~~ ✅ 已落地（2026-12-01，见 §4 P1-8 与 §7）。
8. ~~**P1-6（模型半）+ P1-7（长任务/后台任务生命周期）**~~ ✅ 已落地（2026-12-01，见 §4 P1-6 / P1-7 与 §7）。
9. ~~**P1-9（slash 命令 `/compact` `/clear`）+ P2-10（协议硬化）**~~ ✅ 已落地（2026-12-01，见 §4 P1-9 / P2-10 与 §7）——**全部 11/11 项路线图已完结！**

### 动手前必须实机验证的探针清单（全部 10/10 已闭环）

| # | 探针 | 影响项 |
|---|---|---|
| 1 | ~~`bypassPermissions` 在非交互 stream-json 是否还需 `--allow-dangerously-skip-permissions`/`--dangerously-skip-permissions`~~ ✅ probe C：单旗已够（2.1.274） | P0-1 |
| 2 | ~~control_request 帧形状（`--permission-prompts host` + 白名单外工具抓包）：`can_use_tool` 请求/应答 schema、`interrupt` 出向帧~~ ✅ 2026-12-01（2.1.325）：**纠偏——必须传 `--permission-prompt-tool stdio`**（单传 `--permission-prompts host` 不发 control_request）；`can_use_tool` allow/deny 与 `interrupt`（mid-Bash 389ms / pending 审批 51ms / 无 stdio 旗标 350ms）全闭环 | P0-2 |
| 3 | ~~AskUserQuestion 在 host 模式的 request 形状~~ ✅ 2026-12-01（2.1.325）：`--permission-prompt-tool stdio` 自动解锁 `AskUserQuestion`/`EnterPlanMode`/`ExitPlanMode`；走同源 `can_use_tool`（`requires_user_interaction:true`），回复 `updatedInput:{...input, answers}` 合成 `tool_result` | P0-2 |
| 4 | ~~stream-json 输入 image content block 是否被接受~~ ✅ 2026-12-01（2.1.325）：`content:[{type:"image",source:{type:"base64",...}},{type:"text",...}]` 原样透传至 `/v1/messages` | P1-5 |
| 5 | ~~user 文本 `"/compact"` 是否触发命令（出 `compact_boundary`？）~~ ✅ 2026-12-01（2.1.325）：触发真实压缩，依次出 `system/status(compacting)` → `system/compact_boundary(trigger:"manual")` → `result/success` | P1-9 |
| 6 | ~~`--model sonnet[1m]` 是否被接受~~ ✅ 2026-12-01（2.1.325）：接受，解析 `contextWindow=1000000`；`--fallback-model` 校验零报错 | P1-6 |
| 7 | ~~`-p` 与常驻 stream-json（多回合 keep-alive）语义~~ ✅ 2026-12-01（2.1.325）：Turn 1 后进程保持存活，Turn 2 复用同 `session_id` 与历史上下文 | G12/P2-10 |
| 8 | ~~`claude auth` 是否有非交互 status 子命令~~ ✅ 2026-12-01（2.1.325）：`claude auth status` 默认 JSON 输出 exit 0，但为纯本地检查（不验证上游 401） | P0-4 |
| 9 | ~~`--mcp-config` 加载的 server 是否免信任确认（`enableAllProjectMcpServers` 等价物）~~ ✅ probe F：`source:"dynamic"`、`status:"connected"`、无信任提示 | P0-3 |
| 10 | ~~result 事件是否携带 `permission_denials` 字段~~ ✅ probe B：存在，`{tool_name, tool_use_id, tool_input}[]` | P1-8 |

### 2026-11-04 实机探针记录（P0-1，数据：`docs/2026-11-04/_p0-1-probe-report.json`）

探针按 daemon 方式 spawn（`resolveClaudeBinary` + `buildAgentEnv({})`、无 `-p`、stream-json、haiku）。
原始 stdout.jsonl/stderr 未归档入库（仅保留 `report.json` 摘要）。

| # | args（base 之外） | 结果 | 关键证据 |
|---|---|---|---|
| A | `--allowedTools=Read` | `result/success` | init 25 顶层键、25 tools、mcp_servers `[plugin:ecc:chrome-devtools pending]`、permissionMode=`default`、apiKeySource=`none`、version=`2.1.274`；result 有 `permission_denials` |
| B | `--allowedTools=Read` | probe-b.txt 未创建、result/success | `system/permission_denied` + `result.permission_denials`（Write×2、Bash×1 结构化）；GateGuard hook tool_result 拦截可见 |
| C | `--permission-mode bypassPermissions` | probe-c.txt 创建 | init.permissionMode=`bypassPermissions`——单旗已够，无需 `--dangerously-skip-permissions` |
| D | bypass + `--disallowedTools=Write` | probe-d.txt 未创建 | Write 从 init.tools **移除**（24 项）；tool_result `No such tool available: Write`；`permission_denials: []`（与 B 机制不同） |
| E | bypass + `--allow-dangerously-skip-permissions` | probe-e.txt 创建 | 第二旗无害兼容（无 `skipDangerousModePermissionPrompt` 的机器双保险）；模型列 `mcp__` 工具为 `NONE` → 前缀归一规则保持推断 |

### 2026-11-04 实机探针记录（P0-3，数据：`docs/2026-11-04/_p0-3-probe-report.json`）

同 harness（`resolveClaudeBinary` + `buildAgentEnv({})`、无 `-p`、stream-json、haiku）；cwd 均为全新空目录。

| # | args（base 之外） | 结果 | 关键证据 |
|---|---|---|---|
| F | `--mcp-config=<slock 配置>` + `--allowedTools=Read,mcp__slock` + `--effort=medium` | `result/success` | init.mcp_servers 含 `{slock, connected, dynamic}`；init.tools 出现 17 个 `mcp__slock__*`（send_message/dispatch_task/read_history/upload_attachment 等）；**零信任/审批事件** |
| G | `--add-dir=<probe-g-b>` + `--allowedTools=Read,Write,Edit` + `--effort=xhigh` | probe-g.txt 创建 | Glob `probe-g-b` 成功；Glob **未 add 的父目录** → `permission_denied` `decision_reason_type:"workingDir"`；init.cwd=probe-g-a，add-dir 不出现在 init 任何键 |
| G2（对照） | 无 `--add-dir` + `--allowedTools=Read,Write,Edit` + `--effort=max` | probe-g2.txt **仍创建** | Glob `probe-g2-b` → `permission_denied`/`workingDir`；Write cwd 外成功 → **Write 不受 working-dir 限制，--add-dir 只扩读侧** |

附注：`--effort` 收 `medium|xhigh|max` 三值实测通过（连同 low/high 共 5 值接入）；`plugin:ecc:chrome-devtools` 在 F 中 `status:"failed"`（plugin server 启动不稳定，与 P0-1 probe A 的 `pending` 对比见原报告）。

### 测试扩展点（每个改动对应既有文件）

- `persistent-claude.test.ts`：control 往返、tool-aware 看门狗、`-p`/`--session-id`/exe-spawn 参数断言。
- `claude-runtime.test.ts`：init 全字段建模、`permission_denials`/`tool_progress`/`compact_boundary` 归一化、attachments → block 数组。
- `command-presets.test.ts`：三档 permission profile 参数、disallowedTools。
- `agent-env-whitelist.test.ts`：provider/开发对等组放行、`*_KEY` 默认仍拒。
- `spawn-env.test.ts`：不再写 cwd `.mcp.json`/`settings.local.json`、argv 含 `--mcp-config`/`--settings`/`--effort`。
- `deliver-attachments.test.ts`：图片 → base64 block、文件 → inbox 路径。
- `agent-runtime-driver.test.ts`：`cancelTurn` 契约；`agent-runtime-interrupt-store.test.ts`：can_use_tool → 审批记录复用。

## 7. P0-1 验证记录（2026-11-04）

- **typecheck**：`tsc --noEmit` daemon / server **0 errors**；shared `tsc` 构建 **0**；web `vue-tsc --noEmit` **0**。
- **daemon vitest**：变更/新增测试文件 9 个 **134/134 通过**（`command-presets`、`claude-user-mcp`(新)、`agent-runtime-profile`、`persistent-claude`、`claude-runtime`、`p1-13-protocol`、`agent-runtime`、`private-dir`、`agent-workspace`）；全量套件 **1016/1020**——唯一失败 `sarp-langgraph-e2e`（需真实 Python worker，本机 PATH 只有 WindowsApps 商店 stub，与环境相关、与本次改动无关）。
- **server vitest**：`agents.test.ts` **27/27 通过**（真实 Postgres；新增 P0-1 describe 覆盖 set/preserve/clear/host 400/invalid 400/non-claude 400/审计写与不写）。
- **biome**：触改文件 `biome check` 通过（organizeImports/format 已就修）。
- **测试隔离**：`test/setup-env.ts`（vitest setupFiles）把 `CLAUDE_CONFIG_DIR`/`SLOCK_STATE_DIR` 指到 per-run 临时目录，发现/缓存逻辑不读本机真实 `~/.claude.json`/`.slock`。
- **未做的人工验收**：端到端未跑通——真实 daemon + web 里把一个 agent 切到 full、确认 spawn argv 含 bypass 旗标、切回 whitelist 后 warm process 以旧 identity 重建。建议作为上线前手动验收步骤。

### P0-3 验证记录（2026-11-04）

- **typecheck**：`tsc --noEmit` daemon / server **0 errors**；shared `tsc` 构建 **0**；web `vue-tsc --noEmit` **0**。
- **daemon vitest（final gate，全量套件）**：**1039 通过 / 1 失败 / 2 跳过（1042）**——唯一失败仍是 `sarp-langgraph-e2e`（需真实 Python worker，本机无 Python，与改动无关的既有基线）。review rework 后的定向批次 **93/93**（agent-project-dir / agent-mcp-config / persistent-claude / claude-runtime / agent-runtime-dispatch-headless）。
- **server vitest**：`agents.test.ts` **28/28 通过**（真实 Postgres；新增 P0-3 describe 覆盖 set/preserve 双向/clear/invalid 400/runtime 400/审计写与不写）。
- **新/扩测试文件**：`agent-project-dir.test.ts`（新：abs/exist/dir/根/自身-子-父-兄弟 containment/win32 大小写变体/dedupe/cap）；`agent-mcp-config.test.ts`（新：flag 文件路径/内容/无 token、CLAUDE.md 改名+冲突、slock-only 删、混合重写、无 slock 保留+enableAll 不摘、settings 摘键/空文件删、坏 JSON 不动）；config（effort 5 值）；agent-runtime-profile（identity 无目录不变/有目录变）；persistent-claude（`=` 形式 argv）；claude-runtime（persistent opts + claudePrint 尾参透传）；system-prompt（无 dirs 逐字节一致/项目模式含两绝对路径）；p1-13-protocol（flat+嵌套解析）；agent-runtime-dispatch-headless（5 参签名断言）；spawn-env 原样通过。
- **未做的人工验收**：web 里设 projectDir → 确认 spawn cwd 与 `--add-dir`/`--mcp-config`/`--effort` argv 进 daemon 日志、agent 读到项目 CLAUDE.md、既有工作区 CLAUDE.md 被改名为 `.pty-legacy`、清空 projectDir 后回落专属工作区且换新会话。

### P0-2 验证记录（2026-12-01）

- **typecheck & lint & 产物打包**：
  - `pnpm -r typecheck`（`shared` / `daemon` / `server` / `web`）**0 errors**；
  - 触改的 23 个文件 `biome check` **0 errors / 0 warnings**；
  - `pnpm --filter @collabagent/daemon build:dist` 通过，`dist-bundle/daemon.cjs` **839.8 KB**（零新增外部依赖，对比 Agent SDK win32 二进制 416 MB）。
- **daemon 单测**：定向 8 套（`config` / `command-presets` / `agent-runtime-profile` / `persistent-claude` / `claude-runtime` / `agent-runtime` / `agent-runtime-dispatch` / `daemon-core`）**231/231 通过**；全量 81 文件套件 **78 通过 / 0 失败 / 3 跳过（1040/1040 活跃用例通过，13 跳过）**。
- **web 单测**：全量 **27/27 文件、231/231 用例通过**（含更新后的 `agent-turn-cancel.test.ts` 与 `interrupt-decisions.test.ts`）。
- **server 集成验证**：
  - 真实 Postgres（`:5433` Docker）+ 本地实服（`:3001`）跑通 `packages/server/test/agents.test.ts` **28/28 通过**（含 `PATCH /api/agents/:id { permissionMode: "host" }` 存续、model-only PATCH 保留、`null` 清除、非法/非 claude `400`、`agent.permission_mode.change` 同事务审计）；
  - 离线阶段亦用 Fastify `app.inject` 直接加载真实 `agentPublicRoutes` 交叉验证全部分支。
- **真实 `claude.exe 2.1.325` + 生产 `createAgentRuntime` 端到端实测**：
  - 因本机 `~/.claude/settings.json` 的 DeepSeek Key 当前返回 `401 authentication_failed`，实测采用隔离 `CLAUDE_CONFIG_DIR` + 本地 Mock Anthropic `/v1/messages` SSE 服务端驱动**真实 `claude.exe 2.1.325` 进程**与真实 `createAgentRuntime` 编排层：
    1. **`host` 档 `can_use_tool` 批准**：`Write` 不在白名单时触发真实 `control_request`，`onInterruptsChange` 推出 `decisions:["approve","reject"]`；in-flight 调用 `runtime.resolveInterrupt(..., {type:"approve"})` 零死锁解挂，磁盘真实生成 `e2e-approved.txt`（内容 `"approved-by-owner"`），挂起计数清零；
    2. **`host` 档 `can_use_tool` 拒绝**：同温进程第 2 回合调 `resolveInterrupt(..., {type:"reject", message:"No writes to prod"})`，磁盘未创建 `e2e-denied.txt` 且 CLI 回传 `tool_result(is_error:true, "No writes to prod")`；
    3. **`host` 档 `AskUserQuestion` 交互问答**：同温进程第 3 回合触发 `AskUserQuestion`，`resolveInterrupt(..., {type:"respond", message:"2"})` 按序号映射第 2 项 `"us-west-2"`，CLI 合成 `"Your questions have been answered: \"Which region?\"=\"us-west-2\"..."` 完成回合；
    4. **`cancelTurn` 单回合打断**：20s 长 `Bash` 执行中调 `runtime.cancelTurn(agentId)` → **74ms** 返回 `"cancelled"`，状态机回 `"idle"`，`deadLettersCount=0`（不触发 A1 重试），随后新消息在同一温 `claude.exe` 进程上正常完成。
- **未做的浏览器人工联调**：待本机起有效上游模型 Key 后，在浏览器 UI 点击「权限档位 → 人工审批」、审批横幅按钮与档案卡「停止当前回合」按钮做最终视觉走查。

### P0-4 验证记录（2026-12-01）

- **typecheck & lint & 产物打包**：
  - `pnpm -r typecheck`（`shared` / `daemon` / `server` / `web`）**0 errors**；
  - 触改与新增的 15 个文件 `biome check` **0 errors / 0 warnings**；
  - `pnpm --filter @collabagent/daemon build:dist` 通过，`dist-bundle/daemon.cjs` **850.4 KB**（零新增外部依赖）。
- **daemon 单测**：
  - 定向 7 套（`config` / `agent-env-whitelist` / `claude-provider-env` / `probe` / `spawn-env` / `agent-runtime-dispatch-headless` / `daemon-core`）**123/123 通过**；
  - 全量 82 文件套件 **79 通过 / 0 失败 / 3 跳过（1055/1055 活跃用例通过，13 跳过）**。
- **真实 `claude.exe 2.1.333` 实机验证**：
  1. **`probeClaudeAuth()` 三态实测**：本机默认配置返回 `{ checked: true, loggedIn: true, authMethod: "oauth_token", apiProvider: "firstParty" }`；隔离空 `CLAUDE_CONFIG_DIR` 返回 `{ checked: true, loggedIn: false, authMethod: "none" }`；注入 secret store `ANTHROPIC_API_KEY` 后返回 `{ checked: true, loggedIn: true, authMethod: "api_key" }`；
  2. **`runtime-secrets.json` 凭据通道实测（`whitelist` 档）**：隔离空 `CLAUDE_CONFIG_DIR` + 桶 `claude:coder` 写入 `ANTHROPIC_API_KEY` 与本地 Mock `/v1/messages` URL，同时向父进程注入干扰 `SLOCK_API_KEY`、`ANTHROPIC_API_KEY`、`DOCKER_HOST`、`DOCKER_AUTH_CONFIG`；Mock 服务端实收 `x-api-key: sk-ant-p04-secret-store-live`（来自 secret store 而非 daemon env），真实 `claude.exe` 子进程内 Bash 验证 `SLOCK_API_KEY` / `DOCKER_AUTH_CONFIG` / `DOCKER_HOST` 均不可见；
  3. **开发对等组实测（`host` 档）**：同一隔离环境切 `permissionMode: "host"` 后，真实 `claude.exe` 子进程内 Bash 成功读到 `DOCKER_HOST`，同时 `SLOCK_API_KEY` 与 `DOCKER_AUTH_CONFIG` 仍被严格剔除。
- **已知边界**：`claude auth status` 为纯本地检查（不验证远端 API 401，已在启动日志中明确标注）；本机当前无 Bedrock/Vertex 真实账号，云厂商路由键（`CLAUDE_CODE_USE_BEDROCK`/`VERTEX` 等）仅通过单测验证放行与隔离。

### P1-5 验证记录（2026-12-01）

- **typecheck & lint & 产物打包**：
  - `pnpm -r typecheck`（`shared` / `daemon` / `server` / `web`）**0 errors**；
  - 触改与新增的 11 个文件 `biome check` **0 errors / 0 warnings**；
  - `pnpm --filter @collabagent/daemon build:dist` 通过，`dist-bundle/daemon.cjs` **859.1 KB**（零新增外部依赖）。
- **daemon 单测**：
  - 定向 6 套（`claude-attachments`（新）/ `persistent-claude` / `claude-runtime` / `agent-runtime-dispatch-headless` / `deliver-attachments` / `config`）**126/126 通过**；
  - 全量 83 文件套件 **80 通过 / 0 失败 / 3 跳过（1063/1063 活跃用例通过，13 跳过）**。
- **真实 `claude.exe 2.1.333` 端到端实测**：
  - 搭建本地鉴权 `/api/attachments/*`（校验 `Authorization: Bearer`）+ 本地 Mock Anthropic `/v1/messages` SSE，驱动真实 `resolveClaudeAttachments` → `PersistentClaude` → 真实 `claude.exe 2.1.333`：
    1. **图片多模态块透传**：1×1 PNG 下载转 base64 后，Mock `/v1/messages` 实收 `{ type: "image", source: { type: "base64", media_type: "image/png", data: <逐字节一致> } }`；
    2. **非图片附件落盘与读取**：`spec.txt` 自动落盘 `<workspace>/inbox/att-txt-spec.txt` 并附本地路径到 prompt，真实 `claude.exe` 调用 `Read` 工具成功读回文件内容 `SLOCK_P15_INBOX_VERIFIED_CONTENT_42`。
- **已知边界**：本机暂无有效上游视觉模型 Key，未在远程真实模型上肉眼验收图片内容理解（上游 `/v1/messages` 帧结构已实证原样送达）；PDF 当前走 `inbox/` + `Read` 工具读取，未做原生 `document` block。

### P1-8 验证记录（2026-12-01）

- **typecheck & lint & 产物打包**：
  - `pnpm -r typecheck`（`shared` / `daemon` / `server` / `web`）**0 errors**；
  - 触改与新增的 14 个文件 `biome check` **0 errors / 0 warnings**；
  - `pnpm --filter @collabagent/daemon build:dist` 通过，`dist-bundle/daemon.cjs` **870.4 KB**（零新增外部依赖）。
- **daemon 单测**：
  - 定向 5 套（`p1-13-protocol` / `persistent-claude` / `claude-runtime` / `agent-observation` / `config`）**108/108 通过**；
  - 全量 83 文件套件 **80 通过 / 0 失败 / 3 跳过（1067/1067 活跃用例通过，13 跳过）**。
- **真实 `claude.exe 2.1.333` 端到端实测**：
  - 先用 `claude.exe --help` 实证 `--forward-subagent-text` 与 `--include-hook-events` 存在；再以两开关开启 + `SLOCK_AGENT_ALLOWED_TOOLS=Read` 驱动真实 `claude.exe 2.1.333` + Mock `/v1/messages` SSE 触发一次被拒 `Write`：
    1. **init 快照落盘**：`.slock/claude-init-snapshots/p18-live.json` 真实落盘，捕获 `version="2.1.333"`、`permissionMode="default"`、`apiKeySource="ANTHROPIC_API_KEY"`、27 项 `tools` 与 52 项 `slashCommands`；
    2. **观察帧呈现**：`ObservationBus` 收到 `session ... (model=..., perm=default, tools=27, auth=ANTHROPIC_API_KEY)` 与 `工具权限被拒：Write(...)` 告警帧；
    3. **headless `terminal-log` 落盘**：`readTerminalLogTail("p18-live")` 读回 798 字符落盘日志，完整包含 init 摘要、Write 拒绝告警与正文回复。
- **已知边界**：Web 档案页暂未新增专用卡片展示 `claude-init-snapshots/<agent>.json` 详情（daemon 本地快照与观察流/`terminal:history` 均已就绪）。

### P1-6（模型半）与 P1-7 验证记录（2026-12-01）

- **typecheck & lint & 产物打包**：
  - `pnpm -r typecheck`（`shared` / `daemon` / `server` / `web`）**0 errors**；
  - 触改的 12 个文件 `biome check` **0 errors**（仅 `idle-reclaimer.ts` 既有 2 条 `noConfusingVoidType` warning）；
  - `pnpm --filter @collabagent/daemon build:dist` 通过，`dist-bundle/daemon.cjs` **876.8 KB**（零新增外部依赖）。
- **daemon 单测**：
  - 定向 5 套（`config` / `persistent-claude` / `idle-reclaimer` / `claude-runtime` / `agent-runtime-dispatch-headless`）**125/125 通过**；
  - 全量 83 文件套件 **80 通过 / 0 失败 / 3 跳过（1072/1072 活跃用例通过，13 跳过）**。
- **真实 `claude.exe 2.1.333` 端到端实测**：
  - 以 `model: "sonnet[1m]"`、`fallbackModel: "haiku"`、`turnTimeoutMs: 1800`、`toolTimeoutMs: 15000` 启动真实 `claude.exe 2.1.333` + 本地 Mock `/v1/messages` SSE：
    1. **模型别名与降级参数**：`--model sonnet[1m]` 与 `--fallback-model haiku` 零报错拉起完成会话；
    2. **工具感知看门狗**：第 1 回合执行 3.5s 无心跳静默 Bash（严格大于 1.8s 常规沉默超时），进程未被误杀，8832ms 正常返回 `TOOL_WATCHDOG_SURVIVED`；
    3. **后台任务跟踪与防回收**：第 2 回合执行 `Bash(run_in_background: true)`，实机观测到真实事件序列 `system:task_started` → `system:task_notification` + `system:background_tasks_changed`；任务存活期间 `hasActiveBackgroundTasks() === true`，调用 `reclaimIdleAgent` 返回 `false` 且进程保持存活。
- **已知边界**：Web 侧模型下拉框暂未新增 `sonnet[1m]` 快捷选项与 `fallbackModel` 编辑项（当前可通过 API / `SLOCK_AGENT_FALLBACK_MODEL` 生效）；后台任务完成后进入观察帧，暂不主动触发新一轮频道唤醒。

### P1-9 与 P2-10 验证记录（2026-12-01）

- **typecheck & lint & 产物打包**：
  - `pnpm -r typecheck`（`shared` / `daemon` / `server` / `web`）**0 errors**；
  - 触改与新增的 14 个文件 `biome check` **0 errors / 0 warnings**；
  - `pnpm --filter @collabagent/daemon build:dist` 通过，`dist-bundle/daemon.cjs` **881.6 KB**（零新增外部依赖）。
- **daemon 单测**：
  - 定向 6 套（`command-resolver`（新）/ `claude-slash-commands`（新）/ `persistent-claude` / `config` / `agent-runtime-dispatch` / `probe`）**131/131 通过**；
  - 全量 85 文件套件 **82 通过 / 0 失败 / 3 跳过（1082/1082 活跃用例通过，13 跳过）**。
- **真实 `claude.exe 2.1.333` 端到端实测**：
  - 以 `SLOCK_REPLAY_USER_MESSAGES=1` 驱动 `PersistentClaude` + 真实 `claude.exe 2.1.333` + 本地 Mock `/v1/messages` SSE：
    1. **显式 `-p` + 确定性 `--session-id` + `--replay-user-messages`**：Turn 1 拉起后 `init` 原样回显 daemon 分配的 UUID（`0df7fcfb-0927-4413-82c5-e7b87cf34a5d`）且 stdout 收到 user 投递回执；
    2. **`/compact` 实机压缩**：同温进程发送裸 `"/compact"`，真实 `claude.exe 2.1.333` 触发 `system/compact_boundary`，经 normalizer 规范化为 `🗜️ 上下文已压缩（trigger=manual, pre_tokens=15）`；
    3. **`/clear` 新会话**：清理后重新拉起获得全新确定性 UUID（`646201b5-c431-48ca-adab-50c51d70d435` ≠ 旧 id）。
- **已知边界**：`--fork-session`（D2 线程级分叉）留待 D2 多会话池演进；`--append-system-prompt-file` 仍为 CLI 隐藏旗标（2.1.333 实测稳定）。

## 附录 · 证据索引

- 全部 file:line 取证与 `claude --help`（2.1.274）全文：`docs/2026-10-29/_claude-cli-raw-findings.md`
  - §1 spawn 三条路径与 binary 解析 → 本文 §1/G4/G12
  - §2 权限与 `--allowedTools` → G1
  - §3 env 白名单明细 → G3
  - §4 settings/工作区 → G4/G5
  - §5 stream-json 覆盖 → G2/G10/G11/G12
  - §6 生命周期上限表 → G8/G9
  - §7 模型/effort → G7
  - §8 附件 → G6
  - §9 交互/鉴权 → G2/G3
  - §10 观察上行 → G11
  - §13 help 旗标 diff → 本文 §4 各 P 项的可用旗标池
- 历史依据：`docs/2026-09-19/02-daemon-completion-report.md`（A0 实测、§8.13/§8.14 归因、§12 回归）、`docs/2026-09-20/01-daemon-claude-decoupling-audit.md`（耦合清单）、`docs/2026-08-20/02-daemon-evolution-tracker.md`（P2 批未启动）。
