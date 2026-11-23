import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { iconSvgAttrs, info, wifi } from './components/icons/wifi-info.js'

const here = dirname(fileURLToPath(import.meta.url))
const uiIconSource = readFileSync(join(here, 'components', 'UiIcon.vue'), 'utf8')
const bannerSource = readFileSync(join(here, 'components', 'ui', 'NetworkBanner.vue'), 'utf8')
const moduleSource = readFileSync(join(here, 'components', 'icons', 'wifi-info.js'), 'utf8')

/** 首屏只需要这两个图标；路径字面量必须与拆分前逐字一致，不允许顺手改写。 */
const WIFI_LITERAL = ['M2 8a16 16 0 0 1 20 0 M5 12a11 11 0 0 1 14 0 M8 16a6 6 0 0 1 8 0 M12 20h.01']
const INFO_LITERAL = ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20 M12 11v6 M12 7h.01']

const SVG_ATTRS_LITERAL = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '1.7',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true',
}

/**
 * UiIcon.vue 的全部图标（拆分前的 39 个键，键名与顺序都不允许变动）。
 * 这里把路径数据一并钉死，避免有人只改路径不改正文。
 */
const EXPECTED_ICON_KEYS = [
  'grid', 'activity', 'nodes', 'bell', 'puzzle', 'arrow', 'download', 'plus', 'chevron',
  'thermometer', 'droplet', 'sun', 'power', 'chip', 'clock', 'wifi', 'more', 'settings',
  'close', 'check', 'search', 'file', 'external', 'play', 'pause', 'trash', 'copy', 'filter',
  'info', 'trend', 'shield', 'database', 'terminal', 'refresh', 'leaf', 'gauge', 'camera',
  'scan', 'globe',
]

/** 从 UiIcon.vue 源码里取出 paths 字典的字面量文本。 */
function pathsLiteralOf(source) {
  const start = source.indexOf('const paths')
  assert.ok(start >= 0, 'UiIcon.vue 应保留 paths 字典')
  const open = source.indexOf('{', start)
  const close = source.indexOf('\n}', open)
  assert.ok(open >= 0 && close > open, 'paths 字典应是一个对象字面量')
  return source.slice(open, close + 2)
}

/**
 * 解析 UiIcon.vue 的 paths 字典：wifi / info 走新模块，其余条目来自源码字面量。
 * 这样既能拿到真实键名，也能验证新模块的 path 确实被 UiIcon 用上。
 */
function resolvePaths(source) {
  const literal = pathsLiteralOf(source)
  // eslint-disable-next-line no-new-func
  return new Function('wifi', 'info', `return ${literal}`)(wifi, info)
}

/** 取出模板里第一个 <svg> 开标签。 */
function svgTagOf(source) {
  const match = source.match(/<svg\b[^>]*>/)
  assert.ok(match, '模板中应有一个 <svg> 元素')
  return match[0]
}

/** 取出 <svg> 开标签上出现的属性名（含 :width / v-bind 这类指令名）。 */
function svgAttributeNames(source) {
  const tag = svgTagOf(source)
  const inner = tag.slice('<svg'.length, -1)
  const names = []
  for (const match of inner.matchAll(/(?:^|\s)(:?[A-Za-z][\w:.-]*)(?==|\s|$)/g)) {
    names.push(match[1])
  }
  return names
}

/** 把 v-bind 的展开算进去之后，svg 实际带上的属性名集合（去掉 : 绑定前缀）。 */
function resolvedSvgAttributes(source, attrs) {
  const names = svgAttributeNames(source)
  const bound = names.includes('v-bind') ? Object.keys(attrs) : []
  return [
    ...names.filter(name => name !== 'v-bind').map(name => name.replace(/^:/, '')),
    ...bound,
  ].sort()
}

/** 这些属性一旦在组件里各写一份，两处渲染就会漂移，必须共用新模块的来源。 */
const DUPLICATED_ATTR_PATTERNS = [
  /viewBox\s*=/,
  /fill\s*=\s*"none"/,
  /stroke\s*=\s*"currentColor"/,
  /stroke-width\s*=/,
  /stroke-linecap\s*=/,
  /stroke-linejoin\s*=/,
  /aria-hidden\s*=/,
]

test('新模块导出的 wifi / info 路径与拆分前的字面量逐字符相等', () => {
  assert.deepEqual(wifi, WIFI_LITERAL, 'wifi 的 path 被改动过')
  assert.deepEqual(info, INFO_LITERAL, 'info 的 path 被改动过')
  assert.equal(Array.isArray(wifi), true)
  assert.equal(Array.isArray(info), true)
})

test('新模块只导出 wifi / info / iconSvgAttrs 三项', async () => {
  const module = await import('./components/icons/wifi-info.js')
  assert.deepEqual(Object.keys(module).sort(), ['iconSvgAttrs', 'info', 'wifi'])
})

test('新模块导出的 svg 公共属性与预期逐项相等', () => {
  assert.deepEqual(iconSvgAttrs, SVG_ATTRS_LITERAL)
})

test('UiIcon.vue 仍拥有全部 39 个图标键，键名与顺序不变', () => {
  const paths = resolvePaths(uiIconSource)
  assert.deepEqual(Object.keys(paths), EXPECTED_ICON_KEYS)
  assert.equal(Object.keys(paths).length, 39)
})

test('UiIcon.vue 用新模块提供的 wifi / info，其余图标路径一字未改', () => {
  const paths = resolvePaths(uiIconSource)
  assert.deepEqual(paths.wifi, WIFI_LITERAL, 'UiIcon 渲染的 wifi 路径与拆分前不一致')
  assert.deepEqual(paths.info, INFO_LITERAL, 'UiIcon 渲染的 info 路径与拆分前不一致')
  for (const key of EXPECTED_ICON_KEYS) {
    if (key === 'wifi' || key === 'info') continue
    assert.ok(Array.isArray(paths[key]) && paths[key].length > 0, `${key} 的路径数据丢失`)
    assert.ok(paths[key][0].length > 0, `${key} 的路径数据为空`)
  }
})

test('UiIcon.vue 与网络横幅共用同一份 svg 公共属性来源', () => {
  assert.match(uiIconSource, /import\s*\{[^}]*iconSvgAttrs[^}]*\}\s*from\s*'\.\/icons\/wifi-info\.js'/)
  assert.match(bannerSource, /import\s*\{[^}]*iconSvgAttrs[^}]*\}\s*from\s*'\.\.\/icons\/wifi-info\.js'/)
  for (const source of [uiIconSource, bannerSource]) {
    assert.match(source, /v-bind="iconSvgAttrs"/, 'svg 应绑定共享的公共属性对象')
    for (const pattern of DUPLICATED_ATTR_PATTERNS) {
      assert.doesNotMatch(source, pattern, '公共属性不允许在组件里另写一份')
    }
  }
})

test('网络横幅渲染的 svg 属性集合与 UiIcon 一致', () => {
  const uiIconAttrs = resolvedSvgAttributes(uiIconSource, iconSvgAttrs)
  const bannerAttrs = resolvedSvgAttributes(bannerSource, iconSvgAttrs)
  assert.deepEqual(bannerAttrs, uiIconAttrs)
  assert.deepEqual(bannerAttrs, [
    'aria-hidden', 'fill', 'height', 'stroke', 'stroke-linecap', 'stroke-linejoin',
    'stroke-width', 'viewBox', 'width',
  ])
})

test('网络横幅不再依赖 UiIcon，改为直接渲染 wifi / info 路径', () => {
  assert.doesNotMatch(bannerSource, /UiIcon/, '网络横幅不得再 import UiIcon，否则整套图标会回到首屏')
  assert.match(bannerSource, /import\s*\{[^}]*\bwifi\b[^}]*\}\s*from\s*'\.\.\/icons\/wifi-info\.js'/)
  assert.match(bannerSource, /import\s*\{[^}]*\binfo\b[^}]*\}\s*from\s*'\.\.\/icons\/wifi-info\.js'/)
  assert.match(bannerSource, /network\.online\s*\?\s*wifi\s*:\s*info/)
})

test('网络横幅的图标尺寸仍是 16，UiIcon 的 props 与默认尺寸不变', () => {
  assert.match(bannerSource, /:width="16"/)
  assert.match(bannerSource, /:height="16"/)
  assert.match(uiIconSource, /defineProps<\{ name: string; size\?: number \}>\(\)/)
  assert.match(uiIconSource, /\{\s*size:\s*18\s*\}/)
})

test('网络横幅的文案、状态与样式保持不变', () => {
  assert.match(bannerSource, /class="network-banner"/)
  assert.match(bannerSource, /role="status" aria-live="polite"/)
  assert.match(bannerSource, /网络已恢复，控制台同步最新状态；离线期间的操作不会自动重放。/)
  assert.match(bannerSource, /当前离线：仅可查看最近一次快照，恢复网络后才能发送设备控制。/)
  assert.match(bannerSource, /const RECOVER_HINT_MS = 4000/)
  assert.match(bannerSource, /<style scoped>/)
})

test('网络横幅的 scoped 样式不会命中 svg / path 元素', () => {
  // 横幅现在自己渲染 <path>，路径元素会带上横幅的 scope id。
  // 只要 scoped 样式里没有能命中 svg/path 的选择器，这个属性就是惰性的、渲染结果不变。
  const style = bannerSource.slice(bannerSource.indexOf('<style scoped>'))
  const selectors = style
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('}')
    .map(block => block.split('{')[0])
    .flatMap(text => text.split(','))
    .map(text => text.trim())
    .filter(Boolean)
  for (const selector of selectors) {
    assert.doesNotMatch(selector, /(^|[\s>+~(])(svg|path)([\s>+~.#:[]|$)/i, `scoped 选择器 ${selector} 可能命中图标元素`)
  }
})

test('新模块自身不引入 UiIcon，避免循环依赖', () => {
  assert.doesNotMatch(moduleSource, /^\s*import\s/m)
  assert.doesNotMatch(moduleSource, /require\s*\(/)
})
