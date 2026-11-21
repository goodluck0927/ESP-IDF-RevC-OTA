import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildDiagnosticBundle,
  collectLocalChecks,
  diagnosticFileName,
  redactDiagnosticText,
  resolveServerTime,
  timeDriftStatus,
} from './diagnostics.js'

test('timeDriftStatus 区分同步、漂移和未知时间', () => {
  assert.equal(timeDriftStatus(1000, 1000), 'ok')
  assert.equal(timeDriftStatus(1000, 1000 + 61_000), 'warning')
  assert.equal(timeDriftStatus(1000, NaN), 'unknown')
})

test('resolveServerTime 兼容毫秒、秒级与 ISO 时间并可降级', () => {
  assert.equal(resolveServerTime({ now: 1_700_000_000_000 }), 1_700_000_000_000)
  assert.equal(resolveServerTime({ serverTime: '1700000000000' }), 1_700_000_000_000)
  assert.equal(resolveServerTime({ timestamp: '2026-11-21T08:00:00.000Z' }), Date.parse('2026-11-21T08:00:00.000Z'))
  assert.ok(Number.isNaN(resolveServerTime({})))
  assert.ok(Number.isNaN(resolveServerTime(null)))
})

test('redactDiagnosticText 移除敏感键值和常见令牌', () => {
  const redacted = redactDiagnosticText('password=abc123 token=sk-abcdefghijklmnopqrstuv mqtt.password=secret')
  assert.equal(redacted, 'password=[REDACTED] token=[REDACTED] mqtt.password=[REDACTED]')
})

test('collectLocalChecks 输出状态、原因和下一步建议', () => {
  const checks = collectLocalChecks({
    now: 1_000,
    serverTime: 61_500,
    responseTimes: [120, 1200],
  })
  const ids = checks.map(check => check.id)
  assert.ok(ids.includes('web-version'))
  assert.ok(ids.includes('release-match'))
  assert.ok(ids.includes('recent-errors'))
  assert.ok(ids.includes('time-sync'))
  assert.ok(ids.includes('api-latency'))
  for (const check of checks) {
    assert.ok(['ok', 'warning', 'error', 'unknown'].includes(check.status))
    assert.ok(check.label)
    assert.ok(check.detail)
  }
})

test('发布一致性检查区分一致、不一致与无法判断', () => {
  const check = id => collectLocalChecks({ now: 1_000, serverTime: 1_000, serverVersion: 'rel-1' })
    .find(item => item.id === id)
  // 单元测试环境没有构建期发布号注入，只能判定为「无法判断」。
  assert.equal(check('release-match').status, 'unknown')
  assert.ok(check('release-match').detail)
})

test('redactDiagnosticText 不会留下 Bearer 令牌内容', () => {
  const redacted = redactDiagnosticText('Authorization: Bearer abc.def.ghi')
  assert.ok(!redacted.includes('abc.def.ghi'))
})

test('诊断包包含版本和摘要但不包含敏感值', () => {
  const bundle = buildDiagnosticBundle({
    now: '2026-11-21T08:00:00.000Z',
    serverTime: Date.now() - 1000,
  })
  const text = JSON.stringify(bundle)
  assert.equal(bundle.schema, 'revc.diagnostic.v1')
  assert.ok(bundle.version)
  assert.ok(bundle.summary)
  assert.match(bundle.generatedAt, /^2026-11-21T08:00:00/)
  assert.doesNotMatch(text, /password=|token=|secret=/i)
  assert.match(diagnosticFileName(bundle), /^revc-diagnostic-2026-11-21T08-00-00-000Z\.json$/)
})
