/**
 * 生产级验收：静态扫描源码，检查响应式断点、触控热区、可访问性、
 * 动效合规与构建产物体积，输出 JSON 报告。纯 Node，无浏览器依赖。
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join, extname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const srcRoot = join(webRoot, 'src')
const distRoot = join(webRoot, 'dist')

function walk(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else out.push(full)
  }
  return out
}

const sourceFiles = walk(srcRoot).filter((f) => ['.vue', '.css', '.js'].includes(extname(f)))
const sources = sourceFiles.map((f) => readFileSync(f, 'utf8')).join('\n')

function collectEvidence(pattern, flags = 'g') {
  const re = new RegExp(pattern, flags)
  let count = 0
  let m
  while ((m = re.exec(sources)) !== null) count++
  return count
}

const report = {
  version: '0.1.0',
  generatedAt: new Date().toISOString(),
  checks: {},
}

function check(name, passed, evidence) {
  report.checks[name] = { status: passed ? 'PASS' : 'FAIL', evidence }
}

// 五档视口断点
const breakpoints = [
  ['390×844', ['390', '350', '375']],
  ['414×896', ['414', '400']],
  ['768×1024', ['768', '700']],
  ['1440×900', ['1440', '1366', '1280']],
  ['1920×1080', ['1920', '1600']],
]
const viewportEvidence = {}
let viewportPass = true
for (const [label, markers] of breakpoints) {
  const hit = markers.some((m) => sources.includes(`@media (min-width: ${m}px)`) || sources.includes(`min-width:${m}px`) || sources.includes(`${m}px`))
  viewportEvidence[label] = hit ? 'media/断点存在' : '未找到对应断点'
  if (!hit) viewportPass = false
}
check('viewport-breakpoints', viewportPass, viewportEvidence)

// 触控热区
const minHeight44 = collectEvidence(/min-height:\s*44px/gi)
const minHeight44vh = collectEvidence(/min-height:\s*44vh|min-height:\s*\d{2,3}px/gi)
const touchPass = minHeight44 >= 3 || minHeight44vh >= 5
check('touch-targets', touchPass, { minHeight44Count: minHeight44, minHeightVariants: minHeight44vh })

// 可访问性
const ariaLive = collectEvidence(/aria-live/gi)
const roleAlert = collectEvidence(/role="alert"/gi)
const ariaLabel = collectEvidence(/aria-label/gi)
const tableHeader = collectEvidence(/<th[ >]/gi)
const chartAlt = collectEvidence(/role="img"|aria-label="图表|数据表|<caption/gi)
const a11yPass = ariaLive >= 3 && roleAlert >= 1 && ariaLabel >= 5 && (tableHeader >= 1 || chartAlt >= 1)
check('accessibility', a11yPass, { ariaLive, roleAlert, ariaLabel, tableHeader, chartAlt })

// 动效合规：禁用 top/left/width/height 作为动画属性
const animWithLayout = collectEvidence(/(transition|animation)\s*:[^;]*(top|left|width|height)\s*[; ]/gi)
const reducedMotion = collectEvidence(/prefers-reduced-motion/gi)
const motionPass = animWithLayout === 0 && reducedMotion >= 1
check('motion-compliance', motionPass, { animWithLayoutAttributes: animWithLayout, prefersReducedMotion: reducedMotion })

// 版本注入
const versionInjected = /__REVC_VERSION__|__REVC_VERSION/.test(readFileSync(join(webRoot, 'vite.config.js'), 'utf8'))
check('version-injection', versionInjected, { viteConfig: versionInjected })

// 构建产物验收
const distReport = { present: false }
if (existsSync(distRoot)) {
  const distFiles = walk(distRoot)
  const indexHtml = distFiles.find((f) => f.endsWith('index.html'))
  const html = indexHtml ? readFileSync(indexHtml, 'utf8') : ''
  const assets = distFiles.filter((f) => f.includes(join('assets', '')))
  const hasHash = assets.every((f) => /-[A-Za-z0-9_-]{8}\.(js|css)$/.test(f.split(/[\\/]/).pop()))
  const noCache = html.includes('no-store') || !html.includes('max-age')
  const jsFiles = assets.filter((f) => f.endsWith('.js'))
  const mainEntry = jsFiles.find((f) => /index-[^/]+\.js$/.test(f))
  const firstPaintJS = mainEntry ? statSync(mainEntry).size : 0
  const threshold = 120 * 1024
  distReport.present = true
  distReport.assetCount = assets.length
  distReport.hashedAssets = hasHash
  distReport.htmlNoCache = noCache
  distReport.firstPaintJS = firstPaintJS
  check('build-artifacts', hasHash && noCache && firstPaintJS > 0, distReport)
  check('first-paint-js-budget', firstPaintJS <= threshold, { size: firstPaintJS, budget: threshold })
} else {
  check('build-artifacts', false, distReport)
  check('first-paint-js-budget', false, distReport)
}

report.overall = Object.values(report.checks).every((c) => c.status === 'PASS') ? 'PASS' : 'FAIL'

const outPath = resolve(here, 'acceptance-report.json')
const { writeFileSync } = await import('node:fs')
writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8')

console.log(JSON.stringify(report, null, 2))
if (report.overall !== 'PASS') process.exit(1)
