<script setup lang="ts">
import { Check, ChevronDown, X } from "@lucide/vue";
import { type Component, computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import Avatar from "../ui/Avatar.vue";

export interface SearchFilterItem {
  value: string;
  label: string;
  sublabel?: string;
  avatarName?: string;
  avatarSrc?: string;
  badge?: string;
  icon?: Component;
}

// 通用筛选 chip + popover：发送者/范围/频道/时间四个筛选共用一套交互。
// modelValue=null 表示未选（chip 只显 label）；clearable=false 的用法是
// 「全部/不限」占位项常驻（范围/时间），不显示 ×。
const props = withDefaults(
  defineProps<{
    label: string;
    items: SearchFilterItem[];
    modelValue: string | null;
    searchable?: boolean;
    searchPlaceholder?: string;
    clearable?: boolean;
    /** 占位默认值（范围"全部"/时间"不限"）：选中它不算激活态——chip 不染蓝不显 × */
    defaultValue?: string;
  }>(),
  { searchable: false, searchPlaceholder: "搜索…", clearable: true, defaultValue: undefined },
);
const emit = defineEmits<{ "update:modelValue": [value: string | null] }>();

const open = ref(false);
const query = ref("");
const selectedIdx = ref(0);
const rootRef = ref<HTMLDivElement | null>(null);
const searchRef = ref<HTMLInputElement | null>(null);

const selected = computed(() => props.items.find((i) => i.value === props.modelValue) ?? null);
// 选中占位默认值（defaultValue）视为未激活：chip 只显 label，不染蓝、不显 ×
const active = computed(() => selected.value !== null && props.modelValue !== props.defaultValue);
const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return props.items;
  return props.items.filter((i) => i.label.toLowerCase().includes(q) || (i.sublabel || "").toLowerCase().includes(q));
});
const highlight = computed(() => filtered.value[selectedIdx.value]);

// 输入收窄过滤 / 父级换 items 后，高亮下标钳回界内（同 ChannelInvitePicker）
watch(filtered, () => {
  selectedIdx.value = Math.min(Math.max(selectedIdx.value, 0), Math.max(0, filtered.value.length - 1));
});

async function toggle() {
  open.value = !open.value;
  if (open.value) {
    query.value = "";
    selectedIdx.value = 0;
    await nextTick();
    searchRef.value?.focus();
  }
}
function close() {
  open.value = false;
}
function pick(item: SearchFilterItem) {
  emit("update:modelValue", item.value);
  close();
}
function clear(e: MouseEvent) {
  e.stopPropagation();
  emit("update:modelValue", null);
}
function onDocDown(e: MouseEvent) {
  const t = e.target as HTMLElement | null;
  if (t && rootRef.value?.contains(t)) return;
  close();
}
onMounted(() => document.addEventListener("mousedown", onDocDown));
onBeforeUnmount(() => document.removeEventListener("mousedown", onDocDown));

function onKeydown(e: KeyboardEvent) {
  if (e.key === "ArrowDown") {
    e.preventDefault();
    if (filtered.value.length > 0) selectedIdx.value = Math.min(selectedIdx.value + 1, filtered.value.length - 1);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    if (filtered.value.length > 0) selectedIdx.value = Math.max(selectedIdx.value - 1, 0);
  } else if (e.key === "Enter") {
    if (open.value && highlight.value) {
      e.preventDefault();
      pick(highlight.value);
    }
  } else if (e.key === "Escape") {
    close();
  }
}
</script>

<template>
  <div ref="rootRef" class="relative">
    <button
      type="button"
      class="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs transition-colors"
      :class="
        active
          ? 'border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
          : 'border-gray-200 text-muted hover:border-gray-300 hover:text-ink dark:border-gray-600 dark:hover:border-gray-500'
      "
      @click="toggle"
      @keydown="onKeydown"
    >
      <span>{{ active ? `${label}: ${selected!.label}` : label }}</span>
      <span
        v-if="active && clearable"
        role="button"
        class="ml-0.5 rounded-full p-0.5 hover:bg-blue-100 dark:hover:bg-blue-800"
        aria-label="清除"
        @click="clear"
        @keydown.stop
      >
        <X class="h-3 w-3" />
      </span>
      <ChevronDown class="h-3 w-3 opacity-60" />
    </button>

    <div
      v-if="open"
      class="absolute left-0 z-30 mt-1 max-h-72 min-w-56 overflow-y-auto rounded-md border border-gray-200 bg-white shadow-lg dark:border-gray-600 dark:bg-gray-800"
      @keydown="onKeydown"
    >
      <div
        v-if="searchable"
        class="sticky top-0 border-b border-gray-100 bg-white p-1.5 dark:border-gray-700 dark:bg-gray-800"
      >
        <input
          ref="searchRef"
          v-model="query"
          type="text"
          :placeholder="searchPlaceholder"
          class="w-full rounded-md border border-gray-200 bg-white px-2 py-1 text-xs text-ink placeholder-gray-400 focus:border-blue-500 focus:outline-none dark:border-gray-600 dark:bg-gray-700 dark:text-white"
        />
      </div>
      <button
        v-for="(item, i) in filtered"
        :key="item.value"
        type="button"
        class="flex w-full items-center gap-2 px-2 py-1.5 text-left"
        :class="i === selectedIdx ? 'bg-blue-50 dark:bg-blue-900/30' : 'hover:bg-gray-100 dark:hover:bg-gray-700'"
        @mousedown.prevent="pick(item)"
        @mouseenter="selectedIdx = i"
      >
        <component :is="item.icon" v-if="item.icon" class="h-3.5 w-3.5 shrink-0 text-muted" />
        <Avatar v-else-if="item.avatarName" :name="item.avatarName" :src="item.avatarSrc" size="sm" />
        <div class="min-w-0 flex-1">
          <div class="truncate text-sm text-gray-800 dark:text-gray-200">{{ item.label }}</div>
          <div v-if="item.sublabel" class="truncate text-xs text-muted">{{ item.sublabel }}</div>
        </div>
        <span
          v-if="item.badge"
          class="shrink-0 rounded px-1 py-0.5 text-[10px]"
          :class="
            item.badge === 'Agent'
              ? 'bg-amber-100 text-amber-700 dark:bg-amber-900 dark:text-amber-300'
              : 'bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-300'
          "
        >
          {{ item.badge }}
        </span>
        <Check v-if="item.value === modelValue" class="h-3.5 w-3.5 shrink-0 text-blue-600 dark:text-blue-400" />
      </button>
      <p v-if="filtered.length === 0" class="px-2 py-3 text-center text-xs text-muted">没有匹配项</p>
    </div>
  </div>
</template>
