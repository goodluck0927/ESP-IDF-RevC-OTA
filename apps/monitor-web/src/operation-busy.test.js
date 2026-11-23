import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { busyKeyFor, createBusyTracker, createMessageStore } from './operation-busy.js'

const here = dirname(fileURLToPath(import.meta.url))
const operationsSource = readFileSync(join(here, 'views', 'OperationsView.vue'), 'utf8')

test('同一 key 第二次 start 返回 false（重入被识别）', () => {
  const tracker = createBusyTracker()
  assert.equal(tracker.start('simulate:1'), true)
  assert.equal(tracker.start('simulate:1'), false)
  assert.equal(tracker.start('simulate:1'), false)
  assert.equal(tracker.isBusy('simulate:1'), true)
})

test('不同 key 可以同时 start，互不阻塞', () => {
  const tracker = createBusyTracker()
  assert.equal(tracker.start('simulate:1'), true)
  assert.equal(tracker.start('conflicts:1'), true)
  assert.equal(tracker.start('publish:1'), true)
  assert.equal(tracker.start('delete-profile:1'), true)
  assert.equal(tracker.start('save-profile'), true)
  assert.deepEqual(tracker.keys().sort(), [
    'conflicts:1',
    'delete-profile:1',
    'publish:1',
    'save-profile',
    'simulate:1',
  ])
})

test('finish 只移除自己的 key，其它 key 不受影响', () => {
  const tracker = createBusyTracker()
  tracker.start('simulate:1')
  tracker.start('conflicts:1')
  assert.equal(tracker.finish('simulate:1'), true)
  assert.equal(tracker.isBusy('simulate:1'), false)
  assert.equal(tracker.isBusy('conflicts:1'), true)
  assert.deepEqual(tracker.keys(), ['conflicts:1'])
})

test('finish 未登记的 key 不抛异常，也不影响其它 key', () => {
  const tracker = createBusyTracker()
  tracker.start('publish:7')
  assert.doesNotThrow(() => tracker.finish('publish:7'))
  assert.doesNotThrow(() => tracker.finish('never-registered'))
  assert.doesNotThrow(() => tracker.finish(undefined))
  assert.equal(tracker.finish('never-registered'), false)
  assert.equal(tracker.isBusy('publish:7'), false)
  assert.equal(tracker.hasAny(), false)
})

test('finish 后同一个 key 可以重新 start', () => {
  const tracker = createBusyTracker()
  tracker.start('ticket:9')
  tracker.finish('ticket:9')
  assert.equal(tracker.start('ticket:9'), true)
  assert.equal(tracker.isBusy('ticket:9'), true)
})

test('isBusy 对已登记 / 未登记 key 的返回值正确', () => {
  const tracker = createBusyTracker()
  assert.equal(tracker.isBusy('simulate:1'), false)
  tracker.start('simulate:1')
  assert.equal(tracker.isBusy('simulate:1'), true)
  assert.equal(tracker.isBusy('simulate:2'), false)
  assert.equal(tracker.isBusy('conflicts:1'), false)
})

test('hasAny 在有 / 无进行中操作时返回正确', () => {
  const tracker = createBusyTracker()
  assert.equal(tracker.hasAny(), false)
  tracker.start('save-profile')
  assert.equal(tracker.hasAny(), true)
  tracker.finish('save-profile')
  assert.equal(tracker.hasAny(), false)
})

test('keys() 返回快照，外部改动不影响内部状态', () => {
  const tracker = createBusyTracker()
  tracker.start('simulate:1')
  const snapshot = tracker.keys()
  snapshot.push('publish:1')
  assert.deepEqual(tracker.keys(), ['simulate:1'])
})

test('onChange 在集合变化时回调，参数是 key 快照', () => {
  const seen = []
  const tracker = createBusyTracker(keys => seen.push([...keys]))
  tracker.start('simulate:1')
  tracker.start('conflicts:1')
  tracker.finish('simulate:1')
  tracker.finish('never-registered')
  assert.deepEqual(seen, [['simulate:1'], ['simulate:1', 'conflicts:1'], ['conflicts:1']])
})

test('busyKeyFor 生成带 id 与不带 id 的两类 key', () => {
  assert.equal(busyKeyFor('save-profile'), 'save-profile')
  assert.equal(busyKeyFor('save-strategy'), 'save-strategy')
  assert.equal(busyKeyFor('create-ticket'), 'create-ticket')
  assert.equal(busyKeyFor('simulate', 3), 'simulate:3')
  assert.equal(busyKeyFor('conflicts', 3), 'conflicts:3')
  assert.equal(busyKeyFor('publish', 3), 'publish:3')
  assert.equal(busyKeyFor('delete-profile', 3), 'delete-profile:3')
  assert.equal(busyKeyFor('ticket', 3), 'ticket:3')
})

test('busyKeyFor 对空 id 与缺失 id 的处理一致', () => {
  assert.equal(busyKeyFor('publish'), 'publish')
  assert.equal(busyKeyFor('publish', ''), 'publish')
  assert.equal(busyKeyFor('publish', null), 'publish')
  assert.equal(busyKeyFor('publish', undefined), 'publish')
})

test('不同语义的操作不会共用同一个 key', () => {
  const keys = [
    busyKeyFor('save-profile'),
    busyKeyFor('save-strategy'),
    busyKeyFor('create-ticket'),
    busyKeyFor('delete-profile', 1),
    busyKeyFor('simulate', 1),
    busyKeyFor('conflicts', 1),
    busyKeyFor('publish', 1),
    busyKeyFor('ticket', 1),
  ]
  assert.equal(new Set(keys).size, keys.length)
})

test('message store：每个来源只复位自己的提示位', () => {
  const store = createMessageStore()
  store.set('simulate:1', 'notice', '模拟完成。')
  store.set('conflicts:1', 'notice', '未发现冲突。')
  store.clear('conflicts:1')
  assert.deepEqual(store.list().map(row => row.source), ['simulate:1'])
  assert.equal(store.latest().text, '模拟完成。')
})

test('message store：最近一次写入的提示稳定可见', () => {
  const store = createMessageStore()
  store.set('simulate:1', 'notice', '模拟完成。')
  store.set('conflicts:1', 'notice', '未发现冲突。')
  assert.equal(store.latest().text, '未发现冲突。')
  // 后续操作复位自己的提示位时，不会把前一条未读提示擦掉。
  store.clear('publish:1')
  assert.equal(store.latest().text, '未发现冲突。')
  store.set('publish:1', 'notice', '策略已发布。')
  assert.equal(store.latest().text, '策略已发布。')
})

test('message store：同来源覆盖旧值并移到最新位置', () => {
  const store = createMessageStore()
  store.set('save-profile', 'notice', '能耗配置已保存。')
  store.set('create-ticket', 'notice', '工单已创建。')
  store.set('save-profile', 'error', '保存失败。')
  assert.deepEqual(store.list().map(row => row.source), ['create-ticket', 'save-profile'])
  assert.equal(store.latest().text, '保存失败。')
  assert.equal(store.latest().kind, 'error')
})

test('message store：空 store 的 latest 为 null，clear 未登记来源不抛异常', () => {
  const store = createMessageStore()
  assert.equal(store.latest(), null)
  assert.doesNotThrow(() => store.clear('never-registered'))
  assert.equal(store.clear('never-registered'), false)
  assert.deepEqual(store.list(), [])
})

test('message store：onChange 回调能拿到最新列表', () => {
  const seen = []
  const store = createMessageStore(list => seen.push(list.map(row => row.text)))
  store.set('simulate:1', 'notice', '模拟完成。')
  store.set('conflicts:1', 'error', '检查失败。')
  store.clear('simulate:1')
  assert.deepEqual(seen, [['模拟完成。'], ['模拟完成。', '检查失败。'], ['检查失败。']])
})

test('OperationsView 真正使用共享的 operation-busy helper', () => {
  assert.ok(
    operationsSource.includes("from '../operation-busy.js'"),
    '必须引用共享的 operation-busy 模块',
  )
  assert.ok(operationsSource.includes('createBusyTracker('), '必须用 createBusyTracker 登记进行中的操作')
  assert.ok(operationsSource.includes('createMessageStore('), '必须用 createMessageStore 按来源存放提示')
  assert.ok(operationsSource.includes('busyKeyFor('), '必须用 busyKeyFor 生成不冲突的 key')
  assert.ok(operationsSource.includes('busyTracker.start(key)'), '入口守卫必须检查自己的 key')
  assert.ok(operationsSource.includes('busyTracker.finish(key)'), '结束时必须只移除自己的 key')
})

test('OperationsView 不再使用全局 busy 单值做守卫', () => {
  assert.ok(!operationsSource.includes('if (busy.value) return'), '不能再用全局 busy 拦住所有操作')
  assert.ok(!/const busy = ref\(/.test(operationsSource), '不能再有全局 busy ref')
  assert.ok(!operationsSource.includes(':disabled="busy ==='), '按钮禁用态必须改成按 key 判断')
})

test('OperationsView 每个操作都使用自己唯一的 key', () => {
  for (const key of [
    'save-profile',
    'save-strategy',
    'create-ticket',
    'delete-profile',
    'simulate',
    'conflicts',
    'publish',
    'ticket',
  ]) {
    assert.ok(
      operationsSource.includes(`busyKeyFor('${key}'`),
      `必须使用 ${key} 作为操作 key`,
    )
  }
  // simulate 与 conflicts 不再共用 item.id，必须是不同语义的前缀。
  assert.ok(
    operationsSource.includes("busyKeyFor('simulate', item.id)") &&
      operationsSource.includes("busyKeyFor('conflicts', item.id)"),
    '模拟与冲突检查必须使用各自的 key',
  )
})

test('OperationsView 的重入提示不会静默失败', () => {
  assert.ok(
    operationsSource.includes('正在执行中'),
    '同一操作重复触发时必须给出可读提示',
  )
  assert.ok(
    operationsSource.includes('if (!beginOperation(key'),
    '每个操作入口都必须经过 beginOperation 守卫',
  )
})

test('OperationsView 的提示按来源分槽，不会被后续操作复位擦掉', () => {
  assert.ok(operationsSource.includes('clearMessage(key)'), '每个操作只复位自己那条提示位')
  assert.ok(operationsSource.includes('clearMessage(LOAD_KEY)'), '加载失败提示也有自己的来源')
  assert.ok(!operationsSource.includes("notice.value = ''"), '不能再用单值 notice 复位提示')
  assert.ok(!operationsSource.includes("error.value = ''"), '不能再用单值 error 复位提示')
})

test('OperationsView 保留原有的 API 路径、确认弹窗与列表刷新行为', () => {
  for (const path of [
    "'r7/energy/profiles'",
    '`r7/energy/profiles/${item.id}`',
    "`r7/strategies/${item.id}/publish`",
    "`r7/strategies/${item.id}/simulate`",
    "`r7/strategies/${item.id}/conflicts`",
    "'r7/strategies'",
    "'r7/tickets'",
    "`r7/tickets/${item.id}`",
  ]) {
    assert.ok(operationsSource.includes(path), `必须保留 API 路径 ${path}`)
  }
  assert.equal((operationsSource.match(/window\.confirm\(/g) || []).length, 2, '两个删除/发布前的确认弹窗都要保留')
  assert.ok(operationsSource.includes('确定删除'), '删除前的确认弹窗文案不变')
  assert.ok(operationsSource.includes('确定发布'), '发布前的确认弹窗文案不变')
  for (const reload of ['loadEnergy()', 'loadStrategies()', 'loadTickets()']) {
    assert.ok(operationsSource.includes(reload), `操作完成后必须继续刷新 ${reload}`)
  }
})

test('OperationsView 的四个 tab 与按钮样式类名不变', () => {
  for (const tab of ['energy', 'strategy', 'ticket', 'health']) {
    assert.ok(operationsSource.includes(`{ id: '${tab}'`), `tab ${tab} 必须保留`)
  }
  assert.ok(operationsSource.includes('class="m-button primary"'), '主按钮样式类名不变')
  assert.ok(operationsSource.includes('class="ops-link"'), '行内操作按钮样式类名不变')
  assert.ok(operationsSource.includes('class="m-button small"'), '卡片小按钮样式类名不变')
  assert.ok(operationsSource.includes('class="m-button small primary"'), '发布按钮样式类名不变')
})
