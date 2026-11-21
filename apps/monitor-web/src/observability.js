/**
 * 无凭据的线上可观测性：捕获错误、请求耗时与页面性能指标。
 * 只记录路径、耗时、类别和版本，绝不记录请求体、响应体或凭据。
 */
import { consoleVersion } from './version.js'

const VERSION = consoleVersion
const MAX_EVENTS = 100
const events = []

// 与后端 sensitive_text 保持同一口径：保留键名便于定位，把凭据值整体替换掉。
// 只替换键名会把 token=abc 变成 token[REDACTED]=abc，凭据仍然泄漏，因此必须连值一起吞掉。
const SENSITIVE_PAIR = /((?:password|passwd|secret|token|authorization|api[_-]?key|credential|cookie|private[_-]?key|mqtt[_-]?password)\s*[:=]\s*)(?:bearer|basic)?\s*[^\s,;&}"']+/gi

export function redact(value) {
  return String(value).replace(SENSITIVE_PAIR, '$1[REDACTED]')
}

function push(entry) {
  events.push(entry)
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS)
}

export function errorAdvice(category, message = '') {
  const text = String(message)
  if (category === 'timeout') return '请求超时，请检查服务与设备链路后重试，操作状态已如实记录。'
  if (category === 'network') return '网络无法连接，请检查本机服务与局域网链路，页面保留最近快照。'
  if (category === 'api') {
    if (/401/.test(text)) return '登录已过期或权限不足，请重新登录后再操作。'
    return '服务端返回错误，请查看操作记录定位具体阶段后重试。'
  }
  if (category === 'business') return '业务规则拒绝了本次操作，请根据提示调整参数后重试。'
  return '操作未能完成，请查看状态反馈与操作记录。'
}

let lastRequestLog = 0
export function registerRequest(path, ms, ok, category = 'api') {
  const now = Date.now()
  if (now - lastRequestLog < 250) return
  lastRequestLog = now
  push({ kind: 'request', version: VERSION, path: redact(path), ms: Math.round(ms), ok, category })
}

/**
 * 给 performance 的资源缓冲设置上限。
 *
 * 长时间运行的监控页面每秒产生一次轮询请求，浏览器默认保留的资源条目会
 * 随运行时间单调增长（数小时可达数千条），拖高后台驻留页面的内存占用。
 * 本页的性能指标使用 PerformanceObserver 上报，不依赖 resource 缓冲，
 * 因此可以安全地把缓冲限制在有界窗口。
 *
 * @returns {boolean} 是否成功设置上限
 */
export function boundResourceTimingBuffer(perf, size = 250) {
  try {
    if (perf && typeof perf.setResourceTimingBufferSize === 'function') {
      perf.setResourceTimingBufferSize(size)
      return true
    }
  } catch { /* 浏览器不支持该能力时保持默认行为 */ }
  return false
}

function captureError(category, source, message) {
  push({ kind: 'error', version: VERSION, category, source: redact(source), message: redact(message), at: new Date().toISOString() })
}

if (typeof window !== 'undefined') {
  boundResourceTimingBuffer(window.performance)

  window.addEventListener('error', (event) => {
    captureError('network', event.filename || window.location.pathname, event.message || '未捕获脚本错误')
  })
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason
    captureError(reason && reason.category ? reason.category : 'api', window.location.pathname, (reason && reason.message) || String(reason || '未处理的 Promise 拒绝'))
  })

  try {
    if ('PerformanceObserver' in window) {
      const observe = (type, cb) => {
        try { new PerformanceObserver(cb).observe({ type, buffered: true }) } catch { /* 浏览器不支持该条目类型时忽略 */ }
      }
      observe('largest-contentful-paint', (list) => {
        const last = list.getEntries().at(-1)
        if (last) push({ kind: 'metric', version: VERSION, name: 'LCP', value: Math.round(last.startTime) })
      })
      observe('layout-shift', (list) => {
        let total = 0
        for (const entry of list.getEntries()) total += entry.value
        push({ kind: 'metric', version: VERSION, name: 'CLS', value: Number(total.toFixed(4)) })
      })
    }
  } catch { /* 性能观测不可用时不影响功能 */ }
}

export function getEvents() {
  return events.slice()
}

export const observabilityVersion = VERSION
