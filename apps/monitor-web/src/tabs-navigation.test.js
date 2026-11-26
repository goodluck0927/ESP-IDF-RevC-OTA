import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isTabNavigationKey, nextTabIndex } from './tabs-navigation.js'

const here = dirname(fileURLToPath(import.meta.url))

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

const tabsSource = readFileSync(join(here, 'components', 'ui', 'WorkspaceTabs.vue'), 'utf8')

test('共享侧栏声明 tab 语义、键盘导航和焦点管理', () => {
  for (const token of ['role="tablist"', 'role="tab"', ':aria-orientation=', ':aria-controls=', ':aria-selected=', ':tabindex=', '@keydown=', 'isTabNavigationKey(', 'nextTabIndex(', 'event.preventDefault()', 'await nextTick()', '.focus(']) {
    assert.ok(tabsSource.includes(token), token)
  }
})

for (const [name, prefix] of [
  ['AnalysisView', 'analysis'], ['OperationsView', 'ops'], ['SceneView', 'automation'],
  ['FieldOpsView', 'field'], ['VisionView', 'vision'], ['SystemView', 'system'],
]) {
  test(name + ' 使用共享侧栏并关联内容面板', () => {
    const source = readFileSync(join(here, 'views', name + '.vue'), 'utf8')
    assert.ok(source.includes('<template #navigation>'))
    assert.ok(source.includes('id-prefix="' + prefix + '"'))
    assert.ok(source.includes('role="tabpanel"'))
    assert.ok(source.includes(':id="`' + prefix + '-panel-'))
    assert.ok(source.includes(':aria-labelledby="`' + prefix + '-tab-'))
    assert.ok(!source.includes('role="tablist"'))
  })
}
