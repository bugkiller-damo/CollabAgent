<script setup lang="ts">
import type { PersonChannelMembership, PersonProfile } from "@collabagent/shared";
import Avatar from "../ui/Avatar.vue";
import MemberChannelList from "./MemberChannelList.vue";

defineProps<{
  profile: PersonProfile;
  embedded: boolean;
  channelsExpanded: boolean;
  expandingChannels: boolean;
}>();

const emit = defineEmits<{
  openMember: [handle?: string | null];
  openChannel: [channel: PersonChannelMembership];
  expandChannels: [];
}>();
</script>

<template>
  <!-- 人类档案下半区：嵌入右栏时「创建的 Agent」与「所在频道」两列排布；抽屉单列 -->
  <div :class="embedded ? 'mt-5 grid items-start gap-6 xl:grid-cols-2' : ''">
    <!-- 人类档案：该用户在当前 server 创建的 agent 列表（点击跳转 agent 档案） -->
    <section v-if="profile.type === 'human' && (profile.agents?.length ?? 0) > 0" :class="embedded ? '' : 'mt-5'">
      <h3 class="mb-2 text-xs font-medium text-muted">
        创建的 Agent · {{ profile.agents!.length }}
      </h3>
      <ul class="space-y-1">
        <li v-for="a in profile.agents" :key="a.id">
          <button
            type="button"
            class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-gray-100 dark:hover:bg-gray-700"
            @click="emit('openMember', a.handle)"
          >
            <Avatar :name="a.displayName || a.handle" :src="a.avatarUrl || undefined" size="sm" />
            <span class="min-w-0 truncate text-sm text-gray-800 dark:text-gray-200">
              {{ a.displayName || a.handle }}
            </span>
            <span class="ml-auto shrink-0 text-xs text-muted">@{{ a.handle }}</span>
          </button>
        </li>
      </ul>
    </section>

    <section :class="embedded ? '' : 'mt-5'">
      <h3 class="mb-2 text-xs font-medium text-muted">所在频道</h3>
      <MemberChannelList
        :channels="profile.channels"
        :has-more="profile.channelsHasMore"
        :expanded="channelsExpanded"
        :expanding="expandingChannels"
        :capped="profile.channelsCapped"
        @open="emit('openChannel', $event)"
        @expand="emit('expandChannels')"
      />
    </section>
  </div>
</template>
