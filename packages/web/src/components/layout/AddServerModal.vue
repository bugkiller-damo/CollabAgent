<script setup lang="ts">
import { Check } from "@lucide/vue";
import { ref, watch } from "vue";
import { useRouter } from "vue-router";
import { channelPath } from "../../lib/nav";
import { useChannelStore, useServerStore, useUiStore } from "../../stores";
import Button from "../ui/Button.vue";
import Input from "../ui/Input.vue";
import Modal from "../ui/Modal.vue";

const props = defineProps<{
  open: boolean;
  initialMode: "create" | "join";
}>();

const emit = defineEmits<{
  close: [];
}>();

const serverStore = useServerStore();
const channelStore = useChannelStore();
const uiStore = useUiStore();
const router = useRouter();

const addMode = ref<"create" | "join">("create");
const serverName = ref("");
const inviteInput = ref("");
const addBusy = ref(false);
const addError = ref("");

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) return;
    addMode.value = props.initialMode;
    serverName.value = "";
    inviteInput.value = "";
    addError.value = "";
  },
);

/** 邀请输入兼容整链接（/invite/<token>、?invite=<token>）与裸 token */
function extractToken(input: string): string {
  const s = input.trim();
  if (!s) return "";
  try {
    const u = new URL(s, window.location.origin);
    const m = /\/invite\/([^/?#]+)/.exec(u.pathname);
    if (m) return decodeURIComponent(m[1]);
    const q = u.searchParams.get("invite");
    if (q) return q;
  } catch {
    /* 非 URL → 裸 token */
  }
  return s;
}

async function submitAdd() {
  addError.value = "";
  if (addMode.value === "create") {
    const name = serverName.value.trim();
    if (!name) {
      addError.value = "请输入服务器名称";
      return;
    }
    addBusy.value = true;
    try {
      const org = await serverStore.createServer(name);
      serverStore.setActive(org.id);
      emit("close");
      uiStore.closeMobileDrawer();
      const ch = await channelStore.resolveLandingChannel(org.id);
      void router.push(channelPath(org.id, ch));
    } catch (e: unknown) {
      addError.value = (e as { message?: string })?.message || "创建失败";
    } finally {
      addBusy.value = false;
    }
    return;
  }
  const token = extractToken(inviteInput.value);
  if (!token) {
    addError.value = "请输入邀请链接或邀请码";
    return;
  }
  addBusy.value = true;
  try {
    const r = await serverStore.acceptInvite(token);
    serverStore.setActive(r.serverId);
    emit("close");
    uiStore.closeMobileDrawer();
    const ch = await channelStore.resolveLandingChannel(r.serverId);
    void router.push(channelPath(r.serverId, ch));
  } catch (e: unknown) {
    addError.value = (e as { message?: string })?.message || "加入失败";
  } finally {
    addBusy.value = false;
  }
}
</script>

<template>
  <Modal :open="open" width-class="max-w-sm" :label="addMode === 'create' ? '创建服务器' : '加入服务器'" @close="emit('close')">
    <div class="mb-3 flex items-center justify-between">
      <div class="flex gap-1 rounded-lg bg-gray-100 p-1 dark:bg-gray-700">
        <button
          type="button"
          :class="[
            'rounded-md px-3 py-1 text-sm',
            addMode === 'create'
              ? 'bg-white font-medium text-gray-900 shadow-sm dark:bg-gray-600 dark:text-white'
              : 'text-gray-500 dark:text-gray-300',
          ]"
          @click="addMode = 'create'"
        >
          创建服务器
        </button>
        <button
          type="button"
          :class="[
            'rounded-md px-3 py-1 text-sm',
            addMode === 'join'
              ? 'bg-white font-medium text-gray-900 shadow-sm dark:bg-gray-600 dark:text-white'
              : 'text-gray-500 dark:text-gray-300',
          ]"
          @click="addMode = 'join'"
        >
          加入服务器
        </button>
      </div>
    </div>

    <div v-if="addMode === 'create'" class="space-y-2.5">
      <p class="text-xs text-muted">为你的团队创建一个服务器，频道和成员都在其中。</p>
      <Input
        type="text"
        maxlength="100"
        placeholder="服务器名称"
        :value="serverName"
        @input="serverName = ($event.target as HTMLInputElement).value"
        @keydown.enter="submitAdd"
      />
    </div>
    <div v-else class="space-y-2.5">
      <p class="text-xs text-muted">粘贴邀请链接或邀请码，加入别人的服务器。</p>
      <Input
        type="text"
        placeholder="https://…/invite/xxxx 或邀请码"
        :value="inviteInput"
        @input="inviteInput = ($event.target as HTMLInputElement).value"
        @keydown.enter="submitAdd"
      />
    </div>

    <p v-if="addError" class="mt-2 text-xs text-red-500">{{ addError }}</p>

    <div class="mt-4 flex justify-end gap-2">
      <Button variant="secondary" size="sm" @click="emit('close')">取消</Button>
      <Button size="sm" :loading="addBusy" @click="submitAdd">
        <Check v-if="!addBusy" class="mr-1 h-4 w-4" />
        {{ addMode === "create" ? "创建" : "加入" }}
      </Button>
    </div>
  </Modal>
</template>
