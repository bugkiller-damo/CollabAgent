<script setup lang="ts">
import { Eye, EyeOff } from "@lucide/vue";
import { onMounted, ref } from "vue";
import { RouterLink, useRoute, useRouter } from "vue-router";
import { apiGet, apiPost } from "../api";
import PasswordStrength from "../components/PasswordStrength.vue";
import Button from "../components/ui/Button.vue";
import Card from "../components/ui/Card.vue";
import Input from "../components/ui/Input.vue";
import { validatePasswordPolicy } from "../lib/passwordPolicy";
import { useAuthStore } from "../stores/authStore";

const authStore = useAuthStore();
const router = useRouter();
const route = useRoute();

const handle = ref("");
const email = ref("");
const password = ref("");
const confirmPwd = ref("");
const showPwd = ref(false);
const error = ref("");
const loading = ref(false);

const invite = (route.query.invite as string) || "";
const inviteInfo = ref<{ serverName?: string; error?: string } | null>(null);

onMounted(() => {
  if (!invite) return;
  apiGet<{ valid: boolean; serverName: string }>(`/api/invites/${invite}`)
    .then((d) => {
      inviteInfo.value = { serverName: d.serverName };
    })
    .catch((e) => {
      inviteInfo.value = { error: e?.message || "邀请链接无效" };
    });
});

async function handleRegister() {
  error.value = "";

  if (password.value !== confirmPwd.value) {
    error.value = "两次密码不一致";
    return;
  }
  // P1-14：密码策略收敛到 lib/passwordPolicy 单点（与 server validatePassword 同源），
  // 此前三处页面各自内联（ForgotPasswordPage ≥6 漂移实锤）
  const pwErr = validatePasswordPolicy(password.value);
  if (pwErr) {
    error.value = pwErr;
    return;
  }

  loading.value = true;
  try {
    const data = await apiPost<{ token: string; user: { id: string; handle: string; displayName: string } }>(
      "/api/auth/register",
      {
        handle: handle.value,
        password: password.value,
        email: email.value,
        displayName: handle.value,
        invite: invite || undefined,
      },
    );
    localStorage.setItem("user", JSON.stringify(data.user));
    authStore.user = data.user;
    authStore.isAuthenticated = true;
    // guild 化：受邀注册 → InviteAcceptPage 幂等接邀请并落地被邀 server；
    // 普通注册 → 强制向导创建自己的服务器
    if (invite) void router.replace("/invite/" + encodeURIComponent(invite));
    else void router.replace("/onboarding/server");
  } catch (err) {
    error.value = (err as Error).message || "注册失败";
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="flex min-h-screen items-center justify-center bg-gray-50 p-4 dark:bg-gray-900">
    <Card padding="lg" class="w-full max-w-sm space-y-5">
      <div class="text-center">
        <h1 class="text-2xl font-bold text-ink">注册</h1>
      </div>

      <div
        v-if="invite && inviteInfo?.serverName"
        class="rounded-lg bg-green-50 p-3 text-center text-sm text-green-700 dark:bg-green-900/30 dark:text-green-300"
      >
        你受邀加入工作区「{{ inviteInfo.serverName }}」，注册后自动入组。
      </div>
      <div
        v-if="invite && inviteInfo?.error"
        class="rounded-lg bg-amber-50 p-3 text-center text-sm text-amber-700 dark:bg-amber-900/30 dark:text-amber-300"
      >
        {{ inviteInfo.error }}（仍可正常注册，但不会自动入组）
      </div>

      <form class="space-y-4" @submit.prevent="handleRegister">
        <div>
          <label for="register-handle" class="mb-1 block text-xs font-medium text-subtle">用户名</label>
          <Input
            id="register-handle"
            type="text"
            placeholder="2-20 位字母、数字或下划线"
            :value="handle"
            @input="handle = ($event.target as HTMLInputElement).value"
            required
            minlength="2"
            maxlength="20"
            autocomplete="username"
          />
        </div>
        <div>
          <label for="register-email" class="mb-1 block text-xs font-medium text-subtle">邮箱</label>
          <Input
            id="register-email"
            type="email"
            placeholder="用于找回密码"
            :value="email"
            @input="email = ($event.target as HTMLInputElement).value"
            required
            autocomplete="email"
          />
        </div>
        <div>
          <label for="register-password" class="mb-1 block text-xs font-medium text-subtle">密码</label>
          <div class="relative">
            <Input
              id="register-password"
              :type="showPwd ? 'text' : 'password'"
              placeholder="至少 8 位，含字母和数字"
              :value="password"
              @input="password = ($event.target as HTMLInputElement).value"
              autocomplete="new-password"
              class="pr-10"
            />
            <button
              type="button"
              :aria-label="showPwd ? '隐藏密码' : '显示密码'"
              class="absolute right-2 top-1/2 -translate-y-1/2 text-muted hover:text-gray-600 dark:hover:text-gray-200"
              @click="showPwd = !showPwd"
            >
              <EyeOff v-if="showPwd" class="h-4 w-4" />
              <Eye v-else class="h-4 w-4" />
            </button>
          </div>
          <PasswordStrength :password="password" />
        </div>
        <div>
          <label for="register-confirm" class="mb-1 block text-xs font-medium text-subtle">确认密码</label>
          <Input
            id="register-confirm"
            :type="showPwd ? 'text' : 'password'"
            placeholder="再次输入密码"
            :value="confirmPwd"
            @input="confirmPwd = ($event.target as HTMLInputElement).value"
            autocomplete="new-password"
          />
        </div>
        <Button type="submit" :loading="loading" class="w-full">注册</Button>
        <p v-if="error" class="text-center text-sm text-red-500">{{ error }}</p>
      </form>

      <p class="text-center text-sm text-muted">
        已有账号？<RouterLink to="/login" class="text-blue-500 hover:underline">登录</RouterLink>
      </p>
    </Card>
  </div>
</template>
