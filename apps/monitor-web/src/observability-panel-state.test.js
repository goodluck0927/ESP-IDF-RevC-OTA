import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRenderer } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'

import {
  createLoadCoordinator,
  loadFailureMessage,
  readableError,
} from './observability-panel-state.js'
import { api, ApiError } from './stores/session.js'
import { network } from './offline.js'

const panelUrl = new URL('./components/maturity/ObservabilityPanel.vue', import.meta.url)
const panelSource = readFileSync(panelUrl, 'utf8').replace(/\r\n/g, '\n')

function extractSection(source, openTag, closeTag) {
  const start = source.indexOf(openTag)
  const end = source.indexOf(closeTag, start)
  assert.ok(start >= 0 && end > start, `源码缺少 ${openTag} 区段`)
  return source.slice(start, end)
}

/** 按花括号配对截取完整函数体，供顺序与内容断言使用。 */
function extractFunction(source, signature) {
  const start = source.indexOf(signature)
  assert.ok(start >= 0, `源码缺少 ${signature}`)
  const openBrace = source.indexOf('{', start + signature.length)
  assert.ok(openBrace > 0, `${signature} 缺少函数体`)
  let depth = 0
  for (let index = openBrace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, index + 1)
    }
  }
  assert.fail(`${signature} 花括号不配对`)
}

/**
 * 面板源码级回归检查：任何一处退化回共享 busy、跨操作禁用、
 * 无守卫重入、旧响应写回或卸载不中止，都在这里失败。
 */
function checkPanel(rawSource) {
  const source = rawSource.replace(/\r\n/g, '\n')
  const script = extractSection(source, '<script setup>', '</script>')
  const template = extractSection(source, '<template>', '</template>')

  // 1. 两个操作各自独立持有进行中状态，禁止回归到共享标量 busy。
  assert.equal(/const\s+busy\s*=\s*ref\(/.test(script), false, '不得回归到共享 const busy = ref(...) 标量')
  assert.equal(/busy\.value\s*=/.test(script), false, '不得出现 busy.value = ... 写共享状态')
  assert.equal(template.includes(':disabled="busy ==='), false, '模板不得再引用共享 busy 标量禁用按钮')
  assert.ok(script.includes('const drillBusy = ref(false)'), '必须保留独立的 drillBusy 状态')
  assert.ok(script.includes('const cameraBusy = ref(false)'), '必须保留独立的 cameraBusy 状态')

  // 2. 入口守卫必须在 confirm 之前，且重入要有可见提示而不是静默返回。
  const drill = extractFunction(script, 'async function runDrill')
  const camera = extractFunction(script, 'async function recoverCamera')
  const drillGuard = drill.indexOf('if (drillBusy.value)')
  const drillConfirm = drill.indexOf('window.confirm')
  assert.ok(drillGuard >= 0 && drillGuard < drillConfirm, '恢复演练守卫必须先于确认弹窗')
  assert.ok(drill.includes('恢复演练正在执行中，请稍候再试。'), '恢复演练重入必须给出可见提示')
  const cameraGuard = camera.indexOf('if (cameraBusy.value)')
  const cameraConfirm = camera.indexOf('window.confirm')
  assert.ok(cameraGuard >= 0 && cameraGuard < cameraConfirm, '摄像头恢复守卫必须先于确认弹窗')
  assert.ok(camera.includes('摄像头恢复检查正在执行中，请稍候再试。'), '摄像头恢复重入必须给出可见提示')
  assert.ok(script.includes('if (alive) drillBusy.value = false'), '恢复演练 finally 只能在组件存活时复位')
  assert.ok(script.includes('if (alive) cameraBusy.value = false'), '摄像头恢复 finally 只能在组件存活时复位')
  assert.equal(/finally\s*\{\s*busy\.value\s*=\s*''/.test(script), false, '不得回归到 finally 无条件清共享 busy')

  // 3. 两个按钮的禁用条件互不影响。
  const drillButton = template.split('\n').find(line => line.includes('type="submit"') && line.includes('drillBusy'))
  const cameraButton = template.split('\n').find(line => line.includes('type="submit"') && line.includes('cameraBusy'))
  assert.ok(drillButton, '恢复演练按钮必须绑定 drillBusy')
  assert.ok(cameraButton, '摄像头按钮必须绑定 cameraBusy')
  assert.equal(drillButton.includes('cameraBusy'), false, '恢复演练按钮禁用条件不得牵连 cameraBusy')
  assert.equal(cameraButton.includes('drillBusy'), false, '摄像头按钮禁用条件不得牵连 drillBusy')
  assert.ok(drillButton.includes('隔离校验中'), '恢复演练执行中必须显示隔离校验中')
  assert.ok(cameraButton.includes('恢复检查中'), '摄像头恢复执行中必须显示恢复检查中')

  // 4. load() 必须走代次协调器；旧代次与卸载后的响应一律丢弃。
  assert.ok(script.includes('const loads = createLoadCoordinator('), '必须创建加载代次协调器')
  assert.ok(script.includes('return loads.start(performLoad, { afterWrite })'), 'load() 必须委托代次协调器合并重入')
  const perform = extractFunction(script, 'async function performLoad(token)')
  const awaitAll = perform.indexOf('const results = await Promise.allSettled')
  const staleGuard = perform.indexOf('if (!alive || !token.isCurrent()) return', awaitAll)
  assert.ok(awaitAll >= 0, 'performLoad 必须并行读取五组指标')
  assert.ok(staleGuard > awaitAll, 'await 之后必须先校验存活与代次，再写回任何状态')
  assert.ok(perform.includes('loadFailureMessage(results)'), '五个请求的失败必须汇总为可读信息')
  const load = extractFunction(script, 'function load({ afterWrite = false } = {})')
  assert.ok(load.includes('if (!alive) return'), '卸载后 load() 不得再启动新请求')

  // 5. 写入成功后的刷新必须发生在写入之后，不能被旧读取吞掉。
  assert.ok(drill.includes('await load({ afterWrite: true })'), '恢复演练必须使用写入后补刷')
  assert.ok(camera.includes('await load({ afterWrite: true })'), '摄像头恢复必须使用写入后补刷')
  assert.equal(drill.includes('await load()'), false, '恢复演练不得直接 await 旧语义 load()')
  assert.equal(camera.includes('await load()'), false, '摄像头恢复不得直接 await 旧语义 load()')

  // 6. 卸载策略：停写、中止在飞请求、作废代次。
  const unmount = extractFunction(script, 'onBeforeUnmount(() =>')
  assert.ok(unmount.includes('alive = false'), '卸载后必须停止一切状态写入')
  assert.ok(unmount.includes('requests.abort()'), '卸载时必须中止在飞请求')
  assert.ok(unmount.includes('loads.cancel()'), '卸载时必须作废当前加载代次')
  assert.ok(script.includes('const requests = new AbortController()'), '必须沿用仓库 AbortController 约定')

  // 7. API 路径、请求体、确认文案与依赖约束保持不变。
  for (const path of [
    'r10/observability/overview',
    'r10/observability/security',
    'r10/observability/lifecycle',
    'r10/recovery/overview',
    'r10/ai/overview',
    'r10/recovery/drills',
    'r10/recovery/actions',
  ]) {
    assert.ok(script.includes(`api('${path}'`), `API 路径 ${path} 不得改动`)
  }
  assert.ok(script.includes('...drillForm.value, scope: \'config\', confirmed: true,'), '恢复演练请求体不得改动')
  assert.ok(script.includes('kind: \'camera\', cameraId: cameraId.value, confirmed: true, reason: \'管理员手动恢复检查\','), '摄像头恢复请求体不得改动')
  assert.ok(script.includes('在隔离临时目录执行恢复演练，不覆盖线上配置。确定继续吗？'), '恢复演练确认文案不得改动')
  assert.ok(script.includes('将对选定摄像头发起一次真实恢复检查，确定继续吗？'), '摄像头恢复确认文案不得改动')
  assert.equal(script.includes('operation-busy'), false, '不得引入 operation-busy.js 影响首屏预算')
}

const tick = () => new Promise(resolve => setImmediate(resolve))

test('面板源码：独立操作状态、守卫、代次加载与卸载中止齐备', () => {
  checkPanel(panelSource)
})

test('变异检验：退化回共享 busy 标量必须被源码断言抓住', () => {
  const legacy = panelSource.replace('const drillBusy = ref(false)', "const busy = ref('')")
  assert.throws(() => checkPanel(legacy), /共享 const busy/)
})

test('变异检验：finally 无条件清 busy 必须被源码断言抓住', () => {
  const unconditional = panelSource
    .replace('const drillBusy = ref(false)', "const busy = ref('')")
    .replace('if (alive) drillBusy.value = false', "busy.value = ''")
  assert.throws(() => checkPanel(unconditional), /busy/)
})

test('变异检验：按钮禁用互相牵连必须被源码断言抓住', () => {
  const coupled = panelSource.replace(':disabled="drillBusy"', ':disabled="drillBusy || cameraBusy"')
  assert.throws(() => checkPanel(coupled), /不得牵连 cameraBusy/)
})

test('变异检验：守卫移到确认弹窗之后必须被源码断言抓住', () => {
  const unguarded = panelSource.replace(`if (drillBusy.value) {
    notice.value = '恢复演练正在执行中，请稍候再试。'
    return
  }
  `, '')
  assert.throws(() => checkPanel(unguarded), /守卫必须先于确认弹窗/)
})

test('变异检验：旧代次响应写回状态必须被源码断言抓住', () => {
  const staleWrite = panelSource.replace(`  // 卸载或代次失效后，旧响应一个字段都不能写回。
  if (!alive || !token.isCurrent()) return
`, '')
  assert.throws(() => checkPanel(staleWrite), /await 之后必须先校验/)
})

test('变异检验：写入后只 await 旧语义 load() 必须被源码断言抓住', () => {
  const swallowed = panelSource.replace('await load({ afterWrite: true })', 'await load()')
  assert.throws(() => checkPanel(swallowed), /写入后补刷/)
})

test('变异检验：卸载时不再中止请求必须被源码断言抓住', () => {
  const noAbort = panelSource.replace('  requests.abort()\n', '')
  assert.throws(() => checkPanel(noAbort), /中止在飞请求/)
})

test('代次协调器：重入合并到同一次加载且任务只执行一次', async () => {
  const loads = createLoadCoordinator()
  let started = 0
  let releaseRead
  const task = () => new Promise(resolve => {
    started += 1
    releaseRead = resolve
  })
  const first = loads.start(task)
  await tick()
  assert.equal(started, 1)
  assert.equal(loads.pending, true)
  const second = loads.start(task)
  await tick()
  assert.equal(second, first, '重入必须返回同一个在飞 Promise')
  assert.equal(started, 1, '重入不得再发第二组请求')
  releaseRead()
  await first
  assert.equal(loads.pending, false, '完成后才允许下一次加载')
})

test('代次协调器：完成后新调用会开启新代次', async () => {
  const loads = createLoadCoordinator()
  let started = 0
  const gates = []
  const task = () => new Promise(resolve => {
    started += 1
    gates.push(resolve)
  })
  const first = loads.start(task)
  await tick()
  gates[0]()
  await first
  const second = loads.start(task)
  await tick()
  assert.notEqual(second, first)
  assert.equal(started, 2)
  gates[1]()
  await second
})

test('代次协调器：cancel 作废旧代次并允许立刻开新加载', async () => {
  const loads = createLoadCoordinator()
  const gates = []
  let seenToken = null
  const task = token => new Promise(resolve => {
    seenToken = token
    gates.push(resolve)
  })
  const first = loads.start(task)
  await tick()
  loads.cancel()
  assert.equal(seenToken.isCurrent(), false, '取消后旧代次令牌必须失效')
  assert.equal(loads.pending, false)
  const second = loads.start(task)
  await tick()
  assert.notEqual(second, first)
  gates[0]()
  gates[1]()
  await first
  await second
})

test('代次协调器：旧代次收尾不能清掉新代次的在途状态', async () => {
  const loads = createLoadCoordinator()
  const gates = []
  const task = () => new Promise(resolve => {
    gates.push(resolve)
  })
  const first = loads.start(task)
  await tick()
  loads.cancel()
  const second = loads.start(task)
  await tick()
  gates[0]()
  await tick()
  assert.equal(loads.pending, true, '旧代次 finally 不得误清当前代次的 pending')
  gates[1]()
  await second
  assert.equal(loads.pending, false)
})

test('代次协调器：任务失败同样释放协调器', async () => {
  const loads = createLoadCoordinator()
  let started = 0
  const task = () => {
    started += 1
    return started === 1 ? Promise.reject(new Error('首次失败')) : Promise.resolve('ok')
  }
  const first = loads.start(task)
  await assert.rejects(first, /首次失败/)
  assert.equal(loads.pending, false)
  const second = loads.start(task)
  assert.equal(await second, 'ok')
  assert.equal(started, 2)
})

test('写入后补刷：两次写入共享旧读取后的补刷，加载状态连续', async () => {
  const pending = []
  const loads = createLoadCoordinator(value => pending.push(value))
  let snapshot = '旧快照'
  const observed = []
  const gates = []
  const perform = async () => {
    const value = snapshot
    await new Promise(resolve => gates.push(resolve))
    observed.push(value)
  }

  const manual = loads.start(perform)
  await tick()
  assert.equal(gates.length, 1)
  snapshot = '新快照'
  const firstWrite = loads.start(perform, { afterWrite: true })
  const secondWrite = loads.start(perform, { afterWrite: true })
  await tick()
  assert.equal(gates.length, 1, '旧读取结束前不得发第二组请求')
  gates[0]()
  await tick()
  assert.equal(gates.length, 2, '两次写入共用一组补刷')
  assert.equal(loads.pending, true)
  assert.deepEqual(pending, [true])
  assert.equal(loads.start(perform), manual)
  gates[1]()
  await Promise.all([manual, firstWrite, secondWrite])
  assert.deepEqual(observed, ['旧快照', '新快照'], '最终展示必须是写入后的最新结果')
  assert.deepEqual(pending, [true, false])
})

test('写入后补刷：没有旧读取在飞时不重复读取', async () => {
  const loads = createLoadCoordinator()
  let readGroups = 0
  const perform = async () => {
    readGroups += 1
  }
  const done = loads.start(perform, { afterWrite: true })
  const beforeRead = loads.start(perform, { afterWrite: true })
  await Promise.all([done, beforeRead])
  assert.equal(readGroups, 1)
})

test('写入后补刷：补刷已经发出后成功的写入需要更新的一轮读取', async () => {
  const loads = createLoadCoordinator()
  const gates = []
  const perform = () => new Promise(resolve => gates.push(resolve))
  const manual = loads.start(perform)
  await tick()
  const firstWrite = loads.start(perform, { afterWrite: true })
  gates[0]()
  await tick()
  assert.equal(gates.length, 2)
  const secondWrite = loads.start(perform, { afterWrite: true })
  gates[1]()
  await tick()
  assert.equal(gates.length, 3)
  gates[2]()
  await Promise.all([manual, firstWrite, secondWrite])
})

test('写入后补刷：等待期间卸载则不再启动第二轮读取', async () => {
  const loads = createLoadCoordinator()
  const gates = []
  const perform = () => new Promise(resolve => gates.push(resolve))
  const manual = loads.start(perform)
  await tick()
  const done = loads.start(perform, { afterWrite: true })
  loads.cancel()
  gates[0]()
  await Promise.all([manual, done])
  assert.equal(gates.length, 1, '卸载后不得再补发任何读取')
})

test('readableError：非 Error 拒绝也永远给出可读字符串', () => {
  assert.equal(readableError(new Error('服务暂不可用')), '服务暂不可用')
  assert.equal(readableError('网关返回 502'), '网关返回 502')
  assert.equal(readableError(undefined), '请求失败，请稍后重试。')
  assert.equal(readableError(null), '请求失败，请稍后重试。')
  assert.equal(readableError({ code: 'X' }), '请求失败，请稍后重试。')
  assert.equal(readableError(new Error('   ')), '请求失败，请稍后重试。')
  assert.equal(readableError({}, '自定义兜底'), '自定义兜底')
  for (const reason of [undefined, null, 0, false, {}, new Error()]) {
    assert.equal(typeof readableError(reason), 'string')
    assert.notEqual(readableError(reason), undefined)
  }
})

test('loadFailureMessage：全部成功返回空串，失败逐项列出并给出首个原因', () => {
  const ok = { status: 'fulfilled', value: {} }
  assert.equal(loadFailureMessage([ok, ok, ok, ok, ok]), '')
  const failed = loadFailureMessage([
    ok,
    { status: 'rejected', reason: new Error('读取超时') },
    ok,
    { status: 'rejected', reason: undefined },
    ok,
  ])
  assert.match(failed, /安全巡检、恢复能力总览/)
  assert.match(failed, /读取超时/)
  assert.match(loadFailureMessage([{ status: 'rejected' }]), /原因未知/)
  const custom = loadFailureMessage([{ status: 'rejected', reason: 'boom' }], ['第一项'])
  assert.match(custom, /第一项/)
  assert.match(custom, /boom/)
})

test('api()：预中止 signal 直接抛原生 AbortError 且不发出请求', async () => {
  const originalFetch = globalThis.fetch
  let called = 0
  globalThis.fetch = async () => {
    called += 1
    throw new Error('预中止守卫失效：请求已发出')
  }
  network.online = true
  const controller = new AbortController()
  controller.abort()
  try {
    await assert.rejects(
      () => api('r10/observability/overview', undefined, 'GET', { signal: controller.signal }),
      error => {
        assert.equal(error.name, 'AbortError')
        assert.equal(error instanceof ApiError, false)
        return true
      },
    )
    assert.equal(called, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('api()：外部 signal 在 fetch 期间中止时保留原生 AbortError', async () => {
  const originalFetch = globalThis.fetch
  network.online = true
  globalThis.fetch = (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      reject(new DOMException('The operation was aborted.', 'AbortError'))
    })
  })
  const controller = new AbortController()
  try {
    const request = api('r10/recovery/overview', undefined, 'GET', { signal: controller.signal })
    controller.abort()
    await assert.rejects(
      () => request,
      error => {
        assert.equal(error.name, 'AbortError')
        assert.equal(error instanceof ApiError, false, '调用方主动中止不得伪装成接口失败')
        return true
      },
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('api()：不传 signal 时既有请求语义保持不变', async () => {
  const originalFetch = globalThis.fetch
  network.online = true
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({ role: 'monitor', action: 'on' }),
  })
  try {
    const reply = await api('devices/fan/command', { action: 'on' })
    assert.deepEqual(reply, { role: 'monitor', action: 'on' })
  } finally {
    globalThis.fetch = originalFetch
  }
})

async function mountPanel(context) {
  const { descriptor } = parse(panelSource, { filename: 'ObservabilityPanel.vue' })
  const { content } = compileScript(descriptor, { id: 'observability-panel-test' })
  const script = content.replace(/^import [^\n]*$/gm, line => {
    if (line.endsWith(".css'")) return ''
    return line.replace(/from '([^']+)'$/, (_match, specifier) => {
      const url = specifier.startsWith('.') ? new URL(specifier, panelUrl).href : import.meta.resolve(specifier)
      return 'from ' + JSON.stringify(url)
    })
  })
  const { default: panel } = await import('data:text/javascript;base64,' + Buffer.from(script).toString('base64'))
  const requests = []
  let confirmations = 0
  context.mock.method(globalThis, 'fetch', (url, options) => new Promise(resolve => {
    const reply = value => resolve(new Response(JSON.stringify(value)))
    requests.push({ url, options, reply })
  }))
  const originalWindow = globalThis.window
  globalThis.window = { confirm: () => { confirmations += 1; return true } }
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {} })
  const app = renderer.createApp({ ...panel, render: () => null })
  const state = app.mount({}).$.setupState
  state.cameraId = 'test-camera'
  let mounted = true
  const unmount = () => {
    if (!mounted) return
    mounted = false
    app.unmount()
  }
  context.after(() => {
    unmount()
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
    for (const request of requests) request.reply({})
  })
  return { unmount, state, requests, confirmations: () => confirmations }
}

test('实际组件：独立并发、重入提示、合并手动刷新及写后补刷', async context => {
  const { state, requests, confirmations } = await mountPanel(context)
  await tick()
  assert.equal(requests.length, 5)
  const manual = state.load()
  const drill = state.runDrill()
  assert.equal(state.drillBusy, true)
  assert.equal(state.cameraBusy, false)
  const camera = state.recoverCamera()
  await state.runDrill()
  assert.match(state.notice, /恢复演练正在执行中/)
  await state.recoverCamera()
  assert.match(state.notice, /摄像头恢复检查正在执行中/)
  assert.equal(confirmations(), 2)
  assert.deepEqual(requests.slice(5).map(request => request.options.method), ['POST', 'POST'])
  requests[5].reply({ status: 'passed' })
  requests[6].reply({ status: 'recovered' })
  await tick()
  assert.equal(requests.length, 7)
  requests.slice(0, 5).forEach(request => request.reply({ version: 'old' }))
  await tick()
  assert.equal(requests.length, 12)
  assert.equal(state.loading, true)
  requests.slice(7).forEach(request => request.reply({ version: 'new' }))
  await Promise.all([manual, drill, camera])
  assert.equal(state.overview.version, 'new')
  assert.equal(state.loading, false)
  assert.equal(state.drillBusy, false)
  assert.equal(state.cameraBusy, false)

  const nextDrill = state.runDrill()
  requests[12].reply({ status: 'passed' })
  await tick()
  assert.equal(requests.length, 18)
  requests.slice(13).forEach(request => request.reply({ version: 'latest' }))
  await tick()
  assert.equal(requests.length, 18, '空闲时写入成功只发一组读取')
  await nextDrill
  assert.equal(state.overview.version, 'latest')
})

test('实际组件：离开时取消在途请求，丢弃迟到数据和排队补刷', async context => {
  const { unmount, state, requests } = await mountPanel(context)
  await tick()
  const manual = state.load()
  const drill = state.runDrill()
  const camera = state.recoverCamera()
  requests[5].reply({ status: 'passed' })
  await tick()
  const notice = state.notice
  const error = state.error
  unmount()
  assert.ok(requests.slice(0, 5).every(request => request.options.signal.aborted))
  assert.equal(requests[6].options.signal.aborted, true)
  requests.slice(0, 5).forEach(request => request.reply({ version: 'late' }))
  requests[6].reply({ status: 'recovered' })
  await Promise.all([manual, drill, camera])
  await state.load()
  assert.equal(requests.length, 7)
  assert.equal(state.overview, null)
  assert.equal(state.notice, notice)
  assert.equal(state.error, error)
})
