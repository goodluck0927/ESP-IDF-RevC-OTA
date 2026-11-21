/** 系统自检与脱敏诊断包：只输出状态、摘要和错误码，不包含凭据。 */
import { getEvents, observabilityVersion } from './observability.js'
import { session } from './stores/session.js'
import { releaseMatches } from './version.js'

export const DIAGNOSTIC_LEVELS = {
  ok: { label: '正常', tone: 'ok' },
  warning: { label: '警告', tone: 'warning' },
  error: { label: '错误', tone: 'error' },
  unknown: { label: '未知', tone: 'unknown' },
}

function result(id, label, status, detail, advice) {
  return { id, label, status, detail, advice }
}

export function timeDriftStatus(browserTime, serverTime, toleranceMs = 60_000) {
  if (!Number.isFinite(serverTime)) return 'unknown'
  const drift = browserTime - serverTime
  if (Math.abs(drift) > toleranceMs) return 'warning'
  return 'ok'
}

/**
 * 从 /api/health 响应中解析服务端时间。
 * 优先使用毫秒时间戳，其次兼容秒级时间戳与 ISO 字符串，全部缺失时返回 NaN。
 */
export function resolveServerTime(reply) {
  const raw = reply?.now ?? reply?.serverTime ?? reply?.timestamp ?? reply?.time
  if (raw === undefined || raw === null || raw === '') return NaN
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN
  const numeric = Number(raw)
  if (Number.isFinite(numeric)) return numeric
  const parsed = Date.parse(String(raw))
  return Number.isFinite(parsed) ? parsed : NaN
}

export function collectLocalChecks({ now = Date.now(), serverTime = NaN, responseTimes = [], serverVersion = '' } = {}) {
  const version = session.version || observabilityVersion
  const checks = []
  checks.push(result(
    'web-version',
    '网页版本',
    version && version !== 'dev' ? 'ok' : 'warning',
    `当前控制台版本：${version || 'dev'}`,
    version === 'dev' ? '构建产物未注入版本号，请使用正式构建后重新访问。' : '',
  ))

  checks.push(result(
    'server-version',
    '服务端版本',
    serverVersion && serverVersion !== 'dev' ? 'ok' : (serverVersion ? 'warning' : 'unknown'),
    serverVersion ? `后端服务版本：${serverVersion}` : '尚未获得后端服务版本。',
    serverVersion === 'dev' ? '后端服务未注入版本号，异常时无法确认部署版本，请检查发布脚本。' : '',
  ))

  // 网页与后端发布号比对：两者不一致说明前端静态资源与后端服务不是同一次发布，
  // 出现异常时无法用同一条版本线索定位问题。
  const matched = releaseMatches(serverVersion)
  checks.push(result(
    'release-match',
    '发布一致性',
    matched === null ? 'unknown' : (matched ? 'ok' : 'error'),
    matched === null
      ? '网页未注入发布号，无法与后端版本比对。'
      : (matched
        ? `网页与后端同属发布 ${serverVersion}。`
        : `网页发布号与后端（${serverVersion}）不一致，可能混用了不同批次的静态资源。`),
    matched === null
      ? '使用带 REVC_RELEASE_ID 的正式构建重新发布后即可自动比对。'
      : (matched ? '' : '重新发布前端静态资源，使 /opt/revc-web/dist 指向与后端一致的发布。'),
  ))

  const recent = getEvents().slice(-20)
  const errors = recent.filter(item => item.kind === 'error')
  checks.push(result(
    'recent-errors',
    '最近错误',
    errors.length ? 'error' : 'ok',
    errors.length ? `最近 ${errors.length} 条错误已进入脱敏观测日志。` : '未捕获到前端错误。',
    errors.length ? '查看浏览器控制台定位首个错误；诊断包中只包含脱敏摘要。' : '',
  ))

  checks.push(result(
    'time-sync',
    '时间同步',
    timeDriftStatus(now, serverTime),
    Number.isFinite(serverTime)
      ? `浏览器与服务端时间偏差约 ${Math.abs(Math.round(now - serverTime))}ms。`
      : '尚未获得服务端时间。',
    '偏差超过 60 秒时请先校准浏览器设备时间，页面会继续显示服务端时间。',
  ))

  if (responseTimes.length) {
    const slow = responseTimes.filter(ms => ms > 1000).length
    checks.push(result(
      'api-latency',
      'API 响应',
      slow ? 'warning' : 'ok',
      `最近 ${responseTimes.length} 次请求中 ${slow} 次超过 1 秒。`,
      slow ? '检查局域网链路和后端服务负载，必要时查看服务端日志。' : '',
    ))
  } else {
    checks.push(result('api-latency', 'API 响应', 'unknown', '暂无请求耗时记录。', '刷新页面后重新检查。'))
  }
  return checks
}

// 与后端 sensitive_text / observability.redact 同一口径：键名保留，凭据值整体替换。
const SENSITIVE_TEXT = /(?:password|passwd|secret|token|authorization|credential|api[_-]?key|mqtt[_-]?password)\s*[:=]\s*(?:bearer|basic)?\s*[^\s,;"']+/gi

export function redactDiagnosticText(value) {
  return String(value || '')
    .replace(SENSITIVE_TEXT, (match) => `${match.split(/[:=]/)[0]}=[REDACTED]`)
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,})\b/g, '[REDACTED]')
}

export function buildDiagnosticBundle({ now = new Date().toISOString(), serverTime = NaN } = {}) {
  const metrics = getEvents().filter(item => item.kind === 'metric')
  return {
    schema: 'revc.diagnostic.v1',
    generatedAt: now,
    version: session.version || observabilityVersion,
    summary: {
      user: session.user || null,
      role: session.role || null,
      serverTimeOffsetMs: Number.isFinite(serverTime) ? Math.round(Date.now() - serverTime) : null,
      eventCount: getEvents().length,
      errorCount: getEvents().filter(item => item.kind === 'error').length,
      requestCount: getEvents().filter(item => item.kind === 'request').length,
    },
    metrics,
    recentEvents: getEvents().slice(-30).map(event => ({
      kind: event.kind,
      category: event.category,
      name: event.name,
      ok: event.ok,
      ms: event.ms,
      version: event.version,
      at: event.at,
      message: redactDiagnosticText(event.message),
      source: redactDiagnosticText(event.source),
    })),
  }
}

export function diagnosticFileName(bundle) {
  return `revc-diagnostic-${bundle.generatedAt.replace(/[:.]/g, '-')}.json`
}
