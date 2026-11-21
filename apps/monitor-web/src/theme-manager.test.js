import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  applyThemePreference,
  configureThemePersistence,
  destroyThemeManager,
  initializeTheme,
  resetThemePreference,
  saveThemePreference,
  themeState,
} from './theme-manager.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((onResolve, onReject) => { resolve = onResolve; reject = onReject })
  return { promise, resolve, reject }
}

function browser(systemDark = false) {
  const listeners = new Map()
  const media = {
    matches: systemDark,
    addEventListener(type, listener) { listeners.set(type, listener) },
    removeEventListener(type, listener) {
      if (listeners.get(type) === listener) listeners.delete(type)
    },
  }
  const elements = new Map()
  const root = {
    dataset: {},
    style: {},
    classList: { toggle(name, enabled) { this[name] = enabled } },
  }
  const events = []
  const setSystemDark = (matches) => {
    media.matches = matches
    listeners.get('change')?.({ matches })
  }
  globalThis.document = {
    documentElement: root,
    querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, { attributes: {}, setAttribute(name, value) { this.attributes[name] = value } })
      return elements.get(selector)
    },
  }
  globalThis.window = {
    matchMedia: () => media,
    dispatchEvent(event) { events.push(event) },
  }
  globalThis.CustomEvent = class CustomEvent {
    constructor(type, options) { this.type = type; this.detail = options?.detail }
  }
  return { media, listeners, elements, root, events, setSystemDark }
}

let dom

beforeEach(() => {
  dom = browser()
  initializeTheme()
  applyThemePreference({ theme: 'light', wallboardIntervalSeconds: 30 })
  assert.equal(dom.listeners.size, 1)
})

afterEach(() => {
  destroyThemeManager()
  configureThemePersistence(null)
  delete globalThis.document
  delete globalThis.window
  delete globalThis.CustomEvent
})

test('固定主题下的系统媒体事件不改变当前主题', () => {
  applyThemePreference({ theme: 'outdoor' })
  const resolved = document.querySelector('link[rel="manifest"]').attributes.href
  dom.setSystemDark(true)
  assert.equal(themeState.resolved, 'outdoor')
  assert.equal(document.querySelector('link[rel="manifest"]').attributes.href, resolved)
})

test('跟随系统切换并同步 PWA；销毁时释放媒体监听', () => {
  applyThemePreference({ theme: 'system' })
  assert.equal(themeState.resolved, 'light')
  assert.equal(document.documentElement.style.colorScheme, 'light')
  assert.equal(document.querySelector('link[rel="manifest"]').attributes.href, '/manifest.webmanifest?theme=light')
  assert.equal(document.querySelector('link[rel="icon"]').attributes.href, '/icon.svg?theme=light')

  dom = browser(true)
  destroyThemeManager()
  assert.equal(dom.listeners.size, 0, '旧 media listener 已释放')
  initializeTheme()
  applyThemePreference({ theme: 'system' })
  assert.equal(themeState.resolved, 'dark')
  assert.equal(document.documentElement.classList['theme-dark'], true)
  assert.equal(document.querySelector('meta[name="theme-color"]').attributes.content, '#69b995')
  assert.equal(document.querySelector('meta[name="color-scheme"]').attributes.content, 'dark')
  assert.equal(document.querySelector('link[rel="manifest"]').attributes.href, '/manifest.webmanifest?theme=dark')
  assert.equal(document.querySelector('link[rel="icon"]').attributes.href, '/icon.svg?theme=dark')
  assert.equal(dom.listeners.size, 1, '重新初始化仅注册一个监听')
  dom.setSystemDark(false)
  assert.equal(themeState.resolved, 'light', '系统切换实时更新跟随系统主题')
  applyThemePreference({ theme: 'outdoor' })
  dom.setSystemDark(true)
  assert.equal(themeState.resolved, 'outdoor', '固定主题不受系统切换影响')
  destroyThemeManager()
  assert.equal(dom.listeners.size, 0)
})

test('退出后系统主题继续跟随深浅色媒体事件', () => {
  dom = browser(true)
  destroyThemeManager()
  resetThemePreference()
  initializeTheme()
  applyThemePreference({ theme: 'wallboard' })
  resetThemePreference()
  assert.equal(themeState.resolved, 'dark')
  dom.setSystemDark(false)
  assert.equal(themeState.resolved, 'light')
  dom.setSystemDark(true)
  assert.equal(themeState.resolved, 'dark')
})

test('保存失败恢复最近已确认的偏好，不保留未持久化主题', async () => {
  applyThemePreference({ theme: 'outdoor', wallboardIntervalSeconds: 45 })
  configureThemePersistence(async () => { throw new Error('offline') })
  await assert.rejects(saveThemePreference({ theme: 'dark', wallboardIntervalSeconds: 60 }), /offline/)
  assert.equal(themeState.theme, 'outdoor')
  assert.equal(themeState.wallboardIntervalSeconds, 45)
  assert.equal(themeState.resolved, 'outdoor')
})

test('旧请求的失败不能覆盖较新的成功保存', async () => {
  const first = deferred()
  const second = deferred()
  const requests = [first, second]
  configureThemePersistence(() => requests.shift().promise)
  const oldSave = saveThemePreference({ theme: 'dark', wallboardIntervalSeconds: 40 })
  const newSave = saveThemePreference({ theme: 'vision', wallboardIntervalSeconds: 50 })
  second.resolve({ theme: 'vision', wallboardIntervalSeconds: 50 })
  await newSave
  first.reject(new Error('stale request'))
  await assert.rejects(oldSave, /stale request/)
  assert.equal(themeState.theme, 'vision')
  assert.equal(themeState.wallboardIntervalSeconds, 50)
  assert.equal(themeState.resolved, 'vision')
})

test('较新的保存尚在途时，旧响应不覆盖新选择的返回值或界面', async () => {
  const first = deferred()
  const second = deferred()
  const requests = [first, second]
  configureThemePersistence(() => requests.shift().promise)
  const oldSave = saveThemePreference({ theme: 'dark', wallboardIntervalSeconds: 40 })
  const newSave = saveThemePreference({ theme: 'vision', wallboardIntervalSeconds: 50 })
  first.resolve({ theme: 'dark', wallboardIntervalSeconds: 40 })
  assert.deepEqual(await oldSave, { theme: 'vision', wallboardIntervalSeconds: 50 })
  assert.equal(themeState.resolved, 'vision')
  second.resolve({ theme: 'vision', wallboardIntervalSeconds: 50 })
  assert.deepEqual(await newSave, { theme: 'vision', wallboardIntervalSeconds: 50 })
})

test('退出使在途保存失效，重置后旧账户响应不能回写', async () => {
  const pending = deferred()
  configureThemePersistence(() => pending.promise)
  const saving = saveThemePreference({ theme: 'wallboard', wallboardIntervalSeconds: 90 })
  resetThemePreference()
  pending.resolve({ theme: 'wallboard', wallboardIntervalSeconds: 90 })
  assert.deepEqual(await saving, { theme: 'system', wallboardIntervalSeconds: 30 })
  assert.equal(themeState.theme, 'system')
  assert.equal(themeState.wallboardIntervalSeconds, 30)
  assert.equal(themeState.resolved, 'light')
})

test('退出的在途失败也恢复登录页的系统偏好', async () => {
  const pending = deferred()
  configureThemePersistence(() => pending.promise)
  const saving = saveThemePreference({ theme: 'wallboard' })
  resetThemePreference()
  pending.reject(new Error('session ended'))
  await assert.rejects(saving, /session ended/)
  assert.equal(themeState.theme, 'system')
  assert.equal(themeState.resolved, 'light')
})
