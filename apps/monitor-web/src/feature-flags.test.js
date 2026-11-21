import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CORE_FLAGS,
  createFlagStore,
  DEFAULT_FLAGS,
  FLAG_STORAGE_KEY,
  normalizeFlags,
} from './feature-flags.js'

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    getItem: key => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
    dump: () => Object.fromEntries(data),
  }
}

test('normalizeFlags 只保留已知开关且强制核心能力开启', () => {
  const flags = normalizeFlags({ commandPalette: false, unknownFlag: true, deviceControl: false })
  assert.equal(flags.commandPalette, false)
  assert.equal(flags.unknownFlag, undefined)
  assert.equal(flags.deviceControl, true)
  assert.equal(flags.realtimeMonitoring, true)
})

test('核心开关不可被停用', () => {
  const storage = memoryStorage()
  const store = createFlagStore({ storage })
  for (const key of Object.keys(CORE_FLAGS)) {
    assert.equal(store.set(key, false), false)
    assert.equal(store.isEnabled(key), true)
  }
})

test('停用新功能会写入本机存储并可恢复', () => {
  const storage = memoryStorage()
  const store = createFlagStore({ storage })
  assert.equal(store.set('regionMap', false), true)
  assert.equal(store.isEnabled('regionMap'), false)
  assert.ok(storage.dump()[FLAG_STORAGE_KEY].includes('regionMap'))
  store.reset()
  assert.equal(store.isEnabled('regionMap'), true)
})

test('损坏的本地存储回退到默认开关', () => {
  const storage = memoryStorage({ [FLAG_STORAGE_KEY]: '{not json' })
  const store = createFlagStore({ storage })
  assert.deepEqual(store.all, { ...DEFAULT_FLAGS })
})

test('订阅者在开关变化时收到新状态，退订后不再收到', () => {
  const store = createFlagStore({ storage: memoryStorage() })
  const seen = []
  const stop = store.subscribe(state => seen.push(state.commandPalette))
  store.set('commandPalette', false)
  stop()
  store.set('commandPalette', true)
  assert.deepEqual(seen, [false])
})
