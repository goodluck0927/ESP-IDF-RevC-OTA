import test from 'node:test'
import assert from 'node:assert/strict'
import { createRenderer, defineComponent, h } from 'vue'
import { useDashboardSource } from './source.js'

// 极简内存渲染器：只为在 Node 里触发 onMounted / 卸载钩子，不需要真实 DOM。
function createNode(tag) {
  return { tag, children: [], parent: null, nodeType: 1 }
}

const nodeOps = {
  createElement: (tag) => createNode(tag),
  createText: (text) => ({ text }),
  createComment: (text) => ({ comment: text }),
  setText: (node, text) => { node.text = text },
  setElementText: (el, text) => { el.children = [{ text }] },
  insert: (child, parent, anchor) => {
    const index = anchor ? parent.children.indexOf(anchor) : -1
    child.parent = parent
    if (index >= 0) parent.children.splice(index, 0, child)
    else parent.children.push(child)
  },
  remove: (child) => {
    const parent = child.parent
    if (!parent) return
    const index = parent.children.indexOf(child)
    if (index >= 0) parent.children.splice(index, 1)
    child.parent = null
  },
  parentNode: (node) => node.parent,
  nextSibling: (node) => {
    const parent = node.parent
    if (!parent) return null
    const index = parent.children.indexOf(node)
    return index >= 0 ? parent.children[index + 1] || null : null
  },
  querySelector: () => null,
  setScopeId: (el, id) => { el.scopeId = id },
  patchProp: () => {},
}

const { createApp } = createRenderer(nodeOps)

const SNAPSHOT = {
  now: 1_700_000_000_000,
  devices: [{ role: 'relay-1', name: '排风扇', kind: 'relay', seen: 1_700_000_000_000, fresh: true }],
  sensors: [{ id: 'air-1', readings: { temperature: 26.2 }, series: { temperature: [[1_700_000_000_000, 26.2]] } }],
  sensorLink: true,
  sensorsConfigured: true,
  events: [],
}

async function withDom(fn) {
  const listeners = new Map()
  const previousDocument = globalThis.document
  const previousFetch = globalThis.fetch
  const previousSetTimeout = globalThis.setTimeout
  globalThis.document = {
    hidden: false,
    addEventListener: (name, handler) => listeners.set(name, handler),
    removeEventListener: (name) => listeners.delete(name),
  }
  const calls = []
  const timers = []
  globalThis.setTimeout = (callback, delay, ...rest) => {
    const handle = previousSetTimeout(callback, Math.min(Number(delay) || 0, 10), ...rest)
    timers.push(handle)
    return handle
  }
  globalThis.fetch = async (url) => {
    calls.push(url)
    return { ok: true, status: 200, json: async () => SNAPSHOT }
  }
  const restore = () => {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
    for (const handle of timers) clearTimeout(handle)
    if (previousSetTimeout === undefined) delete globalThis.setTimeout
    else globalThis.setTimeout = previousSetTimeout
  }
  try {
    return await fn({ calls, listeners, restore })
  } finally {
    restore()
  }
}

function mountSource(props = { devices: [], dashboard: {} }) {
  let captured = null
  const Component = defineComponent({
    setup() {
      captured = useDashboardSource(props)
      return captured
    },
    render() { return h('div') },
  })
  const root = createNode('root')
  const app = createApp(Component)
  app.mount(root)
  return { captured, app, root }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test('未传入 props 时自行轮询 /api/dashboard 并填充数据', async () => {
  await withDom(async ({ calls, restore }) => {
    const { captured, app } = mountSource()
    await tick()
    assert.ok(calls.includes('/api/dashboard'), '应请求实时快照')
    assert.equal(captured.dashboard.value.sensors.length, 1)
    assert.equal(captured.devices.value.length, 1)
    assert.equal(captured.connected.value, true)
    assert.equal(captured.error.value, '')
    app.unmount()
    restore()
  })
})

test('父级已传入数据时不重复请求', async () => {
  await withDom(async ({ calls, restore }) => {
    const props = { devices: SNAPSHOT.devices, dashboard: SNAPSHOT, now: SNAPSHOT.now }
    const { captured, app } = mountSource(props)
    await tick()
    assert.equal(calls.length, 0, '已有数据时不应重复拉取')
    assert.equal(captured.devices.value.length, 1)
    app.unmount()
    restore()
  })
})

test('页面隐藏时暂停轮询，恢复可见后立即同步', async () => {
  await withDom(async ({ calls, listeners, restore }) => {
    const { captured, app } = mountSource()
    await tick()
    const initial = calls.length
    assert.ok(initial >= 1)

    globalThis.document.hidden = true
    listeners.get('visibilitychange')?.()
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(calls.length, initial, '后台标签页不应继续轮询')

    globalThis.document.hidden = false
    listeners.get('visibilitychange')?.()
    await tick()
    assert.ok(calls.length > initial, '恢复可见后应立即同步一次')
    assert.equal(captured.connected.value, true)
    app.unmount()
    restore()
  })
})

test('请求失败时保留最后快照并标记连接中断', async () => {
  await withDom(async ({ restore }) => {
    globalThis.fetch = async () => { throw new TypeError('network down') }
    const { captured, app } = mountSource()
    await tick()
    assert.equal(captured.connected.value, false)
    assert.match(captured.error.value, /连接|服务/)
    assert.equal(captured.dashboard.value.sensors.length, 0)
    app.unmount()
    restore()
  })
})

test('连续失败后按指数退避重试并显示下一次尝试时间', async () => {
  await withDom(async ({ calls, listeners, restore }) => {
    let failures = 0
    globalThis.fetch = async () => {
      if (failures < 2) {
        failures += 1
        throw new TypeError('network down')
      }
      return { ok: true, status: 200, json: async () => SNAPSHOT }
    }
    const { captured, app } = mountSource()
    await tick()
    assert.equal(captured.connected.value, false)
    assert.equal(captured.reconnect.value.attempt, 1)
    assert.ok(captured.reconnect.value.nextAttemptAt > 0)

    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(captured.reconnect.value.attempt, 2)
    assert.equal(captured.connected.value, false)

    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(captured.connected.value, true)
    assert.deepEqual(captured.reconnect.value, { attempt: 0, nextAttemptAt: 0, nextDelayMs: 0 })
    assert.equal(captured.dashboard.value.sensors.length, 1)
    app.unmount()
    restore()
  })
})
