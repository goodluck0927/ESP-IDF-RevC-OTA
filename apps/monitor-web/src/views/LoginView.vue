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
        <template v-if="step === 'password'">
          <label class="m-field">用户名<input v-model="username" class="m-input" required autocomplete="username" autofocus /></label>
          <label class="m-field">密码<input v-model="password" type="password" class="m-input" required autocomplete="current-password" /></label>
        </template>
        <template v-else>
          <p class="login-step-note">{{ session.twoFactorMessage || '请输入动态验证码完成登录。' }}</p>
          <label class="m-field">
            {{ recoveryMode ? '恢复码' : '动态验证码' }}
            <input
              v-model="code"
              class="m-input"
              required
              :inputmode="recoveryMode ? 'text' : 'numeric'"
              :autocomplete="recoveryMode ? 'one-time-code' : 'one-time-code'"
              :maxlength="recoveryMode ? 24 : 8"
              autofocus
            />
          </label>
          <button type="button" class="m-button ghost login-link" @click="toggleMode">
            {{ recoveryMode ? '改用动态验证码' : '使用恢复码登录' }}
          </button>
        </template>
        <p v-if="error" class="m-notice warning" role="alert" aria-label="登录状态提示">{{ error }}</p>
        <p v-else-if="notice" class="m-notice" role="status" aria-live="polite">{{ notice }}</p>
        <button class="m-button primary" type="submit" :disabled="busy">
          {{ busy ? '正在登录' : step === 'password' ? '登录' : '完成登录' }}
        </button>
        <button v-if="step === 'code'" type="button" class="m-button ghost login-link" @click="backToPassword">
          返回密码登录
        </button>
      </form>
      <p class="login-hint">使用本机账户登录，查看环境读数并控制现场设备。</p>
    </section>
  </main>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import { session, signIn, verifyTwoFactor } from '../stores/session'
import { useBranding } from '../stores/branding'

const username = ref('')
const password = ref('')
const code = ref('')
const step = ref('password')
const recoveryMode = ref(false)
const error = ref('')
const notice = ref('')
const busy = ref(false)

const branding = useBranding()

function toggleMode() {
  recoveryMode.value = !recoveryMode.value
  code.value = ''
  error.value = ''
}

function backToPassword() {
  step.value = 'password'
  recoveryMode.value = false
  code.value = ''
  error.value = ''
  notice.value = ''
}

async function submit() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    if (step.value === 'password') {
      const result = await signIn(username.value, password.value)
      if (result?.twoFactorRequired) {
        // 口令已通过，进入动态码校验步骤；挑战 Cookie 由服务端保存。
        step.value = 'code'
        notice.value = '口令校验通过，请继续输入动态验证码。'
        return
      }
      return
    }
    await verifyTwoFactor(code.value.trim())
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    busy.value = false
  }
}
</script>

<style>
.login-page { min-height: 100vh; display: grid; place-items: center; padding: 24px; background: radial-gradient(circle at 20% 10%, var(--app-accent-soft, #e7efe9) 0%, var(--app-background) 55%); }
.login-page { min-height: 100dvh; padding: max(24px, env(safe-area-inset-top)) max(24px, env(safe-area-inset-right)) max(24px, env(safe-area-inset-bottom)) max(24px, env(safe-area-inset-left)); }
.login-panel { width: min(420px, 100%); background: var(--app-surface); border: 1px solid var(--app-border); border-radius: var(--radius-xl); padding: 32px; box-shadow: var(--shadow-dialog); }
.login-brand { display: flex; gap: 12px; align-items: center; margin-bottom: 24px; animation: login-enter 200ms ease-out both; }
.login-form { animation: login-enter 200ms 45ms ease-out both; }
.login-hint { animation: login-enter 200ms 90ms ease-out both; }
.login-emblem { display: grid; place-items: center; width: 40px; height: 44px; color: var(--app-accent); }
.login-brand h1 { font-size: 18px; font-weight: 600; margin: 0; }
.login-brand p { margin: 4px 0 0; font-size: 12px; color: var(--app-muted); }
.login-form { display: grid; gap: 16px; }
.login-form .m-input { width: 100%; }
.login-form button { width: 100%; justify-content: center; }
.login-step-note { margin: 0; font-size: 13px; line-height: 1.7; color: var(--app-muted); }
.login-link { width: 100%; justify-content: center; min-height: 44px; }
.login-hint { margin: 20px 0 0; color: var(--app-muted); font-size: 12px; line-height: 1.8; }
@keyframes login-enter { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: translateY(0); } }
@media (prefers-reduced-motion: reduce) { .login-brand, .login-form, .login-hint { animation: none; } }
</style>
