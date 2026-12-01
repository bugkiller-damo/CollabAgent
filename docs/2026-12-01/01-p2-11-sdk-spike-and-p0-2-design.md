# P2-11 选型 Spike（Agent SDK vs 自研）与全量实机探针报告（P0-2 前置）

> 日期：2026-12-01 · 承接：`docs/2026-10-29/01-claude-cli-parity-analysis.md` §4 P2-11 / P0-2 / §6 探针清单
> 被测版本：Claude Code CLI **`2.1.325`**（`C:\Users\14431\.local\bin\claude.exe`） vs `@anthropic-ai/claude-agent-sdk@0.3.333`
> 取证数据：`docs/2026-12-01/_p2-11-probes-report.json`（100% 真实 `claude.exe 2.1.325` + 本地 Mock Anthropic `/v1/messages` SSE 服务端确定性抓包）

---

## 1. P2-11 选型结论（TL;DR）

**推荐结论：继续在现有 `PersistentClaude` 上自研 `control_request`/`control_response` 协议，不引入 `@anthropic-ai/claude-agent-sdk`。**

| 评估维度 | `@anthropic-ai/claude-agent-sdk@0.3.333` | 自研 `PersistentClaude` control 通道（推荐） |
|---|---|---|
| **打包体积与 S4-D 兼容** | ❌ 主包 **5.26 MB** + 8 个平台原生二进制 `optionalDependencies`（仅 `win32-x64` 就 **416 MB**）；与 `packages/daemon` 零依赖单文件 `esbuild` CJS 打包（`pack-npm.mjs`）直接冲突 | ✅ **0 新增依赖**，~200 行纯 TS 代码，单文件 `dist-bundle/daemon.cjs` 架构零影响 |
| **许可与版本耦合** | ⚠️ `license: "SEE LICENSE IN README.md"`（Anthropic 商业条款）；且与内嵌 CLI 版本强绑定，若改传 `pathToClaudeCodeExecutable` 仍要自己管理本机 `claude.exe` | ✅ 无新许可风险；复用机主本机已安装/已登录的 `claude` CLI |
| **已有硬化资产保留** | ❌ 封装为 `AsyncIterable<SDKMessage>`，隐藏底层 `ChildProcess`；需重写 `procGen` 竞态守卫、`--resume` 宽限期兜底回队、沉默看门狗、`observeInit` 学习缓存，且 Windows 下早发 `interrupt()` 有 `0xC0000005` 已知崩溃 | ✅ 原样保留 `PersistentClaude` 全套已验证机制（含 90+ 行既有单测），本次 Windows 实测 mid-Bash / pending 审批中断均零崩溃、常驻进程可续接下一回合 |
| **协议复杂度** | SDK 封装了 control 协议 | ✅ 本次实机证实 P0-2 核心协议极小：仅 `control_request`/`control_response` 两个信封 + `can_use_tool`/`interrupt` 两个必选 subtype（+ 可选 `initialize`/`set_permission_mode`/`set_model`） |
| **审批模型适配** | ❌ SDK 无法解决 Slock 侧架构差异（见 §3.2） | ✅ 直接暴露 `onControlRequest` / `resolveControl` / `cancelTurn`，天然契合 `agent-runtime.ts` 与沉默看门狗暂停 |
| **协议漂移风险** | 低（随 SDK 升级同步） | ⚠️ 中（未公开内部协议）→ **对策**：宽松解析 + 超时/异常 fail-closed 降级为 `deny` + 保留本地 Mock `/v1/messages` 探针做 CLI 升级回归测试（全套 10s 跑完） |

---

## 2. 剩余 7 项实机探针结果汇总（#2~#8，全部闭环）

> 注：本机 `~/.claude/settings.json` 当前指向 DeepSeek（`ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic`）且 Key 返回 `401 authentication_failed`。探针使用 `--setting-sources ""` + 本地 Mock Anthropic `/v1/messages` SSE 服务端驱动**真实 `claude.exe 2.1.325`**，既零 API 消耗又能精确检查 CLI 发往模型层的原始 HTTP 请求体。

| 探针 | 结论 | 关键实测证据（`2.1.325`） | 对后续实施的影响 |
|---|---|---|---|
| **#2a `can_use_tool` 权限询问** | ✅ 实测通过（**关键纠偏**） | **`--permission-prompts host` 单独使用不会发 `control_request`**（`controlRequestCount=0`，直接自动 deny）！**必须传 `--permission-prompt-tool stdio`**。加上后 Write 触发精确 `control_request(subtype:"can_use_tool")`；回复 `behavior:"allow"` 真实创建文件（`denials:[]`），回复 `behavior:"deny"` 阻止创建并将 `message` 作为 `tool_result(is_error:true)` 返还模型。 | **P0-2 `host` 档必传 `--permission-prompt-tool stdio`**（不可只传 `--permission-prompts host`）。 |
| **#2b `interrupt` 单回合打断** | ✅ 实测通过 | ① 20s 长 Bash 执行中发 `{"type":"control_request","request_id":"...","request":{"subtype":"interrupt"}}` → **389ms** 内收到 `control_response(success, still_queued:[])` + `result(subtype:"error_during_execution", is_error:true)`，进程保持存活，Turn 2 正常续接（`exit=0`）；② `can_use_tool` 挂起期间发 `interrupt` → **51ms** 取消且未执行工具，Turn 2 正常续接；③ **不带 `--permission-prompt-tool stdio` 时 `interrupt` 同样生效（350ms）**。 | **P0-2 `cancelTurn` 在 `whitelist`/`host`/`full` 三档全适用**！注意：被主动打断的回合 `result.subtype` 是 `error_during_execution`（`is_error:true`），driver 必须依据「本回合已触发取消」将其规范化为 `status:"cancelled"`，不能当 error 重试。 |
| **#2c `initialize` / `set_permission_mode` / `set_model`** | ✅ 实测通过 | 零 LLM 调用即响应：`initialize` 返回 23 键（含 48 个 `commands`、`models`、`account`、`current_permission_mode`、`capabilities`）；`set_permission_mode("plan")` 返回 `{mode:"plan"}` 并推送 `system/status`；`set_model("sonnet[1m]")` 接受并返回 `{model:"<resolved>[1m]"}`。 | 可按需支持运行时切换权限档位/模型，无需杀温进程重建。 |
| **#3 `AskUserQuestion` + Plan 模式** | ✅ 实测通过（**重大利好**） | 传 `--permission-prompt-tool stdio` 后，`init.tools` **自动解锁 `AskUserQuestion`、`EnterPlanMode`、`ExitPlanMode`**（共 30 工具）。`AskUserQuestion` 走同一个 `control_request(subtype:"can_use_tool", tool_name:"AskUserQuestion", requires_user_interaction:true)`，主机回复 `{behavior:"allow", updatedInput:{...input, answers:{[question]: label}}}` 后，CLI 自动合成 `tool_result` 继续回合。 | **P0-2 用同一条 `can_use_tool` 通道即可同时拿下权限审批 + `AskUserQuestion` + Plan 模式**。 |
| **#4 多模态 `image` block** | ✅ 实测通过 | stdin `user` 帧 `message.content` 改传 `[{type:"image", source:{type:"base64", media_type:"image/png", data:"..."}}, {type:"text", text:"..."}]`，检查发出到 `/v1/messages` 的真实请求体，**108 字节 base64 PNG 原样透传至模型 API**，零报错。 | **P1-5 协议无阻塞**，可直接改 `PersistentClaude.send` 支持 content block 数组。 |
| **#5 `/compact` slash 命令** | ✅ 实测通过 | stdin `user` 帧 `content: "/compact"` 被 CLI **真实识别为 slash 命令**（不是字面文本），依次吐出 `system/status(compacting)` → `system/status(null)` → `system/init` → **`system/compact_boundary`**（含 `compact_metadata: {trigger:"manual", pre_tokens, post_tokens, duration_ms}`）→ `result/success`。 | **P1-9 无需走 control 帧绕路**，直接通过 `user` 帧下发 allowlist 命令 + 渲染 `compact_boundary` 即可。 |
| **#6 `--model sonnet[1m]` & `--fallback-model`** | ✅ 实测通过 | `--model sonnet[1m]` 被 `2.1.325` 接受并解析为 `claude-sonnet-5-5` 且 `modelUsage.contextWindow = 1000000`（1M 上下文）；`--fallback-model haiku` 旗标校验零错误。 | **P1-6 模型半可直接落地**：放宽 `--model` 校验允许 `[1m]` 等括号后缀（仍禁空白与 shell 元字符）+ 接线 `--fallback-model`。 |
| **#7 `-p` + stream-json 多回合常驻** | ✅ 实测通过 | 带 `-p` + `--input-format stream-json --output-format stream-json` 时，Turn 1 完成后**进程不退出**（`aliveAfterTurn1=true`），Turn 2 在同一进程与同一 `session_id` 上下文中正常执行（`msgCount=4` 记住 Turn 1 内容），stdin EOF 后 `exit=0`。 | **P2-10 可安全补上 `-p`**，对齐官方文档形态，消除未文档化依赖风险。 |
| **#8 `claude auth status`** | ✅ 存在（⚠️ 有语义陷阱） | 非交互 JSON 输出（`--json` 默认、`--text` 可选，exit 0），含 `loggedIn`/`authMethod`/`apiProvider`/`configDirectory`。**但这是纯本地配置检查**：本机 `~/.claude/settings.json` 配了已 401 的 `ANTHROPIC_AUTH_TOKEN` 且无 `.credentials.json`，它仍报 `loggedIn: true, authMethod: "oauth_token"`；此外 `--setting-sources ""` 会切断 `settings.json` 凭据（实测印证 G3 推断）。 | **P0-4 预检**可用 `claude auth status` 判「未配置凭据」，但**不能**用它替代上游 401 诊断；同时 **P1-8** 应把 `system/api_retry`（含 `error_status: 401`）纳入观察帧告警。 |

---

## 3. P0-2 协议细则与关键架构设计（供实施阶段直接落地）

### 3.1 实测精确线格式（Claude CLI `2.1.325`）

**1) 入向 `control_request`（CLI stdout → Daemon）**：
```json
{
  "type": "control_request",
  "request_id": "41c8d877-e047-4c15-8c15-824f17120ce5",
  "request": {
    "subtype": "can_use_tool",
    "tool_name": "Write",
    "display_name": "Write",
    "input": { "file_path": "...", "content": "..." },
    "description": "allowed.txt",
    "permission_suggestions": [{ "type": "setMode", "mode": "acceptEdits", "destination": "session" }],
    "tool_use_id": "toolu_stdio_1",
    "requires_user_interaction": false
  }
}
```
> 注：`AskUserQuestion` 同样是 `subtype: "can_use_tool"`，区别在于 `tool_name: "AskUserQuestion"`、`requires_user_interaction: true`、`input.questions: [{ question, header, options: [{ label, description }], multiSelect }]`。

**2) 出向 `control_response`（Daemon → CLI stdin）**：
- 批准普通工具：
  ```json
  {
    "type": "control_response",
    "response": {
      "subtype": "success",
      "request_id": "<原 request_id>",
      "response": { "behavior": "allow", "updatedInput": { "...原 input 或修改后 input..." } }
    }
  }
  ```
- 回答 `AskUserQuestion`：同上，`updatedInput` 为 `{ ...input, answers: { "<question>": "<selected label or text>" } }`。
- 拒绝工具：
  ```json
  {
    "type": "control_response",
    "response": {
      "subtype": "success",
      "request_id": "<原 request_id>",
      "response": { "behavior": "deny", "message": "Owner denied Write in Slock" }
    }
  }
  ```

**3) 出向 `control_request`（Daemon → CLI stdin，打断当前回合）**：
```json
{ "type": "control_request", "request_id": "req_int_1", "request": { "subtype": "interrupt" } }
```
CLI 返回 `{"type":"control_response","response":{"subtype":"success","request_id":"req_int_1","response":{"still_queued":[]}}}`，并紧接着以 `result(subtype:"error_during_execution", is_error:true)` 结束当前回合。

### 3.2 与现有 Bridge Interrupt 模型的架构差异（防死锁必看）

本次代码审计发现一个**关键架构差异**：

- **Bridge (SARP/LangGraph)**：`interrupt` 发生时**当前回合结束**（`turn.end status=interrupted`），释放 A1 队列槽位并持久化 `resumeToken`；用户点审批后，`agent-runtime.ts:resolveInterrupt` 通过 `dispatchToAgent` **入队一条新回合**来恢复。
- **Claude CLI**：`can_use_tool` / `AskUserQuestion` 发生时**当前回合仍在 in-flight（`busy = true`）**，CLI 进程阻塞等待 stdin 的 `control_response`。

**因此 P0-2 必须做三处精确设计**：
1. **复用 Web/Server 审批面，但分流 Daemon 内部回写路径**：
   - `interrupts:state` 快照推送、`interrupt:resolve`、`interrupt:dismiss` 的 WS 协议与 Web 审批卡**完全复用**（Claude 审批映射为 `approve`/`reject` 选项，`AskUserQuestion` 复用 options 或文本回复）；
   - 在 `agent-runtime.ts` 的 `resolveInterrupt` / `interrupt:dismiss` 中，优先检查 `session.resolveControl?.(interruptId, decision)`：命中活跃 in-flight 审批时**直接往 Claude stdin 写 `control_response`**（绝不走 `dispatchToAgent` 重新入队，否则与阻塞中的 A1 槽位死锁）。
2. **审批挂起期间暂停 300s 沉默看门狗**：
   - `PersistentClaude` 维护 `pendingControls: Map<requestId, ...>`；当 `pendingControls.size > 0` 时清除 `turnTimer`（暂停沉默超时），改挂独立的审批超时（默认如 10min，可配 `SLOCK_APPROVAL_TIMEOUT_MS`，超时自动回复 `deny` 释放回合，防止永远卡死）；
   - 进程退出/被杀时自动清理所有挂起控制项并通知上层刷新 `interrupts:state` 快照（审批卡不能成僵尸）。
3. **三档权限参数收敛**：
   - `whitelist`（默认）：不变（不传 `--permission-prompt-tool stdio`，白名单外仍自动 deny）；但支持 `cancelTurn`（`control_request/interrupt`）；
   - `host`（P0-2 解锁）：`--allowedTools=<默认白名单 + 用户 MCP>` + **`--permission-prompt-tool stdio`**（白名单内免打扰，白名单外及 `AskUserQuestion`/Plan 走 Slock 审批卡）；server/web 解除 `host` 禁用；
   - `full`：`--permission-mode bypassPermissions --allow-dangerously-skip-permissions`（不变），同样获得 `cancelTurn` 支持。

---

## 4. P0-2 落地与实机端到端验收记录（2026-12-01）

### 4.1 落地改动面

- **Daemon 配置与预设**：
  - `packages/daemon/src/config.ts`：新增 `SLOCK_APPROVAL_TIMEOUT_MS`（默认 `600_000`ms = 10 分钟）；
  - `packages/daemon/src/command-presets.ts`：`resolveClaudePermissionMode` 放开 `"host"`；`getClaudePermissionArgs({ mode: "host" })` 输出 `--allowedTools=... --permission-prompt-tool stdio`（`stdioControl: false` 供 one-shot 降级回纯白名单）；
  - `packages/daemon/src/agent-runtime-profile.ts`：`host` 档写入 `identity`（`"perm:host"`）；
  - `packages/daemon/src/claude-print.ts`：one-shot 下对 `host` 档打 warn 并传 `stdioControl: false`。
- **Control 协议核心与 Driver 适配**：
  - `packages/daemon/src/drivers/persistent-claude.ts`：实现入向 `control_request(can_use_tool)` 拦截、`pendingControls` 生命周期、挂起期暂停沉默看门狗 + 独立 `approvalTimeoutMs` 自动 deny 解挂、`resolveControl`/`dismissControls`、`sendTurn` 与三档通用 `cancelTurn`（`control_request/interrupt`，5s 宽限超时兜底杀进程并抛非重试 `agent-stopped`）；
  - `packages/daemon/src/drivers/claude-runtime.ts`：`normalizer` 支持 `turnCancelled → status:"cancelled"`；新增 `formatClaudeControlPrompt` 与 `mapSarpDecisionToClaudeControl`（覆盖常规工具 `approve/reject` 与 `AskUserQuestion` 序号/自由文本映射 `updatedInput.answers`）；挂载 `resolveLiveInterrupt`/`dismissLiveInterrupts`/`getActiveTurnContext`；
  - `packages/daemon/src/agent-runtime.ts`、`agent-runtime-dispatch.ts`、`agent-runtime-dispatch-headless.ts`、`daemon-core.ts`、`handlers/index.ts`：维护纯内存 `liveInterrupts`，在 `resolveInterrupt` / `interrupt:dismiss` 命中活跃 Claude 审批时直写 stdin 解挂（不经 A1 队列防死锁），随 `interrupts:state` 同步推送至机主浏览器。
- **Server 与 Web 闭环**：
  - `packages/server/src/routes/agents-public.ts`：解除 `permissionMode: "host"` 的 400 限制，纳入 `agent.permission_mode.change` 审计；
  - `packages/web/src/components/people/AgentOverviewTab.vue`：开放「人工审批（推荐：白名单外弹审批卡）」选项；
  - `packages/web/src/components/agent/PendingInterruptBanner.vue`：区分 Claude 实时审批提示文案；
  - `packages/web/src/lib/agent-turn-cancel.ts`：对 working 态自有 Claude agent 开放「停止当前回合」按钮。

### 4.2 实测结果（含如实披露的环境限制）

1. **静态检查与打包**：`pnpm -r typecheck` 四包 **0 errors**；触改文件 `biome check` **0 errors / 0 warnings**；`build:dist` 产出 `daemon.cjs` **839.8 KB**。
2. **单元测试**：
   - `packages/daemon`：全量 **1040/1040 活跃用例通过**（78 文件通过、3 跳过、0 失败）；
   - `packages/web`：全量 **231/231 用例通过**（27 文件）；
   - `packages/server`：本机 Docker Desktop 未运行（`:5433` Postgres 未起），`test/agents.test.ts` 连接 `:5433` 被拒（代码已同步更新）；通过 Fastify `app.inject` 直接加载真实 `agentPublicRoutes` 验证 `host` 设置（200）、`null` 清除（200）、非法值（400）、非 claude（400）与审计事件写入全部符合预期。
3. **真实 `claude.exe 2.1.325` + 生产 `createAgentRuntime` 端到端实测**（隔离 `CLAUDE_CONFIG_DIR` 避开本机 401 的 DeepSeek Key，配本地 Mock `/v1/messages` SSE）：
   - `host` 批准 `Write`：真实落盘 `e2e-approved.txt`，审批队列清零，零死锁；
   - `host` 拒绝 `Write`：未创建文件，CLI 收到 `"No writes to prod"` 错误 `tool_result`；
   - `host` `AskUserQuestion`：回复 `"2"` 自动命中第 2 选项 `"us-west-2"` 并合成标准 `tool_result`；
   - `cancelTurn` 中断 20s 长 `Bash`：**74ms** 返回 `"cancelled"`，状态回 `"idle"`，`deadLettersCount = 0`，同一温进程紧接着成功处理下一回合。
