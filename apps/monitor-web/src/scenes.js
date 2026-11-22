// 场景自动化纯逻辑：条件、动作、执行策略、模板、冲突检测与变更摘要。
// 与后端 platform_store.py 的场景结构保持一致：
//   condition = { kind, field, operator, value }
//   action    = { kind, device, target, ... }
//   strategy  = { mode, delaySeconds, sustainSeconds, cooldownSeconds }
// 不含任何凭据字段，导出结果可直接用于界面与单元测试。

import { evaluateRule, ruleEndpointsOverlap } from './rules.js'

export const CONDITION_KINDS = ['metric', 'device', 'schedule']

export const ACTION_KINDS = ['device', 'notify', 'record', 'wait', 'retry']

export const EXECUTION_STRATEGIES = [
  { value: 'immediate', label: '立即执行', detail: '条件满足即刻执行' },
  { value: 'delayed', label: '延迟执行', detail: '条件满足后延迟一段时间' },
  { value: 'sustained', label: '持续满足后执行', detail: '条件持续满足指定时长才执行' },
]

export const CONDITION_KIND_LABELS = {
  metric: '传感器指标',
  device: '设备状态',
  schedule: '时间与日期',
}

export const ACTION_KIND_LABELS = {
  device: '控制设备',
  notify: '发送通知',
  record: '记录事件',
  wait: '等待',
  retry: '失败重试',
}

export const METRIC_FIELDS = {
  temperature: '空气温度',
  humidity: '空气湿度',
  illuminance: '光照强度',
  co2: '二氧化碳',
  soil_temperature: '土壤温度',
  soil_moisture: '土壤湿度',
}

export const NOTIFY_TARGETS = [
  { value: 'admin', label: '管理员' },
  { value: 'site', label: '现场值班' },
  { value: 'all', label: '全部订阅人' },
]

export const DEFAULT_STRATEGY = {
  mode: 'immediate',
  delaySeconds: 0,
  sustainSeconds: 0,
  cooldownSeconds: 0,
}

// 本地兜底模板：后端 /api/scenes 未返回 templates 时使用，结构与后端模板一致。
export const SCENE_TEMPLATES = [
  {
    id: 'high-temp-vent',
    name: '高温启动通风',
    description: '空气温度超过 30°C 时开启通风设备，并发送通知。',
    conditions: [{ kind: 'metric', field: 'temperature', operator: '>', value: 30 }],
    actions: [
      { kind: 'device', device: '', target: 'on' },
      { kind: 'notify', device: '', target: 'admin' },
    ],
    strategy: { mode: 'immediate', delaySeconds: 0, sustainSeconds: 0, cooldownSeconds: 300 },
  },
  {
    id: 'dry-soil-irrigate',
    name: '土壤过干启动灌溉',
    description: '土壤湿度低于 30% 时开启灌溉设备。',
    conditions: [{ kind: 'metric', field: 'soil_moisture', operator: '<', value: 30 }],
    actions: [
      { kind: 'device', device: '', target: 'on' },
      { kind: 'record', device: '', target: '', note: '触发灌溉流程' },
    ],
    strategy: { mode: 'immediate', delaySeconds: 0, sustainSeconds: 0, cooldownSeconds: 600 },
  },
  {
    id: 'night-light-off',
    name: '夜间关闭补光',
    description: '夜间 22:00 至次日 05:00 关闭补光设备。',
    conditions: [{ kind: 'schedule', field: 'time', operator: 'between', value: '22:00-05:00' }],
    actions: [{ kind: 'device', device: '', target: 'off' }],
    strategy: { mode: 'immediate', delaySeconds: 0, sustainSeconds: 0, cooldownSeconds: 0 },
  },
  {
    id: 'sensor-offline-notify',
    name: '传感器离线通知管理员',
    description: '采集端点长时间未上报时通知管理员，不自动控制任何设备。',
    conditions: [{ kind: 'device', field: 'status', operator: '=', value: 'offline', device: '' }],
    actions: [{ kind: 'notify', device: '', target: 'admin' }],
    strategy: { mode: 'delayed', delaySeconds: 60, sustainSeconds: 0, cooldownSeconds: 900 },
  },
]

export function normalizeStrategy(strategy) {
  if (typeof strategy === 'string') {
    return { ...DEFAULT_STRATEGY, mode: strategy }
  }
  return {
    mode: strategy?.mode || 'immediate',
    delaySeconds: Number(strategy?.delaySeconds) || 0,
    sustainSeconds: Number(strategy?.sustainSeconds) || 0,
    cooldownSeconds: Number(strategy?.cooldownSeconds) || 0,
  }
}

export function conditionLabel(condition, deviceName = () => '') {
  if (!condition) return ''
  if (condition.kind === 'metric') {
    const field = METRIC_FIELDS[condition.field] || condition.field
    return `${field} ${condition.operator} ${condition.value}`
  }
  if (condition.kind === 'device') {
    const target = deviceName(condition.device) || condition.device || '设备'
    const expect = condition.value === 'online' ? '在线' : '离线'
    return `${target} 状态为${expect}`
  }
  if (condition.kind === 'schedule') {
    return `时间落在 ${condition.value || '未设置区间'}`
  }
  return '未知条件'
}

export function actionLabel(action, deviceName = () => '') {
  if (!action) return ''
  if (action.kind === 'device') {
    const name = deviceName(action.device) || action.device || '设备'
    return `${name} ${action.target === 'off' ? '关闭' : '开启'}`
  }
  if (action.kind === 'notify') {
    const channel = NOTIFY_TARGETS.find(item => item.value === action.target)?.label || action.target || '站内'
    return `发送通知（${channel}）${action.message ? '：' + action.message : ''}`
  }
  if (action.kind === 'record') return `记录事件：${action.note || '未填写内容'}`
  if (action.kind === 'wait') return `等待 ${Math.round((action.ms || 0) / 1000)} 秒`
  if (action.kind === 'retry') return `失败后重试 ${action.times || 1} 次`
  return '未知动作'
}

export function strategyLabel(strategy) {
  const normalized = normalizeStrategy(strategy)
  const found = EXECUTION_STRATEGIES.find(item => item.value === normalized.mode)
  const base = found ? found.label : '立即执行'
  const bits = []
  if (normalized.mode === 'delayed' && normalized.delaySeconds) {
    bits.push(`延迟 ${Math.round(normalized.delaySeconds)} 秒`)
  }
  if (normalized.mode === 'sustained' && normalized.sustainSeconds) {
    bits.push(`持续 ${Math.round(normalized.sustainSeconds / 60) || '<1'} 分钟`)
  }
  if (normalized.cooldownSeconds) {
    bits.push(`冷却 ${Math.round(normalized.cooldownSeconds / 60) || '<1'} 分钟`)
  }
  return bits.length ? `${base}（${bits.join('，')}）` : base
}

function timeWindow(condition) {
  if (!condition || condition.kind !== 'schedule') return null
  const raw = String(condition.value || '')
  const match = raw.match(/^(\d{1,2})(?::\d{2})?\s*-\s*(\d{1,2})(?::\d{2})?$/)
  if (!match) return null
  return { start: Number(match[1]), end: Number(match[2]) }
}

function windowsOverlap(a, b) {
  if (!a || !b) return false
  const wrap = window => window.start > window.end
  const aWrap = wrap(a)
  const bWrap = wrap(b)
  if (!aWrap && !bWrap) return a.start <= b.end && b.start <= a.end
  if (aWrap && !bWrap) return b.start >= a.start || b.end <= a.end
  if (!aWrap && bWrap) return a.start >= b.start || a.end <= b.end
  return true
}

/**
 * 检测场景冲突：同一目标设备、相反动作且时间窗重叠。
 * 返回结构与后端 /api/scenes/conflicts 对齐：[{ first, second, device, reason, message }]。
 */
export function detectSceneConflicts(scenes = []) {
  const conflicts = []
  const deviceTargets = scenes.flatMap(scene => {
    const conditions = scene.conditions || []
    const times = conditions.map(timeWindow).filter(Boolean)
    return (scene.actions || [])
      .filter(action => action.kind === 'device' && action.device)
      .map(action => ({
        scene,
        action,
        windows: times.length ? times : [null],
      }))
  })

  for (let i = 0; i < deviceTargets.length; i += 1) {
    for (let j = i + 1; j < deviceTargets.length; j += 1) {
      const left = deviceTargets[i]
      const right = deviceTargets[j]
      if (left.scene.id === right.scene.id) continue
      if (left.action.device !== right.action.device) continue
      if (left.action.target === right.action.target) continue
      const overlap = left.windows.some(w => right.windows.some(other => windowsOverlap(w, other)))
      if (!overlap) continue
      const reason = '同一设备存在相反动作'
      conflicts.push({
        first: left.scene.name,
        second: right.scene.name,
        device: left.action.device,
        reason,
        message: `「${left.scene.name}」与「${right.scene.name}」对「${left.action.device}」给出相反动作`,
      })
    }
  }
  return conflicts
}

export function normalizeScene(scene = {}) {
  return {
    name: scene.name || '',
    enabled: scene.enabled !== false,
    strategy: normalizeStrategy(scene.strategy),
    conditions: (scene.conditions || []).map(condition => ({ ...condition })),
    actions: (scene.actions || []).map(action => ({ ...action })),
  }
}

/**
 * 计算保存前变更摘要：新增、修改、停用、删除、顺序调整。
 */
export function summarizeSceneChanges(before = [], after = []) {
  const beforeMap = new Map(before.map(scene => [scene.id, scene]))
  const afterMap = new Map(after.map(scene => [scene.id, scene]))
  const changes = { added: [], modified: [], disabled: [], removed: [], reordered: [] }

  for (const scene of after) {
    if (!beforeMap.has(scene.id)) {
      changes.added.push(scene.name || scene.id)
      continue
    }
    const previous = beforeMap.get(scene.id)
    if (scene.enabled === false && previous.enabled !== false) {
      changes.disabled.push(scene.name || scene.id)
      continue
    }
    if (JSON.stringify(normalizeScene(previous)) !== JSON.stringify(normalizeScene(scene))) {
      changes.modified.push(scene.name || scene.id)
    }
  }
  for (const scene of before) {
    if (!afterMap.has(scene.id)) changes.removed.push(scene.name || scene.id)
  }

  // 仅当保留下来的场景相对次序发生变化时才判定为顺序调整，
  // 避免新增或删除被误报成重排。
  const retainedBefore = before.filter(scene => afterMap.has(scene.id)).map(scene => scene.id)
  const retainedAfter = after.filter(scene => beforeMap.has(scene.id)).map(scene => scene.id)
  if (retainedBefore.join('|') !== retainedAfter.join('|')) {
    changes.reordered = after.map(scene => scene.name || scene.id)
  }
  return changes
}

export function moveItem(list = [], from, to) {
  if (from === to) return [...list]
  if (from < 0 || from >= list.length) return [...list]
  const next = [...list]
  const [item] = next.splice(from, 1)
  next.splice(Math.max(0, Math.min(next.length, to)), 0, item)
  return next
}

export function emptyScene() {
  return {
    id: '',
    name: '',
    description: '',
    enabled: true,
    strategy: { ...DEFAULT_STRATEGY },
    conditions: [{ kind: 'metric', field: 'temperature', operator: '>', value: '' }],
    actions: [],
  }
}

/**
 * 模拟场景执行：按顺序评估条件与动作，返回逐步时间线。
 * 只在内存中推演，不触发任何真实设备动作。
 */
export function simulateScene(scene = {}, context = {}) {
  const steps = []
  const readings = context.readings || {}
  const connected = context.connected || {}
  const now = context.now || Date.now()
  const conditions = scene.conditions || []
  const results = conditions.map(condition => evaluateCondition(condition, { readings, connected, now }))
  const matched = results.length > 0 && results.every(Boolean)

  conditions.forEach((condition, index) => {
    steps.push({
      id: `c${index}`,
      label: `条件 ${index + 1}`,
      detail: `${conditionLabel(condition, context.deviceName)} · ${results[index] ? '满足' : '未满足'}`,
      status: results[index] ? 'success' : 'failed',
      ms: 12 + index * 5,
    })
  })

  if (!matched) {
    steps.push({
      id: 'r',
      label: '结果记录',
      detail: '条件未满足，模拟结束，不触发任何动作',
      status: 'failed',
      ms: 20,
    })
    return { matched, steps, at: now, simulated: true }
  }

  let elapsed = 0
  ;(scene.actions || []).forEach((action, index) => {
    elapsed += 120
    steps.push({
      id: `a${index}`,
      label: action.kind === 'device' ? '发送命令' : '执行动作',
      detail: actionLabel(action, context.deviceName),
      status: 'success',
      ms: elapsed,
    })
  })

  elapsed += 80
  steps.push({
    id: 'd',
    label: '设备回报',
    detail: '模拟测试不连接真实设备，此处不产生真实回报',
    status: 'success',
    ms: elapsed,
  })
  steps.push({
    id: 'r',
    label: '结果记录',
    detail: '模拟执行完成，未改变真实设备状态',
    status: 'success',
    ms: elapsed + 40,
  })
  return { matched, steps, at: now, simulated: true }
}

export function sceneCircuitBreaker({
  cooldownSeconds = 0,
  maxFailures = 3,
  now = 0,
} = {}) {
  const state = {
    lastTriggeredAt: null,
    failureCount: 0,
    openUntil: 0,
    tripped: false,
  }

  return {
    canTrigger(at = now) {
      if (state.tripped || at < state.openUntil) return { allowed: false, reason: 'circuit_open', state }
      if (cooldownSeconds <= 0 || state.lastTriggeredAt === null) return { allowed: true, reason: '', state }
      const nextAllowed = state.lastTriggeredAt + cooldownSeconds * 1000
      if (at < nextAllowed) return { allowed: false, reason: 'cooldown', state }
      return { allowed: true, reason: '', state }
    },
    recordTrigger(at = now) {
      const result = this.canTrigger(at)
      if (!result.allowed) return result
      state.lastTriggeredAt = at
      return { allowed: true, reason: '', state }
    },
    recordFailure(at = now) {
      state.failureCount += 1
      if (state.failureCount >= maxFailures) {
        state.tripped = true
        state.openUntil = at + Math.max(cooldownSeconds, 60) * 1000
      }
      return !state.tripped
    },
    recordSuccess(at = now) {
      state.failureCount = 0
      state.tripped = false
      state.openUntil = 0
      state.lastTriggeredAt = at
    },
  }
}

export function evaluateCondition(condition = {}, context = {}) {
  const readings = context.readings || {}
  const connected = context.connected || {}
  if (condition.kind === 'metric') {
    const value = Number(readings[condition.field])
    const target = Number(condition.value)
    if (!Number.isFinite(value) || !Number.isFinite(target)) return false
    if (condition.operator === '>') return value > target
    if (condition.operator === '<') return value < target
    if (condition.operator === '>=') return value >= target
    if (condition.operator === '<=') return value <= target
    if (condition.operator === '=') return value === target
    return false
  }
  if (condition.kind === 'device') {
    if (!condition.device) return false
    const value = connected[condition.device]
    if (value === undefined) return false
    return condition.value === 'online' ? Boolean(value) : !value
  }
  if (condition.kind === 'schedule') {
    const window = timeWindow(condition)
    if (!window) return false
    const hour = new Date(context.now || Date.now()).getHours()
    if (window.start > window.end) return hour >= window.start || hour <= window.end
    return hour >= window.start && hour <= window.end
  }
  return false
}

export function buildSceneFromTemplate(template, devices = []) {
  const firstDevice = devices[0]?.role || devices[0] || ''
  const actions = (template.actions || []).map(action => ({
    ...action,
    device: action.device || (action.kind === 'device' ? firstDevice : ''),
  }))
  return {
    id: '',
    name: template.name,
    description: template.description || '',
    enabled: true,
    strategy: normalizeStrategy(template.strategy),
    conditions: (template.conditions || []).map(condition => ({ ...condition })),
    actions,
  }
}

function ruleRange({ operator, threshold }) {
  if (!Number.isFinite(threshold)) return null
  switch (operator) {
    case '>':
    case '>=':
      return [threshold, Infinity]
    case '<':
    case '<=':
      return [-Infinity, threshold]
    case '=':
      return [threshold, threshold]
    default:
      return null
  }
}

function ruleRangesOverlap(left, right) {
  const a = ruleRange(left)
  const b = ruleRange(right)
  if (!a || !b) return false
  const start = Math.max(a[0], b[0])
  const end = Math.min(a[1], b[1])
  if (start !== end) return start < end
  // 交集可能只剩一个临界值，由现有判定处理开闭边界。
  const readings = { [left.sensor]: start }
  return evaluateRule(left, readings) && evaluateRule(right, readings)
}

/**
 * 仅当同一设备、同一指标上的相反动作可以同时触发时提示冲突。
 * “未绑定 vs 已绑定”视为端点兼容，会继续比较阈值区间：旧规则任一端点上报即触发，
 * 因此它与已绑定端点的规则确实可能读到同一份读数（旧规则触发时该端点即为触发来源）。
 * 两条都已绑定端点的规则则只有绑定同一端点时才比较阈值。
 * 返回 [{ idA, idB, target, message }]，无冲突返回空数组。
 */
export function detectRuleConflicts(rules = []) {
  const conflicts = []
  for (let i = 0; i < rules.length; i += 1) {
    for (let j = i + 1; j < rules.length; j += 1) {
      const left = rules[i]
      const right = rules[j]
      if (!left || !right) continue
      if (left.enabled === false || right.enabled === false) continue
      if (left.target !== right.target) continue
      if (left.action === right.action) continue
      if (left.sensor !== right.sensor) continue
      // 端点绑定不同（含“未绑定 vs 已绑定”）的规则不会读到同一份读数，不构成冲突。
      if (!ruleEndpointsOverlap(left, right)) continue
      if (!ruleRangesOverlap(left, right)) continue
      conflicts.push({
        idA: left.id,
        idB: right.id,
        target: left.target,
        message: `两条规则的条件有交集，可能同时对「${left.target || '同一设备'}」触发相反动作`,
      })
    }
  }
  return conflicts
}
