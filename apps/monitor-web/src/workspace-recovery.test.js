import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clearWorkspaceReload, reserveWorkspaceReload, workspaceRecoveryKey, workspaceReloadMarker } from './workspace-recovery.js'

function useSessionStorage(t) {
  const values = new Map()
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      sessionStorage: {
        getItem: key => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, value),
        removeItem: key => values.delete(key),
      },
    },
  })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else delete globalThis.window
  })
}

const monitor = workspaceRecoveryKey({ pathname: '/', hash: '#monitor' })
const platform = workspaceRecoveryKey({ pathname: '/', hash: '#platform' })

test('页面持续加载失败时每个工作区只自动刷新一次', t => {
  useSessionStorage(t)
  assert.equal(reserveWorkspaceReload(monitor), true)
  assert.equal(reserveWorkspaceReload(monitor), false)
  assert.equal(reserveWorkspaceReload(platform), true)
  assert.equal(workspaceRecoveryKey({ pathname: '/', hash: '' }), monitor)
  assert.equal(workspaceRecoveryKey({ pathname: '/', hash: '#/monitor?device=example' }), monitor)
})

test('恢复网络或成功加载后可再次自动恢复', t => {
  useSessionStorage(t)
  assert.equal(reserveWorkspaceReload(monitor), true)
  const oldMarker = workspaceReloadMarker(monitor)
  assert.equal(reserveWorkspaceReload(monitor, true), true)
  clearWorkspaceReload(monitor, oldMarker)
  assert.equal(reserveWorkspaceReload(monitor), false)
  clearWorkspaceReload(monitor, workspaceReloadMarker(monitor))
  assert.equal(reserveWorkspaceReload(monitor), true)
})

test('无法存储刷新标记时跳过自动刷新，避免刷新循环', t => {
  useSessionStorage(t)
  t.mock.method(window.sessionStorage, 'setItem', () => { throw new Error('storage disabled') })
  assert.equal(reserveWorkspaceReload(monitor), false)
})
