<script setup lang="ts">
import { ChevronLeft } from "@lucide/vue";
import { Comment, type Slot, useSlots, type VNode } from "vue";
import { RouterLink } from "vue-router";
import Breadcrumb from "../ui/Breadcrumb.vue";

interface BreadcrumbItem {
  label: string;
  to?: string;
}

const props = withDefaults(
  defineProps<{
    title: string;
    subtitle?: string;
    breadcrumb?: BreadcrumbItem[];
    backTo?: string;
    className?: string;
  }>(),
  {
    className: "",
  },
);

const slots = useSlots();

// 移动端标题由全局 app bar 承担，本组件退化为工具条：backTo / leading / 默认槽
// 全无内容时整条收起（hidden lg:flex），避免页面上方多出一条空白边框
// 槽「存在」≠「有内容」（如 <Button v-if="isOwner">）：在 render 内检查是否只渲染出注释节点
function slotHasContent(slot: Slot | undefined): boolean {
  return !!slot?.().some((v: VNode) => v.type !== Comment);
}
function mobileEmpty(): boolean {
  return !props.backTo && !slotHasContent(slots.leading) && !slotHasContent(slots.default);
}
</script>

<template>
  <div
    :class="[
      'flex min-h-12 items-center border-b border-line bg-white px-4 py-2 dark:bg-gray-800',
      mobileEmpty() && 'hidden lg:flex',
      className,
    ]"
  >
    <div class="flex min-w-0 shrink-0 items-center gap-2 lg:max-w-[50%]">
      <RouterLink
        v-if="backTo"
        :to="backTo"
        class="mr-1 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-white"
        aria-label="返回"
      >
        <ChevronLeft class="h-5 w-5" />
      </RouterLink>
      <div v-if="$slots.leading" class="shrink-0"><slot name="leading" /></div>
      <!-- 标题区仅桌面渲染（移动端由全局 app bar 显示）；有面包屑时代替 h2 标题 -->
      <div class="hidden min-w-0 lg:block">
        <div v-if="breadcrumb && breadcrumb.length > 0" class="flex items-center gap-2">
          <Breadcrumb :items="breadcrumb" />
          <span
            v-if="subtitle"
            class="max-w-[10rem] truncate text-xs text-muted sm:max-w-xs md:max-w-sm"
            :title="subtitle"
          >
            {{ subtitle }}
          </span>
        </div>
        <div v-else class="flex items-center gap-2">
          <h2 class="min-w-0 truncate text-base font-semibold text-ink" :title="title">{{ title }}</h2>
          <span
            v-if="subtitle"
            class="max-w-[10rem] truncate text-xs text-muted sm:max-w-xs md:max-w-sm"
            :title="subtitle"
          >
            {{ subtitle }}
          </span>
        </div>
      </div>
    </div>
    <div v-if="$slots.default" class="flex min-w-0 flex-1 flex-wrap items-center gap-2 sm:justify-end">
      <slot />
    </div>
  </div>
</template>
