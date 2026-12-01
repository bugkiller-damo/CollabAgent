import type { ClaudePermissionMode, RuntimeEntrypointProbe } from "@collabagent/shared";
import {
  isBridgeRuntime,
  normalizeRuntimeId,
  parseAgentDuty,
  parseClaudePermissionMode,
  WIRED_RUNTIME_IDS,
} from "@collabagent/shared";
import type { FastifyInstance } from "fastify";
import { sql } from "../db/connection.js";
import { computerOnlineFor, decorateAgentPresence, setAgentDuty } from "../lib/agent-duty.js";
import { requireOwnAgent } from "../lib/agent-helpers.js";
import { appendEvent } from "../lib/audit.js";
import { bridgeRuntimesEnabled } from "../lib/config.js";
import { getUserOrgIds, isOrgOwner } from "../lib/orgs.js";
import { isMachineOnline } from "../lib/presence.js";
import { broadcastProfileUpdate } from "../lib/profile-events.js";
import {
  agentMachineOnline,
  daemonTargetForAgent,
  findDaemonMeta,
  requestDaemonWorkspace,
  sendToAgentDaemon,
  sendToDaemon,
} from "../ws/handler.js";

/**
 * runtime_profile 可能是正确的 jsonb 对象，也可能是历史遗留的「双重编码字符串」，统一解析。
 * WP6：解析即归一 runtime——迁移前的存量行可能仍写旧别名（langchain/langgraph），
 * 下游分支/回显只见 "bridge"。
 */
function parseRuntimeProfile(v: unknown): {
  runtime?: string;
  model?: string;
  entrypoint?: string;
  permissionMode?: ClaudePermissionMode;
  projectDir?: string;
  addDirs?: string[];
} {
  const rp = (() => {
    if (!v) return {};
    if (typeof v === "string") {
      try {
        return JSON.parse(v);
      } catch {
        return {};
      }
    }
    return v;
  })() as {
    runtime?: string;
    model?: string;
    entrypoint?: string;
    permissionMode?: unknown;
    projectDir?: unknown;
    addDirs?: unknown;
  };
  if (typeof rp.runtime === "string") rp.runtime = normalizeRuntimeId(rp.runtime);
  // 非法存量值直接丢弃（P0-1：只接受白名单内的档位）
  const pm = parseClaudePermissionMode(rp.permissionMode);
  if (pm === undefined) delete rp.permissionMode;
  else rp.permissionMode = pm;
  // P0-3：projectDir/addDirs 形状归一（路径有效性 daemon 侧才判，这里只保形状）
  if (typeof rp.projectDir !== "string" || !rp.projectDir) delete rp.projectDir;
  if (Array.isArray(rp.addDirs)) {
    rp.addDirs = rp.addDirs.filter((x): x is string => typeof x === "string" && x.length > 0);
    if (!(rp.addDirs as string[]).length) delete rp.addDirs;
  } else {
    delete rp.addDirs;
  }
  return rp as {
    runtime?: string;
    model?: string;
    entrypoint?: string;
    permissionMode?: ClaudePermissionMode;
    projectDir?: string;
    addDirs?: string[];
  };
}

export async function agentPublicRoutes(app: FastifyInstance) {
  // GET /agents — 列表（按调用者所属组织过滤可见性；mine=1 时只返回自己名下的
  // ——daemon loadExistingAgents 用：daemon 只能托管自己账号下的 agent，列出组织里
  // 其它用户的 agent 会导致它误注册、hasAgent() 谎报，真正 spawn 时 403 "not your agent"）
  app.get("/agents", { preHandler: [app.authenticate] }, async (req: any) => {
    const orgIds = await getUserOrgIds(app, req.user.sub);
    if (orgIds.length === 0) return { agents: [] };
    const mine = (req.query as Record<string, string> | undefined)?.mine;
    const params: any[] = [orgIds];
    let filter = "";
    if (mine === "1" || mine === "true") {
      params.push(String(req.user.sub));
      // 必须带表别名：LEFT JOIN computers 后裸写 user_id 会歧义（a/c 两表都有），
      // 曾导致 mine=1 500、daemon 静默注册 0 个 agent（2026-08-24 实锤）。
      filter = " AND a.user_id::text = $" + params.length;
    }
    const agents = await app.pg.query<{
      id: string;
      user_id: string;
      name: string;
      display_name: string;
      description: string;
      avatar_url: string;
      status: string;
      duty: string;
      runtime_profile: unknown;
      server_id: string;
      created_at: string;
      computer_id: string | null;
      computer_name: string | null;
      computer_hostname: string | null;
      computer_machine_uuid: string | null;
    }>(
      // 计算机解析二级：① agents.computer_id 精确命中（绑定机）② NULL 兜底取属主在
      // 同 server 的任一机器行（存量数据展示）。多机时 ② 只用于展示，派发走绑定键。
      `SELECT a.id, a.user_id, a.name, a.display_name, a.description, a.avatar_url, a.status, a.duty,
              a.runtime_profile, a.server_id, a.created_at,
              c.id AS computer_id, c.name AS computer_name, c.hostname AS computer_hostname,
              c.machine_uuid AS computer_machine_uuid
         FROM agents a
         LEFT JOIN LATERAL (
           SELECT c.id, c.name, c.hostname, c.machine_uuid
             FROM computers c
            WHERE c.id = a.computer_id
               OR (a.computer_id IS NULL AND c.user_id = a.user_id AND c.server_id = a.server_id)
            ORDER BY (c.id = a.computer_id) DESC, c.last_ready_at DESC NULLS LAST
            LIMIT 1
         ) c ON true
        WHERE a.server_id::text = ANY($1)${filter}
        ORDER BY a.created_at DESC`,
      params,
    );
    return {
      agents: agents.rows.map((a) => {
        const rp = parseRuntimeProfile(a.runtime_profile);
        // P0-3：projectDir/addDirs 是机主隐私（暴露本机目录布局）——非属主行摘键
        if (String(a.user_id) !== String(req.user.sub)) {
          delete rp.projectDir;
          delete rp.addDirs;
        }
        const decorated = decorateAgentPresence(a);
        const computerOnline = a.computer_machine_uuid
          ? isMachineOnline(String(a.user_id), a.computer_machine_uuid, String(a.server_id))
          : computerOnlineFor(String(a.user_id));
        return {
          ...a,
          ...decorated,
          runtime_profile: rp,
          runtime: rp.runtime || "claude",
          model: rp.model || "sonnet",
          computer: a.computer_id
            ? {
                id: String(a.computer_id),
                name: a.computer_name || a.computer_hostname || "计算机",
                hostname: a.computer_hostname,
                online: computerOnline,
              }
            : null,
        };
      }),
    };
  });

  // POST /agents/:agentId/duty — owner 切换值班意愿
  app.post(
    "/agents/:agentId/duty",
    { preHandler: [app.authenticate, requireOwnAgent] },
    async (req: any, reply: any) => {
      const { agentId } = req.params as { agentId: string };
      const raw = (req.body || {}).duty;
      if (raw !== "on" && raw !== "off") return reply.status(400).send({ error: "duty must be on or off" });
      try {
        const result = await setAgentDuty(app.pg, { agentId, duty: raw, actorId: String(req.user.sub) });
        return result;
      } catch (err: any) {
        const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
        return reply.status(status).send({ error: err.message || "duty update failed" });
      }
    },
  );

  // POST /agents — 创建
  app.post("/agents", { preHandler: [app.authenticate] }, async (req: any, reply: any) => {
    const { name, displayName, description, avatarUrl, runtime, model, entrypoint, serverId, computerId } = req.body;
    if (!name) return reply.status(400).send({ error: "name required" });

    // serverId 显式必填（2026-09-19 取消个人空间兜底后与 computers 端点同口径）；
    // 必须是创建者所 owner 的组织——member 只能参与频道，不可向 server 添加 agent
    if (!serverId) return reply.status(400).send({ error: "serverId required" });
    if (!(await isOrgOwner(app, String(serverId), req.user.sub)))
      return reply.status(403).send({ error: "only org owner can add agents" });
    const orgId = String(serverId);

    // WP6：入口先归一——旧别名（langchain/langgraph）一律按 bridge 处理，
    // 后续 flag 门禁、entrypoint 匹配、持久化只见归一值。
    const runtimeId = normalizeRuntimeId(String(runtime || "claude")) ?? "claude";
    const isBridge = isBridgeRuntime(runtimeId);
    // Phase 4：bridge runtime 由 SLOCK_BRIDGE_RUNTIMES rollout 开关门禁
    // （daemon entrypoint probe 全链路 E2E 后才开）；二进制 runtime 仍走 WIRED。
    if (isBridge ? !bridgeRuntimesEnabled() : !(WIRED_RUNTIME_IDS as readonly string[]).includes(runtimeId)) {
      return reply.status(400).send({ error: "runtime not wired", runtime: runtimeId });
    }
    // Phase 4：bridge runtime 必须显式指定 manifest entrypoint id；
    // claude 等非 bridge runtime 携带 entrypoint 仍是静态无效组合，fail-fast。
    const entrypointId = typeof entrypoint === "string" && entrypoint.trim() ? entrypoint.trim() : "";
    if (isBridge && !entrypointId) {
      return reply.status(400).send({ error: "entrypoint required for runtime", runtime: runtimeId });
    }
    if (!isBridge && entrypointId) {
      return reply.status(400).send({ error: "entrypoint not allowed for runtime", runtime: runtimeId });
    }

    // 2026-09-19 server-scoped computers：目标 server 必须有我的计算机行（已注册，
    // 不强求在线）。单机自动绑定；多机须显式 computerId；绑定行必须同 (user,server)。
    const machines = await app.pg.query<{ id: string; machine_uuid: string; name: string; hostname: string | null }>(
      `SELECT id, machine_uuid, name, hostname FROM computers
        WHERE user_id::text = $1 AND server_id = $2
        ORDER BY last_ready_at DESC NULLS LAST, created_at ASC`,
      [req.user.sub, orgId],
    );
    if (machines.rows.length === 0) {
      return reply.status(400).send({
        error: "register a computer in this server first (run the daemon with a token scoped to this server)",
        code: "no_computer_in_server",
      });
    }
    let bound: (typeof machines.rows)[number] | undefined;
    if (computerId) {
      bound = machines.rows.find((m) => String(m.id) === String(computerId));
      if (!bound) {
        return reply.status(400).send({
          error: "computerId does not match any of your computers registered in this server",
          candidates: machines.rows.map((m) => ({ id: m.id, name: m.name, hostname: m.hostname })),
        });
      }
    } else if (machines.rows.length === 1) {
      bound = machines.rows[0];
    } else {
      return reply.status(400).send({
        error: "multiple computers registered in this server — computerId required",
        code: "computer_required",
        candidates: machines.rows.map((m) => ({ id: m.id, name: m.name, hostname: m.hostname })),
      });
    }

    // runtime 探测用绑定机的 meta（该机的连接须同 scope 才算归属——metaForRow 同口径内联）
    const boundKey = `${req.user.sub}:${bound.machine_uuid}`;
    const meta = (() => {
      const m = findDaemonMeta(boundKey);
      return m && (!m.serverId || m.serverId === orgId) ? m : undefined;
    })();
    // Phase 4：bridge runtime 以目标机的 live entrypoint probe 为准——
    // meta 按 machineKey 隔离，computer A 的条目天然不能用于 computer B；
    // meta 缺失（离线/旧 daemon）→ fail closed。
    let bridgeEntrypoint: RuntimeEntrypointProbe | undefined;
    if (isBridge) {
      // WP6：probe 归一比较——旧 daemon 上报的 entrypoint.runtime 仍是旧别名，
      // 须与归一后的 runtimeId 比（旧 probe "langgraph" 可满足 "bridge" 请求）。
      bridgeEntrypoint = meta?.entrypoints?.find(
        (e) => e.id === entrypointId && normalizeRuntimeId(e.runtime) === runtimeId,
      );
      if (!bridgeEntrypoint) {
        return reply.status(400).send({
          error: "entrypoint not available on this computer",
          code: "entrypoint_unavailable",
          runtime: runtimeId,
          entrypoint: entrypointId,
        });
      }
      // installed / installed_unsupported 都是「探测通过」——后者表示官方目录
      // 未接线，rollout flag 正是「未接线也可创建」的开关；其余状态 fail closed。
      if (bridgeEntrypoint.status !== "installed" && bridgeEntrypoint.status !== "installed_unsupported") {
        return reply.status(400).send({
          error: `entrypoint probe not ready: ${bridgeEntrypoint.errorCode || bridgeEntrypoint.status}`,
          code: "entrypoint_not_ready",
          runtime: runtimeId,
          entrypoint: entrypointId,
          entrypointStatus: bridgeEntrypoint.status,
        });
      }
      // 模型策略：fixed 锁死默认模型（API 显式覆盖即拒）；
      // select 限 allowlist（空名单退化为只允许 defaultModel）。
      if (bridgeEntrypoint.modelMode === "fixed") {
        if (model && String(model) !== bridgeEntrypoint.defaultModel) {
          return reply.status(400).send({
            error: "model fixed by entrypoint",
            code: "model_fixed",
            runtime: runtimeId,
            entrypoint: entrypointId,
          });
        }
      } else {
        const allowed = bridgeEntrypoint.models?.length
          ? bridgeEntrypoint.models
          : bridgeEntrypoint.defaultModel
            ? [bridgeEntrypoint.defaultModel]
            : [];
        if (model && allowed.length && !allowed.includes(String(model))) {
          return reply.status(400).send({
            error: "model not allowed by entrypoint",
            code: "model_not_allowed",
            runtime: runtimeId,
            entrypoint: entrypointId,
          });
        }
      }
    } else if (meta) {
      const probe = meta.runtimes.find((r) => r.id === runtimeId);
      if (probe && probe.status !== "installed") {
        return reply.status(400).send({
          error: probe.status === "not_installed" ? "runtime not installed" : "runtime not wired",
          runtime: runtimeId,
        });
      }
    }
    // bridge 的落库模型由 entrypoint 策略解析：缺省取 defaultModel。
    const resolvedModel = isBridge ? String(model || bridgeEntrypoint!.defaultModel || "") : String(model || "sonnet");

    const result = await app.pg.query<{
      id: string;
      user_id: string;
      name: string;
      display_name: string;
      description: string;
      avatar_url: string;
      runtime_profile: unknown;
    }>(
      "INSERT INTO agents (user_id, server_id, computer_id, name, display_name, description, avatar_url, runtime_profile) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb) RETURNING *",
      [
        req.user.sub,
        orgId,
        bound.id,
        name,
        displayName || name,
        description || "",
        avatarUrl || null,
        sql.json({
          runtime: runtimeId,
          model: resolvedModel,
          // Phase 1：bridge runtime 的本机 manifest 入口 ID（非命令/路径）；
          // claude 等无 entrypoint 的 runtime 不落该键。
          ...(entrypointId ? { entrypoint: entrypointId } : {}),
        }),
      ],
    );
    const agent = result.rows[0] as any;

    // Auto-start: notify this agent's owning daemon to spawn it（不广播——见 agents.ts
    // 对应 call site 的注释：广播会让别的 daemon 误注册这个 agent，hasAgent() 谎报，
    // 真正 @/派发时在 spawn 阶段 403 "not your agent"）。投递精确到绑定机的 machineKey。
    sendToDaemon(
      boundKey,
      {
        type: "agent:start",
        agent: {
          id: agent.id,
          name: agent.name,
          displayName: agent.display_name,
          runtime: runtimeId,
          model: resolvedModel,
          ...(entrypointId ? { entrypoint: entrypointId } : {}),
        },
        config: { runtime_profile: agent.runtime_profile },
      },
      { scope: orgId },
    );

    return { agent };
  });

  // PATCH /agents/:agentId — 编辑（资料 + 运行时）
  app.patch("/agents/:agentId", { preHandler: [app.authenticate, requireOwnAgent] }, async (req: any, reply: any) => {
    const { agentId } = req.params;
    // P0.11：所有权校验收敛到 requireOwnAgent（与 /internal/agent 侧对齐）。此前只有
    // org 成员校验——共享 org 内任何成员都能改他人 agent（改 runtime/model 即重推
    // agent:start），是水平越权。web 侧编辑/删除本就按 ownedByMe 门控，服务端滞后。
    const existing = await app.pg.query<{
      duty: string;
      runtime_profile: unknown;
      computer_id: string | null;
      server_id: string;
      user_id: string;
    }>("SELECT duty, runtime_profile, computer_id, server_id, user_id FROM agents WHERE id = $1", [agentId]);
    const wasOff = parseAgentDuty(existing.rows[0]?.duty) === "off";
    const {
      name,
      displayName,
      description,
      avatarUrl,
      runtime,
      model,
      entrypoint,
      allowTerminalWatch,
      consentChannelInvite,
      permissionMode,
      projectDir,
      addDirs,
    } = req.body || {};
    const sets: string[] = [];
    const params: any[] = [];
    let p = 1;
    if (allowTerminalWatch !== undefined) {
      if (typeof allowTerminalWatch !== "boolean") {
        return reply.status(400).send({ error: "allowTerminalWatch must be boolean" });
      }
      sets.push(`allow_terminal_watch = $${p++}`);
      params.push(allowTerminalWatch);
    }
    if (consentChannelInvite !== undefined) {
      if (typeof consentChannelInvite !== "boolean") {
        return reply.status(400).send({ error: "consentChannelInvite must be boolean" });
      }
      sets.push(`consent_channel_invite = $${p++}`);
      params.push(consentChannelInvite);
    }
    if (name !== undefined) {
      sets.push(`name = $${p++}`);
      params.push(name);
    }
    if (displayName !== undefined) {
      sets.push(`display_name = $${p++}`);
      params.push(displayName);
    }
    if (description !== undefined) {
      sets.push(`description = $${p++}`);
      params.push(description);
    }
    if (avatarUrl !== undefined) {
      sets.push(`avatar_url = $${p++}`);
      params.push(avatarUrl);
    }
    let pmChange: { from: string; to: string } | undefined;
    let dirChange: { from: unknown; to: unknown } | undefined;
    if (
      runtime !== undefined ||
      model !== undefined ||
      entrypoint !== undefined ||
      permissionMode !== undefined ||
      projectDir !== undefined ||
      addDirs !== undefined
    ) {
      // Phase 1：runtime_profile 整体重写时保留未提及的键——只改 model 不能抹掉
      // 已存的 entrypoint；entrypoint: null/"" 视为显式清除。
      const prevRp = parseRuntimeProfile(existing.rows[0]?.runtime_profile);
      // P0-1：permissionMode 档位解析——undefined 沿用存量，null/"" 显式清除回默认；
      // host 依赖 P0-2 control 协议暂未开放；其余非法值 400。
      let nextPermissionMode: ClaudePermissionMode | undefined;
      if (permissionMode === undefined) nextPermissionMode = prevRp.permissionMode;
      else if (permissionMode === null || permissionMode === "") nextPermissionMode = undefined;
      else if (permissionMode === "host") {
        return reply
          .status(400)
          .send({ error: "permissionMode host not supported yet", code: "permission_mode_unsupported" });
      } else {
        const pm = parseClaudePermissionMode(permissionMode);
        if (!pm) {
          return reply.status(400).send({ error: "invalid permissionMode", code: "permission_mode_invalid" });
        }
        nextPermissionMode = pm;
      }
      // P0-3：projectDir/addDirs 解析——server 只校验形状（路径在 daemon 机上才有意义）：
      // 绝对路径形态（POSIX / 或 Windows 盘符 / UNC）、≤1024、无 NUL/换行/引号；
      // undefined 沿用存量，null/"" 显式清除，addDirs:[] 也清。
      const pathShape = (s: unknown): s is string =>
        typeof s === "string" &&
        s.length <= 1024 &&
        !/[\0\n\r"]/.test(s) &&
        (/^[A-Za-z]:[\\/]/.test(s) || s.startsWith("/") || s.startsWith("\\\\"));
      let nextProjectDir: string | undefined;
      if (projectDir === undefined) nextProjectDir = prevRp.projectDir;
      else if (projectDir === null || projectDir === "") nextProjectDir = undefined;
      else if (!pathShape(projectDir)) {
        return reply.status(400).send({ error: "invalid projectDir", code: "project_dir_invalid" });
      } else nextProjectDir = projectDir;
      let nextAddDirs: string[] | undefined;
      if (addDirs === undefined) nextAddDirs = prevRp.addDirs;
      else if (addDirs === null || (Array.isArray(addDirs) && addDirs.length === 0)) nextAddDirs = undefined;
      else if (!Array.isArray(addDirs) || addDirs.length > 10 || addDirs.some((d) => !pathShape(d))) {
        return reply.status(400).send({ error: "invalid addDirs", code: "project_dir_invalid" });
      } else nextAddDirs = addDirs;
      const nextEntrypoint =
        entrypoint === undefined
          ? prevRp.entrypoint
          : typeof entrypoint === "string" && entrypoint.trim()
            ? entrypoint.trim()
            : undefined;
      // WP6：请求值与存量值同归一（prevRp.runtime 经 parseRuntimeProfile 已归一）——
      // PATCH 只改 model 也不会把迁移前的旧别名原样写回。
      const nextRuntime =
        (typeof runtime === "string" ? normalizeRuntimeId(runtime) : undefined) ?? prevRp.runtime ?? "claude";
      const nextModel = model || prevRp.model || "sonnet";
      // P0-1：档位只对 claude runtime 有意义——显式给非 claude 设档报 400；
      // runtime 切到非 claude 时静默清掉存量键（不携带不残留，与 entrypoint 同规则）。
      if (nextRuntime !== "claude") {
        if (permissionMode !== undefined && permissionMode !== null && permissionMode !== "") {
          return reply
            .status(400)
            .send({ error: "permissionMode only applies to claude runtime", code: "permission_mode_runtime" });
        }
        // P0-3：projectDir/addDirs 同规则——显式非空值设到非 claude → 400；runtime 切走静默丢键
        if (projectDir !== undefined && projectDir !== null && projectDir !== "") {
          return reply
            .status(400)
            .send({ error: "projectDir only applies to claude runtime", code: "project_dir_runtime" });
        }
        if (addDirs !== undefined && addDirs !== null && !(Array.isArray(addDirs) && addDirs.length === 0)) {
          return reply
            .status(400)
            .send({ error: "addDirs only applies to claude runtime", code: "project_dir_runtime" });
        }
        nextPermissionMode = undefined;
        nextProjectDir = undefined;
        nextAddDirs = undefined;
      }
      // 与 POST 同一规则：claude 等无 bridge entrypoint 的 runtime 不得携带/残留该键
      if (nextEntrypoint && !isBridgeRuntime(nextRuntime)) {
        return reply.status(400).send({ error: "entrypoint not allowed for runtime", runtime: nextRuntime });
      }
      // Phase 4：PATCH 与 POST 同一门禁——把既有 agent 改成 bridge runtime（或在
      // bridge runtime 上换 entrypoint/model）同样按绑定机 live probe 复核。
      let bridgeEp: RuntimeEntrypointProbe | undefined;
      if (isBridgeRuntime(nextRuntime)) {
        if (!bridgeRuntimesEnabled()) {
          return reply.status(400).send({ error: "runtime not wired", runtime: nextRuntime });
        }
        if (!nextEntrypoint) {
          return reply.status(400).send({ error: "entrypoint required for runtime", runtime: nextRuntime });
        }
        const prev = existing.rows[0];
        const comp = prev?.computer_id
          ? await app.pg.query<{ machine_uuid: string; user_id: string; server_id: string }>(
              "SELECT machine_uuid, user_id, server_id FROM computers WHERE id = $1",
              [prev.computer_id],
            )
          : { rows: [] };
        const crow = comp.rows[0];
        const meta =
          crow && String(crow.user_id) === String(prev?.user_id)
            ? (() => {
                const m = findDaemonMeta(`${crow.user_id}:${crow.machine_uuid}`);
                return m && (!m.serverId || m.serverId === String(crow.server_id)) ? m : undefined;
              })()
            : undefined;
        const ep = meta?.entrypoints?.find(
          (e) => e.id === nextEntrypoint && normalizeRuntimeId(e.runtime) === nextRuntime,
        );
        bridgeEp = ep;
        if (!ep) {
          return reply.status(400).send({
            error: "entrypoint not available on this computer",
            code: "entrypoint_unavailable",
            runtime: nextRuntime,
            entrypoint: nextEntrypoint,
          });
        }
        if (ep.status !== "installed" && ep.status !== "installed_unsupported") {
          return reply.status(400).send({
            error: `entrypoint probe not ready: ${ep.errorCode || ep.status}`,
            code: "entrypoint_not_ready",
            runtime: nextRuntime,
            entrypoint: nextEntrypoint,
            entrypointStatus: ep.status,
          });
        }
        if (ep.modelMode === "fixed") {
          if (model !== undefined && String(model) !== ep.defaultModel) {
            return reply.status(400).send({
              error: "model fixed by entrypoint",
              code: "model_fixed",
              runtime: nextRuntime,
              entrypoint: nextEntrypoint,
            });
          }
        } else {
          const allowed = ep.models?.length ? ep.models : ep.defaultModel ? [ep.defaultModel] : [];
          if (allowed.length && !allowed.includes(String(nextModel))) {
            return reply.status(400).send({
              error: "model not allowed by entrypoint",
              code: "model_not_allowed",
              runtime: nextRuntime,
              entrypoint: nextEntrypoint,
            });
          }
        }
      }
      // fixed entrypoint：模型随 entrypoint 收敛到默认（换 entrypoint 时旧 model 不残留）
      const finalModel = bridgeEp?.modelMode === "fixed" && bridgeEp.defaultModel ? bridgeEp.defaultModel : nextModel;
      sets.push(`runtime_profile = $${p++}::jsonb`);
      params.push(
        sql.json({
          runtime: nextRuntime,
          model: finalModel,
          ...(nextEntrypoint ? { entrypoint: nextEntrypoint } : {}),
          ...(nextPermissionMode ? { permissionMode: nextPermissionMode } : {}),
          ...(nextProjectDir ? { projectDir: nextProjectDir } : {}),
          ...(nextAddDirs ? { addDirs: nextAddDirs } : {}),
        }),
      );
      // P0-1：生效档位变化（undefined ≡ whitelist）记一条审计事件，随 UPDATE 同事务提交
      const prevMode = prevRp.permissionMode ?? "whitelist";
      const nextMode = nextPermissionMode ?? "whitelist";
      if (prevMode !== nextMode) pmChange = { from: prevMode, to: nextMode };
      // P0-3：目录变化同事务另一条审计（与 permission_mode 事件共用一个 tx）
      const prevDirs = { projectDir: prevRp.projectDir ?? null, addDirs: prevRp.addDirs ?? null };
      const nextDirs = { projectDir: nextProjectDir ?? null, addDirs: nextAddDirs ?? null };
      if (JSON.stringify(prevDirs) !== JSON.stringify(nextDirs)) dirChange = { from: prevDirs, to: nextDirs };
    }
    if (sets.length === 0) return reply.status(400).send({ error: "no fields" });
    params.push(agentId);
    const updateSql = `UPDATE agents SET ${sets.join(", ")} WHERE id = $${p} RETURNING *`;
    // P0-1/P0-3：profile 键实际变化时 UPDATE + 审计事件一个事务提交；无变化走原有裸 UPDATE
    const r =
      pmChange || dirChange
        ? await app.pg.transaction(async (tx: any) => {
            const ur = await tx.query(updateSql, params);
            if (ur.rows.length) {
              if (pmChange) {
                await appendEvent(tx, {
                  actorId: req.user.sub,
                  actorType: "human",
                  verb: "agent.permission_mode.change",
                  objectType: "agent",
                  objectId: agentId,
                  payload: { name: ur.rows[0].name, from: pmChange!.from, to: pmChange!.to },
                });
              }
              if (dirChange) {
                await appendEvent(tx, {
                  actorId: req.user.sub,
                  actorType: "human",
                  verb: "agent.project_dir.change",
                  objectType: "agent",
                  objectId: agentId,
                  payload: { name: ur.rows[0].name, from: dirChange!.from, to: dirChange!.to },
                });
              }
            }
            return ur;
          })
        : await app.pg.query(updateSql, params);
    if (r.rows.length === 0) return reply.status(404).send({ error: "agent not found" });

    const agent = r.rows[0] as any;
    const rp = parseRuntimeProfile(agent.runtime_profile);
    // 资料字段变更 → 广播 profile:update（频道成员缓存就地回写，头像/显示名不落刷新）。
    // 仅 runtime/consent 等开关类 PATCH 不广播——成员缓存里没有这些字段的镜像。
    if (name !== undefined || displayName !== undefined || avatarUrl !== undefined) {
      await broadcastProfileUpdate(app.pg, {
        memberType: "agent",
        memberId: String(agent.id),
        handle: agent.name,
        displayName: agent.display_name || "",
        avatarUrl: agent.avatar_url ?? null,
        ownerUserId: String(agent.user_id),
        serverId: agent.server_id ? String(agent.server_id) : null,
      });
    }
    // 停班中禁止 agent:start，否则会把人重新注册进 daemon
    if (!wasOff && parseAgentDuty(agent.duty) !== "off") {
      await sendToAgentDaemon(app.pg, agent, {
        type: "agent:start",
        agentId: agent.id,
        config: {
          name: agent.name,
          displayName: agent.display_name,
          description: agent.description,
          runtime: rp.runtime,
          model: rp.model,
          ...(rp.entrypoint ? { entrypoint: rp.entrypoint } : {}),
          ...(rp.permissionMode ? { permissionMode: rp.permissionMode } : {}),
          ...(rp.projectDir ? { projectDir: rp.projectDir } : {}),
          ...(rp.addDirs ? { addDirs: rp.addDirs } : {}),
        },
      });
    }
    return { agent: { ...decorateAgentPresence(agent), runtime_profile: rp, runtime: rp.runtime, model: rp.model } };
  });

  // DELETE /agents/:agentId — 删除（连带频道成员关系；保留历史消息）
  app.delete("/agents/:agentId", { preHandler: [app.authenticate, requireOwnAgent] }, async (req: any, reply: any) => {
    const { agentId } = req.params;
    // P0.11：requireOwnAgent 已保证 agent 存在且属于调用者。绑定信息先取出——
    // 行删后 computer_id 随之消失，stop 事件的投递目标要靠它解析。
    const row = await app.pg.query<{ user_id: string; server_id: string; computer_id: string | null }>(
      "SELECT user_id, server_id, computer_id FROM agents WHERE id = $1",
      [agentId],
    );
    const agent = row.rows[0];
    // agent_credentials / agent_logins / dispatches 对 agents 均无 ON DELETE
    // CASCADE——与 orgs.ts 删服级联、test helpers 同口径显式删，缺一即 23503；
    // agent_cost_daily 随 FK CASCADE；历史消息（sender_id 多态无 FK）按口径保留。
    let removed: { channel_id: string }[];
    try {
      removed = await app.pg.transaction(async (tx) => {
        await tx.query("DELETE FROM agent_credentials WHERE agent_id = $1", [agentId]);
        await tx.query("DELETE FROM agent_logins WHERE agent_id = $1", [agentId]);
        await tx.query("DELETE FROM dispatches WHERE from_agent_id = $1 OR to_agent_id = $1", [agentId]);
        const r = await tx.query<{ channel_id: string }>(
          "DELETE FROM channel_members WHERE member_id = $1 AND member_type = 'agent' RETURNING channel_id",
          [agentId],
        );
        await tx.query("DELETE FROM agents WHERE id = $1", [agentId]);
        return r.rows;
      });
    } catch (e) {
      // 残余竞态窗（删 credentials 后、删 agents 前 daemon 重新签发/dispatch 插入）
      // → FK 23503 → 409 让客户端重试；此刻事务已回滚，agent 原样保留
      if ((e as { code?: string })?.code === "23503")
        return reply.status(409).send({ error: "agent busy, please retry" });
      throw e;
    }
    if (removed.length > 0) {
      const { invalidateMember } = await import("../lib/access.js");
      for (const r of removed) invalidateMember(String(r.channel_id), String(agentId));
    }
    if (agent) await sendToAgentDaemon(app.pg, agent, { type: "agent:stop", agentId });
    return { ok: true };
  });

  // GET /agents/:agentId/workspace?path=MEMORY.md — owner 读本机工作区（daemon 白名单）
  app.get(
    "/agents/:agentId/workspace",
    { preHandler: [app.authenticate, requireOwnAgent] },
    async (req: any, reply: any) => {
      const { agentId } = req.params as { agentId: string };
      const path = typeof req.query?.path === "string" ? req.query.path : undefined;
      const agent = await app.pg.query<{
        name: string;
        user_id: string;
        server_id: string;
        computer_id: string | null;
      }>("SELECT name, user_id, server_id, computer_id FROM agents WHERE id = $1", [agentId]);
      if (agent.rows.length === 0) return reply.status(404).send({ error: "agent not found" });
      const row = agent.rows[0]!;
      // 工作区在绑定机上——在线判定与请求目标都按绑定机解析（连接须在 agent scope）
      if (!(await agentMachineOnline(app.pg, row))) {
        return reply.status(503).send({ error: "computer offline", exists: false, files: [] });
      }
      const target = await daemonTargetForAgent(app.pg, row);
      const result = await requestDaemonWorkspace(target, row.name, path, 4000, { scope: String(row.server_id) });
      if (!result) return reply.status(504).send({ error: "workspace timeout", exists: false, files: [] });
      if (result.error && result.error !== "not found") {
        const status = result.error === "path not allowed" ? 400 : result.error === "file too large" ? 413 : 404;
        return reply.status(status).send({
          error: result.error,
          exists: result.exists,
          files: result.files || [],
          path: result.path,
        });
      }
      return {
        exists: result.exists,
        files: result.files || [],
        path: result.path,
        content: result.content,
        bytes: result.bytes,
      };
    },
  );
}
