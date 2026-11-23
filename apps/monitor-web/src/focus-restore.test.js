import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { captureFocus, restoreFocus } from './focus-restore.js'

const here = dirname(fileURLToPath(import.meta.url))
const paletteSource = readFileSync(join(here, 'components', 'ui', 'CommandPalette.vue'), 'utf8')
const dashboardSource = readFileSync(join(here, 'views', 'Dashboard.vue'), 'utf8')
const appSource = readFileSync(join(here, 'App.vue'), 'utf8')

test('没有活动元素时 captureFocus 返回 null', () => {
  assert.equal(captureFocus({ activeElement: null }), null)
  assert.equal(captureFocus(undefined), null)
})

test('captureFocus 返回当前活动元素', () => {
  const element = { id: 'trigger' }
  assert.equal(captureFocus({ activeElement: element }), element)
})

test('captureFocus 忽略 body 这种默认停留点', () => {
  const body = { id: 'body' }
  assert.equal(captureFocus({ activeElement: body, body }), null)
})

test('restoreFocus 对仍在文档中的元素调用 focus 并返回 true', () => {
  let calls = 0
  const element = { isConnected: true, focus() { calls += 1 } }
  assert.equal(restoreFocus(element), true)
  assert.equal(calls, 1)
})

test('restoreFocus 对已移除的元素返回 false 且不调用 focus', () => {
  let calls = 0
  const element = { isConnected: false, focus() { calls += 1 } }
  assert.equal(restoreFocus(element), false)
  assert.equal(calls, 0)
})

test('restoreFocus 对空值返回 false', () => {
  assert.equal(restoreFocus(null), false)
  assert.equal(restoreFocus(undefined), false)
})

test('restoreFocus 对没有 focus 方法的元素返回 false', () => {
  assert.equal(restoreFocus({ isConnected: true }), false)
})

test('restoreFocus 不吞掉焦点调用本身的异常', () => {
  const element = {
    isConnected: true,
    focus() { throw new Error('focus failed') },
  }
  assert.equal(restoreFocus(element), false)
})

test('命令面板打开时记录活动元素，关闭后归还焦点', () => {
  assert.match(paletteSource, /import \{ captureFocus, restoreFocus \} from '\.\.\/\.\.\/focus-restore\.js'/)
  assert.match(paletteSource, /trigger = captureFocus\(\)/)
  const watcher = paletteSource.match(/watch\(\(\) => props\.open, open => \{[\s\S]*?\}, \{ flush: 'post' \}\)/)
  assert.ok(watcher, '面板关闭后必须有一个负责归还焦点的监听')
  assert.match(watcher[0], /if \(open\) return/)
  assert.match(watcher[0], /restoreFocus\(previous\)/)
})

test('命令面板的键盘操作与 ARIA 标记保持不变', () => {
  assert.match(paletteSource, /role="dialog"/)
  assert.match(paletteSource, /aria-modal="true"/)
  assert.match(paletteSource, /aria-label="全局命令面板"/)
  assert.match(paletteSource, /event\.key === 'Tab'/)
  assert.match(paletteSource, /@click\.self="emit\('close'\)"/)
})

test('通知中心以铃铛按钮为归还目标', () => {
  assert.match(dashboardSource, /import \{ restoreFocus \} from '\.\.\/focus-restore\.js'/)
  assert.match(dashboardSource, /ref="notifyButton"/)
  assert.match(dashboardSource, /notifyTrigger = notifyButton\.value/)
  assert.match(dashboardSource, /restoreFocus\(previous\)/)
})

test('账户面板原有的焦点逻辑未被改动', () => {
  assert.match(appSource, /if \(restoreFocus\) accountButton\.value\?\.focus\(\)/)
})
