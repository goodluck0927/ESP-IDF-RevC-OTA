import { reactive } from 'vue'

/**
 * 联网状态：浏览器 online/offline 事件与 service worker 广播共同维护。
 *
 * 设计要点：
 * 1. 离线时禁止下发设备控制与 OTA 激活，避免用户误以为操作已送达设备；
 * 2. 恢复在线后只同步状态，不自动重放离线期间排队的危险操作；
 * 3. 状态变化只触发一次顶部提示，不做持续动画。
 */
export const network = reactive({
  online: true,
  changedAt: 0,
  recoveredAt: 0,
})

export const OFFLINE_CONTROL_MESSAGE = '当前处于离线状态，恢复网络后才能发送设备控制。'

let initialized = false

function setOnline(online) {
  const next = Boolean(online)
  if (network.online === next) return
  network.online = next
  network.changedAt = Date.now()
  if (next) network.recoveredAt = network.changedAt
}

/** 挂载联网监听，重复调用只会生效一次。 */
export function initNetworkWatch() {
  if (initialized || typeof window === 'undefined') return network
  initialized = true
  network.online = navigator.onLine !== false
  window.addEventListener('online', () => setOnline(true))
  window.addEventListener('offline', () => setOnline(false))
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', event => {
      const data = event.data
      if (data && data.type === 'network') setOnline(data.online)
    })
  }
  return network
}

// 必须有真实网络才能下发的写操作：继电器控制与 OTA 激活。
const CONTROL_PATHS = [
  /^devices\/[^/]+\/command$/,
  /^ota\/releases\/[^/]+\/activate$/,
]

/** 判断请求是否属于“设备控制”类操作。 */
export function isControlRequest(path, method) {
  if (!path || method === 'GET') return false
  return CONTROL_PATHS.some(pattern => pattern.test(path))
}

/**
 * 离线守卫：离线时返回拦截原因，在线时返回空字符串。
 * 由 api() 统一调用，所有控制入口（继电器、OTA）都会受到同一约束。
 */
export function offlineControlMessage(path, method) {
  if (network.online) return ''
  if (!isControlRequest(path, method)) return ''
  return OFFLINE_CONTROL_MESSAGE
}

initNetworkWatch()
