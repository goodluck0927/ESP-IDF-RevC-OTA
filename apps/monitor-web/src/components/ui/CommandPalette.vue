<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { liquidGlass as vLiquidGlass } from '../../liquid-glass'
import { BASE_COMMANDS, filterCommands } from '../../command-palette.js'
import { captureFocus, restoreFocus } from '../../focus-restore.js'

const props = defineProps({
  open: { type: Boolean, default: false },
  // 会话内的动态目标命令（设备、场景）：与静态导航命令合并后统一过滤。
  dynamicCommands: { type: Array, default: () => [] },
})
const emit = defineEmits(['close', 'select'])

const query = ref('')
const activeIndex = ref(0)
const inputRef = ref(null)
const listRef = ref(null)
// 打开面板前的活动元素：面板关闭后把焦点还回去。
let trigger = null

// 结果条数上限：静态导航之外还要留出设备与场景的展示空间。
const RESULT_LIMIT = 24

// 静态导航与动态目标合并后按 id 去重；静态在前，动态目标不会覆盖静态条目。
const mergedCommands = computed(() => {
  const seen = new Set()
  const merged = []
  for (const command of [...BASE_COMMANDS, ...props.dynamicCommands]) {
    if (!command?.id || seen.has(command.id)) continue
    seen.add(command.id)
    merged.push(command)
  }
  return merged
})

const commands = computed(() => filterCommands(mergedCommands.value, query.value, RESULT_LIMIT))

watch(() => props.open, async open => {
  if (open) {
    query.value = ''
    activeIndex.value = 0
    // 先记住打开前的活动元素，再把焦点移进搜索框。
    trigger = captureFocus()
    await nextTick()
    inputRef.value?.focus()
  }
})

// 关闭后归还焦点：Esc、点击遮罩、执行命令三条路径都收敛到 props.open 变为 false，这里只恢复一次。
// 用 post 刷新，等 DOM 补丁完成再判断元素是否已被卸载（执行命令切换工作区后原触发控件可能已不在文档中）。
watch(() => props.open, open => {
  if (open) return
  const previous = trigger
  trigger = null
  restoreFocus(previous)
}, { flush: 'post' })

watch(commands, () => {
  activeIndex.value = 0
})

// 结果变长时列表可滚动：键盘长按 ↓ 时把当前选中项滚进可视区，
// 避免选中看不见的那一项。
watch(activeIndex, async () => {
  await nextTick()
  listRef.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
})

function choose(command) {
  emit('select', command)
  emit('close')
}

function onKeydown(event) {
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
  } else if (event.key === 'ArrowDown') {
    event.preventDefault()
    activeIndex.value = Math.min(activeIndex.value + 1, commands.value.length - 1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    activeIndex.value = Math.max(activeIndex.value - 1, 0)
  } else if (event.key === 'Enter') {
    event.preventDefault()
    const command = commands.value[activeIndex.value]
    if (command) choose(command)
  }
}

function onBackdropKeydown(event) {
  if (event.key === 'Tab') {
    event.preventDefault()
    inputRef.value?.focus()
  }
}

onMounted(() => window.addEventListener('keydown', onGlobalKey))
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onGlobalKey)
  // 面板被整体卸载时（例如功能开关被关掉）同样把焦点还回去，避免焦点掉到页面根部。
  restoreFocus(trigger)
  trigger = null
})

function onGlobalKey(event) {
  if (!props.open) return
  if (event.key === 'Tab') {
    event.preventDefault()
    inputRef.value?.focus()
  }
}
</script>

<template>
  <div v-if="open" class="palette-backdrop" @keydown="onBackdropKeydown" @click.self="emit('close')">
    <section v-liquid-glass class="palette glass-surface glass-tinted" role="dialog" aria-modal="true" aria-label="全局命令面板">
      <input
        ref="inputRef"
        v-model="query"
        type="search"
        placeholder="搜索设备、规则、告警或设置"
        aria-label="搜索命令"
        @keydown="onKeydown"
      />
      <ul ref="listRef" role="listbox" aria-label="命令结果">
        <li
          v-for="(command, index) in commands"
          :key="command.id"
          role="option"
          :aria-selected="index === activeIndex"
          :class="{ active: index === activeIndex }"
          @click="choose(command)"
        >
          <span>{{ command.label }}</span>
          <small>{{ command.keywords?.slice(0, 3).join(' / ') }}</small>
        </li>
      </ul>
      <p v-if="!commands.length" class="palette-empty">没有匹配的命令，可换个关键词。</p>
      <footer>↑↓ 选择 · Enter 执行 · Esc 关闭</footer>
    </section>
  </div>
</template>

<style scoped>
.palette-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: grid;
  place-items: start center;
  padding-top: 10vh;
  background: var(--app-overlay);
  animation: palette-fade 160ms ease-out;
}

.palette {
  width: min(560px, calc(100vw - 32px));
  overflow: hidden;
  border: 1px solid var(--app-border);
  border-radius: 14px;
  background: var(--app-surface);
  box-shadow: var(--shadow-dialog);
  animation: palette-enter 180ms ease-out;
}

.palette input {
  width: 100%;
  min-height: 48px;
  padding: 0 14px;
  border: 0;
  border-bottom: 1px solid var(--app-border);
  font-size: 14px;
  background: transparent;
  color: var(--app-text);
}

.palette input:focus {
  outline: 2px solid var(--app-accent);
  outline-offset: -2px;
}

ul {
  max-height: 320px;
  margin: 0;
  padding: 6px;
  list-style: none;
  overflow-y: auto;
}

li {
  display: grid;
  gap: 2px;
  min-height: 48px;
  padding: 8px 10px;
  border-radius: 8px;
  color: var(--app-text);
  cursor: pointer;
}

li small {
  color: var(--app-muted);
  font-size: 11px;
}

li.active,
li:hover {
  background: var(--app-accent-soft);
}

.palette-empty {
  margin: 0;
  padding: 14px;
  color: var(--app-muted);
}

footer {
  padding: 8px 12px;
  border-top: 1px solid var(--app-border);
  color: var(--app-muted);
  font-size: 11px;
}

@keyframes palette-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes palette-enter {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}

@media (prefers-reduced-motion: reduce) {
  .palette-backdrop,
  .palette {
    animation: none;
  }
}
</style>
