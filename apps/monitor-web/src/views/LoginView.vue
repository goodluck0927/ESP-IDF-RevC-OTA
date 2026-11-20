<template>
  <main class="login-page">
    <section class="login-panel" aria-labelledby="login-title">
      <div class="login-brand">
        <span class="login-emblem"><UiIcon name="leaf" :size="26" /></span>
        <div>
          <h1 id="login-title">{{ branding.siteName }}</h1>
          <p>{{ branding.tagline }}</p>
        </div>
      </div>
      <form class="login-form" @submit.prevent="submit">
        <label class="m-field">用户名<input v-model="username" class="m-input" required autocomplete="username" autofocus /></label>
        <label class="m-field">密码<input v-model="password" type="password" class="m-input" required autocomplete="current-password" /></label>
        <p v-if="error" class="m-notice warning" role="alert" aria-label="登录状态提示">{{ error }}</p>
        <button class="m-button primary" type="submit" :disabled="busy">{{ busy ? '正在登录' : '登录' }}</button>
      </form>
      <p class="login-hint">使用本机账户登录，查看环境读数并控制现场设备。</p>
    </section>
  </main>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import { signIn } from '../stores/session'
import { useBranding } from '../stores/branding'

const username = ref('')
const password = ref('')
const error = ref('')
const busy = ref(false)

const branding = useBranding()

async function submit() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await signIn(username.value, password.value)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    busy.value = false
  }
}
</script>

<style scoped>
.login-page { min-height: 100vh; display: grid; place-items: center; padding: 24px; background: radial-gradient(circle at 20% 10%, var(--app-accent-soft, #e7efe9) 0%, var(--app-background) 55%); }
.login-panel { width: min(420px, 100%); background: var(--app-surface, #fff); border: 1px solid var(--app-border); border-radius: 16px; padding: 32px; box-shadow: 0 18px 48px rgb(20 28 24 / 10%); }
.login-brand { display: flex; gap: 12px; align-items: center; margin-bottom: 24px; }
.login-emblem { display: grid; place-items: center; width: 40px; height: 44px; color: var(--app-accent); }
.login-brand h1 { font-size: 18px; font-weight: 600; margin: 0; }
.login-brand p { margin: 4px 0 0; font-size: 12px; color: var(--app-muted); }
.login-form { display: grid; gap: 16px; }
.login-form .m-input { width: 100%; }
.login-form button { width: 100%; justify-content: center; }
.login-hint { margin: 20px 0 0; color: var(--app-muted); font-size: 12px; line-height: 1.8; }
</style>
