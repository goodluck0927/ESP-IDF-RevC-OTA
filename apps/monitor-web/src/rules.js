// 规则链纯逻辑：条件判定、执行模拟与保存前变更摘要。
// 与后端 runtime.py 的规则结构保持一致：
//   rule = { id, sensor, operator, threshold, target, action, enabled }
// 模拟只在内存中推演，绝不下发真实设备命令。

import { fields, endpoint } from './format.js'

export const RULE_OPERATORS = ['>', '<', '>=', '<=', '=']

export const RULE_CHANGE_LABELS = {
  create: '新增',
  enable: '启用',
  disable: '停用',
  remove: '删除',
  reorder: '顺序调整',
}

export function ruleSensorLabel(rule) {
  const sensor = fields[rule?.sensor]
  return sensor ? sensor[0] : rule?.sensor || '未知指标'
}

export function ruleUnit(rule) {
  const sensor = fields[rule?.sensor]
  return sensor ? sensor[1] : ''
}

/**
 * 规则绑定的采集端点 ID：空串表示未绑定。
 * 后端 clean_rule 把缺省、null 与空串统一规范化为空串，界面据此识别旧规则来源。
 */
export function ruleSourceSensorId(rule) {
  return typeof rule?.sensorId === 'string' ? rule.sensorId : ''
}

/** 旧规则没有端点绑定，任一端点上报都会触发；这是它与新规则的区分点。 */
export function ruleSourceKind(rule) {
  return ruleSourceSensorId(rule) ? 'endpoint' : 'legacy'
}

export const RULE_SOURCE_LABELS = Object.freeze({
  legacy: '历史规则 · 任一端点',
  endpoint: '采集端点',
})

/** 列表徽标用短标签：完整端点已出现在规则描述里，徽标只区分来源，避免重复显示。 */
export const RULE_SOURCE_BADGE_LABELS = Object.freeze({
  legacy: '历史规则',
  endpoint: '端点绑定',
})

export function ruleSourceBadgeLabel(rule) {
  return RULE_SOURCE_BADGE_LABELS[ruleSourceKind(rule)]
}

/**
 * 端点来源标签：优先用 dashboard.sensors 里该端点 id 对应的接口/地址标签，
 * 端点已不可见时如实显示端点 ID，绝不为旧规则编造一个端点标签。
 */
export function ruleSourceLabel(rule, sensors = []) {
  const id = ruleSourceSensorId(rule)
  if (!id) return RULE_SOURCE_LABELS.legacy
  const sensor = sensors.find(item => item && item.id === id)
  if (sensor) return `${endpoint(sensor)}（${id}）`
  return `端点 ${id}（当前不可见）`
}

/** 规则绑定的端点已不在本机可见范围：界面需要明确标记，而不是静默变成永不触发的规则。 */
export function ruleEndpointMissing(rule, sensors = []) {
  const id = ruleSourceSensorId(rule)
  return Boolean(id) && !sensors.some(sensor => sensor && sensor.id === id)
}

/**
 * 两条规则是否可能在同一份读数上同时触发：
 * 未绑定端点的旧规则与任何规则都兼容（旧规则任一端点上报即触发），
 * 两条都已绑定端点的规则只有在绑定同一端点时才可能同时触发。
 */
export function ruleEndpointsOverlap(left, right) {
  const leftId = ruleSourceSensorId(left)
  const rightId = ruleSourceSensorId(right)
  if (!leftId || !rightId) return true
  return leftId === rightId
}

/**
 * 解析规则阈值。空输入必须被拒绝而不是被当成 0：
 * Number('') === 0 会让“阈值未填”变成一条真实的 0 阈值规则。
 */
export function parseThreshold(raw) {
  if (raw === null || raw === undefined) return { ok: false, value: null, message: '请输入阈值' }
  const text = String(raw).trim()
  if (!text) return { ok: false, value: null, message: '请输入阈值数值' }
  const value = Number(text)
  if (!Number.isFinite(value)) return { ok: false, value: null, message: '阈值需为有效数值' }
  return { ok: true, value, message: '' }
}

export function describeRule(rule) {
  if (!rule) return ''
  const unit = ruleUnit(rule)
  if (!Number.isFinite(rule.threshold)) {
    return `${ruleSensorLabel(rule)} ${rule.operator || '?'} 阈值未设置${unit ? '（' + unit + '）' : ''}`
  }
  return `${ruleSensorLabel(rule)} ${rule.operator} ${rule.threshold}${unit ? ' ' + unit : ''}`
}

/** 规则描述 + 来源端点：界面展示时带上绑定的采集端点，区分历史规则与真实端点。 */
export function describeRuleWithSource(rule, sensors = []) {
  const source = ruleSourceLabel(rule, sensors)
  const described = describeRule(rule, sensors)
  return source === RULE_SOURCE_LABELS.legacy ? described : `${described} · ${source}`
}

/** 规则是否缺少阈值：界面需要明确标记，而不是显示一个空的破折号。 */
export function ruleMissingThreshold(rule) {
  return !rule || !Number.isFinite(rule.threshold)
}

export function ruleActionText(rule, deviceName = () => '') {
  if (!rule) return ''
  const name = deviceName(rule.target) || rule.target || '设备'
  return `${name} ${rule.action === 'on' ? '开启' : '关闭'}`
}

export function evaluateRule(rule, readings = {}) {
  if (!rule) return false
  const raw = readings ? readings[rule.sensor] : undefined
  // 后端用 None 表示质量不合格或该端点未上报，Number(null) 会算成 0，
  // 必须显式排除，否则一条“小于 20”的规则会被一个空读数误判为命中。
  if (raw === null || raw === undefined || raw === '') return false
  const value = Number(raw)
  const threshold = Number(rule.threshold)
  if (!Number.isFinite(value) || !Number.isFinite(threshold)) return false
  if (rule.operator === '>') return value > threshold
  if (rule.operator === '<') return value < threshold
  if (rule.operator === '>=') return value >= threshold
  if (rule.operator === '<=') return value <= threshold
  if (rule.operator === '=') return value === threshold
  return false
}

/**
 * 取规则在当前采集端点下的读数：绑定端点的规则只读该端点的读数，
 * 未绑定端点的旧规则沿用历史行为，读取汇总读数。
 */
export function ruleReadingsFor(rule, context = {}) {
  const sensorId = ruleSourceSensorId(rule)
  if (!sensorId) return context.readings || {}
  const sensor = (Array.isArray(context.sensors) ? context.sensors : [])
    .find(item => item && item.id === sensorId)
  return (sensor && sensor.readings) || {}
}

/**
 * 旧规则（未绑定端点）任一端点上报即触发：按 dashboard.sensors 逐端点判定，
 * 只要有一个端点有有效读数且满足条件即算命中。
 * 没有端点快照时退回汇总读数，保留只传 readings 的既有调用。
 */
export function legacyRuleMatches(rule, context = {}) {
  const sensors = Array.isArray(context.sensors) ? context.sensors : []
  if (!sensors.length) return evaluateRule(rule, context.readings || {})
  return sensors.some(sensor => sensor && sensor.fresh !== false && sensor.readings && evaluateRule(rule, sensor.readings))
}

/** 规则在给定上下文下是否满足：按绑定的采集端点取读数后再判定。 */
export function evaluateRuleInContext(rule, context = {}) {
  const sensorId = ruleSourceSensorId(rule)
  if (!sensorId) return legacyRuleMatches(rule, context)
  const sensor = (Array.isArray(context.sensors) ? context.sensors : [])
    .find(item => item && item.id === sensorId)
  // 端点当前不可见或没有读数时不做臆测，判为不满足。
  if (!sensor || sensor.fresh === false || !sensor.readings) return false
  return evaluateRule(rule, sensor.readings)
}

/**
 * 模拟单条规则的执行链路：条件命中 → 规则评估 → 发送命令 → 设备回报 → 结果记录。
 * 步骤结构与 components/ruleota/RuleExecutionTimeline.vue 对齐。
 */
/**
 * 模拟单条规则的执行链路：条件命中 → 规则评估 → 发送命令 → 设备回报 → 结果记录。
 * 步骤结构与 components/ruleota/RuleExecutionTimeline.vue 对齐。
 * 模拟只从规则绑定的采集端点取读数；端点当前不可见时如实标记失败，不伪造读数。
 */
export function simulateRule(rule, context = {}) {
  const sensors = Array.isArray(context.sensors) ? context.sensors : []
  const connected = context.connected || {}
  const deviceName = context.deviceName || (() => '')
  const sourceLabel = ruleSourceLabel(rule, sensors)
  const sourceMissing = ruleEndpointMissing(rule, sensors)
  const sourceId = ruleSourceSensorId(rule)
  const currentSources = sourceId ? sensors.filter(sensor => sensor?.id === sourceId) : sensors
  const sourceUnavailable = (currentSources.length > 0 || sourceId) && !currentSources.some(sensor =>
    sensor?.fresh !== false && Number.isFinite(sensor?.readings?.[rule?.sensor]))
  const matched = !sourceMissing && !sourceUnavailable && evaluateRuleInContext(rule, context)
  const target = deviceName(rule?.target) || rule?.target || '设备'
  const steps = []

  steps.push({
    id: 'condition',
    label: '条件命中',
    detail: sourceMissing
      ? `${describeRuleWithSource(rule, sensors)} · 端点当前不可见，无法判定`
      : sourceUnavailable
        ? `${describeRuleWithSource(rule, sensors)} · 暂无实时读数，无法判定`
        : `${describeRuleWithSource(rule, sensors)} · 从${sourceLabel}取读数 · ${matched ? '满足' : '未满足'}`,
    status: matched ? 'success' : 'failed',
  })
  steps.push({
    id: 'evaluate',
    label: '规则评估',
    detail: sourceMissing
      ? '采集端点不在本机可见范围，判定未通过'
      : (matched ? '该规则通过判定，将继续执行动作' : '判定未通过，规则不触发'),
    status: matched ? 'success' : 'failed',
  })

  if (matched) {
    steps.push({
      id: 'command',
      label: '发送命令',
      detail: `向「${target}」下发${rule.action === 'on' ? '开启' : '关闭'}命令`,
      status: 'success',
    })
    const online = connected[rule.target] !== false
    steps.push({
      id: 'report',
      label: '设备回报',
      detail: online ? '模拟回报：设备已确认执行' : '模拟回报：设备当前离线，未能确认执行',
      status: online ? 'success' : 'failed',
    })
    steps.push({
      id: 'result',
      label: '结果记录',
      detail: '模拟测试未改变真实设备状态',
      status: 'success',
    })
  } else {
    steps.push({
      id: 'result',
      label: '结果记录',
      detail: '模拟测试未改变真实设备状态',
      status: 'failed',
    })
  }
  return { matched, steps, simulated: true }
}

/**
 * 保存前变更摘要：把暂存的待应用更改归类计数。
 * remove 优先于 enable/disable：同一条规则先停用再删除时只保留删除。
 */
export function summarizeRuleChanges(pending = []) {
  const changes = { added: [], enabled: [], disabled: [], removed: [], reordered: [] }
  const removed = new Set()
  for (const change of pending) {
    if (change.type === 'remove') removed.add(change.id)
  }
  for (const change of pending) {
    const name = change.label || change.id
    if (change.type === 'create') changes.added.push(name)
    else if (change.type === 'remove') changes.removed.push(name)
    else if (change.type === 'enable') {
      if (!removed.has(change.id)) changes.enabled.push(name)
    } else if (change.type === 'disable') {
      if (!removed.has(change.id)) changes.disabled.push(name)
    } else if (change.type === 'reorder') changes.reordered.push(name)
  }
  return changes
}

export function ruleChangeLines(changes) {
  const lines = []
  if (changes.added.length) lines.push(`新增：${changes.added.join('、')}`)
  if (changes.enabled.length) lines.push(`启用：${changes.enabled.join('、')}`)
  if (changes.disabled.length) lines.push(`停用：${changes.disabled.join('、')}`)
  if (changes.removed.length) lines.push(`删除：${changes.removed.join('、')}`)
  if (changes.reordered.length) lines.push(`顺序调整：${changes.reordered.join(' → ')}`)
  return lines
}
