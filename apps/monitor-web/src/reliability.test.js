import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  REQUEST_KIND,
  TIMEOUT_STAGES,
  backoffDelay,
  canRetry,
  createRequestId,
  hasSensitiveData,
  isDangerousPath,
  redactSensitive,
  timeoutStage,
  withIdempotentRetry,
  withRequestId,
} from './reliability.js'

test('createRequestId 生成可追踪的唯一 ID', () => {
  assert.match(createRequestId(), /^req_[0-9a-f-]{36}$/)
  assert.notEqual(createRequestId(), createRequestId())
})

test('设备控制被识别为危险请求', () => {
  assert.equal(isDangerousPath('devices/lamp1/command', 'POST'), true)
  assert.equal(isDangerousPath('devices/lamp1/command', 'GET'), false)
  assert.equal(isDangerousPath('rules', 'POST'), false)
})

test('withRequestId 保留合法 ID 并补充缺失 ID', () => {
  const requestId = createRequestId()
  assert.equal(withRequestId({ action: 'on' }, requestId).request_id, requestId)
  assert.equal(withRequestId({ action: 'on', request_id: 'fixed-request-id' }, requestId, 'fixed-request-id').request_id, 'fixed-request-id')
  assert.equal(withRequestId({ action: 'on', request_id: 'body-request-id' }, requestId).request_id, 'body-request-id')
  assert.equal(withRequestId(undefined, requestId), undefined)
})

test('危险请求失败后不允许自动重试', async () => {
  let calls = 0
  await assert.rejects(
    withIdempotentRetry(async () => {
      calls += 1
      throw Object.assign(new Error('network'), { category: 'network' })
    }, { kind: REQUEST_KIND.DANGEROUS }),
    /network/,
  )
  assert.equal(calls, 1)
})

test('安全请求网络失败按同一请求 ID 退避重试', async () => {
  const calls = []
  const seenIds = new Set()
  const result = await withIdempotentRetry(async (requestId, attempt) => {
    calls.push(attempt)
    seenIds.add(requestId)
    if (attempt === 0) throw Object.assign(new Error('network'), { category: 'network' })
    return { requestId }
  }, { sleep: async () => {} })
  assert.deepEqual(calls, [0, 1])
  assert.equal(seenIds.size, 1)
  assert.equal(result.requestId, [...seenIds][0])
})

test('业务冲突与鉴权错误不自动重试', () => {
  assert.equal(canRetry({ status: 409, attempt: 0 }), false)
  assert.equal(canRetry({ status: 401, attempt: 0 }), false)
  assert.equal(canRetry({ status: 500, attempt: 0 }), true)
  assert.equal(canRetry({ status: 500, attempt: 2, maxAttempts: 2 }), false)
})

test('指数退避有上限和抖动', () => {
  assert.ok(backoffDelay(0) >= 500)
  assert.ok(backoffDelay(10) <= 8250)
})

test('超时文案区分浏览器、MQTT、设备回报与执行失败', () => {
  assert.equal(timeoutStage('BROWSER_TIMEOUT').label, TIMEOUT_STAGES.BROWSER.label)
  assert.equal(timeoutStage('MQTT_DELIVERY_TIMEOUT').label, 'MQTT 未送达')
  assert.equal(timeoutStage('DEVICE_ACK_TIMEOUT').label, '设备已接收但未回报')
  assert.equal(timeoutStage('DEVICE_FAILED').label, '设备执行失败')
  assert.equal(timeoutStage('UNKNOWN'), null)
  for (const stage of Object.values(TIMEOUT_STAGES)) {
    assert.match(stage.message, /。/)
  }
})

test('敏感字段递归脱敏且不修改原对象', () => {
  const input = {
    username: 'admin',
    password: 'secret-value',
    mqtt: { password: 'mqtt-secret', host: '127.0.0.1' },
    items: [{ api_key: 'abcd', name: 'hook' }],
    text: 'token=abcd&name=hook',
  }
  const output = redactSensitive(input)
  assert.equal(output.password, '[REDACTED]')
  assert.equal(output.mqtt.password, '[REDACTED]')
  assert.equal(output.items[0].api_key, '[REDACTED]')
  assert.match(output.text, /token=\[REDACTED\]/)
  assert.equal(input.password, 'secret-value')
  assert.equal(hasSensitiveData(input), true)
})
