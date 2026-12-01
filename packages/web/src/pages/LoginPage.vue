<script setup lang="ts">
import { computed, ref } from "vue";
import { RouterLink, useRoute, useRouter } from "vue-router";
import Button from "../components/ui/Button.vue";
import Card from "../components/ui/Card.vue";
import Input from "../components/ui/Input.vue";
import { useAuthStore } from "../stores/authStore";

const authStore = useAuthStore();
const route = useRoute();
const router = useRouter();

const sessionExpired = computed(() => route.query.expired === "1");
const login = ref("");
const password = ref("");
const rememberMe = ref(false);
const error = ref("");
const loading = ref(false);

/**
 * dev 后门按钮门禁（P0-4）：生产构建下按钮不渲染。
 * 注意必须经 setup 绑定使用（模板表达式不允许 import.meta），
 * 产物中残留的是不可达死代码（esbuild 不做跨闭包常量折叠），行为上已完全移除。
 */
const isDev = import.meta.env.DEV;

async function handleLogin() {
  error.value = "";
  loading.value = true;
  try {
    await authStore.login(login.value, password.value, rememberMe.value);
    router.push("/channels/general");
  } catch (err: any) {
    error.value = err.message || "登录失败";
  } finally {
    loading.value = false;
  }
}

function handleDevBypass() {
  fetch("/api/auth/login", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ handle: "dev", password: "dev", remember: true }),
  })
    .then((r) => r.json())
    .then((d) => {
      if (d.user) {
        localStorage.setItem("user", JSON.stringify(d.user));
        authStore.user = d.user as any;
        authStore.isAuthenticated = true;
        router.push("/channels/general");
      }
    })
    .catch(() => {});
}
</script>

<template>
  <div class="flex min-h-screen items-center justify-center bg-gray-50 p-4 dark:bg-gray-900">
    <Card padding="lg" class="w-full max-w-sm space-y-5">
      <div class="text-center">
        <div class="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-lg bg-blue-600 text-white">
          <span class="font-bold">C</span>
        </div>
        <h1 class="text-2xl font-bold text-ink">CollabAgent</h1>
        <p class="mt-1 text-sm text-muted">登录到工作区</p>
      </div>

      <div
        v-if="sessionExpired"
        class="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-center text-sm text-amber-800 dark:border-amber-700/60 dark:bg-amber-950/50 dark:text-amber-300"
      >
        登录会话已失效，请重新登录
      </div>

      <form class="space-y-4" @submit.prevent="handleLogin">
        <div>
          <label for="login-account" class="mb-1 block text-xs font-medium text-subtle">用户名或邮箱</label>
          <Input
            id="login-account"
            type="text"
            placeholder="请输入用户名或邮箱"
            :value="login"
            @input="login = ($event.target as HTMLInputElement).value"
            autocomplete="username"
          />
        </div>
        <div>
          <label for="login-password" class="mb-1 block text-xs font-medium text-subtle">密码</label>
          <Input
            id="login-password"
            type="password"
            placeholder="请输入密码"
            :value="password"
            @input="password = ($event.target as HTMLInputElement).value"
            autocomplete="current-password"
          />
        </div>
        <label class="flex items-center gap-2 text-sm text-subtle">
          <input
            type="checkbox"
            :checked="rememberMe"
            @change="rememberMe = ($event.target as HTMLInputElement).checked"
            class="rounded border-gray-300 text-blue-600 focus-visible:ring-blue-500 dark:border-gray-600"
          />
          记住我（30 天免登录）
        </label>
        <Button type="submit" :loading="loading" class="w-full">登录</Button>
        <p v-if="error" class="text-center text-sm text-red-500">{{ error }}</p>
      </form>

      <p class="text-center text-sm text-muted">
        <RouterLink to="/forgot-password" class="text-blue-500 hover:underline">忘记密码</RouterLink>
        <span class="mx-2">·</span>
        <RouterLink to="/register" class="text-blue-500 hover:underline">注册</RouterLink>
      </p>

      <Button v-if="isDev" type="button" variant="secondary" class="w-full" @click="handleDevBypass">
        开发模式：跳过登录
      </Button>
    </Card>
  </div>
</template>
