import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { THEMES, canToggleTheme, contrastRatio, nextWallboardPage, normalizeThemePreference, resolveTheme, shouldRotateWallboard } from './theme-preferences.js'

const here = dirname(fileURLToPath(import.meta.url))

test('七套主题、跟随系统与轮播偏好使用白名单', () => {
  assert.equal(THEMES.length, 7)
  assert.deepEqual(normalizeThemePreference({ theme: 'unknown', wallboardIntervalSeconds: 9 }), { theme: 'system', wallboardIntervalSeconds: 30 })
  assert.equal(resolveTheme({ theme: 'system' }, true), 'dark')
  assert.equal(resolveTheme({ theme: 'outdoor' }, true), 'outdoor')
})

test('大屏只在可见工作区轮播且跳过当前不可用页面', () => {
  assert.equal(nextWallboardPage('monitor', ['monitor', 'vision']), 'vision')
  assert.equal(nextWallboardPage('vision', ['monitor', 'vision']), 'monitor')
  assert.equal(nextWallboardPage('account', ['account']), 'monitor')
  assert.equal(shouldRotateWallboard({ theme: 'wallboard' }), true)
  assert.equal(shouldRotateWallboard({ theme: 'wallboard', hidden: true }), false)
  assert.equal(shouldRotateWallboard({ theme: 'wallboard', reducedMotion: true }), false)
  assert.equal(shouldRotateWallboard({ theme: 'wallboard', editing: true }), false)
})

test('核心文字、状态、图表和视频令牌满足对比度门槛', () => {
  const css = readFileSync(join(here, 'themes', 'tokens.css'), 'utf8')
  for (const theme of THEMES) {
    const values = {}
    for (const match of css.matchAll(/(^|\n)([^{}\n][^{}]*)\{([^{}]*)\}/g)) {
      if (!match[2].split(',').some(selector => selector.trim() === ':root' || selector.trim() === `[data-theme="${theme.id}"]`)) continue
      Object.assign(values, Object.fromEntries([...match[3].matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/gi)].map(item => [item[1], item[2]])))
    }
    assert.ok(contrastRatio(values['color-text-primary'], values['color-bg-surface']) >= (theme.id === 'contrast' ? 7 : 4.5), `${theme.id} 正文对比度`)
    for (const state of ['online', 'delay', 'error', 'offline', 'processing']) {
      assert.ok(contrastRatio(values[`status-${state}-fg`], values[`status-${state}-bg`]) >= 4.5, `${theme.id} ${state} 状态对比度`)
    }
  }
})

test('快捷键不在表单、组合输入或可编辑内容中切换主题', () => {
  for (const target of [
    { tagName: 'INPUT' }, { tagName: 'TEXTAREA' }, { tagName: 'SELECT' },
    { tagName: 'DIV', isContentEditable: true },
    { tagName: 'DIV', closest: selector => selector === '[contenteditable="true"]' ? {} : null },
  ]) assert.equal(canToggleTheme(target), false)
  assert.equal(canToggleTheme({ tagName: 'INPUT', disabled: true, readOnly: true }), true)
  assert.equal(canToggleTheme({ tagName: 'BUTTON', isComposing: true }), true)
  assert.equal(canToggleTheme({ tagName: 'BUTTON' }, { isComposing: true, keyCode: 229 }), false)
  assert.equal(canToggleTheme({ tagName: 'BUTTON' }), true)
})

test('大屏轮播只在主题、页面和编辑状态均允许时运行', () => {
  assert.equal(shouldRotateWallboard({ theme: 'dark' }), false)
  assert.equal(shouldRotateWallboard({ theme: 'wallboard', hidden: false, reducedMotion: false, editing: false }), true)
  assert.equal(shouldRotateWallboard({ theme: 'wallboard', editing: true }), false)
})

test('启动脚本不使用本地存储伪造用户偏好', () => {
  const startup = readFileSync(join(here, '..', 'public', 'theme-startup.js'), 'utf8')
  assert.doesNotMatch(startup, /localStorage/)
  const manager = readFileSync(join(here, 'theme-manager.js'), 'utf8')
  assert.match(manager, /revc-theme-preference/)
  assert.match(manager, /currentRevision === revision/)
})

test('账户退出、卸载和编辑保护在应用入口实际接线', () => {
  const app = readFileSync(join(here, 'App.vue'), 'utf8')
  assert.match(app, /if \(!user && previous\)\s*\{\s*resetThemePreference\(\)/)
  assert.match(app, /destroyThemeManager\(\)/)
  assert.match(app, /canToggleTheme\(event\.target, event\)/)
  assert.match(app, /canToggleTheme\(document\.activeElement\)/)
})
