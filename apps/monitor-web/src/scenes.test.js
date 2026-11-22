import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SCENE_TEMPLATES,
  actionLabel,
  buildSceneFromTemplate,
  conditionLabel,
  detectRuleConflicts,
  detectSceneConflicts,
  emptyScene,
  evaluateCondition,
  moveItem,
  normalizeStrategy,
  simulateScene,
  sceneCircuitBreaker,
  summarizeSceneChanges,
  strategyLabel,
} from './scenes.js'

test('sceneCircuitBreaker 冷却期内拒绝触发', () => {
  const breaker = sceneCircuitBreaker({ cooldownSeconds: 10, now: 1000 })
  assert.equal(breaker.recordTrigger(1000).allowed, true)
  const blocked = breaker.canTrigger(9000)
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.reason, 'cooldown')
})

test('sceneCircuitBreaker 连续失败后熔断并在恢复时间前保持打开', () => {
  const breaker = sceneCircuitBreaker({ cooldownSeconds: 5, maxFailures: 2, now: 0 })
  assert.equal(breaker.recordFailure(0), true)
  assert.equal(breaker.recordFailure(1), false)
  const blocked = breaker.canTrigger(30_000)
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.reason, 'circuit_open')
  breaker.recordSuccess(70_000)
  assert.equal(breaker.canTrigger(80_000).allowed, true)
})

test('条件标签覆盖指标、设备与时间三类条件', () => {
  assert.match(conditionLabel({ kind: 'metric', field: 'temperature', operator: '>', value: 30 }), /空气温度/)
  assert.match(conditionLabel({ kind: 'device', device: 'fan1', value: 'offline' }), /fan1/)
  assert.match(conditionLabel({ kind: 'schedule', field: 'time', value: '22:00-05:00' }), /时间落在/)
})

test('动作标签区分设备动作、通知、记录、等待与重试', () => {
  assert.match(actionLabel({ kind: 'device', device: 'fan1', target: 'on' }, () => '通风'), /通风 开启/)
  assert.match(actionLabel({ kind: 'notify', target: 'admin', message: '已处理' }), /发送通知/)
  assert.match(actionLabel({ kind: 'record', note: '灌溉开始' }), /记录事件/)
  assert.match(actionLabel({ kind: 'wait', ms: 3000 }), /等待 3 秒/)
  assert.match(actionLabel({ kind: 'retry', times: 2 }), /重试 2 次/)
})

test('执行策略标签带出延迟、持续与冷却时长', () => {
  assert.match(strategyLabel({ mode: 'sustained', sustainSeconds: 120 }), /持续 2 分钟/)
  assert.match(strategyLabel({ mode: 'immediate', cooldownSeconds: 600 }), /冷却 10 分钟/)
  assert.match(strategyLabel({ mode: 'delayed', delaySeconds: 45 }), /延迟 45 秒/)
  assert.equal(strategyLabel({ mode: 'immediate' }), '立即执行')
})

test('策略归一化兼容字符串与缺省字段', () => {
  assert.deepEqual(normalizeStrategy('sustained'), {
    mode: 'sustained',
    delaySeconds: 0,
    sustainSeconds: 0,
    cooldownSeconds: 0,
  })
  assert.deepEqual(normalizeStrategy(undefined).mode, 'immediate')
  assert.equal(normalizeStrategy({ mode: 'delayed', delaySeconds: '30' }).delaySeconds, 30)
})

test('同一设备相反动作且时间窗重叠判定为冲突', () => {
  const scenes = [
    {
      id: 'a',
      name: '高温通风',
      conditions: [{ kind: 'schedule', field: 'time', operator: 'between', value: '08:00-20:00' }],
      actions: [{ kind: 'device', device: 'fan1', target: 'on' }],
    },
    {
      id: 'b',
      name: '雨天关窗',
      conditions: [{ kind: 'schedule', field: 'time', operator: 'between', value: '10:00-16:00' }],
      actions: [{ kind: 'device', device: 'fan1', target: 'off' }],
    },
  ]
  const conflicts = detectSceneConflicts(scenes)
  assert.equal(conflicts.length, 1)
  assert.equal(conflicts[0].device, 'fan1')
  assert.match(conflicts[0].reason, /相反动作/)
  assert.match(conflicts[0].message, /相反动作/)
})

test('时间窗不重叠或动作一致时不报冲突', () => {
  const scenes = [
    {
      id: 'a',
      name: '白天通风',
      conditions: [{ kind: 'schedule', field: 'time', operator: 'between', value: '08:00-12:00' }],
      actions: [{ kind: 'device', device: 'fan1', target: 'on' }],
    },
    {
      id: 'b',
      name: '夜间关窗',
      conditions: [{ kind: 'schedule', field: 'time', operator: 'between', value: '20:00-23:00' }],
      actions: [{ kind: 'device', device: 'fan1', target: 'off' }],
    },
  ]
  assert.equal(detectSceneConflicts(scenes).length, 0)
})

test('变更摘要区分新增、修改、停用、删除与顺序调整', () => {
  const before = [
    { id: 'a', name: '场景A', enabled: true, strategy: { mode: 'immediate' }, conditions: [], actions: [] },
    { id: 'b', name: '场景B', enabled: true, strategy: { mode: 'immediate' }, conditions: [], actions: [] },
  ]
  const after = [
    { id: 'b', name: '场景B', enabled: false, strategy: { mode: 'immediate' }, conditions: [], actions: [] },
    { id: 'c', name: '场景C', enabled: true, strategy: { mode: 'immediate' }, conditions: [], actions: [] },
  ]
  const changes = summarizeSceneChanges(before, after)
  assert.deepEqual(changes.added, ['场景C'])
  assert.deepEqual(changes.disabled, ['场景B'])
  assert.deepEqual(changes.removed, ['场景A'])
  // 新增与删除不构成顺序调整
  assert.deepEqual(changes.reordered, [])
})

test('保留下来的场景互换次序时判定为顺序调整', () => {
  const before = [
    { id: 'a', name: '场景A', enabled: true, strategy: { mode: 'immediate' }, conditions: [], actions: [] },
    { id: 'b', name: '场景B', enabled: true, strategy: { mode: 'immediate' }, conditions: [], actions: [] },
  ]
  const after = [
    { id: 'b', name: '场景B', enabled: true, strategy: { mode: 'immediate' }, conditions: [], actions: [] },
    { id: 'a', name: '场景A', enabled: true, strategy: { mode: 'immediate' }, conditions: [], actions: [] },
  ]
  const changes = summarizeSceneChanges(before, after)
  assert.deepEqual(changes.reordered, ['场景B', '场景A'])
})

test('仅修改条件内容判定为已修改', () => {
  const before = [
    { id: 'a', name: '场景A', enabled: true, strategy: { mode: 'immediate' }, conditions: [{ kind: 'metric', field: 'temperature', operator: '>', value: 30 }], actions: [] },
  ]
  const after = [
    { id: 'a', name: '场景A', enabled: true, strategy: { mode: 'immediate' }, conditions: [{ kind: 'metric', field: 'temperature', operator: '>', value: 35 }], actions: [] },
  ]
  assert.deepEqual(summarizeSceneChanges(before, after).modified, ['场景A'])
})

test('策略对象差异也会被判定为已修改', () => {
  const before = [
    { id: 'a', name: '场景A', enabled: true, strategy: { mode: 'immediate' }, conditions: [], actions: [] },
  ]
  const after = [
    { id: 'a', name: '场景A', enabled: true, strategy: { mode: 'delayed', delaySeconds: 30 }, conditions: [], actions: [] },
  ]
  assert.deepEqual(summarizeSceneChanges(before, after).modified, ['场景A'])
})

test('顺序调整把元素移动到目标位置且不修改原数组', () => {
  const list = ['a', 'b', 'c']
  assert.deepEqual(moveItem(list, 0, 2), ['b', 'c', 'a'])
  assert.deepEqual(list, ['a', 'b', 'c'])
  assert.deepEqual(moveItem(list, 1, 1), ['a', 'b', 'c'])
})

test('条件评估覆盖指标比较、设备连接与时间窗口', () => {
  assert.equal(evaluateCondition({ kind: 'metric', field: 'temperature', operator: '>', value: 25 }, { readings: { temperature: 28 } }), true)
  assert.equal(evaluateCondition({ kind: 'metric', field: 'temperature', operator: '>', value: 25 }, { readings: { temperature: 20 } }), false)
  assert.equal(evaluateCondition({ kind: 'device', device: 'fan1', value: 'offline' }, { connected: { fan1: false } }), true)
  assert.equal(evaluateCondition({ kind: 'device', device: 'fan1', value: 'online' }, { connected: { fan1: true } }), true)
  assert.equal(evaluateCondition({ kind: 'device', device: 'fan1', value: 'online' }, { connected: { fan1: false } }), false)
  assert.equal(evaluateCondition({ kind: 'schedule', field: 'time', operator: 'between', value: '22:00-05:00' }, { now: new Date(2026, 0, 1, 23, 0, 0).getTime() }), true)
  assert.equal(evaluateCondition({ kind: 'schedule', field: 'time', operator: 'between', value: '22:00-05:00' }, { now: new Date(2026, 0, 1, 12, 0, 0).getTime() }), false)
})

test('设备条件缺少目标设备时判为不满足', () => {
  assert.equal(evaluateCondition({ kind: 'device', device: '', value: 'offline' }, { connected: {} }), false)
})

test('模拟执行在条件不满足时给出失败节点且不产生设备动作', () => {
  const result = simulateScene({
    conditions: [{ kind: 'metric', field: 'temperature', operator: '>', value: 30 }],
    actions: [{ kind: 'device', device: 'fan1', target: 'on' }],
  }, { readings: { temperature: 20 } })
  assert.equal(result.matched, false)
  assert.equal(result.steps[0].status, 'failed')
  assert.equal(result.steps.some(step => step.id.startsWith('a')), false)
  assert.equal(result.simulated, true)
})

test('模拟执行在条件满足时按顺序点亮条件、动作、回报与结果', () => {
  const result = simulateScene({
    conditions: [{ kind: 'metric', field: 'temperature', operator: '>', value: 30 }],
    actions: [{ kind: 'device', device: 'fan1', target: 'on' }],
  }, { readings: { temperature: 33 }, deviceName: () => '通风' })
  assert.equal(result.matched, true)
  assert.deepEqual(result.steps.map(step => step.id), ['c0', 'a0', 'd', 'r'])
  assert.ok(result.steps.every(step => step.status === 'success'))
})

test('模板可一键构建场景并填入首个设备', () => {
  const template = SCENE_TEMPLATES.find(item => item.id === 'dry-soil-irrigate')
  const scene = buildSceneFromTemplate(template, [{ role: 'pump1' }])
  assert.equal(scene.name, '土壤过干启动灌溉')
  assert.equal(scene.actions[0].device, 'pump1')
  assert.equal(scene.strategy.mode, 'immediate')
  assert.equal(scene.id, '')
})

test('内置模板覆盖高温通风、土壤过干、夜间补光与离线通知', () => {
  const ids = SCENE_TEMPLATES.map(item => item.id)
  assert.deepEqual(ids, ['high-temp-vent', 'dry-soil-irrigate', 'night-light-off', 'sensor-offline-notify'])
})

test('空白场景带一个默认指标条件与默认策略', () => {
  const scene = emptyScene()
  assert.equal(scene.conditions.length, 1)
  assert.equal(scene.conditions[0].kind, 'metric')
  assert.equal(scene.strategy.mode, 'immediate')
  assert.deepEqual(scene.actions, [])
})

test('规则冲突检测识别同一设备相同字段的相反动作', () => {
  const rules = [
    { id: 'a', target: 'fan1', action: 'on', sensor: 'temperature', operator: '>=', threshold: 25, enabled: true },
    { id: 'b', target: 'fan1', action: 'off', sensor: 'temperature', operator: '>=', threshold: 25, enabled: true },
  ]
  const conflicts = detectRuleConflicts(rules)
  assert.equal(conflicts.length, 1)
  assert.equal(conflicts[0].target, 'fan1')
})

test('规则冲突检测忽略停用规则、不同设备与相同动作', () => {
  assert.equal(detectRuleConflicts([
    { id: 'a', target: 'fan1', action: 'on', sensor: 'temperature', operator: '>=', threshold: 25, enabled: false },
    { id: 'b', target: 'fan1', action: 'off', sensor: 'temperature', operator: '>=', threshold: 25, enabled: true },
  ]).length, 0)
  assert.equal(detectRuleConflicts([
    { id: 'a', target: 'fan1', action: 'on', sensor: 'temperature', operator: '>=', threshold: 25, enabled: true },
    { id: 'b', target: 'pump1', action: 'off', sensor: 'temperature', operator: '>=', threshold: 25, enabled: true },
  ]).length, 0)
  assert.equal(detectRuleConflicts([
    { id: 'a', target: 'fan1', action: 'on', sensor: 'temperature', operator: '>=', threshold: 25, enabled: true },
    { id: 'b', target: 'fan1', action: 'on', sensor: 'temperature', operator: '>=', threshold: 25, enabled: true },
  ]).length, 0)
})

test('规则冲突根据阈值交集判断，包括空档、临界值和等于条件', () => {
  const cases = [
    ['<', 20, '>=', 21, false],
    ['<', 20, '>=', 20, false],
    ['<=', 20, '>=', 20, true],
    ['<=', 20, '>', 20, false],
    ['<', 21, '>', 20, true],
    ['=', 20.5, '>', 20, true],
    ['=', 20, '<', 20, false],
    ['=', 20, '=', 21, false],
    ['=', 20, '=', 20, true],
    ['<', 20, '>=', null, false],
  ]
  for (const [first, a, second, b, overlap] of cases) {
    const sensor = 'illuminance'
    const target = 'lamp1'
    const left = { id: 'on', target, sensor, action: 'on', operator: first, threshold: a }
    const right = { id: 'off', target, sensor, action: 'off', operator: second, threshold: b }
    const label = `${first} ${a} / ${second} ${b}`
    assert.equal(detectRuleConflicts([left, right]).length, Number(overlap), label)
    assert.equal(detectRuleConflicts([right, left]).length, Number(overlap), label)
  }
})

test('规则冲突检测兼容端点绑定：未绑定 vs 已绑定继续比较阈值，绑定不同端点不冲突', () => {
  const base = { target: 'lamp1', sensor: 'illuminance', operator: '>=', threshold: 20 }
  const on = { id: 'on', action: 'on', enabled: true, ...base }
  const off = { id: 'off', action: 'off', enabled: true, ...base }

  // 未绑定端点的历史规则与已绑定端点的规则可能读到同一份读数，仍然比较阈值。
  assert.equal(detectRuleConflicts([on, { ...off, sensorId: '1-9600-5' }]).length, 1)
  assert.equal(detectRuleConflicts([{ ...on, sensorId: '1-9600-5' }, off]).length, 1)
  // 两条都已绑定且绑定同一端点时比较阈值。
  assert.equal(detectRuleConflicts([
    { ...on, sensorId: '1-9600-5' },
    { ...off, sensorId: '1-9600-5' },
  ]).length, 1)
  // 两条都已绑定但端点不同：读不到同一份读数，不构成冲突。
  assert.equal(detectRuleConflicts([
    { ...on, sensorId: '1-9600-5' },
    { ...off, sensorId: '2-9600-6' },
  ]).length, 0)
})
