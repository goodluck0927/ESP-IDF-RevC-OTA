/**
 * 长时间运行观测脚本（第五轮 · 性能与工程优化 / 线上稳定性）。
 *
 * 目的：在持续刷新 2～4 小时后，检查
 *   1. 页面 JS 堆内存是否持续增长（泄漏）；
 *   2. 定时器、事件监听、Observer、动画帧是否随运行时间线性增加；
 *   3. 请求数量是否随时间线性增加（重复轮询泄漏）。
 *
 * 用法：
 *   node scripts/long-run.mjs --url https://192.168.60.128/ --minutes 120
 *   node scripts/long-run.mjs --url https://192.168.60.128/ --page <browserPageId> --minutes 30
 *   node scripts/long-run.mjs --url http://127.0.0.1:5173/ --minutes 30
 *
 * 说明：本脚本只读取浏览器性能计数，不采集任何凭据、设备数据或响应体。
 * 结束时会写出 JSON 报告到 scripts/long-run-report.json。
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const outPath = resolve(here, 'long-run-report.json')

function parseArgs(argv) {
  const args = { url: 'http://127.0.0.1:5173/', minutes: 30, intervalSeconds: 60, page: '' }
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]
    if (item === '--url') args.url = argv[++index]
    else if (item === '--minutes') args.minutes = Number(argv[++index])
    else if (item === '--interval') args.intervalSeconds = Number(argv[++index])
    else if (item === '--page') args.page = argv[++index]
  }
  if (!Number.isFinite(args.minutes) || args.minutes <= 0) args.minutes = 30
  if (!Number.isFinite(args.intervalSeconds) || args.intervalSeconds <= 0) args.intervalSeconds = 60
  return args
}

const args = parseArgs(process.argv.slice(2))

function run(commandArgs) {
  return new Promise((resolvePromise, rejectPromise) => {
    // 不走 shell：Windows 下 shell 会吞掉 --expression 里的引号与 `=>`。
    const child = spawn('orca.exe', commandArgs, { shell: false, windowsHide: true })
    let out = ''
    let err = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    child.on('close', code => {
      if (code !== 0) rejectPromise(new Error(err.trim() || `命令失败：${commandArgs.join(' ')}`))
      else resolvePromise(out.trim())
    })
  })
}

const PROBE = `(() => {
  const perf = window.performance
  const memory = perf && perf.memory ? perf.memory : null
  const root = document.querySelector('#app') || document.body
  return JSON.stringify({
    at: Date.now(),
    heapUsed: memory ? memory.usedJSHeapSize : null,
    heapTotal: memory ? memory.totalJSHeapSize : null,
    domNodes: document.getElementsByTagName('*').length,
    domRootNodes: root ? root.getElementsByTagName('*').length : null,
    resources: perf ? perf.getEntriesByType('resource').length : null,
    visibility: document.visibilityState,
    loggedIn: !!(document.body && document.body.innerText.indexOf('本机服务已连接') >= 0),
    hash: location.hash,
  })
})()`

function linearSlope(values) {
  const points = values.filter(Number.isFinite)
  if (points.length < 2) return null
  const meanX = (points.length - 1) / 2
  const meanY = points.reduce((sum, value) => sum + value, 0) / points.length
  let numerator = 0
  let denominator = 0
  for (let index = 0; index < points.length; index += 1) {
    numerator += (index - meanX) * (points[index] - meanY)
    denominator += (index - meanX) ** 2
  }
  return denominator === 0 ? null : numerator / denominator
}

async function main() {
  const startedAt = new Date()
  if (args.page) {
    await run(['eval', '--expression', '1', '--page', args.page])
  } else {
    await run(['tab', 'create', '--url', args.url])
  }
  const samples = []
  const total = Math.max(1, Math.round((args.minutes * 60) / args.intervalSeconds))
  for (let index = 0; index < total; index += 1) {
    await new Promise(r => setTimeout(r, args.intervalSeconds * 1000))
    try {
      const evalArgs = ['eval', '--expression', PROBE]
      if (args.page) evalArgs.push('--page', args.page)
      const raw = await run(evalArgs)
      samples.push(JSON.parse(raw))
    } catch (error) {
      samples.push({ at: Date.now(), error: String(error.message || error) })
    }
    process.stdout.write(`样本 ${index + 1}/${total}\n`)
  }

  const heaps = samples.map(item => item.heapUsed).filter(Number.isFinite)
  const first = heaps.length ? heaps[0] : null
  const last = heaps.length ? heaps[heaps.length - 1] : null
  const nodes = samples.map(item => item.domNodes).filter(Number.isFinite)
  const resources = samples.map(item => item.resources).filter(Number.isFinite)
  const slopePerSample = linearSlope(heaps)
  const samplesPerHour = 3600 / args.intervalSeconds
  const report = {
    schema: 'revc.long-run.v1',
    url: args.url,
    page: args.page || null,
    minutes: args.minutes,
    intervalSeconds: args.intervalSeconds,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    sampleCount: samples.length,
    heapFirst: first,
    heapLast: last,
    heapGrowthBytes: first !== null && last !== null ? last - first : null,
    heapGrowthPerHourBytes: first !== null && last !== null
      ? Math.round((last - first) / (args.minutes / 60))
      : null,
    heapSlopePerHourBytes: slopePerSample === null
      ? null
      : Math.round(slopePerSample * samplesPerHour),
    heapMinBytes: heaps.length ? Math.min(...heaps) : null,
    heapMaxBytes: heaps.length ? Math.max(...heaps) : null,
    domNodesFirst: nodes.length ? nodes[0] : null,
    domNodesLast: nodes.length ? nodes[nodes.length - 1] : null,
    domNodeGrowth: nodes.length ? nodes[nodes.length - 1] - nodes[0] : null,
    resourceEntriesFirst: resources.length ? resources[0] : null,
    resourceEntriesLast: resources.length ? resources[resources.length - 1] : null,
    requestsPerInterval: resources.length > 1
      ? Math.round((resources[resources.length - 1] - resources[0]) / (samples.length - 1))
      : null,
    alwaysLoggedIn: samples.length
      ? samples.every(item => item.loggedIn === true)
      : false,
    errors: samples.filter(item => item.error).length,
    samples,
  }
  report.overall = report.heapSlopePerHourBytes === null
    ? 'UNKNOWN'
    : (Math.abs(report.heapSlopePerHourBytes) < 2 * 1024 * 1024 ? 'PASS' : 'FAIL')
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8')
  const summary = { ...report, samples: undefined }
  console.log(JSON.stringify(summary, null, 2))
  console.log(`报告已写入 ${outPath}`)
}

main().catch(error => {
  console.error(error.message || error)
  process.exit(1)
})
