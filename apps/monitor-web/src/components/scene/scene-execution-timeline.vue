<script setup>
import { computed, ref } from 'vue'

const props = defineProps({
  steps: { type: Array, default: () => [] },
  title: { type: String, default: '执行时间线' },
})

const expanded = ref(new Set())

const ordered = computed(() => (props.steps || []).map((step, index) => ({ ...step, index })))

// 本地模拟用 ms，后端 /api/scenes/<id>/test 用 elapsedMs，两者都展示。
function stepMs(step) {
  const value = step?.ms ?? step?.elapsedMs
  return Number.isFinite(value) ? value : 0
}

function toggle(id) {
  const next = new Set(expanded.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  expanded.value = next
}

function isExpanded(id) {
  return expanded.value.has(id)
}
</script>

<template>
  <div class="scene-timeline" role="group" :aria-label="title">
    <p class="scene-timeline-title">{{ title }}</p>
    <ol class="scene-timeline-list">
      <li
        v-for="step in ordered"
        :key="`${step.id}-${step.index}`"
        class="scene-timeline-step"
        :class="`is-${step.status || 'pending'}`"
      >
        <span class="scene-timeline-node" aria-hidden="true"><span class="scene-timeline-core" /></span>
        <div class="scene-timeline-body">
          <button
            type="button"
            class="scene-timeline-toggle"
            :aria-expanded="isExpanded(step.id) ? 'true' : 'false'"
            @click="toggle(step.id)"
          >
            <strong>{{ step.label }}</strong>
            <small v-if="stepMs(step)">耗时 {{ stepMs(step) }} ms</small>
          </button>
          <p v-if="isExpanded(step.id) && step.detail" class="scene-timeline-detail">{{ step.detail }}</p>
          <p v-else-if="step.detail" class="scene-timeline-detail">{{ step.detail }}</p>
        </div>
      </li>
    </ol>
  </div>
</template>

<style scoped>
.scene-timeline {
  display: grid;
  gap: 8px;
}

.scene-timeline-title {
  margin: 0;
  color: var(--app-muted);
  font-size: var(--font-xs);
  letter-spacing: 0.04em;
}

.scene-timeline-list {
  display: grid;
  margin: 0;
  padding: 0;
  list-style: none;
}

.scene-timeline-step {
  position: relative;
  display: grid;
  grid-template-columns: 22px minmax(0, 1fr);
  gap: 10px;
  min-height: 46px;
  padding-bottom: 12px;
}

.scene-timeline-step:last-child {
  padding-bottom: 0;
}

.scene-timeline-step:not(:last-child)::before {
  content: '';
  position: absolute;
  top: 10px;
  right: 10px;
  left: 10px;
  height: 2px;
  border-radius: 2px;
  background: var(--app-border);
  transition: background-color 200ms ease;
}

.scene-timeline-step.is-success::before,
.scene-timeline-step.is-active::before {
  background: var(--success);
}

.scene-timeline-node {
  position: relative;
  z-index: 1;
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border: 2px solid var(--app-border);
  border-radius: 50%;
  background: var(--app-surface);
  transition: border-color 200ms ease, background-color 200ms ease, transform 200ms ease;
}

.scene-timeline-core {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--app-border);
  opacity: 0.5;
  transition: opacity 200ms ease, background-color 200ms ease, transform 200ms ease;
}

.scene-timeline-step.is-active .scene-timeline-node {
  border-color: var(--app-accent);
  background: var(--app-accent-soft);
  transform: scale(1.08);
}

.scene-timeline-step.is-active .scene-timeline-core {
  opacity: 1;
  background: var(--app-accent);
}

.scene-timeline-step.is-success .scene-timeline-node {
  border-color: var(--success);
  background: var(--success-soft);
}

.scene-timeline-step.is-success .scene-timeline-core {
  opacity: 1;
  background: var(--success);
}

.scene-timeline-step.is-failed .scene-timeline-node {
  border-color: var(--danger);
}

.scene-timeline-step.is-failed .scene-timeline-core {
  opacity: 1;
  background: var(--danger);
  animation: scene-error-mark 260ms ease-out 1;
}

.scene-timeline-body {
  display: grid;
  gap: 3px;
  min-width: 0;
}

.scene-timeline-toggle {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: baseline;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  text-align: left;
}

.scene-timeline-toggle strong {
  font-size: var(--font-sm);
  color: var(--app-text);
}

.scene-timeline-toggle small {
  color: var(--app-muted);
  font-size: var(--font-xs);
  font-variant-numeric: tabular-nums;
}

.scene-timeline-detail {
  margin: 0;
  color: var(--app-muted);
  font-size: var(--font-xs);
  line-height: var(--line-relaxed);
  overflow-wrap: anywhere;
}

@keyframes scene-error-mark {
  from { transform: scale(1); }
  50% { transform: scale(1.45); }
  to { transform: scale(1); }
}

@media (prefers-reduced-motion: reduce) {
  .scene-timeline-step::before,
  .scene-timeline-node,
  .scene-timeline-core,
  .scene-timeline-step.is-failed .scene-timeline-core {
    transition: none;
    animation: none;
  }

  .scene-timeline-step.is-active .scene-timeline-node {
    transform: none;
  }
}
</style>
