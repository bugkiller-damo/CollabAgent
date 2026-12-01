<script setup lang="ts">
import type { AgentPresence, PersonChannelMembership, PersonProfile, PersonStats } from "@collabagent/shared";
import { composePresence, isBridgeRuntime, normalizeRuntimeId, PRESENCE_LABEL } from "@collabagent/shared";
import { Crown } from "@lucide/vue";
import { computed, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { apiClient, apiGet, apiPatch, apiPost } from "../../api";
import { buildCancelTurnFrame, canCancelTurn } from "../../lib/agent-turn-cancel";
import { channelPath, parseChannelRoute } from "../../lib/nav";
import { wsSend } from "../../lib/wsManager";
import {
  type ComputerEntrypoint,
  type ComputerRecord,
  useAgentStore,
  useAuthStore,
  useChannelStore,
  useServerStore,
  useUiStore,
} from "../../stores";
import { toast } from "../../stores/toastStore";
import AgentPatrolPanel from "../admin/AgentPatrolPanel.vue";
import AgentWorkspacePanel from "../agent/AgentWorkspacePanel.vue";
import ConfirmDialog from "../ConfirmDialog.vue";
import Avatar from "../ui/Avatar.vue";
import AvatarPresetPicker from "../ui/AvatarPresetPicker.vue";
import Button from "../ui/Button.vue";
import AgentOverviewTab from "./AgentOverviewTab.vue";
import HumanProfileSections from "./HumanProfileSections.vue";
import MemberChannelList from "./MemberChannelList.vue";
import MemberStatsSection from "./MemberStatsSection.vue";

const LIVE_STATUS_LABEL = PRESENCE_LABEL;
const ROLE_LABEL: Record<string, string> = { owner: "所有者", admin: "管理员", member: "成员" };
const EP_USABLE = new Set(["installed", "installed_unsupported"]);

const props = withDefaults(
  defineProps<{
    handle: string;
    channelId?: string;
    /** 目录页右栏嵌入（与抽屉壳区分，便于以后加空态/边距） */
    embedded?: boolean;
  }>(),
  { embedded: false },
);

const emit = defineEmits<{
  navigate: [];
  deleted: [handle: string];
}>();

const uiStore = useUiStore();
const agentStore = useAgentStore();
const authStore = useAuthStore();
const channelStore = useChannelStore();
const serverStore = useServerStore();
const router = useRouter();
const route = useRoute();

const profile = ref<PersonProfile | null>(null);
const stats = ref<PersonStats | null>(null);
const loading = ref(false);
const error = ref("");
const expandingChannels = ref(false);
const channelsExpanded = ref(false);
const deleting = ref(false);
const confirmDelete = ref(false);
const confirmOffDuty = ref(false);
type AgentTab = "overview" | "workspace" | "channels" | "patrol";
const agentTab = ref<AgentTab>("overview");
const boundEntrypoints = ref<ComputerEntrypoint[]>([]);

const isChannelView = computed(() => !!parseChannelRoute(route.path));
const displayName = computed(() => profile.value?.displayName || profile.value?.handle || props.handle);
const isSelf = computed(() => {
  const me = authStore.user?.handle;
  return !!me && profile.value?.type === "human" && profile.value.handle === me;
});
const canEditAgent = computed(() => profile.value?.type === "agent" && !!profile.value.ownedByMe);
const isBridgeProfile = computed(() => isBridgeRuntime(profile.value?.runtime));

const liveStatus = computed(() => {
  if (!profile.value || profile.value.type !== "agent") return null;
  const live = agentStore.agents[profile.value.handle];
  const presence =
    live?.presence ||
    profile.value.presence ||
    composePresence(profile.value.duty ?? "on", !!profile.value.isOnline, live?.status);
  return LIVE_STATUS_LABEL[presence] || LIVE_STATUS_LABEL.off_duty;
});

const dutyBusy = ref(false);

async function applyDuty(next: "on" | "off") {
  const p = profile.value;
  if (!p || p.type !== "agent" || !p.ownedByMe || dutyBusy.value) return;
  dutyBusy.value = true;
  try {
    const r = await apiPost<{ duty: "on" | "off"; presence: AgentPresence; isOnline: boolean }>(
      `/api/agents/${p.id}/duty`,
      { duty: next },
    );
    profile.value = { ...p, duty: r.duty, presence: r.presence, isOnline: r.isOnline };
    agentStore.applyPresence({
      agentName: p.handle,
      agentId: p.id,
      duty: r.duty,
      computerOnline: !!p.computer?.online,
      presence: r.presence,
    });
    toast.success(next === "off" ? "已停班" : "开始值班");
  } catch (err: unknown) {
    toast.error((err as { message?: string })?.message || "切换值班失败");
  } finally {
    dutyBusy.value = false;
  }
}

function toggleDuty() {
  const p = profile.value;
  if (!p || p.type !== "agent" || !p.ownedByMe || dutyBusy.value) return;
  const next = p.duty === "off" ? "on" : "off";
  if (next === "off") {
    const live = agentStore.agents[p.handle];
    if (live?.status === "working" || live?.status === "starting") {
      confirmOffDuty.value = true;
      return;
    }
  }
  void applyDuty(next);
}

function confirmDutyOff() {
  confirmOffDuty.value = false;
  void applyDuty("off");
}

const progressHeadline = computed(() => {
  if (!profile.value || profile.value.type !== "agent") return "";
  return agentStore.progressByAgent[profile.value.handle]?.headline || "";
});

function formatRelative(d: Date): string {
  const diff = Date.now() - d.getTime();
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return d.toISOString().slice(0, 10);
}

const joinedLabel = computed(() => {
  const iso =
    profile.value?.type === "agent"
      ? profile.value?.channel?.joinedAt
      : profile.value?.channel?.joinedAt || profile.value?.createdAt;
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const ymd = d.toISOString().slice(0, 10);
  return profile.value?.channel?.joinedAt ? `加入本频道 ${ymd}` : `加入 ${ymd}`;
});

const lastSpokeLabel = computed(() => {
  const iso = profile.value?.lastMessageAt;
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `最近发言于 ${formatRelative(d)}`;
});

const metaLine = computed(() => {
  const parts: string[] = [];
  if (joinedLabel.value) parts.push(joinedLabel.value);
  if (lastSpokeLabel.value) parts.push(lastSpokeLabel.value);
  const role = profile.value?.channel?.role;
  if (role) parts.push(`本频道角色：${ROLE_LABEL[role] || role}`);
  return parts;
});

const agentTabs = computed<{ key: AgentTab; label: string }[]>(() => {
  const channels = profile.value?.channels.length ?? 0;
  const more = profile.value?.channelsHasMore && !channelsExpanded.value ? "+" : "";
  const tabs: { key: AgentTab; label: string }[] = [
    { key: "overview", label: "资料" },
    { key: "channels", label: `频道 ${channels}${more}` },
  ];
  if (canEditAgent.value) {
    tabs.push({ key: "workspace", label: "工作区" }, { key: "patrol", label: "巡检" });
  }
  return tabs;
});

const usableEntrypoints = computed(() => boundEntrypoints.value.filter((e) => EP_USABLE.has(e.status)));
const currentEntrypoint = computed(
  () => usableEntrypoints.value.find((e) => e.id === profile.value?.entrypoint) ?? null,
);

const showCancelTurn = computed(() =>
  canCancelTurn({
    isAgent: profile.value?.type === "agent",
    ownedByMe: !!profile.value?.ownedByMe,
    runtime: profile.value?.runtime,
    status: agentStore.agents[profile.value?.handle || ""]?.status,
    capabilities: (currentEntrypoint.value?.capabilities as Record<string, unknown> | undefined) ?? null,
  }),
);

const cancelTurnBusy = ref(false);
let cancelTurnTimer: ReturnType<typeof setTimeout> | null = null;

function cancelCurrentTurn() {
  const p = profile.value;
  if (!p || !showCancelTurn.value || cancelTurnBusy.value) return;
  cancelTurnBusy.value = true;
  wsSend(buildCancelTurnFrame(p.id));
  cancelTurnTimer = setTimeout(() => {
    cancelTurnTimer = null;
    cancelTurnBusy.value = false;
  }, 6000);
}

watch(showCancelTurn, (v) => {
  if (!v) {
    if (cancelTurnTimer) {
      clearTimeout(cancelTurnTimer);
      cancelTurnTimer = null;
    }
    cancelTurnBusy.value = false;
  }
});

function modelForEntrypoint(ep: ComputerEntrypoint | undefined): string {
  if (!ep) return profile.value?.model || "";
  const cur = (profile.value?.model || "").trim();
  if (ep.modelMode !== "fixed" && cur && (ep.models || []).includes(cur)) return cur;
  return ep.defaultModel || ep.models?.[0] || "";
}

function applyBridgeSaved(field: "runtime" | "entrypoint", draft: string) {
  const p = profile.value;
  if (!p) return;
  const next = { ...p };
  if (field === "runtime") {
    const ep = usableEntrypoints.value.find((e) => normalizeRuntimeId(e.runtime) === draft);
    next.runtime = draft;
    next.entrypoint = ep?.id;
    next.model = modelForEntrypoint(ep);
  } else {
    const ep = usableEntrypoints.value.find((e) => e.id === draft);
    next.entrypoint = draft;
    next.runtime = normalizeRuntimeId(ep?.runtime) || p.runtime;
    next.model = modelForEntrypoint(ep);
  }
  profile.value = next;
}

async function load() {
  const h = props.handle.replace(/^@/, "");
  if (!h) {
    profile.value = null;
    stats.value = null;
    return;
  }
  loading.value = true;
  error.value = "";
  channelsExpanded.value = false;
  confirmDelete.value = false;
  confirmOffDuty.value = false;
  agentTab.value = "overview";
  try {
    const params: Record<string, string> = {};
    if (props.channelId) params.channelId = props.channelId;
    if (serverStore.activeServerId) params.serverId = serverStore.activeServerId;
    profile.value = await apiGet<PersonProfile>(`/api/people/${encodeURIComponent(h)}`, params);
    boundEntrypoints.value = [];
    const compId = profile.value?.computer?.id;
    if (profile.value?.type === "agent" && profile.value.ownedByMe && isBridgeProfile.value && compId) {
      try {
        const d = await apiGet<{ computer: ComputerRecord }>(`/api/computers/${compId}`);
        boundEntrypoints.value = d.computer?.entrypoints ?? [];
      } catch {
        boundEntrypoints.value = [];
      }
    }
    try {
      stats.value = await apiGet<PersonStats>(`/api/people/${encodeURIComponent(h)}/stats`, {
        days: "7",
        ...(params.serverId ? { serverId: params.serverId } : {}),
      });
    } catch {
      stats.value = null;
    }
  } catch (err: unknown) {
    profile.value = null;
    stats.value = null;
    error.value = (err as { message?: string })?.message || "加载失败";
  } finally {
    loading.value = false;
  }
}

watch(() => [props.handle, props.channelId, serverStore.activeServerId] as const, load, { immediate: true });

function openMemberProfile(handle?: string | null) {
  if (handle) uiStore.openProfile({ handle });
}

function leaveIfOverlay() {
  emit("navigate");
  uiStore.closeProfile();
  uiStore.closeMobileDrawer();
}

function sendMessage() {
  const h = profile.value?.handle || props.handle;
  if (!h) return;
  leaveIfOverlay();
  void router.push("/dm/" + h);
}

function openObserve() {
  const h = profile.value?.handle;
  if (!h) return;
  uiStore.openTerminal(h);
}

function mentionHere() {
  const h = profile.value?.handle;
  if (!h) return;
  uiStore.requestMention(h);
}

function goChannel(name: string) {
  leaveIfOverlay();
  const sid = serverStore.activeServerId;
  void router.push(sid ? channelPath(sid, name) : "/channels/" + name);
}

function goMembership(c: PersonChannelMembership) {
  if (c.type === "dm" && c.peerHandle) {
    leaveIfOverlay();
    void router.push("/dm/" + c.peerHandle);
    return;
  }
  goChannel(c.name);
}

function goComputer() {
  const id = profile.value?.computer?.id;
  if (!id) return;
  leaveIfOverlay();
  void router.push("/computers/" + id);
}

function goEdit() {
  if (!isSelf.value) return;
  leaveIfOverlay();
  void router.push("/settings/profile");
}

function onAddDirsSaved(addDirs: string[] | undefined) {
  const p = profile.value;
  if (!p) return;
  profile.value = { ...p, addDirs };
}

function applyField(field: string, value: string) {
  const p = profile.value;
  if (!p) return;
  profile.value = { ...p, [field]: value };
  if (p.type === "agent" && (field === "avatarUrl" || field === "displayName")) {
    channelStore.applyMemberProfile({
      memberType: "agent",
      memberId: p.id,
      ...(field === "avatarUrl" ? { avatarUrl: value || null } : { displayName: value }),
    });
  }
}

async function saveAvatar(url: string) {
  const p = profile.value;
  if (!p || p.type !== "agent" || !p.ownedByMe) return;
  try {
    await apiPatch(`/api/agents/${p.id}`, { avatarUrl: url });
    applyField("avatarUrl", url);
    toast.success("头像已更新");
  } catch (err: unknown) {
    toast.error((err as { message?: string })?.message || "头像更新失败");
  }
}

async function handleDelete() {
  const p = profile.value;
  if (!p || deleting.value) return;
  confirmDelete.value = false;
  deleting.value = true;
  try {
    await apiClient(`/api/agents/${p.id}`, { method: "DELETE" });
    emit("deleted", p.handle);
    uiStore.closeProfile();
    toast.success(`已删除 @${p.handle}`);
  } catch (err: unknown) {
    toast.error((err as { message?: string })?.message || "删除失败");
  } finally {
    deleting.value = false;
  }
}

async function expandChannels() {
  const h = profile.value?.handle;
  if (!h || expandingChannels.value) return;
  expandingChannels.value = true;
  try {
    const params: Record<string, string> = { channels: "all" };
    if (props.channelId) params.channelId = props.channelId;
    const full = await apiGet<PersonProfile>(`/api/people/${encodeURIComponent(h)}`, params);
    if (profile.value && full.handle === profile.value.handle) {
      profile.value = {
        ...profile.value,
        channels: full.channels,
        channelsHasMore: false,
        channelsCapped: full.channelsCapped,
      };
      channelsExpanded.value = true;
    }
  } catch {
    /* keep preview */
  } finally {
    expandingChannels.value = false;
  }
}
</script>

<template>
  <div :class="embedded ? 'flex h-full min-h-0 flex-col overflow-hidden' : ''">
    <div v-if="loading" class="animate-pulse py-2">
      <div class="flex items-center gap-3">
        <div class="h-12 w-12 shrink-0 rounded-full bg-raised" />
        <div class="min-w-0 flex-1 space-y-2">
          <div class="h-4 w-32 rounded bg-raised" />
          <div class="h-3 w-48 rounded bg-raised" />
        </div>
      </div>
    </div>
    <p v-else-if="error" class="py-8 text-center text-sm text-red-400">{{ error }}</p>

    <template v-else-if="profile">
      <div class="min-h-0 flex-1 overflow-y-auto" :class="embedded && agentTab === 'workspace' ? 'flex flex-col' : ''">
        <div class="flex items-start gap-3">
          <AvatarPresetPicker
            v-if="canEditAgent"
            :current="profile.avatarUrl"
            :letter-name="displayName"
            size="lg"
            @select="saveAvatar"
          />
          <Avatar v-else :name="displayName" :src="profile.avatarUrl || undefined" size="lg" />
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-2">
              <h2 class="truncate text-base font-semibold text-ink">{{ displayName }}</h2>
              <span
                :class="[
                  'rounded px-1.5 py-0.5 text-[10px] font-medium',
                  profile.type === 'agent'
                    ? 'bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300'
                    : 'bg-gray-200 text-gray-600 dark:bg-gray-700 dark:text-gray-300',
                ]"
              >
                {{ profile.type === "agent" ? "Agent" : "Human" }}
              </span>
              <span
                v-if="profile.channel?.isManager"
                title="本频道经理，可派单"
                class="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] text-amber-700 dark:bg-amber-900/40 dark:text-amber-300"
              >
                <Crown class="mr-0.5 inline h-3 w-3" aria-hidden="true" /> 经理
              </span>
            </div>
            <p class="mt-0.5 text-xs text-muted">
              @{{ profile.handle }}
              <template v-if="liveStatus">
                · <span :class="liveStatus.cls">{{ liveStatus.text }}</span>
              </template>
            </p>
            <p v-if="profile.type === 'human' && profile.description" class="mt-1 text-sm text-gray-600 dark:text-gray-300">
              {{ profile.description }}
            </p>
            <p v-if="metaLine.length" class="mt-1 text-xs text-muted">{{ metaLine.join(" · ") }}</p>
          </div>
        </div>

        <p
          v-if="progressHeadline"
          class="mt-3 inline-flex items-center gap-1.5 rounded-md bg-blue-50 px-2 py-1 text-xs text-blue-700 dark:bg-blue-900/30 dark:text-blue-300"
        >
          <span class="h-1.5 w-1.5 animate-pulse rounded-full bg-blue-500" />正在{{ progressHeadline }}…
        </p>

        <div class="mt-4 flex flex-wrap gap-2">
          <Button size="sm" @click="sendMessage">发消息</Button>
          <Button v-if="profile.type === 'agent'" size="sm" variant="secondary" @click="openObserve">打开观察</Button>
          <Button
            v-if="showCancelTurn"
            size="sm"
            variant="secondary"
            :loading="cancelTurnBusy"
            title="只结束当前回合——worker 进程保留，队列里的后续消息照常处理"
            @click="cancelCurrentTurn"
          >
            停止当前回合
          </Button>
          <Button
            v-if="canEditAgent"
            size="sm"
            variant="secondary"
            :loading="dutyBusy"
            title="停班后仍是成员，只是不接 @ / 巡检 / 分诊；进程不会被拉起"
            @click="toggleDuty"
          >
            {{ profile.duty === "off" ? "开始值班" : "停班" }}
          </Button>
          <Button v-if="isChannelView" size="sm" variant="ghost" @click="mentionHere">在此 @</Button>
          <Button v-if="isSelf" size="sm" variant="ghost" @click="goEdit">编辑资料</Button>
        </div>

        <MemberStatsSection :stats="stats" />

        <section
          v-if="profile.type === 'agent'"
          :class="embedded && agentTab === 'workspace' ? 'mt-5 flex min-h-0 flex-1 flex-col' : 'mt-5'"
        >
          <div class="mb-3 flex gap-1 overflow-x-auto border-b border-line">
            <button
              v-for="t in agentTabs"
              :key="t.key"
              type="button"
              :class="[
                'shrink-0 border-b-2 px-3 py-2 text-sm transition-colors',
                agentTab === t.key ? 'border-blue-500 font-medium text-ink' : 'border-transparent text-muted hover:text-ink',
              ]"
              @click="agentTab = t.key"
            >
              {{ t.label }}
            </button>
          </div>

          <AgentOverviewTab
            v-show="agentTab === 'overview'"
            :profile="profile"
            :embedded="embedded"
            :can-edit-agent="canEditAgent"
            :deleting="deleting"
            :bound-entrypoints="boundEntrypoints"
            @apply-field="applyField"
            @apply-bridge-saved="applyBridgeSaved"
            @add-dirs-saved="onAddDirsSaved"
            @go-computer="goComputer"
            @open-member="openMemberProfile"
            @request-delete="confirmDelete = true"
          />

          <div v-show="agentTab === 'channels'">
            <MemberChannelList
              :channels="profile.channels"
              :has-more="profile.channelsHasMore"
              :expanded="channelsExpanded"
              :expanding="expandingChannels"
              :capped="profile.channelsCapped"
              :columns="embedded"
              @open="goMembership"
              @expand="expandChannels"
            />
          </div>

          <AgentWorkspacePanel
            v-if="canEditAgent"
            v-show="agentTab === 'workspace'"
            class="min-h-0 flex-1"
            :agent-id="profile.id"
            :agent-name="profile.handle"
            :computer-online="!!profile.computer?.online"
          />

          <AgentPatrolPanel
            v-if="canEditAgent"
            v-show="agentTab === 'patrol'"
            :agent="{ id: profile.id, name: profile.handle }"
            embedded
          />
        </section>

        <HumanProfileSections
          v-else
          :profile="profile"
          :embedded="embedded"
          :channels-expanded="channelsExpanded"
          :expanding-channels="expandingChannels"
          @open-member="openMemberProfile"
          @open-channel="goMembership"
          @expand-channels="expandChannels"
        />

        <ConfirmDialog
          v-if="confirmOffDuty"
          :title="`让 @${profile.handle} 停班？`"
          message="当前回合会中止，未完成输出不会代发。停班后仍是成员，只是不接活。"
          confirm-label="停班"
          danger
          @confirm="confirmDutyOff"
          @cancel="confirmOffDuty = false"
        />

        <ConfirmDialog
          v-if="confirmDelete"
          :title="`删除 Agent @${profile.handle}`"
          message="将移除该 Agent 及其频道成员关系（历史消息保留）。此操作不可撤销。"
          confirm-label="删除"
          danger
          @confirm="handleDelete"
          @cancel="confirmDelete = false"
        />
      </div>
    </template>
  </div>
</template>
