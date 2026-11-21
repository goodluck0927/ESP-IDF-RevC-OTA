import test from 'node:test'
import assert from 'node:assert/strict'
import { boundResourceTimingBuffer, redact, errorAdvice } from './observability.js'

test('资源缓冲上限被设置为有界窗口', () => {
  const calls = []
  const perf = { setResourceTimingBufferSize: size => calls.push(size) }
  assert.equal(boundResourceTimingBuffer(perf), true)
  // 与 Chromium 默认环形缓冲一致：保持确定的有界窗口，又不影响 DevTools 排查深度。
  assert.deepEqual(calls, [250])
})

test('浏览器不支持资源缓冲上限时保持默认行为', () => {
  assert.equal(boundResourceTimingBuffer({}), false)
  assert.equal(boundResourceTimingBuffer(null), false)
  assert.equal(boundResourceTimingBuffer(undefined), false)
})

test('设置资源缓冲上限抛错时不阻断页面', () => {
  const perf = {
    setResourceTimingBufferSize() {
      throw new Error('unsupported')
    },
  }
  assert.equal(boundResourceTimingBuffer(perf), false)
})

test('可观测事件不含凭据字段', () => {
  // 键名保留用于定位，凭据值必须整体消失。
  assert.equal(redact('/api/devices?token=abc'), '/api/devices?token=[REDACTED]')
  assert.equal(redact('password: hunter2'), 'password: [REDACTED]')
  assert.ok(!redact('mqtt_password=s3cret').includes('s3cret'))
  assert.ok(!redact('Authorization: Bearer abc.def').includes('abc.def'))
  assert.ok(errorAdvice('timeout').length > 0)
  assert.ok(errorAdvice('network').length > 0)
})
