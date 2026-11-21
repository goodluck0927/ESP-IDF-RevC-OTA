<template>
  <span class="skeleton-block" :class="{ 'skeleton-block--circle': circle }" :style="blockStyle" role="status" :aria-label="label" aria-busy="true"></span>
</template>

<script setup lang="ts">
import { computed } from 'vue'

const props = withDefaults(defineProps<{
  width?: string
  height?: string
  radius?: string
  circle?: boolean
  label?: string
}>(), { width: '100%', height: '1em', radius: '6px', circle: false, label: '内容加载中' })
const blockStyle = computed(() => ({ width: props.width, height: props.height, borderRadius: props.circle ? '50%' : props.radius }))
</script>

<style scoped>
.skeleton-block { display: block; max-width: 100%; background: var(--color-bg-surface-3); animation: skeleton-block-pulse 1.5s ease-in-out infinite; }
@keyframes skeleton-block-pulse { 0%, 100% { opacity: .55; } 50% { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .skeleton-block { animation: none; } }
</style>
