<script setup lang="ts">
import type { PersonProfile } from "@collabagent/shared";
import { isBridgeRuntime, normalizeRuntimeId } from "@collabagent/shared";
import { computed } from "vue";
import { isPresetAvatarUrl } from "../../lib/defaultAvatars";
import { type ComputerEntrypoint, runtimeCatalog } from "../../stores";
import Avatar from "../ui/Avatar.vue";
import Button from "../ui/Button.vue";
import InlineAgentField from "./InlineAgentField.vue";

const props = defineProps<{
  profile: PersonProfile;
  embedded: boolean;
  canEditAgent: boolean;
  deleting: boolean;
  boundEntrypoints: ComputerEntrypoint[];
}>();

const emit = defineEmits<{
  applyField: [field: string, value: string];
  applyBridgeSaved: [field: "runtime" | "entrypoint", draft: string];
  addDirsSaved: [addDirs: string[] | undefined];
  goComputer: [];
  openMember: [handle?: string | null];
  requestDelete: [];
}>();

/** P0-1/P0-2：claude 权限档位选项（whitelist 默认 / host 推荐：白名单外走 Slock 审批卡 / full 高风险） */
const PERMISSION_MODE_OPTIONS = [
  { value: "whitelist", label: "白名单（默认）" },
  { value: "host", label: "人工审批（推荐：白名单外弹审批卡）" },
  { value: "full", label: "完全放开（bypassPermissions，高风险）" },
];

/** 与 ComputerView 创建流程同口径：probe 成功态才进选项 */
const EP_USABLE = new Set(["installed", "installed_unsupported"]);

const normalizedRuntime = computed(() => normalizeRuntimeId(props.profile.runtime) || "claude");
const isBridgeProfile = computed(() => isBridgeRuntime(props.profile.runtime));
const usableEntrypoints = computed(() => props.boundEntrypoints.filter((e) => EP_USABLE.has(e.status)));
const bridgeEditable = computed(() => props.canEditAgent && usableEntrypoints.value.length > 0);

const permissionModeLabel = computed(
  () =>
    PERMISSION_MODE_OPTIONS.find((o) => o.value === (props.profile.permissionMode ?? "whitelist"))?.label ??
    "白名单（默认）",
);

const runtimeLabel = computed(() => {
  const id = normalizedRuntime.value;
  return runtimeCatalog().find((c) => c.id === id)?.label || id;
});

const bridgeRuntimeOptions = computed(() => {
  const seen = new Set<string>();
  const out: { value: string; label: string }[] = [];
  for (const e of usableEntrypoints.value) {
    const rid = normalizeRuntimeId(e.runtime);
    if (!rid || seen.has(rid)) continue;
    seen.add(rid);
    out.push({ value: rid, label: runtimeCatalog().find((c) => c.id === rid)?.label || rid });
  }
  return out;
});

const bridgeEntrypointOptions = computed(() =>
  usableEntrypoints.value.map((e) => ({ value: e.id, label: `${e.label}（${e.framework || e.runtime || "?"}）` })),
);

const currentEntrypoint = computed(
  () => usableEntrypoints.value.find((e) => e.id === props.profile.entrypoint) ?? null,
);

const bridgeModelOptions = computed(() => {
  const ep = currentEntrypoint.value;
  if (!ep) return [];
  if (ep.modelMode === "fixed") {
    return [{ value: ep.defaultModel || "", label: `${ep.defaultModel || "default"}（entrypoint 固定）` }];
  }
  const list = ep.models?.length ? ep.models : ep.defaultModel ? [ep.defaultModel] : [];
  return list.map((m) => ({ value: m, label: m }));
});
const bridgeModelFixed = computed(() => currentEntrypoint.value?.modelMode === "fixed");

function modelForEntrypoint(ep: ComputerEntrypoint | undefined): string {
  if (!ep) return props.profile.model || "";
  const cur = (props.profile.model || "").trim();
  if (ep.modelMode !== "fixed" && cur && (ep.models || []).includes(cur)) return cur;
  return ep.defaultModel || ep.models?.[0] || "";
}

const bridgeRuntimePatch = (draft: string): Record<string, string> => {
  const ep = usableEntrypoints.value.find((e) => normalizeRuntimeId(e.runtime) === draft);
  return { entrypoint: ep?.id ?? "", model: modelForEntrypoint(ep) };
};

const bridgeEntrypointPatch = (draft: string): Record<string, string> => {
  const ep = usableEntrypoints.value.find((e) => e.id === draft);
  return { runtime: normalizeRuntimeId(ep?.runtime) || normalizedRuntime.value, model: modelForEntrypoint(ep) };
};

const modelLabel = computed(() => {
  const id = (props.profile.model || "sonnet").toLowerCase();
  const names: Record<string, string> = { sonnet: "Sonnet", opus: "Opus", haiku: "Haiku" };
  return names[id] || props.profile.model || "Sonnet";
});

const createdLabel = computed(() => {
  const iso = props.profile.createdAt;
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
});

function fieldValue(v: string | null | undefined, empty = "未填写"): string {
  const t = (v || "").trim();
  return t || empty;
}

// P0-3：附加目录草稿（逗号/换行分隔）→ string[]；空 → null（PATCH 清键）
function parseAddDirsDraft(d: string): string[] | null {
  const a = d
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return a.length ? a : null;
}

function onAddDirsSaved(draft: string) {
  emit("addDirsSaved", parseAddDirsDraft(draft) ?? undefined);
}
</script>

<template>
  <div>
    <!-- 嵌入右栏（宽）时三组卡片两列排布；抽屉保持单列 -->
    <div :class="embedded ? 'grid items-start gap-5 xl:grid-cols-2' : 'space-y-5'">
      <section>
        <h3 class="mb-1.5 text-xs font-medium text-muted">基本信息</h3>
        <dl class="divide-y divide-gray-100 rounded-md border border-gray-200 dark:divide-gray-700 dark:border-gray-700">
          <div class="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 px-3 py-2.5">
            <dt class="text-xs text-muted">显示名称</dt>
            <dd class="min-w-0 text-sm text-gray-800 dark:text-gray-200">
              <InlineAgentField
                :agent-id="profile.id"
                field="displayName"
                :value="profile.displayName || ''"
                :editable="canEditAgent"
                @saved="emit('applyField', 'displayName', $event)"
              >
                <span class="min-w-0">{{ fieldValue(profile.displayName, profile.handle) }}</span>
              </InlineAgentField>
            </dd>
          </div>
          <div class="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 px-3 py-2.5">
            <dt class="text-xs text-muted">Agent 名称</dt>
            <dd class="min-w-0 break-all font-mono text-sm text-gray-800 dark:text-gray-200">@{{ profile.handle }}</dd>
          </div>
          <div class="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 px-3 py-2.5">
            <dt class="text-xs text-muted">描述</dt>
            <dd class="min-w-0 text-sm text-gray-800 dark:text-gray-200">
              <InlineAgentField
                :agent-id="profile.id"
                field="description"
                :value="profile.description || ''"
                :editable="canEditAgent"
                @saved="emit('applyField', 'description', $event)"
              >
                <span :class="['min-w-0 whitespace-pre-wrap', !profile.description?.trim() && 'text-muted']">
                  {{ fieldValue(profile.description) }}
                </span>
              </InlineAgentField>
            </dd>
          </div>
          <!-- 自定义头像 URL：仅当当前值非内置预设时显示（预设/字母走头部头像选择器） -->
          <div
            v-if="profile.avatarUrl && !isPresetAvatarUrl(profile.avatarUrl)"
            class="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 px-3 py-2.5"
          >
            <dt class="text-xs text-muted">头像 URL</dt>
            <dd class="min-w-0 text-sm text-gray-800 dark:text-gray-200">
              <InlineAgentField
                :agent-id="profile.id"
                field="avatarUrl"
                :value="profile.avatarUrl"
                :editable="canEditAgent"
                @saved="emit('applyField', 'avatarUrl', $event)"
              >
                <span class="min-w-0 break-all">{{ profile.avatarUrl }}</span>
              </InlineAgentField>
            </dd>
          </div>
        </dl>
      </section>

      <section>
        <h3 class="mb-1.5 text-xs font-medium text-muted">运行配置</h3>
        <dl class="divide-y divide-gray-100 rounded-md border border-gray-200 dark:divide-gray-700 dark:border-gray-700">
          <div class="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 px-3 py-2.5">
            <dt class="text-xs text-muted">运行时 CLI</dt>
            <dd class="min-w-0 text-sm text-gray-800 dark:text-gray-200">
              <InlineAgentField
                :agent-id="profile.id"
                field="runtime"
                :value="normalizedRuntime"
                :editable="isBridgeProfile ? bridgeEditable : canEditAgent"
                kind="select"
                :options="isBridgeProfile ? bridgeRuntimeOptions : [{ value: 'claude', label: 'Claude' }]"
                :extra-patch="isBridgeProfile ? bridgeRuntimePatch : { model: profile.model || 'sonnet' }"
                @saved="
                  isBridgeProfile
                    ? emit('applyBridgeSaved', 'runtime', $event)
                    : emit('applyField', 'runtime', $event)
                "
              >
                <span class="min-w-0">
                  {{ runtimeLabel }}
                  <span class="ml-1 text-xs text-muted">{{ normalizedRuntime }}</span>
                </span>
              </InlineAgentField>
            </dd>
          </div>
          <div
            v-if="isBridgeProfile || profile.entrypoint"
            class="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 px-3 py-2.5"
          >
            <dt class="text-xs text-muted">Entrypoint</dt>
            <dd class="min-w-0 text-sm text-gray-800 dark:text-gray-200">
              <InlineAgentField
                :agent-id="profile.id"
                field="entrypoint"
                :value="profile.entrypoint || ''"
                :editable="bridgeEditable"
                kind="select"
                :options="bridgeEntrypointOptions"
                :extra-patch="bridgeEntrypointPatch"
                @saved="emit('applyBridgeSaved', 'entrypoint', $event)"
              >
                <span class="min-w-0 break-all font-mono">{{ profile.entrypoint || "未设置" }}</span>
              </InlineAgentField>
            </dd>
          </div>
          <div class="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 px-3 py-2.5">
            <dt class="text-xs text-muted">模型</dt>
            <dd class="min-w-0 text-sm text-gray-800 dark:text-gray-200">
              <InlineAgentField
                :agent-id="profile.id"
                field="model"
                :value="isBridgeProfile ? profile.model || '' : (profile.model || 'sonnet').toLowerCase()"
                :editable="isBridgeProfile ? bridgeEditable && !bridgeModelFixed : canEditAgent"
                kind="select"
                :options="
                  isBridgeProfile
                    ? bridgeModelOptions
                    : [
                        { value: 'sonnet', label: 'Sonnet' },
                        { value: 'opus', label: 'Opus' },
                        { value: 'haiku', label: 'Haiku' },
                      ]
                "
                :extra-patch="
                  isBridgeProfile
                    ? { runtime: normalizedRuntime, entrypoint: profile.entrypoint || '' }
                    : { runtime: normalizedRuntime }
                "
                @saved="emit('applyField', 'model', $event)"
              >
                <span class="min-w-0">
                  {{ modelLabel }}
                  <span class="ml-1 text-xs text-muted">{{ profile.model || "sonnet" }}</span>
                  <span v-if="bridgeModelFixed" class="ml-1 text-xs text-muted">entrypoint 固定</span>
                </span>
              </InlineAgentField>
            </dd>
          </div>
          <!-- P0-1：claude 权限档位（仅自己的 claude agent；full 选项保存前弹确认） -->
          <div
            v-if="canEditAgent && normalizedRuntime === 'claude'"
            class="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 px-3 py-2.5"
          >
            <dt class="text-xs text-muted">权限档位</dt>
            <dd class="min-w-0 text-sm text-gray-800 dark:text-gray-200">
              <InlineAgentField
                :agent-id="profile.id"
                field="permissionMode"
                :value="profile.permissionMode || 'whitelist'"
                :editable="canEditAgent"
                kind="select"
                :options="PERMISSION_MODE_OPTIONS"
                null-on-value="whitelist"
                confirm-on-value="full"
                confirm-message="完全放开后，该 agent 会以本机机主权限执行任意工具（含 Bash/写文件/所有 MCP），频道里任何能 @ 它的人发的消息都可能驱动它。确认开启？"
                @saved="emit('applyField', 'permissionMode', $event)"
              >
                <span class="min-w-0">{{ permissionModeLabel }}</span>
              </InlineAgentField>
            </dd>
          </div>
          <!-- P0-3：项目目录/附加目录（仅自己的 claude agent；空值清键回落专属工作区） -->
          <div
            v-if="canEditAgent && normalizedRuntime === 'claude'"
            class="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 px-3 py-2.5"
          >
            <dt class="text-xs text-muted">项目目录</dt>
            <dd class="min-w-0 text-sm text-gray-800 dark:text-gray-200">
              <InlineAgentField
                :agent-id="profile.id"
                field="projectDir"
                :value="profile.projectDir || ''"
                :editable="canEditAgent"
                null-on-value=""
                @saved="emit('applyField', 'projectDir', $event)"
              >
                <span :class="['min-w-0 break-all', !profile.projectDir && 'text-muted']">
                  {{ profile.projectDir || "专属工作区（默认）" }}
                </span>
              </InlineAgentField>
              <p class="mt-0.5 text-xs text-muted">
                本机绝对路径；agent 将在此目录工作并读取其 CLAUDE.md，路径无效时回落到专属工作区。
              </p>
            </dd>
          </div>
          <div
            v-if="canEditAgent && normalizedRuntime === 'claude'"
            class="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 px-3 py-2.5"
          >
            <dt class="text-xs text-muted">附加目录</dt>
            <dd class="min-w-0 text-sm text-gray-800 dark:text-gray-200">
              <InlineAgentField
                :agent-id="profile.id"
                field="addDirs"
                :value="(profile.addDirs || []).join(', ')"
                :editable="canEditAgent"
                :to-patch-value="parseAddDirsDraft"
                @saved="onAddDirsSaved"
              >
                <span :class="['min-w-0 break-all', !(profile.addDirs || []).length && 'text-muted']">
                  {{ (profile.addDirs || []).join(", ") || "无" }}
                </span>
              </InlineAgentField>
            </dd>
          </div>
          <div v-if="profile.computer" class="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 px-3 py-2.5">
            <dt class="text-xs text-muted">跑在</dt>
            <dd class="min-w-0">
              <button
                type="button"
                class="text-left text-sm text-blue-600 hover:underline dark:text-blue-400"
                @click="emit('goComputer')"
              >
                {{ profile.computer.name }}
                <span :class="['ml-1 text-xs', profile.computer.online ? 'text-green-500' : 'text-muted']">
                  {{ profile.computer.online ? "在线" : "离线" }}
                </span>
              </button>
            </dd>
          </div>
        </dl>
      </section>

      <section v-if="profile.createdBy || createdLabel">
        <h3 class="mb-1.5 text-xs font-medium text-muted">归属</h3>
        <dl class="divide-y divide-gray-100 rounded-md border border-gray-200 dark:divide-gray-700 dark:border-gray-700">
          <div v-if="profile.createdBy" class="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 px-3 py-2.5">
            <dt class="text-xs text-muted">创建人</dt>
            <dd class="min-w-0">
              <button
                type="button"
                class="flex items-center gap-2 text-left"
                @click="emit('openMember', profile.createdBy?.handle)"
              >
                <Avatar
                  :name="profile.createdBy.displayName || profile.createdBy.handle"
                  :src="profile.createdBy.avatarUrl || undefined"
                  size="sm"
                />
                <span class="min-w-0 text-sm text-gray-800 dark:text-gray-200">
                  {{ profile.createdBy.displayName || profile.createdBy.handle }}
                  <span class="ml-1 text-xs text-muted">@{{ profile.createdBy.handle }}</span>
                </span>
              </button>
            </dd>
          </div>
          <div v-if="createdLabel" class="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 px-3 py-2.5">
            <dt class="text-xs text-muted">创建时间</dt>
            <dd class="min-w-0 text-sm text-gray-800 dark:text-gray-200">{{ createdLabel }}</dd>
          </div>
        </dl>
      </section>
    </div>

    <div
      v-if="canEditAgent"
      class="mt-6 flex items-center justify-between gap-4 rounded-lg border border-red-200 p-4 dark:border-red-900/50"
    >
      <div>
        <p class="text-sm font-medium text-red-600 dark:text-red-400">删除此 Agent</p>
        <p class="mt-0.5 text-xs text-muted">将移除该 Agent 及其频道成员关系，历史消息保留。</p>
      </div>
      <Button variant="danger" size="sm" class="shrink-0" :disabled="deleting" @click="emit('requestDelete')">
        删除
      </Button>
    </div>
  </div>
</template>
