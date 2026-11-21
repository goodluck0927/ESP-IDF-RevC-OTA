import test from 'node:test'
import assert from 'node:assert/strict'
import {
  changedSummaryLines,
  checkSaveConflict,
  CONFLICT_CODES,
  createPresenceTracker,
  describeOperatorOverlap,
  diffSummary,
  normalizeVersion,
} from './collaboration.js'

test('normalizeVersion 把缺失版本按 0 处理', () => {
  assert.equal(normalizeVersion(undefined), 0)
  assert.equal(normalizeVersion('7'), 7)
  assert.equal(normalizeVersion(-3), 0)
})

test('版本落后时判定为冲突并给出下一步建议', () => {
  const result = checkSaveConflict({ baseVersion: 2, currentVersion: 5 })
  assert.equal(result.conflict, true)
  assert.equal(result.code, CONFLICT_CODES.VERSION_CONFLICT)
  assert.match(result.message, /版本/)
  assert.match(result.advice, /不会自动覆盖/)
})

test('版本一致且无人编辑时允许保存', () => {
  const result = checkSaveConflict({ baseVersion: 3, currentVersion: 3 })
  assert.equal(result.conflict, false)
  assert.equal(result.advice, '')
})

test('其他操作者正在编辑同一配置时判定为冲突', () => {
  const result = checkSaveConflict({ baseVersion: 3, currentVersion: 3, editor: '值班员' })
  assert.equal(result.conflict, true)
  assert.equal(result.code, CONFLICT_CODES.EDITOR_CONFLICT)
  assert.match(result.message, /值班员/)
})

test('diffSummary 只列出发生变化的字段并排除版本字段', () => {
  const diff = diffSummary(
    { threshold: 30, name: '高温规则', version: 1 },
    { threshold: 32, name: '高温规则', version: 2 },
    { threshold: '阈值' },
  )
  const threshold = diff.find(item => item.field === 'threshold')
  assert.equal(threshold.changed, true)
  assert.equal(threshold.label, '阈值')
  assert.equal(threshold.before, '30')
  assert.equal(threshold.after, '32')
  assert.equal(diff.find(item => item.field === 'name').changed, false)
  assert.equal(diff.find(item => item.field === 'version'), undefined)
})

test('changedSummaryLines 输出可读变更说明', () => {
  const diff = diffSummary({ a: 1 }, { a: 2, b: 3 }, { a: '阈值', b: '开关' })
  assert.deepEqual(changedSummaryLines(diff), ['阈值：1 → 2', '开关：（空） → 3'])
})

test('在线操作者列表过滤过期记录', () => {
  let clock = 1000
  const presence = createPresenceTracker({ now: () => clock, ttlMs: 500 })
  presence.touch('admin', 'lamp1')
  clock = 1200
  presence.touch('operator', 'fan1')
  assert.equal(presence.list().length, 2)
  clock = 2000
  assert.equal(presence.list().length, 0)
})

test('检测到其他操作者时给出重叠提示', () => {
  const overlap = describeOperatorOverlap(
    [{ actor: 'admin', target: 'lamp1' }, { actor: 'operator', target: 'lamp1' }],
    'admin',
  )
  assert.equal(overlap.overlap, true)
  assert.match(overlap.message, /operator/)
})

test('只有自己在操作时不提示重叠', () => {
  const overlap = describeOperatorOverlap([{ actor: 'admin', target: 'lamp1' }], 'admin')
  assert.equal(overlap.overlap, false)
  assert.equal(overlap.message, '')
})
