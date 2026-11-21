import test from 'node:test'
import assert from 'node:assert/strict'
import {
  computeHealth,
  describeCoverage,
  detectAnomalies,
  detectGaps,
  downsample,
  exceedDuration,
  filterByRange,
  mergeAnomalies,
  RETENTION_MS,
  summarizeSeries,
} from './summary.js'

const base = 1_700_000_000_000

function series(values, step = 15_000) {
  return values.map((value, index) => [base + index * step, value])
}

test('filterByRange 只保留区间内的有限数据点', () => {
  const input = [[base, 1], [base + 1000, 2], [base + 2000, null], [base + 3000, 4]]
  const filtered = filterByRange(input, base, base + 2500)
  assert.equal(filtered.length, 2)
  assert.deepEqual(filtered.map(([, value]) => value), [1, 2])
})

test('describeCoverage 在窗口长于实际覆盖时说明真实跨度', () => {
  const note = describeCoverage({ from: base, to: base + 5 * 60_000 }, 24 * 3600_000, 20)
  assert.match(note, /仅保留最近/)
  assert.match(note, /5 分钟/)
  assert.match(note, /20 个采样点/)
})

test('describeCoverage 在覆盖充足时不给出提示', () => {
  assert.equal(describeCoverage({ from: base, to: base + 3600_000 }, 3600_000, 60), '')
  assert.equal(describeCoverage(null, 3600_000, 0), '')
})

test('RETENTION_MS 与采集端保留窗口一致', () => {
  assert.equal(RETENTION_MS, 10 * 60_000)
})

test('downsample 在数据量大时按桶聚合为均值', () => {
  const input = series(Array.from({ length: 300 }, (_, index) => index))
  const reduced = downsample(input, 30)
  assert.ok(reduced.length <= 31 && reduced.length >= 25)
  assert.ok(reduced.every(([time, value]) => Number.isFinite(time) && Number.isFinite(value)))
})

test('downsample 在数据量小时保持原样', () => {
  const input = series([1, 2, 3])
  assert.deepEqual(downsample(input, 120), input)
})

test('exceedDuration 累计阈值外时长', () => {
  const input = series([10, 10, 40, 40, 10])
  const duration = exceedDuration(input, [0, 30])
  assert.ok(duration > 0)
  assert.equal(exceedDuration(series([10, 10, 10]), [0, 30]), 0)
})

test('summarizeSeries 生成含来源与时间范围的摘要', () => {
  const input = series([20, 22, 24, 26, 28, 30, 40])
  const summary = summarizeSeries(input, {
    unit: '°C',
    label: '温度',
    thresholds: [15, 30],
    rangeMs: 3600_000,
    now: base + 120_000,
    source: '温室一 · 空气环境站',
  })
  assert.equal(summary.ok, true)
  assert.match(summary.text, /平均温度/)
  assert.match(summary.text, /最高/)
  assert.match(summary.text, /超过阈值/)
  assert.equal(summary.source, '温室一 · 空气环境站')
  assert.ok(summary.range.text.includes('至'))
})

test('summarizeSeries 在没有有效读数时返回可读提示', () => {
  const summary = summarizeSeries([], { label: '湿度', unit: '%RH' })
  assert.equal(summary.ok, false)
  assert.match(summary.text, /没有有效读数/)
  assert.equal(summary.stats, null)
})

test('detectAnomalies 识别阈值超限', () => {
  const input = series([20, 21, 22, 23, 45, 24])
  const anomalies = detectAnomalies(input, { thresholds: [0, 30], label: '温度', unit: '°C' })
  assert.equal(anomalies.length, 1)
  assert.equal(anomalies[0].type, '阈值超限')
  assert.match(anomalies[0].condition, /超出阈值/)
  assert.ok(anomalies[0].advice.length > 0)
})

test('detectAnomalies 识别偏离滑动平均', () => {
  const input = series([20, 20, 20, 20, 20, 60, 20])
  const anomalies = detectAnomalies(input, { stdFactor: 2, window: 4, label: '温度', unit: '°C' })
  assert.ok(anomalies.some((item) => item.type === '偏离滑动平均'))
})

test('detectAnomalies 识别长时间不变', () => {
  const input = series([20, 20, 20, 20, 20, 20])
  const anomalies = detectAnomalies(input, { window: 4, flatMs: 30_000, label: '温度', unit: '°C' })
  assert.ok(anomalies.some((item) => item.type === '长时间不变'))
})

test('detectAnomalies 在数据不足时返回空数组', () => {
  assert.deepEqual(detectAnomalies(series([1, 2]), {}), [])
})

test('detectGaps 识别超出期望间隔的缺失', () => {
  const input = [[base, 1], [base + 15_000, 2], [base + 120_000, 3]]
  const gaps = detectGaps(input, 15_000, { label: '温度' })
  assert.equal(gaps.length, 1)
  assert.equal(gaps[0].type, '数据缺失')
})

test('computeHealth 汇总频率、延迟与失败率并给出状态', () => {
  const healthy = computeHealth({
    role: 'sensor01',
    name: '空气环境站',
    seen: base,
    timing: { p95GapMs: 15_000, failureRate: 0.01 },
  }, { now: base + 5_000, expectedMs: 15_000 })
  assert.equal(healthy.status, 'good')
  assert.equal(healthy.cadenceMs, 15_000)
  assert.equal(healthy.latencyMs, 5_000)
  assert.equal(healthy.failureRate, 0.01)
})

test('computeHealth 在多项异常时标记为需维护', () => {
  const risky = computeHealth({
    role: 'sensor02',
    seen: base,
    timing: { p95GapMs: 120_000, failureRate: 0.4 },
  }, { now: base + 120_000, expectedMs: 15_000 })
  assert.equal(risky.status, 'bad')
  assert.equal(risky.statusLabel, '需维护')
  assert.ok(risky.problems.length >= 2)
})

test('computeHealth 对从未上报的设备返回待确认', () => {
  const pending = computeHealth({ role: 'sensor03' }, { now: base })
  assert.equal(pending.status, 'neutral')
  assert.equal(pending.statusLabel, '待确认')
})

test('mergeAnomalies 合并重复记录并按开始时间倒序', () => {
  const merged = mergeAnomalies([
    [{ id: 'a', startedAt: 10, durationMs: 0 }],
    [{ id: 'a', startedAt: 5, durationMs: 20 }, { id: 'b', startedAt: 30, durationMs: 0 }],
  ])
  assert.equal(merged.length, 2)
  assert.equal(merged[0].id, 'b')
  assert.equal(merged[1].startedAt, 5)
  assert.equal(merged[1].durationMs, 20)
})
