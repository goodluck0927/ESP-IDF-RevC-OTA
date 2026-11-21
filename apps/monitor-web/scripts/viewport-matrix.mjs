/**
 * 五档视口 × 四个工作区的线上回归（第五轮 · 可访问性与自动化验收）。
 *
 * 检查项：
 *   1. 页面级横向溢出（documentElement.scrollWidth > innerWidth）；
 *   2. 触控热区小于 44×44px 的可点击元素；
 *   3. 关键工作区是否实际渲染出内容（避免「空页面也算通过」）。
 *
 * 用法：
 *   node scripts/viewport-matrix.mjs --url https://192.168.60.128/ --page <browserPageId>
 */
import { writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const outPath = resolve(here, 'viewport-matrix-report.json')

function parseArgs(argv) {
  const args = { url: 'https://192.168.60.128/', page: '', settleMs: 900 }
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]
    if (item === '--url') args.url = argv[++index]
    else if (item === '--page') args.page = argv[++index]
    else if (item === '--settle') args.settleMs = Number(argv[++index])
  }
  return args
}

const args = parseArgs(process.argv.slice(2))

function run(commandArgs) {
  return new Promise((resolvePromise, rejectPromise) => {
    // 不走 shell：Windows 下 shell 会吞掉表达式里的引号与箭头函数。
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

const VIEWPORTS = [
  { label: '390×844', width: 390, height: 844, mobile: true },
  { label: '414×896', width: 414, height: 896, mobile: true },
  { label: '768×1024', width: 768, height: 1024, mobile: false },
  { label: '1440×900', width: 1440, height: 900, mobile: false },
  { label: '1920×1080', width: 1920, height: 1080, mobile: false },
]

const WORKSPACES = ['monitor', 'analysis', 'automation', 'operations', 'field', 'vision', 'users', 'account', 'system']

const PROBE = `(() => {
  const root = document.documentElement
  const overflow = Math.max(0, root.scrollWidth - window.innerWidth)
  const selector = 'a[href], button, input, select, textarea, summary, [role="button"], [role="tab"], [role="switch"], [contenteditable="true"]'
  const small = []
  for (const element of Array.from(document.querySelectorAll(selector))) {
    // 用 offsetWidth/offsetHeight 取未受入场动画 transform 影响的布局尺寸，
    // 否则入场缩放期间 getBoundingClientRect 会读到小于 44px 的瞬时值。
    const width = element.offsetWidth
    const height = element.offsetHeight
    if (width === 0 && height === 0) continue
    if (element.getAttribute('aria-hidden') === 'true') continue
    const style = window.getComputedStyle(element)
    if (style.visibility === 'hidden' || style.display === 'none') continue
    if (width < 44 || height < 44) {
      small.push({
        tag: element.tagName.toLowerCase(),
        cls: String(element.className || '').slice(0, 48),
        text: String(element.textContent || '').trim().slice(0, 18),
        w: width,
        h: height,
      })
    }
  }
  const offenders = []
  if (overflow > 0) {
    for (const element of Array.from(document.querySelectorAll('body *'))) {
      const rect = element.getBoundingClientRect()
      if (rect.right > window.innerWidth + 1 || rect.left < -1) {
        offenders.push({
          tag: element.tagName.toLowerCase(),
          cls: String(element.className || '').slice(0, 48),
          left: Math.round(rect.left),
          right: Math.round(rect.right),
        })
      }
      if (offenders.length >= 5) break
    }
  }
  const main = document.querySelector('main') || document.body
  return JSON.stringify({
    overflow,
    scrollWidth: root.scrollWidth,
    innerWidth: window.innerWidth,
    small,
    offenders,
    rendered: (main.innerText || '').trim().length,
    hash: location.hash,
  })
})()`

function withPage(argsList) {
  return args.page ? [...argsList, '--page', args.page] : argsList
}

async function main() {
  const results = []
  for (const viewport of VIEWPORTS) {
    await run(withPage(['viewport', '--width', String(viewport.width), '--height', String(viewport.height),
      ...(viewport.mobile ? ['--mobile'] : [])]))
    for (const workspace of WORKSPACES) {
      await run(withPage(['eval', '--expression', `location.hash = '#${workspace}'; 'go'`]))
      await new Promise(r => setTimeout(r, args.settleMs))
      const raw = await run(withPage(['eval', '--expression', PROBE]))
      let probe
      try {
        probe = JSON.parse(raw)
      } catch {
        probe = { error: raw.slice(0, 200) }
      }
      const entry = {
        viewport: viewport.label,
        workspace,
        overflow: probe.overflow ?? null,
        smallTargets: probe.small?.length ?? null,
        rendered: probe.rendered ?? null,
        detail: probe,
      }
      entry.pass = entry.overflow === 0 && entry.smallTargets === 0 && (entry.rendered ?? 0) > 0
      results.push(entry)
      process.stdout.write(`${viewport.label} #${workspace} ov=${entry.overflow} small=${entry.smallTargets} ${entry.pass ? 'PASS' : 'FAIL'}\n`)
    }
  }
  const report = {
    schema: 'revc.viewport-matrix.v1',
    url: args.url,
    generatedAt: new Date().toISOString(),
    total: results.length,
    passed: results.filter(item => item.pass).length,
    overall: results.every(item => item.pass) ? 'PASS' : 'FAIL',
    results,
  }
  writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8')
  console.log(JSON.stringify({ ...report, results: undefined }, null, 2))
  console.log(`报告已写入 ${outPath}`)
}

main().catch(error => {
  console.error(error.message || error)
  process.exit(1)
})
