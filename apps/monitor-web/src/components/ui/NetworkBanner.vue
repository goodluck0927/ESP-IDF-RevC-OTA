<template>
  <Transition name="banner">
    <p v-if="visible" class="network-banner" :class="tone" role="status" aria-live="polite">
      <svg :width="16" :height="16" v-bind="iconSvgAttrs">
        <path v-for="(path, index) in (network.online ? wifi : info)" :key="index" :d="path" />
      </svg>
      <span>{{ text }}</span>
    </p>
  </Transition>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import { iconSvgAttrs, info, wifi } from '../icons/wifi-info.js'
import { network } from '../../offline.js'

// 恢复在线后的提示停留 4 秒；离线提示常驻，直到网络恢复。
const RECOVER_HINT_MS = 4000
const dismissed = ref(false)

const visible = computed(() => {
  if (!network.online) return true
  if (!network.recoveredAt) return false
  return !dismissed.value
})

const tone = computed(() => (network.online ? 'is-online' : 'is-offline'))

const text = computed(() => (network.online
  ? '网络已恢复，控制台同步最新状态；离线期间的操作不会自动重放。'
  : '当前离线：仅可查看最近一次快照，恢复网络后才能发送设备控制。'))

watch(() => network.recoveredAt, recoveredAt => {
  dismissed.value = false
  if (!recoveredAt) return
  setTimeout(() => {
    dismissed.value = true
  }, RECOVER_HINT_MS)
})
</script>

<style scoped>
.network-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  padding: 8px 18px;
  border-bottom: 1px solid var(--app-border);
  background: var(--app-surface);
  color: var(--app-muted);
  font-size: var(--font-xs);
}

.network-banner.is-offline {
  border-bottom-color: var(--danger-border);
  background: var(--danger-soft);
  color: var(--danger);
}

.network-banner.is-online {
  color: var(--app-accent);
}

.banner-enter-active,
.banner-leave-active {
  transition: opacity 180ms ease, transform 180ms ease;
}

.banner-enter-from,
.banner-leave-to {
  opacity: 0;
  transform: translateY(-6px);
}

@media (prefers-reduced-motion: reduce) {
  .banner-enter-active,
  .banner-leave-active {
    transition: none;
  }

  .banner-enter-from,
  .banner-leave-to {
    transform: none;
  }
}
</style>
