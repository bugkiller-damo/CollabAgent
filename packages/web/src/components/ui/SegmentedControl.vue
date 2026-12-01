<script setup lang="ts">
// 统一的分段切换控件（替代各页手写 toggle 组）：全部/未读、看板/列表、人类/Agent 等
withDefaults(
  defineProps<{
    modelValue: string;
    options: { value: string; label: string; count?: number }[];
    size?: "sm" | "md";
    /** 撑满父容器：根节点 flex w-full、按钮均分 */
    block?: boolean;
  }>(),
  {
    size: "md",
    block: false,
  },
);

const emit = defineEmits<{
  "update:modelValue": [value: string];
}>();

const SIZE_CLASS: Record<string, string> = {
  sm: "px-2 py-0.5",
  md: "px-2.5 py-1",
};
</script>

<template>
  <div role="tablist" :class="['gap-0.5 rounded-md bg-raised p-0.5', block ? 'flex w-full' : 'inline-flex']">
    <button
      v-for="opt in options"
      :key="opt.value"
      type="button"
      role="tab"
      :aria-selected="modelValue === opt.value"
      :class="[
        'rounded text-xs font-medium transition-colors',
        SIZE_CLASS[size] || SIZE_CLASS.md,
        block && 'flex-1',
        modelValue === opt.value ? 'bg-white text-ink shadow-sm dark:bg-gray-700' : 'text-muted hover:text-ink',
      ]"
      @click="emit('update:modelValue', opt.value)"
    >
      {{ opt.label }}
      <span v-if="typeof opt.count === 'number'" class="ml-1 tabular-nums opacity-70">{{ opt.count }}</span>
    </button>
  </div>
</template>
