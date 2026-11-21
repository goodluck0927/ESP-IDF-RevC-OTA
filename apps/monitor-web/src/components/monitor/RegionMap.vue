<script setup>
import '../../styles/theme-visual.css'
import { computed, nextTick, ref, watch } from 'vue'
import UiIcon from '../UiIcon.vue'
import { age, stamp } from '../../format'

const props = defineProps({
  // items: 合并后的设备项 { id, name, kind, status, fresh, seen, detail, region, location, alerts, readings }
  items: { type: Array, required: true },
  regions: { type: Array, default: () => [] },
  selected: { type: String, default: '' },
  now: { type: Number, required: true },
  connected: { type: Boolean, default: false },
  stale: { type: Boolean, default: false },
})
const emit = defineEmits(['select', 'close'])

const regionFilter = ref('all')
const statusFilter = ref('all')
const search = ref('')
// 非响应式映射：SVG 节点按设备 id 记录，便于方向键与回车聚焦当前设备。
const nodeRefs = new Map()
const pulseIds = ref([])

const MAP_W = 720
const MAP_H = 340
const FIELD_H = 250

function severity(item) {
  if (item.fresh && props.connected) return 'online'
  const text = item.status || ''
  if (/超时|失败|离线|无效/.test(text)) return 'offline'
  if (/延迟|待遥测|待确认/.test(text)) return 'delayed'
  return 'unknown'
}

const positioned = computed(() => props.items.filter(item => item.location && Number.isFinite(item.location.x) && Number.isFinite(item.location.y)))
const unplaced = computed(() => props.items.filter(item => !item.location || !Number.isFinite(item.location.x) || !Number.isFinite(item.location.y)))

function placeX(item) {
  return 40 + Math.min(1, Math.max(0, item.location.x)) * (MAP_W - 80)
}
function placeY(item) {
  return 34 + Math.min(1, Math.max(0, item.location.y)) * (FIELD_H - 60)
}

const filtered = computed(() => {
  const term = search.value.trim().toLowerCase()
  return props.items.filter(item => {
    if (regionFilter.value !== 'all' && (item.region || '') !== regionFilter.value) return false
    if (statusFilter.value !== 'all' && severity(item) !== statusFilter.value) return false
    if (term && !`${item.name} ${item.id} ${item.kind} ${item.region || ''}`.toLowerCase().includes(term)) return false
    return true
  })
})

const filteredPositioned = computed(() => filtered.value.filter(item => item.location && Number.isFinite(item.location.x)))
const filteredUnplaced = computed(() => filtered.value.filter(item => !(item.location && Number.isFinite(item.location.x))))

const placedCoordinates = computed(() => {
  const map = new Map()
  const total = filteredUnplaced.value.length
  const step = total > 1 ? Math.min(96, (MAP_W - 90) / Math.max(1, total - 1)) : 0
  filteredUnplaced.value.forEach((item, index) => {
    map.set(item.id, { x: 46 + index * step, y: 306 })
  })
  return map
})

const statusOptions = [
  { id: 'all', label: '全部状态' },
  { id: 'online', label: '在线' },
  { id: 'delayed', label: '更新延迟' },
  { id: 'offline', label: '离线异常' },
  { id: 'unknown', label: '未知' },
]

function nodeKey(item) {
  return item.id
}

function setNodeRef(el, id) {
  if (el) nodeRefs.set(id, el)
  else nodeRefs.delete(id)
}

function onNodeKey(event, item) {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    emit('select', item.id)
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
    return
  }
  // 方向键跨越已定位/未定位两个 SVG 分组，顺序与下方文字列表一致。
  const list = filtered.value
  const index = list.findIndex(entry => entry.id === item.id)
  if (index < 0) return
  let next = index
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % list.length
  else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + list.length) % list.length
  else return
  event.preventDefault()
  const target = list[next]
  const el = nodeRefs.get(target.id)
  el?.focus()
}

function onListKey(event) {
  if (!['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return
  const buttons = [...event.currentTarget.querySelectorAll('button')]
  const index = buttons.indexOf(event.target.closest('button'))
  if (index < 0 || !buttons.length) return
  event.preventDefault()
  const next = event.key === 'Home' ? 0
    : event.key === 'End' ? buttons.length - 1
      : (index + (['ArrowDown', 'ArrowRight'].includes(event.key) ? 1 : -1) + buttons.length) % buttons.length
  buttons[next]?.focus()
}

function focusSelected() {
  if (!props.selected) return
  nextTick(() => {
    const el = nodeRefs.get(props.selected)
    el?.focus()
  })
}

watch(() => props.selected, focusSelected)

// 设备状态转为异常时播放一次轻量脉冲，不持续闪烁。
let previousState = new Map()
watch(() => props.items.map(item => `${item.id}:${severity(item)}`).join('|'), () => {
  const next = new Map()
  const triggered = []
  for (const item of props.items) {
    const state = severity(item)
    next.set(item.id, state)
    const before = previousState.get(item.id)
    if (before && before !== 'online' && state === 'offline') triggered.push(item.id)
  }
  previousState = next
  if (!triggered.length) return
  pulseIds.value = [...new Set([...pulseIds.value, ...triggered])]
  window.setTimeout(() => {
    pulseIds.value = pulseIds.value.filter(id => !triggered.includes(id))
  }, 520)
}, { immediate: true })

function isPulsing(item) {
  return pulseIds.value.includes(item.id)
}

function regionName(regionId) {
  // 后端未分区设备统一归入 default，这里显示成中文，避免界面上出现英文标识。
  if (regionId === 'default') return '默认区域'
  return props.regions.find(region => region.id === regionId)?.name || regionId || '未分区'
}

function summary(item) {
  if (item.detail) return item.detail
  return item.readings ? Object.entries(item.readings).map(([key, value]) => `${key} ${value ?? '—'}`).join(' / ') : '等待上报'
}
</script>

<template>
  <section class="regionmap" aria-label="区域与设备拓扑图">
    <div class="mapfilters">
      <label class="mapsearch">
        <UiIcon name="search" :size="14"/>
        <input v-model="search" placeholder="搜索设备名称或 ID" aria-label="在地图中搜索设备"/>
      </label>
      <label>
        区域
        <select v-model="regionFilter" aria-label="区域筛选">
          <option value="all">全部区域</option>
          <option v-for="region in regions" :key="region.id" :value="region.id">{{ regionName(region.id) }}</option>
        </select>
      </label>
      <label>
        状态
        <select v-model="statusFilter" aria-label="设备状态筛选">
          <option v-for="option in statusOptions" :key="option.id" :value="option.id">{{ option.label }}</option>
        </select>
      </label>
      <span class="mapcount">{{ filtered.length }} / {{ items.length }} 台</span>
    </div>

    <div class="mapbody">
      <div class="mapcanvas">
        <svg
          :viewBox="`0 0 ${MAP_W} ${MAP_H}`"
          class="mapsvg"
          role="group"
          aria-label="设备位置示意图，可使用方向键在设备之间移动，回车查看详情"
        >
          <defs>
            <pattern id="rm-grid" width="40" height="40" patternUnits="userSpaceOnUse">
              <path d="M40 0H0V40" fill="none" stroke="var(--app-border)" stroke-width="1" opacity=".45"/>
            </pattern>
          </defs>
          <rect x="0" y="0" :width="MAP_W" :height="MAP_H" fill="url(#rm-grid)" rx="10"/>
          <rect class="rm-field" x="24" y="18" :width="MAP_W - 48" :height="FIELD_H" rx="12"/>
          <text class="rm-zone" x="38" y="34">已登记位置</text>
          <g v-if="filteredUnplaced.length" class="rm-unplaced-zone">
            <rect x="24" y="286" :width="MAP_W - 48" height="40" rx="10"/>
            <text class="rm-zone" x="38" y="311">未登记位置（仍可从下方列表查看）</text>
          </g>

          <g
            v-for="item in filteredPositioned"
            :key="nodeKey(item)"
            :ref="el => setNodeRef(el, item.id)"
            class="rm-node"
            :class="[`is-${severity(item)}`, { 'is-selected': item.id === selected, 'is-pulsing': isPulsing(item) }]"
            :data-id="item.id"
            tabindex="0"
            role="button"
            :aria-label="`${item.name}，${item.status}${item.alerts ? `，${item.alerts} 条告警` : ''}`"
            :aria-pressed="item.id === selected"
            @click="emit('select', item.id)"
            @keydown="onNodeKey($event, item)"
          >
            <circle class="rm-halo" :cx="placeX(item)" :cy="placeY(item)" r="16"/>
            <circle class="rm-dot" :cx="placeX(item)" :cy="placeY(item)" r="9"/>
            <text class="rm-label" :x="placeX(item)" :y="placeY(item) - 15" text-anchor="middle">{{ item.name }}</text>
            <g v-if="item.alerts" class="rm-badge" :transform="`translate(${placeX(item) + 9}, ${placeY(item) - 13})`">
              <circle r="8"/>
              <text y="3.5" text-anchor="middle">{{ item.alerts > 9 ? '9+' : item.alerts }}</text>
            </g>
          </g>

          <g
            v-for="item in filteredUnplaced"
            :key="'unplaced-' + nodeKey(item)"
            :ref="el => setNodeRef(el, item.id)"
            class="rm-node is-unplaced"
            :class="[`is-${severity(item)}`, { 'is-selected': item.id === selected }]"
            :data-id="item.id"
            tabindex="0"
            role="button"
            :aria-label="`${item.name}，${item.status}，未登记位置`"
            :aria-pressed="item.id === selected"
            @click="emit('select', item.id)"
            @keydown="onNodeKey($event, item)"
          >
            <circle class="rm-halo" :cx="placedCoordinates.get(item.id)?.x ?? 60" :cy="placedCoordinates.get(item.id)?.y ?? 306" r="16"/>
            <circle class="rm-dot" :cx="placedCoordinates.get(item.id)?.x ?? 60" :cy="placedCoordinates.get(item.id)?.y ?? 306" r="7"/>
            <text class="rm-label" :x="(placedCoordinates.get(item.id)?.x ?? 60)" :y="(placedCoordinates.get(item.id)?.y ?? 306) - 13" text-anchor="middle">{{ item.name }}</text>
          </g>
        </svg>
      </div>

      <ol class="maplist" aria-label="设备文字列表，可替代地图使用" @keydown="onListKey">
        <li v-for="item in filtered" :key="'row-' + nodeKey(item)">
          <button
            type="button"
            :class="{ selected: item.id === selected }"
            :aria-pressed="item.id === selected"
            :aria-label="`${item.name}，${item.status}${item.alerts ? `，${item.alerts} 条告警` : ''}`"
            @click="emit('select', item.id)"
          >
            <i class="dot" :class="{ ok: severity(item) === 'online', amber: severity(item) === 'delayed', bad: severity(item) === 'offline' }"/>
            <span class="maplist-name">{{ item.name }}</span>
            <span class="maplist-kind">{{ item.kind || '设备' }}</span>
            <span class="maplist-region">{{ regionName(item.region) }}</span>
            <span class="maplist-status">{{ item.status }}</span>
            <span v-if="item.alerts" class="maplist-alerts">{{ item.alerts }} 条告警</span>
            <small>{{ item.seen ? age(item.seen, now) : '尚未上报' }}</small>
          </button>
        </li>
        <li v-if="!filtered.length" class="maplist-empty">
          <UiIcon name="search" :size="20"/>
          <span>当前筛选下没有设备</span>
        </li>
      </ol>
    </div>
  </section>
</template>

<style scoped>
.regionmap {
  display: grid;
  gap: 12px;
}
.mapfilters {
  display: flex;
  flex-wrap: wrap;
  align-items: end;
  gap: 10px;
}
.mapfilters label {
  display: grid;
  gap: 5px;
  font-size: 12px;
  color: var(--app-muted);
}
.mapfilters select {
  min-height: 40px;
}
.mapsearch {
  position: relative;
  display: flex !important;
  align-items: center;
  gap: 6px;
  padding: 0 10px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-sm);
  background: var(--app-surface);
}
.mapsearch input {
  min-height: 40px;
  border: 0;
  background: transparent;
  outline: none;
}
.mapsearch:focus-within {
  border-color: var(--app-accent);
  box-shadow: var(--focus-ring);
}
.mapcount {
  margin-left: auto;
  color: var(--app-meta);
  font-size: 12px;
}
.mapbody {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(220px, .65fr);
  gap: 14px;
  align-items: start;
}
.mapcanvas {
  border: 1px solid var(--app-border);
  border-radius: var(--radius-lg);
  background: var(--app-surface-2);
  padding: 8px;
}
.mapsvg {
  display: block;
  width: 100%;
  height: auto;
}
.rm-field {
  fill: var(--app-surface);
  stroke: var(--app-border);
  stroke-width: 1;
}
.rm-unplaced-zone rect {
  fill: var(--app-surface-2);
  stroke: var(--app-border);
  stroke-dasharray: 5 4;
}
.rm-zone {
  fill: var(--app-meta);
  font-size: 11px;
}
.rm-node {
  cursor: pointer;
  outline: none;
}
.rm-node .rm-halo {
  fill: none;
  stroke: transparent;
  stroke-width: 2;
  transition: stroke-color 180ms ease;
  /* 脉冲以设备自身为中心扩散，而不是绕 SVG 原点缩放。 */
  transform-box: fill-box;
  transform-origin: center;
}
.rm-node .rm-dot {
  stroke: var(--app-surface);
  stroke-width: 2;
  transition: fill 180ms ease, transform 180ms ease;
  transform-box: fill-box;
  transform-origin: center;
}
.rm-node .rm-label {
  fill: var(--app-muted);
  font-size: 11px;
  pointer-events: none;
  transition: fill 180ms ease;
}
.rm-node.is-online .rm-dot { fill: var(--status-online); }
.rm-node.is-online .rm-label { opacity: .85; }
.rm-node.is-delayed .rm-dot { fill: var(--status-delayed); }
.rm-node.is-offline .rm-dot { fill: var(--status-offline); }
.rm-node.is-unknown .rm-dot { fill: var(--status-unknown); }
.rm-node.is-unplaced .rm-dot { stroke-dasharray: 2 2; }
.rm-node.is-unknown .rm-dot { stroke-dasharray: 2 2; }
.rm-node:hover .rm-dot,
.rm-node:focus-visible .rm-dot { transform: scale(1.18); }
.rm-node:focus-visible .rm-halo { stroke: var(--app-accent); }
.rm-node.is-selected .rm-halo { stroke: var(--app-accent); }
.rm-node.is-selected .rm-label { fill: var(--app-text); font-weight: 650; }
.rm-node.is-pulsing .rm-halo {
  animation: rm-pulse 420ms ease-out 1;
}
.rm-badge circle {
  fill: var(--status-offline);
  stroke: var(--app-surface);
  stroke-width: 1.5;
}
.rm-badge text {
  fill: var(--app-accent-contrast);
  font-size: 9px;
  font-weight: 700;
}
.maplist {
  display: grid;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 420px;
  overflow-y: auto;
}
.maplist button {
  display: grid;
  grid-template-columns: 10px minmax(0, 1fr) auto;
  gap: 4px 8px;
  width: 100%;
  min-height: 44px;
  padding: 8px 10px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-sm);
  background: var(--app-surface);
  color: inherit;
  text-align: left;
  cursor: pointer;
  transition: background-color 160ms ease, border-color 160ms ease;
}
.maplist button:hover { background: var(--app-hover); }
.maplist button.selected {
  border-color: var(--app-accent);
  background: var(--app-accent-soft);
}
.maplist button:focus-visible {
  outline: 2px solid var(--color-focus);
  outline-offset: 2px;
}
.maplist-name {
  font-size: 13px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.maplist-kind,
.maplist-region,
.maplist-status,
.maplist-alerts {
  font-size: 11px;
  color: var(--app-muted);
}
.maplist-alerts { color: var(--status-offline); }
.maplist button small {
  grid-column: 2 / -1;
  color: var(--app-meta);
  font-size: 11px;
}
.maplist-empty {
  display: grid;
  justify-items: center;
  gap: 6px;
  padding: 24px 8px;
  color: var(--app-meta);
  font-size: 12px;
}
@keyframes rm-pulse {
  from { stroke: var(--status-offline); opacity: .9; transform: scale(.85); }
  to { stroke: transparent; opacity: 0; transform: scale(1.5); }
}
@media (prefers-reduced-motion: reduce) {
  .rm-node .rm-dot,
  .rm-node .rm-halo,
  .rm-node .rm-label,
  .maplist button { transition: none; }
  .rm-node.is-pulsing:not(.is-selected) .rm-halo { animation: none; stroke: var(--status-offline); opacity: .9; }
}
@media (max-width: 900px) {
  .mapbody { grid-template-columns: 1fr; }
  .maplist { max-height: 300px; }
  .mapcount { margin-left: 0; }
}
</style>
