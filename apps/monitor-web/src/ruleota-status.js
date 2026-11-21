import { reactive } from 'vue'

export const STATUS = Object.freeze({
  IDLE: 'idle',
  PENDING: 'pending',
  WAITING: 'waiting',
  SUCCESS: 'success',
  FAILED: 'failed',
  TIMEOUT: 'timeout',
  CANCELLED: 'cancelled',
})

const LABELS = Object.freeze({
  [STATUS.IDLE]: '空闲',
  [STATUS.PENDING]: '请求中',
  [STATUS.WAITING]: '等待设备回报',
  [STATUS.SUCCESS]: '成功',
  [STATUS.FAILED]: '失败',
  [STATUS.TIMEOUT]: '超时',
  [STATUS.CANCELLED]: '已取消',
})

const ALLOWED = {
  [STATUS.IDLE]: [STATUS.PENDING, STATUS.WAITING, STATUS.FAILED, STATUS.CANCELLED],
  [STATUS.PENDING]: [STATUS.WAITING, STATUS.SUCCESS, STATUS.FAILED, STATUS.TIMEOUT, STATUS.CANCELLED],
  [STATUS.WAITING]: [STATUS.SUCCESS, STATUS.FAILED, STATUS.TIMEOUT, STATUS.CANCELLED],
  [STATUS.SUCCESS]: [STATUS.IDLE, STATUS.PENDING, STATUS.WAITING],
  [STATUS.FAILED]: [STATUS.IDLE, STATUS.PENDING, STATUS.WAITING],
  [STATUS.TIMEOUT]: [STATUS.IDLE, STATUS.PENDING, STATUS.WAITING],
  [STATUS.CANCELLED]: [STATUS.IDLE, STATUS.PENDING, STATUS.WAITING],
}

export function createStatusMachine(initialStatus = STATUS.IDLE) {
  const machine = reactive({
    status: initialStatus,
    label: LABELS[initialStatus] || '空闲',
  })

  function set(target) {
    if (!Object.values(STATUS).includes(target)) return false
    if (!ALLOWED[machine.status].includes(target)) return false
    machine.status = target
    machine.label = LABELS[target]
    return true
  }

  function transition(target) {
    return set(target)
  }

  function reset() {
    return set(STATUS.IDLE)
  }

  return { status: machine.status, label: machine.label, set, transition, reset }
}

export function withTimeout(promise, ms, onTimeout) {
  const controller = new AbortController()
  let timer = null
  let settled = false

  timer = setTimeout(() => {
    if (settled) return
    settled = true
    if (typeof controller.abort === 'function') controller.abort()
    onTimeout?.()
  }, ms)

  const wrapped = Promise.resolve(promise)
    .finally(() => {
      settled = true
      clearTimeout(timer)
    })

  return [wrapped, () => {
    if (!settled) {
      settled = true
      clearTimeout(timer)
      controller.abort()
    }
  }]
}

export function guardDuplicate(fn) {
  let locked = false
  return (...args) => {
    if (locked) return Promise.resolve()
    locked = true
    const result = fn(...args)
    const release = () => {
      locked = false
    }
    if (result && typeof result.then === 'function') {
      return result.finally(release)
    }
    release()
    return Promise.resolve(result)
  }
}

export function describeConflict(lastResult, expected) {
  if (!lastResult) return false
  if (!expected) return false
  if (lastResult.release_id && expected.release_id && lastResult.release_id !== expected.release_id) {
    return true
  }
  if (lastResult.version && expected.version && lastResult.version !== expected.version) {
    return true
  }
  if (lastResult.target && expected.target && lastResult.target !== expected.target) {
    return true
  }
  return false
}
