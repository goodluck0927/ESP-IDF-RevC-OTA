<script setup>
import { computed, onMounted, reactive, ref, watch } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import RuleExecutionTimeline from '../components/ruleota/RuleExecutionTimeline.vue'
import { api } from '../stores/session'
import { endpoint, fields, number, stamp } from '../format'
import { applyOrder, readOrder, writeOrder } from '../order'
import { detectRuleConflicts } from '../scenes'
import { CONFLICT_ADVICE } from '../collaboration'
import {
  RULE_OPERATORS,
  RULE_SOURCE_LABELS,
  describeRuleWithSource,
  ruleActionText,
  ruleChangeLines,
  ruleEndpointMissing,
  ruleMissingThreshold,
  ruleSourceBadgeLabel,
  ruleSourceKind,
  parseThreshold,
  simulateRule,
  summarizeRuleChanges,
} from '../rules'

const props = defineProps({ metric: String, sourceDevice: String })
const activeMetric = ref('')
watch(() => [props.metric, props.sourceDevice], ([metric]) => {
  activeMetric.value = fields[metric] ? metric : ''
}, { immediate: true })

const sensorOptions = Object.entries(fields).map(([value, [label, unit]]) => ({ value, label, unit }))
const actionOptions = [
  { value: 'on', label: '开启' },
  { value: 'off', label: '关闭' },
]

const rules = ref([])
const events = ref([])
const devices = ref([])
const sensors = ref([])
const configuredEndpoints = ref([])
const simulating = ref(false)
const connected = ref({})
const pending = ref([])
const order = ref([])
const loading = ref(true)
const applying = ref(false)
const backendError = ref('')
const error = ref('')
const notice = ref('')
const simulation = ref(null)
const draft = reactive({ sensor: 'temperature', operator: '>', value: '25', target: '', action: 'off', sensorId: '' })

const draftSensor = computed(() => fields[draft.sensor])
const targetLabel = computed(() => deviceName.value.get(draft.target) || draft.target || '未选择设备')
const deviceName = computed(() => new Map(devices.value.map(device => [device.role, device.name || device.role])))

const knownEndpoints = computed(() => {
  const endpoints = new Map(configuredEndpoints.value.map(item => [item.id, {
    ...item,
    fresh: false,
    readings: Object.fromEntries(item.fields.map(field => [field, null])),
  }]))
  for (const sensor of sensors.value) {
    if (!sensor?.id) continue
    const registered = endpoints.get(sensor.id)
    endpoints.set(sensor.id, {
      ...sensor,
      readings: { ...registered?.readings, ...sensor.readings },
    })
  }
  return [...endpoints.values()]
})

const conditionOptions = computed(() => sensorOptions.flatMap(option => [
  { ...option, label: option.value === 'illuminance' ? `${option.label} · 任一端点` : option.label },
  ...knownEndpoints.value.filter(sensor => option.value in sensor.readings).map(sensor => ({
    value: `${option.value}|${sensor.id}`,
    label: `${option.label} · ${sensor.connector} / ${sensor.address}（${sensor.id}）${sensor.fresh === false ? ' · 暂无实时读数' : ''}`,
  })),
]))
const conditionValue = computed({
  get: () => draft.sensorId ? `${draft.sensor}|${draft.sensorId}` : draft.sensor,
  set(value) {
    const [field, source = ''] = value.split('|')
    draft.sensor = field
    draft.sensorId = source
  },
})
const draftEndpointLabel = computed(() => {
  const sensor = knownEndpoints.value.find(item => item.id === draft.sensorId)
  return sensor ? endpoint(sensor) : `端点 ${draft.sensorId}（当前不可见）`
})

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

const matchesMetric = rule => !activeMetric.value || rule.sensor === activeMetric.value
const visibleRules = computed(() => displayRules.value.filter(matchesMetric))
const visibleEvents = computed(() => events.value.filter(matchesMetric))

const conflicts = computed(() => detectRuleConflicts(displayRules.value))
const conflictIds = computed(() => new Set(conflicts.value.flatMap(item => [item.idA, item.idB])))
const changeSummary = computed(() => summarizeRuleChanges(pending.value))
const changeLines = computed(() => ruleChangeLines(changeSummary.value))
const hasPending = computed(() => pending.value.length > 0)

function describe(rule) {
  return describeRuleWithSource(rule, knownEndpoints.value)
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
  // 采集端点可选：留空沿用旧行为（任一端点上报即触发）。一旦选择就必须是
  // 当前确实上报该条件字段的端点，否则这条规则永远不会触发，界面不予暂存。
  if (draft.sensorId && !conditionOptions.value.some(option => option.value === conditionValue.value)) {
    error.value = `采集端点无效：${draft.sensorId} 未上报当前条件字段或已不可见`
    return
  }
  const rule = {
    sensor: draft.sensor,
    operator: draft.operator,
    threshold,
    target: draft.target,
    action: draft.action,
    enabled: true,
    sensorId: draft.sensorId,
  }
  pending.value = [
    ...pending.value,
    { type: 'create', id: `draft-${Date.now().toString(36)}`, rule, label: describe(rule) },
  ]
  notice.value = '规则已加入待应用更改，确认摘要后再写入本机服务。'
}

function stageToggle(rule) {
  error.value = ''
  notice.value = ''
  const nextEnabled = !rule.enabled
  pending.value = [
    ...pending.value.filter(change => !(change.id === rule.id && (change.type === 'enable' || change.type === 'disable'))),
    { type: nextEnabled ? 'enable' : 'disable', id: rule.id, label: describe(rule) },
  ]
  notice.value = nextEnabled ? `已暂存启用「${describe(rule)}」` : `已暂存停用「${describe(rule)}」`
}

function stageRemove(rule) {
  error.value = ''
  notice.value = ''
  if (!window.confirm(`确定删除规则「${describe(rule)}」吗？删除后该规则不再自动执行。`)) return
  pending.value = [
    ...pending.value.filter(change => change.id !== rule.id),
    { type: 'remove', id: rule.id, label: describe(rule) },
  ]
  notice.value = `已暂存删除「${describe(rule)}」`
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

async function runSimulation(rule) {
  if (simulating.value) return
  error.value = ''
  simulating.value = true
  await loadContext()
  simulating.value = false
  simulation.value = simulateRule(rule, {
    sensors: knownEndpoints.value,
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
    sensors.value = reply.sensors || []
    configuredEndpoints.value = reply.sensorEndpoints || []
    connected.value = Object.fromEntries((reply.devices || []).map(device => [device.role, device.connected]))
  } catch {
    sensors.value = []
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
  <section class="panel rulechain">
    <header class="ruleheading">
      <UiIcon name="nodes" :size="24" />
      <div>
        <h2>自动化规则链</h2>
        <p>规则保存在本机控制台</p>
      </div>
    </header>

    <div v-if="activeMetric" class="rulepreview">
      <p>指标筛选：{{ fields[activeMetric][0] }}<template v-if="sourceDevice"> · 异常来源 {{ sourceDevice }}</template></p>
      <p>下方显示该指标的规则与历史回执。请核对触发时间和目标设备。</p>
      <button type="button" class="m-button small" @click="activeMetric = ''">显示全部规则</button>
    </div>

    <form class="ruleform" @submit.prevent="stageCreate">
      <h3>新建规则</h3>
      <label class="m-field rule-wide">
        条件字段
        <select v-model="conditionValue">
          <option v-for="option in conditionOptions" :key="option.value" :value="option.value">
            {{ option.label }}
          </option>
        </select>
      </label>
      <label class="m-field">
        比较方式
        <select v-model="draft.operator">
          <option v-for="operator in RULE_OPERATORS" :key="operator" :value="operator">{{ operator }}</option>
        </select>
      </label>
      <label class="m-field">
        阈值（{{ draftSensor[1] }}）
        <input class="m-input" v-model.trim="draft.value" inputmode="decimal" autocomplete="off" />
      </label>
      <label class="m-field rule-wide">
        目标设备
        <select v-model="draft.target" :title="targetLabel">
          <option v-for="device in devices" :key="device.role" :value="device.role">
            {{ device.name || device.role }}
          </option>
        </select>
      </label>
      <label class="m-field rule-wide">
        执行动作
        <select v-model="draft.action">
          <option v-for="option in actionOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
        </select>
      </label>
      <div class="ruleform-foot">
        <p>当 <strong>{{ draftSensor[0] }} {{ draft.operator }} {{ draft.value || '…' }} {{ draftSensor[1] }}</strong>，则{{ draft.action === 'on' ? '开启' : '关闭' }} <strong>{{ targetLabel }}</strong>
          <template v-if="draft.sensorId"><template> · </template><strong>{{ draftEndpointLabel }}</strong></template>
        </p>
        <button class="m-button primary" type="submit" :disabled="applying">加入待应用更改</button>
      </div>
    </form>
    <p v-if="backendError" class="rulefeedback bad">规则服务：{{ backendError }}</p>
    <p v-if="error" class="rulefeedback bad" role="alert">{{ error }}</p>
    <p v-else-if="notice" class="rulefeedback good" role="status">{{ notice }}</p>

    <p v-if="conflicts.length" class="rulefeedback bad" role="status">
      检测到 {{ conflicts.length }} 处规则冲突：{{ conflicts.map(item => item.message).join('；') }}
    </p>

    <div v-if="hasPending" class="rulechanges rulebox">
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
      <p v-else class="rulechanges-list">暂无待应用的更改。</p>
    </div>

    <h3 class="rulelist-heading">规则列表 <small>{{ visibleRules.length }} 条</small></h3>
    <div v-if="visibleRules.length" class="rulelist">
      <div
        v-for="(rule, index) in visibleRules"
        :key="rule.id"
        class="ruleitem"
        :class="{ 'is-conflict': conflictIds.has(rule.id), 'is-staged': rule.staged || rule.isNew }"
      >
        <div class="ruleitem-main">
          <strong>{{ describe(rule) }}</strong>
          <span class="rule-action">→ {{ actionText(rule) }}</span>
          <small v-if="rule.isNew" class="pill good">待新增</small>
          <small v-else-if="rule.staged" class="pill warn">待应用</small>
          <small class="pill" :class="ruleSourceKind(rule) === 'legacy' ? 'source-legacy' : 'source-endpoint'">
            {{ ruleSourceBadgeLabel(rule) }}
          </small>
          <small v-if="ruleEndpointMissing(rule, knownEndpoints)" class="pill bad">端点不可见</small>
          <small v-if="conflictIds.has(rule.id)" class="pill bad">规则冲突</small>
          <small v-if="ruleMissingThreshold(rule)" class="pill warn">阈值未设置</small>
        </div>
        <div class="ruleitem-tools">
          <button type="button" class="m-button ghost ruleswitch" role="switch" :aria-checked="rule.enabled"
            :aria-label="'启用规则 ' + describe(rule)" @click="stageToggle(rule)">
            <span class="ruleswitch-track" aria-hidden="true"></span>
            <span aria-hidden="true">{{ rule.enabled ? '启用' : '停用' }}</span>
          </button>
          <button type="button" class="m-button" @click="runSimulation(rule)" :disabled="simulating"><UiIcon name="play" :size="14" />模拟测试</button>
          <button type="button" class="iconbutton" :disabled="activeMetric || index === 0 || rule.isNew" aria-label="将规则上移" title="上移" @click="reorder(index, -1)">↑</button>
          <button type="button" class="iconbutton" :disabled="activeMetric || index === visibleRules.length - 1 || rule.isNew" aria-label="将规则下移" title="下移" @click="reorder(index, 1)">↓</button>
          <button class="iconbutton ruledelete" type="button" aria-label="删除规则" title="删除" @click="stageRemove(rule)"><UiIcon name="trash" :size="16" /></button>
        </div>
      </div>
    </div>
    <p v-else-if="!loading" class="rulepreview">{{ activeMetric ? '该指标暂无规则。' : '还没有规则。添加条件后，条件满足时会自动执行。' }}</p>

    <div v-if="simulation" class="rulebox">
      <h3>模拟执行时间线</h3>
      <RuleExecutionTimeline :steps="simulation.steps" />
    </div>

    <div class="rulelist-heading">
      <div>
        <h3>自动触发记录</h3>
        <p>最近 {{ visibleEvents.length }} 次条件满足后的执行结果</p>
      </div>
    </div>
    <div v-if="visibleEvents.length" class="rulelist">
      <div v-for="event in visibleEvents" :key="`${event.id}-${event.at}-${event.seq}`" class="ruleitem ruleevent">
        <div class="ruleitem-main">
          <strong>{{ describe(event) }}</strong>
          <span class="rule-action">{{ actionText(event) }}</span>
        </div>
        <span class="pill" :class="event.ok ? 'good' : 'bad'">{{ event.ok ? '设备已确认' : '执行未确认' }}</span>
        <small>{{ stamp(event.at) }}<template v-if="Number.isFinite(event.value)"> · 触发读数 {{ number(event.value) }} {{ fields[event.sensor]?.[1] }}</template>
          <template v-if="event.sensorId"> · 触发端点 {{ event.sensorId }}</template>

        </small>
      </div>
    </div>
    <p v-else class="rulepreview">暂无自动触发记录</p>
  </section>
</template>

<style>
.rulechain {
  max-width: 1120px;
  margin-inline: auto;
  padding: clamp(16px, 3vw, 32px);
}
.rulechain h3 { font-size: var(--font-sm); }
.ruleheading, .ruleform-foot, .rulelist-heading, .ruleitem-tools {
  display: flex;
  align-items: center;
  gap: 8px;
}
.ruleheading { gap: 12px; margin-bottom: 24px; }
.ruleheading svg { color: var(--app-accent); flex: none; }
.ruleheading h2 { font-size: 20px; }
.ruleheading p, .rulelist-heading small, .rulelist-heading p { color: var(--app-muted); font-size: var(--font-xs); }
.ruleform {
  display: grid;
  grid-template-columns: 1.25fr .95fr 1fr 1.8fr 1fr;
  gap: 12px;
  padding: 16px;
  border: 1px solid var(--app-border);
  border-radius: 16px;
  background: var(--app-surface-2);
}
.ruleform h3, .ruleform-foot { grid-column: 1 / -1; }
.ruleform h3, .rulelist-heading h3, .rulebox h3 { margin: 0; }
.ruleform label { min-width: 0; }
.ruleform :is(select, input) {
  width: 100%;
  min-width: 0;
  text-overflow: ellipsis;
}
.ruleform-foot {
  flex-wrap: wrap;
  justify-content: space-between;
  padding-top: 12px;
  border-top: 1px solid var(--app-border);
}
.ruleform-foot p { flex: 1 1 200px; color: var(--app-muted); font-size: var(--font-xs); overflow-wrap: anywhere; }
.ruleform-foot strong { color: var(--app-text); }
.rulepreview, .rulefeedback { margin-block: 8px 12px; color: var(--app-muted); font-size: var(--font-xs); overflow-wrap: anywhere; }
.rulefeedback.good { color: var(--app-accent); }
.rulefeedback.bad { color: var(--danger); }
.rulebox {
  padding: 12px;
  margin-block: 12px;
  border: 1px solid var(--app-border);
  border-radius: 12px;
  background: var(--app-surface-2);
  overflow-wrap: anywhere;
}
.rulechanges-head, .rulechanges-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.rulechanges-head { justify-content: space-between; }
.rulechanges-list { margin: 8px 0 0; padding: 0; list-style: none; color: var(--app-muted); font-size: var(--font-xs); }
.rulelist-heading { margin-block: 24px 8px; }
.rulelist { display: grid; gap: 8px; }
.ruleitem {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 16px;
  padding: 12px;
  border: 1px solid var(--app-border);
  border-radius: 12px;
}
.ruleitem.is-conflict { border-color: var(--danger-border); }
.ruleitem-main { display: flex; flex-wrap: wrap; gap: 4px 8px; flex: 1 1 210px; min-width: 0; }
.ruleitem-main strong { flex-basis: 100%; font-size: var(--font-sm); font-variant-numeric: tabular-nums; }
.rule-action { color: var(--app-muted); font-size: var(--font-xs); overflow-wrap: anywhere; }
.ruleitem-tools { flex-wrap: wrap; gap: 4px; }
.rulechain .ruledelete:not(:disabled):hover { color: var(--danger); background: var(--danger-soft); }
.ruleswitch-track { display: flex; align-items: center; width: 36px; height: 20px; padding: 3px; border: 1px solid currentColor; border-radius: var(--radius-pill); }
.ruleswitch-track::after { content: ''; width: 12px; height: 12px; border-radius: 50%; background: currentColor; }
.ruleswitch[aria-checked='true'] { color: var(--app-accent); }
.ruleswitch[aria-checked='true'] .ruleswitch-track { justify-content: flex-end; background: var(--app-accent-soft); }
.ruleevent small { color: var(--app-muted); }
.pill.source-legacy { color: var(--app-muted); border-style: dashed; }
.pill.source-endpoint { color: var(--app-accent); }
@media (max-width: 740px) {
  .ruleform { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .rule-wide { grid-column: 1 / -1; }
}
@media (max-width: 460px) {
  .ruleform-foot .m-button { width: 100%; }
  .ruleitem-tools { width: 100%; }
  .ruleitem-tools .m-button { padding-inline: 4px; }
}
</style>
