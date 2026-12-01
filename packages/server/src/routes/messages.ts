import type { FastifyInstance } from "fastify";
import { canAccessChannel, getChannelType } from "../lib/access.js";
import { filterAuthorizedAttachmentIds } from "../lib/attachment-access.js";
import { appendEvent } from "../lib/audit.js";
import { cleanChannelName, resolveChannel } from "../lib/channel.js";
import { dmOtherMembers, isDmTarget, type Party, resolveDmTarget } from "../lib/dm.js";
import { computeTriageAgents } from "../lib/manager-triage.js";
import { buildContentMatch } from "../lib/message-search.js";
import { inc } from "../lib/metrics.js";
import { createNotification } from "../lib/notifications.js";
import { isMachineOnline, isUserScopeOnline } from "../lib/presence.js";
import { attachmentsJson, reactionsJson } from "../lib/query-fragments.js";
import { resolveTenant, type TenantContext, UUID_RE } from "../lib/tenant.js";
import { MAX_MESSAGE_CONTENT_LEN } from "../lib/validators.js";
import { broadcast } from "../ws/handler.js";

export async function messageRoutes(app: FastifyInstance) {
  /**
   * O3：把租户上下文转成 canAccessChannel 的 server 级 RBAC 参数——
   * 显式租户（param/header/host）下：频道必须属于该 server 且调用者是该 server 成员；
   * 单租户降级（默认 server）下：保持既有行为不变。
   */
  function accessOptsOf(tenant: TenantContext) {
    return {
      serverId: tenant.explicit ? tenant.serverId : undefined,
      enforceServerMembership: tenant.explicit,
    };
  }

  // 从消息文本解析 @提及 的 handle（仅用于人类用户——handle 注册时限死 ASCII）
  function parseMentionHandles(content: string): string[] {
    const names = new Set<string>();
    for (const word of content.split(/\s+/)) {
      if (word.startsWith("@") && word.length > 1) {
        const name = word.slice(1).replace(/[^a-zA-Z0-9_]/g, "");
        if (name) names.add(name);
      }
    }
    return Array.from(names);
  }

  // PG ARE 元字符转义（scope=mentions 的 @handle 正则用）
  function escapeRegex(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  // 检测文本是否 @了某个名字：子串匹配 "@name"，且名字后不能紧跟字母/数字/下划线/中文
  // （防止 agent 名 "test" 误中 "@tester"）。支持中文 agent 名。
  function contentMentions(content: string, name: string): boolean {
    let idx = content.indexOf("@" + name);
    while (idx >= 0) {
      const after = content[idx + name.length + 1];
      if (after === undefined || !/[\p{L}\p{N}_]/u.test(after)) return true;
      idx = content.indexOf("@" + name, idx + 1);
    }
    return false;
  }

  // Get messages by channel
  app.get("/", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { channel, limit } = req.query as Record<string, string>;
    if (!channel) return reply.status(400).send({ error: "channel required" });
    const userId = req.user.sub;
    const tenant = await resolveTenant(app, req);
    // P1.28：legacy 降级的频道名解析也必须圈定在默认 server 内——resolveTenant 的
    // 降级分支本就返回默认 server id（tenant.ts「降级：单租户部署的默认 server」，
    // tenant.test「默认降级读默认社区的 #general」即此语义）。此前传 undefined 导致
    // `WHERE name=$1 LIMIT 1` 跨 server 任取同名频道（无 ORDER BY，命中取决于堆物理
    // 布局）——同名频道存在时 legacy 读写可能打到别的社区（测试实锤的跨社区串名）。
    // RBAC 降级豁免是另一条轴，仍走 accessOptsOf 不变。
    const scope = tenant.serverId ?? undefined;
    let channelId: string;
    if (isDmTarget(channel)) {
      const me: Party = { id: userId, type: "human", handle: req.user.handle ?? "unknown" };
      const resolved = await resolveDmTarget(app, me, channel, scope);
      if (!resolved) return reply.status(404).send({ error: "dm peer not found" });
      channelId = resolved.channelId;
    } else {
      const ch = await resolveChannel(app, channel, "id", scope);
      if (!ch) return reply.status(404).send({ error: "channel not found" });
      channelId = ch.id;
    }
    if (!(await canAccessChannel(app, channelId, userId, accessOptsOf(tenant)))) {
      return reply.status(403).send({ error: "no access to this channel" });
    }
    // P0.6：limit 钳制到 [1,200]（对齐 notifications 写法），防单请求全量捞取的响应体/DB 压力
    const lim = Math.min(Math.max(parseInt(limit || "50", 10) || 50, 1), 200);
    const result = await app.pg.query(
      'SELECT m.id, m.channel_id, m.server_id, m.sender_id as "senderId", m.sender_type as "senderType", COALESCE(u.display_name, u.handle, ag.display_name, ag.name, \'User\') as "senderName", COALESCE(u.handle, ag.name) as "senderHandle", m.content, m.seq, m.thread_id, m.task_number, m.task_status, m.task_assignee, m.created_at as "time", m.edited_at as "editedAt", (SELECT COUNT(*) FROM messages WHERE thread_id = m.id)::int as "replyCount", ' +
        reactionsJson() +
        ", " +
        attachmentsJson() +
        " FROM messages m LEFT JOIN users u ON m.sender_id = u.id LEFT JOIN agents ag ON m.sender_id = ag.id WHERE m.channel_id = $1 AND m.thread_id IS NULL ORDER BY m.seq DESC LIMIT $2",
      [channelId, lim + 1], // 多取一条判断 hasMore
    );
    const hasMore = result.rows.length > lim;
    if (hasMore) result.rows.pop(); // 去掉多取的那条
    return { messages: result.rows.reverse(), hasMore };
  });

  // Get thread replies
  app.get("/thread/:messageId", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { messageId } = req.params as Record<string, string>;
    const tenant = await resolveTenant(app, req);
    // F4：parent/replies 都带 attachments 聚合（与频道 /history 共用 query-fragments 片段），
    // 否则线程里发的附件消息在 ThreadView 渲染不出（只见到空 content）。
    const parent = await app.pg.query(
      'SELECT m.id, m.channel_id, m.content, m.sender_id as "senderId", m.sender_type as "senderType", COALESCE(u.display_name, u.handle, ag.display_name, ag.name, \'User\') as "senderName", COALESCE(u.handle, ag.name) as "senderHandle", m.created_at as "time", ' +
        attachmentsJson() +
        " FROM messages m LEFT JOIN users u ON m.sender_id = u.id LEFT JOIN agents ag ON m.sender_id = ag.id WHERE m.id = $1",
      [messageId],
    );
    if (parent.rows.length === 0) return reply.status(404).send({ error: "message not found" });
    if (!(await canAccessChannel(app, String(parent.rows[0].channel_id), req.user.sub, accessOptsOf(tenant)))) {
      return reply.status(403).send({ error: "no access to this channel" });
    }
    const replies = await app.pg.query(
      'SELECT m.id, m.channel_id, m.sender_id as "senderId", m.sender_type as "senderType", COALESCE(u.display_name, u.handle, ag.display_name, ag.name, \'User\') as "senderName", COALESCE(u.handle, ag.name) as "senderHandle", m.content, m.seq, m.created_at as "time", ' +
        attachmentsJson() +
        " FROM messages m LEFT JOIN users u ON m.sender_id = u.id LEFT JOIN agents ag ON m.sender_id = ag.id WHERE m.thread_id = $1 ORDER BY m.seq ASC",
      [messageId],
    );
    return { parent: parent.rows[0], replies: replies.rows };
  });

  app.post("/send", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { channelId, content, target, threadId, attachmentIds, clientNonce } = req.body as {
      channelId?: string;
      content?: string;
      target?: string;
      threadId?: string;
      attachmentIds?: string[];
      clientNonce?: string;
    };
    const ids: string[] = Array.isArray(attachmentIds) ? attachmentIds : [];
    if ((!content || !content.trim()) && ids.length === 0) {
      return reply.status(400).send({ error: "content or attachment required" });
    }
    // P1.33：content 应用层上限（此前唯一上限是全局 bodyLimit，见 validators.ts）
    if (typeof content === "string" && content.length > MAX_MESSAGE_CONTENT_LEN) {
      return reply.status(400).send({ error: `content too long (max ${MAX_MESSAGE_CONTENT_LEN})` });
    }
    if (!target) return reply.status(400).send({ error: "target required" });
    // clientNonce（O15 幂等去重键）：可选；传了就必须是 8–64 位字母/数字/连字符，
    // 非法直接 400——格式合法的 nonce 才允许进入下面的唯一索引去重路径。
    if (clientNonce !== undefined && (typeof clientNonce !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(clientNonce))) {
      return reply.status(400).send({ error: "invalid clientNonce" });
    }
    const hasNonce = clientNonce !== undefined;
    const userId = req.user.sub;
    const senderHandle = String(req.user?.handle || "unknown");
    const tenant = await resolveTenant(app, req);
    // P1.28：同 GET /——legacy 降级频道名解析圈定默认 server（跨社区串名实锤，见上）
    const scope = tenant.serverId ?? undefined;
    let resolvedChannelId = channelId;
    let resolvedServerId: string | undefined;
    let dmPeer: Party | undefined;
    const dm = isDmTarget(target);
    if (!resolvedChannelId) {
      if (dm) {
        const me: Party = { id: userId, type: "human", handle: senderHandle };
        const resolved = await resolveDmTarget(app, me, target, scope);
        if (!resolved) return reply.status(404).send({ error: "dm peer not found" });
        resolvedChannelId = resolved.channelId;
        dmPeer = resolved.peer;
      } else {
        const ch = await resolveChannel(app, target, "id, server_id", scope);
        if (!ch) return reply.status(404).send({ error: "channel not found" });
        resolvedChannelId = ch.id;
        resolvedServerId = ch.server_id;
      }
    }
    if (!(await canAccessChannel(app, resolvedChannelId, userId, accessOptsOf(tenant)))) {
      return reply.status(403).send({ error: "no access to this channel" });
    }
    // P1.33：threadId 必须指向本频道内的真实消息——此前原样进 INSERT：不存在的 id 撞
    // thread_id FK 500、异频道 id 造成跨频道线程错乱。非 UUID 预检防 22P02 cast 500；
    // 不存在与异频道统一 400（不回 404/403，避免泄露异频道消息的存在性）。
    if (threadId) {
      if (!UUID_RE.test(threadId)) return reply.status(400).send({ error: "invalid threadId" });
      const parent = await app.pg.query<{ channel_id: string }>("SELECT channel_id FROM messages WHERE id = $1", [
        threadId,
      ]);
      if (parent.rows.length === 0 || String(parent.rows[0].channel_id) !== String(resolvedChannelId)) {
        return reply.status(400).send({ error: "thread not found in this channel" });
      }
    }
    if (!resolvedServerId) {
      const sv = await app.pg.query<{ server_id: string }>("SELECT server_id FROM channels WHERE id = $1", [
        resolvedChannelId,
      ]);
      resolvedServerId = sv.rows[0]?.server_id;
    }
    const channelType = await getChannelType(app, resolvedChannelId);
    // 消息本体 + （公开频道的）agent 自动入圈 + 附件挂载 一个事务提交。
    // （通知放在事务外：通知失败不应回滚消息本身）
    //
    // 幂等（O15）：带 clientNonce 时消息本体 INSERT 置于事务最前面，用
    // ON CONFLICT (channel_id, client_nonce) WHERE client_nonce IS NOT NULL DO NOTHING
    // （部分唯一索引的冲突目标必须带上索引谓词）。冲突时 RETURNING 为空，说明该 nonce
    // 已成功发过一次——本次是「重放」：DO NOTHING 不报错、事务保持有效，直接查出首条
    // 消息短路返回，事务内跳过审计/入圈/附件写入，事务外跳过通知/广播/指标，
    // 因此重放不会产生任何重复副作用，也不会提交半个事务。
    const { msg, attachments, mentionAgents, deduplicated } = await app.pg.transaction(async (tx) => {
      // O9：同频道并发发送串行化——pg_advisory_xact_lock（随事务提交/回滚释放）保证
      // 「事务提交顺序 == seq 赋值顺序」。BIGSERIAL 只保证唯一不保证提交有序：无锁时
      // seq=101 的事务可能先于 seq=100 提交，断线补拉（WHERE seq > lastSeenSeq）会永久
      // 漏掉晚提交的那条。键取 hashtextextended(channel_id) → 锁粒度单频道，不跨频道阻塞。
      // （agent/task 的单语句自提交 INSERT 重排窗口在微秒级执行器内，见 02 方案 O9 注记。）
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [resolvedChannelId]);
      const result = hasNonce
        ? await tx.query(
            `INSERT INTO messages (channel_id, server_id, sender_id, sender_type, content, thread_id, client_nonce)
             VALUES ($1, $2, $3, 'human', $4, $5, $6)
             ON CONFLICT (channel_id, client_nonce) WHERE client_nonce IS NOT NULL DO NOTHING
             RETURNING id, seq, created_at`,
            [resolvedChannelId, resolvedServerId, userId, content || "", threadId || null, clientNonce],
          )
        : await tx.query(
            "INSERT INTO messages (channel_id, server_id, sender_id, sender_type, content, thread_id) VALUES ($1, $2, $3, 'human', $4, $5) RETURNING id, seq, created_at",
            [resolvedChannelId, resolvedServerId, userId, content || "", threadId || null],
          );
      // 幂等重放：RETURNING 为空 = 同频道 + 同 nonce 的首条消息已存在，查出并短路返回
      if (result.rows.length === 0) {
        const existed = await tx.query(
          "SELECT id, seq, created_at FROM messages WHERE channel_id = $1 AND client_nonce = $2",
          [resolvedChannelId, clientNonce],
        );
        return { msg: existed.rows[0] as any, attachments: [] as any[], mentionAgents: undefined, deduplicated: true };
      }
      const msg = result.rows[0] as any;
      // 审计事件（O2）：与消息写入同事务，追加 message.send 事件进哈希链
      await appendEvent(tx, {
        actorId: userId,
        actorType: "human",
        verb: "message.send",
        objectType: "message",
        objectId: String(msg.id),
        payload: {
          channelId: resolvedChannelId,
          serverId: resolvedServerId ?? null,
          content: content || "",
          threadId: threadId ?? null,
        },
      });
      let mentionAgents: string[] | undefined;
      // @提及 agent：按频道类型决定「谁能被唤醒」。
      // 检测方式：对候选 agent 名做子串匹配（支持中文名；此前按 ASCII 解析 handle，
      // 会把中文名剥光——"@716测试机" 变成 "716" 查无此人，"@悬疑小说家" 直接变空串）。
      if (!dm && content && content.includes("@")) {
        if (channelType === "public") {
          // 候选集：频道所在 server 的 agent + 发送者自己名下的 agent（与 /invite 回退一致）
          // + 已是本频道成员的 agent：agent 默认落在主人私有空间，前两个条件对频道内其他
          // 用户都不成立——只看组织归属的话，被邀请入圈的他人 agent 对别人既不可见也唤不醒，
          // 「邀请入圈」形同虚设。成员口径与私有频道分支一致（那边本来就只认 channel_members）。
          const candidates = await tx.query<{ name: string }>(
            `SELECT name FROM agents WHERE duty = 'on' AND (server_id = $1 OR user_id = $2
               OR id IN (SELECT member_id FROM channel_members WHERE channel_id = $3 AND member_type = 'agent'))`,
            [resolvedServerId, userId, resolvedChannelId],
          );
          const mentionedNames = candidates.rows.map((r) => r.name).filter((n) => n && contentMentions(content, n));
          if (mentionedNames.length > 0) {
            // 公开频道：自动入圈收窄（2026-09-17 审计 Q2）——非成员 agent 仅在
            // 属主 opt-in（consent_channel_invite）或发送者本人名下时才被拉入频道；
            // 已是成员的命中行靠 ON CONFLICT 跳过（管理员/属主邀请过的不受影响）。
            await tx.query(
              `INSERT INTO channel_members (channel_id, member_id, member_type, role)
               SELECT $1, a.id, 'agent', 'member' FROM agents a
               WHERE a.duty = 'on' AND a.name = ANY($2) AND (a.consent_channel_invite OR a.user_id = $3
                 OR a.id IN (SELECT member_id FROM channel_members WHERE channel_id = $1 AND member_type = 'agent'))
               ON CONFLICT DO NOTHING`,
              [resolvedChannelId, mentionedNames, userId],
            );
            // 只唤醒「现在确已是成员」的 agent——未被征得属主同意的不入圈也不唤醒，
            // 避免 daemon 空 spawn 后回复 403 的资源浪费
            const wakeable = await tx.query<{ name: string }>(
              `SELECT a.name FROM agents a
                JOIN channel_members cm ON cm.member_id = a.id AND cm.member_type = 'agent' AND cm.channel_id = $1
               WHERE a.name = ANY($2)`,
              [resolvedChannelId, mentionedNames],
            );
            mentionAgents = wakeable.rows.map((r) => r.name);
          } else {
            mentionAgents = [];
          }
        } else {
          // 私有频道：不自动入圈（非管理员不能拉人），只唤醒「已经是成员」的 agent。
          // 不在列表里的 agent daemon 不会 spawn —— 避免起了 PTY 回复时再被 403 的资源浪费。
          const members = await tx.query<{ name: string }>(
            `SELECT a.name FROM agents a
             JOIN channel_members cm ON cm.member_id = a.id AND cm.member_type = 'agent' AND cm.channel_id = $1
             WHERE a.duty = 'on'`,
            [resolvedChannelId],
          );
          mentionAgents = members.rows.map((r) => r.name).filter((n) => n && contentMentions(content, n));
        }
      }
      let attachments: any[] = [];
      if (ids.length > 0) {
        // 2026-09-17 审计 F1（高危）修复：绑定前授权过滤——发送者须为附件上传者，
        // 或对附件已挂载的某个频道可访问（即当前本就读得到它）。无权/不存在的 id
        // 静默过滤，防「把他人私信附件绑进公开频道 → 全站可读化」。
        const bindable = await filterAuthorizedAttachmentIds(app, userId, ids);
        if (bindable.length > 0) {
          const values = bindable.map((_, i) => `($1, $${i + 2})`).join(", ");
          await tx.query(
            `INSERT INTO message_attachments (message_id, attachment_id) VALUES ${values} ON CONFLICT DO NOTHING`,
            [msg.id, ...bindable],
          );
          const att = await tx.query<{
            id: string;
            filename: string;
            mimeType: string;
            sizeBytes: number;
            url: string;
          }>(
            // F7：url 发 /api/attachments/<id>（ACL 端点），不发 storage_url capability URL
            `SELECT id, filename, mime_type as "mimeType", size_bytes as "sizeBytes", ('/api/attachments/' || id) as url FROM attachments WHERE id = ANY($1)`,
            [bindable],
          );
          attachments = att.rows;
        }
      }
      return { msg, attachments, mentionAgents, deduplicated: false };
    });

    // 幂等重放：直接返回首条消息的标识——不重复通知/广播/@唤醒/审计，channelId 对齐正常路径 DM 语义
    if (deduplicated) {
      return {
        state: "sent",
        messageId: msg.id,
        messageSeq: msg.seq,
        clientNonce,
        deduplicated: true,
        channelId: dm ? "dm:" + resolvedChannelId : undefined,
      };
    }

    // @提及用户 → 通知（SELECT 已批量化，createNotification 含 INSERT）
    if (!dm && content && content.includes("@")) {
      const atNames = parseMentionHandles(content);
      if (atNames.length > 0) {
        const users = await app.pg.query<{ id: string; handle: string; display_name: string }>(
          "SELECT id, handle, display_name FROM users WHERE handle = ANY($1)",
          [atNames],
        );
        for (const u of users.rows) {
          if (String(u.id) === userId) continue;
          // 2026-09-17 审计 F2 修复：@提及通知与 agent mention 同口径——被提及者
          // 必须能访问该频道（private/dm 需成员；公开频道需 server 成员）。否则
          // 私有频道消息 @ 错人时，频道名 + 200 字内容预览会泄给非成员。
          if (!(await canAccessChannel(app, resolvedChannelId, String(u.id)))) continue;
          await createNotification(app, {
            userId: String(u.id),
            type: "@mention",
            actorId: String(userId),
            actorName: String(senderHandle),
            channelId: resolvedChannelId,
            messageId: String(msg.id),
            title: `${senderHandle} 在消息中提到了你`,
            body: (content || "").slice(0, 200),
            // 动态页/通知铃铛点击跳转要用（旧行无此字段，web 侧按 channelId 兜底解析）；
            // guild 化补 serverId——跨 server 同名频道按 server 段精确落地
            metadata: { channelName: cleanChannelName(target), serverId: resolvedServerId },
          });
        }
      }
    }

    const senderName = req.user?.display_name || req.user?.handle || "unknown";
    // T8 分诊：无 agent 会被唤醒 + 顶层消息 + 频道开关开 → 附加单选经理。
    // 查询放在事务外：开关/经理变更不该回滚已提交的消息；失败则本条不分诊。
    let triageAgents: string[] | undefined;
    if (!dm && !threadId) {
      try {
        const ch = await app.pg.query<{ manager_triage_enabled: boolean }>(
          "SELECT manager_triage_enabled FROM channels WHERE id = $1",
          [resolvedChannelId],
        );
        let managerName: string | null = null;
        if (ch.rows[0]?.manager_triage_enabled) {
          const mgr = await app.pg.query<{ name: string }>(
            `SELECT a.name FROM channel_members cm JOIN agents a ON a.id = cm.member_id
              WHERE cm.channel_id = $1 AND cm.member_type = 'agent' AND cm.is_manager = true AND a.duty = 'on'
              ORDER BY cm.joined_at ASC LIMIT 1`,
            [resolvedChannelId],
          );
          managerName = mgr.rows[0]?.name ?? null;
        }
        triageAgents = computeTriageAgents({
          dm,
          threadId,
          mentionAgents,
          enabled: !!ch.rows[0]?.manager_triage_enabled,
          managerName,
        });
      } catch (err: any) {
        console.warn("[messages] T8 triage lookup failed:", err?.message ?? err);
      }
    }
    // DM：浏览器侧用稳定的 dm:<uuid> 作为会话键；并附带 agent 接收方供 daemon「无需 @」唤醒
    let dmAgentRecipients: string[] | undefined;
    if (dm) {
      const others = await dmOtherMembers(app, resolvedChannelId, userId);
      dmAgentRecipients = others.agents.map((a) => a.handle);
      // P1.25：DM → 对端人类收 dm 通知（agent 对端无通知中心，靠 daemon WS 唤醒，
      // 由上面 dmAgentRecipients 承担；人机双成员的 DM 只通知人类一方）。放事务外
      // best-effort：单个收方失败不阻断发送，与上方 @mention 通知同语义。
      // 自言自语（DM 频道只有自己）时 others.humans 为空，自然不通知。
      for (const h of others.humans) {
        try {
          await createNotification(app, {
            userId: h.id,
            type: "dm",
            actorId: String(userId),
            actorName: senderHandle,
            channelId: resolvedChannelId,
            messageId: String(msg.id),
            title: `${senderHandle} 给你发来私信`,
            body: (content || "").slice(0, 200),
          });
        } catch (err: any) {
          req.log.warn({ err }, "dm notification failed");
        }
      }
    }
    const channelIdOut = dm ? "dm:" + resolvedChannelId : "#" + cleanChannelName(target);
    broadcast(resolvedChannelId, {
      type: "agent:deliver",
      seq: msg.seq,
      message: {
        id: msg.id,
        seq: msg.seq,
        channelId: channelIdOut,
        serverId: resolvedServerId,
        senderId: userId,
        senderName,
        senderHandle,
        senderType: "human",
        content: content || "",
        time: msg.created_at,
        threadId: threadId || null,
        attachments,
        // O15：clientNonce 回显给频道内各端，供发送方把广播与本地待确认消息对上（有传才带）
        ...(hasNonce ? { clientNonce } : {}),
        // server 预过滤的「有权回应的 agent」列表：daemon 只 spawn 列表内的 agent，
        // 空数组 = 有人被 @ 但无人有权回应 → 不 spawn（避免 PTY 空转）。
        ...(mentionAgents !== undefined ? { mentionAgents } : {}),
        ...(triageAgents ? { triageAgents } : {}),
        ...(dm ? { dm: true, dmAgentRecipients, dmPeerHandle: dmPeer?.handle } : {}),
      },
    });
    inc("messagesSent");
    if (dm) inc("dmSent");
    let skippedMentions: { handle: string; reason: "off_duty" | "unreachable" }[] | undefined;
    if (!dm && content && content.includes("@")) {
      try {
        const off = await app.pg.query<{ name: string }>(
          "SELECT name FROM agents WHERE duty = 'off' AND (server_id = $1 OR user_id = $2)",
          [resolvedServerId, userId],
        );
        const skipped = off.rows.map((r) => r.name).filter((n) => n && contentMentions(content, n));
        if (skipped.length) skippedMentions = skipped.map((handle) => ({ handle, reason: "off_duty" as const }));
      } catch {
        /* 提示失败不影响发送 */
      }
      // A4/§8.13⑥：频道广播事件按 serverId 做 daemon scope 过滤——被 @ 的
      // agent 属主若在本频道 server scope 内没有任何 daemon 在线（托管机器连在
      // 别的 server / 不在线），唤醒事件会被静默丢弃，发送方却只看到 sent。
      // 此时把 agent 标为 unreachable 告警，让发送方知道 @ 永远不会生效。
      if (mentionAgents?.length && resolvedServerId) {
        try {
          const hosts = await app.pg.query<{ name: string; user_id: string; machine_uuid: string | null }>(
            `SELECT a.name, a.user_id, c.machine_uuid
               FROM agents a LEFT JOIN computers c ON c.id = a.computer_id
              WHERE a.name = ANY($1)`,
            [mentionAgents],
          );
          const unreachable: { handle: string; reason: "unreachable" }[] = [];
          for (const row of hosts.rows) {
            const uid = String(row.user_id);
            // bound 机：必须该机在本频道 scope 在线（机连在别的 server = 不可达）；
            // unbound：属主在本频道 scope 内有任一机器在线即可接收广播。
            const reachable = row.machine_uuid
              ? isMachineOnline(uid, row.machine_uuid, resolvedServerId)
              : isUserScopeOnline(uid, resolvedServerId);
            if (!reachable) unreachable.push({ handle: row.name, reason: "unreachable" });
          }
          if (unreachable.length) {
            console.warn(
              `[Messages] @mention unreachable in server scope ${resolvedServerId}: ${unreachable
                .map((u) => u.handle)
                .join(",")} — owner daemon not online in this scope (cross-server mention would be silently dropped)`,
            );
            skippedMentions = [...(skippedMentions ?? []), ...unreachable];
          }
        } catch {
          /* 可达性告警失败不影响发送 */
        }
      }
    }
    return {
      state: "sent",
      messageId: msg.id,
      messageSeq: msg.seq,
      attachments,
      channelId: dm ? "dm:" + resolvedChannelId : undefined,
      ...(hasNonce ? { clientNonce } : {}),
      ...(skippedMentions?.length ? { skippedMentions } : {}),
    };
  });

  app.get("/history", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { channel, before, after, limit, threadId } = req.query as Record<string, string>;
    if (!channel) return reply.status(400).send({ error: "channel required" });
    const userId = req.user.sub;
    const tenant = await resolveTenant(app, req);
    // P1.28：同 GET /——legacy 降级频道名解析圈定默认 server（跨社区串名实锤，见上）
    const scope = tenant.serverId ?? undefined;
    let resolvedChannelId: string;
    if (isDmTarget(channel)) {
      const me: Party = { id: userId, type: "human", handle: req.user.handle ?? "unknown" };
      const resolved = await resolveDmTarget(app, me, channel, scope);
      if (!resolved) return reply.status(404).send({ error: "dm peer not found" });
      resolvedChannelId = resolved.channelId;
    } else if (channel.startsWith("#")) {
      const ch = await resolveChannel(app, channel, "id", scope);
      if (!ch) return reply.status(404).send({ error: "channel not found" });
      resolvedChannelId = ch.id;
    } else {
      resolvedChannelId = String(channel);
    }
    if (!(await canAccessChannel(app, resolvedChannelId, userId, accessOptsOf(tenant)))) {
      return reply.status(403).send({ error: "no access to this channel" });
    }
    let query =
      'SELECT m.id, m.channel_id, m.server_id, m.sender_id as "senderId", m.sender_type as "senderType", COALESCE(u.display_name, u.handle, ag.display_name, ag.name, \'User\') as "senderName", COALESCE(u.handle, ag.name) as "senderHandle", m.content, m.seq, m.thread_id, m.task_number, m.task_status, m.task_assignee, m.created_at as "time", m.edited_at as "editedAt", (SELECT COUNT(*) FROM messages WHERE thread_id = m.id)::int as "replyCount", ' +
      reactionsJson() +
      ", " +
      attachmentsJson() +
      " FROM messages m LEFT JOIN users u ON m.sender_id = u.id LEFT JOIN agents ag ON m.sender_id = ag.id WHERE m.channel_id = $1 AND m.thread_id IS NULL";
    const params: (string | number)[] = [resolvedChannelId];
    let p = 2;
    if (threadId) {
      query += " AND m.thread_id = $" + p++;
      params.push(threadId);
    }
    if (before) {
      query += " AND seq < $" + p++;
      params.push(Number(before));
    }
    if (after) {
      query += " AND seq > $" + p++;
      params.push(Number(after));
    }
    // 分页方向（O9/O15）：
    // - 带 before（翻旧页）或默认（首页）：取「最新一页」——DESC LIMIT 后 reverse 成升序，
    //   hasMore 表示「还有更旧的」；
    // - 仅带 after（断线补拉的前向游标）：取「最旧一页」——ASC LIMIT，
    //   hasMore 表示「还有更新的」，客户端用本页最大 seq 作为下一个 after 继续前翻。
    //   （DESC 语义下 after 只能拿到窗口内最新一页，游标一步到顶，>1 页的缺口会被静默截断。）
    const forward = after !== undefined && before === undefined;
    // P0.6：limit 钳制到 [1,200]（对齐 notifications 写法），防单请求全量捞取的响应体/DB 压力
    const lim = Math.min(Math.max(parseInt(limit || "50", 10) || 50, 1), 200);
    query += forward ? " ORDER BY seq ASC LIMIT $" + p : " ORDER BY seq DESC LIMIT $" + p;
    params.push(lim);
    const result = await app.pg.query(query, params);
    const rows = forward ? result.rows : result.rows.reverse();
    return { messages: rows, hasMore: result.rows.length >= lim };
  });

  app.get("/search", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { q, senderId, senderType, scope, channelId, since } = req.query as Record<string, string | undefined>;
    const userId = req.user.sub;
    const tenant = await resolveTenant(app, req);

    // ---- 筛选参数校验（全部单选；非法值 400）----
    if ((senderId === undefined) !== (senderType === undefined)) {
      return reply.status(400).send({ error: "invalid sender" });
    }
    if (senderId !== undefined && (!UUID_RE.test(senderId) || (senderType !== "human" && senderType !== "agent"))) {
      return reply.status(400).send({ error: "invalid sender" });
    }
    if (scope !== undefined && scope !== "mentions" && scope !== "human" && scope !== "agent") {
      return reply.status(400).send({ error: "invalid scope" });
    }
    if (channelId !== undefined && !UUID_RE.test(channelId)) {
      return reply.status(400).send({ error: "invalid channelId" });
    }
    if (since !== undefined && Number.isNaN(Date.parse(since))) {
      return reply.status(400).send({ error: "invalid since" });
    }

    // 仅搜调用方可见的频道：公开频道，或其为成员的私有/DM 频道
    // 关键词走 ILIKE 子串（'simple' 分词不切 CJK，子串查询须 ILIKE）；
    // 多词 AND，由 migration 036 的 pg_trgm GIN 索引 idx_messages_content_trgm 加速。
    // 关键词可选——无关键词时须至少一个筛选器命中，否则短路空结果（与纯空白 q 同形态）
    // O3：搜索限定在当前租户 server（显式租户或单租户默认 server）——不跨社区漏数据
    const match = buildContentMatch(q, 1);
    const hasFilters = senderId !== undefined || scope !== undefined || channelId !== undefined || since !== undefined;
    if (!match && !hasFilters) return { results: [], total: 0 };

    const params: unknown[] = match ? [...match.params] : [];
    const add = (v: unknown) => `$${params.push(v)}`;
    const conditions: string[] = [];
    if (match) conditions.push(match.clause);
    if (senderId !== undefined) {
      conditions.push(`m.sender_id::text = ${add(senderId)} AND m.sender_type = ${add(senderType)}`);
    }
    if (scope === "human" || scope === "agent") {
      conditions.push(`m.sender_type = ${add(scope)}`);
    } else if (scope === "mentions") {
      // @我：与 contentMentions 同口径——@handle 后不得紧跟字母/数字/下划线
      const h = await app.pg.query<{ handle: string }>("SELECT handle FROM users WHERE id = $1", [userId]);
      const handle = h.rows[0]?.handle;
      if (!handle) return { results: [], total: 0 };
      conditions.push(`m.content ~* ${add(`@${escapeRegex(handle)}([^[:alnum:]_]|$)`)}`);
    }
    if (channelId !== undefined) conditions.push(`m.channel_id = ${add(channelId)}`);
    if (since !== undefined) conditions.push(`m.created_at >= ${add(since)}::timestamptz`);

    const userRef = add(userId);
    let serverFilter = "";
    if (tenant.serverId) serverFilter = ` AND m.server_id = ${add(tenant.serverId)}`;
    const limitRef = add(50);

    const result = await app.pg.query(
      `SELECT m.id, m.content, '#' || c.name as "channelId", m.seq, m.created_at as "time", m.sender_id as "senderId", m.sender_type as "senderType",
              COALESCE(su.display_name, su.handle, sa.display_name, sa.name) as "senderName"
         FROM messages m
         JOIN channels c ON c.id = m.channel_id
         LEFT JOIN users su ON m.sender_type = 'human' AND su.id = m.sender_id
         LEFT JOIN agents sa ON m.sender_type = 'agent' AND sa.id = m.sender_id
         LEFT JOIN channel_members cm ON cm.channel_id = c.id AND cm.member_id::text = ${userRef} AND cm.member_type = 'human'
        WHERE (c.type NOT IN ('private','dm') OR cm.member_id IS NOT NULL)
          AND ${conditions.join(" AND ")}${serverFilter}
        ORDER BY m.created_at DESC LIMIT ${limitRef}`,
      params,
    );
    return { results: result.rows, total: result.rows.length };
  });

  // 搜索跳转定位（P1-12 修复）：按消息 id 拿回 channel/seq/threadId，客户端据此
  // 用 /history?before=seq+1 回填目标窗口并滚动居中。此前前端拿 id 前缀当关键词
  // 调 /search（全文索引只覆盖 content，id 永不命中），回填路径实质是死代码。
  app.get("/:messageId/locate", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { messageId } = req.params as Record<string, string>;
    if (!UUID_RE.test(messageId)) return reply.status(400).send({ error: "invalid messageId" });
    const tenant = await resolveTenant(app, req);
    const r = await app.pg.query<{
      id: string;
      channelId: string;
      channelName: string;
      seq: string;
      threadId: string | null;
    }>(
      `SELECT m.id, m.channel_id AS "channelId", c.name AS "channelName", m.seq, m.thread_id AS "threadId"
         FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.id = $1`,
      [messageId],
    );
    if (r.rows.length === 0) return reply.status(404).send({ error: "message not found" });
    const row = r.rows[0];
    if (!(await canAccessChannel(app, String(row.channelId), req.user.sub, accessOptsOf(tenant)))) {
      return reply.status(403).send({ error: "no access to this channel" });
    }
    return {
      id: row.id,
      channelId: row.channelId,
      channel: "#" + row.channelName,
      seq: Number(row.seq),
      threadId: row.threadId,
    };
  });

  // 编辑消息（仅本人，保留旧内容至 message_edits）
  app.put("/:messageId", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { messageId } = req.params as Record<string, string>;
    const { content } = req.body as { content?: string };
    if (!content || !content.trim()) return reply.status(400).send({ error: "content required" });
    if (content.length > MAX_MESSAGE_CONTENT_LEN) {
      return reply.status(400).send({ error: `content too long (max ${MAX_MESSAGE_CONTENT_LEN})` });
    }
    const userId = req.user.sub;
    const tenant = await resolveTenant(app, req);
    const m = await app.pg.query<{ sender_id: string; channel_id: string; content: string | null }>(
      "SELECT sender_id, channel_id, content FROM messages WHERE id = $1",
      [messageId],
    );
    if (m.rows.length === 0) return reply.status(404).send({ error: "message not found" });
    if (String(m.rows[0].sender_id) !== String(userId)) {
      return reply.status(403).send({ error: "can only edit your own messages" });
    }
    // P1.33：被移出私有频道/DM 的成员不得再改自己的旧消息（此前只查 sender 归属，
    // 移出后仍可改内容并触发广播）
    if (!(await canAccessChannel(app, String(m.rows[0].channel_id), userId, accessOptsOf(tenant)))) {
      return reply.status(403).send({ error: "no access to this channel" });
    }
    const oldContent = String(m.rows[0].content || "");
    // 编辑历史 + 消息更新 + 审计事件 一个事务提交（O2）
    const r = await app.pg.transaction(async (tx) => {
      await tx.query("INSERT INTO message_edits (message_id, old_content, edited_by) VALUES ($1, $2, $3)", [
        messageId,
        oldContent,
        userId,
      ]);
      const updated = await tx.query<{ id: string; content: string; editedAt: string }>(
        'UPDATE messages SET content = $1, edited_at = now() WHERE id = $2 RETURNING id, content, edited_at as "editedAt"',
        [content, messageId],
      );
      await appendEvent(tx, {
        actorId: userId,
        actorType: "human",
        verb: "message.edit",
        objectType: "message",
        objectId: messageId,
        payload: { oldContent, newContent: content },
      });
      return updated.rows[0];
    });
    broadcast(String(m.rows[0].channel_id), {
      type: "message:update",
      message: { id: messageId, content, editedAt: r.editedAt },
    });
    return { message: r };
  });

  // 消息编辑历史（需频道可见性：编辑历史同样包含消息内容）
  app.get("/:messageId/edits", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { messageId } = req.params as Record<string, string>;
    const tenant = await resolveTenant(app, req);
    const m = await app.pg.query<{ channel_id: string }>("SELECT channel_id FROM messages WHERE id = $1", [messageId]);
    if (m.rows.length === 0) return reply.status(404).send({ error: "message not found" });
    if (!(await canAccessChannel(app, String(m.rows[0].channel_id), req.user.sub, accessOptsOf(tenant)))) {
      return reply.status(403).send({ error: "no access to this channel" });
    }
    const r = await app.pg.query(
      "SELECT id, old_content, edited_by, edited_at FROM message_edits WHERE message_id = $1 ORDER BY edited_at ASC",
      [messageId],
    );
    return { edits: r.rows };
  });

  app.post("/:messageId/reactions", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { messageId } = req.params as Record<string, string>;
    const { emoji } = req.body as Record<string, unknown>;
    const tenant = await resolveTenant(app, req);
    const m = await app.pg.query<{ channel_id: string }>("SELECT channel_id FROM messages WHERE id = $1", [messageId]);
    if (m.rows.length === 0) return reply.status(404).send({ error: "message not found" });
    if (!(await canAccessChannel(app, String(m.rows[0].channel_id), req.user.sub, accessOptsOf(tenant)))) {
      return reply.status(403).send({ error: "no access to this channel" });
    }
    await app.pg.query(
      "INSERT INTO message_reactions (message_id, user_id, emoji) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [messageId, req.user.sub, emoji as string],
    );
    return { ok: true };
  });

  // 删除表情反应
  app.delete("/:messageId/reactions/:emoji", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { messageId, emoji } = req.params as Record<string, string>;
    const tenant = await resolveTenant(app, req);
    const m = await app.pg.query<{ channel_id: string }>("SELECT channel_id FROM messages WHERE id = $1", [messageId]);
    if (m.rows.length === 0) return reply.status(404).send({ error: "message not found" });
    if (!(await canAccessChannel(app, String(m.rows[0].channel_id), req.user.sub, accessOptsOf(tenant)))) {
      return reply.status(403).send({ error: "no access to this channel" });
    }
    await app.pg.query("DELETE FROM message_reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3", [
      messageId,
      req.user.sub,
      emoji,
    ]);
    return { ok: true };
  });

  // 删除消息（仅本人）
  app.delete("/:messageId", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { messageId } = req.params as Record<string, string>;
    const userId = req.user.sub;
    const tenant = await resolveTenant(app, req);
    const m = await app.pg.query("SELECT sender_id, channel_id FROM messages WHERE id = $1", [messageId]);
    if (m.rows.length === 0) return reply.status(404).send({ error: "message not found" });
    if (String(m.rows[0].sender_id) !== String(userId)) {
      return reply.status(403).send({ error: "can only delete your own messages" });
    }
    // P1.33：与编辑同口径——被移出私有频道/DM 后不得再删旧消息并触发广播
    if (!(await canAccessChannel(app, String(m.rows[0].channel_id), userId, accessOptsOf(tenant)))) {
      return reply.status(403).send({ error: "no access to this channel" });
    }
    // 先删 reactions / attachments（如果有）防止 FK 悬挂
    // 不级联删 thread replies（保留历史），仅软删父消息内容
    // 审计事件（O2）：删除 + 追加 message.delete 事件一个事务提交
    await app.pg.transaction(async (tx) => {
      await tx.query("DELETE FROM message_reactions WHERE message_id = $1", [messageId]);
      await tx.query("DELETE FROM message_attachments WHERE message_id = $1", [messageId]);
      await tx.query(
        "UPDATE messages SET content = '', task_number = NULL, task_status = NULL, task_assignee = NULL WHERE id = $1",
        [messageId],
      );
      await appendEvent(tx, {
        actorId: userId,
        actorType: "human",
        verb: "message.delete",
        objectType: "message",
        objectId: messageId,
        payload: {},
      });
    });
    broadcast(String(m.rows[0].channel_id), { type: "message:delete", message: { id: messageId } });
    return { ok: true };
  });
}
