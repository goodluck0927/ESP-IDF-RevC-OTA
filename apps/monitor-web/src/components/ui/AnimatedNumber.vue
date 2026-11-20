<template>
  <span class="animated-number">
    <span class="animated-number__visual" aria-hidden="true">{{ displayText }}</span>
    <span class="sr-only">{{ accessibleText }}</span>
  </span>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'

type NumericTarget = { value: number; decimals: number; text: string }
const props = withDefaults(defineProps<{
  value: number | string | null | undefined
  decimals?: number
  durationMs?: number
  ariaLabel?: string
}>(), { durationMs: 520 })

function formatNumber(value: number, decimals: number) {
  return value.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals, useGrouping: true })
}

const NUMERIC = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/
function inferredDecimals(text: string): number {
  const normalized = text.replace(/,/g, '')
  const scientific = normalized.match(/^[+-]?(?:(\d+)\.?(\d*)|\.(\d+))[eE]([+-]?\d+)$/)
  if (scientific) {
    const mantissaDecimals = scientific[2]?.length ?? scientific[3]?.length ?? 0
    return Math.min(6, Math.max(0, mantissaDecimals - Number(scientific[4])))
  }
  const fraction = normalized.match(/\.(\d+)$/)?.[1]
  return Math.min(6, fraction?.length ?? 0)
}

const target = computed<NumericTarget | null>(() => {
  const raw = props.value
  if (raw === null || raw === undefined) return null
  const text = typeof raw === 'string' ? raw.trim() : String(raw)
  if (!text || text === '—' || !NUMERIC.test(text.replace(/,/g, ''))) return null
  const value = Number(text.replace(/,/g, ''))
  if (!Number.isFinite(value)) return null
  const decimals = typeof props.decimals === 'number' && Number.isFinite(props.decimals)
    ? Math.min(20, Math.max(0, Math.trunc(props.decimals)))
    : inferredDecimals(text)
  return { value, decimals, text: formatNumber(value, decimals) }
})
const placeholderText = computed(() => {
  const raw = props.value
  if (raw === null || raw === undefined) return '—'
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text || text === '—') return '—'
    if (!NUMERIC.test(text.replace(/,/g, ''))) return text
  }
  return '—'
})
const accessibleText = computed(() => props.ariaLabel ?? target.value?.text ?? placeholderText.value)
const displayText = ref('—')
const motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)')
let frameId: number | null = null
let currentValue = 0
let hasNumericValue = false

function cancelFrame() {
  if (frameId !== null) cancelAnimationFrame(frameId)
  frameId = null
}
function showTarget(next: NumericTarget | null) {
  displayText.value = next?.text ?? placeholderText.value
  currentValue = next?.value ?? 0
  hasNumericValue = next !== null
}
function syncDisplay() {
  cancelFrame()
  showTarget(target.value)
}

watch(() => [props.value, props.decimals, props.durationMs] as const, () => {
  const next = target.value
  cancelFrame()
  const duration = typeof props.durationMs === 'number' && Number.isFinite(props.durationMs) ? Math.max(0, props.durationMs) : 520
  if (!next || motionPreference.matches || !hasNumericValue || currentValue === next.value || duration === 0) {
    showTarget(next)
    return
  }
  const from = currentValue
  const startedAt = performance.now()
  const tick = (now: number) => {
    const progress = Math.min(1, Math.max(0, (now - startedAt) / duration))
    const eased = 1 - Math.pow(1 - progress, 3)
    currentValue = from + (next.value - from) * eased
    displayText.value = progress === 1 ? next.text : formatNumber(currentValue, next.decimals)
    if (progress === 1) {
      currentValue = next.value
      frameId = null
    } else {
      frameId = requestAnimationFrame(tick)
    }
  }
  frameId = requestAnimationFrame(tick)
}, { immediate: true })

function handleMotionPreference() { if (motionPreference.matches) syncDisplay() }
onMounted(() => motionPreference.addEventListener('change', handleMotionPreference))
onUnmounted(() => {
  cancelFrame()
  motionPreference.removeEventListener('change', handleMotionPreference)
})
</script>

<style scoped>
.animated-number { display: inline-block; white-space: nowrap; font-variant-numeric: tabular-nums; }
.animated-number__visual { display: inline-block; min-width: 1ch; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
</style>
