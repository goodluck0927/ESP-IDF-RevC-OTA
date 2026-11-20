<template>
  <article class="metric-card" :aria-busy="loading || undefined">
    <template v-if="loading">
      <div class="metric-label"><SkeletonBlock width="55%" height="20px" radius="4px" :label="label + '标签加载中'" /></div>
      <div class="metric-value metric-value--loading"><SkeletonBlock width="64%" height="32px" radius="4px" :label="label + '数值加载中'" /></div>
      <div class="metric-bottom"><SkeletonBlock width="68%" height="16px" radius="4px" :label="label + '详情加载中'" /></div>
    </template>
    <template v-else>
      <div class="metric-label"><span>{{ label }}</span><span v-if="caption" class="metric-caption">{{ caption }}</span></div>
      <div class="metric-value"><strong><AnimatedNumber :value="value" /></strong><span>{{ unit }}</span></div>
      <div class="metric-bottom"><p>{{ detail }}</p></div>
    </template>
  </article>
</template>

<script setup lang="ts">
import AnimatedNumber from '../ui/AnimatedNumber.vue'
import SkeletonBlock from '../ui/SkeletonBlock.vue'

withDefaults(defineProps<{ label: string; value: string | number | null | undefined; unit?: string; icon: string; detail: string; caption?: string; tone?: 'green' | 'amber' | 'neutral'; field?: string; values?: number[]; loading?: boolean }>(), { unit: '', tone: 'green', values: () => [], caption: '', loading: false })
</script>

<style scoped>
.metric-card { border: 1px solid var(--app-border, #e5e5e5); border-radius: 12px; padding: 20px 20px 16px; background: var(--monitor-surface, #fff); color: var(--app-text, #171717); min-width: 0; overflow: hidden; }
.metric-label { display: flex; justify-content: space-between; align-items: center; gap: 8px; min-height: 20px; color: var(--app-text, #171717); font-size: 13px; line-height: 20px; }
.metric-caption { font-size: 12px; line-height: 16px; color: var(--app-muted, #737373); white-space: nowrap; }
.metric-value { display: flex; align-items: baseline; gap: 4px; min-height: 40px; margin: 8px 0 12px; }
.metric-value--loading { align-items: center; }
.metric-value strong { font-size: 32px; font-weight: 500; font-variant-numeric: tabular-nums; line-height: 40px; }
.metric-value > span { font-size: 14px; line-height: 20px; color: var(--app-muted, #737373); }
.metric-bottom { display: flex; align-items: flex-start; min-height: 32px; }
.metric-bottom p { margin: 0; color: var(--app-muted, #737373); font-size: 12px; line-height: 16px; overflow-wrap: anywhere; }
@media (max-width: 600px) { .metric-card { padding: 16px; } }
@media (max-width: 380px) { .metric-label { flex-direction: column; align-items: flex-start; gap: 4px; min-height: 40px; } }
</style>
