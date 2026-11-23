import test from 'node:test'
import assert from 'node:assert/strict'
import { watchReducedMotion } from './rm.js'

// fake MQL：默认标准 API，legacy 时仅暴露 addListener/removeListener（旧版 Safari）。
function fakeMql(matches = false, { legacy = false } = {}) {
  const calls = []
  const listeners = new Set()
  const mql = {
    matches,
    calls,
    listeners,
    dispatch(event) {
      for (const listener of [...listeners]) listener(event)
    },
  }
  if (!legacy) {
    mql.addEventListener = (type, listener) => {
      calls.push(['add', type, listener])
      listeners.add(listener)
    }
    mql.removeEventListener = (type, listener) => {
      calls.push(['remove', type, listener])
      listeners.delete(listener)
    }
  } else {
    mql.addListener = (listener) => {
      calls.push(['addListener', listener])
      listeners.add(listener)
    }
    mql.removeListener = (listener) => {
      calls.push(['removeListener', listener])
      listeners.delete(listener)
    }
  }
  return mql
}

// watchReducedMotion 内部通过 window.matchMedia 创建查询，这里注入 fake。
function stubWindow(mql) {
  globalThis.window = { matchMedia: () => mql }
}

test('watchReducedMotion：标准 MQL 初值回调一次写入 ref.value，change 再回调，stop 注销', () => {
  const mql = fakeMql(false)
  stubWindow(mql)
  const ref = {}
  let syncs = 0
  const stop = watchReducedMotion(ref, () => { syncs += 1 })
  assert.equal(ref.value, false)
  assert.equal(syncs, 1)
  mql.dispatch({ matches: true })
  assert.equal(ref.value, true)
  assert.equal(syncs, 2)
  assert.equal(typeof stop, 'function')
  stop()
  assert.equal(mql.listeners.size, 0)
  mql.dispatch({ matches: false })
  assert.equal(ref.value, true)
  assert.equal(syncs, 2)
})

test('watchReducedMotion：标准 MQL stop 用 removeEventListener 注销同一监听', () => {
  const mql = fakeMql(false)
  stubWindow(mql)
  const stop = watchReducedMotion({}, () => {})
  assert.equal(mql.calls[0][0], 'add')
  const registered = mql.calls[0][2]
  stop()
  assert.deepEqual(mql.calls[1], ['remove', 'change', registered])
  assert.equal(mql.listeners.size, 0)
})

test('watchReducedMotion：旧式 MQL 用 addListener 注册、removeListener 注销', () => {
  const mql = fakeMql(true, { legacy: true })
  stubWindow(mql)
  const ref = {}
  let syncs = 0
  const stop = watchReducedMotion(ref, () => { syncs += 1 })
  assert.equal(ref.value, true)
  assert.equal(mql.calls[0][0], 'addListener')
  const registered = mql.calls[0][1]
  // 旧式监听回调收到 MediaQueryList 自身，change 包装后仍取到 matches。
  mql.dispatch(mql)
  assert.equal(ref.value, true)
  assert.equal(syncs, 2)
  stop()
  assert.deepEqual(mql.calls[1], ['removeListener', registered])
  assert.equal(mql.listeners.size, 0)
})

test('watchReducedMotion：两种 API 并存时优先标准 addEventListener', () => {
  const mql = fakeMql(false)
  mql.addListener = () => {}
  mql.removeListener = () => {}
  stubWindow(mql)
  const stop = watchReducedMotion({}, () => {})
  assert.equal(mql.calls[0][0], 'add')
  stop()
  assert.equal(mql.calls[1][0], 'remove')
})

// —— 异步加载/卸载竞态 ——
// App.vue 在挂载时动态 import 本模块；若组件在 import 返回前已卸载，
// alive() 为假，此时不得回调、不得注册监听、不得产生未处理拒绝。

test('watchReducedMotion：alive() 为假（加载完成前已卸载）时不回调、不注册、返回 null', () => {
  const mql = fakeMql(true)
  stubWindow(mql)
  const ref = {}
  let syncs = 0
  const stop = watchReducedMotion(ref, () => { syncs += 1 }, () => false)
  assert.equal(stop, null)
  assert.equal(ref.value, undefined)
  assert.equal(syncs, 0)
  assert.equal(mql.calls.length, 0)
  assert.equal(mql.listeners.size, 0)
})

test('watchReducedMotion：加载完成时仍存活则注册，卸载后 stop 注销同一监听', () => {
  const mql = fakeMql(false)
  stubWindow(mql)
  let alive = true
  const ref = {}
  let syncs = 0
  const stop = watchReducedMotion(ref, () => { syncs += 1 }, () => alive)
  assert.equal(typeof stop, 'function')
  assert.equal(ref.value, false)
  assert.equal(mql.listeners.size, 1)
  mql.dispatch({ matches: true })
  assert.equal(ref.value, true)
  assert.equal(syncs, 2)
  alive = false
  stop()
  assert.equal(mql.listeners.size, 0)
  mql.dispatch({ matches: false })
  assert.equal(ref.value, true)
  assert.equal(syncs, 2)
})

test('watchReducedMotion：旧式 MQL 且加载完成前卸载时同样不回调、不注册', () => {
  const mql = fakeMql(true, { legacy: true })
  stubWindow(mql)
  const ref = {}
  let syncs = 0
  const stop = watchReducedMotion(ref, () => { syncs += 1 }, () => false)
  assert.equal(stop, null)
  assert.equal(syncs, 0)
  assert.equal(mql.calls.length, 0)
  assert.equal(mql.listeners.size, 0)
})
