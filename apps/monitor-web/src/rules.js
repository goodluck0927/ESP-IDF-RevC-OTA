// 规则链纯逻辑：条件判定、执行模拟与保存前变更摘要。
// 与后端 runtime.py 的规则结构保持一致：
//   rule = { id, sensor, operator, threshold, target, action, enabled }
// 模拟只在内存中推演，绝不下发真实设备命令。

import { fields } from './format.js'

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
  const value = Number(readings[rule.sensor])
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
 * 模拟单条规则的执行链路：条件命中 → 规则评估 → 发送命令 → 设备回报 → 结果记录。
 * 步骤结构与 components/ruleota/RuleExecutionTimeline.vue 对齐。
 */
export function simulateRule(rule, context = {}) {
  const readings = context.readings || {}
  const connected = context.connected || {}
  const deviceName = context.deviceName || (() => '')
  const matched = evaluateRule(rule, readings)
  const target = deviceName(rule?.target) || rule?.target || '设备'
  const steps = []

  steps.push({
    id: 'condition',
    label: '条件命中',
    detail: `${describeRule(rule)} · ${matched ? '满足' : '未满足'}`,
    status: matched ? 'success' : 'failed',
  })
  steps.push({
    id: 'evaluate',
    label: '规则评估',
    detail: matched ? '该规则通过判定，将继续执行动作' : '判定未通过，规则不触发',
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
