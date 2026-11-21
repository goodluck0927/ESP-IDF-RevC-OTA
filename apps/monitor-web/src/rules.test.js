import test from 'node:test'
import assert from 'node:assert/strict'
import {
  describeRule,
  evaluateRule,
  ruleActionText,
  ruleChangeLines,
  ruleMissingThreshold,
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
