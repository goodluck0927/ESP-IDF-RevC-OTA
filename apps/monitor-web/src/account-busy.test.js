// 第十五轮回归测试：账户安全页"修改密码"与"撤销会话"的"进行中"保护。
//
// 这里断言的是"接线"而不是 helper 本身（helper 的单元测试在 operation-busy.test.js）：
//  * changePassword / revoke 各自登记自己的 key，入口守卫只拦自己的重入；
//    改密码与撤销会话可以并行，撤销会话 A 与撤销会话 B 也可以并行；
//  * 模板里"更新密码"与各会话行的"撤销"按钮有按 key 判断的禁用绑定与进行中文案；
//  * 提示按来源分槽，"密码已更新"与"会话已撤销"不会互相擦除。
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
const accountSource = readFileSync(join(here, 'views', 'AccountView.vue'), 'utf8')
// 源码在 Windows 下是 CRLF，变异测试统一按 LF 处理，避免换行差异导致替换不生效。
const sourceLf = accountSource.replace(/\r\n/g, '\n')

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

// 取出脚本里所有 busyKeyFor('action', ...) 的 action 前缀。
function actionPrefixes(source) {
  const out = []
  const re = /busyKeyFor\(\s*'([^']+)'/g
  let match
  while ((match = re.exec(source))) out.push(match[1])
  return out
}

// 同一个 action 前缀被两个操作使用 → 两个操作共用了一个 key。
function duplicateActions(source) {
  const counts = new Map()
  for (const action of actionPrefixes(source)) {
    counts.set(action, (counts.get(action) || 0) + 1)
  }
  return [...counts.entries()].filter(([, count]) => count > 1).map(([action]) => action)
}

// 全局守卫：不管在跑的是哪个操作，一律拒绝。
function hasGlobalGuard(source) {
  return /if\s*\(\s*busy\.value\s*\)\s*return/.test(source)
}

// 两个操作各自使用的 key 表达式。
const OPERATION_KEYS = [
  ['changePassword', "busyKeyFor('change-password')"],
  ['revoke', "busyKeyFor('revoke-session', item.id)"],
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

// 取出开放标签里含有指定片段的整个 <button>…</button> 元素（模板里按钮是多行写的）。
function buttonElement(source, openTagFragment) {
  const template = templateOf(source)
  let at = template.indexOf('<button')
  while (at !== -1) {
    const tagEnd = template.indexOf('>', at)
    if (tagEnd === -1) return null
    const openTag = template.slice(at, tagEnd + 1)
    if (openTag.includes(openTagFragment)) {
      const close = template.indexOf('</button>', tagEnd)
      if (close !== -1) return template.slice(at, close + '</button>'.length)
    }
    at = template.indexOf('<button', tagEnd)
  }
  return null
}

// 模板里某个 key 表达式是否有按 key 判断的禁用绑定。
function hasDisabledBinding(source, keyExpression) {
  return templateOf(source).includes(`:disabled="isBusy(${keyExpression})"`)
}

// 校验（两次密码不一致 / 长度不足）是否发生在进入"进行中"状态之前。
function validationBeforeBusy(source) {
  const body = functionBody(scriptOf(source), 'changePassword')
  if (!body) return false
  const mismatchAt = body.indexOf('if (newPassword.value !== confirmPassword.value)')
  const lengthAt = body.indexOf('if (newPassword.value.length < 8)')
  const busyAt = body.indexOf('beginOperation(key')
  return mismatchAt !== -1 && lengthAt !== -1 && busyAt !== -1
    && mismatchAt < busyAt && lengthAt < busyAt
}

test('AccountView 使用共享的 operation-busy 模块（方案 B）', () => {
  assert.ok(
    accountSource.includes("from '../operation-busy.js'"),
    '必须引用共享的 operation-busy 模块',
  )
  assert.ok(accountSource.includes('createBusyTracker('), '必须用 createBusyTracker 登记进行中的操作')
  assert.ok(accountSource.includes('createMessageStore('), '必须用 createMessageStore 按来源存放提示')
  assert.ok(accountSource.includes('busyKeyFor('), '必须用 busyKeyFor 生成不冲突的 key')
  assert.ok(accountSource.includes('busyTracker.start(key)'), '入口守卫必须检查自己的 key')
  assert.ok(accountSource.includes('busyTracker.finish(key)'), '结束时必须只移除自己的 key')
})

test('修改密码与撤销会话都有自己的"进行中"守卫', () => {
  assert.deepEqual(
    guardedOperations(accountSource).sort(),
    ['changePassword', 'revoke'],
    'changePassword / revoke 都必须有独立的 busy 守卫',
  )
})

test('两个操作使用的 key 互不相同，撤销会话的 key 带会话 id', () => {
  const prefixes = OPERATION_KEYS.map(([, expression]) => expression.match(/busyKeyFor\('([^']+)'/)[1])
  assert.deepEqual(prefixes, ['change-password', 'revoke-session'])
  assert.equal(new Set(prefixes).size, prefixes.length, '两个操作不能共用同一个 key 前缀')
  assert.ok(
    OPERATION_KEYS[1][1].includes('item.id'),
    "revoke 的 key 必须带上会话 id",
  )
  // 不同会话的撤销 → 不同 key；改密码 → 与撤销互不相同。
  const keys = [
    busyKeyFor('change-password'),
    busyKeyFor('revoke-session', 's1'),
    busyKeyFor('revoke-session', 's2'),
  ]
  assert.equal(new Set(keys).size, keys.length, '不同会话 / 不同操作不能共用同一个 key')
  assert.equal(busyKeyFor('change-password'), 'change-password')
  assert.equal(busyKeyFor('revoke-session', 's1'), 'revoke-session:s1')
})

test('脚本里的操作 key 前缀互不重复', () => {
  assert.deepEqual(
    duplicateActions(scriptOf(accountSource)),
    [],
    '同一个 action 前缀不能被两个操作声明（会共用同一个 key）',
  )
})

test('不再使用全局 busy 或单值 notice / error', () => {
  assert.ok(!hasGlobalGuard(accountSource), '不能再用全局 busy 拦住所有操作')
  assert.ok(!/const\s+busy\s*=\s*ref\(/.test(accountSource), '不能再有全局 busy ref')
  assert.ok(!accountSource.includes("notice.value = ''"), '不能再用单值 notice 复位提示')
  assert.ok(!accountSource.includes("error.value = ''"), '不能再用单值 error 复位提示')
  assert.ok(!/notice\.value\s*=[^=]/.test(accountSource), '不能再用单值 notice 写提示')
  assert.ok(!/error\.value\s*=[^=]/.test(accountSource), '不能再用单值 error 写提示')
  assert.ok(!accountSource.includes('const error = ref('), '不能再有单值 error ref')
  assert.ok(!accountSource.includes('const notice = ref('), '不能再有单值 notice ref')
})

test('模板里两个操作的按钮都有按 key 判断的禁用绑定', () => {
  for (const [, expression] of OPERATION_KEYS) {
    assert.ok(
      hasDisabledBinding(accountSource, expression),
      `模板必须对 ${expression} 有禁用绑定`,
    )
  }
  assert.ok(!templateOf(accountSource).includes(':disabled="busy'), '禁用态不能读全局 busy')
})

test('撤销会话的禁用绑定按会话 id 判定，不连带禁用其它会话行', () => {
  const button = buttonElement(accountSource, '@click="revoke(item)"')
  assert.ok(button, '必须保留会话行的撤销按钮')
  assert.ok(
    button.includes(":disabled=\"isBusy(busyKeyFor('revoke-session', item.id))\""),
    '撤销按钮必须按 revoke-session:<会话 id> 判定禁用',
  )
  assert.ok(!button.includes("busyKeyFor('revoke-session')"), '撤销按钮不能用一个不带 id 的共用 key')
  assert.ok(button.includes('撤销中…'), '撤销按钮必须给出进行中文案')
  // 只判自己的 key → 别的会话行不会被连带禁用。
  assert.ok(
    !button.includes(':disabled="busy'),
    '撤销按钮不能读全局 busy（那会连带禁用其它会话行）',
  )
  assert.ok(
    !button.includes(':disabled="isBusy(busyKeyFor(\'change-password\'))"'),
    '撤销按钮不能被改密码的 key 连带禁用',
  )
  const passwordButton = buttonElement(accountSource, "busyKeyFor('change-password')")
  assert.ok(passwordButton, '必须保留修改密码的提交按钮')
  assert.ok(
    !passwordButton.includes('revoke-session'),
    '修改密码按钮不能被撤销会话的 key 连带禁用',
  )
})

test('按钮进行中文案齐备', () => {
  const passwordButton = buttonElement(accountSource, "busyKeyFor('change-password')")
  const revokeButton = buttonElement(accountSource, '@click="revoke(item)"')
  assert.ok(passwordButton.includes('保存中…'), '修改密码按钮必须给出进行中文案')
  assert.ok(revokeButton.includes('撤销中…'), '撤销会话按钮必须给出进行中文案')
  assert.ok(passwordButton.includes('更新密码'), '修改密码按钮的常态文案不变')
  assert.ok(revokeButton.includes("'撤销'"), '撤销按钮的常态文案不变')
  // 进行中文案只能出现在这两个按钮上，页面其它地方不出现。
  assert.equal((accountSource.match(/保存中…/g) || []).length, 1)
  assert.equal((accountSource.match(/撤销中…/g) || []).length, 1)
})

test('校验失败时不得进入"进行中"状态', () => {
  assert.ok(validationBeforeBusy(accountSource), '两次密码不一致 / 长度不足的校验必须在 beginOperation 之前')
  const body = functionBody(scriptOf(accountSource), 'changePassword')
  assert.ok(body.includes('两次输入的新密码不一致。'), '两次密码不一致的提示文案不变')
  assert.ok(body.includes('新密码至少 8 位。'), '至少 8 位的提示文案不变')
  assert.ok(body.includes("setMessage(key, 'error', '两次输入的新密码不一致。')"), '校验失败写进自己的提示位')
  assert.ok(body.includes("setMessage(key, 'error', '新密码至少 8 位。')"), '长度不足写进自己的提示位')
})

test('重入时给出可读提示，而不是静默失败', () => {
  assert.ok(accountSource.includes('正在执行中'), '同一操作重复触发时必须给出可读提示')
  assert.ok(accountSource.includes('if (!beginOperation(key'), '每个操作入口都必须经过 beginOperation 守卫')
})

test('提示按来源分槽，不会互相擦除', () => {
  assert.ok(accountSource.includes('clearMessage(key)'), '每个操作只复位自己那条提示位')
  assert.ok(accountSource.includes('clearMessage(LOAD_KEY)'), '加载失败提示也有自己的来源')
  assert.ok(accountSource.includes('latestMessage'), '模板要展示按来源分槽后的最新提示')
  assert.ok(accountSource.includes('loadMessage'), '加载失败提示要单独展示')
  // 两条操作结果写进各自的提示位，互不覆盖。
  assert.ok(accountSource.includes("setMessage(key, 'notice', '密码已更新。')"), '密码结果写进自己的提示位')
  assert.ok(accountSource.includes("setMessage(key, 'notice', '会话已撤销。')"), '会话结果写进自己的提示位')
  assert.ok(
    !accountSource.includes("setMessage(LOAD_KEY, 'notice'"),
    '加载提示位不能被写成操作结果',
  )
})

test('API 路径、请求体与确认弹窗不变', () => {
  assert.ok(
    accountSource.includes("await api('me/password', { currentPassword: currentPassword.value, password: newPassword.value })"),
    '修改密码的请求体不变',
  )
  assert.ok(
    accountSource.includes("await api(`me/sessions/${item.id}/revoke`, {})"),
    '撤销会话的请求体不变',
  )
  assert.ok(accountSource.includes("'me/sessions'"), '会话列表接口不变')
  assert.equal(
    (accountSource.match(/window\.confirm\(/g) || []).length,
    1,
    '撤销确认弹窗仍然只有一个',
  )
  assert.ok(
    accountSource.includes('确定撤销${item.current ? \'当前\' : \'\'}会话「${item.name}」吗？'),
    '撤销确认弹窗文案不变',
  )
})

test('撤销当前会话的"请重新登录"提示与 1200ms 跳转行为不变', () => {
  assert.ok(accountSource.includes("setMessage(key, 'notice', '当前会话已撤销，请重新登录。')"), '当前会话提示文案不变')
  assert.ok(
    accountSource.includes('window.setTimeout(() => { window.location.href = window.location.pathname }, 1200)'),
    '1200ms 跳转行为不变',
  )
  assert.ok(
    accountSource.includes('sessions.value = sessions.value.filter(entry => entry.id !== item.id)'),
    '当前会话撤销后从列表移除的行为不变',
  )
  // 跳转之前这一行要保持禁用，不能重复触发多次跳转定时器。
  assert.ok(accountSource.includes('keepLocked'), '当前会话的撤销必须保留锁，直到页面跳走')
  assert.ok(
    /if\s*\(!keepLocked\)\s*endOperation\(key\)/.test(accountSource),
    '只有非当前会话才在结束时释放自己的 key',
  )
})

test('两步验证的既有逻辑不变', () => {
  for (const path of [
    "'me/two-factor'",
    "api('me/two-factor', {}, 'POST')",
    "api('me/two-factor', { code: enableCode.value.trim() }, 'POST')",
    "api('me/two-factor', { cancel: true }, 'DELETE')",
    "api('me/two-factor', { code: disableCode.value.trim() }, 'DELETE')",
  ]) {
    assert.ok(accountSource.includes(path), `必须保留 2FA 接口 ${path}`)
  }
  for (const copy of [
    '请将密钥添加到验证器，再输入动态码完成开通；此时尚未改变登录要求。',
    '两步验证已正式开启，下次登录将要求动态码。请保存本页的恢复码。',
    '已取消本次开通，登录要求未改变。',
    '请先输入一次动态验证码，再关闭两步验证。',
    '两步验证已关闭。',
  ]) {
    assert.ok(accountSource.includes(copy), `必须保留 2FA 文案：${copy}`)
  }
  // 2FA 沿用原有的互斥 busy 守卫，本轮不动它的流程。
  const guarded = ['enableTwoFactor', 'confirmTwoFactor', 'cancelTwoFactorSetup', 'disableTwoFactor']
  for (const fn of guarded) {
    const body = functionBody(scriptOf(accountSource), fn)
    assert.ok(body, `必须保留 ${fn}`)
    assert.ok(body.includes('if (twoFactorBusy.value) return'), `${fn} 必须沿用 twoFactorBusy 守卫`)
    assert.ok(body.includes('twoFactorBusy.value = true'), `${fn} 必须沿用 twoFactorBusy 置位`)
  }
})

test('账户页使用共享侧栏并保留密码、会话和主题控件', () => {
  for (const className of [
    '<WorkspaceTabs v-model="activeTab"',
    'role="tabpanel"',
    'class="panel account-card"',
    'class="system-form"',
    'class="system-field"',
    'class="system-form-actions"',
    'class="system-row account-session-row"',
    'class="system-row-actions"',
    'class="system-danger"',
    'class="m-button primary"',
    'class="m-notice warning"',
    'class="m-notice"',
  ]) {
    assert.ok(accountSource.includes(className), `必须保留样式类名 ${className}`)
  }
  assert.ok(accountSource.includes('@submit.prevent="changePassword"'), '修改密码表单提交方式不变')
  assert.ok(accountSource.includes('@click="revoke(item)"'), '撤销按钮的点击入口不变')
  // 显示偏好保留独立的操作提示。
  assert.ok(accountSource.includes('themeBusy.value'), '主题 busy 逻辑不变')
  assert.ok(accountSource.includes('themeNotice.value'), '主题提示逻辑不变')
  assert.ok(accountSource.includes('themeError.value'), '主题错误提示逻辑不变')
  assert.ok(accountSource.includes('正在保存显示偏好…'), '主题进行中提示文案不变')
})

test('真实行为：同一操作重入被拦下，不同会话与不同操作互不阻塞', () => {
  const tracker = createBusyTracker()
  // 修改密码重入 → 被识别为重入。
  assert.equal(tracker.start(busyKeyFor('change-password')), true)
  assert.equal(tracker.start(busyKeyFor('change-password')), false)
  // 撤销会话与改密码可以并行。
  assert.equal(tracker.start(busyKeyFor('revoke-session', 's1')), true)
  // 撤销另一个会话也可以并行。
  assert.equal(tracker.start(busyKeyFor('revoke-session', 's2')), true)
  // 结束只释放自己的 key。
  assert.equal(tracker.finish(busyKeyFor('revoke-session', 's1')), true)
  assert.equal(tracker.isBusy(busyKeyFor('revoke-session', 's1')), false)
  assert.equal(tracker.isBusy(busyKeyFor('revoke-session', 's2')), true)
  assert.equal(tracker.isBusy(busyKeyFor('change-password')), true)
})

test('真实行为：两条操作结果提示不会互相擦除', () => {
  const store = createMessageStore()
  store.set(busyKeyFor('change-password'), 'notice', '密码已更新。')
  store.set(busyKeyFor('revoke-session', 's1'), 'notice', '会话已撤销。')
  const rows = store.list()
  assert.equal(rows.length, 2, '两条提示都要还在')
  assert.equal(rows[0].text, '密码已更新。', '密码结果不会被会话结果擦掉')
  assert.equal(rows[1].text, '会话已撤销。', '会话结果不会被密码结果擦掉')
})

test('回归断言本身有牙齿：去掉某个操作的守卫会被检出', () => {
  const mutated = sourceLf.replace(
    "  if (!beginOperation(key, '撤销会话')) return\n",
    '',
  )
  assert.notEqual(mutated, sourceLf, '变异必须真的改动了源码')
  assert.ok(
    !guardedOperations(mutated).includes('revoke'),
    '去掉守卫后必须报出该操作没有保护',
  )
})

test('回归断言本身有牙齿：两个操作共用一个 key 会被检出', () => {
  const mutated = sourceLf.replace(
    "  const key = busyKeyFor('revoke-session', item.id)\n",
    "  const key = busyKeyFor('change-password')\n",
  )
  assert.notEqual(mutated, sourceLf, '变异必须真的改动了源码')
  assert.ok(
    duplicateActions(scriptOf(mutated)).includes('change-password'),
    '两个操作共用一个 key 前缀时必须报出重复',
  )
  assert.ok(
    !guardedOperations(mutated).includes('revoke'),
    '共用 key 后撤销操作不再有独立的 key',
  )
})

test('回归断言本身有牙齿：去掉按钮的禁用绑定会被检出', () => {
  const mutated = sourceLf.replace(
    ':disabled="isBusy(busyKeyFor(\'revoke-session\', item.id))"',
    '',
  )
  assert.notEqual(mutated, sourceLf, '变异必须真的改动了源码')
  assert.ok(
    !hasDisabledBinding(mutated, "busyKeyFor('revoke-session', item.id)"),
    '去掉禁用绑定后必须被检出',
  )
})

test('回归断言本身有牙齿：恢复全局守卫会被检出', () => {
  const mutated = sourceLf.replace(
    "  const key = busyKeyFor('change-password')\n",
    "  if (busy.value) return\n  const key = busyKeyFor('change-password')\n",
  )
  assert.notEqual(mutated, sourceLf, '变异必须真的改动了源码')
  assert.ok(hasGlobalGuard(mutated), '全局守卫必须能被检出')
})

test('回归断言本身有牙齿：把校验挪到 beginOperation 之后会被检出', () => {
  const mutated = sourceLf.replace(
    `  if (newPassword.value !== confirmPassword.value) {
    setMessage(key, 'error', '两次输入的新密码不一致。')
    return
  }
`,
    '',
  ).replace(
    "  if (!beginOperation(key, '修改密码')) return\n",
    "  if (!beginOperation(key, '修改密码')) return\n  if (newPassword.value !== confirmPassword.value) {\n    setMessage(key, 'error', '两次输入的新密码不一致。')\n    return\n  }\n",
  )
  assert.notEqual(mutated, sourceLf, '变异必须真的改动了源码')
  assert.ok(!validationBeforeBusy(mutated), '校验跑到 busy 之后必须被检出')
})

test('回归断言本身有牙齿：改回单值提示位会被检出', () => {
  const mutated = sourceLf.replace(
    "setMessage(key, 'notice', '密码已更新。')",
    "notice.value = '密码已更新。'",
  ).replace(
    "setMessage(key, 'notice', '会话已撤销。')",
    "notice.value = '会话已撤销。'",
  )
  assert.notEqual(mutated, sourceLf, '变异必须真的改动了源码')
  assert.ok(
    /notice\.value\s*=[^=]/.test(mutated),
    '改回单值提示位后必须被检出',
  )
})

test('回归断言本身有牙齿：按钮进行中文案被抹掉会被检出', () => {
  const mutated = sourceLf.replace("'撤销中…'", "'撤销'")
  assert.notEqual(mutated, sourceLf, '变异必须真的改动了源码')
  assert.ok(!mutated.includes('撤销中…'), '进行中文案被抹掉后必须被检出')
})
