<script setup lang="ts">
import { normalizeRuntimeId } from "@collabagent/shared";
import { Monitor, Plus } from "@lucide/vue";
import { computed, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { apiClient, apiGet, apiPatch, apiPost } from "../api";
import ConfirmDialog from "../components/ConfirmDialog.vue";
import ComputerAgentList, { type ComputerAgentRow } from "../components/computer/ComputerAgentList.vue";
import ComputerRuntimesSection from "../components/computer/ComputerRuntimesSection.vue";
import ConnectPanel from "../components/computer/ConnectPanel.vue";
import CreateAgentModal from "../components/computer/CreateAgentModal.vue";
import PageHeader from "../components/layout/PageHeader.vue";
import Button from "../components/ui/Button.vue";
import Input from "../components/ui/Input.vue";
import Modal from "../components/ui/Modal.vue";
import { usePolling } from "../composables";
import { copyText } from "../lib/clipboard";
import {
  type ComputerEntrypoint,
  type ComputerRecord,
  runtimeCatalog,
  useAuthStore,
  useComputerStore,
  useServerStore,
} from "../stores";
import { toast } from "../stores/toastStore";

const route = useRoute();
const router = useRouter();
const computerStore = useComputerStore();
const authStore = useAuthStore();
const serverStore = useServerStore();

const error = ref("");
const saving = ref(false);
const nameDraft = ref("");
const descDraft = ref("");
const editing = ref(false);

const tokenCommand = ref("");
const startCommand = ref("");
const generating = ref(false);
const confirmDelete = ref(false);
const deleting = ref(false);

const agents = ref<ComputerAgentRow[]>([]);
const showCreate = ref(false);
const createdNote = ref("");
const connectOpen = ref(false);

/** 详情页直取（member 可读任意 server 的行）——列表只覆盖活跃 server，深链可能跨界 */
const detailRow = ref<ComputerRecord | null>(null);
const detailMissing = ref(false);
/** 详情页 GET /:id 内嵌的接入命令占位版（列表页走 computerStore.commands） */
const detailCommands = ref<{ install?: string; setup: string; start: string } | null>(null);

const catalog = runtimeCatalog();
const WIRED_RUNTIMES = new Set(["claude"]);
// Phase 4：entrypoint probe 成功态 = installed / installed_unsupported
// （后者 = 官方目录未接线，server rollout flag 才是「可否创建」的门禁）
const EP_USABLE = new Set(["installed", "installed_unsupported"]);

const routeId = computed(() => (typeof route.params.id === "string" ? route.params.id : ""));
const detailMode = computed(() => !!routeId.value);

const computers = computed(() => computerStore.computers);
const myComputers = computed(() => computerStore.myComputers);
const otherComputers = computed(() => computers.value.filter((c) => !c.mine));

const computer = computed<ComputerRecord | null>(() => {
  if (!detailMode.value) return null;
  return detailRow.value ?? computers.value.find((c) => c.id === routeId.value) ?? null;
});
const isMine = computed(() => !!computer.value?.mine);
const online = computed(() => !!computer.value?.online);
const runtimes = computed(() => {
  const live = computer.value?.runtimes;
  if (live && live.length) return live;
  return catalog.map((c) => ({ id: c.id, status: "not_installed" as const, version: undefined }));
});
const snapshot = computed(() => !online.value && !!computer.value?.lastReadyAt);

/** server 归属查询（orgs 未覆盖时回落 serverId 本身——例如我不是该 server 成员的边缘态） */
function serverNameOf(serverId: string): string {
  return serverStore.orgs.find((o) => o.id === serverId)?.name || "该 server";
}
/** 令牌签发是 owner-only：活跃 server 我是 owner 才可生成接入命令 */
const canAttachActive = computed(() => serverStore.activeServer?.role === "owner");
/** 详情页该机所在 server 我是否 owner（理论上我的机器必在我 own 的 server，转让后是边缘态） */
const canAttachDetail = computed(
  () => isMine.value && serverStore.orgs.find((o) => o.id === computer.value?.serverId)?.role === "owner",
);

const boundAgents = computed(() => {
  const id = computer.value?.id;
  if (!id) return [];
  return agents.value.filter((a) => a.computer?.id === id);
});

const entrypoints = computed<ComputerEntrypoint[]>(() => computer.value?.entrypoints ?? []);
const creatableEntrypoints = computed(() =>
  computerStore.bridgeRuntimes ? entrypoints.value.filter((e) => EP_USABLE.has(e.status)) : [],
);
const creatableRuntimes = computed(() => {
  const out = runtimes.value.filter((r) => r.status === "installed" && WIRED_RUNTIMES.has(r.id));
  // bridge runtime 按「该机上至少一个可用 entrypoint」聚合出 runtime 级选项。
  // WP6：按归一 id 聚合——旧 probe 条目仍带 langchain/langgraph 别名，
  // 不归一会裂变出第二个 runtime 选项。
  const seen = new Set(out.map((r) => r.id));
  for (const e of creatableEntrypoints.value) {
    const rid = normalizeRuntimeId(e.runtime);
    if (rid && !seen.has(rid)) {
      seen.add(rid);
      out.push({ id: rid, status: "installed" });
    }
  }
  return out;
});
const canCreate = computed(
  () => isMine.value && online.value && canAttachDetail.value && creatableRuntimes.value.length > 0,
);

function fmtTime(v: string | number | null | undefined): string {
  if (v == null) return "—";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString();
}

function syncDrafts() {
  nameDraft.value = computer.value?.name || "";
  descDraft.value = computer.value?.description || "";
}

async function loadAgents() {
  try {
    const d = await apiGet<{ agents: ComputerAgentRow[] }>("/api/agents", { mine: "1" });
    agents.value = d.agents || [];
  } catch {
    try {
      const d = await apiGet<{ agents: ComputerAgentRow[] }>("/api/agents");
      const uid = authStore.user?.id;
      agents.value = (d.agents || []).filter((a) => !uid || !a.user_id || a.user_id === uid);
    } catch {
      /* ignore */
    }
  }
}

async function loadDetail() {
  detailRow.value = null;
  detailMissing.value = false;
  if (!routeId.value) return;
  try {
    const d = await apiGet<{
      computer: ComputerRecord;
      commands?: { install?: string; setup: string; start: string };
    }>(`/api/computers/${routeId.value}`);
    detailRow.value = d.computer;
    detailCommands.value = d.commands ?? null;
  } catch {
    detailMissing.value = true;
  }
}

async function bootstrap() {
  error.value = "";
  try {
    if (!serverStore.loaded) await serverStore.fetchOrgs();
    await computerStore.refresh();
    if (detailMode.value) {
      await loadDetail();
      if (!computer.value) {
        error.value = detailMissing.value ? "计算机不存在或无权查看" : "计算机不在当前 server，或无访问权";
      } else {
        syncDrafts();
      }
    }
    await loadAgents();
  } catch (err: unknown) {
    error.value = (err as { message?: string })?.message || "加载失败";
  }
}

async function saveIdentity() {
  const c = computer.value;
  if (!c) return;
  saving.value = true;
  try {
    await apiPatch(`/api/computers/${c.id}`, { name: nameDraft.value.trim(), description: descDraft.value });
    await Promise.all([computerStore.refresh(), loadDetail()]);
    editing.value = false;
    toast.success("已保存");
  } catch (err: unknown) {
    toast.error((err as { message?: string })?.message || "保存失败");
  } finally {
    saving.value = false;
  }
}

/** 接入命令占位版（server 渲染）——列表页来自 store，详情页来自 GET /:id */
const presetCommands = computed(() => (detailMode.value ? detailCommands.value : computerStore.commands));
/** 展示口径：签过令牌 → 真命令；否则占位模板（--api-key <MACHINE_TOKEN>） */
const setupCmd = computed(() => tokenCommand.value || presetCommands.value?.setup || "");
const startCmd = computed(() => startCommand.value || presetCommands.value?.start || "");
/** ⓪ 安装命令（DAEMON_INSTALL_CMD 下发；空 = 组件隐藏该步） */
const installCmd = computed(() => presetCommands.value?.install || "");

/** 签发机器令牌并把真实登记命令原地填入 + 尝试自动复制 */
async function generateToken(serverId: string) {
  if (!serverId) return;
  generating.value = true;
  error.value = "";
  try {
    const r = await apiPost<{ token: string; command: string; startCommand?: string }>("/api/computers/me/token", {
      serverId,
    });
    tokenCommand.value = r.command;
    startCommand.value = r.startCommand ?? "";
    try {
      await copyText(r.command);
      toast.success("已生成并复制登记命令");
    } catch {
      toast.success("已生成登记命令，请复制");
    }
  } catch (err: unknown) {
    error.value = (err as { message?: string })?.message || "生成失败";
  } finally {
    generating.value = false;
  }
}

function openCreate() {
  if (!canCreate.value) {
    toast.error("需要该机在线、装了 Claude Code，且你是其 server 所有者");
    return;
  }
  showCreate.value = true;
}

async function onAgentCreated() {
  createdNote.value = "已创建。被 @ 时才会拉起进程，不会立刻上线。";
  await loadAgents();
}

async function deleteComputer() {
  const c = computer.value;
  if (!c) return;
  deleting.value = true;
  try {
    await apiClient(`/api/computers/${c.id}`, { method: "DELETE" });
    confirmDelete.value = false;
    toast.success("已删除计算机");
    tokenCommand.value = "";
    startCommand.value = "";
    await computerStore.refresh();
    void router.push("/computers");
  } catch (err: unknown) {
    confirmDelete.value = false;
    toast.error((err as { message?: string })?.message || "删除失败");
  } finally {
    deleting.value = false;
  }
}

// 列表卡上的 Agent 计数：agents 仅含我的 agent（loadAgents mine=1），只给我的机器显示
function agentCountFor(id: string): number {
  return agents.value.filter((a) => a.computer?.id === id).length;
}

// 点 agent 卡 → 成员页选中该 agent（桌面右栏档案 / 移动抽屉），不再就地开抽屉
function goAgentProfile(a: ComputerAgentRow) {
  void router.push({ path: "/people", query: { member: a.name } });
}

function goComputer(id: string) {
  void router.push("/computers/" + id);
}

onMounted(() => {
  void bootstrap();
});
usePolling(() => {
  void computerStore.refresh().then(() => {
    if (detailMode.value) void loadDetail();
  });
  void loadAgents();
}, 4000);

watch(
  () => computer.value?.id,
  () => syncDrafts(),
);

watch(
  () => route.params.id,
  () => {
    editing.value = false;
    void bootstrap();
  },
);

// 列表是活跃 server 语境——切 server 即换一批机器
watch(
  () => serverStore.activeServerId,
  () => {
    if (!detailMode.value) void computerStore.refresh();
  },
);
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <PageHeader
      :title="detailMode ? computer?.name || '计算机' : '全部计算机'"
      :subtitle="
        detailMode
          ? isMine
            ? '这台机器上跑连接器，再创建 Agent'
            : `属主：${computer?.ownerName || computer?.ownerHandle || '成员'}`
          : `「${serverStore.activeServer?.name || '本 server'}」里注册的机器——daemon 跑起来才会出现`
      "
      :back-to="detailMode ? '/computers' : undefined"
    >
      <Button v-if="!detailMode && canAttachActive && computers.length > 0" size="sm" @click="connectOpen = true">
        <Plus class="mr-1 h-3.5 w-3.5" />接入计算机
      </Button>
      <span
        v-if="detailMode && computer"
        :class="[
          'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px]',
          online ? 'bg-green-50 text-green-700 dark:bg-green-900/30 dark:text-green-300' : 'bg-raised text-muted',
        ]"
      >
        <span :class="['h-1.5 w-1.5 rounded-full', online ? 'bg-green-500' : 'bg-gray-400']" />
        {{ online ? "在线" : "离线" }}
      </span>
    </PageHeader>

    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="space-y-8 p-6">
        <div
          v-if="error"
          class="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-600 dark:border-red-900/50 dark:bg-red-900/30 dark:text-red-300"
        >
          {{ error }}
        </div>

        <!-- ======================= 列表模式 ======================= -->
        <template v-if="!detailMode">
          <!-- 空 server：接入引导就地展示；有机器后收敛到右上角「接入计算机」弹窗 -->
          <div v-if="computers.length === 0" class="rounded-xl border border-line bg-surface p-6">
            <h3 class="text-base font-semibold text-ink">接入第一台计算机</h3>
            <ConnectPanel
              class="mt-3"
              variant="server"
              :server-name="serverStore.activeServer?.name || '本 server'"
              :can-attach="canAttachActive"
              :setup-command="setupCmd"
              :start-command="startCmd"
              :install-command="installCmd"
              :token-ready="!!tokenCommand"
              :generating="generating"
              @generate="generateToken(serverStore.activeServer!.id)"
            />
          </div>

          <template v-else>
            <section>
              <h3 class="mb-3 text-sm font-medium text-ink">
                我的计算机 <span class="ml-1 tabular-nums text-muted">{{ myComputers.length }}</span>
              </h3>
              <p v-if="myComputers.length === 0" class="text-sm text-muted">
                {{ canAttachActive ? "还没有你的机器接入本 server——点右上角「接入计算机」获取命令。" : "你还没有机器接入本 server。" }}
              </p>
              <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                <button
                  v-for="c in myComputers"
                  :key="c.id"
                  type="button"
                  class="group rounded-xl border border-line bg-white p-4 text-left transition-colors hover:border-blue-300 hover:shadow-sm dark:bg-gray-800 dark:hover:border-blue-700"
                  @click="goComputer(c.id)"
                >
                  <div class="flex items-start gap-3">
                    <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-raised">
                      <Monitor class="h-5 w-5 text-subtle" aria-hidden="true" />
                    </span>
                    <div class="min-w-0 flex-1">
                      <p class="truncate text-sm font-medium text-ink">{{ c.name }}</p>
                      <p class="truncate text-xs text-muted">{{ c.hostname || "—" }}</p>
                    </div>
                    <span
                      :class="[
                        'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px]',
                        c.online
                          ? 'bg-green-50 text-green-700 dark:bg-green-900/30 dark:text-green-300'
                          : 'bg-raised text-muted',
                      ]"
                    >
                      <span :class="['h-1.5 w-1.5 rounded-full', c.online ? 'bg-green-500' : 'bg-gray-400']" />
                      {{ c.online ? "在线" : "离线" }}
                    </span>
                  </div>
                  <p class="mt-3 flex items-center gap-3 text-xs text-muted">
                    {{ c.os || "—" }} · {{ c.arch || "—" }} · {{ agentCountFor(c.id) }} 个 Agent
                  </p>
                </button>
              </div>
            </section>

            <section v-if="otherComputers.length > 0">
              <h3 class="mb-3 text-sm font-medium text-ink">
                成员的计算机 <span class="ml-1 tabular-nums text-muted">{{ otherComputers.length }}</span>
              </h3>
              <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                <button
                  v-for="c in otherComputers"
                  :key="c.id"
                  type="button"
                  class="group rounded-xl border border-line bg-white p-4 text-left transition-colors hover:border-blue-300 hover:shadow-sm dark:bg-gray-800 dark:hover:border-blue-700"
                  @click="goComputer(c.id)"
                >
                  <div class="flex items-start gap-3">
                    <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-raised">
                      <Monitor class="h-5 w-5 text-subtle" aria-hidden="true" />
                    </span>
                    <div class="min-w-0 flex-1">
                      <p class="truncate text-sm font-medium text-ink">{{ c.name }}</p>
                      <p class="truncate text-xs text-muted">{{ c.hostname || "—" }}</p>
                    </div>
                    <span
                      :class="[
                        'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px]',
                        c.online
                          ? 'bg-green-50 text-green-700 dark:bg-green-900/30 dark:text-green-300'
                          : 'bg-raised text-muted',
                      ]"
                    >
                      <span :class="['h-1.5 w-1.5 rounded-full', c.online ? 'bg-green-500' : 'bg-gray-400']" />
                      {{ c.online ? "在线" : "离线" }}
                    </span>
                  </div>
                  <p class="mt-3 flex items-center gap-3 text-xs text-muted">
                    {{ c.os || "—" }} · {{ c.arch || "—" }} · {{ c.ownerName || c.ownerHandle || "成员" }}
                  </p>
                </button>
              </div>
            </section>
          </template>
        </template>

        <!-- ======================= 详情模式 ======================= -->
        <template v-else-if="computer">
          <div class="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_20rem]">
            <div class="min-w-0 space-y-8">
              <ComputerAgentList
                :agents="boundAgents"
                :entrypoints="entrypoints"
                :is-mine="isMine"
                :online="online"
                :can-create="canCreate"
                :can-attach-detail="canAttachDetail"
                :created-note="createdNote"
                @open-create="openCreate"
                @select-agent="goAgentProfile"
                @changed="loadAgents"
              />
              <ComputerRuntimesSection :runtimes="runtimes" :entrypoints="entrypoints" :online="online" />
            </div>

            <div class="min-w-0 space-y-4">
              <section class="rounded-xl border border-line bg-surface p-4">
                <div class="mb-3 flex items-center justify-between">
                  <h3 class="text-sm font-medium text-ink">信息</h3>
                  <button
                    v-if="isMine && !editing"
                    type="button"
                    class="text-xs text-blue-600 hover:underline dark:text-blue-400"
                    @click="editing = true"
                  >
                    编辑
                  </button>
                </div>
                <p v-if="!editing" class="mb-3 text-sm text-subtle">{{ computer.description || "还没有描述" }}</p>
                <div v-else class="mb-3 space-y-2">
                  <Input
                    :value="nameDraft"
                    placeholder="名称"
                    @input="nameDraft = ($event.target as HTMLInputElement).value"
                  />
                  <Input
                    :value="descDraft"
                    placeholder="描述"
                    @input="descDraft = ($event.target as HTMLInputElement).value"
                  />
                  <div class="flex gap-2">
                    <Button size="sm" :loading="saving" @click="saveIdentity">保存</Button>
                    <Button size="sm" variant="secondary" @click="editing = false">取消</Button>
                  </div>
                </div>
                <dl>
                  <div class="flex justify-between gap-3 py-1.5 text-sm">
                    <dt class="text-muted">主机名</dt>
                    <dd class="truncate text-right text-ink">{{ computer.hostname || "尚未上报" }}</dd>
                  </div>
                  <div class="flex justify-between gap-3 py-1.5 text-sm">
                    <dt class="text-muted">系统</dt>
                    <dd class="truncate text-right text-ink">{{ computer.os || "—" }} · {{ computer.arch || "—" }}</dd>
                  </div>
                  <div class="flex justify-between gap-3 py-1.5 text-sm">
                    <dt class="text-muted">连接器版本</dt>
                    <dd class="truncate text-right text-ink">{{ computer.daemonVersion || "—" }}</dd>
                  </div>
                  <div class="flex justify-between gap-3 py-1.5 text-sm">
                    <dt class="text-muted">所在 server</dt>
                    <dd class="truncate text-right text-ink">{{ serverNameOf(computer.serverId) }}</dd>
                  </div>
                  <div class="flex justify-between gap-3 py-1.5 text-sm">
                    <dt class="text-muted">最近就绪</dt>
                    <dd class="truncate text-right text-ink">
                      {{ fmtTime(computer.lastReadyAt || computer.connectedAt) }}
                    </dd>
                  </div>
                  <div v-if="!isMine" class="flex justify-between gap-3 py-1.5 text-sm">
                    <dt class="text-muted">属主</dt>
                    <dd class="truncate text-right text-ink">{{ computer.ownerName || computer.ownerHandle || "成员" }}</dd>
                  </div>
                </dl>
                <p v-if="snapshot" class="mt-2 text-xs text-amber-600 dark:text-amber-400">以下探测为上次连接的快照。</p>
              </section>

              <section v-if="isMine && canAttachDetail" class="rounded-xl border border-line bg-surface p-4">
                <h3 class="mb-3 text-sm font-medium text-ink">接入</h3>
                <ConnectPanel
                  variant="computer"
                  :server-name="serverNameOf(computer.serverId)"
                  :can-attach="canAttachDetail"
                  :setup-command="setupCmd"
                  :start-command="startCmd"
                  :install-command="installCmd"
                  :token-ready="!!tokenCommand"
                  :generating="generating"
                  @generate="generateToken(computer.serverId)"
                />
              </section>

              <section v-if="isMine" class="rounded-xl border border-red-200 p-4 dark:border-red-900/50">
                <h3 class="text-sm font-medium text-red-600 dark:text-red-400">删除计算机</h3>
                <p class="mt-1 text-sm text-gray-600 dark:text-gray-300">
                  删除计算机前必须先清空绑定其上的 Agent（{{ boundAgents.length }} 个）。
                </p>
                <Button
                  variant="danger"
                  size="sm"
                  class="mt-3"
                  :disabled="boundAgents.length > 0"
                  @click="confirmDelete = true"
                >
                  删除计算机
                </Button>
              </section>
            </div>
          </div>
        </template>

        <div v-else-if="!error" class="grid animate-pulse gap-3 sm:grid-cols-2">
          <div class="h-24 rounded-xl bg-raised" />
          <div class="h-24 rounded-xl bg-raised" />
        </div>
      </div>
    </div>

    <!-- owner 接入面板（有机器后收敛进弹窗；空 server 就地卡片见上） -->
    <Modal :open="connectOpen" width-class="max-w-2xl" label="接入计算机" @close="connectOpen = false">
      <h3 class="text-base font-semibold text-ink">接入计算机</h3>
      <ConnectPanel
        class="mt-3"
        variant="server"
        :server-name="serverStore.activeServer?.name || '本 server'"
        :can-attach="canAttachActive"
        :setup-command="setupCmd"
        :start-command="startCmd"
        :install-command="installCmd"
        :token-ready="!!tokenCommand"
        :generating="generating"
        @generate="generateToken(serverStore.activeServer!.id)"
      />
      <div class="mt-5 flex justify-end">
        <Button variant="ghost" @click="connectOpen = false">完成</Button>
      </div>
    </Modal>

    <CreateAgentModal
      :open="showCreate"
      :computer="computer"
      :server-name="serverNameOf(computer?.serverId || '')"
      :can-create="canCreate"
      :creatable-runtimes="creatableRuntimes"
      :creatable-entrypoints="creatableEntrypoints"
      @close="showCreate = false"
      @created="onAgentCreated"
    />

    <ConfirmDialog
      v-if="confirmDelete"
      title="删除这台计算机？"
      message="此操作不可撤销。请确认这台上已经没有 Agent。"
      confirm-label="删除"
      danger
      @confirm="deleteComputer"
      @cancel="confirmDelete = false"
    />
  </div>
</template>
