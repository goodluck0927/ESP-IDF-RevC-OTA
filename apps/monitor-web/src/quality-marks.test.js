import test from 'node:test'
import assert from 'node:assert/strict'
import { describeQuality, summarizeField, summarizeSensor } from './quality-marks.js'

const base = 1_700_000_000_000

test('采样缺失时标记为数据缺失并给出下一步建议', () => {
  const summary = summarizeField([], { now: base })
  assert.equal(summary.quality, 'missing')
  assert.equal(summary.tone, 'error')
  assert.equal(summary.samples, 0)
  assert.ok(describeQuality(summary, { name: 'J7' }).includes('尚未收到'))
})

test('上报超时按超过阈值的时间标记', () => {
  const summary = summarizeField([[base - 60_000, 21.5]], { now: base, staleMs: 15_000 })
  assert.equal(summary.quality, 'stale')
  assert.equal(summary.tone, 'warning')
  assert.ok(summary.staleMs >= 60_000)
})

test('重复上报按同一采样窗口去重并计数', () => {
  // 服务端按 4 秒窗口粗采样，真实重复通常发生在百毫秒内。
  const summary = summarizeField([[base - 2000, 20], [base - 1900, 21]], { now: base })
  assert.equal(summary.quality, 'duplicate')
  assert.ok(summary.duplicateCount >= 1)
  assert.equal(summary.samples, 1)
})

test('乱序上报不会让历史曲线回跳', () => {
  const summary = summarizeField([[base - 1000, 21], [base - 2000, 20]], { now: base })
  assert.ok(summary.outOfOrderCount >= 1)
  assert.equal(summary.quality, 'out-of-order')
})

test('连续归零判定为疑似设备重启', () => {
  const points = []
  for (let index = 0; index < 6; index += 1) points.push([base - (6 - index) * 1000, 0])
  const summary = summarizeField(points, { now: base })
  assert.equal(summary.resetSuspected, true)
  assert.equal(summary.quality, 'reset')
})

test('数值越界按错误处理', () => {
  const summary = summarizeField([[base - 1000, 1e13]], { now: base })
  assert.equal(summary.quality, 'out-of-range')
  assert.equal(summary.tone, 'error')
})

test('正常采样标记为正常并给出最近成功时间', () => {
  const summary = summarizeField([[base - 5000, 21.5], [base - 1000, 22.1]], { now: base })
  assert.equal(summary.quality, 'ok')
  assert.equal(summary.tone, 'ok')
  assert.equal(summary.lastGoodAt, base - 1000)
})

test('端点汇总取最差指标并保留逐指标明细', () => {
  const sensor = {
    series: {
      temperature: [[base - 1000, 21.5]],
      humidity: [[base - 90_000, 60]],
    },
  }
  const summary = summarizeSensor(sensor, { now: base, staleMs: 15_000 })
  assert.equal(summary.quality, 'stale')
  assert.equal(summary.perField.temperature.quality, 'ok')
  assert.equal(summary.perField.humidity.quality, 'stale')
  assert.equal(summary.fields.length, 2)
})

test('端点完全没有序列时标记缺失', () => {
  const summary = summarizeSensor({ series: {} }, { now: base })
  assert.equal(summary.quality, 'missing')
})
