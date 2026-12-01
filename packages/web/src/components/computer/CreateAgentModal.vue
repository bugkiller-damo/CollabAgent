<script setup lang="ts">
import { normalizeRuntimeId } from "@collabagent/shared";
import { computed, ref, watch } from "vue";
import { apiPost } from "../../api";
import { type ComputerEntrypoint, type ComputerRecord, runtimeCatalog } from "../../stores";
import { toast } from "../../stores/toastStore";
import AvatarPresetPicker from "../ui/AvatarPresetPicker.vue";
import Button from "../ui/Button.vue";
import Input from "../ui/Input.vue";
import Modal from "../ui/Modal.vue";

const props = defineProps<{
  open: boolean;
  computer: ComputerRecord | null;
  serverName: string;
  canCreate: boolean;
  creatableRuntimes: Array<{ id: string; status: string }>;
  creatableEntrypoints: ComputerEntrypoint[];
}>();

const emit = defineEmits<{
  close: [];
  created: [];
}>();

const CLAUDE_MODELS = [
  { value: "sonnet", label: "Claude Sonnet" },
  { value: "opus", label: "Claude Opus" },
  { value: "haiku", label: "Claude Haiku" },
];

const catalog = runtimeCatalog();

const creating = ref(false);
const newName = ref("");
const newDisplayName = ref("");
const newDesc = ref("");
const newAvatarUrl = ref("");
const newRuntime = ref("claude");
const newEntrypoint = ref("");
const newModel = ref("sonnet");

const newRuntimeIsBridge = computed(() =>
  props.creatableEntrypoints.some((e) => normalizeRuntimeId(e.runtime) === newRuntime.value),
);
const entrypointOptions = computed(() =>
  props.creatableEntrypoints.filter((e) => normalizeRuntimeId(e.runtime) === newRuntime.value),
);
const selectedEntrypoint = computed(
  () => entrypointOptions.value.find((e) => e.id === newEntrypoint.value) ?? entrypointOptions.value[0],
);
const createReady = computed(
  () =>
    props.canCreate &&
    !!newName.value.trim() &&
    !!newDisplayName.value.trim() &&
    (!newRuntimeIsBridge.value || !!selectedEntrypoint.value),
);
const modelOptions = computed(() => {
  if (!newRuntimeIsBridge.value) return CLAUDE_MODELS;
  const ep = selectedEntrypoint.value;
  if (!ep) return [];
  if (ep.modelMode === "fixed") {
    return [{ value: ep.defaultModel || "", label: `${ep.defaultModel || "default"}（entrypoint 固定）` }];
  }
  const list = ep.models?.length ? ep.models : ep.defaultModel ? [ep.defaultModel] : [];
  return list.map((m) => ({ value: m, label: m }));
});
const modelFixed = computed(() => newRuntimeIsBridge.value && selectedEntrypoint.value?.modelMode === "fixed");

function labelFor(id: string): string {
  const nid = normalizeRuntimeId(id) ?? id;
  return catalog.find((c) => c.id === nid)?.label || id;
}

/** runtime/entrypoint 变化时收敛 model 选择到该 entrypoint 的策略内 */
function syncCreateRuntimeDefaults() {
  if (!newRuntimeIsBridge.value) {
    newEntrypoint.value = "";
    if (!CLAUDE_MODELS.some((m) => m.value === newModel.value)) newModel.value = "sonnet";
    return;
  }
  newEntrypoint.value = selectedEntrypoint.value?.id ?? "";
  const first = modelOptions.value[0]?.value ?? "";
  if (!modelOptions.value.some((m) => m.value === newModel.value)) newModel.value = first;
}

function resetForm() {
  newName.value = "";
  newDisplayName.value = "";
  newDesc.value = "";
  newAvatarUrl.value = "";
  newRuntime.value = props.creatableRuntimes[0]?.id || "claude";
  newEntrypoint.value = "";
  newModel.value = "sonnet";
  syncCreateRuntimeDefaults();
}

watch([newRuntime, entrypointOptions], syncCreateRuntimeDefaults);
watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) resetForm();
  },
);

async function createAgent() {
  const c = props.computer;
  const n = newName.value.trim();
  const dn = newDisplayName.value.trim();
  if (!n || !dn || !c) return;
  if (!props.canCreate) {
    toast.error("需要该机在线、装了 Claude Code，且你是其 server 所有者");
    return;
  }
  creating.value = true;
  try {
    await apiPost("/api/agents", {
      name: n,
      displayName: dn,
      description: newDesc.value.trim(),
      avatarUrl: newAvatarUrl.value.trim(),
      runtime: newRuntime.value,
      model: newModel.value,
      // bridge runtime：entrypoint 为必填创建参数（server 按绑定机 probe 复核）
      ...(newRuntimeIsBridge.value && selectedEntrypoint.value ? { entrypoint: selectedEntrypoint.value.id } : {}),
      // server-scoped computers：显式绑定该机——serverId 与 computerId 同出自行数据，
      // 服务端复核 (user, server, computer) 一致性后落 agents.computer_id
      serverId: c.serverId,
      computerId: c.id,
    });
    resetForm();
    emit("created");
    emit("close");
  } catch (err: unknown) {
    toast.error((err as { message?: string })?.message || "创建失败");
  } finally {
    creating.value = false;
  }
}
</script>

<template>
  <Modal :open="open" width-class="max-w-md" label="创建 Agent" @close="emit('close')">
    <h3 class="text-base font-semibold text-ink">创建 Agent</h3>
    <p class="mt-1 text-xs text-muted">
      将创建于「{{ serverName }}」，绑定在 {{ computer?.name }} 上。被 @ 时才会拉起。
    </p>
    <div class="mt-3 space-y-3">
      <div>
        <label class="mb-1 block text-xs font-medium text-subtle">名称（用于 @，如 slock-backend）</label>
        <Input
          type="text"
          placeholder="名称 (如 slock-backend)"
          :value="newName"
          @input="newName = ($event.target as HTMLInputElement).value"
        />
      </div>
      <div>
        <label class="mb-1 block text-xs font-medium text-subtle">显示名称</label>
        <Input
          type="text"
          placeholder="显示名称"
          :value="newDisplayName"
          @input="newDisplayName = ($event.target as HTMLInputElement).value"
        />
      </div>
      <div>
        <label class="mb-1 block text-xs font-medium text-subtle">描述 / 角色设定（可选）</label>
        <Input
          type="text"
          placeholder="描述 / 角色设定（可选）"
          :value="newDesc"
          @input="newDesc = ($event.target as HTMLInputElement).value"
        />
      </div>
      <div>
        <label class="mb-1 block text-xs font-medium text-subtle">头像（可选）</label>
        <div class="flex items-center gap-2">
          <AvatarPresetPicker
            :current="newAvatarUrl"
            :letter-name="newDisplayName || newName || '?'"
            @select="newAvatarUrl = $event"
          />
          <Input
            type="text"
            placeholder="头像 URL（可选），或点左侧头像挑选"
            :value="newAvatarUrl"
            @input="newAvatarUrl = ($event.target as HTMLInputElement).value"
            class="min-w-0 flex-1"
          />
        </div>
      </div>
      <div class="flex gap-2">
        <div class="min-w-0 flex-1">
          <label class="mb-1 block text-xs font-medium text-subtle">运行时</label>
          <select
            v-model="newRuntime"
            class="h-9 w-full rounded-md border border-line bg-white px-2 text-sm text-ink disabled:opacity-60 dark:bg-gray-700"
          >
            <option v-for="r in creatableRuntimes" :key="r.id" :value="r.id">{{ labelFor(r.id) }}</option>
          </select>
        </div>
        <div v-if="newRuntimeIsBridge" class="min-w-0 flex-1">
          <label class="mb-1 block text-xs font-medium text-subtle">Entrypoint</label>
          <select
            v-model="newEntrypoint"
            class="h-9 w-full rounded-md border border-line bg-white px-2 text-sm text-ink disabled:opacity-60 dark:bg-gray-700"
          >
            <option v-for="e in entrypointOptions" :key="e.id" :value="e.id">
              {{ e.framework ? `${e.label} · ${e.framework}` : e.label }}
            </option>
          </select>
        </div>
        <div class="min-w-0 flex-1">
          <label class="mb-1 block text-xs font-medium text-subtle">模型</label>
          <select
            v-model="newModel"
            :disabled="modelFixed"
            class="h-9 w-full rounded-md border border-line bg-white px-2 text-sm text-ink disabled:opacity-60 dark:bg-gray-700"
          >
            <option v-for="m in modelOptions" :key="m.value" :value="m.value">{{ m.label }}</option>
          </select>
        </div>
      </div>
    </div>
    <div class="mt-4 flex justify-end gap-2">
      <Button variant="secondary" size="sm" @click="emit('close')">取消</Button>
      <Button size="sm" :disabled="!createReady" :loading="creating" @click="createAgent">创建</Button>
    </div>
  </Modal>
</template>
