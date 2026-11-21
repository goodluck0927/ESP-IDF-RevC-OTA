export const TIME_SOURCE = {
  DEVICE: 'device',
  SERVER: 'server',
  BROWSER: 'browser',
}

export const QUALITY = {
  OK: 'ok',
  MISSING: 'missing',
  DUPLICATE: 'duplicate',
  OUT_OF_ORDER: 'out-of-order',
  STALE: 'stale',
  OUT_OF_RANGE: 'out-of-range',
  RESET: 'reset',
  SUSPECTED_FAULT: 'suspected-fault',
}

export const QUALITY_LABELS = {
  [QUALITY.OK]: '正常',
  [QUALITY.MISSING]: '数据缺失',
  [QUALITY.DUPLICATE]: '重复上报',
  [QUALITY.OUT_OF_ORDER]: '乱序上报',
  [QUALITY.STALE]: '上报超时',
  [QUALITY.OUT_OF_RANGE]: '数值越界',
  [QUALITY.RESET]: '设备重启',
  [QUALITY.SUSPECTED_FAULT]: '疑似故障',
}

const DEFAULT_LIMITS = {
  duplicateMs: 500,
  staleMs: 15_000,
  clockDriftMs: 120_000,
  sequenceResetJump: 10_000,
  faultCount: 4,
}

export function normalizeTimestamps({ deviceTime, receivedAt, displayedAt }) {
  const received = Number(receivedAt)
  const device = Number(deviceTime)
  const displayed = Number(displayedAt)
  return {
    deviceTime: Number.isFinite(device) ? device : null,
    receivedAt: Number.isFinite(received) ? received : null,
    displayedAt: Number.isFinite(displayed) ? displayed : null,
    source: TIME_SOURCE.SERVER,
  }
}

export function clockDriftMs({ deviceTime, receivedAt }) {
  if (!Number.isFinite(deviceTime) || !Number.isFinite(receivedAt)) return null
  return Math.abs(Number(deviceTime) - Number(receivedAt))
}

export function hasClockDrift({ deviceTime, receivedAt }, limitMs = DEFAULT_LIMITS.clockDriftMs) {
  const drift = clockDriftMs({ deviceTime, receivedAt })
  return drift !== null && drift > limitMs
}

/**
 * 建立单设备、单指标的时间线。只使用服务端接收时间作为历史顺序，
 * 设备时间只用于漂移提示，避免设备时钟跳变造成曲线回跳。
 */
export function createTimeline(initialPoints = [], limits = {}) {
  const config = { ...DEFAULT_LIMITS, ...limits }
  const points = new Map()
  let lastArrival = -Infinity
  let duplicateCount = 0
  let outOfOrderCount = 0
  let lastValues = []

  for (const point of initialPoints) addPoint(point)

  function qualityFor(point) {
    const arrival = Number(point?.receivedAt ?? point?.[0])
    const value = point?.value ?? point?.[1]
    if (!Number.isFinite(arrival)) return QUALITY.MISSING
    if (Number.isFinite(value) && !isFiniteRange(value)) return QUALITY.OUT_OF_RANGE
    if (arrival <= lastArrival) return QUALITY.OUT_OF_ORDER
    if (Number.isFinite(lastArrival) && arrival - lastArrival <= config.duplicateMs) return QUALITY.DUPLICATE
    return QUALITY.OK
  }

  function isFiniteRange(value) {
    return Number.isFinite(value) && Math.abs(value) < 1e12
  }

  function addPoint(point) {
    const arrival = Number(point?.receivedAt ?? point?.[0])
    const value = point?.value ?? point?.[1]
    if (!Number.isFinite(arrival)) return { accepted: false, quality: QUALITY.MISSING }

    let quality = qualityFor(point)
    const bucket = Math.floor(arrival / config.duplicateMs)
    if (quality === QUALITY.OUT_OF_ORDER) {
      // 时间倒退的样本只修正同槽样本，不允许历史曲线整体回跳。
      if (points.get(bucket)) {
        duplicateCount += 1
        return { accepted: false, quality: QUALITY.DUPLICATE }
      }
      quality = QUALITY.OUT_OF_ORDER
    }

    if (quality === QUALITY.DUPLICATE) {
      // 同一采样窗口内的重复上报：以最新到达的样本为准，与后端粗采样口径一致；
      // 只有比已存样本更旧的迟到数据才被丢弃，避免历史被旧值覆盖。
      duplicateCount += 1
      const existing = points.get(bucket)
      if (existing && existing.arrival >= arrival) {
        return { accepted: false, quality: QUALITY.DUPLICATE }
      }
    }

    const stored = {
      arrival,
      value: Number.isFinite(value) ? value : null,
      quality,
      deviceTime: Number.isFinite(point?.deviceTime) ? Number(point.deviceTime) : null,
      receivedAt: arrival,
    }
    points.set(bucket, stored)
    if (arrival > lastArrival) lastArrival = arrival
    if (quality === QUALITY.OUT_OF_ORDER) outOfOrderCount += 1
    if (Number.isFinite(value)) {
      lastValues.push(value)
      if (lastValues.length > 8) lastValues.shift()
    }
    return { accepted: true, quality }
  }

  return {
    addPoint,
    points: () => [...points.values()].sort((a, b) => a.arrival - b.arrival),
    stats: () => ({
      duplicateCount,
      outOfOrderCount,
      resetSuspected: lastValues.filter((value) => value === 0).length >= config.faultCount,
    }),
  }
}

export function timelineSeries(timeline) {
  return timeline.points().map(point => [point.arrival, point.value])
}

/**
 * 生成断线重连提示文案：明确重连次数与下一次尝试时间，避免用户把静默轮询
 * 误判成“控制台已停止工作”。没有失败记录时返回空串，界面保持安静。
 */
export function describeReconnect({ attempt = 0, nextAttemptAt = 0, now = Date.now } = {}) {
  const tries = Math.max(0, Number(attempt) || 0)
  if (tries <= 0) return ''
  const at = Number(nextAttemptAt) || 0
  if (!at) return `连接中断 · 已重试 ${tries} 次`
  const clock = new Date(at)
  if (Number.isNaN(clock.getTime())) return `连接中断 · 已重试 ${tries} 次`
  const time = clock.toLocaleTimeString('zh-CN', { hour12: false })
  const current = typeof now === 'function' ? Number(now()) || 0 : Number(now) || 0
  const seconds = Math.max(0, Math.ceil((at - current) / 1000))
  return `连接中断 · 已重试 ${tries} 次 · 下次尝试 ${time}（${seconds} 秒后）`
}

export function nextRetryDelayMs(attempt, { baseMs = 1000, maxMs = 30_000, factor = 2 } = {}) {
  const safeAttempt = Math.max(0, Number(attempt) || 0)
  const delay = Math.min(maxMs, baseMs * factor ** safeAttempt)
  return Number.isFinite(delay) ? delay : maxMs
}

export function createRetryController({ baseMs = 1000, maxMs = 30_000, factor = 2, now = Date.now } = {}) {
  let attempt = 0
  let nextAttemptAt = 0

  return {
    recordSuccess() {
      attempt = 0
      nextAttemptAt = 0
    },
    recordFailure() {
      const delay = nextRetryDelayMs(attempt, { baseMs, maxMs, factor })
      attempt += 1
      nextAttemptAt = now() + delay
    },
    get state() {
      return { attempt, nextAttemptAt, nextDelayMs: Math.max(0, nextAttemptAt - now()) }
    },
  }
}

export function createBackoffScheduler({ baseMs = 1000, maxMs = 30_000, factor = 2, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout } = {}) {
  const controller = createRetryController({ baseMs, maxMs, factor })
  let timer = null

  return {
    controller,
    schedule(callback) {
      if (timer) clearTimeoutFn(timer)
      const delay = Math.max(0, controller.state.nextDelayMs || baseMs)
      timer = setTimeoutFn(() => {
        timer = null
        callback()
      }, delay)
    },
    cancel() {
      if (timer) clearTimeoutFn(timer)
      timer = null
    },
  }
}
