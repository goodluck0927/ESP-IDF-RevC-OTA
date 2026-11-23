import test from 'node:test'
import assert from 'node:assert/strict'
import {
  QUALITY,
  clockDriftMs,
  createBackoffScheduler,
  createRetryController,
  createTimeline,
  describeReconnect,
  hasClockDrift,
  nextRetryDelayMs,
  normalizeTimestamps,
  timelineSeries,
} from './data-quality.js'

// 退避调度器的假定时器：不真正 sleep，只记录安排的回调与各自的延迟。
function createFakeTimers() {
  let clock = 0
  let seq = 0
  const pending = new Map()
  const delays = []
  return {
    delays,
    setTimeoutFn(callback, delay) {
      const id = ++seq
      delays.push(Number(delay) || 0)
      pending.set(id, { callback, at: clock + (Number(delay) || 0) })
      return id
    },
    clearTimeoutFn(id) {
      pending.delete(id)
    },
    get pendingCount() {
      return pending.size
    },
    runAll() {
      const due = [...pending.entries()].sort((a, b) => a[1].at - b[1].at)
      for (const [id, item] of due) {
        if (!pending.has(id)) continue
        pending.delete(id)
        clock = Math.max(clock, item.at)
        item.callback()
      }
    },
  }
}

// 冻结 Date.now：controller 在创建时捕获 now 引用，冻结后延迟可以精确断言。
function withFrozenClock(run) {
  const realNow = Date.now
  Date.now = () => 1_700_000_000_000
  try {
    return run()
  } finally {
    Date.now = realNow
  }
}

function createScheduler(timers, options = {}) {
  return createBackoffScheduler({
    baseMs: 2500,
    maxMs: 30_000,
    factor: 2,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    ...options,
  })
}

test('normalizeTimestamps distinguishes device, server and browser time', () => {
  const result = normalizeTimestamps({
    deviceTime: 1000,
    receivedAt: 1500,
    displayedAt: 1600,
  })
  assert.equal(result.deviceTime, 1000)
  assert.equal(result.receivedAt, 1500)
  assert.equal(result.displayedAt, 1600)
  assert.equal(result.source, 'server')
})

test('clock drift is detected only above the configured threshold', () => {
  assert.equal(clockDriftMs({ deviceTime: 1_000, receivedAt: 1_100 }), 100)
  assert.equal(hasClockDrift({ deviceTime: 1_000, receivedAt: 1_100 }), false)
  assert.equal(hasClockDrift({ deviceTime: 1_000, receivedAt: 500_000 }), true)
  assert.equal(clockDriftMs({ deviceTime: 'bad', receivedAt: 100 }), null)
})

test('timeline keeps the latest sample of a sampling slot and counts the duplicate', () => {
  const timeline = createTimeline()
  assert.equal(timeline.addPoint({ receivedAt: 1000, value: 26 }).quality, QUALITY.OK)
  assert.equal(timeline.addPoint({ receivedAt: 1200, value: 26 }).quality, QUALITY.DUPLICATE)
  assert.equal(timeline.points().length, 1)
  assert.equal(timeline.stats().duplicateCount, 1)
  assert.deepEqual(timelineSeries(timeline), [[1200, 26]])
})

test('timeline prevents device clock rollback from making history jump backward', () => {
  const timeline = createTimeline()
  timeline.addPoint({ receivedAt: 10_000, value: 26, deviceTime: 9_000 })
  const late = timeline.addPoint({ receivedAt: 9_000, value: 27, deviceTime: 1_000 })
  assert.equal(late.quality, QUALITY.OUT_OF_ORDER)
  const series = timelineSeries(timeline)
  assert.equal(series.length, 2)
  assert.ok(series[0][0] <= series[1][0], 'history must remain server-arrival ordered')
})

test('timeline never lets a late duplicate overwrite a newer sample of the same slot', () => {
  const timeline = createTimeline()
  timeline.addPoint({ receivedAt: 1200, value: 26 })
  const late = timeline.addPoint({ receivedAt: 1100, value: 25 })
  assert.equal(late.accepted, false)
  assert.equal(late.quality, QUALITY.DUPLICATE)
  assert.deepEqual(timelineSeries(timeline), [[1200, 26]])
})

test('timeline marks missing and out-of-range values', () => {
  const timeline = createTimeline()
  assert.deepEqual(timeline.addPoint({ receivedAt: 'bad', value: 1 }), { accepted: false, quality: QUALITY.MISSING })
  assert.equal(timeline.addPoint({ receivedAt: 1000, value: 1e20 }).quality, QUALITY.OUT_OF_RANGE)
  assert.equal(timeline.points()[0].value, 1e20)
})

test('retry delay uses exponential backoff with a maximum bound', () => {
  assert.equal(nextRetryDelayMs(0), 1000)
  assert.equal(nextRetryDelayMs(1), 2000)
  assert.equal(nextRetryDelayMs(2), 4000)
  assert.equal(nextRetryDelayMs(20, { maxMs: 30_000 }), 30_000)
})

test('retry controller exposes attempts and next attempt time', () => {
  let current = 10_000
  const controller = createRetryController({ now: () => current })
  controller.recordFailure()
  assert.equal(controller.state.attempt, 1)
  assert.equal(controller.state.nextAttemptAt, 11_000)
  current = 10_500
  assert.equal(controller.state.nextDelayMs, 500)
  controller.recordSuccess()
  assert.deepEqual(controller.state, { attempt: 0, nextAttemptAt: 0, nextDelayMs: 0 })
})

test('reconnect description states the retry count and the next attempt time', () => {
  assert.equal(describeReconnect({ attempt: 0 }), '')
  assert.equal(describeReconnect({ attempt: 2 }), '连接中断 · 已重试 2 次')
  const text = describeReconnect({ attempt: 3, nextAttemptAt: 11_000, now: () => 8_000 })
  assert.match(text, /已重试 3 次/)
  assert.match(text, /下次尝试/)
  assert.match(text, /3 秒后/)
})

test('backoff scheduler delays the callback by the controller next delay', () => {
  withFrozenClock(() => {
    const timers = createFakeTimers()
    const scheduler = createScheduler(timers)
    scheduler.controller.recordFailure()
    const expected = scheduler.controller.state.nextDelayMs
    let called = 0
    scheduler.schedule(() => { called += 1 })
    assert.equal(timers.pendingCount, 1)
    assert.equal(timers.delays[0], expected)
    timers.runAll()
    assert.equal(called, 1)
  })
})

test('backoff scheduler replaces the pending timer instead of stacking callbacks', () => {
  withFrozenClock(() => {
    const timers = createFakeTimers()
    const scheduler = createScheduler(timers)
    const calls = []
    scheduler.schedule(() => calls.push('first'))
    scheduler.schedule(() => calls.push('second'))
    assert.equal(timers.pendingCount, 1)
    timers.runAll()
    assert.deepEqual(calls, ['second'])
  })
})

test('backoff scheduler cancel drops the pending callback', () => {
  withFrozenClock(() => {
    const timers = createFakeTimers()
    const scheduler = createScheduler(timers)
    const calls = []
    scheduler.schedule(() => calls.push('boom'))
    scheduler.cancel()
    assert.equal(timers.pendingCount, 0)
    timers.runAll()
    assert.deepEqual(calls, [])
  })
})

test('backoff scheduler returns to the base delay after a success', () => {
  withFrozenClock(() => {
    const timers = createFakeTimers()
    const scheduler = createScheduler(timers)
    scheduler.controller.recordFailure()
    scheduler.controller.recordFailure()
    scheduler.controller.recordFailure()
    scheduler.schedule(() => {})
    assert.equal(timers.delays[0], 10_000)
    scheduler.controller.recordSuccess()
    assert.equal(scheduler.controller.state.attempt, 0)
    scheduler.schedule(() => {})
    assert.equal(timers.delays[1], 2500)
  })
})

test('backoff scheduler grows exponentially and caps the delay at maxMs', () => {
  withFrozenClock(() => {
    const timers = createFakeTimers()
    const scheduler = createScheduler(timers)
    const observed = []
    for (let attempt = 0; attempt < 6; attempt += 1) {
      scheduler.controller.recordFailure()
      scheduler.schedule(() => {})
      observed.push(timers.delays[timers.delays.length - 1])
    }
    assert.deepEqual(observed, [2500, 5000, 10_000, 20_000, 30_000, 30_000])
    // 与退避原语的数值序列保持一致。
    assert.equal(observed[0], nextRetryDelayMs(0, { baseMs: 2500, maxMs: 30_000 }))
    assert.equal(observed[4], nextRetryDelayMs(4, { baseMs: 2500, maxMs: 30_000 }))
  })
})
