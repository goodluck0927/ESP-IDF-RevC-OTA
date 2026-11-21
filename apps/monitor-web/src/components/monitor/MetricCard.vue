<template>
  <article class="metric-card" :class="{ 'metric-card--changed': changed }" :aria-busy="loading || undefined">
    <Transition name="metric" mode="out-in">
    <div v-if="loading" class="metric-state metric-state--loading" aria-hidden="true">
      <div class="metric-label"><SkeletonBlock width="55%" height="20px" radius="4px" :label="label + '标签加载中'" /></div>
      <div class="metric-value metric-value--loading"><SkeletonBlock width="64%" height="32px" radius="4px" :label="label + '数值加载中'" /></div>
      <div class="metric-bottom"><SkeletonBlock width="68%" height="16px" radius="4px" :label="label + '详情加载中'" /></div>
    </div>
    <div v-else class="metric-state">
      <div class="metric-label"><span>{{ label }}</span><span v-if="caption" class="metric-caption">{{ caption }}</span></div>
      <div class="metric-value"><strong><AnimatedNumber :value="value" /></strong><span>{{ unit }}</span></div>
      <div class="metric-bottom">
        <p v-if="!trend">{{ detail }}</p>
        <p v-else>{{ detail }}<span class="metric-trend" :class="`metric-trend--${trend.direction}`">{{ trend.text }}</span></p>
      </div>
    </div>
    </Transition>
  </article>
</template>

<script setup lang="ts">
import AnimatedNumber from '../ui/AnimatedNumber.vue'
import SkeletonBlock from '../ui/SkeletonBlock.vue'
import { computed, onMounted, ref, watch } from 'vue'
import * as format from '../../format'

const props = withDefaults(defineProps<{ label: string; value: string | number | null | undefined; unit?: string; icon: string; detail: string; caption?: string; tone?: 'green' | 'amber' | 'neutral'; field?: string; values?: number[]; loading?: boolean }>(), { unit: '', tone: 'green', values: () => [], caption: '', loading: false })
const changed = ref(false)
let mounted = false
let changeTimer: number | undefined

const trend = computed(() => {
  if (typeof format.formatTrendDelta !== 'function' || props.values.length < 2) return null
  const next = props.value
  if (next === null || next === undefined || next === '—') return null
  const prev = props.values[props.values.length - 2]
  if (!Number.isFinite(prev)) return null
  return format.formatTrendDelta(prev, Number(next), props.unit || '')
})

watch(() => props.value, () => {
  if (!mounted || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  changed.value = true
  window.clearTimeout(changeTimer)
  changeTimer = window.setTimeout(() => { changed.value = false }, 340)
})

onMounted(() => { mounted = true })
</script>

<style>
.metric-card { display: flex; flex-direction: column; border: 1px solid var(--app-border); border-radius: 12px; padding: 20px 20px 16px; background: var(--app-surface); color: var(--app-text); min-width: 0; overflow: hidden; animation: metric-enter 260ms ease-out both; }
.metric-state { display: flex; flex: 1; flex-direction: column; }
.metric-card:nth-child(2) { animation-delay: 45ms; }
.metric-card:nth-child(3) { animation-delay: 90ms; }
.metric-card:nth-child(4) { animation-delay: 135ms; }
.metric-card:nth-child(5) { animation-delay: 180ms; }
.metric-card--changed { animation: metric-change 320ms ease-out; }
.metric-label { display: flex; justify-content: space-between; align-items: center; gap: 8px; min-height: 20px; color: var(--app-text); font-size: 13px; line-height: 20px; }
.metric-caption { font-size: 12px; line-height: 16px; color: var(--app-muted); white-space: nowrap; }
.metric-value { display: flex; align-items: baseline; gap: 5px; min-height: 44px; margin: 8px 0 12px; }
.metric-value--loading { align-items: center; }
.metric-value strong { font-size: clamp(29px, 2.2vw, 35px); font-weight: 560; letter-spacing: -.03em; font-variant-numeric: tabular-nums; line-height: 42px; }
.metric-value > span { font-size: 14px; line-height: 20px; color: var(--app-muted); }
.metric-bottom { display: flex; align-items: flex-start; min-height: 34px; margin-top: auto; }
.metric-bottom p { margin: 0; color: var(--app-muted); font-size: 12px; line-height: 16px; overflow-wrap: anywhere; }
.metric-trend {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-left: 6px;
  padding: 1px 5px;
  border-radius: 5px;
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  animation: metric-trend-in 200ms ease-out;
}
.metric-trend--up { color: var(--danger); background: var(--danger-soft); }
.metric-trend--down { color: var(--app-accent); background: var(--app-accent-soft); }
.metric-trend--flat { color: var(--app-muted); background: var(--app-surface-2); }
@keyframes metric-trend-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
@keyframes metric-enter { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
@keyframes metric-change { 0%, 100% { background: var(--app-surface); } 35% { background: var(--app-accent-soft); } }
@keyframes metric-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
.metric-enter-active, .metric-leave-active { transition: opacity 180ms ease, transform 180ms ease; }
.metric-enter-from, .metric-leave-to { opacity: 0; transform: translateY(4px); }
@media (max-width: 600px) { .metric-card { padding: 16px; } }
@media (max-width: 380px) { .metric-label { flex-direction: column; align-items: flex-start; gap: 4px; min-height: 40px; } }
@media (prefers-reduced-motion: reduce) { .metric-card, .metric-card--changed, .metric-enter-active, .metric-leave-active { animation: none; transition: none; } }
</style>
