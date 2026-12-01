<script setup lang="ts">
import { Check, X } from "@lucide/vue";
import { computed, ref, watch } from "vue";
import { apiClient, apiGet, apiPost } from "../../api";
import { copyText } from "../../lib/clipboard";
import { toast } from "../../stores/toastStore";
import Button from "../ui/Button.vue";
import IconButton from "../ui/IconButton.vue";
import Input from "../ui/Input.vue";
import Modal from "../ui/Modal.vue";

interface Invite {
  token: string;
  role: string;
  max_uses: number | null;
  uses: number;
  expires_at: string | null;
  revoked_at: string | null;
}

const props = defineProps<{
  open: boolean;
  serverId: string | null;
  serverName: string;
  isServerOwner: boolean;
}>();

const emit = defineEmits<{
  close: [];
  memberAdded: [];
}>();

const invites = ref<Invite[]>([]);
const addHandle = ref("");
const addBusy = ref(false);
const inviteBusy = ref(false);
const copiedToken = ref("");

const activeInvites = computed(() => invites.value.filter((i) => !i.revoked_at));

function loadInvites() {
  if (!props.isServerOwner || !props.serverId) {
    invites.value = [];
    return;
  }
  apiGet<{ invites: Invite[] }>(`/api/orgs/${props.serverId}/invites`)
    .then((d) => {
      invites.value = d.invites || [];
    })
    .catch(() => {
      invites.value = [];
    });
}

watch(
  () => [props.open, props.serverId, props.isServerOwner] as const,
  ([isOpen]) => {
    if (isOpen) loadInvites();
  },
  { immediate: true },
);

async function addMember() {
  const sid = props.serverId;
  const handle = addHandle.value.trim().replace(/^@/, "");
  if (!sid || !handle || addBusy.value) return;
  addBusy.value = true;
  try {
    await apiPost(`/api/orgs/${sid}/members`, { handle });
    addHandle.value = "";
    toast.success(`已添加 @${handle}`);
    emit("memberAdded");
  } catch (e: unknown) {
    toast.error((e as { message?: string })?.message || "添加失败");
  } finally {
    addBusy.value = false;
  }
}

async function createInvite() {
  const sid = props.serverId;
  if (!sid || inviteBusy.value) return;
  inviteBusy.value = true;
  try {
    await apiPost(`/api/orgs/${sid}/invites`, { expiresInDays: 7 });
    loadInvites();
  } catch (e: unknown) {
    toast.error((e as { message?: string })?.message || "生成失败");
  } finally {
    inviteBusy.value = false;
  }
}

function inviteUrl(token: string) {
  return `${window.location.origin}/register?invite=${token}`;
}

function expiryLabel(inv: Invite): string {
  return inv.expires_at ? `${inv.expires_at.slice(0, 10)} 到期` : "永不过期";
}

async function copyInvite(token: string) {
  try {
    await copyText(inviteUrl(token));
    copiedToken.value = token;
    setTimeout(() => {
      copiedToken.value = "";
    }, 2000);
  } catch {
    toast.error("复制失败");
  }
}

async function revokeInvite(token: string) {
  const sid = props.serverId;
  if (!sid) return;
  try {
    await apiClient(`/api/orgs/${sid}/invites/${token}`, { method: "DELETE" });
    loadInvites();
  } catch (e: unknown) {
    toast.error((e as { message?: string })?.message || "吊销失败");
  }
}
</script>

<template>
  <!-- owner 邀请面板：handle 直拉 + 邀请链接 CRUD -->
  <Modal :open="open" width-class="max-w-lg" label="邀请成员" @close="emit('close')">
    <h3 class="text-base font-semibold text-ink">邀请成员</h3>
    <p class="mt-1 text-sm text-muted">把同事加入「{{ serverName }}」</p>

    <div class="mt-4">
      <h4 class="text-sm font-medium text-ink">通过 handle 添加</h4>
      <p class="mt-0.5 text-xs text-muted">对方已注册时，直接输入其 @handle</p>
      <div class="mt-2 flex items-center gap-2">
        <Input
          :value="addHandle"
          placeholder="@handle"
          @input="addHandle = ($event.target as HTMLInputElement).value"
          @keydown.enter="addMember"
        />
        <Button size="sm" class="shrink-0" :loading="addBusy" :disabled="!addHandle.trim()" @click="addMember">
          添加
        </Button>
      </div>
    </div>

    <div class="my-4 border-t border-line" />

    <div>
      <div class="flex items-start justify-between gap-2">
        <div>
          <h4 class="text-sm font-medium text-ink">邀请链接</h4>
          <p class="mt-0.5 text-xs text-muted">链接 7 天内有效，适合尚未注册的同事</p>
        </div>
        <Button size="sm" variant="secondary" class="shrink-0" :loading="inviteBusy" @click="createInvite">
          生成新链接
        </Button>
      </div>
      <div class="mt-3 space-y-2">
        <div v-for="inv in activeInvites" :key="inv.token" class="rounded-md border border-line p-2.5">
          <code class="block truncate font-mono text-xs text-subtle">{{ inviteUrl(inv.token) }}</code>
          <div class="mt-1.5 flex items-center justify-between gap-2">
            <span class="text-[11px] text-muted">
              已使用 {{ inv.uses }}{{ inv.max_uses != null ? "/" + inv.max_uses : "" }} 次 · {{ expiryLabel(inv) }}
            </span>
            <span class="flex shrink-0 items-center gap-1">
              <Button size="sm" variant="secondary" @click="copyInvite(inv.token)">
                <template v-if="copiedToken === inv.token"><Check class="mr-1 h-3 w-3" />已复制</template>
                <template v-else>复制</template>
              </Button>
              <IconButton
                label="吊销链接"
                tooltip="吊销"
                class="hover:text-red-600 dark:hover:text-red-400"
                @click="revokeInvite(inv.token)"
              >
                <X class="h-3.5 w-3.5" />
              </IconButton>
            </span>
          </div>
        </div>
        <p v-if="activeInvites.length === 0" class="text-xs text-muted">还没有有效的邀请链接</p>
      </div>
    </div>

    <div class="mt-5 flex justify-end">
      <Button variant="ghost" @click="emit('close')">完成</Button>
    </div>
  </Modal>
</template>
