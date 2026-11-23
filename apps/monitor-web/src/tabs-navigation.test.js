import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isTabNavigationKey, nextTabIndex } from './tabs-navigation.js'

const here = dirname(fileURLToPath(import.meta.url))
const analysisSource = readFileSync(join(here, 'views', 'AnalysisView.vue'), 'utf8')
const operationsSource = readFileSync(join(here, 'views', 'OperationsView.vue'), 'utf8')
const sceneSource = readFileSync(join(here, 'views', 'SceneView.vue'), 'utf8')

test('ArrowRight 与 ArrowDown 前进一个并在末尾回绕到 0', () => {
  assert.equal(nextTabIndex(0, 'ArrowRight', 4), 1)
  assert.equal(nextTabIndex(2, 'ArrowRight', 4), 3)
  assert.equal(nextTabIndex(3, 'ArrowRight', 4), 0)
  assert.equal(nextTabIndex(0, 'ArrowDown', 4), 1)
  assert.equal(nextTabIndex(3, 'ArrowDown', 4), 0)
})

test('ArrowLeft 与 ArrowUp 后退一个并在开头回绕到 count - 1', () => {
  assert.equal(nextTabIndex(3, 'ArrowLeft', 4), 2)
  assert.equal(nextTabIndex(1, 'ArrowLeft', 4), 0)
  assert.equal(nextTabIndex(0, 'ArrowLeft', 4), 3)
  assert.equal(nextTabIndex(3, 'ArrowUp', 4), 2)
  assert.equal(nextTabIndex(0, 'ArrowUp', 4), 3)
})

test('Home 跳到第一个，End 跳到最后一个', () => {
  assert.equal(nextTabIndex(2, 'Home', 4), 0)
  assert.equal(nextTabIndex(2, 'End', 4), 3)
  assert.equal(nextTabIndex(0, 'Home', 1), 0)
  assert.equal(nextTabIndex(0, 'End', 1), 0)
})

test('非导航键返回原索引', () => {
  assert.equal(nextTabIndex(1, 'Enter', 4), 1)
  assert.equal(nextTabIndex(1, ' ', 4), 1)
  assert.equal(nextTabIndex(1, 'a', 4), 1)
  assert.equal(nextTabIndex(1, 'Tab', 4), 1)
  assert.equal(nextTabIndex(1, undefined, 4), 1)
})

test('count 为 1 时任意导航键都返回 0', () => {
  for (const key of ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End']) {
    assert.equal(nextTabIndex(0, key, 1), 0)
  }
})

test('count 非法时不抛异常并返回安全值 0', () => {
  assert.equal(nextTabIndex(0, 'ArrowRight', 0), 0)
  assert.equal(nextTabIndex(2, 'ArrowLeft', 0), 0)
  assert.equal(nextTabIndex(0, 'Home', -3), 0)
  assert.equal(nextTabIndex(0, 'End', -3), 0)
  assert.equal(nextTabIndex(0, 'ArrowRight', NaN), 0)
  assert.equal(nextTabIndex(0, 'ArrowRight', undefined), 0)
  assert.equal(nextTabIndex(0, 'ArrowRight', '3'), 0)
})

test('currentIndex 越界时归一化后再计算，不抛异常', () => {
  assert.equal(nextTabIndex(9, 'ArrowRight', 3), 1)
  assert.equal(nextTabIndex(8, 'ArrowRight', 3), 0)
  assert.equal(nextTabIndex(-1, 'ArrowLeft', 3), 1)
  assert.equal(nextTabIndex(NaN, 'ArrowRight', 3), 1)
})

test('orientation 不改变索引结果，横排与竖排共用同一套方向键', () => {
  assert.equal(nextTabIndex(3, 'ArrowRight', 4, { orientation: 'horizontal' }), 0)
  assert.equal(nextTabIndex(3, 'ArrowRight', 4, { orientation: 'vertical' }), 0)
  assert.equal(nextTabIndex(0, 'ArrowUp', 4, { orientation: 'vertical' }), 3)
  assert.equal(nextTabIndex(0, 'ArrowUp', 4, { orientation: 'horizontal' }), 3)
})

test('isTabNavigationKey 只认四个方向键与 Home / End', () => {
  for (const key of ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End']) {
    assert.equal(isTabNavigationKey(key), true, key)
  }
  for (const key of ['Enter', ' ', 'a', 'Tab', 'Escape', undefined]) {
    assert.equal(isTabNavigationKey(key), false, String(key))
  }
})

const VIEWS = [
  { name: 'AnalysisView', source: analysisSource, prefix: 'analysis' },
  { name: 'OperationsView', source: operationsSource, prefix: 'ops' },
  { name: 'SceneView', source: sceneSource, prefix: 'automation' },
]

for (const view of VIEWS) {
  test(`${view.name} 真正使用共享的 tabs-navigation helper`, () => {
    assert.ok(
      view.source.includes("from '../tabs-navigation.js'"),
      '必须引用共享的 tabs-navigation 模块',
    )
    assert.ok(view.source.includes('nextTabIndex('), '必须调用 nextTabIndex 计算目标索引')
    assert.ok(view.source.includes('isTabNavigationKey('), '必须用 isTabNavigationKey 判定导航键')
    assert.ok(view.source.includes('nextTick('), '切换后要等一个 tick 再移动焦点')
  })

  test(`${view.name} 的 tab 具备完整的 ARIA 关联`, () => {
    assert.ok(view.source.includes('role="tablist"'), 'tablist 角色不能丢')
    assert.ok(view.source.includes('role="tab"'), 'tab 角色不能丢')
    assert.ok(view.source.includes('role="tabpanel"'), '内容区必须声明 tabpanel')
    assert.ok(
      view.source.includes(`:aria-controls="\`${view.prefix}-panel-`),
      '每个 tab 都要用 aria-controls 指向对应面板',
    )
    assert.ok(
      view.source.includes(`:aria-labelledby="\`${view.prefix}-tab-`),
      '面板要用 aria-labelledby 指向当前 tab',
    )
    assert.ok(
      view.source.includes(`:id="\`${view.prefix}-tab-`),
      '每个 tab 都要有稳定 id',
    )
    assert.ok(
      view.source.includes(':tabindex='),
      'roving tabindex 必须存在',
    )
  })

  test(`${view.name} 在 tablist 上监听键盘并阻止默认滚动`, () => {
    assert.ok(view.source.includes('@keydown='), 'tablist 必须监听 keydown')
    assert.ok(
      view.source.includes('event.preventDefault()'),
      '命中导航键时要阻止页面横向滚动',
    )
    assert.ok(view.source.includes('.focus()'), '切换后要把焦点移到新的 tab')
  })
}
