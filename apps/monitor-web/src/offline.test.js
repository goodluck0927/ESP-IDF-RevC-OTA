import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  OFFLINE_CONTROL_MESSAGE,
  isControlRequest,
  network,
  offlineControlMessage,
} from './offline.js'
import { api } from './stores/session.js'

test('设备控制与 OTA 激活被识别为控制类请求', () => {
  assert.equal(isControlRequest('devices/fan/command', 'POST'), true)
  assert.equal(isControlRequest('devices/fan/command', 'GET'), false)
  assert.equal(isControlRequest('ota/releases/r-1/activate', 'POST'), true)
})

test('读取类与普通配置类请求不算控制操作', () => {
  assert.equal(isControlRequest('devices', 'GET'), false)
  assert.equal(isControlRequest('dashboard', 'GET'), false)
  assert.equal(isControlRequest('rules', 'POST'), false)
  assert.equal(isControlRequest('scenes', 'POST'), false)
  assert.equal(isControlRequest('users', 'POST'), false)
  assert.equal(isControlRequest('notifications/read-all', 'POST'), false)
})

test('在线状态下不拦截任何请求', () => {
  network.online = true
  assert.equal(offlineControlMessage('devices/fan/command', 'POST'), '')
  assert.equal(offlineControlMessage('ota/releases/r-1/activate', 'POST'), '')
})

test('离线时控制类请求被拦截并给出可执行提示', () => {
  network.online = false
  assert.equal(offlineControlMessage('devices/fan/command', 'POST'), OFFLINE_CONTROL_MESSAGE)
  assert.equal(offlineControlMessage('ota/releases/r-1/activate', 'POST'), OFFLINE_CONTROL_MESSAGE)
  network.online = true
})

test('离线时读取与配置请求仍然放行', () => {
  network.online = false
  assert.equal(offlineControlMessage('dashboard', 'GET'), '')
  assert.equal(offlineControlMessage('rules', 'POST'), '')
  assert.equal(offlineControlMessage('audit', 'GET'), '')
  network.online = true
})

test('拦截提示说明恢复网络后才能操作', () => {
  assert.match(OFFLINE_CONTROL_MESSAGE, /恢复网络/)
  assert.match(OFFLINE_CONTROL_MESSAGE, /设备控制/)
})

test('离线时 api() 拦截设备控制且不发出任何请求', async () => {
  const originalFetch = globalThis.fetch
  let called = 0
  globalThis.fetch = async () => {
    called += 1
    throw new Error('离线守卫失效：请求已发出')
  }
  network.online = false
  try {
    await assert.rejects(
      () => api('devices/fan/command', { action: 'on' }),
      error => {
        assert.equal(error.code, 'OFFLINE_BLOCKED')
        assert.equal(error.category, 'network')
        assert.equal(error.message, OFFLINE_CONTROL_MESSAGE)
        return true
      },
    )
    assert.equal(called, 0, '离线时不应发出设备控制请求')
  } finally {
    network.online = true
    globalThis.fetch = originalFetch
  }
})

test('离线时 api() 仍然放行读取请求', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ devices: [] }),
  })
  network.online = false
  try {
    const reply = await api('devices')
    assert.deepEqual(reply.devices, [])
  } finally {
    network.online = true
    globalThis.fetch = originalFetch
  }
})

test('响应缺少 headers 时仍按成功处理，不误判为网络错误', async () => {
  const originalFetch = globalThis.fetch
  // 回归用例：部分代理或测试桩返回的响应对象没有 headers，
  // 读取幂等回放标记时必须容错，否则成功请求会被当成网络失败并无限重试。
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ devices: [] }),
  })
  try {
    const reply = await api('devices')
    assert.deepEqual(reply.devices, [])
    assert.equal(reply.replayed, undefined)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('服务端标记幂等回放时结果带 replayed 标识', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: name => (name === 'X-Console-Replayed' ? 'true' : null) },
    json: async () => ({ role: 'fan', action: 'on' }),
  })
  try {
    const reply = await api('devices/fan/command', { action: 'on' })
    assert.equal(reply.replayed, true)
    assert.equal(reply.action, 'on')
  } finally {
    globalThis.fetch = originalFetch
  }
})
