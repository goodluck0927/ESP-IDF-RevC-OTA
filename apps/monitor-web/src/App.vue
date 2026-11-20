<script setup>
import { onMounted, ref } from 'vue'
import LoginView from './views/LoginView.vue'
import Dashboard from './views/Dashboard.vue'
import { session, restore } from './stores/session'

const error = ref('')

async function init() {
  error.value = ''
  try {
    await restore()
  } catch {
    error.value = '暂时无法连接本机服务'
  }
}

onMounted(init)
</script>

<template>
  <div v-if="!session.ready" class="startup" role="status">
    {{ error || '正在连接本机控制台…' }}
    <button v-if="error" class="m-button" @click="init">重试</button>
  </div>
  <Dashboard v-else-if="session.user" />
  <LoginView v-else />
</template>
