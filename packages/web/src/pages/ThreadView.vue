<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { apiClient } from "../api";
import AgentProgressBar from "../components/agent/AgentProgressBar.vue";
import PendingInterruptBanner from "../components/agent/PendingInterruptBanner.vue";
import AttachmentView from "../components/chat/AttachmentView.vue";
import MarkdownContent from "../components/chat/MarkdownContent.vue";
import MessageComposer from "../components/chat/MessageComposer.vue";
import type { Attachment } from "../components/chat/types";
import EmptyState from "../components/EmptyState.vue";
import PageHeader from "../components/layout/PageHeader.vue";
import MessageSkeleton from "../components/skeleton/MessageSkeleton.vue";
import Avatar from "../components/ui/Avatar.vue";
import type { MentionScope } from "../composables";
import { formatTime } from "../lib/formatTime";
import { channelPath, scopedChannelKey } from "../lib/nav";
import {
  threadBufferKey,
  useChannelStore,
  useInterruptStore,
  useMessageStore,
  useServerStore,
  useUiStore,
} from "../stores";

interface ThreadMsg {
  id: string;
  channel_id: string;
  sender_id: string;
  senderId?: string;
  senderName: string;
  senderHandle?: string;
  senderType?: string;
  content: string;
  seq: number;
  time: string;
  editedAt?: string;
  edited_at?: string;
  deleted?: boolean;
  // F4：线程消息附件（server /thread 端点与 WS agent:deliver 均已下发）
  attachments?: Attachment[];
}

const route = useRoute();
const router = useRouter();
const messageStore = useMessageStore();
const channelStore = useChannelStore();
const uiStore = useUiStore();
const serverStore = useServerStore();
const interruptStore = useInterruptStore();

const channelName = computed(() => route.params.channelName as string);
const threadId = computed(() => route.params.threadId as string);
// guild 化：URL serverId 优先，旧链回落活跃 server
const routeServerId = computed<string | undefined>(() => {
  const p = route.params.serverId;
  return (Array.isArray(p) ? p[0] : p) || serverStore.activeServerId || undefined;
});

const threadKey = computed(() => {
  if (!channelName.value || !threadId.value) return "";
  // P0-2：与 wsDispatch 写入侧共用同一 key 约定——频道 key 为 scoped <sid>:#name
  return threadBufferKey(scopedChannelKey(routeServerId.value ?? null, "#" + channelName.value), threadId.value);
});

const channelHomePath = computed(() =>
  routeServerId.value ? channelPath(routeServerId.value, channelName.value) : `/channels/${channelName.value}`,
);

// 批次 C（P1.4）：本线程的 pending interrupt——批准=在本线程回复，驳回走 dismiss
const pendingInterrupts = computed(() =>
  channelName.value && threadId.value ? interruptStore.forChannel(channelName.value, threadId.value) : [],
);

// React 版 useMessageStore((s) => (threadKey ? s.messagesByTarget[threadKey] : undefined)) || []
const liveReplies = computed<any[]>(() => {
  if (!threadKey.value) return [];
  return messageStore.messagesByTarget[threadKey.value] || [];
});

const currentChannel = computed(() => channelStore.channels.find((c: any) => c.name === channelName.value));

const parent = ref<ThreadMsg | null>(null);
const replies = ref<ThreadMsg[]>([]);
const error = ref("");
// P1-16：加载中标志——首载（parent 为 null）期间显示骨架，不再整块空白；
// 线程切换期间旧内容保持显示（stale-while-revalidate，防闪空）
const loading = ref(false);
// W-A3：发送失败独立可见——load error 只在 !parent 时渲染整页错误，
// 线程已加载时回复失败此前零反馈（仅草稿保留）
const sendError = ref("");
let fetchedThreadId: string | null = null;

async function loadThread() {
  if (!threadId.value) return;
  // 顺带项：清上次线程的失败残留——否则失败后切线程，加载期间误显上一线程的错误态
  error.value = "";
  loading.value = true;
  try {
    const data = await apiClient<{ parent: ThreadMsg; replies: ThreadMsg[] }>(
      `/api/messages/thread/${threadId.value}`,
      { method: "GET" },
    );
    parent.value = data.parent;
    replies.value = data.replies || [];
    // 线程页可直达（不经频道页）——按父消息所在频道补拉成员缓存供头像解析
    const cid = data.parent?.channel_id;
    if (cid && !channelStore.membersByChannelId[String(cid)]) {
      void channelStore.fetchMembers(String(cid));
    }
  } catch {
    error.value = "加载线程失败";
  } finally {
    loading.value = false;
  }
}

// React 版 useEffect([threadId])：首次进入 / 切换线程时加载一次（用 ref 记录已加载的 id 去重）。
watch(
  threadId,
  (id) => {
    if (id && fetchedThreadId !== id) {
      fetchedThreadId = id;
      loadThread();
    }
  },
  { immediate: true },
);

// React 版 useEffect([liveReplies])：把 WS 实时推入的回复（camelCase 的 Message）合并进
// 本地 snake_case 的 replies，按 id 去重。
watch(liveReplies, (live) => {
  if (live.length === 0) return;
  const prev = replies.value;
  const known = new Set(prev.map((r) => r.id));
  const merged: ThreadMsg[] = [];
  for (const m of live) {
    if (known.has(m.id)) continue;
    merged.push({
      id: m.id,
      channel_id: m.channelId,
      sender_id: m.senderId,
      senderName: m.senderName,
      senderHandle: m.senderHandle,
      content: m.content,
      seq: m.seq,
      time: m.time,
      attachments: m.attachments,
    } as ThreadMsg);
  }
  if (merged.length > 0) replies.value = [...prev, ...merged];
});

// 实时跟随 message:update / message:delete：同步线程父消息与回复列表中的编辑/删除
watch(
  () => messageStore.lastMutation,
  (mut) => {
    if (!mut) return;
    if (mut.kind === "update" && typeof mut.content === "string") {
      if (parent.value?.id === mut.id) {
        parent.value = { ...parent.value, content: mut.content, editedAt: mut.editedAt };
      }
      if (replies.value.some((r) => r.id === mut.id)) {
        replies.value = replies.value.map((r) =>
          r.id === mut.id ? { ...r, content: mut.content!, editedAt: mut.editedAt } : r,
        );
      }
      return;
    }
    if (mut.kind === "delete") {
      if (parent.value?.id === mut.id) {
        parent.value = { ...parent.value, content: "", deleted: true };
      }
      if (replies.value.some((r) => r.id === mut.id)) {
        replies.value = mut.remove
          ? replies.value.filter((r) => r.id !== mut.id)
          : replies.value.map((r) => (r.id === mut.id ? { ...r, content: "", deleted: true } : r));
      }
    }
  },
);

// F4：透传 attachmentIds——server /send 已支持 threadId+附件同事务，此处此前只缺接线；
// 空文本+有附件允许发送（composer 的 canSend 口径与频道/DM 一致）
async function handleSend(content: string, attachmentIds: string[]) {
  if ((!content.trim() && attachmentIds.length === 0) || !channelName.value || !threadId.value) return;
  sendError.value = "";
  try {
    await apiClient("/api/messages/send", {
      method: "POST",
      body: { target: `#${channelName.value}:${threadId.value}`, content, threadId: threadId.value, attachmentIds },
    });
    await loadThread();
  } catch (err: any) {
    // 透出 server 400/403 原因（P1.33：content 上限/异频道 threadId/移出后无权限）；
    // rethrow 保留——MessageComposer 据此不清空草稿（doSend 侧已吞异常，不会 unhandled）
    sendError.value = err?.message || "回复失败";
    throw err;
  }
}

const mentionScope = computed<MentionScope>(() => ({
  channelId: parent.value?.channel_id ?? (currentChannel.value as any)?.id,
  channelType: (currentChannel.value as any)?.type,
}));

function localeString(iso: string): string {
  return new Date(iso).toLocaleString();
}

// 发送者头像：成员缓存解析（含 dm 行；channel_id 为该消息的频道 UUID）
function senderAvatar(msg: ThreadMsg): string | undefined {
  return channelStore.memberAvatarUrl(
    String(msg.channel_id || currentChannel.value?.id || ""),
    msg.senderId ?? msg.sender_id,
    msg.senderType,
  );
}

function openSender(msg: { senderHandle?: string }) {
  const h = String(msg.senderHandle || "").replace(/^@/, "");
  if (h) uiStore.openProfile({ handle: h, channelId: currentChannel.value?.id });
}
</script>

<template>
  <div v-if="error && !parent" class="flex flex-1 flex-col">
    <PageHeader
      title="线程"
      :breadcrumb="[{ label: '频道', to: channelHomePath }, { label: '线程' }]"
    />
    <div class="flex flex-1 items-center justify-center p-4">
      <EmptyState
        icon="alert"
        title="加载失败"
        :description="error"
        action-label="返回频道"
        @action="router.push(channelHomePath)"
      />
    </div>
  </div>

  <div v-else class="flex min-h-0 flex-1 flex-col">
    <PageHeader
      title="线程"
      :back-to="channelHomePath"
      :breadcrumb="[{ label: `#${channelName}`, to: channelHomePath }, { label: '线程' }]"
    />

    <AgentProgressBar :channel-name="channelName" />
    <PendingInterruptBanner :items="pendingInterrupts" />

    <div class="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
      <!-- P1-16：加载中显示骨架（首载 parent 为 null 期间），不再整块空白 -->
      <MessageSkeleton v-if="loading && !parent" />
      <div
        v-else-if="parent"
        class="rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-800"
      >
        <div class="mb-2 flex items-center gap-2">
          <button type="button" class="flex items-center gap-2" :disabled="!parent.senderHandle" @click="openSender(parent)">
            <Avatar :name="parent.senderName || parent.senderId || '?'" :src="senderAvatar(parent)" size="md" />
            <span class="text-sm font-semibold text-gray-900 hover:underline dark:text-white">
              {{ parent.senderName || parent.sender_id }}
            </span>
          </button>
          <span class="text-xs text-muted" :title="localeString(parent.time)">
            {{ formatTime(parent.time) }}
          </span>
          <span v-if="parent.editedAt || parent.edited_at" class="text-xs text-muted">(已编辑)</span>
        </div>
        <p v-if="parent.deleted" class="text-sm italic text-muted">该消息已删除</p>
        <MarkdownContent v-else :content="parent.content" />
        <AttachmentView
          v-if="!parent.deleted && parent.attachments && parent.attachments.length > 0"
          :attachments="parent.attachments"
        />
      </div>

      <div v-if="replies.length > 0" class="flex items-center gap-2">
        <div class="flex-1 border-t border-line" />
        <span class="text-xs text-muted">{{ replies.length }} 条回复</span>
        <div class="flex-1 border-t border-line" />
      </div>

      <div
        v-for="msg in replies"
        :key="msg.id"
        class="group flex gap-3 rounded p-2 hover:bg-gray-100 dark:hover:bg-gray-800/50"
      >
        <button type="button" class="shrink-0" :disabled="!msg.senderHandle" @click="openSender(msg)">
          <Avatar :name="msg.senderName || msg.senderId || '?'" :src="senderAvatar(msg)" size="md" />
        </button>
        <div class="min-w-0">
          <div class="flex items-baseline gap-2">
            <button
              type="button"
              class="text-sm font-semibold text-gray-900 hover:underline disabled:no-underline dark:text-white"
              :disabled="!msg.senderHandle"
              @click="openSender(msg)"
            >
              {{ msg.senderName || msg.sender_id }}
            </button>
            <span class="text-xs text-muted" :title="localeString(msg.time)">
              {{ formatTime(msg.time) }}
            </span>
            <span v-if="msg.editedAt || msg.edited_at" class="text-xs text-muted">(已编辑)</span>
          </div>
          <p v-if="msg.deleted" class="text-sm italic text-muted">该消息已删除</p>
          <MarkdownContent v-else :content="msg.content" />
          <AttachmentView
            v-if="!msg.deleted && msg.attachments && msg.attachments.length > 0"
            :attachments="msg.attachments"
          />
        </div>
      </div>

      <p v-if="replies.length === 0 && parent" class="text-center text-sm text-muted">
        还没有回复，说点什么吧
      </p>
    </div>

    <div class="border-t border-gray-200 p-4 dark:border-gray-700">
      <p v-if="sendError" class="mb-2 text-xs text-red-500">回复失败：{{ sendError }}</p>
      <MessageComposer
        placeholder="回复线程... (Enter 发送, Shift+Enter 换行, @ 提及)"
        :on-send="handleSend"
        :mention-scope="mentionScope"
      />
    </div>
  </div>
</template>
