<script setup>
import { nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import UiIcon from '../UiIcon.vue'
import { isTabNavigationKey, nextTabIndex } from '../../tabs-navigation.js'

const props = defineProps({
  idPrefix: { type: String, required: true },
  label: { type: String, required: true },
  items: { type: Array, required: true },
  modelValue: { type: String, required: true },
})
const emit = defineEmits(['update:modelValue'])
const list = ref(null)
const narrow = ref(false)
let media

function syncOrientation() {
  narrow.value = media.matches
}

function revealSelection() {
  if (!list.value) return
  const selected = list.value.querySelector('[aria-selected="true"]')
  if (!selected) return
  const tab = selected.getBoundingClientRect()
  if (!narrow.value) {
    const rail = list.value.closest('.rail')
    if (!rail) return
    const bounds = rail.getBoundingClientRect()
    if (tab.top < bounds.top) rail.scrollTop += tab.top - bounds.top - 4
    if (tab.bottom > bounds.bottom) rail.scrollTop += tab.bottom - bounds.bottom + 4
    return
  }
  const strip = list.value.getBoundingClientRect()
  if (tab.left < strip.left) list.value.scrollLeft += tab.left - strip.left - 4
  if (tab.right > strip.right) list.value.scrollLeft += tab.right - strip.right + 4
}

onMounted(() => {
  media = window.matchMedia('(max-width: 860px)')
  syncOrientation()
  media.addEventListener('change', syncOrientation)
  revealSelection()
})
onUnmounted(() => media?.removeEventListener('change', syncOrientation))
watch([() => props.modelValue, narrow], revealSelection, { flush: 'post' })

async function onKeydown(event) {
  if (!isTabNavigationKey(event.key)) return
  event.preventDefault()
  const current = props.items.findIndex(item => item.id === props.modelValue)
  const next = props.items[nextTabIndex(current, event.key, props.items.length)]
  if (!next) return
  emit('update:modelValue', next.id)
  await nextTick()
  list.value?.querySelector('[aria-selected="true"]')?.focus({ preventScroll: true })
}
</script>

<template>
  <nav ref="list" class="rail-links" role="tablist" :aria-label="label"
    :aria-orientation="narrow ? 'horizontal' : 'vertical'" @keydown="onKeydown">
    <button v-for="item in items" :id="`${idPrefix}-tab-${item.id}`" :key="item.id"
      type="button" role="tab" :aria-selected="modelValue === item.id" :tabindex="modelValue === item.id ? 0 : -1"
      :aria-controls="modelValue === item.id ? `${idPrefix}-panel-${item.id}` : undefined"
      :class="{ selected: modelValue === item.id }" @click="emit('update:modelValue', item.id)">
      <UiIcon :name="item.icon || 'grid'" :size="17" />
      <span>{{ item.name }}</span>
      <UiIcon v-if="modelValue === item.id" class="push" name="chevron" :size="12" />
    </button>
  </nav>
</template>
