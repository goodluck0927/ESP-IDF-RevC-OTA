import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildWorkspaceHash, parseWorkspaceRoute } from './workspace-route.js'

test('无查询参数：只拼工作区 hash，不追加问号', () => {
  assert.equal(buildWorkspaceHash('monitor'), '#monitor')
  assert.equal(buildWorkspaceHash('monitor', {}), '#monitor')
  assert.equal(buildWorkspaceHash('monitor', { metric: '', device: '' }), '#monitor')
  assert.deepEqual(parseWorkspaceRoute('#monitor'), { id: 'monitor', metric: '', device: '', scene: '', tab: '' })
})

test('单个查询参数：组装与解析往返一致', () => {
  assert.equal(buildWorkspaceHash('monitor', { device: 'dev-01' }), '#monitor?device=dev-01')
  assert.deepEqual(parseWorkspaceRoute('#monitor?device=dev-01'), { id: 'monitor', metric: '', device: 'dev-01', scene: '', tab: '' })
})

test('多个查询参数：按 metric、device 顺序组装并各自解析', () => {
  assert.equal(
    buildWorkspaceHash('analysis', { metric: 'temperature', device: 'dev-01' }),
    '#analysis?metric=temperature&device=dev-01',
  )
  assert.deepEqual(
    parseWorkspaceRoute('#analysis?metric=temperature&device=dev-01'),
    { id: 'analysis', metric: 'temperature', device: 'dev-01', scene: '', tab: '' },
  )
})

test('参数值含空格或特殊字符：编码后往返不丢值', () => {
  const context = { metric: '棚 1 温度 25℃ &湿度=60%', device: 'dev/1#2?3' }
  const hash = buildWorkspaceHash('analysis', context)
  assert.ok(!hash.slice(1).includes(' '), '查询串中的空格必须被编码')
  assert.deepEqual(parseWorkspaceRoute(hash), { id: 'analysis', ...context, scene: '', tab: '' })
})

test('参数值中的加号与百分号编码按表单规则还原', () => {
  assert.equal(parseWorkspaceRoute('#monitor?device=a+b').device, 'a b')
  assert.equal(parseWorkspaceRoute('#monitor?device=a%20b').device, 'a b')
  assert.equal(parseWorkspaceRoute('#monitor?device=a%2Bb').device, 'a+b')
  assert.equal(buildWorkspaceHash('monitor', { device: 'a+b' }), '#monitor?device=a%2Bb')
})

test('空值参数：解析为空串，组装时不再写入查询串', () => {
  assert.deepEqual(parseWorkspaceRoute('#monitor?metric=&device=dev-01'), { id: 'monitor', metric: '', device: 'dev-01', scene: '', tab: '' })
  assert.equal(parseWorkspaceRoute('#monitor?metric').metric, '')
  assert.equal(buildWorkspaceHash('monitor', { metric: '', device: '' }), '#monitor')
})

test('重复参数：解析取第一个值，组装不产生重复键', () => {
  assert.equal(parseWorkspaceRoute('#monitor?device=first&device=second').device, 'first')
  assert.equal(parseWorkspaceRoute('#analysis?metric=a&metric=b&device=dev-01').metric, 'a')
  const hash = buildWorkspaceHash('analysis', { metric: 'a', device: 'b' })
  assert.equal(hash.split('device=').length - 1, 1)
})

test('hash 前后带可选斜杠时都能解析工作区', () => {
  for (const hash of ['#monitor', '#/monitor', '#monitor/', '#/monitor/']) {
    assert.deepEqual(parseWorkspaceRoute(hash), { id: 'monitor', metric: '', device: '', scene: '', tab: '' })
  }
  assert.deepEqual(parseWorkspaceRoute('#/analysis/?device=dev-01'), { id: 'analysis', metric: '', device: 'dev-01', scene: '', tab: '' })
})

test('空 hash 回退 monitor，未知 ID 原样返回交由可见性回退', () => {
  assert.equal(parseWorkspaceRoute('').id, 'monitor')
  assert.equal(parseWorkspaceRoute('#').id, 'monitor')
  assert.equal(parseWorkspaceRoute('#/').id, 'monitor')
  assert.equal(parseWorkspaceRoute('#/?device=dev-01').id, 'monitor')
  assert.equal(parseWorkspaceRoute('#nope').id, 'nope')
})

test('组装结果解析回原上下文，供前进后退恢复使用', () => {
  const context = { metric: 'illuminance', device: 'dev-01' }
  assert.deepEqual(parseWorkspaceRoute(buildWorkspaceHash('automation', context)), { id: 'automation', ...context, scene: '', tab: '' })
})

test('tab 深链：抽屉子项能直达页面内功能', () => {
  assert.equal(buildWorkspaceHash('automation', { tab: 'alerts' }), '#automation?tab=alerts')
  assert.deepEqual(parseWorkspaceRoute('#automation?tab=alerts'), {
    id: 'automation',
    metric: '',
    device: '',
    scene: '',
    tab: 'alerts',
  })
  assert.equal(buildWorkspaceHash('automation', { tab: '' }), '#automation')
})
