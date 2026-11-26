// 第十三轮回归测试：用户管理页三个破坏性操作的"进行中"保护。
//
// 这里断言的是"接线"而不是 helper 本身（helper 的单元测试在 operation-busy.test.js）：
//  * toggleActive / remove / resetPassword 三个函数各自登记自己的 key，
//    入口守卫只拦自己的重入，不同用户、不同语义互不阻塞；
//  * 模板里这三个操作的按钮（含行内"确认重置"）有按 key 判断的禁用绑定与进行中文案；
//  * 提示按来源分槽，删除成功后紧随其后的加载失败不会盖掉"用户已删除"。
//
// 断言必须"真的有牙齿"：文件末尾的变异测试会故意把源码改回无保护 / 共享 key /
// 单值提示，再确认上面的检查函数确实会把问题报出来。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { busyKeyFor, createBusyTracker, createMessageStore } from './operation-busy.js'

const here = dirname(fileURLToPath(import.meta.url))
const userManagementSource = readFileSync(join(here, 'views', 'UserManagement.vue'), 'utf8')
// 源码在 Windows 下是 CRLF，变异测试统一按 LF 处理，避免换行差异导致替换不生效。
const sourceLf = userManagementSource.replace(/\r\n/g, '\n')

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

// 取出脚本里所有 "const key = busyKeyFor('action', ...)" 声明的 action 前缀。
// 只看操作入口自己声明的那一个 key：同一个操作在按钮文案辅助函数里重复出现
// 前缀是正常的，但两个不同操作声明同一个前缀就说明它们共用了一个 key。
function declaredKeyPrefixes(source) {
  const out = []
  const re = /const\s+key\s*=\s*busyKeyFor\(\s*'([^']+)'/g
  let match
  while ((match = re.exec(source))) out.push(match[1])
  return out
}

// 同一个 action 前缀被两个操作声明 → 两个操作共用了一个 key。
function duplicateActions(source) {
  const counts = new Map()
  for (const action of declaredKeyPrefixes(source)) {
    counts.set(action, (counts.get(action) || 0) + 1)
  }
  return [...counts.entries()].filter(([, count]) => count > 1).map(([action]) => action)
}

// 全局守卫：不管在跑的是哪个操作，一律拒绝。
function hasGlobalGuard(source) {
  return /if\s*\(\s*busy\.value\s*\)\s*return/.test(source)
}

// 三个破坏性操作各自的 key 表达式。
const OPERATION_KEYS = [
  ['toggleActive', "busyKeyFor('toggle-active', user.id)"],
  ['remove', "busyKeyFor('remove-user', user.id)"],
  ['resetPassword', "busyKeyFor('reset-password', user.id)"],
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

// 模板里某个操作的按钮是否有按 key 判断的禁用绑定。
function hasDisabledBinding(source, keyExpression) {
  return templateOf(source).includes(`:disabled="isBusy(${keyExpression})"`)
}

// 加载失败是否写进自己的提示位（而不是操作结果那条）。
function loadFailureHasOwnSlot(source) {
  const body = functionBody(scriptOf(source), 'load')
  if (!body) return false
  return body.includes('setMessage(LOAD_KEY') && body.includes('clearMessage(LOAD_KEY)')
}

// 删除结果是否先落位、再刷新（刷新失败不会盖掉"用户已删除"）。
function deleteResultLandsBeforeReload(source) {
  const body = functionBody(scriptOf(source), 'remove')
  if (!body) return false
  const resultAt = body.indexOf("setMessage(key, 'notice', '用户已删除')")
  const reloadAt = body.indexOf('await load()')
  return resultAt !== -1 && reloadAt !== -1 && resultAt < reloadAt
}

test('UserManagement 使用共享的 operation-busy 模块（方案 B）', () => {
  assert.ok(
    userManagementSource.includes("from '../operation-busy.js'"),
    '必须引用共享的 operation-busy 模块',
  )
  assert.ok(userManagementSource.includes('createBusyTracker('), '必须用 createBusyTracker 登记进行中的操作')
  assert.ok(userManagementSource.includes('createMessageStore('), '必须用 createMessageStore 按来源存放提示')
  assert.ok(userManagementSource.includes('busyKeyFor('), '必须用 busyKeyFor 生成不冲突的 key')
  assert.ok(userManagementSource.includes('busyTracker.start(key)'), '入口守卫必须检查自己的 key')
  assert.ok(userManagementSource.includes('busyTracker.finish(key)'), '结束时必须只移除自己的 key')
})

test('三个破坏性操作都有自己的"进行中"守卫', () => {
  assert.deepEqual(
    guardedOperations(userManagementSource).sort(),
    ['remove', 'resetPassword', 'toggleActive'],
    'toggleActive / remove / resetPassword 都必须有独立的 busy 守卫',
  )
})

test('三个操作使用的 key 互不相同，且都带用户 id', () => {
  const prefixes = OPERATION_KEYS.map(([, expression]) => expression.match(/busyKeyFor\('([^']+)'/)[1])
  assert.deepEqual(prefixes, ['toggle-active', 'remove-user', 'reset-password'])
  assert.equal(new Set(prefixes).size, prefixes.length, '三个操作不能共用同一个 key 前缀')
  for (const [, expression] of OPERATION_KEYS) {
    assert.ok(expression.includes('user.id'), `${expression} 必须带上用户 id`)
  }
  // 不同用户的同一操作 → 不同 key；同一用户的不同操作 → 也不同 key。
  const keys = [
    busyKeyFor('toggle-active', 'u1'),
    busyKeyFor('remove-user', 'u1'),
    busyKeyFor('reset-password', 'u1'),
    busyKeyFor('toggle-active', 'u2'),
  ]
  assert.equal(new Set(keys).size, keys.length, '不同用户 / 不同操作不能共用同一个 key')
})

test('视图内各操作声明的 key 前缀互不重复', () => {
  assert.deepEqual(
    duplicateActions(scriptOf(userManagementSource)),
    [],
    '同一个 action 前缀不能被两个操作声明（会共用同一个 key）',
  )
})

test('不再使用全局 busy 或单值 notice / error', () => {
  assert.ok(!hasGlobalGuard(userManagementSource), '不能再用全局 busy 拦住所有操作')
  assert.ok(!/const\s+busy\s*=\s*ref\(/.test(userManagementSource), '不能再有全局 busy ref')
  assert.ok(!userManagementSource.includes("notice.value = ''"), '不能再用单值 notice 复位提示')
  assert.ok(!userManagementSource.includes("error.value = ''"), '不能再用单值 error 复位提示')
  assert.ok(!/notice\.value\s*=[^=]/.test(userManagementSource), '不能再用单值 notice 写提示')
  assert.ok(!/error\.value\s*=[^=]/.test(userManagementSource), '不能再用单值 error 写提示')
  assert.ok(!userManagementSource.includes('const error = ref('), '不能再有单值 error ref')
  assert.ok(!userManagementSource.includes('const notice = ref('), '不能再有单值 notice ref')
})

test('模板里三个操作的按钮都有按 key 判断的禁用绑定', () => {
  for (const [, expression] of OPERATION_KEYS) {
    assert.ok(
      hasDisabledBinding(userManagementSource, expression),
      `模板必须对 ${expression} 有禁用绑定`,
    )
  }
  assert.ok(!templateOf(userManagementSource).includes(':disabled="busy'), '禁用态不能读全局 busy')
})

test('行内"确认重置"按钮同样纳入保护', () => {
  const template = templateOf(userManagementSource)
  const inline = template.split('\n').find(line => line.includes('class="m-button small primary"'))
  assert.ok(inline, '必须保留行内确认重置按钮')
  assert.ok(
    inline.includes(":disabled=\"isBusy(busyKeyFor('reset-password', user.id))\""),
    '行内确认重置按钮必须按 reset-password key 禁用',
  )
  assert.ok(inline.includes('重置中…'), '行内确认重置按钮必须给出进行中文案')
})

test('按钮进行中文案齐备，且不扩大到同一行的其它按钮', () => {
  for (const copy of ['启用中…', '停用中…', '删除中…', '重置中…']) {
    assert.ok(userManagementSource.includes(copy), `按钮必须有进行中文案 ${copy}`)
  }
  const template = templateOf(userManagementSource)
  // "编辑"按钮不属于三个破坏性操作，不应被别的操作连带禁用。
  const editLine = template.split('\n').find(line => line.includes('@click="edit(user)"'))
  assert.ok(editLine, '必须保留编辑按钮')
  assert.ok(!editLine.includes(':disabled'), '编辑按钮不应被破坏性操作连带禁用')
})

test('重入时给出可读提示，而不是静默失败', () => {
  assert.ok(userManagementSource.includes('正在执行中'), '同一操作重复触发时必须给出可读提示')
  assert.ok(userManagementSource.includes('if (!beginOperation(key'), '每个操作入口都必须经过 beginOperation 守卫')
})

test('提示按来源分槽，不会被后续操作复位擦掉', () => {
  assert.ok(userManagementSource.includes('clearMessage(key)'), '每个操作只复位自己那条提示位')
  assert.ok(userManagementSource.includes('clearMessage(LOAD_KEY)'), '加载失败提示也有自己的来源')
  assert.ok(userManagementSource.includes('latestMessage'), '模板要展示按来源分槽后的最新提示')
  assert.ok(userManagementSource.includes('loadMessage'), '加载失败提示要单独展示')
})

test('删除成功的结果不会被紧随其后的加载失败盖掉', () => {
  assert.ok(loadFailureHasOwnSlot(userManagementSource), '加载失败必须写进自己的提示位')
  assert.ok(deleteResultLandsBeforeReload(userManagementSource), '删除结果必须先落位再刷新')
  const remove = functionBody(scriptOf(userManagementSource), 'remove')
  assert.ok(remove.includes("setMessage(key, 'notice', '用户已删除')"), '删除结果必须写在操作自己的提示位')
  assert.ok(
    !userManagementSource.includes("setMessage(LOAD_KEY, 'notice'"),
    '加载提示位不能被写成操作结果',
  )
})

test('删除时保留设备策略契约，并检查权限与接收账户', () => {
  const remove = functionBody(scriptOf(userManagementSource), 'remove')
  assert.ok(remove.includes('const count = deviceCounts.value[user.id] || 0'), '设备数统计不变')
  assert.ok(remove.includes("const handling = count > 0 && canSetHandling.value ? deviceHandling.value : 'unassign'"), '没有设备或缺少策略权限时只能解除归属')
  assert.ok(remove.includes('!target || target.id === user.id'), '移交目标必须存在且不同于待删除账户')
  assert.ok(remove.includes('const body = count > 0 ? { deviceHandling: handling } : {}'), '请求体不变')
  assert.ok(remove.includes('if (handling === \'transfer\') body.transferTo = target.id'), '移交目标不变')
})

test('重置密码的校验、确认文案与两个入口不变', () => {
  const reset = functionBody(scriptOf(userManagementSource), 'resetPassword')
  assert.ok(reset.includes('if (resetDraft.value.password.length < 8)'), '至少 8 位的校验不变')
  assert.ok(reset.includes('新密码至少 8 位。'), '校验文案不变')
  assert.ok(
    reset.includes('确定重置「${user.name}」的密码吗？该用户需在下次登录后立即修改密码。'),
    '确认弹窗文案不变',
  )
  assert.ok(
    reset.includes("if (resetDraft.value.id !== user.id)"),
    '第一次点击只展开行内输入框的流程不变',
  )
  assert.ok(reset.includes('if (resetDraft.value.id === user.id) await cancelPassword()'), '重置结束时只清空当前用户的密码草稿')
})

test('API 路径、请求体与服务端契约不变', () => {
  for (const path of [
    "'users'",
    '`users/${user.id}`',
    '`users/${user.id}/password`',
  ]) {
    assert.ok(userManagementSource.includes(path), `必须保留 API 路径 ${path}`)
  }
  assert.ok(userManagementSource.includes("'PATCH'"), '停用/启用仍然是 PATCH')
  assert.ok(userManagementSource.includes("'DELETE'"), '删除仍然是 DELETE')
  assert.ok(
    userManagementSource.includes("await api(`users/${user.id}/password`, { password: resetDraft.value.password })"),
    '重置密码的请求体不变',
  )
  assert.equal(
    (userManagementSource.match(/window\.confirm\(/g) || []).length,
    3,
    '停用/删除/重置三个确认弹窗都要保留',
  )
  assert.ok(userManagementSource.includes('确定删除用户'), '删除前的确认弹窗文案不变')
  assert.ok(userManagementSource.includes('确定重置'), '重置前的确认弹窗文案不变')
})

test('保留权限守卫和目录、表单操作入口', () => {
  for (const guard of [
    "can(session, 'user:update')",
    "can(session, 'user:delete')",
    'user.manageable',
  ]) {
    assert.ok(userManagementSource.includes(guard), `必须保留权限判断 ${guard}`)
  }
  for (const className of [
    'class="user-directory-list"',
    'class="system-row-actions"',
    'class="system-link"',
    'class="system-danger"',
    'class="system-reset"',
    'class="m-button small primary"',
    'class="m-button primary"',
    'class="system-form user-form"',
  ]) {
    assert.ok(userManagementSource.includes(className), `必须包含入口 ${className}`)
  }
  assert.ok(userManagementSource.includes(':disabled="saving || !canSave"'), '表单保存按钮的保护不变')
  assert.ok(userManagementSource.includes('保存中…'), '表单保存按钮的进行中文案不变')
})

test('真实行为：同一操作重入被拦下，不同用户与不同操作互不阻塞', () => {
  const tracker = createBusyTracker()
  // 同一用户同一操作重入 → 被识别为重入。
  assert.equal(tracker.start(busyKeyFor('remove-user', 'u1')), true)
  assert.equal(tracker.start(busyKeyFor('remove-user', 'u1')), false)
  // 同一用户的其它操作 → 允许并行。
  assert.equal(tracker.start(busyKeyFor('toggle-active', 'u1')), true)
  assert.equal(tracker.start(busyKeyFor('reset-password', 'u1')), true)
  // 其它用户的同一操作 → 允许并行。
  assert.equal(tracker.start(busyKeyFor('remove-user', 'u2')), true)
  // 结束只释放自己的 key。
  assert.equal(tracker.finish(busyKeyFor('remove-user', 'u1')), true)
  assert.equal(tracker.isBusy(busyKeyFor('remove-user', 'u1')), false)
  assert.equal(tracker.isBusy(busyKeyFor('remove-user', 'u2')), true)
  assert.equal(tracker.isBusy(busyKeyFor('toggle-active', 'u1')), true)
})

test('真实行为：删除结果不会被随后的加载失败覆盖', () => {
  const store = createMessageStore()
  // 删除成功先写进操作自己的提示位。
  store.set(busyKeyFor('remove-user', 'u1'), 'notice', '用户已删除')
  // 随后的加载失败写进加载自己的提示位。
  store.set('load', 'error', '加载失败')
  const rows = store.list()
  const latest = rows.filter(row => row.source !== 'load').pop()
  assert.equal(latest.text, '用户已删除', '删除结果必须仍然可见')
  assert.equal(rows.find(row => row.source === 'load').text, '加载失败', '加载失败也要能被看到')
})

test('回归断言本身有牙齿：去掉某个操作的守卫会被检出', () => {
  const mutated = sourceLf.replace(
    "  if (!beginOperation(key, '删除用户')) return\n",
    '',
  )
  assert.notEqual(mutated, sourceLf, '变异必须真的改动了源码')
  assert.ok(
    !guardedOperations(mutated).includes('remove'),
    '去掉守卫后必须报出该操作没有保护',
  )
})

test('回归断言本身有牙齿：两个操作共用一个 key 会被检出', () => {
  const mutated = sourceLf.replace(
    "  const key = busyKeyFor('remove-user', user.id)\n",
    "  const key = busyKeyFor('toggle-active', user.id)\n",
  )
  assert.notEqual(mutated, sourceLf, '变异必须真的改动了源码')
  assert.ok(
    duplicateActions(scriptOf(mutated)).includes('toggle-active'),
    '两个操作共用一个 key 前缀时必须报出重复',
  )
  assert.ok(
    !guardedOperations(mutated).includes('remove'),
    '共用 key 后删除操作不再有独立的 key',
  )
})

test('回归断言本身有牙齿：去掉按钮的禁用绑定会被检出', () => {
  const mutated = sourceLf.replace(
    ':disabled="isBusy(busyKeyFor(\'remove-user\', user.id))"',
    '',
  )
  assert.notEqual(mutated, sourceLf, '变异必须真的改动了源码')
  assert.ok(
    !hasDisabledBinding(mutated, "busyKeyFor('remove-user', user.id)"),
    '去掉禁用绑定后必须被检出',
  )
})

test('回归断言本身有牙齿：恢复全局守卫会被检出', () => {
  const mutated = sourceLf.replace(
    "  const key = busyKeyFor('toggle-active', user.id)\n",
    "  if (busy.value) return\n  const key = busyKeyFor('toggle-active', user.id)\n",
  )
  assert.notEqual(mutated, sourceLf, '变异必须真的改动了源码')
  assert.ok(hasGlobalGuard(mutated), '全局守卫必须能被检出')
})

test('回归断言本身有牙齿：加载失败写回单值提示位会被检出', () => {
  const mutated = sourceLf.replace(
    "setMessage(LOAD_KEY, 'error', e.message)",
    "setMessage(key, 'error', e.message)",
  )
  assert.notEqual(mutated, sourceLf, '变异必须真的改动了源码')
  assert.ok(!loadFailureHasOwnSlot(mutated), '加载失败不再有独立提示位时必须被检出')
})

test('回归断言本身有牙齿：按钮进行中文案被抹掉会被检出', () => {
  const mutated = sourceLf.replace("'删除中…'", "'删除'")
  assert.notEqual(mutated, sourceLf, '变异必须真的改动了源码')
  assert.ok(!mutated.includes('删除中…'), '进行中文案被抹掉后必须被检出')
})
