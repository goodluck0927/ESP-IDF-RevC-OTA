import test from 'node:test'
import assert from 'node:assert/strict'
import {
  describeRule,
  describeRuleWithSource,
  evaluateRule,
  evaluateRuleInContext,
  legacyRuleMatches,
  ruleActionText,
  ruleChangeLines,
  ruleEndpointMissing,
  ruleEndpointsOverlap,
  ruleMissingThreshold,
  ruleReadingsFor,
  ruleSourceBadgeLabel,
  ruleSourceKind,
  ruleSourceLabel,
  ruleSourceSensorId,
  parseThreshold,
  simulateRule,
  summarizeRuleChanges,
} from './rules.js'

const RULE = {
  id: 'r1',
  sensor: 'temperature',
  operator: '>',
  threshold: 30,
  target: 'fan1',
  action: 'on',
  enabled: true,
}

test('规则描述带出指标名、比较符、阈值与单位', () => {
  assert.match(describeRule(RULE), /空气温度/)
  assert.match(describeRule(RULE), /30/)
  assert.match(describeRule(RULE), /°C/)
  assert.match(ruleActionText(RULE, () => '通风'), /通风 开启/)
})

test('规则判定覆盖全部比较符与非法输入', () => {
  assert.equal(evaluateRule(RULE, { temperature: 31 }), true)
  assert.equal(evaluateRule(RULE, { temperature: 30 }), false)
  assert.equal(evaluateRule({ ...RULE, operator: '>=' }, { temperature: 30 }), true)
  assert.equal(evaluateRule({ ...RULE, operator: '<=' }, { temperature: 30 }), true)
  assert.equal(evaluateRule({ ...RULE, operator: '=' }, { temperature: 30 }), true)
  assert.equal(evaluateRule({ ...RULE, operator: '<' }, { temperature: 30 }), false)
  // 缺少读数时判为不满足，不做臆测。
  assert.equal(evaluateRule(RULE, {}), false)
  assert.equal(evaluateRule(RULE, { temperature: 'NaN' }), false)
})

test('模拟执行在条件满足时点亮条件、评估、命令、回报与结果', () => {
  const result = simulateRule(RULE, { readings: { temperature: 33 }, connected: { fan1: true }, deviceName: () => '通风' })
  assert.equal(result.matched, true)
  assert.deepEqual(result.steps.map(step => step.id), ['condition', 'evaluate', 'command', 'report', 'result'])
  assert.ok(result.steps.every(step => step.status === 'success'))
  assert.equal(result.simulated, true)
})

test('模拟执行在条件不满足时停在规则评估且不产生设备回报', () => {
  const result = simulateRule(RULE, { readings: { temperature: 20 } })
  assert.equal(result.matched, false)
  assert.equal(result.steps[0].status, 'failed')
  assert.equal(result.steps.some(step => step.id === 'report'), false)
})

test('模拟执行在设备离线时把设备回报标记为失败', () => {
  const result = simulateRule(RULE, { readings: { temperature: 33 }, connected: { fan1: false } })
  assert.equal(result.matched, true)
  const report = result.steps.find(step => step.id === 'report')
  assert.equal(report.status, 'failed')
  assert.match(report.detail, /离线/)
})

test('变更摘要区分新增、启用、停用与删除', () => {
  const changes = summarizeRuleChanges([
    { type: 'create', id: 'new', label: '新规则' },
    { type: 'enable', id: 'r1', label: '规则一' },
    { type: 'disable', id: 'r2', label: '规则二' },
    { type: 'remove', id: 'r3', label: '规则三' },
  ])
  assert.deepEqual(changes.added, ['新规则'])
  assert.deepEqual(changes.enabled, ['规则一'])
  assert.deepEqual(changes.disabled, ['规则二'])
  assert.deepEqual(changes.removed, ['规则三'])
  assert.deepEqual(ruleChangeLines(changes), ['新增：新规则', '启用：规则一', '停用：规则二', '删除：规则三'])
})

test('同一条规则先停用再删除时只保留删除', () => {
  const changes = summarizeRuleChanges([
    { type: 'disable', id: 'r1', label: '规则一' },
    { type: 'remove', id: 'r1', label: '规则一' },
  ])
  assert.deepEqual(changes.disabled, [])
  assert.deepEqual(changes.removed, ['规则一'])
})

test('空变更摘要没有摘要行', () => {
  assert.deepEqual(ruleChangeLines(summarizeRuleChanges([])), [])
})

test('空阈值被拒绝而不是被当成 0', () => {
  assert.equal(parseThreshold('').ok, false)
  assert.equal(parseThreshold('   ').ok, false)
  assert.equal(parseThreshold(null).ok, false)
  assert.equal(parseThreshold(undefined).ok, false)
  assert.equal(parseThreshold('abc').ok, false)
  assert.equal(parseThreshold('').value, null)
  assert.ok(parseThreshold('').message.length > 0)
})

test('有效阈值被正确解析', () => {
  assert.deepEqual(parseThreshold('26.5'), { ok: true, value: 26.5, message: '' })
  assert.deepEqual(parseThreshold(' 30 '), { ok: true, value: 30, message: '' })
  assert.deepEqual(parseThreshold('-4'), { ok: true, value: -4, message: '' })
})

test('缺少阈值的规则被明确标记而不是显示空破折号', () => {
  const broken = { ...RULE, threshold: undefined }
  assert.equal(ruleMissingThreshold(broken), true)
  assert.equal(ruleMissingThreshold(RULE), false)
  assert.doesNotMatch(describeRule(broken), /—/)
  assert.match(describeRule(broken), /阈值未设置/)
})

test('采集端点来源标识区分历史规则与真实端点', () => {
  assert.equal(ruleSourceSensorId(RULE), '')
  assert.equal(ruleSourceSensorId({ ...RULE, sensorId: null }), '')
  assert.equal(ruleSourceSensorId({ ...RULE, sensorId: '1-9600-5' }), '1-9600-5')
  assert.equal(ruleSourceKind(RULE), 'legacy')
  assert.equal(ruleSourceKind({ ...RULE, sensorId: '1-9600-5' }), 'endpoint')

  assert.equal(ruleSourceLabel(RULE), '历史规则 · 任一端点')
  assert.equal(ruleSourceBadgeLabel(RULE), '历史规则')

  const sensors = [{ id: '1-9600-5', connector: 'J7', address: 5, readings: { illuminance: 100 } }]
  assert.equal(ruleSourceLabel({ ...RULE, sensorId: '1-9600-5' }, sensors), '光照 · J7 / 5（1-9600-5）')
  assert.equal(ruleSourceBadgeLabel({ ...RULE, sensorId: '1-9600-5' }), '端点绑定')
  // 端点不可见时如实显示端点 ID，绝不为它编造一个端点标签。
  assert.equal(ruleSourceLabel({ ...RULE, sensorId: '2-19200-9' }, sensors), '端点 2-19200-9（当前不可见）')
  assert.equal(ruleEndpointMissing({ ...RULE, sensorId: '2-19200-9' }, sensors), true)
  assert.equal(ruleEndpointMissing({ ...RULE, sensorId: '1-9600-5' }, sensors), false)
  assert.equal(ruleEndpointMissing(RULE, sensors), false)
})

test('规则描述在绑定端点时追加端点来源，历史规则不加端点', () => {
  // 端点必须上报规则条件字段，endpoint() 才会给出真实标签：温度端点报 空气环境站。
  const sensors = [{ id: '1-9600-5', connector: 'J7', address: 5, readings: { temperature: 31 } }]
  assert.equal(describeRuleWithSource(RULE, sensors), describeRule(RULE))
  assert.match(
    describeRuleWithSource({ ...RULE, sensorId: '1-9600-5' }, sensors),
    /空气温度 > 30 °C · 空气环境站 · J7 \/ 5（1-9600-5）/,
  )
})

test('空读数不能被当成 0 而误判命中', () => {
  const less = { ...RULE, operator: '<', threshold: 20 }
  assert.equal(evaluateRule(less, { temperature: null }), false)
  assert.equal(evaluateRule(less, { temperature: undefined }), false)
  assert.equal(evaluateRule(less, { temperature: '' }), false)
  assert.equal(evaluateRule(less, { temperature: 0 }), true)
  assert.equal(evaluateRule(RULE, { temperature: null }), false)
})

test('绑定端点的规则只从所选端点取读数', () => {
  const bound = { ...RULE, sensorId: '1-9600-5' }
  const context = {
    sensors: [
      { id: '1-9600-5', readings: { temperature: 31 } },
      { id: '2-9600-6', readings: { temperature: 10 } },
    ],
    readings: { temperature: 10 },
  }
  assert.equal(evaluateRuleInContext(bound, context), true)
  // 只保留汇总读数、没有端点快照时不臆测，判为不满足。
  assert.equal(evaluateRuleInContext(bound, { readings: { temperature: 31 } }), false)
  assert.equal(ruleReadingsFor(bound, context).temperature, 31)
  assert.deepEqual(ruleReadingsFor(RULE, context), context.readings)
})

test('历史规则逐端点判定：任一有效端点命中即触发', () => {
  const context = {
    sensors: [
      { id: '1-9600-5', readings: { temperature: 10 } },
      { id: '2-9600-6', readings: { temperature: 31 } },
    ],
    readings: { temperature: 10 },
  }
  assert.equal(legacyRuleMatches(RULE, context), true)
  // 所有端点都不满足时不触发，哪怕汇总读数满足。
  assert.equal(legacyRuleMatches(RULE, { sensors: [{ id: '1-9600-5', readings: { temperature: 1 } }], readings: { temperature: 99 } }), false)
  // 没有端点快照时退回汇总读数，保留既有调用。
  assert.equal(legacyRuleMatches(RULE, { readings: { temperature: 31 } }), true)
})

test('端点重叠检测兼容未绑定的历史规则', () => {
  const bound = { ...RULE, sensorId: '1-9600-5' }
  assert.equal(ruleEndpointsOverlap(RULE, bound), true)
  assert.equal(ruleEndpointsOverlap(bound, RULE), true)
  assert.equal(ruleEndpointsOverlap(RULE, { ...RULE, sensorId: '2-9600-6' }), true)
  assert.equal(ruleEndpointsOverlap(bound, { ...RULE, sensorId: '1-9600-5' }), true)
  assert.equal(ruleEndpointsOverlap(bound, { ...RULE, sensorId: '2-9600-6' }), false)
})

test('模拟按所选端点读数判定，端点不可见时如实标记不通过', () => {
  const bound = { ...RULE, sensorId: '1-9600-5' }
  const hit = simulateRule(bound, {
    sensors: [{ id: '1-9600-5', readings: { temperature: 31 } }],
    connected: { fan1: true },
  })
  assert.equal(hit.matched, true)
  assert.deepEqual(hit.steps.map(step => step.id), ['condition', 'evaluate', 'command', 'report', 'result'])
  assert.match(hit.steps[0].detail, /1-9600-5/)
  assert.match(hit.steps[0].detail, /满足/)

  const miss = simulateRule(bound, {
    sensors: [{ id: '1-9600-5', readings: { temperature: 10 } }],
    connected: { fan1: true },
  })
  assert.equal(miss.matched, false)

  const missing = simulateRule({ ...RULE, sensorId: '2-9600-6' }, {
    sensors: [{ id: '1-9600-5', readings: { temperature: 31 } }],
    connected: { fan1: true },
  })
  assert.equal(missing.matched, false)
  assert.match(missing.steps[0].detail, /当前不可见/)
  assert.match(missing.steps[1].detail, /不在本机可见范围/)

  // 历史规则在有端点快照时按逐端点判定。
  const legacy = simulateRule(RULE, {
    sensors: [
      { id: '1-9600-5', readings: { temperature: 10 } },
      { id: '2-9600-6', readings: { temperature: 31 } },
    ],
    connected: { fan1: true },
  })
  assert.equal(legacy.matched, true)
})
