<script setup>
import { ref, watch } from 'vue'
import { network } from '../../offline.js'
import { reserveWorkspaceReload, workspaceRecoveryKey } from '../../workspace-recovery.js'

const props = defineProps({ error: Error })
const recovering = ref(false)
const recoveryKey = workspaceRecoveryKey(window.location)

watch([() => props.error, () => network.online], ([error, online], [, wasOnline]) => {
  if (!error || !online || recovering.value || workspaceRecoveryKey(window.location) !== recoveryKey) return
  recovering.value = reserveWorkspaceReload(recoveryKey, wasOnline === false)
  if (recovering.value) window.location.reload()
}, { immediate: true, flush: 'post' })
</script>

<template>
  <div class="panel workspace-load-state">
    <p v-if="recovering" role="status">正在重新加载当前页面…</p>
    <p v-else-if="error && !network.online" role="status">网络已断开，恢复连接后会自动加载页面。</p>
    <p v-else-if="error" role="alert">当前页面暂时无法加载，顶部导航仍可使用。</p>
    <p v-else role="status">正在加载页面…</p>
  </div>
</template>

<style scoped>
.workspace-load-state {
  margin: var(--space-4);
  padding: var(--space-4);
}
</style>
