import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cssFiles = [
  join(here, 'console.css'),
  join(here, 'theme.css'),
]

/**
 * 去掉注释后按大括号配对切出规则，并递归进入 @media / @supports 等条件块。
 * 条件块里的裸类名同样会覆盖按钮修饰类，不能跳过。
 */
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

/** 会改变按钮内部排布的属性：一旦被裸类名规则命中，按钮的图标与文字就会错位。 */
const LAYOUT_PROPERTIES = ['display', 'flex-direction', 'flex-wrap', 'gap', 'align-items', 'justify-content']

const BUTTON_MODIFIERS = ['primary', 'danger', 'small']

test('裸类名规则不会覆盖按钮修饰类的排布属性', () => {
  const offenders = []
  for (const file of cssFiles) {
    const rules = rulesOf(readFileSync(file, 'utf8'))
    for (const rule of rules) {
      if (!/^\.[a-z][a-z0-9-]*$/.test(rule.selector)) continue
      const bare = rule.selector.slice(1)
      if (!BUTTON_MODIFIERS.includes(bare)) continue
      for (const property of LAYOUT_PROPERTIES) {
        if (!(property in rule.properties)) continue
        offenders.push(`${file}: ${rule.selector} 设置了 ${property}: ${rule.properties[property]}${rule.context ? '（' + rule.context + '）' : ''}`)
      }
    }
  }
  assert.deepEqual(offenders, [], `修饰类与布局类撞名会让主按钮图标错位：\n${offenders.join('\n')}`)
})

test('布局用的 primary / controls 只在面板容器内生效', () => {
  const rules = rulesOf(readFileSync(join(here, 'views', 'Dashboard.vue'), 'utf8'))
  const bare = rules.filter(rule => /^\.(primary|controls)$/.test(rule.selector))
  assert.deepEqual(bare, [], '裸的 .primary/.controls 会与按钮修饰类 .m-button.primary 冲突')
  const scoped = rules.filter(rule => /^\.panels > \.(primary|controls)$/.test(rule.selector))
  assert.ok(scoped.length >= 2, '面板内的 primary / controls 布局规则应保留')
})

test('危险操作按钮有独立于主按钮的视觉层级', () => {
  const rules = rulesOf(readFileSync(join(here, 'console.css'), 'utf8'))
  const danger = rules.find(rule => rule.selector === '.m-button.danger')
  assert.ok(danger, '缺少 .m-button.danger 样式，危险操作会与普通按钮同权重')
  assert.equal(danger.properties.color, 'var(--danger)')
  assert.ok(danger.properties['border-color'], '危险按钮需要独立描边')
})

test('面板栅格不改变按钮内部的排布方式', () => {
  const rules = rulesOf(readFileSync(join(here, 'views', 'Dashboard.vue'), 'utf8'))
  const panel = rules.find(rule => rule.selector === '.panels > .primary')
  assert.ok(panel, '缺少 .panels > .primary 栅格规则')
  assert.equal(panel.properties.display, 'grid')
  const controls = rulesOf(readFileSync(join(here, 'console.css'), 'utf8'))
  const button = controls.find(rule => rule.selector === '.m-button')
  assert.equal(button.properties.display, 'inline-flex')
  assert.equal(button.properties['align-items'], 'center')
})

test('侧栏当前项具有完整的背景与文字选中态', () => {
  const rules = rulesOf(readFileSync(join(here, 'styles', 'workspace.css'), 'utf8'))
  const selected = rules.find(rule => rule.selector === '.console-workspace .rail nav button.selected')
  assert.equal(selected?.properties.background, 'var(--app-accent-soft)')
  assert.equal(selected?.properties.color, 'var(--app-accent)')
})

test('主题变量与样式文件可被解析', () => {
  for (const file of cssFiles) {
    const source = readFileSync(file, 'utf8')
    assert.ok(source.length > 0, `${file} 不应为空`)
  }
  const theme = readFileSync(join(here, 'themes', 'tokens.css'), 'utf8')
  assert.match(theme, /--danger/, '主题需要提供危险色变量')
})

test('基础面板与表单不再写死浅色背景', () => {
  const rules = [
    ...rulesOf(readFileSync(join(here, 'console.css'), 'utf8')),
    ...rulesOf(readFileSync(join(here, 'styles', 'controls.css'), 'utf8')),
  ]
  for (const selector of ['.m-input', '.m-button', '.search', '.panel']) {
    const rule = rules.find(item => item.selector.split(',').map(part => part.trim()).includes(selector) && item.properties.background)
    assert.ok(rule, `缺少 ${selector} 基础样式`)
    assert.equal(rule.properties.background, 'var(--color-bg-surface)', `${selector} 必须跟随主题表面色`)
  }
})

test('高对比度模式只调整颜色令牌，不改变布局', () => {
  const theme = readFileSync(join(here, 'themes', 'variants.css'), 'utf8')
  assert.match(theme, /@media \(prefers-contrast: more\)/, '缺少高对比度模式适配')
  const rules = rulesOf(theme)
  const contrast = rules.filter(rule => rule.context.includes('prefers-contrast'))
  assert.ok(contrast.length >= 1, '高对比度块内应有令牌覆盖')
  for (const rule of contrast) {
    for (const property of Object.keys(rule.properties)) {
      assert.ok(
        /^(color|background|border|outline|box-shadow|--)/.test(property),
        `高对比度模式不应修改 ${property}，避免布局跳动`,
      )
    }
  }
})
