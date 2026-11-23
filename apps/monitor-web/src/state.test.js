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

// 竞态断言必须快速失败而不是挂起整个测试进程。
function within(promise, ms = 500) {
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('等待超时')), ms)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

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

test('guardDuplicate 异常结束后可再次执行', async () => {
  let calls = 0
  const guarded = guardDuplicate(async () => {
    calls += 1
    if (calls === 1) throw new Error('boom')
    return 'done'
  })
  await assert.rejects(guarded(), /boom/)
  assert.equal(await guarded(), 'done')
  assert.equal(calls, 2)
})

test('guardDuplicate 主动释放后可立即启动新任务', async () => {
  const seen = []
  const guarded = guardDuplicate(async (tag) => {
    seen.push(tag)
    await new Promise((resolve) => setTimeout(resolve, 20))
    return tag
  })

  const first = guarded('旧目标')
  // 旧任务尚未 settle：释放后必须能立刻发起新任务。
  guarded.release()
  const second = guarded('新目标')
  assert.deepEqual(seen, ['旧目标', '新目标'])
  assert.equal(await first, '旧目标')
  assert.equal(await second, '新目标')
})

test('guardDuplicate 旧任务晚到完成不会误解锁新任务', async () => {
  const resolvers = []
  let calls = 0
  const guarded = guardDuplicate(async () => {
    calls += 1
    await new Promise((resolve) => { resolvers.push(resolve) })
    return calls
  })

  const first = guarded()
  guarded.release()
  const second = guarded()
  assert.equal(calls, 2)

  // 旧任务此时才完成：它的 finally 不得释放新任务持有的锁。
  resolvers[0]()
  await first
  assert.equal(await within(guarded()), undefined)
  assert.equal(calls, 2)

  resolvers[1]()
  await second
})

test('guardDuplicate 旧任务晚到完成不会破坏当前锁状态', async () => {
  const resolvers = []
  const guarded = guardDuplicate(async () => {
    await new Promise((resolve) => { resolvers.push(resolve) })
    return 'ok'
  })

  const first = guarded()
  guarded.release()
  const second = guarded()

  // 旧任务先完成，新任务后完成：锁应随新任务完成而释放，而不是卡死或被旧任务抢先释放。
  resolvers[0]()
  await first
  resolvers[1]()
  await second

  const third = guarded()
  resolvers[2]()
  assert.equal(await within(third), 'ok')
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
