import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const MIN_TOUCH = 44

/** 去掉注释后按大括号配对切分规则，递归进入 @media / @supports 条件块。 */
function rulesOf(source, context = '') {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = []
  let cursor = 0
  while (cursor < stripped.length) {
    const open = stripped.indexOf('{', cursor)
    if (open < 0) break
    const selectorText = stripped.slice(cursor, open).trim()
    let depth = 1
    let end = open + 1
    while (end < stripped.length && depth > 0) {
      if (stripped[end] === '{') depth += 1
      else if (stripped[end] === '}') depth -= 1
      end += 1
    }
    const body = stripped.slice(open + 1, end - 1)
    if (selectorText.startsWith('@')) {
      if (/^@(media|supports|layer|container|scope)/.test(selectorText)) {
        rules.push(...rulesOf(body, selectorText))
      }
    } else {
      const properties = {}
      for (const piece of body.split(';')) {
        const colon = piece.indexOf(':')
        if (colon < 0) continue
        properties[piece.slice(0, colon).trim()] = piece.slice(colon + 1).trim()
      }
      for (const selector of selectorText.split(',')) {
        rules.push({ selector: selector.trim(), properties, context })
      }
    }
    cursor = end
  }
  return rules
}

function styleBlocksOf(source) {
  const blocks = []
  const re = /<style[^>]*>([\s\S]*?)<\/style>/g
  let match
  while ((match = re.exec(source)) !== null) blocks.push(match[1])
  return blocks.join('\n')
}

const sources = [
  { label: 'console.css', css: readFileSync(join(here, 'console.css'), 'utf8') },
  { label: 'styles/controls.css', css: readFileSync(join(here, 'styles', 'controls.css'), 'utf8') },
  { label: 'theme.css', css: readFileSync(join(here, 'theme.css'), 'utf8') },
  { label: 'App.vue', css: styleBlocksOf(readFileSync(join(here, 'App.vue'), 'utf8')) },
  { label: 'WorkspaceDrawer.vue', css: styleBlocksOf(readFileSync(join(here, 'components', 'ui', 'WorkspaceDrawer.vue'), 'utf8')) },
  { label: 'Dashboard.vue', css: styleBlocksOf(readFileSync(join(here, 'views', 'Dashboard.vue'), 'utf8')) },
]

const REQUIRED = [
  { selector: '.workspace-nav button', source: 'App.vue' },
  { selector: '.workspace-drawer-button', source: 'WorkspaceDrawer.vue' },
  { selector: '.drawer-close', source: 'WorkspaceDrawer.vue' },
  { selector: '.drawer-groups button', source: 'WorkspaceDrawer.vue' },
  { selector: '.drawer-nav button', source: 'WorkspaceDrawer.vue' },
  { selector: '.scene-search.glass-tinted input', source: 'themes/liquid-glass.css' },
  { selector: '.m-button', source: 'console.css' },
  { selector: '.iconbutton', source: 'console.css' },
  { selector: '.m-button.small', source: 'console.css' },
  { selector: '.link', source: 'Dashboard.vue' },
  { selector: '.chartfilters select', source: 'Dashboard.vue' },
  { selector: '.zoomgroup .m-button', source: 'EnvironmentTrend.vue' },
  { selector: '.viewtoggle button', source: 'Dashboard.vue' },
  { selector: '.console-workspace .rail nav button', source: 'styles/workspace.css' },
  { selector: '.sorthead', source: 'devviz-node-table.vue' },
]

const componentSources = [
  { label: 'EnvironmentTrend.vue', css: styleBlocksOf(readFileSync(join(here, 'components', 'EnvironmentTrend.vue'), 'utf8')) },
  { label: 'Dashboard.vue', css: styleBlocksOf(readFileSync(join(here, 'views', 'Dashboard.vue'), 'utf8')) },
  {
    label: 'devviz-node-table.vue',
    css: styleBlocksOf(readFileSync(join(here, 'components', 'monitor', 'devviz-node-table.vue'), 'utf8')),
  },
  { label: 'themes/liquid-glass.css', css: readFileSync(join(here, 'themes', 'liquid-glass.css'), 'utf8') },
  { label: 'styles/workspace.css', css: readFileSync(join(here, 'styles', 'workspace.css'), 'utf8') },
]

test('主要交互控件声明的点击高度不低于 44px', () => {
  const offenders = []
  const allSources = [...sources, ...componentSources]
  for (const { selector, source: expected } of REQUIRED) {
    const pool = allSources.filter(source => source.label === expected)
    if (!pool.length) {
      offenders.push(`缺少样式源 ${expected}`)
      continue
    }
    const declaredSomewhere = pool.some(source =>
      rulesOf(source.css).some(
        item => item.selector === selector && parseFloat(item.properties['min-height']) >= MIN_TOUCH,
      ),
    )
    if (!declaredSomewhere) {
      if (pool.some(source => rulesOf(source.css).some(item => item.selector === selector && item.properties['min-height'] === 'var(--control-height)'))) {
        continue
      }
      offenders.push(`${expected} 未给 ${selector} 声明 >= ${MIN_TOUCH}px 的 min-height`)
      continue
    }
    for (const source of pool) {
      const rules = rulesOf(source.css)
      for (const rule of rules.filter(item => item.selector === selector)) {
        const declared = rule.properties['min-height']
        if (declared === undefined) continue
        const pixels = parseFloat(declared)
        if (!Number.isFinite(pixels) || pixels < MIN_TOUCH) {
          offenders.push(`${source.label}: ${selector} 的 min-height 为 ${declared}，应 >= ${MIN_TOUCH}px`)
        }
      }
    }
  }
  assert.deepEqual(offenders, [], `触控热区小于 ${MIN_TOUCH}px：\n${offenders.join('\n')}`)
})

test('图标按钮同时具备 44px 的最小宽度', () => {
  const offenders = []
  for (const source of sources) {
    const rules = rulesOf(source.css)
    for (const selector of ['.iconbutton']) {
      for (const rule of rules.filter(item => item.selector === selector)) {
        const declared = rule.properties['min-width']
        if (declared === undefined) continue
        const pixels = parseFloat(declared)
        if (!Number.isFinite(pixels) || pixels < MIN_TOUCH) {
          offenders.push(`${source.label}: ${selector} 的 min-width 为 ${declared}，应 >= ${MIN_TOUCH}px`)
        }
      }
    }
  }
  const declared = sources.some(source =>
    rulesOf(source.css).some(
      item => item.selector === '.iconbutton' && parseFloat(item.properties['min-width']) >= MIN_TOUCH,
    ),
  )
  if (!declared) offenders.push(`全部样式源都未给 .iconbutton 声明 >= ${MIN_TOUCH}px 的 min-width`)
  assert.deepEqual(offenders, [], `图标按钮宽度不足 ${MIN_TOUCH}px：\n${offenders.join('\n')}`)
})

test('减少动态效果模式下保留状态反馈但关闭位移', () => {
  const theme = readFileSync(join(here, 'theme.css'), 'utf8')
  const consoleCss = readFileSync(join(here, 'console.css'), 'utf8')
  const combined = `${theme}\n${consoleCss}`
  const reduced = rulesOf(combined).filter(rule => rule.context.includes('prefers-reduced-motion'))
  assert.ok(reduced.length > 0, '缺少 prefers-reduced-motion 规则')
  const stopsAnimation = reduced.some(rule => rule.properties.animation === 'none')
  const zeroesDuration = reduced.some(rule => {
    const duration = rule.properties['animation-duration'] || rule.properties['transition-duration']
    return duration !== undefined && parseFloat(duration) <= 0.01
  })
  assert.ok(stopsAnimation || zeroesDuration, '减少动态效果下应关闭动画或把时长压到 0')
  for (const rule of reduced) {
    if (rule.properties.transition !== undefined) {
      assert.equal(rule.properties.transition, 'none', `${rule.selector} 在减少动态效果下仍应关闭过渡`)
    }
  }
})
