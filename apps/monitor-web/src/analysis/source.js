import { computed, onMounted, onUnmounted, ref } from 'vue'
import { api } from '../stores/session.js'
import { createRetryController } from '../data-quality.js'

const EMPTY = {
  now: 0,
  devices: [],
  sensors: [],
  events: [],
  rules: [],
  sensorLink: false,
  sensorsConfigured: false,
}

/**
 * 分析工作区的数据来源。
 * 优先使用父级传入的 props；未传入时自行轮询 /api/dashboard。
 * 后台标签页暂停轮询，恢复可见后立即同步；断线时保留最后一次快照并标记为过期。
 */
export function useDashboardSource(props, options = {}) {
  const intervalMs = options.intervalMs ?? 2000
  const staleMs = options.staleMs ?? 15_000
  const clock = ref(Date.now())
  const snapshot = ref({ ...EMPTY })
  const connected = ref(false)
  const syncing = ref(false)
  const error = ref('')
  const updatedAt = ref(0)
  const reconnect = ref({ attempt: 0, nextAttemptAt: 0, nextDelayMs: 0 })

  let timer = null
  let ticker = null
  let alive = true
  const retry = createRetryController({ baseMs: intervalMs, maxMs: Math.max(intervalMs, 30_000) })

  const external = computed(() => Array.isArray(props?.devices) && props.devices.length > 0)
  const dashboard = computed(() => (external.value ? { ...EMPTY, ...(props.dashboard || {}) } : snapshot.value))
  const devices = computed(() => (external.value ? props.devices : snapshot.value.devices || []))
  const now = computed(() => (external.value ? props.now || Date.now() : Math.max(clock.value, snapshot.value.now || 0)))
  const stale = computed(() => Boolean(updatedAt.value) && Date.now() - updatedAt.value > staleMs)
  const snapshotAt = computed(() => updatedAt.value || snapshot.value.now || 0)

  async function pull() {
    if (!alive) return
    if (document.hidden) return
    syncing.value = true
    try {
      const reply = await api('dashboard')
      if (!alive) return
      snapshot.value = { ...EMPTY, ...(reply || {}) }
      updatedAt.value = Date.now()
      connected.value = true
      error.value = ''
      retry.recordSuccess()
      reconnect.value = { ...retry.state }
    } catch (e) {
      if (!alive) return
      connected.value = false
      error.value = e?.message || '暂时无法连接本机服务'
      retry.recordFailure()
      reconnect.value = { ...retry.state }
    } finally {
      syncing.value = false
      schedule(connected.value ? intervalMs : Math.max(intervalMs, retry.state.nextDelayMs))
    }
  }

  function schedule(delayMs = intervalMs) {
    if (!alive) return
    clearTimeout(timer)
    timer = setTimeout(pull, delayMs)
  }

  function onVisibilityChange() {
    if (document.hidden) {
      clearTimeout(timer)
      timer = null
      return
    }
    pull()
  }

  onMounted(() => {
    clock.value = Date.now()
    ticker = setInterval(() => {
      if (document.hidden) return
      clock.value = Date.now()
    }, 1000)
    document.addEventListener('visibilitychange', onVisibilityChange)
    if (!external.value) pull()
  })

  onUnmounted(() => {
    alive = false
    clearTimeout(timer)
    clearInterval(ticker)
    timer = null
    ticker = null
    document.removeEventListener('visibilitychange', onVisibilityChange)
  })

  return { dashboard, devices, now, connected, syncing, error, stale, snapshotAt, reconnect, refresh: pull }
}
