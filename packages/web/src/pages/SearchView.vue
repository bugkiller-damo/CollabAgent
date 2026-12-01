<script setup lang="ts">
import { Hash, LoaderCircle, Lock, Search } from "@lucide/vue";
import { computed, markRaw, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { apiGet } from "../api";
import MarkdownContent from "../components/chat/MarkdownContent.vue";
import EmptyState from "../components/EmptyState.vue";
import PageHeader from "../components/layout/PageHeader.vue";
import SearchFilterDropdown, { type SearchFilterItem } from "../components/search/SearchFilterDropdown.vue";
import { formatTime } from "../lib/formatTime";
import { channelPath } from "../lib/nav";
import {
  buildSearchParams,
  DEFAULT_FILTERS,
  hasActiveFilters,
  type SearchFilters,
  type SearchScope,
  type TimeRange,
} from "../lib/searchFilters";
import { useChannelStore, useServerStore, useUiStore } from "../stores";

interface SearchResult {
  id: string;
  content: string;
  channelId: string;
  seq: number;
  time: string;
  senderName?: string;
  senderType?: string;
}

interface MemberRow {
  user_id: string;
  handle: string;
  display_name: string | null;
  avatar_url: string | null;
}
interface AgentRow {
  id: string;
  name: string;
  display_name: string | null;
  avatar_url: string | null;
  server_id: string;
}

const router = useRouter();
const uiStore = useUiStore();
const serverStore = useServerStore();
const channelStore = useChannelStore();
const query = ref("");
const filters = ref<SearchFilters>({ ...DEFAULT_FILTERS });
const senders = ref<SearchFilterItem[]>([]);
const results = ref<SearchResult[]>([]);
const loading = ref(false);
// P1-11：搜索失败原因——失败不再伪装成「没有找到匹配的消息」
const searchError = ref("");
const inputRef = ref<HTMLInputElement | null>(null);
let debounceTimer: ReturnType<typeof setTimeout> | undefined;
// 乱序响应护栏：慢的旧响应不得覆盖新请求的结果
let reqSeq = 0;

const scopeItems: SearchFilterItem[] = [
  { value: "all", label: "全部" },
  { value: "mentions", label: "@我" },
  { value: "human", label: "人类" },
  { value: "agent", label: "Agent" },
];
const timeItems: SearchFilterItem[] = [
  { value: "any", label: "不限时间" },
  { value: "today", label: "今天" },
  { value: "7d", label: "最近7天" },
  { value: "30d", label: "最近一个月" },
];

// scope 收窄到 human/agent 时发送者列表也只留同类型（mentions/全部 列全员）
const senderItems = computed(() =>
  filters.value.scope === "human" || filters.value.scope === "agent"
    ? senders.value.filter((i) => i.value.startsWith(filters.value.scope + ":"))
    : senders.value,
);
const channelItems = computed<SearchFilterItem[]>(() =>
  channelStore.channels.map((c: any) => ({
    value: String(c.id),
    label: "#" + c.name,
    icon: c.type === "private" || c.visibility === "private" ? markRaw(Lock) : markRaw(Hash),
  })),
);
const hasFilters = computed(() => hasActiveFilters(filters.value));
const searchActive = computed(() => query.value.trim().length > 0 || hasFilters.value);
const senderValue = computed(() =>
  filters.value.sender ? `${filters.value.sender.type}:${filters.value.sender.id}` : null,
);

async function loadSenders() {
  const sid = serverStore.activeServerId;
  senders.value = [];
  if (!sid) return;
  try {
    const [membersRes, agentsRes] = await Promise.all([
      apiGet<{ members: MemberRow[] }>(`/api/orgs/${sid}/members`),
      apiGet<{ agents: AgentRow[] }>("/api/agents"),
    ]);
    const humans: SearchFilterItem[] = (membersRes.members || []).map((u) => ({
      value: `human:${u.user_id}`,
      label: u.display_name || u.handle,
      sublabel: `@${u.handle}`,
      avatarName: u.display_name || u.handle,
      avatarSrc: u.avatar_url || undefined,
      badge: "成员",
    }));
    const agents: SearchFilterItem[] = (agentsRes.agents || [])
      .filter((a) => String(a.server_id) === sid)
      .map((a) => ({
        value: `agent:${a.id}`,
        label: a.display_name || a.name,
        sublabel: `@${a.name}`,
        avatarName: a.display_name || a.name,
        avatarSrc: a.avatar_url || undefined,
        badge: "Agent",
      }));
    senders.value = [...humans, ...agents];
  } catch {
    senders.value = []; // 发送者列表加载失败不挡搜索本体
  }
}

function onSenderPick(v: string | null) {
  if (!v) {
    filters.value.sender = null;
    return;
  }
  const sep = v.indexOf(":");
  filters.value.sender = { type: v.slice(0, sep) as "human" | "agent", id: v.slice(sep + 1) };
}
function onScopePick(v: string | null) {
  filters.value.scope = (v || "all") as SearchScope;
}
function onChannelPick(v: string | null) {
  filters.value.channelId = v;
}
function onTimePick(v: string | null) {
  filters.value.time = (v || "any") as TimeRange;
}
function clearFilters() {
  filters.value = { ...DEFAULT_FILTERS };
}

async function runSearch() {
  const id = ++reqSeq;
  const params = buildSearchParams(query.value, filters.value, new Date());
  if (!params) {
    results.value = [];
    searchError.value = "";
    loading.value = false;
    return;
  }
  loading.value = true;
  try {
    const data = await apiGet<{ results: SearchResult[] }>("/api/messages/search", params);
    if (id !== reqSeq) return;
    results.value = data.results || [];
    searchError.value = "";
  } catch (err: any) {
    if (id !== reqSeq) return;
    results.value = [];
    searchError.value = err?.message || "网络错误";
  } finally {
    if (id === reqSeq) loading.value = false;
  }
}

// scope 收窄到 human/agent 时若已选发送者是另一类型，清掉发送者——否则该发送者
// 被 senderItems 过滤出列表，chip 显示「未选」但筛选仍生效（静默空结果）
watch(
  () => filters.value.scope,
  (scope) => {
    if ((scope === "human" || scope === "agent") && filters.value.sender && filters.value.sender.type !== scope) {
      filters.value.sender = null;
    }
  },
);

// 筛选变化立即触发搜索（关键词输入仍走 300ms 防抖）
watch(filters, () => void runSearch(), { deep: true });

watch(
  () => serverStore.activeServerId,
  () => {
    // 切 server：筛选归零 + 发送者/频道数据源换新租户
    filters.value = { ...DEFAULT_FILTERS };
    void loadSenders();
    void channelStore.fetchChannels();
  },
);

function handleInput(e: Event) {
  const val = (e.target as HTMLInputElement).value;
  query.value = val;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => void runSearch(), 300);
}

function navigateTo(r: SearchResult) {
  const ch = r.channelId?.startsWith("#") ? r.channelId.slice(1) : r.channelId;
  uiStore.openSidebarPane("chat");
  uiStore.closeMobileDrawer();
  // 搜索随 x-server-id 注入圈定活跃 server（结果均属该 server），直接生成规范路径
  const sid = serverStore.activeServerId;
  void router.push(sid ? `${channelPath(sid, ch)}#${r.id}` : `/channels/${ch}#${r.id}`);
}

onMounted(async () => {
  await nextTick();
  inputRef.value?.focus();
  void loadSenders();
  if (channelStore.channels.length === 0) void channelStore.fetchChannels();
});
onUnmounted(() => {
  if (debounceTimer) clearTimeout(debounceTimer);
});
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <PageHeader title="搜索" subtitle="在频道消息里查找">
      <div class="relative w-full max-w-md">
        <span class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted">
          <Search class="h-4 w-4" />
        </span>
        <input
          ref="inputRef"
          type="text"
          :value="query"
          placeholder="搜索消息..."
          class="h-8 w-full rounded-lg border border-gray-200 bg-gray-50 pl-8 pr-3 text-sm text-gray-900 placeholder-gray-400 focus:border-blue-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 dark:border-gray-600 dark:bg-gray-700 dark:text-white"
          @input="handleInput"
        />
        <span v-if="loading" class="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted">
          <LoaderCircle class="h-4 w-4 animate-spin" />
        </span>
      </div>
    </PageHeader>

    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto w-full max-w-3xl">
      <div class="flex flex-wrap items-center gap-2 px-4 py-2">
        <SearchFilterDropdown
          label="发送者"
          :items="senderItems"
          :model-value="senderValue"
          searchable
          search-placeholder="搜索成员 / Agent"
          @update:model-value="onSenderPick"
        />
        <SearchFilterDropdown
          label="范围"
          :items="scopeItems"
          :model-value="filters.scope"
          :clearable="false"
          default-value="all"
          @update:model-value="onScopePick"
        />
        <SearchFilterDropdown
          label="频道"
          :items="channelItems"
          :model-value="filters.channelId"
          searchable
          search-placeholder="搜索频道"
          @update:model-value="onChannelPick"
        />
        <SearchFilterDropdown
          label="时间"
          :items="timeItems"
          :model-value="filters.time"
          :clearable="false"
          default-value="any"
          @update:model-value="onTimePick"
        />
        <button
          v-if="hasFilters"
          type="button"
          class="text-xs text-muted underline-offset-2 hover:text-ink hover:underline"
          @click="clearFilters"
        >
          清除筛选
        </button>
      </div>
      <p v-if="results.length > 0" class="px-4 py-2 text-xs text-muted">找到 {{ results.length }} 条结果</p>
      <button
        v-for="r in results"
        :key="r.id"
        type="button"
        class="w-full border-b border-gray-100 px-4 py-3 text-left last:border-0 hover:bg-gray-100 dark:border-gray-800 dark:hover:bg-gray-800/60"
        @click="navigateTo(r)"
      >
        <div class="mb-0.5 flex items-center gap-2 text-xs text-gray-500">
          <span v-if="r.senderName">{{ r.senderName }}</span>
          <span v-if="r.senderName">·</span>
          <span>{{ r.channelId || "?" }}</span>
          <span>·</span>
          <span>{{ formatTime(r.time) }}</span>
        </div>
        <div class="line-clamp-3 text-sm text-ink [&_*]:!text-sm [&_*]:!leading-snug">
          <MarkdownContent :content="r.content" />
        </div>
      </button>
      <!-- P1-11：失败显示错误态 + 重试，不再伪装成「没有找到匹配的消息」 -->
      <EmptyState
        v-if="searchActive && !loading && searchError"
        icon="alert"
        title="搜索失败"
        :description="searchError"
        action-label="重试"
        @action="runSearch"
      />
      <EmptyState
        v-else-if="searchActive && !loading && results.length === 0"
        icon="search"
        title="没有找到匹配的消息"
        description="换个关键词或调整筛选"
      />
      <EmptyState
        v-if="!searchActive"
        icon="search"
        title="搜索消息"
        description="输入关键词或选择筛选条件，在频道历史里查找"
      />
      </div>
    </div>
  </div>
</template>
