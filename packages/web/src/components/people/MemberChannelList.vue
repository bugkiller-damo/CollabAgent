<script setup lang="ts">
import type { PersonChannelMembership } from "@collabagent/shared";
import { Crown } from "@lucide/vue";
import { computed } from "vue";

// Agent「频道」tab 与人类「所在频道」共用的成员频道列表：分组 + 徽章 + 展开全部
const props = withDefaults(
  defineProps<{
    channels: PersonChannelMembership[];
    /** 服务端截断（预览态）：可点「查看全部」拉全量 */
    hasMore?: boolean;
    /** 已拉过全量（不再显示「查看全部」） */
    expanded?: boolean;
    expanding?: boolean;
    /** 全量仍被截断（>200）：提示「已显示前 200 个」 */
    capped?: boolean;
    /** 宽布局（嵌入右栏）时频道条目改多列网格；抽屉等窄栏保持单列 */
    columns?: boolean;
  }>(),
  {
    hasMore: false,
    expanded: false,
    expanding: false,
    capped: false,
    columns: false,
  },
);

const emit = defineEmits<{
  open: [c: PersonChannelMembership];
  expand: [];
}>();

const CHANNEL_KIND_ORDER: Array<PersonChannelMembership["type"]> = ["public", "private", "dm"];
const CHANNEL_KIND_LABEL: Record<string, string> = {
  public: "公开频道",
  private: "私有频道",
  dm: "私信",
};

const channelsByKind = computed(() => {
  const groups: { type: string; label: string; items: PersonChannelMembership[] }[] = [];
  for (const t of CHANNEL_KIND_ORDER) {
    const items = props.channels.filter((c) => (c.type || "public") === t);
    if (items.length) groups.push({ type: t || "public", label: CHANNEL_KIND_LABEL[t || "public"], items });
  }
  return groups;
});

function membershipTitle(c: PersonChannelMembership): string {
  if (c.type === "dm") return c.peerHandle ? `@${c.peerHandle}` : "私信";
  return `#${c.name}`;
}

function membershipKindBadge(c: PersonChannelMembership): { text: string; cls: string } {
  if (c.type === "private")
    return { text: "私有", cls: "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300" };
  if (c.type === "dm") return { text: "私信", cls: "bg-gray-200 text-gray-600 dark:bg-gray-700 dark:text-gray-300" };
  return { text: "公开", cls: "bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300" };
}
</script>

<template>
  <div class="space-y-4">
    <p v-if="channels.length === 0" class="text-sm text-muted">暂无可见频道或私信</p>
    <div v-for="g in channelsByKind" :key="g.type">
      <h4 class="mb-1.5 text-xs font-medium text-muted">{{ g.label }} · {{ g.items.length }}</h4>
      <ul :class="columns ? 'grid gap-1 lg:grid-cols-2 2xl:grid-cols-3' : 'space-y-1'">
        <li v-for="c in g.items" :key="c.id">
          <button
            type="button"
            class="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-gray-100 dark:hover:bg-gray-700"
            @click="emit('open', c)"
          >
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5">
                <span class="truncate text-sm text-gray-800 dark:text-gray-200">{{ membershipTitle(c) }}</span>
                <span :class="['shrink-0 rounded px-1 py-px text-[10px]', membershipKindBadge(c).cls]">
                  {{ membershipKindBadge(c).text }}
                </span>
                <span v-if="c.isManager" class="shrink-0 text-[10px] text-amber-600">
                  <Crown class="mr-0.5 inline h-3 w-3" aria-hidden="true" /> 经理
                </span>
              </div>
              <p v-if="c.description?.trim()" class="mt-0.5 line-clamp-2 text-xs text-muted">
                {{ c.description }}
              </p>
              <p v-else-if="c.type === 'dm'" class="mt-0.5 text-xs text-muted">一对一私信</p>
            </div>
          </button>
        </li>
      </ul>
    </div>
    <button
      v-if="hasMore && !expanded"
      type="button"
      class="text-xs text-blue-600 hover:underline dark:text-blue-400"
      :disabled="expanding"
      @click="emit('expand')"
    >
      {{ expanding ? "加载中…" : "查看全部" }}
    </button>
    <p v-else-if="capped" class="text-xs text-muted">已显示前 200 个</p>
  </div>
</template>
