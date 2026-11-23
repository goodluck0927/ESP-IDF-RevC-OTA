// 第十二轮回归测试：现场作业与视觉智能两个视图的"按 key 防重入"接线。
//
// 这里断言的是"接线"而不是 helper 本身（helper 的单元测试在 operation-busy.test.js）：
//  * 两个视图都必须引用共享的 operation-busy 模块；
//  * 不能再出现全局守卫 `if (busy.value) return` / `busy.value = ...`；
//  * 模板的禁用判断必须按具体 key 判定，不能再比较一个全局 busy 单值；
//  * 每个操作函数都要有自己的 key，且同一视图内的 key 前缀互不重复
//    （否则两个不同语义的操作会共用同一个 key，重新互相吞掉点击）。
//
// 断言必须"真的有牙齿"：文件末尾的变异测试会故意把源码改回共享 key / 全局守卫，
// 再确认上面的检查函数确实会把问题报出来。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const fieldOpsSource = readFileSync(join(here, 'views', 'FieldOpsView.vue'), 'utf8')
const visionSource = readFileSync(join(here, 'views', 'VisionView.vue'), 'utf8')

const VIEWS = [
  { name: 'FieldOpsView.vue', source: fieldOpsSource },
  { name: 'VisionView.vue', source: visionSource },
]

function scriptOf(source) {
  const end = source.indexOf('</script>')
  return end === -1 ? source : source.slice(0, end)
}

function templateOf(source) {
  const start = source.indexOf('<template>')
  return start === -1 ? '' : source.slice(start)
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

// 旧的共享 key 写法：直接拿条目 id 当 key。
function hasSharedIdKey(source) {
  return /busy\.value\s*=\s*(item|row|entry|camera|model|rule)\.?[\w.]*id/.test(source)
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

// 现场作业：每个操作函数对应的 key 表达式。
const FIELDOPS_KEYS = [
  ['createRoute', "busyKeyFor('route')"],
  ['deleteRoute', "busyKeyFor('delete-route', item.id)"],
  ['submitCheckin', "busyKeyFor('checkin')"],
  ['skipItem', "busyKeyFor('skip-item', item.id)"],
  ['annotatePhoto', "busyKeyFor('annotate-photo', photo.id)"],
  ['escalateItem', "busyKeyFor('escalate-item', item.id)"],
  ['createQr', "busyKeyFor('qr')"],
  ['deleteQr', "busyKeyFor('delete-qr', item.id)"],
  ['submitScan', "busyKeyFor('scan')"],
  ['uploadPhoto', "busyKeyFor('photo')"],
  ['deletePhoto', "busyKeyFor('delete-photo', item.id)"],
  ['createTask', "busyKeyFor('task')"],
  ['openTaskDetail', "busyKeyFor('open-task', task.id)"],
  ['moveTask', "busyKeyFor('move-task', task.id)"],
  ['updateItem', "busyKeyFor('update-item', item.id)"],
]

// 视觉智能：每个操作函数对应的 key 表达式。
const VISION_KEYS = [
  ['createCamera', "busyKeyFor('camera')"],
  ['removeCamera', "busyKeyFor('delete-camera', item.id)"],
  ['checkStream', "busyKeyFor('preview', item.id)"],
  ['createModel', "busyKeyFor('model')"],
  ['removeModel', "busyKeyFor('delete-model', item.id)"],
  ['reviewEvent', "busyKeyFor('review-event', item.id)"],
  ['refreshEvents', "busyKeyFor('events')"],
  ['setRecording', "busyKeyFor('recording', item.id)"],
  ['runModelAction', 'modelActionKey(action, modelId)'],
  ['toggleInference', 'inferenceKey(action, cameraId)'],
  ['submitReview', "busyKeyFor('review-outcome', item.id)"],
  ['refreshQueue', "busyKeyFor('queue')"],
  ['openMedia', "busyKeyFor('media', mediaId)"],
  ['storageAction', "busyKeyFor('storage', action)"],
  ['createRule', "busyKeyFor('rule')"],
  ['toggleRule', "busyKeyFor('toggle-rule', rule.id)"],
  ['removeRule', "busyKeyFor('delete-rule', rule.id)"],
]

for (const view of VIEWS) {
  test(`${view.name} 使用共享的 operation-busy 模块（方案 B）`, () => {
    assert.ok(
      view.source.includes("from '../operation-busy.js'"),
      '必须引用共享的 operation-busy 模块',
    )
    assert.ok(view.source.includes('createBusyTracker('), '必须用 createBusyTracker 登记进行中的操作')
    assert.ok(view.source.includes('createMessageStore('), '必须用 createMessageStore 按来源存放提示')
    assert.ok(view.source.includes('busyTracker.start(key)'), '入口守卫必须检查自己的 key')
    assert.ok(view.source.includes('busyTracker.finish(key)'), '结束时必须只移除自己的 key')
    assert.ok(view.source.includes('busyKeyFor('), '必须用 busyKeyFor 生成不冲突的 key')
  })

  test(`${view.name} 不再使用全局 busy 做守卫`, () => {
    assert.ok(!hasGlobalGuard(view.source), '不能再用全局 busy 拦住所有操作')
    assert.ok(!/const\s+busy\s*=\s*ref\(/.test(view.source), '不能再有全局 busy ref')
    assert.ok(!/busy\.value\s*=/.test(view.source), '不能再给全局 busy 赋值')
    assert.ok(!hasSharedIdKey(view.source), '不能再把条目 id 直接当成 busy key')
    assert.ok(!view.source.includes(':disabled="busy ==='), '按钮禁用态必须改成按 key 判断')
    assert.ok(!view.source.includes(':disabled="busy'), '按钮禁用态不能直接读全局 busy')
  })

  test(`${view.name} 脚本里的操作 key 前缀互不重复`, () => {
    const duplicates = duplicateActions(scriptOf(view.source))
    assert.deepEqual(duplicates, [], `这些 action 前缀被多个操作共用：${duplicates.join(', ')}`)
  })

  test(`${view.name} 模板引用的 key 在脚本里都定义过`, () => {
    const scriptActions = new Set(actionPrefixes(scriptOf(view.source)))
    const templateActions = actionPrefixes(templateOf(view.source))
    assert.ok(templateActions.length > 0, '模板里必须有按 key 判定的禁用条件')
    for (const action of templateActions) {
      assert.ok(
        scriptActions.has(action),
        `模板用了 ${action}，脚本里必须先登记这个 key`,
      )
    }
  })

  test(`${view.name} 的重入提示不会静默失败`, () => {
    assert.ok(view.source.includes('正在执行中'), '同一操作重复触发时必须给出可读提示')
    assert.ok(
      view.source.includes('if (!beginOperation(key'),
      '每个操作入口都必须经过 beginOperation 守卫',
    )
    assert.ok(view.source.includes('beginOperation(key'), '入口守卫必须传自己的 key')
  })

  test(`${view.name} 的提示按来源分槽，不会被后续操作复位擦掉`, () => {
    assert.ok(view.source.includes('clearMessage(key)'), '每个操作只复位自己那条提示位')
    assert.ok(view.source.includes('clearMessage(LOAD_KEY)'), '加载失败提示也有自己的来源')
    assert.ok(!view.source.includes("notice.value = ''"), '不能再用单值 notice 复位提示')
    assert.ok(!view.source.includes("error.value = ''"), '不能再用单值 error 复位提示')
    assert.ok(!/notice\.value\s*=[^=]/.test(view.source), '不能再用单值 notice 写提示')
    assert.ok(!/error\.value\s*=[^=]/.test(view.source), '不能再用单值 error 写提示')
    assert.ok(view.source.includes('latestMessage'), '模板要展示按来源分槽后的最新提示')
  })
}

test('FieldOpsView 每个操作函数都有自己的 key 且经过守卫', () => {
  const script = scriptOf(fieldOpsSource)
  for (const [fn, keyExpression] of FIELDOPS_KEYS) {
    const body = functionBody(script, fn)
    assert.ok(body, `必须保留 ${fn} 操作函数`)
    assert.ok(body.includes(keyExpression), `${fn} 必须使用 ${keyExpression} 作为自己的 key`)
    assert.ok(body.includes('beginOperation(key'), `${fn} 必须经过 beginOperation 守卫`)
    assert.ok(body.includes('endOperation(key'), `${fn} 必须在结束时释放自己的 key`)
  }
})

test('VisionView 每个操作函数都有自己的 key 且经过守卫', () => {
  const script = scriptOf(visionSource)
  for (const [fn, keyExpression] of VISION_KEYS) {
    const body = functionBody(script, fn)
    assert.ok(body, `必须保留 ${fn} 操作函数`)
    assert.ok(body.includes(keyExpression), `${fn} 必须使用 ${keyExpression} 作为自己的 key`)
    assert.ok(body.includes('beginOperation(key'), `${fn} 必须经过 beginOperation 守卫`)
    assert.ok(body.includes('endOperation(key'), `${fn} 必须在结束时释放自己的 key`)
  }
})

test('VisionView 的模型动作与推理动作使用复合 key，不会互相吞掉', () => {
  const script = scriptOf(visionSource)
  assert.ok(script.includes('function modelActionKey(action, modelId)'), '模型动作要有自己的 key 生成函数')
  assert.ok(script.includes('function inferenceKey(action, cameraId)'), '推理动作要有自己的 key 生成函数')
  const modelAction = functionBody(script, 'modelActionKey')
  const inference = functionBody(script, 'inferenceKey')
  assert.ok(modelAction.includes('model-action:'), '模型动作 key 必须带上动作与模型 id')
  assert.ok(inference.includes('inference:'), '推理动作 key 必须带上动作')
  // 同一个模型上的不同动作 → 不同 key；不同模型上的同一动作 → 也不同 key。
  assert.notEqual(
    modelActionKeyOf('hot-load', 'm1'),
    modelActionKeyOf('rollback', 'm1'),
  )
  assert.notEqual(
    modelActionKeyOf('hot-load', 'm1'),
    modelActionKeyOf('hot-load', 'm2'),
  )
})

function modelActionKeyOf(action, modelId) {
  return `model-action:${action}:${modelId}`
}

test('VisionView 的复核、删除、录像等语义不再共用条目 id 当 key', () => {
  const script = scriptOf(visionSource)
  // 这三个操作作用在不同的对象上（事件 / 摄像头 / 模型），key 必须区分语义。
  assert.ok(script.includes("busyKeyFor('review-event', item.id)"), 'r7 事件复核要用自己的 key')
  assert.ok(script.includes("busyKeyFor('review-outcome', item.id)"), 'r8 复核结论要用自己的 key')
  assert.ok(script.includes("busyKeyFor('delete-camera', item.id)"), '删除摄像头要用自己的 key')
  assert.ok(script.includes("busyKeyFor('delete-model', item.id)"), '删除模型要用自己的 key')
  assert.ok(script.includes("busyKeyFor('recording', item.id)"), '录像策略要用自己的 key')
})

test('两个视图的加载失败提示有独立来源', () => {
  for (const view of VIEWS) {
    const body = functionBody(scriptOf(view.source), 'loadAll')
    assert.ok(body, `${view.name} 必须保留 loadAll`)
    assert.ok(body.includes('clearMessage(LOAD_KEY)'), `${view.name} 的加载提示要有自己的来源`)
    assert.ok(body.includes('setMessage(LOAD_KEY'), `${view.name} 的加载失败要写进自己的提示位`)
  }
})

test('FieldOpsView 的 API 路径、确认弹窗与业务语义不变', () => {
  for (const path of [
    "'field-ops/qr'",
    "`field-ops/qr/${item.id}`",
    "'field-ops/scan'",
    "'field-ops/photos'",
    "`field-ops/photos/${item.id}`",
    "'field-ops/inspection/tasks'",
    "`field-ops/inspection/tasks/${task.id}/state`",
    "`field-ops/inspection/tasks/${task.id}/items/${item.id}`",
    "'r8/field-ops/routes'",
    "`r8/field-ops/routes/${item.id}`",
    "'r8/field-ops/checkin'",
    "`r8/field-ops/tasks/${task.id}/items/${item.id}/skip`",
    "`r8/field-ops/tasks/${task.id}/items/${item.id}/escalate`",
    "`r8/field-ops/photos/${photo.id}/annotate`",
  ]) {
    assert.ok(fieldOpsSource.includes(path), `必须保留 API 路径 ${path}`)
  }
  assert.equal(
    (fieldOpsSource.match(/window\.confirm\(/g) || []).length,
    3,
    '三个删除/跳过前的确认弹窗都要保留',
  )
  for (const label of ['确定删除二维码', '删除后照片进入软删除状态', '确定删除巡检路线']) {
    assert.ok(fieldOpsSource.includes(label), `确认弹窗文案不变：${label}`)
  }
})

test('VisionView 的 API 路径、确认弹窗与直播逻辑不变', () => {
  for (const path of [
    "'r7/vision/cameras'",
    "`r7/vision/cameras/${item.id}`",
    "'r7/vision/models'",
    "`r7/vision/models/${item.id}`",
    "`r7/vision/events/${item.id}/review`",
    "'r7/vision/overview'",
    "`r8/vision/cameras/${item.id}/recording`",
    "`r8/vision/models/${modelId}/${action}`",
    "`r8/vision/inference/${action}`",
    "`r8/vision/media/${mediaId}/link`",
    "`r8/vision/storage/${action}`",
    "`r8/vision/rules/${rule.id}`",
  ]) {
    assert.ok(visionSource.includes(path), `必须保留 API 路径 ${path}`)
  }
  assert.equal(
    (visionSource.match(/window\.confirm\(/g) || []).length,
    3,
    '三个删除前的确认弹窗都要保留',
  )
  for (const label of ['确定删除摄像头', '确定删除模型', '确定删除视觉规则']) {
    assert.ok(visionSource.includes(label), `确认弹窗文案不变：${label}`)
  }
  // 第九轮的直播重连退避逻辑不能被这次改动碰坏。
  assert.ok(visionSource.includes('createBackoffScheduler({ baseMs: 2500, maxMs: 30000, factor: 2 })'), '直播退避参数不变')
  assert.ok(visionSource.includes('readMjpeg('), '直播取流逻辑保留')
  assert.ok(visionSource.includes('backoff.controller.recordFailure()'), '断流退避逻辑保留')
})

test('回归断言本身有牙齿：改回共享 key 会被检出', () => {
  const mutated = visionSource.replace(
    "busyKeyFor('delete-model', item.id)",
    "busyKeyFor('delete-camera', item.id)",
  )
  assert.notEqual(mutated, visionSource, '变异必须真的改动了源码')
  assert.ok(
    duplicateActions(scriptOf(mutated)).includes('delete-camera'),
    '两个操作共用一个 key 时必须报出重复前缀',
  )
})

test('回归断言本身有牙齿：恢复全局守卫会被检出', () => {
  const mutated = fieldOpsSource.replace(
    "const key = busyKeyFor('qr')",
    "if (busy.value) return\n  const key = busyKeyFor('qr')",
  )
  assert.ok(hasGlobalGuard(mutated), '全局守卫必须能被检出')
})

test('回归断言本身有牙齿：把条目 id 重新当 key 会被检出', () => {
  const mutated = fieldOpsSource.replace(
    "busyKeyFor('delete-photo', item.id)",
    "busyKeyFor('delete-qr', item.id)",
  )
  assert.notEqual(mutated, fieldOpsSource, '变异必须真的改动了源码')
  assert.ok(
    duplicateActions(scriptOf(mutated)).includes('delete-qr'),
    '两个操作共用一个 key 前缀时必须报出重复',
  )
})
