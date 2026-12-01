<script setup lang="ts">
import { normalizeRuntimeId } from "@collabagent/shared";
import { computed } from "vue";
import { type ComputerEntrypoint, runtimeCatalog } from "../../stores";

const EP_USABLE = new Set(["installed", "installed_unsupported"]);

const props = defineProps<{
  runtimes: Array<{ id: string; status: string; version?: string }>;
  entrypoints: ComputerEntrypoint[];
  online: boolean;
}>();

const catalog = runtimeCatalog();
const claude = computed(() => props.runtimes.find((r) => r.id === "claude"));

function labelFor(id: string): string {
  const nid = normalizeRuntimeId(id) ?? id;
  return catalog.find((c) => c.id === nid)?.label || id;
}

function chipClass(status: string): string {
  if (status === "installed")
    return "border-green-200 bg-green-50 text-green-800 dark:border-green-800 dark:bg-green-900/20 dark:text-green-300";
  if (status === "installed_unsupported")
    return "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300";
  return "border-gray-200 bg-gray-50 text-gray-500 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-400";
}

function chipHint(status: string): string {
  if (status === "installed") return "已安装";
  if (status === "installed_unsupported") return "已检测到，运行时尚未接入";
  return "未安装";
}

function entrypointHint(e: ComputerEntrypoint): string {
  if (EP_USABLE.has(e.status)) return "可用";
  if (e.errorCode) return `${e.status}：${e.errorCode}`;
  return e.status;
}

function fmtTime(v: string | number | null | undefined): string {
  if (v == null) return "—";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString();
}
</script>

<template>
  <section>
    <h3 class="mb-3 text-sm font-medium text-ink">运行时</h3>
    <div class="grid gap-2 sm:grid-cols-2 2xl:grid-cols-3">
      <div
        v-for="r in runtimes"
        :key="r.id"
        :class="['rounded-lg border px-3 py-2 text-sm', chipClass(r.status)]"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="font-medium">{{ labelFor(r.id) }}</span>
          <span class="text-[10px]">{{ chipHint(r.status) }}</span>
        </div>
        <p v-if="r.version" class="mt-0.5 truncate text-[11px] opacity-80">{{ r.version }}</p>
      </div>
    </div>
    <p v-if="online && claude?.status !== 'installed'" class="mt-3 text-xs text-amber-700 dark:text-amber-300">
      已连上计算机，但 Claude 未装，@ 不会响应。安装：
      <code class="rounded bg-black/10 px-1 dark:bg-white/10">npm install -g @anthropic-ai/claude-code</code>
    </p>
    <template v-if="entrypoints.length">
      <p class="mb-2 mt-5 text-xs font-medium text-muted">Bridge entrypoints</p>
      <div class="grid gap-2 sm:grid-cols-2 2xl:grid-cols-3">
        <div
          v-for="e in entrypoints"
          :key="e.id"
          :class="[
            'rounded-lg border px-3 py-2 text-sm',
            chipClass(EP_USABLE.has(e.status) ? 'installed' : e.status === 'not_installed' ? 'not_installed' : 'misconfigured'),
          ]"
        >
          <div class="flex items-center justify-between gap-2">
            <span class="font-medium">{{ e.label }}</span>
            <span class="text-[10px]">{{ entrypointHint(e) }}</span>
          </div>
          <p class="mt-0.5 truncate text-[11px] opacity-80">
            {{ e.framework || e.runtime || "?" }} · {{ e.id }}<template v-if="e.version"> · {{ e.version }}</template>
          </p>
          <!-- 批次 C（P1.5）：运行诊断——dispatch 最近错误（已脱敏）+ 最近恢复时间 -->
          <template v-if="e.diagnostics?.lastError || e.diagnostics?.lastOkAt">
            <p
              v-if="e.diagnostics.lastError"
              class="mt-1 break-words text-[11px] text-red-600 dark:text-red-400"
              :title="e.diagnostics.lastError.message"
            >
              {{ e.diagnostics.lastError.code || "error" }} · {{ e.diagnostics.lastError.message }} ·
              {{ fmtTime(e.diagnostics.lastError.at) }}
            </p>
            <p v-if="e.diagnostics.lastOkAt" class="mt-0.5 text-[11px] opacity-80">
              最近成功 {{ fmtTime(e.diagnostics.lastOkAt) }}
            </p>
          </template>
        </div>
      </div>
    </template>
  </section>
</template>
