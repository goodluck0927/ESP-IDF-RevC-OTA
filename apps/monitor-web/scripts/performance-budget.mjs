import { readFileSync, readdirSync, statSync, existsSync, writeFileSync } from 'node:fs'
import { join, dirname, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const dist = join(root, 'dist')
const output = join(root, 'performance-budget.json')

const budgets = {
  initialJS: 110 * 1024,
  initialCSS: 28 * 1024,
  images: 30 * 1024,
  totalFirstLoad: 160 * 1024,
  maxAsyncChunk: 60 * 1024,
  // The vision workspace includes an on-demand MJPEG reader and reconnect controls.
  // Includes the restored shared form, table and workspace tab styles.
  asyncTotal: 490 * 1024,
}

if (!existsSync(dist)) {
  console.error('dist 不存在，请先运行 npm run build')
  process.exit(1)
}

const indexHtml = readFileSync(join(dist, 'index.html'), 'utf8')
const initialPaths = [...indexHtml.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(match => match[1])

const files = []
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full)
    else files.push(full)
  }
}
walk(dist)

// 以相对 dist 的 POSIX 路径作为键，避免 Windows 反斜杠导致匹配失败
const byDistPath = new Map()
for (const full of files) {
  byDistPath.set(relative(dist, full).split(/[\\/]/).join('/'), full)
}

function asset(distPath) {
  const full = byDistPath.get(distPath)
  if (!full) return null
  const raw = readFileSync(full)
  return {
    path: distPath,
    bytes: raw.byteLength,
    gzipBytes: gzipSync(raw, { level: 6 }).byteLength,
  }
}

function sum(items) {
  return items.reduce((total, item) => total + item.bytes, 0)
}

const initial = initialPaths.map(path => asset(path.replace(/^\/+/, ''))).filter(Boolean)
const initialSet = new Set(initial.map(item => item.path))
const initialJS = sum(initial.filter(item => item.path.endsWith('.js')))
const initialCSS = sum(initial.filter(item => item.path.endsWith('.css')))

const imageFiles = files.filter(file => /\.(png|jpe?g|svg|webp|avif|gif|ico)$/i.test(file))
const images = imageFiles.reduce((total, file) => total + statSync(file).size, 0)

const asyncChunks = [...byDistPath.entries()]
  .filter(([path]) => path.startsWith('assets/') && !initialSet.has(path))
  .map(([path, full]) => ({ path, bytes: statSync(full).size }))
  .sort((a, b) => b.bytes - a.bytes)
const asyncTotal = sum(asyncChunks)
const maxAsyncChunk = asyncChunks.reduce((max, item) => Math.max(max, item.bytes), 0)

const totalFirstLoad = initialJS + initialCSS + images

const report = {
  schema: 'revc.performance-budget.v1',
  generatedAt: new Date().toISOString(),
  budgets,
  metrics: {
    initialJS,
    initialCSS,
    images,
    totalFirstLoad,
    maxAsyncChunk,
    asyncTotal,
  },
  assets: {
    initial,
    asyncChunks,
  },
  checks: {
    initialJS: initialJS <= budgets.initialJS,
    initialCSS: initialCSS <= budgets.initialCSS,
    images: images <= budgets.images,
    totalFirstLoad: totalFirstLoad <= budgets.totalFirstLoad,
    maxAsyncChunk: maxAsyncChunk <= budgets.maxAsyncChunk,
    asyncTotal: asyncTotal <= budgets.asyncTotal,
  },
}

report.overall = Object.values(report.checks).every(Boolean) ? 'PASS' : 'FAIL'
writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`)

function kib(bytes) {
  return `${(bytes / 1024).toFixed(2)} KiB`
}

const lines = [
  '# 性能预算报告',
  '',
  `- 生成时间：${report.generatedAt}`,
  `- 总体结果：**${report.overall}**`,
  '',
  '| 指标 | 实际 | 预算 | 结果 |',
  '| --- | ---: | ---: | --- |',
  `| 首屏 JS | ${kib(initialJS)} | ${kib(budgets.initialJS)} | ${report.checks.initialJS ? 'PASS' : 'FAIL'} |`,
  `| 首屏 CSS | ${kib(initialCSS)} | ${kib(budgets.initialCSS)} | ${report.checks.initialCSS ? 'PASS' : 'FAIL'} |`,
  `| 图片 | ${kib(images)} | ${kib(budgets.images)} | ${report.checks.images ? 'PASS' : 'FAIL'} |`,
  `| 首屏合计 | ${kib(totalFirstLoad)} | ${kib(budgets.totalFirstLoad)} | ${report.checks.totalFirstLoad ? 'PASS' : 'FAIL'} |`,
  `| 最大异步分块 | ${kib(maxAsyncChunk)} | ${kib(budgets.maxAsyncChunk)} | ${report.checks.maxAsyncChunk ? 'PASS' : 'FAIL'} |`,
  `| 异步分块总量 | ${kib(asyncTotal)} | ${kib(budgets.asyncTotal)} | ${report.checks.asyncTotal ? 'PASS' : 'FAIL'} |`,
  '',
  '## 首屏资源',
  '',
  '| 资源 | 原始体积 | gzip 体积 |',
  '| --- | ---: | ---: |',
  ...initial.map(item => `| ${item.path} | ${kib(item.bytes)} | ${kib(item.gzipBytes)} |`),
  '',
  '## 异步分块',
  '',
  '| 资源 | 体积 |',
  '| --- | ---: |',
  ...asyncChunks.map(item => `| ${item.path} | ${kib(item.bytes)} |`),
  '',
]

writeFileSync(join(root, 'performance-budget.md'), lines.join('\n'))
console.log(lines.join('\n'))
if (report.overall !== 'PASS') process.exit(1)
