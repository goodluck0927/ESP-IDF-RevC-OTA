// 第十六轮回归测试：设备管理的"转移归属"与"删除"按操作 key 细粒度加锁。
//
// 背景：DeviceView 之前只有一个全局 busy 布尔量，A 台设备在跑"删除"时，
// 整张表的归属下拉框与删除按钮一起变灰，B 台设备根本没法操作。
//
// 这里断言的是"接线"而不是 helper 本身（helper 的单元测试在 operation-busy.test.js）：
//  * transferOwner / removeDevice 各自登记自己的 key，入口守卫只拦自己的重入；
//    A 台的删除不阻塞 B 台的删除，A 台的转移也不阻塞 B 台的删除；
//  * devviz-node-table.vue 不再用一个布尔 busy 锁死整张表，而是按行内 key 判断；
//  * 提示按来源分槽，不同操作的结果提示不会互相擦除；
//  * API 路径、确认弹窗、登记表单与 emit 时机保持不变。
//
// 断言必须"真的有牙齿"：文件末尾的变异测试会故意把源码改回全局禁用 /
// 共享 key / 裸守卫，再确认上面的检查函数确实会把问题报出来。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { busyKeyFor, createBusyTracker, createMessageStore } from './operation-busy.js'

const here = dirname(fileURLToPath(import.meta.url))
const deviceViewSource = readFileSync(join(here, 'views', 'DeviceView.vue'), 'utf8')
const nodeTableSource = readFileSync(join(here, 'components', 'monitor', 'devviz-node-table.vue'), 'utf8')
const dashboardSource = readFileSync(join(here, 'views', 'Dashboard.vue'), 'utf8')
// 源码在 Windows 下是 CRLF，变异测试统一按 LF 处理，避免换行差异导致替换不生效。
const deviceLf = deviceViewSource.replace(/\r\n/g, '\n')
const tableLf = nodeTableSource.replace(/\r\n/g, '\n')

function scriptOf(source) {
  const end = source.indexOf('</script>')
  return end === -1 ? source : source.slice(0, end)
}

function templateOf(source) {
  const start = source.indexOf('<template>')
  return start === -1 ? '' : source.slice(start)
}

// 取出某个函数的完整函数体（按大括号配对）。
function functionBody(source, name) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\([^)]*\\)\\s*\\{`)
  const match = re.exec(source)
  if (!match) return null
  let depth = 0
  for (let i = match.index + match[0].length - 1; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    else if (source[i] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(match.index, i + 1)
    }
  }
  return null
}

// 全局守卫：不管在跑的是哪个操作，一律拒绝。
function hasGlobalGuard(source) {
  return /if\s*\(\s*busy\.value\s*\)\s*return/.test(source)
}

// 脚本里用到的全部 busyKeyFor 前缀。
function keyPrefixes(source) {
  const out = []
  const re = /busyKeyFor\(\s*'([^']+)'/g
  let match
  while ((match = re.exec(source))) out.push(match[1])
  return out
}

// 同一个 action 前缀被两个操作使用 → 两个操作共用了一个 key。
function duplicateActions(source) {
  const counts = new Map()
  for (const action of keyPrefixes(scriptOf(source))) {
    counts.set(action, (counts.get(action) || 0) + 1)
  }
  return [...counts.entries()].filter(([, count]) => count > 1).map(([action]) => action)
}

// 表格组件是否退化回"单一布尔 busy"prop。
function hasSingleBooleanBusyProp(source) {
  return /busy\s*:\s*\{\s*type\s*:\s*Boolean/.test(source)
}

// 模板里的禁用绑定是否按 key 判定。
function hasPerKeyDisabled(source, expression) {
  return templateOf(source).includes(`:disabled="isBusy(${expression})"`)
}

// 模板里所有 :disabled 绑定的表达式。
function disabledBindings(source) {
  const out = []
  const re = /:disabled="([^"]+)"/g
  let match
  while ((match = re.exec(templateOf(source)))) out.push(match[1])
  return out
}

// 两个破坏性操作各自的 key 表达式（都必须带上 role）。
const OPERATION_KEYS = [
  ['transferOwner', "busyKeyFor('transfer', role)"],
  ['removeDevice', "busyKeyFor('remove', device.role)"],
]

// 每个操作函数是否都带上了自己的"进行中"守卫。
function guardedOperations(source) {
  const script = scriptOf(source)
  return OPERATION_KEYS.filter(([fn, keyExpression]) => {
    const body = functionBody(script, fn)
    if (!body) return false
    return body.includes(keyExpression)
      && body.includes('beginOperation(key')
      && body.includes('endOperation(key')
  }).map(([fn]) => fn)
}

// 两个破坏性操作的 key 是否都带上了 role（设备 id）。
function keysCarryRole(source) {
  const script = scriptOf(source)
  return OPERATION_KEYS.filter(([fn, keyExpression]) => {
    const body = functionBody(script, fn)
    return Boolean(body && body.includes(keyExpression))
  }).map(([fn]) => fn)
}

test('DeviceView 使用共享的 operation-busy 模块', () => {
  assert.ok(
    deviceViewSource.includes("from '../operation-busy.js'"),
    '必须引用共享的 operation-busy 模块',
  )
  assert.ok(deviceViewSource.includes('createBusyTracker('), '必须用 createBusyTracker 登记进行中的操作')
  assert.ok(deviceViewSource.includes('createMessageStore('), '必须用 createMessageStore 按来源存放提示')
  assert.ok(deviceViewSource.includes('busyKeyFor('), '必须用 busyKeyFor 生成不冲突的 key')
  assert.ok(deviceViewSource.includes('busyTracker.start(key)'), '入口守卫必须检查自己的 key')
  assert.ok(deviceViewSource.includes('busyTracker.finish(key)'), '结束时必须只移除自己的 key')
  assert.ok(deviceViewSource.includes('busyKeyFor(\'add-device\')'), '登记新设备必须用 add-device 这个 key')
})

test('转移归属与删除都改用了按 key 的守卫', () => {
  assert.deepEqual(
    guardedOperations(deviceViewSource).sort(),
    ['removeDevice', 'transferOwner'],
    'transferOwner / removeDevice 都必须有独立的 busy 守卫',
  )
})

test('不再使用全局 busy 或单值 notice / error', () => {
  assert.ok(!hasGlobalGuard(deviceViewSource), '不能再用全局 busy 拦住所有操作')
  assert.ok(!/const\s+busy\s*=\s*ref\(/.test(deviceViewSource), '不能再有全局 busy ref')
  assert.ok(!/\bbusy\.value\s*=/.test(deviceViewSource), '不能再给全局 busy 赋值')
  assert.ok(!deviceViewSource.includes("notice.value = ''"), '不能再用单值 notice 复位提示')
  assert.ok(!deviceViewSource.includes("error.value = ''"), '不能再用单值 error 复位提示')
  assert.ok(!/notice\.value\s*=[^=]/.test(deviceViewSource), '不能再用单值 notice 写提示')
  assert.ok(!/error\.value\s*=[^=]/.test(deviceViewSource), '不能再用单值 error 写提示')
  assert.ok(!deviceViewSource.includes('const error = ref('), '不能再有单值 error ref')
  assert.ok(!deviceViewSource.includes('const notice = ref('), '不能再有单值 notice ref')
})

test('两个破坏性操作的 key 互不相同，且都带 role', () => {
  const prefixes = OPERATION_KEYS.map(([, expression]) => expression.match(/busyKeyFor\('([^']+)'/)[1])
  assert.deepEqual(prefixes, ['transfer', 'remove'])
  assert.equal(new Set(prefixes).size, prefixes.length, '转移与删除不能共用同一个 key 前缀')
  assert.ok(prefixes.includes('transfer') && prefixes.includes('remove'), '两个操作都要有各自的 key 前缀')
  assert.deepEqual(
    keysCarryRole(deviceViewSource).sort(),
    ['removeDevice', 'transferOwner'],
    '两个操作的 key 都必须带上 role（设备 id）',
  )
  assert.deepEqual(duplicateActions(deviceViewSource), [], '同一视图内不能有两个操作共用一个 key 前缀')
  // 不同设备的同一操作 → 不同 key；同一设备的不同操作 → 也不同 key。
  const keys = [
    busyKeyFor('transfer', 'pump1'),
    busyKeyFor('transfer', 'pump2'),
    busyKeyFor('remove', 'pump1'),
    busyKeyFor('remove', 'pump2'),
  ]
  assert.equal(new Set(keys).size, keys.length, '不同设备 / 不同操作不能共用同一个 key')
  assert.ok(!keys.includes(busyKeyFor('transfer')), '转移的 key 必须带 role，不能退回成全局 key')
  assert.ok(!keys.includes(busyKeyFor('remove')), '删除的 key 必须带 role，不能退回成全局 key')
})

test('devviz-node-table 不再用单一布尔 busy 禁用所有行', () => {
  assert.ok(
    !hasSingleBooleanBusyProp(nodeTableSource),
    'busy prop 不能还是 Boolean，否则会把整张表锁死',
  )
  assert.ok(
    nodeTableSource.includes('busyKeys: { type: Array, default: () => [] }'),
    '必须改成能表达"哪些操作在途"的 busyKeys 数组',
  )
  assert.ok(
    !templateOf(nodeTableSource).includes(':disabled="busy"'),
    '模板里不能再有 :disabled="busy" 这种一刀切的禁用',
  )
  assert.ok(
    hasPerKeyDisabled(nodeTableSource, 'removeKey(n.id)'),
    '删除按钮必须按 remove:<role> key 禁用',
  )
  assert.ok(
    hasPerKeyDisabled(nodeTableSource, 'transferKey(n.id)'),
    '归属下拉框必须按 transfer:<role> key 禁用',
  )
  // 表格里所有的禁用绑定都必须是按 key 判定的，不能混进全局量。
  for (const binding of disabledBindings(nodeTableSource)) {
    assert.ok(binding.includes('isBusy('), `禁用绑定 ${binding} 必须按操作 key 判定`)
  }
  // 行内 key 与父视图保持同一命名规则。
  assert.ok(nodeTableSource.includes("busyKeyFor('transfer', id)"), '行内转移 key 必须是 transfer:<role>')
  assert.ok(nodeTableSource.includes("busyKeyFor('remove', id)"), '行内删除 key 必须是 remove:<role>')
})

test('DeviceView 把按 key 的在途状态传给表格组件', () => {
  assert.ok(
    deviceViewSource.includes(':busy-keys="busyKeys"'),
    '必须把在途操作 key 列表传给 DevvizNodeTable',
  )
  assert.ok(!deviceViewSource.includes(':busy="busy"'), '不能再把一个布尔量传给表格组件')
  assert.ok(
    deviceViewSource.includes(':disabled="isBusy(ADD_KEY)"'),
    '登记按钮必须按 add-device key 禁用',
  )
  assert.ok(deviceViewSource.includes("isBusy(ADD_KEY) ? '登记中…' : '添加设备'"), '登记按钮要有进行中文案')
})

test('正在执行的操作有明确的进行中文案', () => {
  assert.ok(nodeTableSource.includes('删除中…'), '删除按钮必须有进行中文案')
  assert.ok(nodeTableSource.includes('转移中…'), '归属下拉框必须有进行中文案')
  // 平时仍然显示原来的文案。
  assert.ok(nodeTableSource.includes("'删除中…' : '删除'"), '删除按钮平时仍然显示"删除"')
  assert.ok(nodeTableSource.includes('自动发现'), '既有的"自动发现"文案不变')
  assert.ok(nodeTableSource.includes('未归属'), '既有的"未归属"文案不变')
})

test('被吞掉的操作给出可见反馈，而不是静默失败', () => {
  assert.ok(deviceViewSource.includes('正在执行中'), '同一操作重复触发时必须给出可读提示')
  assert.ok(deviceViewSource.includes('if (!beginOperation(key'), '每个操作入口都必须经过 beginOperation 守卫')
  assert.ok(deviceViewSource.includes('请稍候再试'), '重入提示必须说明要稍候再试')
})

test('提示按来源分槽，不会被后续操作复位擦掉', () => {
  assert.ok(deviceViewSource.includes('clearMessage(key)'), '每个操作只复位自己那条提示位')
  assert.ok(deviceViewSource.includes('latestMessage'), '模板要展示按来源分槽后的最新提示')
  assert.ok(deviceViewSource.includes('messageStore.set('), '提示必须写进分槽的 message store')
  assert.ok(deviceViewSource.includes('messageStore.clear('), '提示必须按来源复位')
  assert.ok(
    deviceViewSource.includes('v-if="latestMessage"'),
    '反馈区按最新的提示位渲染',
  )
  assert.ok(
    deviceViewSource.includes(":class=\"{ bad: latestMessage.kind === 'error' }\""),
    '错误提示仍然走 bad 样式',
  )
})

test('API 路径、请求体与服务端契约不变', () => {
  assert.ok(deviceViewSource.includes("await api('devices', payload)"), '登记设备的路径与请求体不变')
  assert.ok(
    deviceViewSource.includes('await api(`devices/${role}/owner`, { ownerUserId })'),
    '转移归属的路径与请求体不变',
  )
  assert.ok(
    deviceViewSource.includes("await api(`devices/${device.role}`, undefined, 'DELETE')"),
    '删除设备的路径与方法不变',
  )
  assert.equal(
    (deviceViewSource.match(/window\.confirm\(/g) || []).length,
    2,
    '转移归属与删除两个确认弹窗都要保留',
  )
  assert.ok(
    deviceViewSource.includes('确定将设备「${role}」转移给「${label}」吗？转移后对方即可查看并控制该设备。'),
    '转移归属的确认弹窗文案不变',
  )
  assert.ok(
    deviceViewSource.includes('确定删除“${roleName(device)}”吗？相关自动规则会一并移除。'),
    '删除设备的确认弹窗文案不变',
  )
})

test('emit(\'updated\') / emit(\'notice\') 的时机与内容不变', () => {
  const script = scriptOf(deviceViewSource)
  const transfer = functionBody(script, 'transferOwner')
  const add = functionBody(script, 'addDevice')
  const remove = functionBody(script, 'removeDevice')
  assert.ok(transfer && add && remove, '三个操作函数都必须保留')

  // 转移：结果提示 → emit('notice') → emit('updated')。
  const transferOk = transfer.slice(transfer.indexOf('try {'))
  assert.ok(
    transferOk.indexOf("setMessage(key, 'notice', text)") <
      transferOk.indexOf("emit('notice', { message: text, tone: 'success' })"),
    '转移成功必须先落位结果再发通知',
  )
  assert.ok(
    transferOk.indexOf("emit('notice', { message: text, tone: 'success' })") <
      transferOk.indexOf("emit('updated', props.data)"),
    '转移成功仍然先发通知再刷新',
  )
  assert.ok(transferOk.includes('`设备归属已更新为「${label}」`'), '转移成功的文案不变')
  assert.ok(transfer.includes("emit('notice', { message: e.message, tone: 'error' })"), '转移失败仍然发错误通知')

  // 登记：emit('updated') → 结果提示 → emit('notice')；失败只落本地提示，不发通知。
  const addOk = add.slice(add.indexOf('try {'))
  assert.ok(
    addOk.indexOf("emit('updated', reply)") < addOk.indexOf("emit('notice', { message: text, tone: 'success' })"),
    '登记成功仍然先刷新再发通知',
  )
  assert.ok(addOk.includes("'设备已登记，等待本机控制台完成 MQTT 连接。'"), '登记成功的文案不变')
  const addFail = add.slice(add.indexOf('catch (e) {'))
  assert.ok(!addFail.includes("emit('notice'"), '登记失败仍然只落本地提示，不额外发通知')

  // 删除：emit('updated') → 结果提示 → emit('notice')。
  const removeOk = remove.slice(remove.indexOf('try {'))
  assert.ok(
    removeOk.indexOf("emit('updated', reply)") < removeOk.indexOf("emit('notice', { message: text, tone: 'success' })"),
    '删除成功仍然先刷新再发通知',
  )
  assert.ok(removeOk.includes('`已删除 ${roleName(device)}`'), '删除成功的文案不变')
  assert.ok(remove.includes("emit('notice', { message: e.message, tone: 'error' })"), '删除失败仍然发错误通知')
  // 取消删除时不发通知，但仍然刷新一次（原流程不变）。
  assert.ok(
    remove.slice(0, remove.indexOf('try {')).includes('endOperation(key)'),
    '取消删除必须释放自己的 key',
  )
})

test('设备登记表单的字段、校验与提交逻辑不变', () => {
  for (const field of [
    'role', 'name', 'protocol', 'host', 'port', 'channel', 'device_id',
    'client_id', 'board_mac', 'username', 'password', 'gpio', 'active_low',
    'region', 'locX', 'locY',
  ]) {
    assert.ok(deviceViewSource.includes(`${field}: `), `表单必须保留字段 ${field}`)
  }
  const template = templateOf(deviceViewSource)
  assert.equal(
    (template.match(/required/g) || []).length,
    10,
    '登记表单的必填项数量不变',
  )
  for (const field of ['role', 'host', 'port', 'channel', 'device_id', 'client_id', 'board_mac', 'username', 'password', 'gpio']) {
    assert.ok(template.includes(`v-model.trim="draft.${field}"`) || template.includes(`v-model.number="draft.${field}"`), `表单必须保留 ${field} 的绑定`)
  }
  assert.ok(deviceViewSource.includes('protocol: \'revc-single-topic-v1\''), '协议默认值不变')
  assert.ok(deviceViewSource.includes("if (draft.region.trim()) payload.region = draft.region.trim()"), '区域字段的提交逻辑不变')
  assert.ok(deviceViewSource.includes('payload.location = { x: Math.min(1, Math.max(0, x / 100)), y: Math.min(1, Math.max(0, y / 100)) }'), '位置字段的提交逻辑不变')
})

test('devviz-node-table 的表格结构、样式类名与既有文案不变', () => {
  const template = templateOf(nodeTableSource)
  assert.equal((template.match(/<th\b/g) || []).length, 6, '表头列数不变')
  assert.equal((template.match(/<td\b/g) || []).length, 6, '表格列数不变')
  for (const className of [
    'tablewrap',
    'device-row',
    'devviz-name',
    'devviz-name-button',
    'pill status-pill',
    'pill quality-pill',
    'devviz-owner',
    'devviz-owner-select',
    'devviz-detail',
    'm-button small danger',
    'sorthead',
  ]) {
    assert.ok(nodeTableSource.includes(className), `必须保留样式类名 ${className}`)
  }
  for (const copy of ['设备', '连接', '所有者', '最新状态', '上报时间', '管理']) {
    assert.ok(template.includes(`>${copy}<`) || template.includes(`"${copy}"`), `必须保留表头文案 ${copy}`)
  }
  assert.ok(nodeTableSource.includes(':disabled="isBusy(removeKey(n.id))"'), '删除按钮的禁用判断按 key')
  assert.ok(nodeTableSource.includes('@click="$emit(\'remove\', data.devices.find(device => device.role === n.id))"'), '删除事件的载荷不变')
  assert.ok(nodeTableSource.includes("@change=\"$emit('transfer', { role: n.id, ownerUserId: $event.target.value })\""), '转移事件的载荷不变')
})

test('Dashboard 复用该组件的方式不受影响', () => {
  const start = dashboardSource.indexOf('<DevvizNodeTable')
  assert.ok(start !== -1, 'Dashboard 必须仍然复用 DevvizNodeTable')
  const usage = dashboardSource.slice(start, dashboardSource.indexOf('/>', start))
  assert.ok(!usage.includes(':busy'), 'Dashboard 不再需要传布尔 busy')
  assert.ok(!usage.includes('busy-keys'), 'Dashboard 不渲染管理列，不需要传行内 key')
  assert.ok(!usage.includes('manageable'), 'Dashboard 不开启管理列')
  assert.ok(usage.includes(':nodes="nodes"') && usage.includes(':data="data"'), 'Dashboard 的既有传参不变')
})

test('真实行为：不同设备的删除与转移互不阻塞，同一操作重入被识别', () => {
  const tracker = createBusyTracker()
  const removeA = busyKeyFor('remove', 'pump1')
  const removeB = busyKeyFor('remove', 'pump2')
  const transferA = busyKeyFor('transfer', 'pump1')
  const transferB = busyKeyFor('transfer', 'pump2')
  // A 台在删除 → 同一操作重入被识别。
  assert.equal(tracker.start(removeA), true)
  assert.equal(tracker.start(removeA), false)
  // B 台照常删。
  assert.equal(tracker.start(removeB), true)
  // A 台的转移也照常跑（不同语义不互相阻塞）。
  assert.equal(tracker.start(transferA), true)
  assert.equal(tracker.start(transferB), true)
  // 登记新设备也不受设备行操作影响。
  assert.equal(tracker.start(busyKeyFor('add-device')), true)
  // 结束只释放自己的 key。
  assert.equal(tracker.finish(removeA), true)
  assert.equal(tracker.isBusy(removeA), false)
  assert.equal(tracker.isBusy(removeB), true)
  assert.equal(tracker.isBusy(transferA), true)
})

test('真实行为：两个操作的结果提示不会互相擦除', () => {
  const store = createMessageStore()
  store.set(busyKeyFor('transfer', 'pump1'), 'notice', '设备归属已更新为「张三」')
  store.set(busyKeyFor('remove', 'pump2'), 'notice', '已删除 水泵 2')
  assert.equal(store.latest().text, '已删除 水泵 2')
  // 复位其中一个操作的提示位，另一个仍然可见。
  store.clear(busyKeyFor('transfer', 'pump1'))
  assert.equal(store.latest().text, '已删除 水泵 2')
  store.clear(busyKeyFor('remove', 'pump2'))
  assert.equal(store.latest(), null)
})

test('回归断言本身有牙齿：把表格改回全局禁用会被检出', () => {
  const mutated = tableLf.replace(
    ':disabled="isBusy(removeKey(n.id))"',
    ':disabled="busy"',
  )
  assert.notEqual(mutated, tableLf, '变异必须真的改动了源码')
  assert.ok(
    !hasPerKeyDisabled(mutated, 'removeKey(n.id)'),
    '改回全局禁用后按 key 的禁用绑定必须消失',
  )
  assert.ok(
    templateOf(mutated).includes(':disabled="busy"'),
    '变异确实把删除按钮改成了全局禁用',
  )
})

test('回归断言本身有牙齿：把布尔 busy prop 加回来会被检出', () => {
  const mutated = tableLf.replace(
    'busyKeys: { type: Array, default: () => [] },',
    'busy: { type: Boolean, default: false },',
  )
  assert.notEqual(mutated, tableLf, '变异必须真的改动了源码')
  assert.ok(hasSingleBooleanBusyProp(mutated), '布尔 busy prop 必须能被检出')
})

test('回归断言本身有牙齿：恢复全局守卫会被检出', () => {
  const mutated = deviceLf.replace(
    "  const key = busyKeyFor('transfer', role)\n",
    "  if (busy.value) return\n  const key = busyKeyFor('transfer', role)\n",
  )
  assert.notEqual(mutated, deviceLf, '变异必须真的改动了源码')
  assert.ok(hasGlobalGuard(mutated), '全局守卫必须能被检出')
})

test('回归断言本身有牙齿：两个操作共用一个 key 会被检出', () => {
  const mutated = deviceLf.replace(
    "  const key = busyKeyFor('remove', device.role)\n",
    "  const key = busyKeyFor('transfer', device.role)\n",
  )
  assert.notEqual(mutated, deviceLf, '变异必须真的改动了源码')
  assert.ok(
    duplicateActions(scriptOf(mutated)).includes('transfer'),
    '两个操作共用一个 key 前缀时必须报出重复',
  )
})

test('回归断言本身有牙齿：key 丢掉 role 会被检出', () => {
  const mutated = deviceLf.replace(
    "  const key = busyKeyFor('remove', device.role)\n",
    "  const key = busyKeyFor('remove')\n",
  )
  assert.notEqual(mutated, deviceLf, '变异必须真的改动了源码')
  assert.ok(
    !keysCarryRole(mutated).includes('removeDevice'),
    'key 丢掉 role 后必须报出该操作没有按设备细分',
  )
})

test('回归断言本身有牙齿：去掉某个操作的守卫会被检出', () => {
  const mutated = deviceLf.replace(
    "  if (!beginOperation(key, '删除设备')) return\n",
    '',
  )
  assert.notEqual(mutated, deviceLf, '变异必须真的改动了源码')
  assert.ok(
    !guardedOperations(mutated).includes('removeDevice'),
    '去掉守卫后必须报出该操作没有保护',
  )
})

test('回归断言本身有牙齿：进行中文案被抹掉会被检出', () => {
  const mutated = tableLf.replace("'删除中…'", "'删除'")
  assert.notEqual(mutated, tableLf, '变异必须真的改动了源码')
  assert.ok(!mutated.includes('删除中…'), '进行中文案被抹掉后必须被检出')
})

test('回归断言本身有牙齿：提示写回单值会被检出', () => {
  const mutated = deviceLf.replace(
    "setMessage(key, 'notice', text)",
    "notice.value = text",
  )
  assert.notEqual(mutated, deviceLf, '变异必须真的改动了源码')
  assert.ok(
    !mutated.includes("notice.value = ''") && /notice\.value\s*=[^=]/.test(mutated),
    '写回单值提示后必须被检出',
  )
})
