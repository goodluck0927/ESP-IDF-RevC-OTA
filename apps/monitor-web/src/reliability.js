/**
 * 请求可靠性与安全边界工具：唯一请求 ID、幂等重试、错误分类与敏感信息脱敏。
 * 设备控制是危险操作：网络失败/超时后不能自动重试，避免同一继电器被重复切换。
 */
import { randomUUID } from './uuid.js'

export const REQUEST_KIND = {
  DANGEROUS: 'dangerous',
  SAFE: 'safe',
}

export const TIMEOUT_STAGES = {
  BROWSER: {
    code: 'BROWSER_TIMEOUT',
    label: '浏览器请求超时',
    message: '浏览器请求超时。命令可能已发出，但未收到服务端响应；请查看操作记录，不要连续重复提交。',
  },
  SERVER: {
    code: 'SERVER_TIMEOUT',
    label: '服务端处理超时',
    message: '服务端处理超时。请稍后刷新状态；如持续出现，请检查本机控制台日志。',
  },
  MQTT_DELIVERY: {
    code: 'MQTT_DELIVERY_TIMEOUT',
    label: 'MQTT 未送达',
    message: '命令未能送达设备 MQTT 链路。请检查网关和设备连接后再操作。',
  },
  DEVICE_ACK: {
    code: 'DEVICE_ACK_TIMEOUT',
    label: '设备已接收但未回报',
    message: '设备已接收但未回报执行结果。请等待或检查设备状态，不能将本次操作直接判定为成功。',
  },
  DEVICE_FAILED: {
    code: 'DEVICE_FAILED',
    label: '设备执行失败',
    message: '设备回报执行失败。请查看失败原因，处理后再重新提交。',
  },
}

export function createRequestId() {
  return `req_${randomUUID()}`
}

export function isDangerousPath(path, method = '') {
  const upper = String(method).toUpperCase()
  return upper === 'POST' && /^devices\/[^/]+\/command$/.test(path)
}

export function timeoutStage(code = '') {
  return Object.values(TIMEOUT_STAGES).find(stage => stage.code === code) || null
}

/**
 * 为请求体补充请求 ID。已有合法 ID 时原样保留，便于调用方安全重试和追踪。
 */
export function withRequestId(body, requestId, extra = '') {
  if (body === undefined || body === null) return body
  if (typeof body !== 'object' || Array.isArray(body)) return body
  const pattern = /^[A-Za-z0-9_-]{8,128}$/
  const existing = body.request_id
  const id = typeof existing === 'string' && pattern.test(existing)
    ? existing
    : (typeof extra === 'string' && pattern.test(extra) ? extra : requestId)
  if (!pattern.test(String(id))) return body
  return { ...body, request_id: id }
}

/**
 * 判断失败是否允许自动重试。危险设备控制不做自动重试；429/409/401 等业务状态也不重试。
 */
export function canRetry({ kind = REQUEST_KIND.SAFE, status = 0, attempt = 0, maxAttempts = 2 } = {}) {
  if (kind === REQUEST_KIND.DANGEROUS) return false
  if ([401, 403, 409, 422, 429].includes(status)) return false
  return attempt < maxAttempts
}

export function backoffDelay(attempt, base = 500, max = 8000) {
  const safeAttempt = Math.max(0, Number(attempt) || 0)
  const delay = Math.min(max, base * 2 ** safeAttempt)
  return delay + Math.floor(Math.random() * Math.min(250, delay / 4))
}

/**
 * 幂等重试包装器。危险请求只调用一次；安全请求仅在网络/5xx 错误时重试。
 * request_id 保持不变，便于服务端与日志关联同一意图。
 */
export async function withIdempotentRetry(task, {
  requestId = createRequestId(),
  kind = REQUEST_KIND.SAFE,
  maxAttempts = 2,
  sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  onAttempt = () => {},
} = {}) {
  let attempt = 0
  for (;;) {
    try {
      onAttempt({ attempt, requestId })
      return await task(requestId, attempt)
    } catch (error) {
      const status = Number(error?.status || 0)
      const retryable = error?.category === 'network' || error?.category === 'timeout' || status >= 500
      if (!retryable || !canRetry({ kind, status, attempt, maxAttempts })) throw error
      attempt += 1
      await sleep(backoffDelay(attempt))
    }
  }
}

const SENSITIVE_KEY = /(password|passwd|secret|token|authorization|api[_-]?key|credential|cookie|private[_-]?key|mqtt[_-]?password)/i

/** 递归脱敏对象和字符串，用于日志、诊断包与导出。 */
export function redactSensitive(value, seen = new WeakSet()) {
  if (typeof value === 'string') {
    return value.replace(/((?:password|passwd|secret|token|authorization|api[_-]?key|credential|cookie|private[_-]?key)\s*[:=]\s*)[^\s,;&}]+/gi, '$1[REDACTED]')
  }
  if (!value || typeof value !== 'object') return value
  if (seen.has(value)) return '[CIRCULAR]'
  seen.add(value)
  if (Array.isArray(value)) return value.map(item => redactSensitive(item, seen))
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    out[key] = SENSITIVE_KEY.test(key) ? '[REDACTED]' : redactSensitive(item, seen)
  }
  return out
}

export function hasSensitiveData(value) {
  const redacted = JSON.stringify(redactSensitive(value))
  const original = JSON.stringify(value)
  return original !== redacted
}
