import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  api,
  cleanupTestData,
  closeSql,
  ensureTestComputer,
  makeOrgOwner,
  registerUser,
  sql,
  uniqHandle,
} from "./helpers.js";

afterAll(async () => {
  await cleanupTestData();
  await closeSql();
});

describe("agent/profile/org: 综合集成测试", () => {
  let ck: string, cs: string, handle: string, uid: string;

  beforeAll(async () => {
    const u = await registerUser();
    ck = u.cookie;
    cs = u.csrf;
    handle = u.handle;
    uid = u.userId;
  });

  it("GET /api/agents — 列取", async () => {
    const r = await api("/api/agents", { cookie: ck });
    expect(r.status).toBe(200);
    expect(Array.isArray(r.data.agents)).toBe(true);
  });

  it("GET /api/profile/me — 当前用户", async () => {
    const r = await api("/api/profile/me", { cookie: ck });
    expect(r.status).toBe(200);
    expect(r.data.user).toHaveProperty("handle");
  });

  it("PATCH /api/profile — 更新资料", async () => {
    const r = await api("/api/profile", {
      method: "PATCH",
      cookie: ck,
      csrf: cs,
      body: { displayName: "UPD", description: "d" },
    });
    expect(r.status).toBe(200);
    expect(r.data.user.displayName).toBe("UPD");
  });

  it("GET /api/profile/export — 数据导出", async () => {
    const r = await api("/api/profile/export", { cookie: ck });
    expect(r.status).toBe(200);
    expect(r.data).toHaveProperty("profile");
    expect(r.data).toHaveProperty("messages");
  });

  it("GET /api/profile/tokens — 令牌列表", async () => {
    expect((await api("/api/profile/tokens", { cookie: ck })).data.tokens).toBeInstanceOf(Array);
  });

  it("POST /api/profile/machine-token — 生成令牌", async () => {
    const comp = await ensureTestComputer({ userId: uid, cookie: ck });
    const r = await api("/api/profile/machine-token", {
      method: "POST",
      cookie: ck,
      csrf: cs,
      body: { serverId: comp.serverId },
    });
    expect(r.status).toBe(200);
    expect(r.data.token).toMatch(/^sk_machine_/);
  });

  it("POST /api/agents + machine-token 缺 serverId → 400（个人空间兜底取消）", async () => {
    const ag = await api("/api/agents", {
      method: "POST",
      cookie: ck,
      csrf: cs,
      body: { name: "zz_nosid_" + Date.now().toString(36) },
    });
    expect(ag.status).toBe(400);
    expect(ag.data.error).toMatch(/serverId/);
    const mt = await api("/api/profile/machine-token", { method: "POST", cookie: ck, csrf: cs, body: {} });
    expect(mt.status).toBe(400);
    expect(mt.data.error).toMatch(/serverId/);
  });

  it("POST /api/profile/change-password — 修改密码", async () => {
    const r = await api("/api/profile/change-password", {
      method: "POST",
      cookie: ck,
      csrf: cs,
      body: { oldPassword: "Test1234", newPassword: "NewPass5678" },
    });
    expect(r.status).toBe(200);
    // P1.31：注册即签 token 现携带 tv——change-password 轮换 token_version 后旧凭据
    // 立即失效（此前 register RETURNING 漏 token_version，tv 校验被跳过，旧 cookie 误存活；
    // 本用例此前正依赖该缺口）。每次改密后需重新登录刷新 cookie/csrf。
    const relogin = await api("/api/auth/login", { method: "POST", body: { handle, password: "NewPass5678" } });
    expect(relogin.status).toBe(200);
    ck = relogin.cookieHeader;
    cs = relogin.data.csrf;
    const back = await api("/api/profile/change-password", {
      method: "POST",
      cookie: ck,
      csrf: cs,
      body: { oldPassword: "NewPass5678", newPassword: "Test1234" },
    });
    expect(back.status).toBe(200);
    const relogin2 = await api("/api/auth/login", { method: "POST", body: { handle, password: "Test1234" } });
    expect(relogin2.status).toBe(200);
    ck = relogin2.cookieHeader;
    cs = relogin2.data.csrf;
  });

  it("改密码旧密码错误 401", async () => {
    expect(
      (
        await api("/api/profile/change-password", {
          method: "POST",
          cookie: ck,
          csrf: cs,
          body: { oldPassword: "wrong", newPassword: "NewPass5678" },
        })
      ).status,
    ).toBe(401);
  });

  it("GET /api/orgs — 组织列表", async () => {
    const r = await api("/api/orgs", { cookie: ck });
    expect(r.status).toBe(200);
    expect(r.data.orgs[0]).toHaveProperty("name");
    expect(r.data.orgs[0]).toHaveProperty("role");
  });

  it("GET /api/orgs/:id/members — 成员", async () => {
    const orgs = (await api("/api/orgs", { cookie: ck })).data.orgs;
    if (!orgs.length) return;
    const r = await api(`/api/orgs/${orgs[0].id}/members`, { cookie: ck });
    expect(r.status).toBe(200);
    expect(r.data.members).toBeInstanceOf(Array);
  });

  it("GET /api/server/info — 服务器信息", async () => {
    const r = await api("/api/server/info", { cookie: ck });
    expect(r.status).toBe(200);
    expect(r.data).toHaveProperty("channels");
  });

  it("旧版 /internal/agent 顶层路由已下线（P0.4）", async () => {
    expect((await api("/internal/agent/", { cookie: ck })).status).toBe(404);
    expect((await api("/internal/agent/channel/00000000-0000-0000-0000-000000000000", { cookie: ck })).status).toBe(
      404,
    );
    expect(
      (
        await api("/internal/agent/", {
          method: "POST",
          cookie: ck,
          csrf: cs,
          body: { name: "x", serverId: "00000000-0000-0000-0000-000000000000" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api("/internal/agent/00000000-0000-0000-0000-000000000000", {
          method: "PATCH",
          cookie: ck,
          csrf: cs,
          body: { runtime: "claude" },
        })
      ).status,
    ).toBe(404);
  });

  it("POST /api/agents/:id/duty — owner 可停班/值班", async () => {
    const name = "duty_" + Date.now().toString(36);
    const comp = await ensureTestComputer({ userId: uid, cookie: ck });
    const created = await api("/api/agents", {
      method: "POST",
      cookie: ck,
      csrf: cs,
      body: { name, displayName: "Duty", serverId: comp.serverId },
    });
    expect(created.status).toBe(200);
    const id = created.data.agent.id as string;
    const off = await api(`/api/agents/${id}/duty`, { method: "POST", cookie: ck, csrf: cs, body: { duty: "off" } });
    expect(off.status).toBe(200);
    expect(off.data.duty).toBe("off");
    expect(off.data.presence).toBe("off_duty");
    expect(off.data.isOnline).toBe(false);
    const listed = await api("/api/agents", { cookie: ck });
    const row = (listed.data.agents as any[]).find((a) => a.id === id);
    expect(row.duty).toBe("off");
    expect(row.presence).toBe("off_duty");
    const on = await api(`/api/agents/${id}/duty`, { method: "POST", cookie: ck, csrf: cs, body: { duty: "on" } });
    expect(on.status).toBe(200);
    expect(on.data.duty).toBe("on");
    expect(["idle", "computer_offline"]).toContain(on.data.presence);
    const bad = await api(`/api/agents/${id}/duty`, { method: "POST", cookie: ck, csrf: cs, body: { duty: "maybe" } });
    expect(bad.status).toBe(400);
  });
});

// P0.4：join/leave 租户收敛——频道名只在 (server_id, lower(name)) 内唯一，
// 裸名解析不得命中其他租户的同名频道（跨租户串频道）。
describe("P0.4: agent join/leave 租户收敛", () => {
  async function mkAgent(u: { userId: string; cookie: string; csrf: string }) {
    const comp = await ensureTestComputer(u);
    const r = await api("/api/agents", {
      method: "POST",
      cookie: u.cookie,
      csrf: u.csrf,
      body: { name: "join_" + uniqHandle(), displayName: "JoinTest", serverId: comp.serverId },
    });
    expect(r.status).toBe(200);
    return r.data.agent as { id: string; server_id: string };
  }

  async function mkChannel(cookie: string, csrf: string, body: Record<string, unknown>) {
    const r = await api("/api/channels", { method: "POST", cookie, csrf, body });
    expect(r.status).toBe(200);
    return r.data.channel as { id: string; server_id: string };
  }

  async function agentChannelIds(agentId: string): Promise<string[]> {
    const rows =
      await sql`SELECT channel_id::text AS id FROM channel_members WHERE member_id = ${agentId} AND member_type = 'agent'`;
    return rows.map((r: any) => String(r.id));
  }

  it("同名频道命中 agent 自己的 org；leave 移除成员行", async () => {
    const a = await registerUser();
    const b = await registerUser();
    const agA = await mkAgent(a);
    const agB = await mkAgent(b);
    const chName = "zz_join_" + Date.now().toString(36);
    const chA = await mkChannel(a.cookie, a.csrf, { name: chName, type: "public", serverId: agA.server_id });
    const chB = await mkChannel(b.cookie, b.csrf, { name: chName, type: "public", serverId: agB.server_id });
    expect(chA.id).not.toBe(chB.id);

    const j = await api(`/internal/agent/${agB.id}/channels/${chName}/join`, {
      method: "POST",
      cookie: b.cookie,
      csrf: b.csrf,
    });
    expect(j.status).toBe(200);
    expect(await agentChannelIds(agB.id)).toEqual([chB.id]);

    const l = await api(`/internal/agent/${agB.id}/channels/${chName}/leave`, {
      method: "POST",
      cookie: b.cookie,
      csrf: b.csrf,
    });
    expect(l.status).toBe(200);
    expect(await agentChannelIds(agB.id)).toEqual([]);
  });

  it("跨租户频道 join → 404（不泄露存在性）", async () => {
    const a = await registerUser();
    const b = await registerUser();
    const agA = await mkAgent(a);
    const agB = await mkAgent(b);
    const chName = "zz_only_" + Date.now().toString(36);
    await mkChannel(a.cookie, a.csrf, { name: chName, type: "public", serverId: agA.server_id });

    const j = await api(`/internal/agent/${agB.id}/channels/${chName}/join`, {
      method: "POST",
      cookie: b.cookie,
      csrf: b.csrf,
    });
    expect(j.status).toBe(404);
  });

  it("默认社区公开频道 join 保持放行（单租户豁免回归）", async () => {
    const c = await registerUser();
    // 2026-09-18：默认社区建频道需 owner——立 c 为默认社区 owner（join 豁免语义不变）
    await makeOrgOwner(c);
    const agC = await mkAgent(c);
    // 不带 serverId 建频道 → resolveTenant 兜底默认 server（web 建频道的实际形态）
    const chName = "zz_def_" + Date.now().toString(36);
    const ch = await mkChannel(c.cookie, c.csrf, { name: chName, type: "public" });
    const j = await api(`/internal/agent/${agC.id}/channels/${chName}/join`, {
      method: "POST",
      cookie: c.cookie,
      csrf: c.csrf,
    });
    expect(j.status).toBe(200);
    expect(await agentChannelIds(agC.id)).toContain(ch.id);
  });

  it("私有频道 join 仍 403（须邀请）", async () => {
    const c = await registerUser();
    const agC = await mkAgent(c);
    const chName = "zz_priv_" + Date.now().toString(36);
    await mkChannel(c.cookie, c.csrf, { name: chName, type: "private", serverId: agC.server_id });
    const j = await api(`/internal/agent/${agC.id}/channels/${chName}/join`, {
      method: "POST",
      cookie: c.cookie,
      csrf: c.csrf,
    });
    expect(j.status).toBe(403);
  });
});

// P0.11：PATCH/DELETE /api/agents/:id 所有权校验——org 成员校验挡不住共享 org 内
// 改/删他人 agent 的水平越权，收敛到 requireOwnAgent（与 /internal/agent 侧对齐）。
describe("P0.11: agent 编辑/删除所有权", () => {
  it("同 org 非 owner PATCH/DELETE 他人 agent → 403；owner 正常编辑/删除", async () => {
    const owner = await registerUser();
    const member = await registerUser();
    // owner 的自有 server（orgs[0] 现在是广场——拉 member 进公共 server 会因
    // 非 owner 被 403，必须拿到 owned server）
    const comp = await ensureTestComputer(owner);
    const orgId = comp.serverId;
    // member 加入 owner 的自有 org：org 校验本会放行，所有权校验必须拦下
    expect(
      (
        await api(`/api/orgs/${orgId}/members`, {
          method: "POST",
          cookie: owner.cookie,
          csrf: owner.csrf,
          body: { handle: member.handle },
        })
      ).status,
    ).toBe(200);
    const created = await api("/api/agents", {
      method: "POST",
      cookie: owner.cookie,
      csrf: owner.csrf,
      body: { name: "own_" + uniqHandle(), displayName: "Owned", serverId: orgId },
    });
    expect(created.status).toBe(200);
    const id = created.data.agent.id as string;

    const patch = await api(`/api/agents/${id}`, {
      method: "PATCH",
      cookie: member.cookie,
      csrf: member.csrf,
      body: { displayName: "Hacked" },
    });
    expect(patch.status).toBe(403);
    expect(patch.data.error).toBe("not your agent");
    const del = await api(`/api/agents/${id}`, { method: "DELETE", cookie: member.cookie, csrf: member.csrf });
    expect(del.status).toBe(403);
    expect(del.data.error).toBe("not your agent");

    // 越权未遂后 agent 原样保留
    const listed = await api("/api/agents", { cookie: owner.cookie });
    const row = (listed.data.agents as any[]).find((a) => a.id === id);
    expect(row).toBeTruthy();
    expect(row.display_name).toBe("Owned");

    // owner 正常路径：PATCH 生效 → DELETE 成功 → 再次访问 404
    const okPatch = await api(`/api/agents/${id}`, {
      method: "PATCH",
      cookie: owner.cookie,
      csrf: owner.csrf,
      body: { displayName: "Renamed" },
    });
    expect(okPatch.status).toBe(200);
    expect(okPatch.data.agent.display_name).toBe("Renamed");
    const okDel = await api(`/api/agents/${id}`, { method: "DELETE", cookie: owner.cookie, csrf: owner.csrf });
    expect(okDel.status).toBe(200);
    expect(okDel.data.ok).toBe(true);
    const gone = await api(`/api/agents/${id}`, {
      method: "PATCH",
      cookie: owner.cookie,
      csrf: owner.csrf,
      body: { displayName: "x" },
    });
    expect(gone.status).toBe(404);
  });

  it("非 org 成员 DELETE 他人 agent → 403（不泄露删除能力）", async () => {
    const owner = await registerUser();
    const outsider = await registerUser();
    const comp = await ensureTestComputer(owner);
    const created = await api("/api/agents", {
      method: "POST",
      cookie: owner.cookie,
      csrf: owner.csrf,
      body: { name: "own_" + uniqHandle(), displayName: "Owned", serverId: comp.serverId },
    });
    expect(created.status).toBe(200);
    const id = created.data.agent.id as string;
    const del = await api(`/api/agents/${id}`, { method: "DELETE", cookie: outsider.cookie, csrf: outsider.csrf });
    expect(del.status).toBe(403);
    expect(del.data.error).toBe("not your agent");
  });
});

// 回归（2026-09-19 成员页删 agent 500 实锤）：DELETE /api/agents/:id 此前只清
// channel_members——agent_credentials / agent_logins / dispatches 对 agents 均无
// ON DELETE CASCADE，任一悬挂行即 23503。修复后与 orgs.ts 删服级联同口径显式删。
describe("agent 删除级联：无 CASCADE 子表悬挂行", () => {
  it("有 credentials + logins + dispatches 行的 agent → DELETE 200，子表行随删", async () => {
    const owner = await registerUser();
    const comp = await ensureTestComputer(owner);
    const created = await api("/api/agents", {
      method: "POST",
      cookie: owner.cookie,
      csrf: owner.csrf,
      body: { name: "cas_" + uniqHandle(), displayName: "Cascade", serverId: comp.serverId },
    });
    expect(created.status).toBe(200);
    const id = created.data.agent.id as string;

    // ① agent_credentials——走真实签发路径（spawn 时 daemon 就是这样留下行的）
    const mt = await api("/api/profile/machine-token", {
      method: "POST",
      cookie: owner.cookie,
      csrf: owner.csrf,
      body: { serverId: comp.serverId },
    });
    expect(mt.status).toBe(200);
    const mint = await api(`/internal/agent/${id}/credentials`, {
      method: "POST",
      token: mt.data.token,
      body: {},
    });
    expect(mint.status).toBe(200);

    // ② agent_logins——直插（integration_id 有 FK，须先铺 integrations 行）
    const intg = await sql<{ id: string }[]>`
      INSERT INTO integrations (service_id, name, provider, config)
      VALUES ('del-svc', 'del-test', 'test', '{}'::jsonb) RETURNING id`;
    await sql`INSERT INTO agent_logins (agent_id, integration_id) VALUES (${id}, ${intg[0].id})`;

    // ③ dispatches——from/to 均指向该 agent（channel_id 有 FK，须真频道）
    const chan = await sql<{ id: string }[]>`
      INSERT INTO channels (server_id, name, created_by)
      VALUES (${comp.serverId}, 'delchan', ${owner.userId}) RETURNING id`;
    await sql`INSERT INTO dispatches (channel_id, from_agent_id, to_agent_id, text)
              VALUES (${chan[0].id}, ${id}, ${id}, 'self-dispatch')`;

    const del = await api(`/api/agents/${id}`, { method: "DELETE", cookie: owner.cookie, csrf: owner.csrf });
    expect(del.status).toBe(200);
    expect(del.data.ok).toBe(true);

    const leftover = await sql`
      SELECT (SELECT count(*) FROM agent_credentials WHERE agent_id = ${id})
           + (SELECT count(*) FROM agent_logins WHERE agent_id = ${id})
           + (SELECT count(*) FROM dispatches WHERE from_agent_id = ${id} OR to_agent_id = ${id})
           + (SELECT count(*) FROM agents WHERE id = ${id}) AS n`;
    expect(Number(leftover[0].n)).toBe(0);
    // integrations 不在 cleanupTestData 回收范围——用完即删，别留孤儿行
    await sql`DELETE FROM integrations WHERE id = ${intg[0].id}`;
  });
});

// Phase 1+4：runtime_profile.entrypoint 的边界校验（flag 无关的静态断言）。
// bridge runtime 的 probe 复核矩阵在 agents-bridge.test.ts（fake daemon + flag 自适应）。
// PATCH 自 Phase 4 起同样按绑定机 live probe 复核——无 flag/无 daemon 时 400 fail-closed。
describe("Phase 1: agent runtime_profile entrypoint", () => {
  let owner: Awaited<ReturnType<typeof registerUser>>;
  let serverId: string;
  let agentId: string;

  const readProfile = async () => {
    const rows = await sql<{ runtime_profile: any }[]>`SELECT runtime_profile FROM agents WHERE id = ${agentId}`;
    return rows[0].runtime_profile;
  };

  beforeAll(async () => {
    owner = await registerUser();
    const comp = await ensureTestComputer(owner);
    serverId = comp.serverId;
    const created = await api("/api/agents", {
      method: "POST",
      cookie: owner.cookie,
      csrf: owner.csrf,
      body: { name: "ep_" + uniqHandle(), displayName: "EP", serverId },
    });
    expect(created.status).toBe(200);
    agentId = created.data.agent.id as string;
  });

  it("POST claude + entrypoint → 400（创建期即拒，不落库）", async () => {
    const r = await api("/api/agents", {
      method: "POST",
      cookie: owner.cookie,
      csrf: owner.csrf,
      body: { name: "epbad_" + uniqHandle(), displayName: "X", serverId, runtime: "claude", entrypoint: "ep-1" },
    });
    expect(r.status).toBe(400);
    expect(r.data.error).toContain("entrypoint");
  });

  it("PATCH claude agent 携带 entrypoint → 400（非 bridge runtime 不得带键）", async () => {
    const r = await api(`/api/agents/${agentId}`, {
      method: "PATCH",
      cookie: owner.cookie,
      csrf: owner.csrf,
      body: { entrypoint: "ep-1" },
    });
    expect(r.status).toBe(400);
    expect(r.data.error).toContain("entrypoint");
    expect((await readProfile())?.entrypoint).toBeUndefined();
  });

  it("PATCH 切 bridge runtime → 400（flag 关 not wired / flag 开无 probe entrypoint required，同 fail-closed）", async () => {
    const r = await api(`/api/agents/${agentId}`, {
      method: "PATCH",
      cookie: owner.cookie,
      csrf: owner.csrf,
      body: { runtime: "langgraph", entrypoint: "ep-1" },
    });
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/runtime|entrypoint/);
    // 不落库——runtime 仍是 claude
    expect((await readProfile())?.runtime).toBe("claude");
  });

  it("PATCH entrypoint:null 显式清除 → runtime_profile 不再带键", async () => {
    const r = await api(`/api/agents/${agentId}`, {
      method: "PATCH",
      cookie: owner.cookie,
      csrf: owner.csrf,
      body: { entrypoint: null },
    });
    expect(r.status).toBe(200);
    expect((await readProfile())?.entrypoint).toBeUndefined();
  });

  it("PATCH runtime:claude + entrypoint:'' 显式清除 → 放行", async () => {
    const ok = await api(`/api/agents/${agentId}`, {
      method: "PATCH",
      cookie: owner.cookie,
      csrf: owner.csrf,
      body: { runtime: "claude", entrypoint: "" },
    });
    expect(ok.status).toBe(200);
    const rp = await readProfile();
    expect(rp.runtime).toBe("claude");
    expect(rp.entrypoint).toBeUndefined();
  });
});

describe("P0-1/P0-2: agent permissionMode 档位", () => {
  it("set full/host → 存续；model-only PATCH 保留；null 清除；垃圾/非 claude → 400；变更记审计", async () => {
    const owner = await registerUser();
    const comp = await ensureTestComputer(owner);
    const created = await api("/api/agents", {
      method: "POST",
      cookie: owner.cookie,
      csrf: owner.csrf,
      body: { name: "pm_" + uniqHandle(), displayName: "PM", serverId: comp.serverId },
    });
    expect(created.status).toBe(200);
    const id = created.data.agent.id as string;
    const patch = (body: Record<string, unknown>) =>
      api(`/api/agents/${id}`, { method: "PATCH", cookie: owner.cookie, csrf: owner.csrf, body });
    const auditRows = () =>
      sql`SELECT verb, payload FROM events WHERE object_id = ${id} AND verb = ${"agent.permission_mode.change"} ORDER BY id`;

    // 设置 full → runtime_profile 存续档位
    const p1 = await patch({ permissionMode: "full" });
    expect(p1.status).toBe(200);
    expect(p1.data.agent.runtime_profile.permissionMode).toBe("full");

    // model-only PATCH 不抹掉存量档位
    const p2 = await patch({ model: "haiku" });
    expect(p2.status).toBe(200);
    expect(p2.data.agent.runtime_profile.permissionMode).toBe("full");

    // 无变化 PATCH（同值）不再记审计
    const before = (await auditRows()).length;
    const p3 = await patch({ permissionMode: "full" });
    expect(p3.status).toBe(200);
    expect((await auditRows()).length).toBe(before);

    // P0-2：切到 host 档成功存续并记审计 full→host
    const host = await patch({ permissionMode: "host" });
    expect(host.status).toBe(200);
    expect(host.data.agent.runtime_profile.permissionMode).toBe("host");

    // null 显式清除 → 回默认（键消失，记审计 host→whitelist）
    const p4 = await patch({ permissionMode: null });
    expect(p4.status).toBe(200);
    expect(p4.data.agent.runtime_profile.permissionMode).toBeUndefined();

    // 非法值 / 非 claude runtime 显式设档 → 400
    const bad = await patch({ permissionMode: "bogus" });
    expect(bad.status).toBe(400);
    expect(bad.data.code).toBe("permission_mode_invalid");
    const nonClaude = await patch({ runtime: "bridge", permissionMode: "host" });
    expect(nonClaude.status).toBe(400);
    expect(nonClaude.data.code).toBe("permission_mode_runtime");

    // 审计：whitelist→full、full→host、host→whitelist 三条变化事件
    const events = await auditRows();
    expect(events.length).toBeGreaterThanOrEqual(3);
    expect(events[0].payload).toMatchObject({ from: "whitelist", to: "full" });
    expect(events[1].payload).toMatchObject({ from: "full", to: "host" });
    expect(events[2].payload).toMatchObject({ from: "host", to: "whitelist" });
  });
});

describe("P0-3: agent projectDir/addDirs", () => {
  it("set → 存续；无关 PATCH 保留；null 清除；非法/非 claude → 400；变更记审计", async () => {
    const owner = await registerUser();
    const comp = await ensureTestComputer(owner);
    const created = await api("/api/agents", {
      method: "POST",
      cookie: owner.cookie,
      csrf: owner.csrf,
      body: { name: "pd_" + uniqHandle(), displayName: "PD", serverId: comp.serverId },
    });
    expect(created.status).toBe(200);
    const id = created.data.agent.id as string;
    const patch = (body: Record<string, unknown>) =>
      api(`/api/agents/${id}`, { method: "PATCH", cookie: owner.cookie, csrf: owner.csrf, body });
    const auditRows = () =>
      sql`SELECT verb, payload FROM events WHERE object_id = ${id} AND verb = ${"agent.project_dir.change"} ORDER BY id`;

    const p1 = await patch({ projectDir: "D:/proj", addDirs: ["D:/a", "D:/b"] });
    expect(p1.status).toBe(200);
    expect(p1.data.agent.runtime_profile.projectDir).toBe("D:/proj");
    expect(p1.data.agent.runtime_profile.addDirs).toEqual(["D:/a", "D:/b"]);

    // permissionMode-only PATCH 保留目录；反之亦然
    const p2 = await patch({ permissionMode: "full" });
    expect(p2.data.agent.runtime_profile.projectDir).toBe("D:/proj");
    const p3 = await patch({ projectDir: "D:/other" });
    expect(p3.data.agent.runtime_profile.permissionMode).toBe("full");

    const p4 = await patch({ projectDir: null, addDirs: null });
    expect(p4.data.agent.runtime_profile.projectDir).toBeUndefined();
    expect(p4.data.agent.runtime_profile.addDirs).toBeUndefined();

    const bad = await patch({ projectDir: "rel/path" });
    expect(bad.status).toBe(400);
    expect(bad.data.code).toBe("project_dir_invalid");
    const badRt = await patch({ runtime: "bridge", projectDir: "D:/x" });
    expect(badRt.status).toBe(400);
    expect(badRt.data.code).toBe("project_dir_runtime");

    const events = await auditRows();
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events[0].payload).toMatchObject({ to: { projectDir: "D:/proj" } });
  });
});
