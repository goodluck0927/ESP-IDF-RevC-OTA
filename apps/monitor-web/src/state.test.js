import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  STATUS,
  createStatusMachine,
  withTimeout,
  guardDuplicate,
  describeConflict,
} from './state.js'
import {
  formatMetricValue,
  formatTrendDelta,
  formatRelativeTime,
  formatStaleSince,
} from './format.js'

test('状态机初始状态为空闲', () => {
  const machine = createStatusMachine()
  assert.equal(machine.status, STATUS.IDLE)
  assert.equal(machine.label, '空闲')
})

test('状态机支持合法转换', () => {
  const machine = createStatusMachine()
  assert.equal(machine.transition(STATUS.PENDING), true)
  assert.equal(machine.transition(STATUS.WAITING), true)
  assert.equal(machine.transition(STATUS.SUCCESS), true)
  assert.equal(machine.status, STATUS.SUCCESS)
  assert.equal(machine.label, '成功')
})

test('状态机拒绝非法转换且不改变状态', () => {
  const machine = createStatusMachine()
  assert.equal(machine.transition(STATUS.SUCCESS), false)
  assert.equal(machine.status, STATUS.IDLE)

  machine.set(STATUS.SUCCESS)
  assert.equal(machine.transition(STATUS.WAITING), false)
  assert.equal(machine.status, STATUS.SUCCESS)
})

test('状态机终态可重试或重置', () => {
  const machine = createStatusMachine()
  machine.set(STATUS.TIMEOUT)
  assert.equal(machine.transition(STATUS.PENDING), true)

  machine.set(STATUS.FAILED)
  assert.equal(machine.reset(), true)
  assert.equal(machine.status, STATUS.IDLE)
})

test('状态机未知输入回退为空闲', () => {
  const machine = createStatusMachine('乱码状态')
  assert.equal(machine.status, STATUS.IDLE)
})

test('withTimeout 正常完成', async () => {
  const [promise, cancel] = withTimeout(Promise.resolve('ok'), 1000)
  assert.equal(await promise, 'ok')
  cancel()
})

test('withTimeout 超时触发回调并 reject', async () => {
  let timeoutCalled = false
  const [promise] = withTimeout(new Promise(() => {}), 20, () => {
    timeoutCalled = true
  })
  await assert.rejects(promise, /REQUEST_TIMEOUT/)
  assert.equal(timeoutCalled, true)
})

test('withTimeout 可主动取消', async () => {
  const [promise, cancel] = withTimeout(Promise.resolve('ok'), 1000)
  cancel()
  await assert.rejects(promise, /REQUEST_CANCELLED/)
})

test('guardDuplicate 锁定期间不重复执行', async () => {
  let calls = 0
  const guarded = guardDuplicate(async () => {
    calls += 1
    await new Promise((resolve) => setTimeout(resolve, 30))
    return 'done'
  })

  const first = guarded()
  const second = await guarded()
  assert.equal(second, undefined)
  assert.equal(calls, 1)
  assert.equal(await first, 'done')
})

test('guardDuplicate 完成后可再次执行', async () => {
  let calls = 0
  const guarded = guardDuplicate(async () => {
    calls += 1
  })
  await guarded()
  await guarded()
  assert.equal(calls, 2)
})

test('describeConflict 检测设备冲突', () => {
  const result = describeConflict({ device: '旧设备' }, { device: '新设备' })
  assert.equal(result.conflict, true)
  assert.match(result.message, /旧设备/)
})

test('describeConflict 检测版本冲突', () => {
  const result = describeConflict({ version: '1.0.0' }, { version: '1.1.0' })
  assert.equal(result.conflict, true)
})

test('describeConflict 目标匹配时无冲突', () => {
  const result = describeConflict({ device: 'a', version: '1' }, { device: 'a', version: '1' })
  assert.equal(result.conflict, false)
})

test('formatMetricValue 格式化数值与单位', () => {
  assert.equal(formatMetricValue(23.45), '23.45')
  assert.equal(formatMetricValue(23.45, '°C'), '23.45 °C')
  assert.equal(formatMetricValue(23.45, '°C', 1), '23.5 °C')
  assert.equal(formatMetricValue(NaN), '—')
})

test('formatTrendDelta 返回方向与文案', () => {
  const up = formatTrendDelta(20, 20.6, '°C')
  assert.equal(up.direction, 'up')
  assert.match(up.text, /较上次 \+0\.6 °C/)

  const down = formatTrendDelta(20, 19.4, '°C')
  assert.equal(down.direction, 'down')
  assert.match(down.text, /较上次 -0\.6 °C/)

  assert.equal(formatTrendDelta(20, 20, '°C').direction, 'flat')
  assert.equal(formatTrendDelta(NaN, 20, '°C').direction, 'flat')
})

test('formatRelativeTime 相对时间', () => {
  const now = Date.parse('2026-11-21T10:00:00+08:00')
  assert.equal(formatRelativeTime(null), '从未')
  assert.equal(formatRelativeTime(new Date(now - 30_000).toISOString(), now), '30 秒前')
  assert.equal(formatRelativeTime(new Date(now - 300_000).toISOString(), now), '5 分钟前')
  assert.equal(formatRelativeTime(new Date(now - 3_600_000).toISOString(), now), '1 小时前')
})

test('formatStaleSince 输出快照时间', () => {
  assert.match(formatStaleSince('2026-11-21T10:12:34+08:00'), /^快照时间 \d{2}:\d{2}:\d{2}$/)
  assert.equal(formatStaleSince(null), '')
})
