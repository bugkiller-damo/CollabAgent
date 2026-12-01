import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  api,
  BASE,
  cleanupTestData,
  closeSql,
  ensureTestComputer,
  makeOrgOwner,
  registerUser,
  uniqHandle,
} from "./helpers.js";

afterAll(async () => {
  await cleanupTestData();
  await closeSql();
});

describe("messages: 发送 / 列取 / 编辑 / 搜索 / 反应 / 删除", () => {
  let uid: string, ck: string, cs: string;

  beforeAll(async () => {
    const u = await registerUser();
    await makeOrgOwner(u); // 2026-09-18：建频道收敛 server owner，兜底建 general 需要
    uid = u.userId;
    ck = u.cookie;
    cs = u.csrf;
    const ch = await api("/api/channels/resolve?target=" + encodeURIComponent("#general"), { cookie: ck });
    if (ch.status !== 200) await api("/api/channels", { method: "POST", cookie: ck, body: { name: "general" } });
  });

  it("发送消息到频道", async () => {
    const r = await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: "hello" },
    });
    expect(r.status).toBe(200);
    expect(r.data.state).toBe("sent");
    expect(r.data.messageId).toBeTruthy();
  });

  it("发送 DM", async () => {
    const o = await registerUser();
    const r = await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: `dm:@${o.handle}`, content: "hi" },
    });
    expect(r.status).toBe(200);
    expect(r.data.channelId).toMatch(/^dm:/);
  });

  it("空内容 400", async () => {
    const r = await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: "" },
    });
    expect(r.status).toBe(400);
  });

  it("不存在的频道 404", async () => {
    const r = await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#nonexist_xyz", content: "x" },
    });
    expect(r.status).toBe(404);
  });

  it("列取频道消息字段完整", async () => {
    const r = await api("/api/messages?channel=" + encodeURIComponent("#general"), { cookie: ck });
    expect(r.status).toBe(200);
    expect(r.data.messages.length).toBeGreaterThanOrEqual(1);
    const m = r.data.messages[0];
    expect(m).toHaveProperty("id");
    expect(m).toHaveProperty("senderId");
    expect(m).toHaveProperty("content");
    expect(m).toHaveProperty("time");
    expect(m).toHaveProperty("reactions");
    expect(m).toHaveProperty("attachments");
  });

  it("列取无 channel 参数 400", async () => {
    expect((await api("/api/messages", { cookie: ck })).status).toBe(400);
  });

  it("历史分页", async () => {
    for (let i = 0; i < 3; i++)
      await api("/api/messages/send", { method: "POST", cookie: ck, body: { target: "#general", content: `h${i}` } });
    const r = await api("/api/messages/history?channel=" + encodeURIComponent("#general") + "&limit=2", { cookie: ck });
    expect(r.status).toBe(200);
    expect(r.data.messages.length).toBeLessThanOrEqual(2);
  });

  it("limit 钳制：超上限按 200、负数按 1（P0.6）", async () => {
    // 此时 #general 已有数条消息
    const big = await api("/api/messages?channel=" + encodeURIComponent("#general") + "&limit=99999", { cookie: ck });
    expect(big.status).toBe(200);
    expect(big.data.messages.length).toBeLessThanOrEqual(200);
    const low = await api("/api/messages?channel=" + encodeURIComponent("#general") + "&limit=-5", { cookie: ck });
    expect(low.status).toBe(200);
    expect(low.data.messages.length).toBe(1);
  });

  it("history limit 钳制：超上限按 200、负数按 1（P0.6）", async () => {
    const big = await api("/api/messages/history?channel=" + encodeURIComponent("#general") + "&limit=99999", {
      cookie: ck,
    });
    expect(big.status).toBe(200);
    expect(big.data.messages.length).toBeLessThanOrEqual(200);
    const low = await api("/api/messages/history?channel=" + encodeURIComponent("#general") + "&limit=-5", {
      cookie: ck,
    });
    expect(low.status).toBe(200);
    expect(low.data.messages.length).toBe(1);
  });

  it("编辑自己的消息", async () => {
    const s = await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: "orig" },
    });
    const e = await api(`/api/messages/${s.data.messageId}`, {
      method: "PUT",
      cookie: ck,
      csrf: cs,
      body: { content: "edited" },
    });
    expect(e.status).toBe(200);
    expect(e.data.message.content).toBe("edited");
  });

  it("编辑他人消息 403", async () => {
    const o = await registerUser();
    const s = await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: "mine" },
    });
    const e = await api(`/api/messages/${s.data.messageId}`, {
      method: "PUT",
      cookie: o.cookie,
      csrf: o.csrf,
      body: { content: "hack" },
    });
    expect(e.status).toBe(403);
  });

  it("全文搜索", async () => {
    const r = await api("/api/messages/search?q=hello", { cookie: ck });
    expect(r.status).toBe(200);
    expect(Array.isArray(r.data.results)).toBe(true);
    if (r.data.results.length) expect(r.data.results[0]).toHaveProperty("channelId");
  });

  // ILIKE 子串语义（2026-10-29：'simple' 分词不切 CJK 改 ILIKE + pg_trgm）——
  // 中文部分匹配 / 多词 AND / 通配符转义 / 大小写不敏感 / 空白查询短路
  it("全文搜索：中文子串部分命中 + 多词 AND + 通配符转义 + 空白查询", async () => {
    const marker = "zzs" + Date.now().toString(36);
    const s = await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: `前缀${marker}这个我做不到，下次再说` },
    });
    expect(s.status).toBe(200);
    const search = (q: string) => api(`/api/messages/search?q=${encodeURIComponent(q)}`, { cookie: ck });
    const hasMarker = (r: any) => r.data.results.some((m: any) => m.content.includes(marker));

    // 回归用例：'simple' 分词下 "这个我" 永不命中
    const partial = await search(`${marker}这个我`);
    expect(partial.status).toBe(200);
    expect(hasMarker(partial)).toBe(true);

    // 多词 AND：两词都命中
    const multi = await search(`${marker} 下次`);
    expect(hasMarker(multi)).toBe(true);

    // 多词其一不命中 → 整体不命中
    const miss = await search(`${marker} 不存在的词zz`);
    expect(hasMarker(miss)).toBe(false);

    // LIKE 通配符 % 和 _ 按字面转义，不当 wildcard
    for (const q of [`${marker}%`, `${marker}_`]) {
      expect(hasMarker(await search(q))).toBe(false);
    }

    // ILIKE 大小写不敏感
    const upper = await search(marker.toUpperCase());
    expect(hasMarker(upper)).toBe(true);

    // 纯空白查询：200 空结果，不落库
    const blank = await search("   ");
    expect(blank.status).toBe(200);
    expect(blank.data.results).toEqual([]);
    expect(blank.data.total).toBe(0);
  });

  // ---- 搜索筛选（senderId+senderType / scope / channelId / since）----
  it("搜索筛选：senderId+senderType 精确发送者；senderName 返回；senderId 单独 400", async () => {
    const marker = "zzf" + Date.now().toString(36);
    const other = await registerUser();
    await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: `${marker} 来自甲` },
    });
    await api("/api/messages/send", {
      method: "POST",
      cookie: other.cookie,
      body: { target: "#general", content: `${marker} 来自乙` },
    });
    const r = await api(`/api/messages/search?q=${marker}&senderId=${other.userId}&senderType=human`, { cookie: ck });
    expect(r.status).toBe(200);
    const hits = r.data.results.filter((m: any) => m.content.includes(marker));
    expect(hits.length).toBe(1);
    expect(hits[0].senderId).toBe(other.userId);
    expect(hits[0].senderType).toBe("human");
    expect(hits[0].senderName).toBeTruthy();
    // senderId/senderType 必须成对
    expect((await api(`/api/messages/search?q=${marker}&senderId=${other.userId}`, { cookie: ck })).status).toBe(400);
    expect((await api(`/api/messages/search?q=${marker}&senderType=human`, { cookie: ck })).status).toBe(400);
    // 非 UUID senderId → 400
    expect(
      (await api(`/api/messages/search?q=${marker}&senderId=notuuid&senderType=human`, { cookie: ck })).status,
    ).toBe(400);
  });

  it("搜索筛选：scope=human/agent 按发送者类型过滤", async () => {
    const marker = "zzg" + Date.now().toString(36);
    await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: `${marker} 人类说` },
    });
    // agent 消息：owner 建 agent（own org + computer 铺底），经 /internal/agent/send 发到 #general
    const owner = await registerUser();
    const comp = await ensureTestComputer(owner);
    const ag = await api("/api/agents", {
      method: "POST",
      cookie: owner.cookie,
      body: { name: "sf_" + uniqHandle(), displayName: "SF", serverId: comp.serverId },
    });
    expect(ag.status).toBe(200);
    const sent = await api(`/internal/agent/${ag.data.agent.id}/send`, {
      method: "POST",
      cookie: owner.cookie,
      body: { target: "#general", content: `${marker} agent说` },
    });
    expect(sent.status).toBe(200);

    const h = await api(`/api/messages/search?q=${marker}&scope=human`, { cookie: ck });
    expect(h.status).toBe(200);
    const hm = h.data.results.filter((m: any) => m.content.includes(marker));
    expect(hm.length).toBe(1);
    expect(hm[0].senderType).toBe("human");

    const a = await api(`/api/messages/search?q=${marker}&scope=agent`, { cookie: ck });
    expect(a.status).toBe(200);
    const am = a.data.results.filter((m: any) => m.content.includes(marker));
    expect(am.length).toBe(1);
    expect(am[0].senderType).toBe("agent");
    expect(am[0].senderName).toBeTruthy();

    expect((await api(`/api/messages/search?q=${marker}&scope=bogus`, { cookie: ck })).status).toBe(400);
  });

  it("搜索筛选：scope=mentions 只算真提及（@handle 后不跟词符）", async () => {
    const marker = "zzm" + Date.now().toString(36);
    const b = await registerUser();
    await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: `${marker} @${b.handle} 看下` },
    });
    await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: `${marker} @${b.handle}x 不算` },
    });
    const r = await api(`/api/messages/search?q=${marker}&scope=mentions`, { cookie: b.cookie });
    expect(r.status).toBe(200);
    const hits = r.data.results.filter((m: any) => m.content.includes(marker));
    expect(hits.length).toBe(1);
    expect(hits[0].content).toContain(`${b.handle} 看下`);
  });

  it("搜索筛选：channelId 限定单频道", async () => {
    const marker = "zzc" + Date.now().toString(36);
    const chName = "sf_" + uniqHandle();
    expect((await api("/api/channels", { method: "POST", cookie: ck, body: { name: chName } })).status).toBe(200);
    await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: `${marker} 在general` },
    });
    await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: `#${chName}`, content: `${marker} 在专属频道` },
    });
    const res = await api(`/api/channels/resolve?target=${encodeURIComponent("#" + chName)}`, { cookie: ck });
    expect(res.status).toBe(200);
    const cid = res.data.id;
    const r = await api(`/api/messages/search?q=${marker}&channelId=${cid}`, { cookie: ck });
    expect(r.status).toBe(200);
    const hits = r.data.results.filter((m: any) => m.content.includes(marker));
    expect(hits.length).toBe(1);
    expect(hits[0].channelId).toBe("#" + chName);
    // 非 UUID channelId → 400
    expect((await api(`/api/messages/search?q=${marker}&channelId=notuuid`, { cookie: ck })).status).toBe(400);
  });

  it("搜索筛选：since 时间下限；非法 since 400", async () => {
    const marker = "zzt" + Date.now().toString(36);
    await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: `${marker} 时间测试` },
    });
    const future = new Date(Date.now() + 3600_000).toISOString();
    const past = new Date(Date.now() - 60_000).toISOString();
    const rf = await api(`/api/messages/search?q=${marker}&since=${encodeURIComponent(future)}`, { cookie: ck });
    expect(rf.status).toBe(200);
    expect(rf.data.results.some((m: any) => m.content.includes(marker))).toBe(false);
    const rp = await api(`/api/messages/search?q=${marker}&since=${encodeURIComponent(past)}`, { cookie: ck });
    expect(rp.status).toBe(200);
    expect(rp.data.results.some((m: any) => m.content.includes(marker))).toBe(true);
    expect((await api(`/api/messages/search?q=${marker}&since=garbage`, { cookie: ck })).status).toBe(400);
  });

  it("搜索筛选：无关键词可纯筛选；无任何条件 → 空结果", async () => {
    const marker = "zzo" + Date.now().toString(36);
    await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: `${marker} 仅筛选` },
    });
    // 无 q，仅 senderId 过滤
    const r = await api(`/api/messages/search?senderId=${uid}&senderType=human`, { cookie: ck });
    expect(r.status).toBe(200);
    expect(r.data.results.some((m: any) => m.content.includes(marker))).toBe(true);
    // 无 q 无任何筛选 → 空（不落库）
    const blank = await api("/api/messages/search", { cookie: ck });
    expect(blank.status).toBe(200);
    expect(blank.data.results).toEqual([]);
  });

  // 搜索跳转定位（P1-12 修复）：客户端拿 id → locate 换 seq → /history?before=seq+1 回填居中
  it("locate：返回频道与 seq；非 UUID 400；不存在 404；私有频道非成员 403", async () => {
    const s = await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: "locate me" },
    });
    expect(s.status).toBe(200);
    const r = await api(`/api/messages/${s.data.messageId}/locate`, { cookie: ck });
    expect(r.status).toBe(200);
    expect(r.data.channel).toBe("#general");
    expect(typeof r.data.seq).toBe("number");
    expect(r.data.threadId).toBeNull();
    // seq 可直接用于 /history?before=seq+1 回填出含目标消息的一页
    const h = await api(
      `/api/messages/history?channel=${encodeURIComponent("#general")}&before=${r.data.seq + 1}&limit=50`,
      { cookie: ck },
    );
    expect(h.status).toBe(200);
    expect(h.data.messages.some((m: any) => m.id === s.data.messageId)).toBe(true);

    expect((await api("/api/messages/not-a-uuid/locate", { cookie: ck })).status).toBe(400);
    expect((await api("/api/messages/00000000-0000-0000-0000-000000000000/locate", { cookie: ck })).status).toBe(404);

    // 私有频道：非成员 locate 403（不泄露消息存在性与位置）
    const owner = await registerUser();
    await makeOrgOwner(owner); // 建频道收敛 server owner（2026-09-18）
    const chName = "loc_" + uniqHandle();
    await api("/api/channels", { method: "POST", cookie: owner.cookie, body: { name: chName, type: "private" } });
    const ps = await api("/api/messages/send", {
      method: "POST",
      cookie: owner.cookie,
      body: { target: "#" + chName, content: "secret" },
    });
    expect(ps.status).toBe(200);
    expect((await api(`/api/messages/${ps.data.messageId}/locate`, { cookie: ck })).status).toBe(403);
  });

  it("locate：线程回复返回 threadId（客户端据此放弃主列表定位）", async () => {
    const parent = await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: "thread parent" },
    });
    const replyMsg = await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: "thread child", threadId: parent.data.messageId },
    });
    expect(replyMsg.status).toBe(200);
    const r = await api(`/api/messages/${replyMsg.data.messageId}/locate`, { cookie: ck });
    expect(r.status).toBe(200);
    expect(r.data.threadId).toBe(parent.data.messageId);
  });

  it("添加表情反应", async () => {
    const s = await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: "react" },
    });
    const r = await api(`/api/messages/${s.data.messageId}/reactions`, {
      method: "POST",
      cookie: ck,
      csrf: cs,
      body: { emoji: "👍" },
    });
    expect(r.status).toBe(200);
  });

  it("移除表情反应", async () => {
    const s = await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: "unreact" },
    });
    await api(`/api/messages/${s.data.messageId}/reactions`, {
      method: "POST",
      cookie: ck,
      csrf: cs,
      body: { emoji: "❤️" },
    });
    const d = await api(`/api/messages/${s.data.messageId}/reactions/%E2%9D%A4%EF%B8%8F`, {
      method: "DELETE",
      cookie: ck,
      csrf: cs,
    });
    expect(d.status).toBe(200);
  });

  it("删除自己的消息", async () => {
    const s = await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: "del" },
    });
    const d = await api(`/api/messages/${s.data.messageId}`, { method: "DELETE", cookie: ck, csrf: cs });
    expect(d.status).toBe(200);
  });

  it("删除他人消息 403", async () => {
    const o = await registerUser();
    const s = await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: "notyours" },
    });
    const d = await api(`/api/messages/${s.data.messageId}`, { method: "DELETE", cookie: o.cookie, csrf: o.csrf });
    expect(d.status).toBe(403);
  });

  it("线程回复", async () => {
    const s = await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: "parent" },
    });
    await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: "r1", threadId: s.data.messageId },
    });
    await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: "r2", threadId: s.data.messageId },
    });
    const t = await api(`/api/messages/thread/${s.data.messageId}`, { cookie: ck });
    expect(t.status).toBe(200);
    expect(t.data.parent).toBeTruthy();
    expect(t.data.replies.length).toBeGreaterThanOrEqual(2);
  });

  it("线程回复带附件：thread 端点 parent/replies 均返回 attachments（F4）", async () => {
    // multipart 上传（api() 只走 JSON，这里直 fetch，与 attachments.test.ts 同模式）；
    // 附件行由 cleanupTestData 按 uploader 维度回收（helpers.ts F1 补刀）
    const fd = new FormData();
    fd.append("file", new Blob(["thread attachment"], { type: "text/plain" }), "thread-att.txt");
    const upRes = await fetch(`${BASE}/api/attachments/upload`, {
      method: "POST",
      headers: { cookie: ck, "x-csrf-token": cs },
      body: fd,
    });
    expect(upRes.status).toBe(200);
    const up = (await upRes.json()) as any;
    const attId = up.attachmentId as string;
    expect(attId).toBeTruthy();

    // parent 不带附件、reply 带附件（threadId + attachmentIds 同事务，server 本就支持）
    const s = await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: "thread-att-parent" },
    });
    expect(s.status).toBe(200);
    const r = await api("/api/messages/send", {
      method: "POST",
      cookie: ck,
      body: { target: "#general", content: "reply with att", threadId: s.data.messageId, attachmentIds: [attId] },
    });
    expect(r.status).toBe(200);

    const t = await api(`/api/messages/thread/${s.data.messageId}`, { cookie: ck });
    expect(t.status).toBe(200);
    // parent 无附件 → 空数组（字段必须存在，前端据 v-if 渲染）
    expect(t.data.parent.attachments).toEqual([]);
    const reply = t.data.replies.find((x: any) => x.content === "reply with att");
    expect(reply).toBeTruthy();
    expect(reply.attachments.length).toBe(1);
    expect(reply.attachments[0].id).toBe(attId);
    expect(reply.attachments[0].filename).toBe("thread-att.txt");
    expect(reply.attachments[0].url).toBeTruthy();
  });

  it("不存在的线程 404", async () => {
    expect((await api("/api/messages/thread/00000000-0000-0000-0000-000000000000", { cookie: ck })).status).toBe(404);
  });
});

describe("P1.33: threadId 校验 / content 上限 / 移出私有频道后禁改删", () => {
  it("/send threadId：非 UUID / 不存在 / 跨频道 400，本频道合法 200", async () => {
    const a = await registerUser();
    await makeOrgOwner(a); // 建频道收敛 server owner（2026-09-18）
    const chA = "th_a_" + uniqHandle();
    const chB = "th_b_" + uniqHandle();
    await api("/api/channels", { method: "POST", cookie: a.cookie, body: { name: chA } });
    await api("/api/channels", { method: "POST", cookie: a.cookie, body: { name: chB } });
    const parent = await api("/api/messages/send", {
      method: "POST",
      cookie: a.cookie,
      body: { target: "#" + chA, content: "parent" },
    });
    expect(parent.status).toBe(200);
    const pid = parent.data.messageId;
    const send = (target: string, threadId: string) =>
      api("/api/messages/send", { method: "POST", cookie: a.cookie, body: { target, content: "r", threadId } });
    // 非 UUID（此前 22P02 cast 500）
    expect((await send("#" + chA, "not-a-uuid")).status).toBe(400);
    // 不存在的合法 UUID（此前撞 thread_id FK 500）
    expect((await send("#" + chA, "00000000-0000-0000-0000-000000000000")).status).toBe(400);
    // 跨频道（拿 chA 的父消息去 chB 回——此前跨频道线程错乱）
    expect((await send("#" + chB, pid)).status).toBe(400);
    // 本频道合法
    expect((await send("#" + chA, pid)).status).toBe(200);
  });

  it("content 超长 400（send 与 edit 同口径）", async () => {
    const a = await registerUser();
    const over = "x".repeat(10_001);
    expect(
      (
        await api("/api/messages/send", {
          method: "POST",
          cookie: a.cookie,
          body: { target: "#general", content: over },
        })
      ).status,
    ).toBe(400);
    const s = await api("/api/messages/send", {
      method: "POST",
      cookie: a.cookie,
      body: { target: "#general", content: "ok" },
    });
    expect(s.status).toBe(200);
    expect(
      (await api(`/api/messages/${s.data.messageId}`, { method: "PUT", cookie: a.cookie, body: { content: over } }))
        .status,
    ).toBe(400);
  });

  it("被移出私有频道后不得编辑/删除自己的旧消息；公开频道不受影响", async () => {
    const owner = await registerUser();
    await makeOrgOwner(owner); // 建频道收敛 server owner（2026-09-18）
    const member = await registerUser();
    const chName = "kick_" + uniqHandle();
    const ch = (
      await api("/api/channels", { method: "POST", cookie: owner.cookie, body: { name: chName, type: "private" } })
    ).data.channel;
    // 邀请 member → member 发一条 → owner 把 member 移出
    expect(
      (
        await api(`/api/channels/${ch.id}/invite`, {
          method: "POST",
          cookie: owner.cookie,
          body: { handle: member.handle },
        })
      ).status,
    ).toBe(200);
    const s = await api("/api/messages/send", {
      method: "POST",
      cookie: member.cookie,
      body: { target: "#" + chName, content: "mine" },
    });
    expect(s.status).toBe(200);
    expect(
      (await api(`/api/channels/${ch.id}/members/${member.userId}`, { method: "DELETE", cookie: owner.cookie })).status,
    ).toBe(200);
    // 移出后：改/删自己的旧消息均 403（此前只查 sender 归属，仍可改删并触发广播）
    expect(
      (await api(`/api/messages/${s.data.messageId}`, { method: "PUT", cookie: member.cookie, body: { content: "x" } }))
        .status,
    ).toBe(403);
    expect((await api(`/api/messages/${s.data.messageId}`, { method: "DELETE", cookie: member.cookie })).status).toBe(
      403,
    );
    // 回归：公开频道消息不受私有频道成员资格影响，仍可改删
    const pub = await api("/api/messages/send", {
      method: "POST",
      cookie: member.cookie,
      body: { target: "#general", content: "pub" },
    });
    expect(pub.status).toBe(200);
    expect(
      (
        await api(`/api/messages/${pub.data.messageId}`, {
          method: "PUT",
          cookie: member.cookie,
          body: { content: "pub2" },
        })
      ).status,
    ).toBe(200);
    expect((await api(`/api/messages/${pub.data.messageId}`, { method: "DELETE", cookie: member.cookie })).status).toBe(
      200,
    );
  });
});
