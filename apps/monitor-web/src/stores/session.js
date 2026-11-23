import { reactive } from 'vue'
import { offlineControlMessage } from '../offline.js'
import { registerRequest } from '../observability.js'
import { createRequestId, isDangerousPath, timeoutStage, withRequestId } from '../reliability.js'
import { consoleVersion } from '../version.js'

export const session = reactive({
  ready: false,
  user: null,
  csrf: '',
  version: consoleVersion,
  retryCount: 0,
  requestLog: [],
  // 二因素挑战状态：口令校验通过但动态码尚未验证时为 true。
  twoFactorRequired: false,
  twoFactorMessage: '',
  twoFactorSetupRequired: false,
})

let sessionEpoch = 0
function clearIdentity() {
  sessionEpoch += 1
  Object.assign(session, {
    user: null, csrf: '', role: '', permissions: [], displayName: '',
    mustChangePassword: false, twoFactorRequired: false, twoFactorMessage: '', twoFactorSetupRequired: false,
  })
}

export class ApiError extends Error {
  constructor(message, { status = 0, code = '', data = null, category = 'api', replayed = false } = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.data = data
    this.category = category
    this.replayed = Boolean(replayed)
  }
}

/** 推断错误类别：网络 / 接口 / 超时 / 业务拒绝。 */
function categorizeError({ code = '', status = 0 } = {}) {
  if (code === 'REQUEST_TIMEOUT' || code === 'REQUEST_CANCELLED') return 'timeout'
  if (code === 'NETWORK_ERROR') return 'network'
  if (status === 401 || status === 403) return 'api'
  if (code) return 'business'
  return 'api'
}

/** 保存失败的简明中文原因：网络、超时、会话/权限或服务拒绝；不透出底层错误详情。 */
export function saveFailureReason(cause) {
  const status = Number(cause?.status) || 0
  const category = cause?.category || ''
  const code = cause?.code || ''
  if (category === 'timeout' || code === 'REQUEST_TIMEOUT' || code === 'REQUEST_CANCELLED') return '请求超时，请稍后重试'
  if (category === 'network' || code === 'NETWORK_ERROR' || code === 'OFFLINE_BLOCKED') return '网络不可用，请恢复网络后重试'
  if (status === 401 || status === 403) return '会话已失效或权限不足，请重新登录后重试'
  return '服务拒绝，请稍后重试'
}

/** 记录请求耗时（不含任何请求体/响应体，避免凭据泄漏）。 */
function recordRequest(path, ms, ok, category) {
  session.requestLog.push({ path, ms, ok, category })
  if (session.requestLog.length > 200) {
    session.requestLog.splice(0, session.requestLog.length - 200)
  }
  registerRequest(path, ms, ok, category)
}

/** 读取幂等回放标记；响应缺少 headers 时按未回放处理。 */
function isReplayed(response) {
  try {
    return response?.headers?.get?.('X-Console-Replayed') === 'true'
  } catch {
    return false
  }
}

export async function api(path, body, method = body === undefined ? 'GET' : 'POST', { signal } = {}) {
  if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError')
  const requestEpoch = sessionEpoch
  const command = path.startsWith('devices/')
  const dangerous = isDangerousPath(path, method)
  const upload = body instanceof FormData
  // 离线时禁止下发设备控制与 OTA 激活，避免把未送达的操作误判为已执行。
  const offline = offlineControlMessage(path, method)
  if (offline) {
    recordRequest(path, 0, false, 'network')
    throw new ApiError(offline, { code: 'OFFLINE_BLOCKED', category: 'network' })
  }
  const started = Date.now()
  const controller = new AbortController()
  const abortFromCaller = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', abortFromCaller)
  }
  const timer = setTimeout(() => controller.abort(), upload ? 120_000 : command ? 50_000 : 5_000)
  const options = { credentials: 'same-origin', cache: 'no-store', signal: controller.signal, headers: {} }
  if (session.version) options.headers['X-Console-Version'] = session.version
  const requestId = createRequestId()
  options.headers['X-Console-Request-ID'] = requestId

  if (body !== undefined || method !== 'GET') {
    options.method = method
    options.headers = upload
      ? { ...options.headers, 'X-Console-CSRF': session.csrf }
      : { ...options.headers, 'Content-Type': 'application/json', 'X-Console-CSRF': session.csrf }
    options.body = upload ? body : JSON.stringify(withRequestId(body, requestId))
    const suppliedRequestId = body?.request_id
    if (typeof suppliedRequestId === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(suppliedRequestId)) {
      options.headers['X-Console-Request-ID'] = suppliedRequestId
    }
  }

  try {
    const response = await fetch('/api/' + path, options)
    if (response.status === 401 && !path.startsWith('login') && requestEpoch === sessionEpoch) {
      clearIdentity()
    }
    const result = await response.json()
    recordRequest(path, Date.now() - started, response.ok, categorizeError({ status: response.status }))
    if (!response.ok) {
      const code = typeof result.code === 'string' ? result.code : ''
      const stage = timeoutStage(code)
      throw new ApiError(result.error || '请求失败，请重试。', {
        status: response.status,
        code,
        data: result,
        category: stage ? 'timeout' : categorizeError({ code, status: response.status }),
        replayed: isReplayed(response),
      })
    }
    // 幂等回放：服务端已执行过同一 request_id，本次直接返回既有结果，不重复下发设备命令。
    return isReplayed(response)
      ? { ...result, replayed: true }
      : result
  } catch (error) {
    // 外部 signal 的取消属于调用方主动中止：保留原始 AbortError，不伪装成接口失败。
    if (signal?.aborted && !(error instanceof ApiError)) throw error
    if (error instanceof ApiError) {
      if (error.category === 'network' || error.category === 'timeout') {
        recordRequest(path, Date.now() - started, false, error.category)
      }
      throw error
    }
    if (controller.signal.aborted || error instanceof TypeError || error instanceof SyntaxError) {
      session.retryCount += 1
      const stage = timeoutStage(controller.signal.aborted ? 'BROWSER_TIMEOUT' : 'MQTT_DELIVERY_TIMEOUT')
      recordRequest(path, Date.now() - started, false, controller.signal.aborted ? 'timeout' : 'network')
      throw new ApiError(
        dangerous ? stage.message : command ? '设备数据暂时无法确认，请查看操作记录和最新上报。' : '暂时无法连接本机服务',
        {
          code: controller.signal.aborted ? stage.code : 'NETWORK_ERROR',
          category: controller.signal.aborted ? 'timeout' : 'network',
          data: { request_id: options.headers['X-Console-Request-ID'], stage: stage.label },
          replayed: false,
        },
      )
    }
    recordRequest(path, Date.now() - started, false, 'api')
    throw error
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', abortFromCaller)
  }
}

export async function restore() {
  const identity = await api('session')
  if (!identity.user) clearIdentity()
  else sessionEpoch += 1
  Object.assign(session, identity, { ready: true })
}

export async function signIn(username, password) {
  const result = await api('login', { username, password })
  if (result?.twoFactorRequired) {
    // 口令已通过但还缺动态码：保持未登录状态，等用户补齐验证码。
    session.twoFactorRequired = true
    session.twoFactorMessage = result.message || '请输入动态验证码完成登录。'
    return { twoFactorRequired: true, message: session.twoFactorMessage }
  }
  sessionEpoch += 1
  Object.assign(session, result, { twoFactorRequired: false, twoFactorMessage: '' })
  return result
}

/** 提交动态验证码或一次性恢复码，补齐完整会话。 */
export async function verifyTwoFactor(code) {
  const result = await api('login/two-factor', { code })
  sessionEpoch += 1
  Object.assign(session, result, { twoFactorRequired: false, twoFactorMessage: '' })
  return result
}

export async function signOut() {
  await api('logout', {})
  clearIdentity()
}
