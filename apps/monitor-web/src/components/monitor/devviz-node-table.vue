<template>
  <div class="tablewrap">
    <table>
      <thead>
        <tr>
          <th scope="col" :aria-sort="sortKey === 'name' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'">
            <button type="button" class="sorthead" @click="toggleSort('name')">设备<UiIcon name="chevron" :size="11" :class="{ active: sortKey === 'name' }" /></button>
          </th>
          <th scope="col">连接</th>
          <th v-if="ownerNames" scope="col">所有者</th>
          <th scope="col">最新状态</th>
          <th scope="col">上报时间</th>
          <th v-if="manageable" scope="col">管理</th>
        </tr>
      </thead>
      <TransitionGroup name="table-row" tag="tbody">
        <tr v-for="n in sortedNodes" :key="n.id" class="device-row" :class="{ manageable: n.kind === '继电器' }">
          <td>
            <button v-if="onInspect" type="button" class="devviz-name devviz-name-button" @click="onInspect(n.id, $event.currentTarget)">{{ n.name }}</button>
            <strong v-else class="devviz-name">{{ n.name }}</strong>
            <small>{{ n.kind }} · {{ n.id }}</small>
          </td>
          <td>
            <span class="pill status-pill" :class="statusTone(n)"><i class="dot" :class="statusTone(n)" />{{ n.status }}</span>
            <span
              v-if="n.quality && n.quality.quality !== 'ok'"
              class="pill quality-pill"
              :class="`quality-${n.quality.tone}`"
              :title="qualityHint(n)"
            ><i class="dot" />{{ n.quality.label }}</span>
          </td>
          <td v-if="ownerNames"><small class="devviz-owner">{{ ownerNames[n.owner || ''] || '管理员' }}</small></td>
          <td class="devviz-detail">{{ n.detail }}</td>
          <td>
            {{ stamp(n.seen) }}
            <small v-if="n.seen">{{ age(n.seen, now) }}{{ n.pace ? ' · ' + n.pace : '' }}</small>
          </td>
          <td v-if="manageable">
            <select
              v-if="canTransfer && owners.length"
              class="devviz-owner-select"
              :value="n.owner || ''"
              :aria-label="`转移设备 ${n.name} 的归属`"
              :disabled="isBusy(transferKey(n.id))"
              :title="isBusy(transferKey(n.id)) ? '转移中…' : undefined"
              @change="$emit('transfer', { role: n.id, ownerUserId: $event.target.value })"
            >
              <option value="">未归属</option>
              <option v-for="owner in owners" :key="owner.id" :value="owner.id">{{ owner.name }}</option>
            </select>
            <small v-if="isBusy(transferKey(n.id))" class="devviz-owner-pending">转移中…</small>
            <button
              v-if="n.kind === '继电器'"
              class="m-button small danger"
              :disabled="isBusy(removeKey(n.id))"
              :aria-label="`删除设备 ${n.name}`"
              @click="$emit('remove', data.devices.find(device => device.role === n.id))"
            >
              {{ removeText(n) }}
            </button>
            <small v-else>自动发现</small>
          </td>
        </tr>
      </TransitionGroup>
    </table>
  </div>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import UiIcon from '../UiIcon.vue'
import { age, stamp } from '../../format'
import { describeQuality } from '../../quality-marks.js'
import { busyKeyFor } from '../../operation-busy.js'

const props = defineProps({
  nodes: { type: Array, required: true },
  data: { type: Object, required: true },
  now: { type: Number, required: true },
  connected: { type: Boolean, default: false },
  stale: { type: Boolean, default: false },
  ownerNames: { type: Object, default: null },
  owners: { type: Array, default: () => [] },
  canTransfer: { type: Boolean, default: false },
  // 进行中的操作 key 快照（来自共享 operation-busy 的 tracker）。
  // 只禁用"自己那一行的那个操作"，其它行照常可用；不再用单一布尔量锁死整张表。
  busyKeys: { type: Array, default: () => [] },
  manageable: { type: Boolean, default: false },
  onInspect: Function,
})
defineEmits(['remove', 'transfer'])

const sortKey = ref('')
const sortDir = ref('asc')
const sortable = computed(() => (props.nodes.length > 20))

const sortedNodes = computed(() => {
  if (!sortKey.value || !sortable.value) return props.nodes
  const key = sortKey.value
  const dir = sortDir.value === 'asc' ? 1 : -1
  return [...props.nodes].sort((a, b) => {
    const av = a[key]
    const bv = b[key]
    if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir
    return String(av).localeCompare(String(bv), 'zh-CN') * dir
  })
})

// 进行中的操作按 key 判断：只有"自己那一行的那个操作"会被禁用。
function isBusy(key) {
  return props.busyKeys.includes(key)
}

// 行内 key 与父视图保持同一命名规则：transfer:<role> / remove:<role>。
function transferKey(id) {
  return busyKeyFor('transfer', id)
}

function removeKey(id) {
  return busyKeyFor('remove', id)
}

// 删除按钮的进行中文案：只有正在跑的那一个按钮切换文案。
function removeText(node) {
  return isBusy(removeKey(node.id)) ? '删除中…' : '删除'
}

function toggleSort(key) {
  if (!sortable.value) return
  if (sortKey.value === key) {
    sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
  } else {
    sortKey.value = key
    sortDir.value = 'asc'
  }
}

watch(() => props.nodes.length, (len) => {
  if (!sortable.value && sortKey.value) sortKey.value = ''
})

function statusTone(node) {
  if (node.fresh && props.connected) return 'good'
  if (node.status.includes('过期') || node.status.includes('待确认') || node.status.includes('延迟') || node.status.includes('待遥测')) return 'amber'
  if (node.status === '离线' || node.status.includes('超时') || node.status.includes('失败')) return 'bad'
  return 'neutral'
}

// 质量提示说明「发生了什么」与「下一步怎么做」，悬停即可读到，不打断表格浏览。
function qualityHint(node) {
  return describeQuality(node.quality, { name: node.name })
}
</script>

<style scoped>
.sorthead {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 4px 0;
  min-height: 44px;
  min-width: 44px;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.sorthead .active { opacity: 1; }
.sorthead .chevron { opacity: 0; transition: opacity 120ms ease; }
.device-row { transition: background-color 160ms ease; }
.device-row:nth-child(even) { background: var(--app-surface-2, #f7f8f7); }
.device-row:hover { background: var(--app-hover, #eef2f0); }
.device-row:focus-within { outline: 2px solid var(--app-accent, #29674f); outline-offset: -2px; }
.table-row-enter-active, .table-row-leave-active { transition: opacity 180ms ease; }
.devviz-name { overflow-wrap: anywhere; }
.devviz-name-button { min-height: 44px; padding: 0; border: 0; background: transparent; color: var(--app-accent); text-align: start; font-weight: 650; cursor: pointer; }
.devviz-owner { color: var(--app-muted); }
.devviz-owner-select {
  display: block;
  width: 100%;
  min-height: 44px;
  margin-bottom: 6px;
  padding: 0 8px;
  border: 1px solid var(--app-border, #dce1de);
  border-radius: 8px;
  background: var(--app-surface-2, #fafbfa);
  color: var(--app-text, #202624);
  font-size: 12px;
}
.devviz-owner-pending { color: var(--app-muted); font-size: 11px; }
.devviz-detail { overflow-wrap: anywhere; }
</style>
