<script setup lang="ts">
import Button from "../ui/Button.vue";
import ConnectCommands from "./ConnectCommands.vue";

// 「接入」面板：说明段落 + ConnectCommands / 生成按钮 + 非 owner 提示。
// 列表空态卡 / 接入弹窗 / 详情页接入卡三处共用；generate 上交父级（各自决定 serverId）
withDefaults(
  defineProps<{
    /** server=把机器接入该 server（列表/弹窗）；computer=为该机所在 server 生成新命令（详情页） */
    variant: "server" | "computer";
    serverName: string;
    /** 令牌签发是 owner-only：false 时只显示提示，不渲染命令/按钮 */
    canAttach: boolean;
    setupCommand: string;
    startCommand: string;
    /** ⓪ 安装命令（DAEMON_INSTALL_CMD 下发；空 = 隐藏该步） */
    installCommand?: string;
    /** true = setup 行已含真实令牌；false = 占位模板 */
    tokenReady: boolean;
    generating?: boolean;
  }>(),
  {
    installCommand: "",
    generating: false,
  },
);

const emit = defineEmits<{
  generate: [];
}>();
</script>

<template>
  <div class="space-y-3">
    <p v-if="variant === 'server'" class="text-sm text-gray-600 dark:text-gray-300">
      在要接入「{{ serverName }}」的电脑上先登记再启动——一条
      <code class="rounded bg-black/10 px-1 dark:bg-white/10">slock computer setup</code> 落盘凭据，之后只需
      <code class="rounded bg-black/10 px-1 dark:bg-white/10">start / restart</code>。一台机器一条 daemon
      进程，同时只服务一个 server。
    </p>
    <p v-else class="text-sm text-gray-600 dark:text-gray-300">
      为「{{ serverName }}」生成新的连接命令——可在本机或其他电脑上执行，每台机器一条 daemon 进程。
    </p>
    <template v-if="canAttach">
      <ConnectCommands
        v-if="setupCommand"
        :setup-command="setupCommand"
        :start-command="startCommand"
        :install-command="installCommand"
        :token-ready="tokenReady"
        :generating="generating"
        @generate="emit('generate')"
      />
      <Button v-else size="sm" :loading="generating" @click="emit('generate')">生成连接命令</Button>
    </template>
    <p v-else class="text-xs text-muted">只有本 server 的所有者可以接入计算机。</p>
  </div>
</template>
