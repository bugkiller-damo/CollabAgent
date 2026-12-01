<script setup lang="ts">
defineProps<{
  label: string;
}>();
</script>

<template>
  <div class="my-2 flex items-center gap-3 select-none" role="separator" :aria-label="label">
    <div class="h-px flex-1 bg-gray-200 dark:bg-gray-700/80" />
    <span class="rounded-full border border-line bg-surface px-3 py-0.5 text-xs font-medium text-muted">
      {{ label }}
    </span>
    <div class="h-px flex-1 bg-gray-200 dark:bg-gray-700/80" />
  </div>
</template>
