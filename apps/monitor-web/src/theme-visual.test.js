import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { createSSRApp } from 'vue'
import { renderToString } from '@vue/server-renderer'
import { THEMES, contrastRatio } from './theme-preferences.js'

const source = (path) => readFile(new URL(path, import.meta.url), 'utf8')
const NOW = Date.UTC(2026, 10, 21, 12, 0, 0)

function resolveTokens(css, theme) {
  const blocks = [...css.matchAll(/(:root|\[data-theme="([^"]+)"\](?:[^{,]*,\s*\[data-theme="[^"]+"\])*)\s*\{([^}]+)\}/g)]
  const merged = {}
  for (const [, selector, id, body] of blocks) {
    if (id && !selector.split(',').some(part => part.trim() === `[data-theme="${theme}"]`)) continue
    for (const [, name, value] of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) merged[name] = value.trim()
  }
  const resolve = (value, seen = new Set()) => {
    const match = /^var\((--[\w-]+)\)$/.exec(value)
    if (!match || seen.has(match[1]) || !merged[match[1]]) return value
    seen.add(match[1])
    return resolve(merged[match[1]], seen)
  }
  return Object.fromEntries(Object.entries(merged).map(([key, value]) => [key, resolve(value)]))
}

test('七主题的图表、检测框与状态变量均有定义且实际被组件使用', async () => {
  const [tokens, trend, map, vision, visual] = await Promise.all([
    source('./themes/tokens.css'), source('./components/EnvironmentTrend.vue'),
    source('./components/monitor/RegionMap.vue'), source('./views/VisionView.vue'),
    source('./styles/theme-visual.css'),
  ])
  const required = ['--chart-grid', '--chart-axis', '--chart-line-primary', '--chart-line-secondary', '--chart-threshold', '--chart-stroke-width', '--detection-box', '--detection-label-bg', '--detection-label-fg', '--detection-off', '--detection-fire', '--detection-review', '--detection-width', '--video-overlay', '--color-focus']
  for (const { id } of THEMES) {
    const values = resolveTokens(tokens, id)
    for (const token of required) assert.ok(values[token], `${id} 缺少 ${token}`)
    assert.ok(Number.parseFloat(values['--chart-stroke-width']) > 0, `${id} 曲线宽度无效`)
    assert.ok(Number.parseFloat(values['--detection-width']) > 0, `${id} 检测框宽度无效`)
    // 网格是低对比辅助线，检查其保持可辨但不套用文字/主曲线的 3:1 阈值。
    assert.ok(contrastRatio(values['--chart-grid'], values['--app-surface']) > 1, `${id} 网格不应与表面同色`)
    for (const token of ['--chart-axis', '--chart-line-primary', '--chart-threshold']) {
      assert.ok(contrastRatio(values[token], values['--app-surface']) >= 3, `${id} ${token}=${values[token]} surface=${values['--app-surface']} 对比度不足`)
    }
  }
  assert.notEqual(resolveTokens(tokens, 'light')['--chart-grid'], resolveTokens(tokens, 'dark')['--chart-grid'])
  assert.match(trend, /stroke="var\(--chart-grid\)"/)
  assert.match(trend, /stroke-width="'var\(--chart-stroke-width\)'"/)
  assert.match(trend, /\.plot text\s*\{[^}]*fill:\s*var\(--chart-axis\)/)
  assert.match(trend, /\.hover-guide text\s*\{[^}]*fill:\s*var\(--app-text\)/)
  assert.match(trend, /\.threshold-line\s*\{[^}]*stroke:\s*var\(--chart-threshold\)/)
  assert.doesNotMatch(trend, /(?:stroke|fill)="#(?:dfe7e1|29674f)"/i)
  assert.match(map, /var\(--status-online\)/)
  assert.match(vision + visual, /var\(--detection-box\)/)
  assert.match(vision + visual, /var\(--detection-fire\)/)
  assert.match(vision + visual, /var\(--detection-off\)/)
  assert.match(vision + visual, /var\(--detection-review\)/)
})

test('地图提供跨定位状态的方向键顺序和文字列表替代', async () => {
  const map = await source('./components/monitor/RegionMap.vue')
  assert.match(map, /const list = filtered\.value/)
  assert.match(map, /v-for="item in filteredUnplaced"[\s\S]*?:ref="el => setNodeRef\(el, item\.id\)"/)
  assert.match(map, /<ol class="maplist"[^>]*@keydown="onListKey"/)
  assert.match(map, /:aria-pressed="item\.id === selected"/)
  assert.match(map, /\.rm-node\.is-unplaced \.rm-dot \{ stroke-dasharray: 2 2; \}/)
  assert.match(map, /\.maplist button:focus-visible[\s\S]*?var\(--color-focus\)/)
})

test('视觉定位仅呈现真实事件记录并区分 LED、火焰和误报', async () => {
  const [vision, visual] = await Promise.all([source('./views/VisionView.vue'), source('./styles/theme-visual.css')])
  assert.match(vision, /selectedEventId\.value = event\.id/)
  assert.match(vision, /const selectedEvent = computed\(\(\) => events\.value\.find/)
  assert.match(vision, /const selectedCamera = computed/)
  assert.match(vision, /Math\.min\(1, Math\.max\(left, x \+ w\)\)/)
  assert.match(vision, /推理已暂停/)
  assert.match(vision, /这不代表摄像头已断线/)
  assert.match(vision, /nextRetryInMs/)
  assert.match(vision, /detection-label/)
  assert.match(vision, /非实时画面/)
  assert.match(vision, /该事件未提供有效检测框坐标/)
  assert.doesNotMatch(vision, /<video|<canvas|实时预览/)
  for (const tone of ['led-off', 'fire', 'false-positive', 'review']) assert.match(visual, new RegExp(`\\.detection-box\\.is-${tone}`))
  assert.match(visual, /\.detection-box\.is-led-off[\s\S]*?border-style: dashed/)
  assert.match(visual, /\.detection-box\.is-fire[\s\S]*?border-style: double/)
  assert.match(visual, /\.detection-box\.is-false-positive[\s\S]*?border-style: dashed/)
  assert.match(visual, /\.detection-label\s*\{[\s\S]*?overflow-wrap: anywhere/)
})

test('三个主题组件经 Vite 编译并完成最小 SSR 渲染', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const server = await createServer({ root, configFile: fileURLToPath(new URL('../vite.config.js', import.meta.url)), logLevel: 'silent', server: { middlewareMode: true, hmr: false } })
  try {
    const [trend, map, vision] = await Promise.all([
      server.ssrLoadModule('/src/components/EnvironmentTrend.vue'),
      server.ssrLoadModule('/src/components/monitor/RegionMap.vue'),
      server.ssrLoadModule('/src/views/VisionView.vue'),
    ])
    const sensor = { id: 'air-1', connector: 'esp32', address: '10.0.0.5', readings: { temperature: 26.2 }, series: { temperature: [[NOW - 60000, 25.8], [NOW - 30000, 26.2]] } }
    const trendHtml = await renderToString(createSSRApp(trend.default, { sensors: [sensor], now: NOW }))
    assert.match(trendHtml, /环境趋势/)
    assert.match(trendHtml, /stroke="var\(--chart-line-primary\)"/)
    assert.match(trendHtml, /空气环境站/)

    const items = [
      { id: 'placed', name: '已定位设备', status: '在线', fresh: true, location: { x: 0.5, y: 0.5 } },
      { id: 'unplaced', name: '未定位设备', status: '等待上报', fresh: false },
    ]
    const mapHtml = await renderToString(createSSRApp(map.default, { items, now: NOW, connected: true }))
    assert.match(mapHtml, /已定位设备/)
    assert.match(mapHtml, /未定位设备/)
    assert.match(mapHtml, /未登记位置/)
    assert.match(mapHtml, /aria-pressed="false"/)

    const visionHtml = await renderToString(createSSRApp(vision.default))
    assert.match(visionHtml, /视觉智能/)
    assert.match(visionHtml, /推理未就绪/)
    assert.match(visionHtml, /摄像头链路/)
    assert.doesNotMatch(visionHtml, /undefined|\[object Object\]/)
  } finally {
    await server.close()
  }
})
