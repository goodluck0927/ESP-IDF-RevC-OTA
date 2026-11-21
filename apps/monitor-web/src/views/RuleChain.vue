<script setup>
import { computed, onMounted, reactive, ref } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import RuleExecutionTimeline from '../components/ruleota/RuleExecutionTimeline.vue'
import { api } from '../stores/session'
import { fields, number } from '../format'
import { applyOrder, readOrder, writeOrder } from '../order'
import { detectRuleConflicts } from '../scenes'
import { CONFLICT_ADVICE } from '../collaboration'
import {
  RULE_OPERATORS,
  describeRule,
  ruleActionText,
  ruleChangeLines,
  ruleMissingThreshold,
  parseThreshold,
  simulateRule,
  summarizeRuleChanges,
} from '../rules'

const sensorOptions = Object.entries(fields).map(([value, [label, unit]]) => ({ value, label, unit }))
const actionOptions = [
  { value: 'on', label: '开启' },
  { value: 'off', label: '关闭' },
]

const rules = ref([])
const events = ref([])
const devices = ref([])
const readings = ref({})
const connected = ref({})
const pending = ref([])
const order = ref([])
const loading = ref(true)
const applying = ref(false)
const backendError = ref('')
const error = ref('')
const notice = ref('')
const simulation = ref(null)
const draft = reactive({ sensor: 'temperature', operator: '>', value: '25', target: '', action: 'off' })

const sensorLabel = computed(() => sensorOptions.find(item => item.value === draft.sensor)?.label || draft.sensor)
const targetLabel = computed(() => deviceName.value.get(draft.target) || draft.target || '未选择设备')
const deviceName = computed(() => new Map(devices.value.map(device => [device.role, device.name || device.role])))

// 服务端规则按本地顺序展示；待应用的启停与删除先在界面上体现。
const serverRules = computed(() => applyOrder(rules.value, order.value))
const removedIds = computed(() => new Set(pending.value.filter(change => change.type === 'remove').map(change => change.id)))
const toggleMap = computed(() => {
  const map = new Map()
  for (const change of pending.value) {
    if (change.type === 'enable' || change.type === 'disable') map.set(change.id, change.type === 'enable')
  }
  return map
})
const createdRules = computed(() => pending.value
  .filter(change => change.type === 'create')
  .map(change => ({ ...change.rule, id: change.id, enabled: true, isNew: true, label: change.label })))

const displayRules = computed(() => [
  ...serverRules.value
    .filter(rule => !removedIds.value.has(rule.id))
    .map(rule => ({
      ...rule,
      enabled: toggleMap.value.has(rule.id) ? toggleMap.value.get(rule.id) : rule.enabled,
      staged: toggleMap.value.has(rule.id),
    })),
  ...createdRules.value,
])

const conflicts = computed(() => detectRuleConflicts(displayRules.value))
const conflictIds = computed(() => new Set(conflicts.value.flatMap(item => [item.idA, item.idB])))
const changeSummary = computed(() => summarizeRuleChanges(pending.value))
const changeLines = computed(() => ruleChangeLines(changeSummary.value))
const hasPending = computed(() => pending.value.length > 0)

function describe(rule) {
  return describeRule(rule)
}

function actionText(rule) {
  return ruleActionText(rule, role => deviceName.value.get(role) || role)
}

function applyReply(reply) {
  if (!reply) return
  if (Array.isArray(reply.rules)) rules.value = reply.rules
  if (Array.isArray(reply.events)) events.value = reply.events
  backendError.value = reply.error || ''
}

function stageCreate() {
  error.value = ''
  notice.value = ''
  const parsed = parseThreshold(draft.value)
  if (!parsed.ok) {
    error.value = parsed.message
    return
  }
  const threshold = parsed.value
  if (!draft.target) {
    error.value = '请选择目标设备'
    return
  }
  const rule = {
    sensor: draft.sensor,
    operator: draft.operator,
    threshold,
    target: draft.target,
    action: draft.action,
    enabled: true,
  }
  pending.value = [
    ...pending.value,
    { type: 'create', id: `draft-${Date.now().toString(36)}`, rule, label: describeRule(rule) },
  ]
  notice.value = '规则已加入待应用更改，确认摘要后再写入本机服务。'
}

function stageToggle(rule) {
  error.value = ''
  notice.value = ''
  const nextEnabled = !rule.enabled
  pending.value = [
    ...pending.value.filter(change => !(change.id === rule.id && (change.type === 'enable' || change.type === 'disable'))),
    { type: nextEnabled ? 'enable' : 'disable', id: rule.id, label: describeRule(rule) },
  ]
  notice.value = nextEnabled ? `已暂存启用「${describeRule(rule)}」` : `已暂存停用「${describeRule(rule)}」`
}

function stageRemove(rule) {
  error.value = ''
  notice.value = ''
  if (!window.confirm(`确定删除规则「${describeRule(rule)}」吗？删除后该规则不再自动执行。`)) return
  pending.value = [
    ...pending.value.filter(change => change.id !== rule.id),
    { type: 'remove', id: rule.id, label: describeRule(rule) },
  ]
  notice.value = `已暂存删除「${describeRule(rule)}」`
}

function discardChanges() {
  pending.value = []
  error.value = ''
  notice.value = '已放弃全部待应用更改'
}

function reorder(index, offset) {
  const next = [...displayRules.value]
  const target = index + offset
  if (target < 0 || target >= next.length) return
  const [item] = next.splice(index, 1)
  next.splice(target, 0, item)
  // 只把服务端已存在的规则写入本地顺序，待创建的新规则留在末尾。
  order.value = next.filter(rule => !rule.isNew).map(rule => rule.id)
  writeOrder('rules', order.value)
}

async function applyChanges() {
  if (!pending.value.length) return
  applying.value = true
  error.value = ''
  notice.value = ''
  const failures = []
  const conflicts = []
  for (const change of pending.value) {
    try {
      if (change.type === 'create') {
        applyReply(await api('rules', { ...change.rule, enabled: true }))
      } else if (change.type === 'enable' || change.type === 'disable') {
        applyReply(await api(`rules/${change.id}`, { enabled: change.type === 'enable' }, 'PATCH'))
      } else if (change.type === 'remove') {
        applyReply(await api(`rules/${change.id}`, undefined, 'DELETE'))
      }
    } catch (e) {
      // 409 表示配置已被他人修改：保留待应用更改，不自动覆盖对方改动。
      if (e?.status === 409) {
        conflicts.push(`${change.label}：${e.message || '配置已被他人修改'}`)
      } else {
        failures.push(`${change.label}：${e.message}`)
      }
    }
  }
  if (conflicts.length) {
    pending.value = pending.value.filter(change => !conflicts.some(item => item.startsWith(change.label)))
  } else {
    pending.value = []
  }
  applying.value = false
  if (conflicts.length) {
    error.value = `部分更改存在版本冲突，未写入：${conflicts.join('；')}。${CONFLICT_ADVICE.VERSION_CONFLICT}`
  } else if (failures.length) {
    error.value = `部分更改未能写入：${failures.join('；')}`
  } else {
    notice.value = '待应用更改已全部写入本机服务'
    await loadRules()
  }
}

function runSimulation(rule) {
  error.value = ''
  simulation.value = simulateRule(rule, {
    readings: readings.value,
    connected: connected.value,
    deviceName: role => deviceName.value.get(role) || role,
  })
  notice.value = '模拟测试完成，未改变任何真实设备'
}

async function loadRules() {
  applyReply(await api('rules'))
}

async function loadDevices() {
  const reply = await api('devices')
  devices.value = reply.devices || []
  if (!devices.value.some(device => device.role === draft.target)) {
    draft.target = devices.value[0]?.role || ''
  }
}

async function loadContext() {
  try {
    const reply = await api('dashboard')
    // 汇总所有采集端点的读数，规则模拟只做判定，不下发命令。
    readings.value = Object.assign({}, ...(reply.sensors || []).map(sensor => sensor.readings || {}))
    connected.value = Object.fromEntries((reply.devices || []).map(device => [device.role, device.connected]))
  } catch {
    readings.value = {}
    connected.value = {}
  }
}

onMounted(async () => {
  order.value = readOrder('rules')
  try {
    await Promise.all([loadDevices(), loadContext(), loadRules()])
  } catch (e) {
    backendError.value = e.message
  } finally {
    loading.value = false
  }
})
</script>

<template>
  <section class="panel">
    <div class="panelhead">
      <div>
        <h2>自动化规则链</h2>
        <p>{{ displayRules.length }} 条规则 · 保存于本机控制台</p>
      </div>
      <UiIcon name="grid" :size="18" />
    </div>

    <form class="ruleform" @submit.prevent="stageCreate">
      <label>
        条件字段
        <select v-model="draft.sensor">
          <option v-for="option in sensorOptions" :key="option.value" :value="option.value">
            {{ option.label }}
          </option>
        </select>
      </label>
      <label>
        判定
        <select v-model="draft.operator">
          <option v-for="operator in RULE_OPERATORS" :key="operator" :value="operator">{{ operator }}</option>
        </select>
      </label>
      <label>
        阈值
        <input v-model.trim="draft.value" inputmode="decimal" autocomplete="off" />
      </label>
      <label>
        目标设备
        <select v-model="draft.target">
          <option v-for="device in devices" :key="device.role" :value="device.role">
            {{ device.name || device.role }}
          </option>
        </select>
      </label>
      <label>
        执行动作
        <select v-model="draft.action">
          <option v-for="option in actionOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
        </select>
      </label>
      <button class="m-button primary" type="submit" :disabled="applying">加入待应用更改</button>
    </form>

    <p class="rulepreview">{{ sensorLabel }} {{ draft.operator }} {{ draft.value }} → {{ targetLabel }} {{ draft.action === 'on' ? '开启' : '关闭' }}</p>
    <p v-if="backendError" class="rulefeedback bad">规则服务：{{ backendError }}</p>
    <p v-if="error" class="rulefeedback bad" role="alert">{{ error }}</p>
    <p v-else-if="notice" class="rulefeedback good" role="status">{{ notice }}</p>

    <p v-if="conflicts.length" class="rulefeedback bad" role="status">
      检测到 {{ conflicts.length }} 处规则冲突：{{ conflicts.map(item => item.message).join('；') }}
    </p>

    <div v-if="hasPending" class="rulechanges">
      <div class="rulechanges-head">
        <strong>保存前变更摘要</strong>
        <div class="rulechanges-actions">
          <button type="button" class="m-button primary" :disabled="applying" @click="applyChanges">
            {{ applying ? '应用中…' : '应用更改' }}
          </button>
          <button type="button" class="m-button" :disabled="applying" @click="discardChanges">放弃更改</button>
        </div>
      </div>
      <ul v-if="changeLines.length" class="rulechanges-list">
        <li v-for="line in changeLines" :key="line">{{ line }}</li>
      </ul>
      <p v-else class="rulechanges-empty">暂无待应用的更改。</p>
    </div>

    <div v-if="displayRules.length" class="rulelist">
      <div
        v-for="(rule, index) in displayRules"
        :key="rule.id"
        class="ruleitem"
        :class="{ 'is-conflict': conflictIds.has(rule.id), 'is-staged': rule.staged || rule.isNew }"
      >
        <div class="ruleitem-main">
          <strong>{{ describe(rule) }}</strong>
          <span class="rule-action">{{ actionText(rule) }}</span>
          <small v-if="rule.isNew" class="rule-tag is-new">待新增</small>
          <small v-else-if="rule.staged" class="rule-tag">待应用</small>
          <small v-if="conflictIds.has(rule.id)" class="rule-tag is-conflict">规则冲突</small>
          <small v-if="ruleMissingThreshold(rule)" class="rule-tag is-missing">阈值未设置</small>
        </div>
        <div class="ruleitem-tools">
          <button type="button" class="ruleorder" :disabled="index === 0 || rule.isNew" aria-label="将规则上移" @click="reorder(index, -1)">上移</button>
          <button type="button" class="ruleorder" :disabled="index === displayRules.length - 1 || rule.isNew" aria-label="将规则下移" @click="reorder(index, 1)">下移</button>
          <button type="button" class="ruleorder" @click="runSimulation(rule)">模拟测试</button>
        </div>
        <label class="ruleswitch">
          <input type="checkbox" :checked="rule.enabled" @change="stageToggle(rule)" />
          <small>{{ rule.enabled ? '启用' : '停用' }}</small>
        </label>
        <button class="ruledelete" type="button" @click="stageRemove(rule)">删除</button>
      </div>
    </div>
    <p v-else-if="!loading" class="blank">还没有规则。添加条件后，条件满足时会自动执行。</p>

    <div v-if="simulation" class="rulesimulation">
      <h3>模拟执行时间线</h3>
      <RuleExecutionTimeline :steps="simulation.steps" />
    </div>

    <div class="panelhead rulehistoryhead">
      <div>
        <h3>自动触发记录</h3>
        <p>最近 {{ events.length }} 次条件满足后的执行结果</p>
      </div>
    </div>
    <div v-if="events.length" class="rulelist">
      <div v-for="event in events" :key="event.at + '-' + event.seq" class="ruleitem">
        <div class="ruleitem-main">
          <strong>{{ describe(event) }}</strong>
          <span class="rule-action">{{ actionText(event) }}</span>
        </div>
        <span class="rulestatus">{{ event.ok ? '已确认' : '未确认' }}</span>
        <small>{{ number(event.threshold) }}</small>
      </div>
    </div>
    <p v-else class="blank">暂无自动触发记录</p>
  </section>
</template>

<style>
@media (prefers-reduced-motion: reduce) {
  .ruleitem { transition: none; }
}

.ruleform {
  display: grid;
  grid-template-columns: minmax(130px, 1.1fr) minmax(90px, .7fr) minmax(100px, .9fr) minmax(130px, 1.1fr) minmax(100px, .9fr) auto;
  gap: 10px;
  align-items: end;
  padding: 0 18px 12px;
}

.ruleform label {
  display: grid;
  gap: 5px;
  font-size: 12px;
}

.ruleform select,
.ruleform input {
  min-height: 44px;
  width: 100%;
}

.rulepreview,
.rulefeedback {
  margin: 0 18px 8px;
  color: var(--app-meta);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.rulefeedback.good {
  color: var(--app-accent);
}

.rulefeedback.bad {
  color: var(--danger);
}

.rulechanges {
  display: grid;
  gap: 8px;
  margin: 0 18px 12px;
  padding: 12px 14px;
  border: 1px solid var(--app-border);
  border-left: 3px solid var(--app-accent);
  border-radius: var(--radius-md);
  background: var(--app-surface-2);
}

.rulechanges-head {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
  justify-content: space-between;
}

.rulechanges-head strong {
  font-size: var(--font-sm);
}

.rulechanges-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.rulechanges-list {
  display: grid;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
  color: var(--app-muted);
  font-size: var(--font-xs);
}

.rulechanges-empty {
  margin: 0;
  color: var(--app-muted);
  font-size: var(--font-xs);
}

.rulelist {
  padding: 4px 18px 12px;
}

.ruleitem {
  display: grid;
  grid-template-columns: minmax(200px, 1.4fr) minmax(150px, auto) minmax(82px, auto) minmax(66px, auto);
  gap: 14px;
  align-items: center;
  padding: 10px 0;
  border-top: 1px solid var(--app-border);
  transition: background-color 200ms ease, opacity 200ms ease;
}

.ruleitem.is-conflict {
  background: var(--danger-soft);
}

.ruleitem.is-staged .ruleitem-main strong {
  color: var(--app-accent);
}

.ruleitem-main {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.ruleitem-main strong {
  font-size: var(--font-sm);
}

.rule-action {
  color: var(--app-muted);
  font-size: var(--font-xs);
  overflow-wrap: anywhere;
}

.rule-tag {
  justify-self: start;
  padding: 1px 8px;
  border-radius: var(--radius-pill);
  background: var(--app-accent-soft);
  color: var(--app-accent);
  font-size: 11px;
}

.rule-tag.is-conflict {
  background: var(--danger-soft);
  color: var(--danger);
}

.rule-tag.is-missing {
  background: var(--warning-soft, var(--app-accent-soft));
  color: var(--warning, var(--app-accent));
}

.ruleitem-tools {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.ruleswitch {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}

.ruleswitch input {
  min-width: 44px;
  min-height: 44px;
}

.ruleorder,
.ruledelete {
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-sm);
  background: var(--app-surface);
  color: var(--app-text);
  cursor: pointer;
  font-size: var(--font-xs);
}

.ruleorder:disabled,
.ruledelete:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.ruledelete {
  border-color: var(--danger-border);
  background: var(--danger-soft);
  color: var(--danger);
}

.rulesimulation {
  display: grid;
  gap: 10px;
  margin: 0 18px 12px;
  padding: 12px 14px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-md);
  background: var(--app-surface-2);
}

.rulesimulation h3 {
  margin: 0;
  font-size: var(--font-sm);
}

.rulestatus {
  font-size: 12px;
  color: var(--app-muted);
}

@media (max-width: 900px) {
  .ruleform { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .ruleform .m-button { grid-column: 1 / -1; }
  .ruleitem {
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 8px 12px;
  }
  .ruleitem-main { grid-column: 1 / -1; }
}
@media (max-width: 520px) {
  .ruleform { grid-template-columns: 1fr; }
}
</style>
