<script setup lang="ts">
import { type AgentPresence, composePresence, normalizeRuntimeId, PRESENCE_LABEL } from "@collabagent/shared";
import { Plus, Trash2 } from "@lucide/vue";
import { ref } from "vue";
import { apiClient, apiPost } from "../../api";
import { type ComputerEntrypoint, useAgentStore } from "../../stores";
import { toast } from "../../stores/toastStore";
import ConfirmDialog from "../ConfirmDialog.vue";
import Avatar from "../ui/Avatar.vue";
import Button from "../ui/Button.vue";

export interface ComputerAgentRow {
  id: string;
  name: string;
  display_name?: string;
  description?: string;
  isOnline: boolean;
  duty?: "on" | "off";
  presence?: AgentPresence;
  runtime?: string;
  model?: string;
  /** 解析后的 runtime_profile（server 已归一 runtime）；entrypoint 供 framework 反查 */
  runtime_profile?: { runtime?: string; model?: string; entrypoint?: string };
  avatar_url?: string;
  user_id?: string;
  /** server 端解析出的宿主机（绑定机优先，存量 agent 回落属主同 server 任一机） */
  computer?: { id: string; name: string; hostname: string | null; online: boolean } | null;
}

const props = defineProps<{
  agents: ComputerAgentRow[];
  entrypoints: ComputerEntrypoint[];
  isMine: boolean;
  online: boolean;
  canCreate: boolean;
  canAttachDetail: boolean;
  createdNote: string;
}>();

const emit = defineEmits<{
  openCreate: [];
  selectAgent: [agent: ComputerAgentRow];
  changed: [];
}>();

const agentStore = useAgentStore();
const togglingDuty = ref<string | null>(null);
const confirmOffDuty = ref<ComputerAgentRow | null>(null);
const confirmDeleteAgent = ref<ComputerAgentRow | null>(null);

function agentRuntimeChip(a: ComputerAgentRow): string {
  const epId = a.runtime_profile?.entrypoint;
  const fw = epId ? props.entrypoints.find((e) => e.id === epId)?.framework : undefined;
  return fw ?? normalizeRuntimeId(a.runtime) ?? "claude";
}

function agentPresence(a: ComputerAgentRow): AgentPresence {
  const live = agentStore.agents[a.name];
  if (live?.presence) return live.presence;
  if (a.presence) return a.presence;
  return composePresence(a.duty ?? "on", !!(a.computer?.online ?? a.isOnline), live?.status);
}

function agentLive(a: ComputerAgentRow): string {
  return PRESENCE_LABEL[agentPresence(a)]?.text || "空闲";
}

function presenceDot(a: ComputerAgentRow): string {
  return PRESENCE_LABEL[agentPresence(a)]?.dot || "bg-gray-400";
}

async function setDuty(a: ComputerAgentRow, duty: "on" | "off") {
  togglingDuty.value = a.id;
  try {
    const r = await apiPost<{ duty: "on" | "off"; presence: AgentPresence; isOnline: boolean }>(
      `/api/agents/${a.id}/duty`,
      { duty },
    );
    a.duty = r.duty;
    a.presence = r.presence;
    a.isOnline = r.isOnline;
    agentStore.applyPresence({
      agentName: a.name,
      agentId: a.id,
      duty: r.duty,
      computerOnline: !!a.computer?.online,
      presence: r.presence,
    });
    toast.success(duty === "off" ? `@${a.name} 已停班` : `@${a.name} 开始值班`);
  } catch (err: unknown) {
    toast.error((err as { message?: string })?.message || "切换值班失败");
  } finally {
    togglingDuty.value = null;
  }
}

function requestDutyOff(a: ComputerAgentRow) {
  const live = agentStore.agents[a.name];
  if (live?.status === "working" || live?.status === "starting") {
    confirmOffDuty.value = a;
    return;
  }
  void setDuty(a, "off");
}

function confirmDutyOff() {
  const a = confirmOffDuty.value;
  confirmOffDuty.value = null;
  if (a) void setDuty(a, "off");
}

async function deleteAgent() {
  const a = confirmDeleteAgent.value;
  if (!a) return;
  confirmDeleteAgent.value = null;
  try {
    await apiClient(`/api/agents/${a.id}`, { method: "DELETE" });
    emit("changed");
  } catch (err: unknown) {
    toast.error((err as { message?: string })?.message || "删除失败");
  }
}
</script>

<template>
  <section>
    <div class="mb-3 flex items-center justify-between">
      <h3 class="text-sm font-medium text-ink">
        Agent <span class="ml-1 tabular-nums text-muted">{{ agents.length }}</span>
      </h3>
      <Button v-if="isMine" size="sm" :disabled="!canCreate" @click="emit('openCreate')">
        <Plus class="mr-1 h-3.5 w-3.5" />创建 Agent
      </Button>
    </div>
    <p v-if="isMine && !canCreate" class="mb-3 text-xs text-muted">
      {{
        !online
          ? "先让这台机器的 daemon 上线，再创建 Agent。"
          : !canAttachDetail
            ? "只有 server 所有者能在本 server 放置 Agent。"
            : "该机上没有可创建的运行时——安装 Claude Code，或在 manifest 配置 bridge entrypoint。"
      }}
    </p>
    <p v-if="createdNote" class="mb-3 text-xs text-blue-600 dark:text-blue-400">{{ createdNote }}</p>
    <div
      v-if="agents.length === 0"
      class="rounded-xl border border-dashed border-line p-6 text-center text-sm text-muted"
    >
      还没有 Agent 绑定这台机器
    </div>
    <div v-else class="grid gap-3 sm:grid-cols-2">
      <div
        v-for="a in agents"
        :key="a.id"
        class="group relative flex items-center gap-3 rounded-xl border border-line bg-white p-3 transition-colors hover:border-blue-300 hover:shadow-sm dark:bg-gray-800 dark:hover:border-blue-700"
      >
        <button
          type="button"
          class="flex min-w-0 flex-1 items-center gap-3 text-left"
          title="查看成员档案"
          @click="emit('selectAgent', a)"
        >
          <span class="relative shrink-0">
            <Avatar :name="a.display_name || a.name" :src="a.avatar_url" size="sm" />
            <span
              :class="[
                'absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-white dark:ring-gray-800',
                presenceDot(a),
              ]"
            />
          </span>
          <span class="min-w-0 flex-1">
            <span class="block truncate text-sm font-medium text-ink">{{ a.display_name || a.name }}</span>
            <span class="block truncate text-xs text-muted">
              @{{ a.name }} · {{ agentRuntimeChip(a) }} · {{ agentLive(a) }}
            </span>
          </span>
        </button>
        <template v-if="isMine">
          <button
            type="button"
            :class="[
              'shrink-0 rounded-full px-2 py-0.5 text-[11px] disabled:opacity-50',
              a.duty === 'off'
                ? 'bg-raised text-muted'
                : 'bg-green-50 text-green-700 dark:bg-green-900/30 dark:text-green-300',
            ]"
            :disabled="!online || togglingDuty === a.id"
            :title="online ? (a.duty === 'off' ? '开始值班' : '停班后仍是成员，只是不接活') : '先让这台机器上线'"
            @click="a.duty === 'off' ? setDuty(a, 'on') : requestDutyOff(a)"
          >
            {{ a.duty === "off" ? "已停班" : "值班中" }}
          </button>
          <button
            type="button"
            class="shrink-0 rounded-md p-1 text-muted opacity-100 transition-opacity hover:text-red-600 focus-visible:opacity-100 lg:opacity-0 lg:group-hover:opacity-100"
            aria-label="删除 Agent"
            @click="confirmDeleteAgent = a"
          >
            <Trash2 class="h-4 w-4" />
          </button>
        </template>
      </div>
    </div>

    <ConfirmDialog
      v-if="confirmOffDuty"
      :title="`让 @${confirmOffDuty.name} 停班？`"
      message="当前回合会中止，未完成输出不会代发。停班后仍是成员，只是不接活。"
      confirm-label="停班"
      danger
      @confirm="confirmDutyOff"
      @cancel="confirmOffDuty = null"
    />
    <ConfirmDialog
      v-if="confirmDeleteAgent"
      :title="`删除 Agent @${confirmDeleteAgent.name}`"
      message="将移除该 Agent 及其频道成员关系（历史消息保留）。此操作不可撤销。"
      confirm-label="删除"
      danger
      @confirm="deleteAgent"
      @cancel="confirmDeleteAgent = null"
    />
  </section>
</template>
