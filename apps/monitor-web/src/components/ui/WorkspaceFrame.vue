<script setup>
import '../../styles/workspace.css'

defineProps({
  title: String,
  description: String,
  navigationTitle: String,
})
</script>

<template>
  <div class="console-workspace" :class="{ 'has-rail': $slots.navigation }">
    <aside v-if="$slots.navigation" class="rail glass-local-scene">
      <div v-if="navigationTitle" class="navtitle">{{ navigationTitle }}</div>
      <slot name="navigation" />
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
