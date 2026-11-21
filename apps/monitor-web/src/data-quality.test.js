import test from 'node:test'
import assert from 'node:assert/strict'
import {
  QUALITY,
  clockDriftMs,
  createRetryController,
  createTimeline,
  describeReconnect,
  hasClockDrift,
  nextRetryDelayMs,
  normalizeTimestamps,
  timelineSeries,
} from './data-quality.js'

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
