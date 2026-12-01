import type { Message } from "@collabagent/shared";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

// mock api 层：fetchHistory/backfill 走 apiGet，发送走 apiPost（共享契约见任务说明）
vi.mock("../api", () => ({
  apiClient: vi.fn(),
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}));

import { apiGet, apiPost } from "../api";
import { clearMessageCaches } from "../lib/message-cache";
import { threadBufferKey, useMessageStore } from "./messageStore";

const apiGetMock = vi.mocked(apiGet);
const apiPostMock = vi.mocked(apiPost);

// ---- harness：对齐 messageStore.sync.test.ts 的 localStorage stub 风格 ----
let lsData: Map<string, string>;

function stubLocalStorage() {
  lsData = new Map<string, string>();
  globalThis.localStorage = {
    getItem: (k: string) => lsData.get(k) ?? null,
    setItem: (k: string, v: string) => void lsData.set(k, String(v)),
    removeItem: (k: string) => void lsData.delete(k),
    clear: () => lsData.clear(),
    // #19 清盘遍历依赖 key(i)：stub 必须对齐真实 Storage 语义（此前恒 null 是 harness 缺欠）
    key: (i: number) => [...lsData.keys()][i] ?? null,
    get length() {
      return lsData.size;
    },
  } as Storage;
}

function msg(target: string, seq: number, id = `m-${target}-${seq}`): Message {
  return {
    id,
    seq,
    channelId: target,
    senderId: "u-1",
    senderName: "Alice",
    senderType: "human",
    content: `hello ${seq}`,
    time: new Date().toISOString(),
  } as Message;
}

function pendingStorage(): Record<
  string,
  { nonce: string; status: string; attachmentIds?: string[]; failReason?: string }[]
> {
  return JSON.parse(lsData.get("pending_msgs_v1") || "{}");
}

beforeEach(() => {
  stubLocalStorage();
  setActivePinia(createPinia());
  vi.clearAllMocks();
});

describe("backfill 断线增量补拉", () => {
  it("单页补齐：按 seq 排序、按 id 去重、推进 lastSeenSeq", async () => {
    const store = useMessageStore();
    store.receiveMessage(msg("#a", 1));
    store.receiveMessage(msg("#a", 3)); // lastSeenSeq = 3
    // 服务端按升序返回，这里故意给乱序 + 一条已存在的重复 id
    apiGetMock.mockResolvedValueOnce({
      messages: [msg("#a", 5), msg("#a", 4), msg("#a", 3)],
      hasMore: false,
    } as any);

    await store.backfillTarget("#a");

    expect(apiGetMock).toHaveBeenCalledTimes(1);
    // 非 scoped key → (url, params, signal, init) 后两位为 undefined（无 x-server-id 覆盖）
    expect(apiGetMock).toHaveBeenCalledWith(
      "/api/messages/history",
      {
        channel: "#a",
        after: "3",
        limit: "200",
      },
      undefined,
      undefined,
    );
    const list = store.messagesByTarget["#a"];
    expect(list.map((m) => m.seq)).toEqual([1, 3, 4, 5]); // 升序且 m-#a-3 未重复入列
    expect(store.lastSeenSeq["#a"]).toBe(5);
  });

  it("多页 hasMore 循环：after 游标随页推进，hasMore=false 即止", async () => {
    const store = useMessageStore();
    apiGetMock.mockImplementation(async (url: string, params?: Record<string, string>) => {
      expect(url).toBe("/api/messages/history");
      const after = Number(params?.after || 0);
      if (after === 0) return { messages: [msg("#a", 1), msg("#a", 2)], hasMore: true } as any;
      if (after === 2) return { messages: [msg("#a", 3), msg("#a", 4)], hasMore: true } as any;
      if (after === 4) return { messages: [msg("#a", 5)], hasMore: false } as any;
      throw new Error(`unexpected after=${after}`);
    });

    await store.backfillTarget("#a");

    expect(apiGetMock).toHaveBeenCalledTimes(3);
    expect(store.messagesByTarget["#a"].map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(store.lastSeenSeq["#a"]).toBe(5);
  });

  it("空页即止，不继续翻页", async () => {
    const store = useMessageStore();
    apiGetMock.mockResolvedValueOnce({ messages: [], hasMore: true } as any);

    await store.backfillTarget("#a");

    expect(apiGetMock).toHaveBeenCalledTimes(1);
  });

  it("失败静默：不抛出、不推进 lastSeenSeq、保留 live-only", async () => {
    const store = useMessageStore();
    store.receiveMessage(msg("#a", 7));
    apiGetMock.mockRejectedValueOnce(new Error("network down"));

    await expect(store.backfillTarget("#a")).resolves.toBeUndefined();

    expect(store.lastSeenSeq["#a"]).toBe(7);
    expect(store.messagesByTarget["#a"].map((m) => m.seq)).toEqual([7]);
  });

  it("in-flight 护栏：重入只发一次请求", async () => {
    const store = useMessageStore();
    let release!: (v: unknown) => void;
    apiGetMock.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));

    const p1 = store.backfillTarget("#a");
    const p2 = store.backfillTarget("#a"); // 重入直接返回
    release({ messages: [msg("#a", 1)], hasMore: false });
    await Promise.all([p1, p2]);

    expect(apiGetMock).toHaveBeenCalledTimes(1);
    // 护栏已释放，下一轮可正常补拉
    apiGetMock.mockResolvedValueOnce({ messages: [], hasMore: false } as any);
    await store.backfillTarget("#a");
    expect(apiGetMock).toHaveBeenCalledTimes(2);
  });

  it("fetchHistory 推进 lastSeenSeq；before 翻旧页不回退（且改走 /history——根端点不读 before）", async () => {
    const store = useMessageStore();
    apiGetMock.mockImplementation(async (url: string, params?: Record<string, string>) => {
      if (params?.before) {
        // 搜索跳转回填路径：before 翻旧页打 /api/messages/history（根端点会静默丢弃 before）
        expect(url).toBe("/api/messages/history");
        return { messages: [msg("#a", 4), msg("#a", 5)] } as any;
      }
      expect(url).toBe("/api/messages");
      return { messages: [msg("#a", 9), msg("#a", 10)] } as any;
    });

    await store.fetchHistory("#a");
    expect(store.lastSeenSeq["#a"]).toBe(10);

    await store.fetchHistory("#a", { before: 6, limit: 50 });
    expect(store.lastSeenSeq["#a"]).toBe(10); // 旧页 max=5，不回退
  });

  // P1-10：fetchHistory 竞态归并（整体置换 → 按 id 归并）
  it("await 期间到达的 live 消息不被抹掉（按 id 归并 + seq 升序），水位不回退", async () => {
    const store = useMessageStore();
    let release!: (v: unknown) => void;
    apiGetMock.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));

    const p = store.fetchHistory("#a");
    // 请求在途：live 投递到达（receiveMessage 推进水位至 11）
    store.receiveMessage(msg("#a", 11, "m-live"));
    release({ messages: [msg("#a", 9), msg("#a", 10)] });
    await p;

    // 修复前：整体置换成 [9,10]，m-live 从 UI 消失且 backfill after=11 补不回
    expect(store.messagesByTarget["#a"].map((m) => m.seq)).toEqual([9, 10, 11]);
    expect(store.lastSeenSeq["#a"]).toBe(11); // live 水位不被 fetched max=10 回退
    // localStorage 缓存存归并结果（下次进频道即时渲染含 live 消息）
    const cached = JSON.parse(lsData.get("msgs_#a") || "[]") as Message[];
    expect(cached.map((m) => m.id)).toContain("m-live");
  });

  it("before 翻旧页与现有列表归并（不再整体置换成旧窗口）", async () => {
    const store = useMessageStore();
    store.receiveMessage(msg("#a", 9));
    store.receiveMessage(msg("#a", 10));
    apiGetMock.mockResolvedValueOnce({ messages: [msg("#a", 6), msg("#a", 7)] } as any);

    await store.fetchHistory("#a", { before: 8, limit: 50 });

    // ChannelView highlight 回填场景：旧窗口并入，现有新消息保留
    expect(store.messagesByTarget["#a"].map((m) => m.seq)).toEqual([6, 7, 9, 10]);
  });

  it("同 id 冲突以 server fetched 为准（权威覆盖本地陈旧字段）", async () => {
    const store = useMessageStore();
    store.receiveMessage({ ...msg("#a", 3, "m-x"), content: "local-stale" });
    apiGetMock.mockResolvedValueOnce({ messages: [{ ...msg("#a", 3, "m-x"), content: "server-truth" }] } as any);

    await store.fetchHistory("#a");

    const list = store.messagesByTarget["#a"];
    expect(list).toHaveLength(1); // 按 id 去重不双份
    expect(list[0].content).toBe("server-truth");
  });

  // P1-11：fetchHistory 失败记录 loadError，UI 据此区分「空频道」与「加载失败」
  it("P1-11：失败写入 loadError 且保留已渲染消息；成功后清除", async () => {
    const store = useMessageStore();
    store.receiveMessage(msg("#a", 1));
    apiGetMock.mockRejectedValueOnce(new Error("network down"));
    await store.fetchHistory("#a");

    expect(store.loadError["#a"]).toBe("network down");
    expect(store.messagesByTarget["#a"]).toHaveLength(1); // 失败不把已渲染消息置换为空

    apiGetMock.mockResolvedValueOnce({ messages: [msg("#a", 2)] } as any);
    await store.fetchHistory("#a");
    expect(store.loadError["#a"]).toBeUndefined(); // 重试成功清除错误记录
  });

  it("backfillAll 对全部 target 补拉（worker-pool 并发）", async () => {
    const store = useMessageStore();
    store.receiveMessage(msg("#a", 1));
    store.receiveMessage(msg("#b", 2));
    apiGetMock.mockImplementation(async (_url: string, params?: Record<string, string>) => {
      const seq = params?.channel === "#a" ? 2 : 3;
      return { messages: [msg(params?.channel || "", seq)], hasMore: false } as any;
    });

    await store.backfillAll();

    expect(apiGetMock).toHaveBeenCalledTimes(2);
    expect(store.messagesByTarget["#a"].map((m) => m.seq)).toEqual([1, 2]);
    expect(store.messagesByTarget["#b"].map((m) => m.seq)).toEqual([2, 3]);
  });

  it("backfillAll 跳过线程缓冲区 key（P0-2：thread key 会被 server cleanChannelName 清成主频道名，把顶层历史灌进线程）", async () => {
    const store = useMessageStore();
    store.receiveMessage(msg("#a", 1));
    store.receiveThreadReply("a:12345678", msg("#a", 2, "m-reply"));
    apiGetMock.mockResolvedValue({ messages: [], hasMore: false } as any);

    await store.backfillAll();

    // 只对主频道 key 发 history，thread key 不产生请求
    expect(apiGetMock).toHaveBeenCalledTimes(1);
    expect(apiGetMock).toHaveBeenCalledWith(
      "/api/messages/history",
      {
        channel: "#a",
        after: "1",
        limit: "200",
      },
      undefined,
      undefined,
    );
  });
});

describe("receiveThreadReply 线程缓冲区（P0-2）", () => {
  it("threadBufferKey：去 # + threadId 前 8 位（与 ThreadView 路由参数同口径）", () => {
    expect(threadBufferKey("#general", "12345678-1234-1234-1234-123456789abc")).toBe("general:12345678");
    expect(threadBufferKey("general", "12345678-1234-1234-1234-123456789abc")).toBe("general:12345678");
    expect(threadBufferKey("dm:uuid-1", "abcdef00-0000-0000-0000-000000000000")).toBe("dm:uuid-1:abcdef00");
  });

  it("按 id 去重追加；不落 localStorage 缓存、不推进 lastSeenSeq", () => {
    const store = useMessageStore();
    store.receiveThreadReply("a:12345678", msg("#a", 5, "m-r1"));
    store.receiveThreadReply("a:12345678", msg("#a", 6, "m-r2"));
    store.receiveThreadReply("a:12345678", msg("#a", 5, "m-r1")); // 重复投递
    expect(store.messagesByTarget["a:12345678"].map((m) => m.id)).toEqual(["m-r1", "m-r2"]);
    expect(store.lastSeenSeq["a:12345678"]).toBeUndefined();
    expect(lsData.get("msgs_a:12345678")).toBeUndefined();
  });
});

describe("pending 乐观发送队列", () => {
  it("enqueue 生成 tempId/nonce 并持久化 queued", () => {
    const store = useMessageStore();
    const item = store.enqueuePending("#a", "hi");

    expect(item.tempId).toMatch(/^tmp-\d+-[a-z0-9]{4}$/);
    expect(item.nonce).toMatch(/^n-[a-z0-9]{24}$/);
    expect(store.pendingByTarget["#a"]).toHaveLength(1);
    expect(pendingStorage()["#a"][0]).toMatchObject({ nonce: item.nonce, status: "queued" });
  });

  it("flush 成功：apiPost 带 clientNonce，移除队列并清空持久化", async () => {
    const store = useMessageStore();
    const item = store.enqueuePending("#a", "hello");
    apiPostMock.mockResolvedValueOnce({ state: "ok", messageId: "m1", messageSeq: 1 } as any);

    await store.flushPending("#a");

    expect(apiPostMock).toHaveBeenCalledTimes(1);
    expect(apiPostMock.mock.calls[0][0]).toBe("/api/messages/send");
    expect(apiPostMock.mock.calls[0][1]).toMatchObject({
      target: "#a",
      content: "hello",
      clientNonce: item.nonce,
    });
    expect(store.pendingByTarget["#a"]).toBeUndefined();
    expect(pendingStorage()).toEqual({}); // 成功后持久化清空
  });

  it("flush 串行：多条 queued 按序发送", async () => {
    const store = useMessageStore();
    const i1 = store.enqueuePending("#a", "one");
    const i2 = store.enqueuePending("#a", "two");
    apiPostMock.mockResolvedValue({ state: "ok" } as any);

    await store.flushPending("#a");

    expect(apiPostMock).toHaveBeenCalledTimes(2);
    expect(apiPostMock.mock.calls[0][1]).toMatchObject({ clientNonce: i1.nonce });
    expect(apiPostMock.mock.calls[1][1]).toMatchObject({ clientNonce: i2.nonce });
    expect(store.pendingByTarget["#a"]).toBeUndefined();
  });

  it("flush 失败：标 failed 并中断本轮，持久化为 failed", async () => {
    const store = useMessageStore();
    store.enqueuePending("#a", "one");
    store.enqueuePending("#a", "two");
    apiPostMock.mockRejectedValueOnce(new Error("boom"));

    await store.flushPending("#a");

    const list = store.pendingByTarget["#a"];
    expect(list.map((p) => p.status)).toEqual(["failed", "queued"]); // 失败后剩余保持 queued
    expect(pendingStorage()["#a"].map((p) => p.status)).toEqual(["failed", "queued"]);
  });

  it("W-A3：flush 失败记录 server 文案 failReason 并持久化；转入 sending 时清除", async () => {
    const store = useMessageStore();
    const item = store.enqueuePending("#a", "long");
    apiPostMock.mockRejectedValueOnce(new Error("content too long (max 10000)"));

    await store.flushPending("#a");

    expect(store.pendingByTarget["#a"][0]).toMatchObject({
      status: "failed",
      failReason: "content too long (max 10000)",
    });
    // 持久化带 failReason（刷新后原因不丢）
    expect(pendingStorage()["#a"][0].failReason).toBe("content too long (max 10000)");

    // retry 进入 sending 时清除陈旧原因（setPendingStatus 仅 failed 态留存 failReason）
    apiPostMock.mockImplementationOnce(async () => {
      expect(store.pendingByTarget["#a"][0].failReason).toBeUndefined();
      return { state: "ok" } as any;
    });
    await store.retryPending("#a", item.tempId);
    expect(store.pendingByTarget["#a"]).toBeUndefined(); // 成功移除
  });

  it("W-A3：retry 再失败更新 failReason 为最新原因", async () => {
    const store = useMessageStore();
    const item = store.enqueuePending("#a", "x");
    apiPostMock.mockRejectedValueOnce(new Error("first"));
    await store.flushPending("#a");
    expect(store.pendingByTarget["#a"][0].failReason).toBe("first");

    apiPostMock.mockRejectedValueOnce(new Error("no access"));
    await store.retryPending("#a", item.tempId);
    expect(store.pendingByTarget["#a"][0].failReason).toBe("no access");
  });

  it("retry 沿用同一 nonce 重发，成功后移除", async () => {
    const store = useMessageStore();
    const item = store.enqueuePending("#a", "again");
    apiPostMock.mockRejectedValueOnce(new Error("boom"));
    await store.flushPending("#a");
    expect(store.pendingByTarget["#a"][0].status).toBe("failed");

    apiPostMock.mockResolvedValueOnce({ state: "ok", deduplicated: true } as any);
    await store.retryPending("#a", item.tempId);

    expect(apiPostMock).toHaveBeenCalledTimes(2);
    expect(apiPostMock.mock.calls[1][1]).toMatchObject({ clientNonce: item.nonce }); // 同一 nonce
    expect(store.pendingByTarget["#a"]).toBeUndefined();
  });

  it("discard 移除指定项并同步持久化", () => {
    const store = useMessageStore();
    const i1 = store.enqueuePending("#a", "one");
    store.enqueuePending("#a", "two");

    store.discardPending("#a", i1.tempId);

    expect(store.pendingByTarget["#a"].map((p) => p.content)).toEqual(["two"]);
    expect(pendingStorage()["#a"]).toHaveLength(1);
  });

  it("持久化恢复：queued/failed 原样恢复，sending 归 queued", () => {
    lsData.set(
      "pending_msgs_v1",
      JSON.stringify({
        "#a": [
          { tempId: "t1", nonce: "n-a", content: "q", status: "queued" },
          { tempId: "t2", nonce: "n-b", content: "f", status: "failed" },
          { tempId: "t3", nonce: "n-c", content: "s", status: "sending" },
        ],
      }),
    );
    setActivePinia(createPinia()); // 重新建 store 触发恢复
    const store = useMessageStore();

    expect(store.pendingByTarget["#a"].map((p) => p.status)).toEqual(["queued", "failed", "queued"]);
  });

  it("ackPendingByNonce 移除匹配乐观行（跨 target），不影响其他项", () => {
    const store = useMessageStore();
    const a = store.enqueuePending("#a", "from-a");
    store.enqueuePending("#b", "from-b");

    store.ackPendingByNonce(a.nonce);

    expect(store.pendingByTarget["#a"]).toBeUndefined();
    expect(store.pendingByTarget["#b"]).toHaveLength(1);
    expect(pendingStorage()["#a"]).toBeUndefined();

    store.ackPendingByNonce("n-not-exist"); // 无匹配不动作
    expect(store.pendingByTarget["#b"]).toHaveLength(1);
  });

  it("flushAllPending 补发全部 target（上会话恢复的 queued）", async () => {
    const store = useMessageStore();
    store.enqueuePending("#a", "one");
    store.enqueuePending("dm:x", "two");
    apiPostMock.mockResolvedValue({ state: "ok" } as any);

    await store.flushAllPending();

    expect(apiPostMock).toHaveBeenCalledTimes(2);
    expect(store.pendingByTarget).toEqual({});
  });
});

// F5：带附件消息与纯文本同走 pending 链路（ChannelView/DmView 调用点已收编）——
// 两段式保持：文件先传完，队列里只存已上传的 attachmentIds。
describe("pending 附件消息（F5）", () => {
  it("enqueue 带 attachmentIds 并随队列持久化", () => {
    const store = useMessageStore();
    const item = store.enqueuePending("#a", "with att", ["att-1", "att-2"]);

    expect(item.attachmentIds).toEqual(["att-1", "att-2"]);
    expect(pendingStorage()["#a"][0]).toMatchObject({ attachmentIds: ["att-1", "att-2"], status: "queued" });
  });

  it("空附件数组归一为 undefined（纯文本不携带噪音字段）", () => {
    const store = useMessageStore();
    const item = store.enqueuePending("#a", "plain", []);

    expect(item.attachmentIds).toBeUndefined();
    expect(pendingStorage()["#a"][0].attachmentIds).toBeUndefined();
  });

  it("flush 把 attachmentIds 与 clientNonce 一起 POST；成功后移除并清持久化", async () => {
    const store = useMessageStore();
    const item = store.enqueuePending("#a", "", ["att-1"]); // 空文本+附件（附件消息合法形态）
    apiPostMock.mockResolvedValueOnce({ state: "ok" } as any);

    await store.flushPending("#a");

    expect(apiPostMock.mock.calls[0][0]).toBe("/api/messages/send");
    expect(apiPostMock.mock.calls[0][1]).toMatchObject({
      target: "#a",
      content: "",
      attachmentIds: ["att-1"],
      clientNonce: item.nonce,
    });
    expect(store.pendingByTarget["#a"]).toBeUndefined();
    expect(pendingStorage()).toEqual({});
  });

  it("失败不丢附件：failed 态持久化带 attachmentIds，retry 沿用同 nonce+附件重发", async () => {
    const store = useMessageStore();
    const item = store.enqueuePending("#a", "x", ["att-9"]);
    apiPostMock.mockRejectedValueOnce(new Error("network down"));

    await store.flushPending("#a");

    expect(store.pendingByTarget["#a"][0]).toMatchObject({ status: "failed", attachmentIds: ["att-9"] });
    expect(pendingStorage()["#a"][0].attachmentIds).toEqual(["att-9"]);

    apiPostMock.mockResolvedValueOnce({ state: "ok" } as any);
    await store.retryPending("#a", item.tempId);

    expect(apiPostMock.mock.calls[1][1]).toMatchObject({ attachmentIds: ["att-9"], clientNonce: item.nonce });
    expect(store.pendingByTarget["#a"]).toBeUndefined();
  });

  it("持久化恢复：带附件的 queued 项刷新后 attachmentIds 仍在", () => {
    lsData.set(
      "pending_msgs_v1",
      JSON.stringify({
        "#a": [{ tempId: "t1", nonce: "n-a", content: "", status: "queued", attachmentIds: ["att-1"] }],
      }),
    );
    setActivePinia(createPinia()); // 重新建 store 触发恢复
    const store = useMessageStore();

    expect(store.pendingByTarget["#a"][0]).toMatchObject({ status: "queued", attachmentIds: ["att-1"] });
  });
});

// #19 登出清盘联动：clearMessageCaches()（lib）→ store 创建时注册的回调同步清内存态。
// SPA 登出不整页刷新，内存态不清则 in-flight flush 失败会把旧账号草稿重写回 localStorage。
describe("登出清盘联动（#19）", () => {
  it("clearMessageCaches 联动复位内存态：消息/水位/loadError/pending 全清 + localStorage 移除", async () => {
    const store = useMessageStore();
    // 造状态：一条 live 消息（写缓存+水位）、一条离线草稿、一次失败（写 loadError）
    apiGetMock.mockRejectedValueOnce(new Error("boom"));
    await store.fetchHistory("#a");
    store.receiveMessage(msg("#a", 1));
    store.enqueuePending("#a", "draft");
    expect(Object.keys(store.messagesByTarget).length).toBeGreaterThan(0);
    expect(store.lastSeenSeq["#a"]).toBeTruthy();
    expect(store.loadError["#a"]).toBe("boom");
    expect(store.pendingByTarget["#a"]).toHaveLength(1);

    clearMessageCaches();

    expect(store.messagesByTarget).toEqual({});
    expect(store.lastSeenSeq).toEqual({});
    expect(store.loadError).toEqual({});
    expect(store.pendingByTarget).toEqual({});
    expect(lsData.get("msgs_#a")).toBeUndefined();
    expect(lsData.get("pending_msgs_v1")).toBeUndefined();
  });

  it("重复 clearMessageCaches 幂等：无状态时再清不抛错", () => {
    const store = useMessageStore();
    store.receiveMessage(msg("#a", 1));
    clearMessageCaches();
    expect(() => clearMessageCaches()).not.toThrow();
    expect(store.messagesByTarget).toEqual({});
  });
});

describe("线程实时联动（replyCount 递增与 lastMutation）", () => {
  it("receiveThreadReply 传父频道与 threadId 时，自动递增父消息 replyCount 且重复 id 不重复加", () => {
    const store = useMessageStore();
    const parent = { ...msg("#general", 1), id: "abcd1234-full-uuid", replyCount: 1 } as any;
    store.receiveMessage(parent);

    const r1 = { ...msg("#general", 2), id: "r1" };
    store.receiveThreadReply("general:abcd1234", r1, "#general", "abcd1234");
    expect((store.messagesByTarget["#general"][0] as any).replyCount).toBe(2);

    // 重复投递同一回复 id → 去重，不二次自增
    store.receiveThreadReply("general:abcd1234", r1, "#general", "abcd1234");
    expect((store.messagesByTarget["#general"][0] as any).replyCount).toBe(2);
  });

  it("applyMessageUpdate / applyMessageDelete 记录 lastMutation 供 ThreadView 同步", () => {
    const store = useMessageStore();
    store.receiveMessage(msg("#general", 1));

    store.applyMessageUpdate("m-1", "updated", "2026-11-30T10:00:00.000Z");
    expect(store.lastMutation).toMatchObject({
      kind: "update",
      id: "m-1",
      content: "updated",
      editedAt: "2026-11-30T10:00:00.000Z",
    });

    store.applyMessageDelete("m-1", { remove: false });
    expect(store.lastMutation).toMatchObject({
      kind: "delete",
      id: "m-1",
      remove: false,
    });
  });
});
