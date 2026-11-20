import { reactive } from 'vue'

export const session = reactive({ ready: false, user: null, csrf: '' })

export class ApiError extends Error {
  constructor(message, { status = 0, code = '', data = null } = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.data = data
  }
}

export async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
  const command = path.startsWith('devices/')
  const upload = body instanceof FormData
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), upload ? 120_000 : command ? 50_000 : 5_000)
  const options = { credentials: 'same-origin', cache: 'no-store', signal: controller.signal }
  if (body !== undefined || method !== 'GET') {
    options.method = method
    options.headers = upload
      ? { 'X-Console-CSRF': session.csrf }
      : { 'Content-Type': 'application/json', 'X-Console-CSRF': session.csrf }
    options.body = upload ? body : JSON.stringify(body)
  }

  try {
    const response = await fetch('/api/' + path, options)
    if (response.status === 401 && path !== 'login') {
      Object.assign(session, { user: null, csrf: '' })
    }
    const result = await response.json()
    if (!response.ok) {
      throw new ApiError(result.error || '请求未完成，请稍后重试', {
        status: response.status,
        code: typeof result.code === 'string' ? result.code : '',
        data: result,
      })
    }
    return result
  } catch (error) {
    if (controller.signal.aborted || error instanceof TypeError || error instanceof SyntaxError) {
      throw new ApiError(
        command ? '设备回执尚待核对，请查看操作记录和最新上报' : '暂时无法连接本机服务',
        { code: controller.signal.aborted ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR' },
      )
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

export async function restore() {
  Object.assign(session, await api('session'), { ready: true })
}

export async function signIn(username, password) {
  Object.assign(session, await api('login', { username, password }))
}

export async function signOut() {
  await api('logout', {})
  Object.assign(session, { user: null, csrf: '' })
}
