<script setup lang="ts">
import { type AgentPresence, composePresence, normalizeRuntimeId, PRESENCE_LABEL } from "@collabagent/shared";
import { Crown, MoreHorizontal, UserMinus, UserPlus } from "@lucide/vue";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { apiClient, apiGet } from "../api";
import ConfirmDialog from "../components/ConfirmDialog.vue";
import EmptyState from "../components/EmptyState.vue";
import PageHeader from "../components/layout/PageHeader.vue";
import SidebarSection from "../components/layout/SidebarSection.vue";
import MemberProfileBody from "../components/people/MemberProfileBody.vue";
import PeopleInviteModal from "../components/people/PeopleInviteModal.vue";
import Avatar from "../components/ui/Avatar.vue";
import Button from "../components/ui/Button.vue";
import Input from "../components/ui/Input.vue";
import SegmentedControl from "../components/ui/SegmentedControl.vue";
import { LG_QUERY, useMediaQuery } from "../composables";
import { runtimeCatalog, useAgentStore, useAuthStore, useChannelStore, useServerStore, useUiStore } from "../stores";
import { toast } from "../stores/toastStore";

interface AgentComputer {
  id: string;
  name: string;
  hostname?: string | null;
  online?: boolean;
}

interface Agent {
  id: string;
  name: string;
  display_name: string;
  isOnline: boolean;
  duty?: "on" | "off";
  presence?: AgentPresence;
  avatar_url?: string;
  description?: string;
  runtime?: string;
  model?: string;
  user_id?: string;
  server_id?: string;
  computer?: AgentComputer | null;
}

interface Member {
  user_id: string;
  role: string;
  handle: string;
  display_name?: string;
  avatar_url?: string;
}

const route = useRoute();
const uiStore = useUiStore();
const agentStore = useAgentStore();
const channelStore = useChannelStore();
const authStore = useAuthStore();
const serverStore = useServerStore();
const isDesktop = useMediaQuery(LG_QUERY);

const agents = ref<Agent[]>([]);
const members = ref<Member[]>([]);
const loaded = ref(false);
const query = ref("");
const kind = ref<"all" | "human" | "agent">("all");

// ---- server 成员管理（融合自原设置页 WorkspaceMembers）----
// 数据源 /api/orgs/:id/members（成员可读，返回 role+user_id+avatar_url）；
// 移除/转让/邀请链接管理是 owner-only（后端 isOrgOwner 门禁，前端仅 owner 展示）。
const isServerOwner = computed(() => serverStore.activeServer?.role === "owner");
const inviteOpen = ref(false);
const removeTarget = ref<Member | null>(null);
const transferTarget = ref<Member | null>(null);
const kickTarget = ref<Agent | null>(null);
const actionBusy = ref(false);

// 行尾「更多操作」弹出层：同一时刻只开一个，key 前缀区分人类/Agent 行
const menuKey = ref<string | null>(null);

function errMsg(e: unknown, fallback: string): string {
  return (e as { message?: string })?.message || fallback;
}

async function confirmRemove() {
  const m = removeTarget.value;
  const sid = serverStore.activeServerId;
  removeTarget.value = null;
  if (!m || !sid) return;
  actionBusy.value = true;
  try {
    await apiClient(`/api/orgs/${sid}/members/${m.user_id}`, { method: "DELETE" });
    toast.success(`已移除 @${m.handle}`);
    void loadMembers(sid);
  } catch (e: unknown) {
    toast.error(errMsg(e, "移除失败"));
  } finally {
    actionBusy.value = false;
  }
}

// 转让后我降为 member——isServerOwner 翻 false，行内操作与邀请面板自动收起；
// serverStore 同步刷新让 activeServer.role 落到新口径
async function confirmTransfer() {
  const m = transferTarget.value;
  const sid = serverStore.activeServerId;
  transferTarget.value = null;
  if (!m || !sid) return;
  actionBusy.value = true;
  try {
    await apiClient(`/api/orgs/${sid}/transfer`, { method: "POST", body: { userId: m.user_id } });
    toast.success(`已将所有权转让给 @${m.handle}`);
    void loadMembers(sid);
    void serverStore.fetchOrgs();
  } catch (e: unknown) {
    toast.error(errMsg(e, "转让失败"));
  } finally {
    actionBusy.value = false;
  }
}

function openFromQuery() {
  const m = typeof route.query.member === "string" ? route.query.member.trim() : "";
  if (m) uiStore.openProfile({ handle: m.replace(/^@/, "") });
}

// P1-11：两个列表独立加载、失败原因分别记录——失败不再伪装成「还没有成员」
const agentsError = ref("");
const membersError = ref("");

function loadMembers(sid: string) {
  membersError.value = "";
  return apiGet<{ members: Member[] }>(`/api/orgs/${sid}/members`)
    .then((d) => {
      members.value = d.members || [];
    })
    .catch((err: unknown) => {
      membersError.value = errMsg(err, "网络错误");
    });
}

async function load() {
  agentsError.value = "";
  membersError.value = "";
  const sid = serverStore.activeServerId;
  const agentsReq = apiGet<{ agents: Agent[] }>("/api/agents")
    .then((a) => {
      // agent 是 server 级记录：成员页只列活跃 server 的 agent（跨 server 同名不混）
      const all = a.agents || [];
      agents.value = sid ? all.filter((x) => String(x.server_id) === sid) : all;
    })
    .catch((err: unknown) => {
      agentsError.value = errMsg(err, "网络错误");
    });
  const membersReq = sid ? loadMembers(sid) : Promise.resolve();
  await Promise.all([agentsReq, membersReq]);
}

onMounted(async () => {
  document.addEventListener("mousedown", onDocMousedown);
  document.addEventListener("keydown", onDocKeydown);
  await load();
  loaded.value = true;
  openFromQuery();
});

onBeforeUnmount(() => {
  document.removeEventListener("mousedown", onDocMousedown);
  document.removeEventListener("keydown", onDocKeydown);
});

// 「更多操作」弹出层：点击行外任意处 / Esc 关闭（行内点击不触发外侧判定）
function onDocMousedown(e: MouseEvent) {
  if (!menuKey.value) return;
  const t = e.target as HTMLElement | null;
  if (t?.closest?.("[data-row-menu]")) return;
  menuKey.value = null;
}

function onDocKeydown(e: KeyboardEvent) {
  if (e.key === "Escape") menuKey.value = null;
}

// 切 server 后成员语境整体更换，重拉
watch(
  () => serverStore.activeServerId,
  () => {
    if (loaded.value) void load();
  },
);

// 任一成员资料变更（profile:update / 本页保存 → membersVersion 递增）重拉——
// 本页 agents/members 是自持副本，不刷新会滞留旧头像/显示名
watch(
  () => channelStore.membersVersion,
  () => {
    if (loaded.value) void load();
  },
);

function retryLoad() {
  void load();
}

watch(
  () => route.query.member,
  () => openFromQuery(),
);

const liveAgents = computed(() => agentStore.agents);

function statusFor(a: Agent): { text: string; cls: string; dot: string } {
  const live = liveAgents.value[a.name];
  const presence = live?.presence || a.presence || composePresence(a.duty ?? "on", !!a.isOnline, live?.status);
  return PRESENCE_LABEL[presence] || PRESENCE_LABEL.computer_offline;
}

function runtimeLine(a: Agent): string {
  // WP6：迁移前的存量行可能仍带旧别名（langchain/langgraph）——显示归一兜底
  const rid = normalizeRuntimeId(a.runtime) || "claude";
  const label = runtimeCatalog().find((c) => c.id === rid)?.label || rid;
  return `${label} · ${a.model || "sonnet"}`;
}

function matchesQuery(display: string, handle: string): boolean {
  const q = query.value.trim().toLowerCase();
  if (!q) return true;
  return display.toLowerCase().includes(q) || handle.toLowerCase().includes(q);
}

const filteredAgents = computed(() => agents.value.filter((a) => matchesQuery(a.display_name || a.name, a.name)));
const filteredMembers = computed(() => members.value.filter((m) => matchesQuery(m.display_name || m.handle, m.handle)));

const kindOptions = computed(() => [
  { value: "all", label: "全部", count: filteredMembers.value.length + filteredAgents.value.length },
  { value: "human", label: "人类", count: filteredMembers.value.length },
  { value: "agent", label: "Agent", count: filteredAgents.value.length },
]);

interface AgentComputerGroup {
  key: string;
  title: string;
  subtitle: string;
  online: boolean;
  agents: Agent[];
}

const agentComputerGroups = computed<AgentComputerGroup[]>(() => {
  const map = new Map<string, AgentComputerGroup>();
  for (const a of filteredAgents.value) {
    const c = a.computer;
    const key = c?.id || `unhosted:${a.user_id || a.id}`;
    let g = map.get(key);
    if (!g) {
      g = {
        key,
        title: c?.name || "未登记计算机",
        subtitle: c?.hostname || (c ? "主机未上报" : "创建后会挂到主人的计算机"),
        online: !!c?.online,
        agents: [],
      };
      map.set(key, g);
    }
    g.agents.push(a);
  }
  return [...map.values()].sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.title.localeCompare(b.title, "zh");
  });
});

// P1-11：有失败记录时「全空」不算真空——错误态优先于「还没有成员」
const anyError = computed(() => agentsError.value || membersError.value);
const loadFailed = computed(
  () => loaded.value && !!anyError.value && agents.value.length === 0 && members.value.length === 0,
);
const empty = computed(
  () => loaded.value && agents.value.length === 0 && members.value.length === 0 && !anyError.value,
);
// 过滤空态按当前 kind 判定：只看会渲染的那一侧（kind=human 时无匹配人类即空）
const filterEmpty = computed(() => {
  if (!loaded.value || empty.value) return false;
  const a = kind.value !== "human" ? filteredAgents.value.length : 0;
  const m = kind.value !== "agent" ? filteredMembers.value.length : 0;
  return a === 0 && m === 0;
});

const selectedHandle = computed(() => uiStore.profileTarget?.handle || "");

function openPerson(handle: string) {
  uiStore.openProfile({ handle });
}

function onAgentDeleted(handle: string) {
  agents.value = agents.value.filter((a) => a.name !== handle && a.id !== handle);
}

// ---- owner 移出他人 agent（DELETE /api/orgs/:id/agents/:agentId）----
// 踢出而非销毁：后端把 agents.server_id 重指到属主最早拥有的 server（优先带
// 计算机的），agent 本体不动；属主无其他 owned server 时后端 409。
// 行能区分「他人 agent」靠 user_id（缺该字段的存量行不显示入口，宁缺勿滥）。
const kickingId = ref<string | null>(null);

function canKick(a: Agent): boolean {
  return isServerOwner.value && !!a.user_id && a.user_id !== authStore.user?.id;
}

function confirmKick() {
  const a = kickTarget.value;
  kickTarget.value = null;
  if (a) void kickAgent(a);
}

async function kickAgent(a: Agent) {
  const sid = serverStore.activeServerId;
  if (!sid || !canKick(a)) return;
  kickingId.value = a.id;
  try {
    await apiClient(`/api/orgs/${sid}/agents/${a.id}`, { method: "DELETE" });
    agents.value = agents.value.filter((x) => x.id !== a.id);
    toast.success(`@${a.name} 已移出服务器`);
  } catch (err: unknown) {
    toast.error(errMsg(err, "移出失败"));
  } finally {
    kickingId.value = null;
  }
}

const footerLabel = computed(() => `${members.value.length} 位成员 · ${agents.value.length} 个 Agent`);
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <PageHeader title="成员" :subtitle="footerLabel">
      <Button v-if="isServerOwner" size="sm" @click="inviteOpen = true">
        <UserPlus class="mr-1 h-3.5 w-3.5" />邀请成员
      </Button>
    </PageHeader>

    <div class="flex min-h-0 flex-1">
      <div
        class="flex min-h-0 w-full flex-col border-line lg:w-[22rem] lg:shrink-0 lg:border-r"
      >
        <div class="border-b border-gray-200 p-2 dark:border-gray-700">
          <Input
            type="search"
            placeholder="搜索显示名或 @handle"
            :value="query"
            @input="query = ($event.target as HTMLInputElement).value"
          />
          <SegmentedControl
            :model-value="kind"
            :options="kindOptions"
            block
            class="mt-2"
            @update:model-value="kind = $event as 'all' | 'human' | 'agent'"
          />
        </div>

        <div class="min-h-0 flex-1 overflow-y-auto p-2">
          <div v-if="!loaded" class="animate-pulse space-y-2 p-1">
            <div v-for="i in 5" :key="i" class="flex items-center gap-2 px-2 py-2">
              <div class="h-8 w-8 shrink-0 rounded-full bg-raised" />
              <div class="min-w-0 flex-1 space-y-1.5">
                <div class="h-3 w-24 rounded bg-raised" />
                <div class="h-2.5 w-36 rounded bg-raised" />
              </div>
            </div>
          </div>
          <!-- P1-11：加载失败显示错误态 + 重试，不再伪装成「还没有成员」 -->
          <EmptyState
            v-else-if="loadFailed"
            icon="alert"
            title="成员加载失败"
            :description="anyError"
            action-label="重试"
            @action="retryLoad"
          />
          <EmptyState
            v-else-if="empty"
            icon="users"
            title="还没有成员"
            description="连接计算机创建 Agent，或邀请同事后，会显示在这里"
          />
          <p v-else-if="filterEmpty" class="px-2 py-6 text-center text-sm text-muted">没有匹配的成员</p>

          <template v-else>
            <!-- P1-11：部分列表失败（另一列表有数据）时顶部警告，不静默缺一块 -->
            <p
              v-if="anyError"
              class="mb-2 rounded-md bg-amber-50 px-2 py-1.5 text-xs text-amber-700 dark:bg-amber-900/20 dark:text-amber-300"
            >
              {{ agentsError ? "Agent 列表" : "" }}{{ agentsError && membersError ? "、" : "" }}{{ membersError ? "成员列表" : "" }}
              加载失败（{{ anyError }}），当前显示可能不完整
            </p>

            <section v-if="kind !== 'agent'">
              <h3 class="flex items-center justify-between px-2 pb-1 pt-3 text-xs font-medium text-muted">
                人类 <span class="tabular-nums">{{ filteredMembers.length }}</span>
              </h3>
              <p v-if="filteredMembers.length === 0" class="px-2 text-xs text-muted">没有匹配的成员</p>
              <div v-for="m in filteredMembers" :key="m.user_id" class="group relative flex items-center" data-row-menu>
                <button
                  type="button"
                  :class="[
                    'flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-2 text-left text-sm transition-colors',
                    selectedHandle === m.handle
                      ? 'bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
                      : 'text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-800',
                  ]"
                  @click="openPerson(m.handle)"
                >
                  <Avatar :name="m.display_name || m.handle" :src="m.avatar_url" size="sm" />
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-1.5">
                      <span class="truncate font-medium">{{ m.display_name || m.handle }}</span>
                      <span
                        v-if="m.user_id === authStore.user?.id"
                        class="shrink-0 rounded bg-raised px-1 text-[10px] text-muted"
                      >
                        我
                      </span>
                      <span v-if="m.role === 'owner'" class="shrink-0" title="所有者">
                        <Crown class="h-3 w-3 text-amber-500" aria-label="所有者" />
                      </span>
                    </div>
                    <p class="truncate text-[11px] text-muted">@{{ m.handle }}</p>
                  </div>
                </button>
                <!-- owner 行内管理：转让所有权 / 移除成员（owner 行不可操作） -->
                <button
                  v-if="isServerOwner && m.role !== 'owner'"
                  type="button"
                  :class="[
                    'mr-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-gray-400 transition-opacity hover:bg-gray-200 hover:text-gray-700 dark:hover:bg-gray-700 dark:hover:text-gray-200',
                    menuKey === 'h:' + m.user_id
                      ? 'opacity-100'
                      : 'opacity-100 lg:opacity-0 lg:group-hover:opacity-100 focus-visible:opacity-100',
                  ]"
                  aria-label="更多操作"
                  @click="menuKey = menuKey === 'h:' + m.user_id ? null : 'h:' + m.user_id"
                >
                  <MoreHorizontal class="h-4 w-4" />
                </button>
                <div
                  v-if="menuKey === 'h:' + m.user_id"
                  class="absolute right-1 top-full z-20 mt-1 w-44 rounded-md border border-line bg-white py-1 shadow-lg dark:bg-gray-800"
                >
                  <button
                    type="button"
                    class="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-gray-100 dark:hover:bg-gray-700"
                    @click="transferTarget = m; menuKey = null"
                  >
                    <Crown class="h-3.5 w-3.5" /> 转让所有权
                  </button>
                  <button
                    type="button"
                    class="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-red-600 hover:bg-gray-100 dark:text-red-400 dark:hover:bg-gray-700"
                    @click="removeTarget = m; menuKey = null"
                  >
                    <UserMinus class="h-3.5 w-3.5" /> 移出服务器
                  </button>
                </div>
              </div>
            </section>

            <section v-if="kind !== 'human'">
              <h3 class="flex items-center justify-between px-2 pb-1 pt-3 text-xs font-medium text-muted">
                Agent <span class="tabular-nums">{{ filteredAgents.length }}</span>
              </h3>
              <p v-if="filteredAgents.length === 0" class="mb-1 px-2 text-xs text-muted">没有匹配的 Agent</p>
              <SidebarSection
                v-for="g in agentComputerGroups"
                :key="g.key"
                :title="g.title"
                :persist-key="'people.page.computer.' + g.key"
                :count="g.agents.length"
                class-name="mb-2"
              >
                <template #action>
                  <span class="flex items-center gap-1 pr-1 text-[10px] text-muted" :title="g.subtitle">
                    <span :class="['h-1.5 w-1.5 rounded-full', g.online ? 'bg-green-500' : 'bg-gray-400']" />
                    {{ g.online ? "在线" : "离线" }}
                  </span>
                </template>
                <div v-for="a in g.agents" :key="a.id" class="group relative flex items-center" data-row-menu>
                  <button
                    type="button"
                    :title="a.description || undefined"
                    :class="[
                      'flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-2 text-left text-sm transition-colors',
                      selectedHandle === a.name
                        ? 'bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
                        : 'text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-800',
                    ]"
                    @click="openPerson(a.name)"
                  >
                    <span class="relative shrink-0">
                      <Avatar :name="a.display_name || a.name" :src="a.avatar_url" size="sm" />
                      <span
                        :class="[
                          'absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-white dark:ring-gray-900',
                          statusFor(a).dot,
                        ]"
                      />
                    </span>
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center justify-between gap-2">
                        <span class="truncate font-medium">{{ a.display_name || a.name }}</span>
                        <span :class="['shrink-0 text-[10px]', statusFor(a).cls]">{{ statusFor(a).text }}</span>
                      </div>
                      <p class="truncate text-[11px] text-muted">@{{ a.name }} · {{ runtimeLine(a) }}</p>
                    </div>
                  </button>
                  <!-- server owner 可移出他人 agent（踢出而非销毁，重指属主自有 server） -->
                  <button
                    v-if="canKick(a)"
                    type="button"
                    :class="[
                      'mr-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-gray-400 transition-opacity hover:bg-gray-200 hover:text-gray-700 dark:hover:bg-gray-700 dark:hover:text-gray-200',
                      menuKey === 'a:' + a.id
                        ? 'opacity-100'
                        : 'opacity-100 lg:opacity-0 lg:group-hover:opacity-100 focus-visible:opacity-100',
                    ]"
                    aria-label="更多操作"
                    @click="menuKey = menuKey === 'a:' + a.id ? null : 'a:' + a.id"
                  >
                    <MoreHorizontal class="h-4 w-4" />
                  </button>
                  <div
                    v-if="menuKey === 'a:' + a.id"
                    class="absolute right-1 top-full z-20 mt-1 w-44 rounded-md border border-line bg-white py-1 shadow-lg dark:bg-gray-800"
                  >
                    <button
                      type="button"
                      class="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-red-600 hover:bg-gray-100 dark:text-red-400 dark:hover:bg-gray-700"
                      @click="kickTarget = a; menuKey = null"
                    >
                      <UserMinus class="h-3.5 w-3.5" /> 移出服务器
                    </button>
                  </div>
                </div>
              </SidebarSection>
            </section>
          </template>
        </div>
      </div>

      <div v-if="isDesktop" class="hidden min-h-0 min-w-0 flex-1 overflow-hidden px-6 py-5 lg:flex lg:flex-col">
        <div v-if="selectedHandle" class="flex min-h-0 w-full flex-1 flex-col">
          <MemberProfileBody :handle="selectedHandle" embedded @deleted="onAgentDeleted" />
        </div>
        <div v-else class="flex h-full flex-col items-center justify-center">
          <EmptyState
            icon="users"
            title="选择一位成员"
            description="在左侧点选成员或 Agent，查看档案、频道与运行配置"
          />
        </div>
      </div>
    </div>

    <PeopleInviteModal
      :open="inviteOpen"
      :server-id="serverStore.activeServerId"
      :server-name="serverStore.activeServer?.name || ''"
      :is-server-owner="isServerOwner"
      @close="inviteOpen = false"
      @member-added="serverStore.activeServerId && void loadMembers(serverStore.activeServerId)"
    />

    <!-- 移除成员确认（对齐全站 ConfirmDialog 惯例） -->
    <ConfirmDialog
      v-if="removeTarget"
      :title="`移除成员 @${removeTarget.handle}？`"
      message="移除后该成员将失去此服务器的访问权限。"
      confirm-label="移除"
      danger
      @confirm="confirmRemove"
      @cancel="removeTarget = null"
    />
    <!-- 转让所有权确认：对方成为 owner，我降为成员 -->
    <ConfirmDialog
      v-if="transferTarget"
      :title="`转让所有权给 @${transferTarget.handle}？`"
      :message="`对方将成为「${serverStore.activeServer?.name}」的所有者，你的角色将变为成员。`"
      :confirm-label="actionBusy ? '转让中…' : '转让'"
      danger
      @confirm="confirmTransfer"
      @cancel="transferTarget = null"
    />
    <!-- 移出 agent 确认：踢出而非销毁，agent 回到属主自有 server -->
    <ConfirmDialog
      v-if="kickTarget"
      :title="`移出 Agent @${kickTarget.name}？`"
      message="Agent 会回到属主自有的服务器，不会被删除。"
      :confirm-label="kickingId ? '移出中…' : '移出'"
      danger
      @confirm="confirmKick"
      @cancel="kickTarget = null"
    />
  </div>
</template>
