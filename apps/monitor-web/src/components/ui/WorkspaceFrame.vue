<script setup>
import { onMounted, onUnmounted, ref } from 'vue'
import '../../styles/workspace.css'

defineProps({
  title: String,
  description: String,
  navigationTitle: String,
})

const rail = ref(null)
let resizeObserver

onMounted(() => {
  const sidebar = rail.value
  const bar = sidebar?.closest('.app-shell')?.querySelector('.workspace-bar')
  if (!bar) return

  function syncBarHeight() {
    sidebar.style.setProperty('--workspace-bar-height', `${bar.getBoundingClientRect().height}px`)
  }

  syncBarHeight()
  resizeObserver = new ResizeObserver(syncBarHeight)
  resizeObserver.observe(bar)
})
onUnmounted(() => resizeObserver?.disconnect())
</script>

<template>
  <div class="console-workspace" :class="{ 'has-rail': $slots.navigation }">
    <aside v-if="$slots.navigation" ref="rail" class="rail glass-local-scene">
      <div v-if="navigationTitle" class="navtitle">{{ navigationTitle }}</div>
      <div class="rail-track">
        <slot name="navigation" />
      </div>
    </aside>
    <main class="workspace-content">
      <slot name="heading">
        <header v-if="title" class="workspace-heading">
          <div><h1>{{ title }}</h1><p v-if="description">{{ description }}</p></div>
          <div v-if="$slots.actions" class="workspace-heading-actions glass-surface"><slot name="actions" /></div>
        </header>
      </slot>
      <slot />
    </main>
  </div>
</template>
