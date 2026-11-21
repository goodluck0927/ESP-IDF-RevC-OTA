<template>
  <span
    v-if="visible"
    class="pill status-pill amber reconnect-hint"
    role="status"
    aria-live="polite"
  >
    <i class="dot" />{{ label }}
  </span>
</template>

<script setup>
import { computed } from 'vue'
import { describeReconnect } from '../../data-quality.js'

const props = defineProps({
  connected: { type: Boolean, default: true },
  reconnect: {
    type: Object,
    default: () => ({ attempt: 0, nextAttemptAt: 0, nextDelayMs: 0 }),
  },
})

// 断线时才提示重连状态，恢复后立即消失，避免正常运行时增加视觉噪音。
const visible = computed(() => !props.connected && Number(props.reconnect?.attempt || 0) > 0)

const label = computed(() => describeReconnect(props.reconnect || {}))
</script>

<style scoped>
.reconnect-hint {
  white-space: nowrap;
}
</style>
