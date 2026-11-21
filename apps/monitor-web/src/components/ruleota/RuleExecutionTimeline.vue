<script setup>
import { computed } from 'vue'

const props = defineProps({
  steps: {
    type: Array,
    default: () => [],
  },
})

const orderedSteps = computed(() => (props.steps || []).map((step, index) => ({
  ...step,
  index,
})))
</script>

<template>
  <ol class="rule-timeline" aria-label="规则执行时间线">
    <li
      v-for="(step, index) in orderedSteps"
      :key="`${step.id}-${index}`"
      class="rule-timeline-step"
      :class="[`is-${step.status}`, { 'is-last': index === orderedSteps.length - 1 }]"
      :aria-current="step.status === 'active' ? 'step' : undefined"
    >
      <span class="rule-timeline-node" aria-hidden="true">
        <span class="rule-timeline-core" />
      </span>
      <span class="rule-timeline-text">
        <strong>{{ step.label }}</strong>
        <small>{{ step.detail }}</small>
      </span>
    </li>
  </ol>
</template>

<style scoped>
.rule-timeline {
  display: grid;
  gap: 0;
  margin: 0;
  padding: 0;
  list-style: none;
}

.rule-timeline-step {
  position: relative;
  display: grid;
  grid-template-columns: 24px minmax(0, 1fr);
  gap: 10px;
  min-height: 52px;
  padding-bottom: 18px;
}

.rule-timeline-step.is-last {
  padding-bottom: 0;
}

.rule-timeline-step:not(.is-last)::before {
  content: '';
  position: absolute;
  top: 11px;
  left: 11px;
  right: 11px;
  height: 2px;
  background: var(--app-border, #dfe7e1);
  border-radius: 2px;
  transition: background-color 180ms ease;
}

.rule-timeline-step.is-success::before,
.rule-timeline-step.is-active::before {
  background: var(--app-accent, #2f7d5f);
}

.rule-timeline-node {
  position: relative;
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 2px solid var(--app-border, #dfe7e1);
  background: var(--app-surface, #fff);
  z-index: 1;
  transition: border-color 180ms ease, background-color 180ms ease, transform 180ms ease;
}

.rule-timeline-core {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--app-border, #dfe7e1);
  opacity: 0.45;
  transition: opacity 180ms ease, background-color 180ms ease, transform 180ms ease;
}

.rule-timeline-step.is-pending .rule-timeline-core {
  opacity: 0.45;
}

.rule-timeline-step.is-active .rule-timeline-node {
  border-color: var(--app-accent, #2f7d5f);
  background: var(--app-accent-soft, #e8f4ee);
  transform: scale(1.08);
}

.rule-timeline-step.is-active .rule-timeline-core {
  opacity: 1;
  background: var(--app-accent, #2f7d5f);
}

.rule-timeline-step.is-success .rule-timeline-node {
  border-color: var(--success, var(--app-accent));
  background: var(--success-soft, var(--app-accent-soft));
}

.rule-timeline-step.is-success .rule-timeline-core {
  opacity: 1;
  background: var(--success, var(--app-accent));
}

.rule-timeline-step.is-failed .rule-timeline-node {
  border-color: var(--danger, #c4453b);
}

.rule-timeline-step.is-failed .rule-timeline-core {
  opacity: 1;
  background: var(--danger, #c4453b);
  animation: rule-error-pulse 260ms ease-out 1;
}

.rule-timeline-text {
  display: grid;
  gap: 3px;
  min-width: 0;
}

.rule-timeline-text strong {
  font-size: 12px;
  color: var(--app-text, #1f2a24);
}

.rule-timeline-text small {
  color: var(--app-muted, #66756c);
  font-size: 11px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

@keyframes rule-error-pulse {
  from {
    transform: scale(1);
  }

  50% {
    transform: scale(1.45);
  }

  to {
    transform: scale(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .rule-timeline-step:not(.is-last)::before,
  .rule-timeline-node,
  .rule-timeline-core,
  .rule-timeline-step.is-failed .rule-timeline-core {
    transition: none;
    animation: none;
  }

  .rule-timeline-step.is-active .rule-timeline-node {
    transform: none;
  }
}
</style>
