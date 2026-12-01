<script setup lang="ts">
import type { PersonStats } from "@collabagent/shared";
import { computed } from "vue";

const props = defineProps<{
  stats: PersonStats | null;
}>();

const showStats = computed(() => {
  const s = props.stats;
  if (!s) return false;
  return (
    s.messages > 0 || s.tasksOpen > 0 || s.tasksDone > 0 || typeof s.costUsd === "number" || (s.unmeteredTurns ?? 0) > 0
  );
});
</script>

<template>
  <section v-if="showStats" class="mt-5">
    <h3 class="mb-2 text-xs font-medium text-muted">近 7 天</h3>
    <div class="grid grid-cols-2 gap-2 sm:grid-cols-4">
      <div class="rounded-lg bg-raised px-3 py-2">
        <p class="text-lg font-semibold tabular-nums text-ink">{{ stats?.messages ?? 0 }}</p>
        <p class="text-[11px] text-muted">消息</p>
      </div>
      <div class="rounded-lg bg-raised px-3 py-2">
        <p class="text-lg font-semibold tabular-nums text-ink">{{ stats?.tasksOpen ?? 0 }}</p>
        <p class="text-[11px] text-muted">进行中任务</p>
      </div>
      <div class="rounded-lg bg-raised px-3 py-2">
        <p class="text-lg font-semibold tabular-nums text-ink">{{ stats?.tasksDone ?? 0 }}</p>
        <p class="text-[11px] text-muted">已完成任务</p>
      </div>
      <div v-if="typeof stats?.costUsd === 'number'" class="rounded-lg bg-raised px-3 py-2">
        <p class="text-lg font-semibold tabular-nums text-ink">${{ stats.costUsd.toFixed(2) }}</p>
        <p class="text-[11px] text-muted">花费</p>
      </div>
    </div>
    <!-- §14.2：USD 未计量不等于免费——明示 token 用量而非 $0 -->
    <p
      v-if="(stats?.unmeteredTurns ?? 0) > 0"
      class="mt-2 text-xs text-amber-700 dark:text-amber-300"
      :title="`${stats?.unmeteredTurns} 个回合无 USD 计量`"
    >
      {{ stats?.totalTokens ? `${stats.totalTokens.toLocaleString()} tokens · ` : "" }}USD 未计量
    </p>
  </section>
</template>
