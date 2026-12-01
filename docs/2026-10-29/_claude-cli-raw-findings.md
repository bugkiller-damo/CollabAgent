# Claude CLI 集成 raw findings（daemon ↔ claude parity 调查）

> 日期：2026-10-29 · 范围：`packages/daemon`（只读调查，无代码改动）
> 机器上实测：`claude --version` → **2.1.274 (Claude Code)**；`tsc --noEmit -p packages/daemon/tsconfig.json` → **0 错（PASS）**
> 注意：本机 bash 缺失，全部命令经 PowerShell；`npx tsc` 不可用（workspace 用 pnpm），实际命令为 `./packages/daemon/node_modules/.bin/tsc --noEmit -p packages/daemon/tsconfig.json`。

---

## 1. Spawn 命令行（三条路径）

### 1a. headless persistent（默认路径）

`drivers/persistent-claude.ts:140-201` `spawnProc()`：

```ts
const cmd = resolveClaudeBinary();
const args = [
  "--input-format", "stream-json",
  "--output-format", "stream-json",
  "--verbose",
  ...getClaudePermissionArgs(),          // → `--allowedTools=<list>`
];
if (configuredModel && /^[a-z0-9._-]+$/i.test(configuredModel)) args.push("--model", configuredModel);
if (resumeId && isValidSessionId(resumeId)) args.push("--resume", resumeId);
if (this.opts.systemPromptFile && existsSync(...)) args.push("--append-system-prompt-file", file);
```

- **cwd**：`opts.cwd` = `.slock/workspaces/<agent>/`（`agent-startup.ts:91-93` `agentWorkspacePath` = `join(slockDir(), "workspaces", safeAgentDirName(agentName))`；`slockDir()` = `process.cwd()/.slock` 或 `SLOCK_STATE_DIR`，`private-dir.ts:11-14`）。
- **env**：`applyAgentEnv({SLOCK_AGENT_ID, SLOCK_AGENT_TOKEN_FILE, SLOCK_SERVER_URL}, label)`（`persistent-claude.ts:185`；overrides 在 `agent-runtime-dispatch-headless.ts:312-316` 组装）。白名单详见 §3。
- **Windows shell 分叉**（`persistent-claude.ts:13-17, 189-201`）：`needsShell(cmd)` = win32 且（`cmd === "claude"` 或 `*.cmd|*.bat`）→ `spawn("cmd args…" join + 简易引号 q(), {shell:true, windowsHide:true})`；否则 `spawn(cmd, args, {windowsHide:true})`。
- **stdin 输入帧**（`persistent-claude.ts:405`）：

```ts
const payload = JSON.stringify({ type: "user", message: { role: "user", content: next.text } }) + "\n";
```

纯字符串 content——**没有 content-block 数组、没有 image 块**。
- **spawn 后等待** `startupDelayMs`（默认 1000ms，`persistent-claude.ts:51, 389-393`）再写第一条消息。
- 入口：`dispatchHeadlessTurn` → `ensurePersistentSession` → `runtimeDriver.openSession({mode:"persistent", cwd:workspace, systemPromptFile:promptFile, env, model:runtimeProfile.model, resumeSessionRef:store?.lookup(agent)?.sessionId, …})`（`agent-runtime-dispatch-headless.ts:399-448`）→ `createClaudeRuntimeDriver.openSession` → `new PersistentClaude`（`drivers/claude-runtime.ts:170-185`）。

### 1b. one-shot（`SLOCK_ONESHOT_CLAUDE=1`）

`claude-print.ts:25-69`：

```ts
const args = ["--print", "--output-format", "stream-json", "--verbose", ...getClaudePermissionArgs()];
if (sessionId) args.push("--resume", sessionId);
if (model && /^[a-z0-9._-]+$/i.test(model)) args.push("--model", model);
if (existsSync(promptFile)) args.push("--append-system-prompt-file", promptFile);
```

- prompt 不走 argv，经 stdin 写入（`claude-print.ts:51, 121-126`）。
- **硬超时 120s `child.kill()`**（`claude-print.ts:73-77`）——比 persistent 的沉默超时短得多且是绝对时长。
- cwd 同 headless（`options.cwd` = workspace）；env 同 `applyAgentEnv`。
- `--print` 隐含跳过 workspace trust 对话框（见 `claude --help` `-p` 描述）。
- 会话 id 从 stream `system.session_id` 捕获回传 `sessionRef`（`claude-print.ts:107`），one-shot 的 `--resume` 数据源是 `threadSessions`/`agentSessions`（`agent-runtime-dispatch-headless.ts:600-616`）。

### 1c. PTY（❄️ 冻结，`SLOCK_USE_PTY=1`）

`agent-runtime-spawn.ts:221-227` → `agentManager.startAgent({agentName: resolvedClaudePath, workspaceDir: workspace, args: [...getSpawnPermissionArgs(), ...modelArgs, ...resumeArgs], env: ptyEnv, cols/rows})` → `agent-manager.ts:48-54` `node-pty spawn(input.agentName, input.args, {cwd, env: applyAgentEnv(input.env), name:"xterm-256color"})`。

- args 仅 `--allowedTools=… [--model m] [--resume id]`（`getSpawnPermissionArgs` = `getClaudePermissionArgs`，`agent-runtime-spawn.ts:40`）。系统提示**不**走 `--append-system-prompt-file`，改为 bootstrap 文本 + 写 `workspace/CLAUDE.md`（`agent-runtime-spawn.ts:393`）。
- env 多一层 `buildPtyEnv`（`agent-runtime-spawn.ts:98-108`）：加 `COLORTERM=truecolor FORCE_COLOR=1 TERM=xterm-256color TERM_PROGRAM=slock`，删 `NO_COLOR` 与 `SLOCK_AGENT_TOKEN`。
- 用户消息经 `postStartWriter(runId, msg)` 模拟键盘输入（`agent-runtime-dispatch-pty.ts:130`），提示符 `❯`/`›` 就绪轮询 8s 兜底（`post-start-input-writer.ts:47-51`），多行走 bracketed paste。

### 1d. claude binary 解析（三处共用）

`command-resolver.ts:120-136` `resolveClaudeBinary()`：

1. `drivers/probe.ts:6-34` `resolveCommandOnPath("claude")`——先查 Windows 固定路径（`%APPDATA%/npm/claude[.cmd]`、`C:/Program Files/Claude Code/claude.cmd`、`~/AppData/Local/Programs/claude/claude.cmd`），再 `execFileSync("where"/"which")`。
2. 命中 `.cmd/.bat` shim → `resolveCmdShimTarget`（`command-resolver.ts:94-113`）读 shim 文本提取真正 `.exe`（`%~dp0%` 展开），避免 ConPTY/shell 多一层 cmd.exe。
3. 兜底 `resolveCommand("claude")`（`command-resolver.ts:55-76`）：Windows 查 `WINDOWS_KNOWN_PATHS` → PATH×PATHEXT 搜索（`.cmd/.bat/.exe/.com`）→ 返回裸 `"claude"`（交给 `shell:true` 兜底）。
- `isClaudeAvailable()`（`claude-print.ts:130-133`）= 解析结果 ≠ `"claude"`；`daemon-core.ts:415-` `checkClaude()` 启动时用 `probeClaude()`（即 `probeBinary`：`--version`）。

## 2. 权限 / 工具面

- `config.ts:27-28`：
  ```ts
  export const DEFAULT_AGENT_ALLOWED_TOOLS =
    "Bash,Read,Write,Edit,MultiEdit,Glob,Grep,LS,TodoWrite,Task,WebFetch,WebSearch,NotebookEdit,NotebookRead,mcp__slock";
  ```
  `SLOCK_AGENT_ALLOWED_TOOLS` 覆盖（`config.ts:168,203`）。
- `command-presets.ts:23-25` `getClaudePermissionArgs()` → 唯一参数 `` `--allowedTools=${tools}` ``。**没有** `--permission-mode` / `--disallowedTools` / `--permission-prompts` / `--dangerously-skip-permissions`（前两者在 2026-08 O12 收敛时被删，见 `command-presets.ts:5-19` 注释；PTY 注释残留 `--permission-mode=bypassPermissions`/`--disallowedTools=Task` 只是历史文档，`agent-runtime-spawn.ts:33-36`）。
- **未列入白名单的工具在 headless 下的行为**：真机实测（report §A0.5，`docs/2026-09-19/02-daemon-completion-report.md:457`）——非交互 stream-json 下约 **8.7s 内返回 `system/permission_denied` 事件 + `is_error` 的 tool_result**，回合正常结束不挂起。注意 `permission_denied` 的 `system` 事件会被 `isStreamErrorEvent`（`persistent-claude.ts:24-28`）匹配——仅在「resume 后首个流事件」窗口才判失败。
- **`control_request` / `can_use_tool` / `permission-prompt-tool` / `canUseTool` 全仓零命中**（grep 覆盖 src+test+docs；SDK 控制通道完全未接）。`--permission-prompts` 默认 `"host"`，但 daemon 从不读/写 control 帧——白名单外工具的拒绝是 CLI 自身的 fail-closed（无人应答→deny）。
- 后果清单：白名单不含 `AskUserQuestion`/`ExitPlanMode`/`Skill`/`KillShell`/`BashOutput` 等新工具 → 模型调用即 permission_denied；`Task` 已放行（A7.4）所以 Task 子代理可用；`TodoWrite` 已放行且其 tool_use 帧会进观察流。

## 3. env 白名单（`agent-env-whitelist.ts`）

默认 whitelist（`SLOCK_ENV_INHERIT=1` 才全量继承，`agent-env-whitelist.ts:162-177`）。`buildAgentEnv` 组成（`:99-144`）：

- **BASE_WHITELIST**（`:25-53`，26 键）：SYSTEMROOT/SYSTEMDRIVE/WINDIR/COMSPEC/PATHEXT/PATH/APPDATA/LOCALAPPDATA/USERPROFILE/USERNAME/HOMEDRIVE/HOMEPATH/TEMP/TMP/NUMBER_OF_PROCESSORS/OS/PROGRAMFILES/PROGRAMFILES(X86)/PROGRAMW6432/PROGRAMDATA/PUBLIC + POSIX HOME/USER/SHELL/LANG/TERM。
- **DEV_TOOLCHAIN_KEYS**（`:59-77`，17 键）：INCLUDE/LIB/LIBPATH/VCINSTALLDIR/VCTOOLSINSTALLDIR/WINDOWSSDKDIR/JAVA_HOME/CARGO_HOME/RUSTUP_HOME/GOPATH/GOROOT/VCPKG_ROOT/CMAKE_PREFIX_PATH/PYTHONPATH/CONDA_PREFIX/NVM_HOME/NODE_PATH。
- **前缀放行**（`:80`）：`LC_*`、`XDG_*`、`VSCMD_*`。
- **代理键**（`:87,115-118`）：`HTTP_PROXY/HTTPS_PROXY/NO_PROXY` 大小写两族，仅当 daemon env 里存在才转发。
- **`SLOCK_ENV_EXTRA`**（`:82-84,123-138`）：点名追加；**拒绝 `SLOCK_*` 开头及 `_KEY`/`_TOKEN`/`_SECRET` 结尾**——意味着 `ANTHROPIC_API_KEY` **无法**经此通道放行。
- overrides 最后合并；`SLOCK_AGENT_TOKEN` 明文无条件剔除（`:142,174`）。

**被丢弃的关键类别**（`diffAgentEnv` 可列出）：`ANTHROPIC_API_KEY` / `ANTHROPIC_*` 全部、`CLAUDE_CODE_*` 全部（含 `CLAUDE_CONFIG_DIR`/`CLAUDE_CODE_EFFORT_LEVEL`）、`AWS_*`（Bedrock）、`GOOGLE_*`/`GCLOUD_*`/`VERTEX_*`（Vertex）、`GIT_*`/`SSH_*`（如 `GIT_SSH_COMMAND`/`SSH_AUTH_SOCK`）、`NODE_OPTIONS`/`NODE_EXTRA_CA_CERTS`/`NPM_*`/`npm_*`、`HTTP(S)_PROXY` 之外的 TLS 变量（`REQUESTS_CA_BUNDLE`/`SSL_CERT_FILE`）、`EDITOR`/`VISUAL`、`PSModulePath`（PowerShell 模块定位——Windows 上 PowerShell 工具的 `Get-*` 能力可能受限）、`WSLENV`、`DOCKER_*`、`KUBECONFIG`。
**保留**：PATH、HOME/USERPROFILE/APPDATA/LOCALAPPDATA（→ `~/.claude` 可见）、SHELL/ComSpec、LANG/LC_*、代理。

## 4. Settings / 配置隔离与工作区

- **不传** `--settings` / `--setting-sources` / `--strict-mcp-config` / `--mcp-config` / `--add-dir` / `--safe-mode` / `--bare` / `--restricted`（全仓 grep 零命中）。
- **不改** `HOME` 或 `CLAUDE_CONFIG_DIR`——HOME/USERPROFILE 透传 ⇒ agent **继承用户全部 `~/.claude`**：`settings.json`（含 **user 级 hooks**——report §12/A0④⑧ 实测 GateGuard hook 拦截 agent 的 Bash/Write）、`~/.claude/CLAUDE.md` 用户记忆、`~/.claude/agents` 子代理、`~/.claude/skills`、plugins、用户级 MCP servers、`~/.claude/.credentials.json`（OAuth）。sessions 也落在 `~/.claude/projects/<mangled-workspace>/`（`agent-sessions.ts:8-14,41-43`），与用户其它项目同目录树、按 cwd 分桶。
- **写入的 Claude 侧配置**（`agent-mcp-config.ts:25-70` `writeMcpConfig`，headless `agent-runtime-dispatch-headless.ts:365-367` 与 PTY `agent-runtime-spawn.ts:194-196` 共用，**仅 spawn 时**写）：
  - `workspace/.mcp.json`：project 级 MCP server `slock`（`command:"node", args:[bundlePath]`，env 传 `SLOCK_AGENT_ID/SLOCK_AGENT_TOKEN_FILE/SLOCK_SERVER_URL`——token 只给文件路径，O11）。
  - `workspace/.claude/settings.local.json`：`enableAllProjectMcpServers:true`（免「信任此项目」弹窗）+ `effortLevel`（`SLOCK_AGENT_EFFORT`，默认 medium；**只在键缺失时写一次**，`:66-69`）。settings.local.json 里**没有** permissions 段——allow 全部经 `--allowedTools` argv。
- **cwd = 专属隔离工作区** `.slock/workspaces/<safe-agent-name>/`（`agent-startup.ts:91-118` `createWorkspaceDir`：种 `MEMORY.md` 模板 + `deliverables/` + `.slock/agent-token`）。**不是用户的项目目录**；系统提示如实声明（`system-prompt.ts:107`「cwd 是你的专属工作区」）。没有 `--add-dir` ⇒ 文件工具的默认作用域就是该目录（越界读写要靠 Bash 或被 permission_denied）。
- **workspace `CLAUDE.md`**：**只有冻结 PTY 路径写**（`agent-runtime-spawn.ts:393`）。headless 路径从不写/刷新 → report §A0.4④（`02-daemon-completion-report.md:464`）实测旧 CLAUDE.md 冻结在旧频道语境产生冲突（该问题在本批 A 系列落地后未见修复记录——headless 仍不写 CLAUDE.md，系统提示改走 `--append-system-prompt-file`；残留的 PTY 时代 CLAUDE.md 若存在仍会被 Claude Code 自动加载）。
- **系统提示文件** `.slock/sysprompt-<agent>.md`（`agent-startup.ts:75-88` `writeSystemPromptFile` → `system-prompt.ts:64-140` `generateSystemPrompt`）→ `--append-system-prompt-file`（**append 而非替换**——Claude Code 默认系统提示原样在，daemon 段落附加）。spawn 时读一次；文件会被重写（dispatchContext 变化时），但存活进程不感知。
- 用户消息尾部另有 `<slock-reminder>` tail（`agent-runtime-dispatch.ts:626-631`）+ 线程/频道上下文信封（`agent-context-builder.ts`，线程 40 条/8k，顶层 8 条/2k）与 `【本回合语境】` 角色行（`agent-startup.ts:58-67`）。

## 5. stream-json 协议覆盖

- **建模**（`claude-stream.ts:39-54`）：只认 `system|assistant|user|result` 四个 type；`asClaudeStreamEvent` 收窄，未知 type（`tool_progress`/`rate_limit_event`/`stream_event`/hook 事件/`control_request` 等）→ null，但**任何合法 JSON 行都重置沉默计时**（`persistent-claude.ts:470-477`，A7.6 实测 tool_progress 心跳续命）。
- **字段面很窄**：`system` 只取 `subtype/session_id/model`（init 里的 tools/mcp_servers/permissionMode/apiKeySource/slash_commands/cwd 全丢）；`assistant` 只取 `message.id/content`；`result` 取 `subtype/duration_ms/total_cost_usd/num_turns/result/session_id`（`permission_denials`/`usage`/`modelUsage`/`structured_output` 字段不建模）。result subtype 只区分 `=== "success"` 与否（`drivers/claude-runtime.ts:99`）——`error_max_turns`/`error_during_execution`/其它全部归为 `turn.end status:"error"`，`subtype` 透传进帧。
- **`--include-partial-messages` 未用** ⇒ 无 `stream_event` delta；每条 assistant 消息是完整 block 级事件。
- **输入**：只写 `{"type":"user","message":{"role":"user","content":"<string>"}}`（见 §1a）——text-only，无附件块、无 control 帧、无 interrupt 请求。
- **打断**：无 `control_request` interrupt；`session.stop()`/`stopAgent` = `proc.kill()`（`persistent-claude.ts:542-555`）；`cancelTurn` 对 claude driver 是 no-op（`agent-runtime-driver.ts:90-95` 可选能力，`createClaudeRuntimeDriver` 未实现 → `agent-runtime.ts:869-872` 返回 `"idle"`）。`agent:cancel` WS 到 claude 等于啥都不做。
- **slash commands / compact**：daemon 从不发 `/` 前缀输入；stdin user 消息也不会被当命令执行。auto-compact 由 Claude Code 内部管理（`--autocompact` 存在未用），`compact_boundary` 若出现会落在 `system` 事件→normalized `session`（非 init 不产生观察帧）。context 耗尽形态（`result` error subtype）按 error 终态结算进死信/重试链。
- **resume**：`--resume <id>`（SLOCK_SESSION_RESUME，默认开）；失败探测 = 宽限期 3s 内未吐合法事件就退出/报错、或首个流事件 is_error/`subtype~error` → 清 id、回合回队、全新会话重 spawn（`persistent-claude.ts:254-256, 319-337, 483-497`）。`system` 事件的 `session_id` 学回 store（`agent-runtime-dispatch-stream.ts:251-268` + `agent-session-store.ts`）。crash/超时杀掉后下次 spawn 带已学 id 续接。**注意**：`--resume` 恢复的是会话**历史**；`--resume` 时不保证原 system prompt（A0.2 已验证 stream-json+append 并用可行，report:453）。

## 6. 回合生命周期上限

| 边界 | 值 | 出处 |
|---|---|---|
| 沉默超时 | 300s 无任何合法 JSON 行 → kill 进程、回合 reject（每条 JSON 行重置，非绝对时长） | `config.ts:45` `persistentTurnMs`；`persistent-claude.ts:429-455` |
| one-shot 硬上限 | 120s `child.kill()`（绝对时长） | `claude-print.ts:73-77` |
| spawn 启动保护 | 15s `starting` 超时 → releaseToIdle | `agent-runtime-dispatch-headless.ts:262-267` |
| dispatch in-flight | 360s 仅告警不重投（真看门狗是沉默超时） | `config.ts:43`；`agent-dispatch-queue.ts:375-382` |
| 重试 | max 3 次指数退避（base 1s / cap 30s ±20% jitter）→ 死信 | `config.ts:44`；`agent-dispatch-queue.ts:304-309,436-468` |
| dedup | 同桶同 content 15s（投递成功才写窗） | `agent-dispatch-queue.ts:239, 511-525` |
| idle 回收 | 30min 无活动 → `session.stop()`（保留 session id 供 `--resume`） | `config.ts:40` `idleReclaimMs:1_800_000`；`idle-reclaimer.ts:93-131` |
| 成本熔断 | `SLOCK_COST_BUDGET_USD` / agent / UTC day → 入队+drain+doDispatch 三门拒投 + 频道一条熔断消息 | `config.ts:53`；`agent-runtime-dispatch.ts:435-439,690-697,732-736` |
| crash-loop 熔断 | `agent-runtime-crash-guard.ts`（identity 键控，阈值后冷却 fail-closed） | `agent-runtime-dispatch-headless.ts:384-394,453-457,574-578` |
| stdout 缓冲 | >1MB 截尾 | `persistent-claude.ts:460-464` |

- **长工具**：官方 2.1.274 长 Bash 约 30s 一次 `tool_progress` 心跳续命（A7.6 实测，report:557）；但 relay 模型下观察到**不发心跳**（report:713，95s STUCK warn）——300s 无事件必杀的边界对 relay 后端是真实风险。单体 >300s 无输出的外部命令（无心跳）会被误杀；prompt 要求 `--max-time`/后台化（`system-prompt.ts:109`）。
- **Task 子代理长回合**：Task tool_use 帧在父会话流里是普通 tool_use/tool_result；子代理内部事件不外流（`--forward-subagent-text` 未用）——子代理执行期间若无父会话事件同样受沉默计时约束。
- **Bash `run_in_background`**：Bash 未限参数，模型可后台化命令；但 daemon 无对应任务跟踪，`task_notification` 类事件进未知联合（仅续命不展示）。

## 7. 模型 / effort / thinking

- `--model <runtime_profile.model>`（web 端 sonnet/opus/haiku → `agentInfo.model` → `runtimeProfile.model` → spawn args；校验 `/^[a-z0-9._-]+$/i`，`persistent-claude.ts:152-158`；`agent-runtime-spawn.ts:206-210`；`claude-print.ts:40-45`）。identity 含 model → 改模型换会话（`agent-runtime-profile.ts:109`）。
- **fallback-model / --betas / --effort flag / thinking toggle 均不支持**。effort 唯一通道 = workspace `settings.local.json` 的 `effortLevel`（`SLOCK_AGENT_EFFORT`，默认 medium，`agent-mcp-config.ts:62-69`），且只在首写时生效、relay 模型实测惰性（report A0.3，`:455`）。
- `--model` 值无 alias 校验（接受任意 `a-z0-9._-`）；无 `--fallback-model` ⇒ relay/官方模型不可用时直接回合 error。

## 8. 附件 / 多模态

- 频道附件**永远以文本摘要进 prompt**：`formatAttachmentSummary` → `[附件 i] filename（mime，size）：url`（`handlers/deliver.ts:20-28`），拼进 `contentForAgent`（`:75-76`）。agent 看字节要自己 `slock attachment view --id <id> --output <path>` 或 `read_history`。
- `SarpTurnMessage.attachments` 结构化字段随队列 message 透传（`agent-dispatch-queue.ts:96-110` `mergeQueueMessages`），但 **claude driver 只用 `request.prompt`**（`agent-runtime-driver.ts:38-42` 注释「Claude driver 忽略」；`claude-runtime.ts:191` `innerSend(request.prompt)`）——结构化附件对 claude 丢弃（摘要仍在 prompt 里）。
- stdin 帧 content 是 string（§1a）⇒ **无 image content block、无 base64 图片通道**。图片永远不会以视觉形式到达模型。

## 9. 交互能力缺口

- **AskUserQuestion 类工具**：不在白名单 + 无 control_request 处理 → permission_denied；agent 无法向人发问等待回答（只能发消息后等下一条人类消息驱动新回合；bridge runtime 有 interrupt/resume 协议，claude 没有对应通道——`interruptStore` 全程 bridge-only，`agent-runtime-dispatch-headless.ts:519-555`）。
- **Plan mode / ExitPlanMode**：`--permission-mode` 未设（default 模式），plan 模式不可达；ExitPlanMode 不在白名单。
- **权限弹窗**：default 模式下白名单外=即时 deny（§2）；无人值守兜底成立。
- **terms 对话框**：`agent-runtime-terms-dialog.ts` 只在 PTY 路径工作（screenText 检测 + 写 `2\r`）。headless `--print`/非 TTY 天然跳过 workspace trust 与首次 terms（`claude --help` -p 描述「The workspace trust dialog is skipped…」）。
- **登录/鉴权**：daemon **不碰** claude 凭据——env 白名单剥掉 `ANTHROPIC_API_KEY`（且 `SLOCK_ENV_EXTRA` 拒绝 `_KEY` 后缀无法补回），所以 agent 只能吃 **用户机上的 OAuth（`~/.claude/.credentials.json` / keychain / apiKeyHelper via settings）**；Bedrock/Vertex 的 `AWS_*`/`GOOGLE_*`/`CLAUDE_CODE_*` env 同样被剥。即「agent 烧的是机主本人的 claude 账号」，无法为 daemon 单独配 API key（除非 `SLOCK_ENV_INHERIT=1` 全量继承的排障模式）。`daemon-core.ts:415` `checkClaude()` 只探测二进制存在性，不探测登录态。
- **PTY terms/bootstrap**：`installTermsAcceptHandler`（`agent-runtime-terms-dialog.ts:59-129`）1.5s 快路径/10s 兜底；bootstrap = 系统说明+身份+restart-summary+「去读 CLAUDE.md」+触发消息合并写一次（`agent-runtime-spawn.ts:347-420`）。

## 10. 观察 / 进度上行

- claude stream-json → `createClaudeEventNormalizer`（`drivers/claude-runtime.ts:43-117`）→ `AgentRuntimeEvent`：`session / text / thinking / tool.start / tool.end / turn.end`。
- `streamEventToFrames`（`agent-observation.ts:57-138`）→ 观察帧：system(init)/text(≤4k)/thinking(≤1k)/tool_use(input ≤500)/tool_result(≤1k)/turn_end(摘要+错误 ≤500)/progress/interrupt/warning；`usage` 事件不产帧。脱敏 `redactDeep`。
- 上行通道（`handlers/terminal.ts`）：`terminal:watch` → replay(`terminal:obs-history`) + 订阅 `terminal:obs-frame` 逐帧推 + `terminal:frame` 400ms 节拍推 transcript（`agent-observation.ts:212-217`，60k 尾）；`terminal:history` → `.slock/terminal-logs/<agent>.log` 尾（`terminal-log.ts`，**只有 PTY exit 才落盘** `agent-runtime-exit.ts:130-134`——headless 回收/停止的进程不写 terminal-log，历史只剩 obs replay buffer 500 帧内存）。
- 频道进度（`agent-progress.ts` + shared `summarizeProgress`）：观察帧聚合成一条原地更新 ⏳ 消息，节流 `SLOCK_PROGRESS_THROTTLE_MS`=2s；turn.end hadSend→删、有正文未发→改写为回复；`SLOCK_CHANNEL_PROGRESS=0` 关（顶栏仍走 `agent:progress` WS）。
- 被丢弃的信息：tool_result 全量输出（仅前 1k）、thinking（截 1k）、init 的工具/权限元数据、usage 细节（只留 USD/turns/duration）、tool_progress 心跳、rate limit、hook 事件、subagent 内部流、stderr（仅 console 160 字符）。

## 11. 测试覆盖（`packages/daemon/test/`）

| 文件 | 锁定行为 |
|---|---|
| `persistent-claude.test.ts` | spawn args（--model/--resume/非法值）、串行泵、result resolve、mid-turn exit reject+onExit、沉默超时 kill+换进程续排、P0.1 gen 守卫（迟到 exit/stdout 不伤新回合）、tool_progress 续命、stop() 全拒、分片/非 JSON 行、resume 失败三形态（宽限期退出/首事件 error/init 后退出=普通 crash） |
| `claude-runtime.test.ts` | stream-json→规范化事件（system/assistant/user/result 全分支、blockText、cost delta 差值/forget）、driverId/runtimeIds、persistent opts 透传（model/resumeSessionId/onEvent）、oneshot 包装与 sessionRef |
| `command-presets.test.ts` | claude preset=`--allowedTools` 无危险旗标、默认集合、env 覆盖、未注册 runtime→DispatchError、resume 模板 |
| `spawn-env.test.ts` | PTY env 剥 SLOCK_AGENT_TOKEN、.mcp.json 无明文 token、settings.local.json 写 enableAllProjectMcpServers |
| `agent-env-whitelist.test.ts` | 白名单键集/工具链/前缀/代理/SLOCK_ENV_EXTRA（含 `_KEY` 拒绝）/inherit 模式/token 剔除 |
| `session-resume.test.ts` | PTY resume 注入/宽限期失败清 id 重试/bootstrap 前死进程补救（冻结路径） |
| `agent-session-store.test.ts` / `agent-sessions.test.ts` | sessionId 持久化 store、isValidSessionId、mangleClaudeProjectPath |
| `agent-runtime-dispatch-headless.test.ts` | ensurePersistentSession 单飞、dropStale、needsSpawn 收敛（mint/sysprompt/workspace 仅 spawn 一次）、token 23h 刷新、identity 换会话、crashGuard 门 |
| `agent-runtime-dispatch-stream.test.ts` | 守卫三分支（hadSend/rewrite/nudge）、abortTurnGuards、审计独立于 bus、kind→isNudge、cost 差值落库 |
| `agent-observation.test.ts` / `agent-progress.test.ts` | 帧映射/截断/脱敏/transcript、进度聚合节流/结束删改 |
| `deliver-attachments.test.ts` | 附件文本摘要拼 prompt、附件-only 消息、url 透传规则、triage 无 message |
| `p1-13-protocol.test.ts` | asClaudeStreamEvent 四型收窄、inbound 归一化、attachments 字段归一 |
| `idle-reclaimer.test.ts` / `agent-dispatch-queue.test.ts` / `agent-cost-tracker.test.ts` | 回收守卫、队列合并/去重/退避/死信/in-flight 告警、成本累计与熔断 |
| `agent-runtime-dispatch.test.ts` / `agent-runtime.test.ts` / `daemon-core.test.ts` | doDispatch 链路/成本门/死信/回复守卫/注册表 |

## 12. 文档中已知的 parity 相关缺口

- **report §8.13**（`02-daemon-completion-report.md:382-399`）逐层归因「频道 ≠ CLI」：任务定义=回复、10k 上限、产出无落地通道、白名单缺 Task/Web*、env 剥开发链、effort 降档、模型被无视、300s 沉默边界。**A 批（A1–A8）已修复**：prompt 工程师化、拆条、deliverables、白名单扩容、env 工具链、`--model` 接线、effortLevel 键名、心跳续命论证、授权方案 A。
- **report A0.4④**（`:464`）：**headless 从不刷新 workspace CLAUDE.md**——PTY 时代写入的冻结 CLAUDE.md 会被每个会话自动加载，与 append-system-prompt 产生冲突（实测 agent thinking 抱怨「two CLAUDE.md conflict」）。截至代码现状 headless 仍不写 CLAUDE.md（修复方向「同步刷新或停写」未见落地证据）。
- **report :713**：relay 模型（deepseek-v4-pro）长 Bash **不发 tool_progress 心跳** → 95s STUCK warn 出现一次；300s 沉默看门狗对 relay 后端是真实边界（官方分发版发心跳）。
- **tracker**（`02-daemon-evolution-tracker.md:14-17`）当前焦点：评估 P1 批全清，下一焦点 **P2 批（未启动）**；D5/D6/D7 远期冷冻。Step 7（T4/D4 观察帧产品化）逐项已勾但行首仍 `☐`。
- **decoupling audit**（`01-daemon-claude-decoupling-audit.md`）耦合点：spawn 参数/stdin 帧/resume 语义/MCP 注入/`total_cost_usd` 全部 Claude 私有；冻结 PTY 是 Claude TUI 键盘模拟；建议 adapter 抽象。
- **report §8.9i**：15s 启动超时硬编码（`headless.ts`，慢盘首启可能不够）→ 建议 `SLOCK_STARTUP_TIMEOUT_MS`（未落地，仍是 15000ms 字面量 `agent-runtime-dispatch-headless.ts:264`）。
- **report §10 死代码**：`restart-summary.ts` 仅冻结 PTY 用；`PTY_COMMAND` 常量残留。

## 13. `claude --help`（2.1.274）vs daemon 实际使用的旗标

**daemon 使用**：`--input-format stream-json`、`--output-format stream-json`、`--verbose`、`--allowedTools=<list>`、`--model <m>`、`--resume <id>`、`--append-system-prompt-file <file>`、`-p/--print`（one-shot）。
（注：`--append-system-prompt-file` 实际可用但**不出现在 help 里**——help 只有 `--append-system-prompt <prompt>`。）

**help 存在而 daemon 未用、与 parity 相关的旗标**：

| 旗标 | help 原文要点 | parity 意义 |
|---|---|---|
| `--permission-mode <mode>` | choices: acceptEdits/auto/bypassPermissions/manual/dontAsk/plan | plan 模式、bypass 选项 |
| `--permission-prompts <target>` | "host"(SDK host 或 --permission-prompt-tool)/"none" | 权限请求可由宿主应答——daemon 无 control 通道 |
| `--disallowedTools` | deny 列表 | 与白名单互补的收紧面 |
| `--dangerously-skip-permissions` / `--allow-dangerously-skip-permissions` | 全放行 | O12 有意移除 |
| `--settings <file-or-json>` | 附加 settings | 可隔离/注入 effort、hooks、permissions |
| `--setting-sources <sources>` | user,project,local | 可关掉 user 源 → 隔离 `~/.claude` |
| `--strict-mcp-config` / `--mcp-config` | 只走指定 MCP 配置 | 隔离用户/其它 MCP server |
| `--add-dir <dirs...>` | 额外目录工具访问 | 让文件工具够到工作区外 |
| `--include-partial-messages` | print+stream-json 下吐 delta | 进度/观察更细粒度 |
| `--forward-subagent-text` | Task 子代理文本作为 assistant/user 帧带 parent_tool_use_id | 子代理可见性 |
| `--include-hook-events` | hook 生命周期事件 | 可观察 hook 拦截（GateGuard 类） |
| `--replay-user-messages` | stdin user 消息回显 stdout | 投递确认对账 |
| `--fallback-model <model>` | 主模型超载/不可用自动回退 | relay/官方容错 |
| `--effort <level>` | low/medium/high/xhigh/max | 比 settings 文件更直接的 effort 通道 |
| `--betas` | beta headers（API key 限定） | feature flags |
| `--agents <json>` / `--agent <name>` | 自定义/选择子代理 | subagent 形态 |
| `--plugin-dir` / `--plugin-url` | 会话级插件 | 能力扩展 |
| `--session-id <uuid>` / `--fork-session` | 指定/分叉 session id | 会话确定性、隔离 fork |
| `--no-session-persistence` | 不落盘 session | 隐私/一次性 |
| `--max-budget-usd <amount>` | print 模式预算 | 成本闸（CLI 原生） |
| `--json-schema <schema>` | 结构化输出校验 | 结构化答复 |
| `--system-prompt` / `--system-prompt-snapshot` | 替换系统提示/快照复用 | 现在是 append；可完全替换 |
| `--autocompact <auto\|tokens>` | 自动压缩窗口 | 上下文管理 |
| `--tools <tools...>` | 内置工具集裁剪（≠权限） | 工具面本体控制 |
| `--disable-slash-commands` / `--restricted` / `--safe-mode` / `--bare` | 禁用技能/受限/安全/最小模式 | 隔离面 |
| `--file <specs>` / `--brief` / `--chrome` / `--cloud` / `--ide` / `--worktree` / `--tmux` / `--from-pr` / `--teleport` / `--remote-control` | 文件资源/SendUserMessage 工具/浏览器/cloud/IDE/worktree | 周边能力 |
| 后台会话族：`--bg/--background`、`agents`、`attach <id>`、`logs <id>`、`stop\|kill <id>`、`rm <id>`、`respawn` | 后台 agent 生命周期 | daemon 的 persistent 进程其实与 claude 自家 `--bg` 形态重叠 |
| `claude auth` / `setup-token` | 凭据管理 / 长效 token | agent 独立鉴权的官方通道 |

<details><summary>完整 <code>claude --help</code> 输出（2.1.274）</summary>

```
Usage: claude [options] [command] [prompt]

Claude Code - starts an interactive session by default, use -p/--print for
non-interactive output

Arguments:
  prompt                                Your prompt

Options:
  --add-dir <directories...>            Additional directories to allow tool access to
  --agent <agent>                       Agent for the current session. Overrides the 'agent' setting.
  --agents <json>                       JSON object defining custom agents
  --allow-dangerously-skip-permissions  Enable bypassing all permission checks as an option
  --allowedTools, --allowed-tools <tools...>   Comma or space-separated list of tool names to allow
  --append-system-prompt <prompt>       Append a system prompt to the default system prompt
  --autocompact <auto|tokens>           Auto-compact window size (auto, or 100k–1M tokens)
  --ax-screen-reader                    Render screen-reader friendly output
  --bg, --background                    Start the session in the background and return immediately
  --bare                                Minimal mode: skip hooks, LSP, plugin sync, attribution,
                                        auto-memory, background prefetches, keychain reads, and
                                        CLAUDE.md auto-discovery. Sets CLAUDE_CODE_SIMPLE=1.
                                        Anthropic auth strictly ANTHROPIC_API_KEY or apiKeyHelper
                                        via --settings (OAuth and keychain are never read).
  --betas <betas...>                    Beta headers to include in API requests (API key users only)
  --brief                               Enable SendUserMessage tool for agent-to-user communication
  --chrome                              Enable Claude in Chrome integration
  --cloud [description|session_id|url]  Create a cloud session
  -c, --continue                        Continue the most recent conversation in the current directory
  --dangerously-skip-permissions        Bypass all permission checks.
  -d, --debug [filter]                  Enable debug mode with optional category filtering
  --debug-file <path>                   Write debug logs to a specific file path
  --disable-slash-commands              Disable all skills
  --disallowedTools, --disallowed-tools <tools...>   Comma or space-separated list of tool names to deny
  --effort <level>                      Effort level for the current session (low, medium, high, xhigh, max)
  --environment <environment_id>        Create a new cloud session on a self-hosted environment
  --exclude-dynamic-system-prompt-sections   Move per-machine sections (cwd, env info, memory
                                             paths, git status) from the system prompt into the
                                             first user message.
  --fallback-model <model>              Enable automatic fallback to specified model(s) when the
                                        default model is overloaded or not available.
  --file <specs...>                     File resources to download at startup.
                                        Format: file_id:relative_path
  --fork-session                        When resuming, create a new session ID
  --forward-subagent-text               Forward subagent text and thinking blocks as
                                        assistant/user messages with parent_tool_use_id
  --from-pr [value]                     Resume a session linked to a PR
  -h, --help                            Display help for command
  --ide                                 Automatically connect to IDE on startup
  --include-hook-events                 Include all hook lifecycle events in the output stream
                                        (only with --output-format=stream-json)
  --include-partial-messages            Include partial message chunks as they arrive
                                        (only with --print and --output-format=stream-json)
  --input-format <format>               Input format (only with --print): "text" or "stream-json"
  --json-schema <schema>                JSON Schema for structured output validation
  --max-budget-usd <amount>             Maximum dollar amount to spend on API calls (only --print)
  --mcp-config <configs...>             Load MCP servers from JSON files or strings
  --model <model>                       Model for the current session
  -n, --name <name>                     Set a display name for this session
  --no-chrome                           Disable Claude in Chrome integration
  --no-session-persistence              Disable session persistence (only --print)
  --output-format <format>              Output format (only --print): "text"/"json"/"stream-json"
  --permission-mode <mode>              Permission mode (acceptEdits/auto/bypassPermissions/manual/dontAsk/plan)
  --permission-prompts <target>         Who answers permission prompts with --print:
                                        "host" (SDK host or --permission-prompt-tool) or "none"
  --plugin-dir <path>                   Load a plugin from a directory or .zip (repeatable)
  --plugin-url <url>                    Fetch a plugin .zip from a URL (repeatable)
  -p, --print                           Print response and exit. Skips workspace trust dialog;
                                        invalid settings files silently ignored in this mode.
  --prompt-suggestions [value]          Emits a prompt_suggestion message after each turn
  --remote-control [name]               Start an interactive session with Remote Control enabled
  --remote-control-session-name-prefix <prefix>
  --replay-user-messages                Re-emit user messages from stdin back on stdout
                                        (only with stream-json in+out)
  --restricted                          Restricted mode: removes code-running tools and WebFetch,
                                        ignores user/project/local settings (managed settings and
                                        --settings still apply; --strict-mcp-config skips MCP too),
                                        confines file tools to working dirs, refuses bypassPermissions
  -r, --resume [value]                  Resume a conversation by session ID
  --safe-mode                           Start with all customizations disabled
                                        (CLAUDE.md, skills, plugins, hooks, MCP servers, commands,
                                        agents, output styles…). Sets CLAUDE_CODE_SAFE_MODE=1.
  --session-id <uuid>                   Use a specific session ID (must be a valid UUID)
  --setting-sources <sources>           Comma-separated setting sources (user, project, local)
  --settings <file-or-json>             Path or JSON string to load additional settings
  --strict-mcp-config                   Only use MCP servers from --mcp-config
  --system-prompt <prompt>              System prompt to use for the session
  --system-prompt-snapshot <on|off>     Record system prompt once per conversation and reuse on resume
  --teleport [session]                  Resume a teleport session
  --tmux                                Create a tmux session for the worktree (requires --worktree)
  --tools <tools...>                    Specify list of available built-in tools
  --verbose                             Override verbose mode setting from config
  -v, --version                         Output the version number
  -w, --worktree [name]                 Create a new git worktree for this session

Commands:
  agents [options]                      Manage background agents
  attach <id>                           Open a background session in this terminal
  auth                                  Manage authentication
  auto-mode                             Inspect or reset auto mode classifier configuration
  doctor                                Check the health of your Claude Code installation
  gateway [options]                     Run the enterprise auth/telemetry gateway
  import [options] [source]             Import config from another AI coding agent
  install [options] [target]            Install Claude Code native build
  logs <id>                             Print a background session's recent terminal output
  mcp                                   Configure and manage MCP servers
  plugin|plugins                        Manage Claude Code plugins
  project                               Manage Claude Code project state
  respawn [options] [id]                Restart a background session
  rm <id>                               Delete a background session
  setup-token                           Set up a long-lived authentication token
  stop|kill <id>                        Stop a background session (--resume works once stopped)
  ultrareview [options] [target]        Cloud-hosted multi-agent code review
  update|upgrade                        Check for updates and install if available
```

</details>

## 14. tsc 验证

```
./packages/daemon/node_modules/.bin/tsc --noEmit -p packages/daemon/tsconfig.json
TSC_EXIT=0   → PASS（0 错）
```
