import { reactive } from 'vue'

/**
 * 统一业务状态机：空闲 / 请求中 / 等待设备回报 / 成功 / 失败 / 超时 / 已取消。
 * 登录、连接、数据刷新、设备控制、规则执行和 OTA 升级共用同一套状态语义。
 */
export const STATUS = {
  IDLE: 'idle',
  PENDING: 'pending',
  WAITING: 'waiting',
  SUCCESS: 'success',
  FAILED: 'failed',
  TIMEOUT: 'timeout',
  CANCELLED: 'cancelled',
}

const LABELS = {
  [STATUS.IDLE]: '空闲',
  [STATUS.PENDING]: '请求中',
  [STATUS.WAITING]: '等待设备回报',
  [STATUS.SUCCESS]: '成功',
  [STATUS.FAILED]: '失败',
  [STATUS.TIMEOUT]: '超时',
  [STATUS.CANCELLED]: '已取消',
}

/**
 * 合法转换表：
 * 任意状态 -> pending / waiting / failed / cancelled
 * pending / waiting -> success / failed / timeout / cancelled
 * 终态 -> idle（重置）或 pending（重试）
 */
const ALLOWED = {
  [STATUS.IDLE]: [STATUS.PENDING, STATUS.WAITING, STATUS.FAILED, STATUS.CANCELLED],
  [STATUS.PENDING]: [STATUS.WAITING, STATUS.SUCCESS, STATUS.FAILED, STATUS.TIMEOUT, STATUS.CANCELLED],
  [STATUS.WAITING]: [STATUS.PENDING, STATUS.SUCCESS, STATUS.FAILED, STATUS.TIMEOUT, STATUS.CANCELLED],
  [STATUS.SUCCESS]: [STATUS.IDLE, STATUS.PENDING],
  [STATUS.FAILED]: [STATUS.IDLE, STATUS.PENDING],
  [STATUS.TIMEOUT]: [STATUS.IDLE, STATUS.PENDING],
  [STATUS.CANCELLED]: [STATUS.IDLE, STATUS.PENDING],
}

function normalize(status) {
  return Object.prototype.hasOwnProperty.call(ALLOWED, status) ? status : STATUS.IDLE
}

/**
 * 创建响应式状态机实例。
 * @returns {{ status: string, label: string, set(target: string): boolean, transition(target: string): boolean, reset(): boolean }}
 */
export function createStatusMachine(initialStatus = STATUS.IDLE) {
  const initial = normalize(initialStatus)
  const machine = reactive({ status: initial, label: LABELS[initial] })

  const apply = (target) => {
    const next = normalize(target)
    machine.status = next
    machine.label = LABELS[next]
  }

  /** 强制设置状态（初始化、重置等场景使用）。 */
  const set = (target) => {
    apply(target)
    return true
  }

  /** 校验并切换状态，非法转换返回 false，不抛错。 */
  const transition = (target) => {
    const next = normalize(target)
    if (!ALLOWED[machine.status].includes(next)) return false
    apply(next)
    return true
  }

  /** 回到空闲状态。 */
  const reset = () => set(STATUS.IDLE)

  Object.assign(machine, { set, transition, reset })
  return machine
}

/**
 * 给 Promise 附加超时语义。超时后回调 onTimeout 并 reject（REQUEST_TIMEOUT）；
 * cancel() 主动取消时 reject（REQUEST_CANCELLED），避免等待方永久挂起。
 * @returns {[Promise, cancel: () => void]}
 */
export function withTimeout(promise, ms, onTimeout) {
  let settled = false
  let timer = null
  let rejectPromise

  const wrapped = new Promise((resolve, reject) => {
    rejectPromise = reject
    const finish = (settle, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      settle(value)
    }

    timer = setTimeout(() => {
      if (typeof onTimeout === 'function') onTimeout()
      finish(reject, new Error('REQUEST_TIMEOUT'))
    }, ms)

    Promise.resolve(promise).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    )

    const cancel = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error('REQUEST_CANCELLED'))
    }
  })

  wrapped.cancel = () => {
    if (!settled) {
      settled = true
      clearTimeout(timer)
      rejectPromise(new Error('REQUEST_CANCELLED'))
    }
  }

  return [wrapped, wrapped.cancel]
}

/**
 * 防重复提交包装器。锁定期间再次调用 fn 返回 undefined，不重复执行。
 *
 * 采用「代际锁」语义：每次真正执行都会拿到一个新的代际号。
 * - release() 让当前代际失效并立即放行下一次调用；
 * - 旧任务的 finally 只释放自己仍持有的那一代，晚到的 finally 不会误解锁后来启动的新任务；
 * - 正常完成（resolve / reject）仍释放自己持有的锁，保证失败后可重试。
 * @returns {(...args: any[]) => Promise<any> | undefined}
 */
export function guardDuplicate(fn) {
  let generation = 0
  let locked = false
  const guarded = async (...args) => {
    if (locked) return undefined
    locked = true
    const own = ++generation
    try {
      return await fn(...args)
    } finally {
      // 只有仍持有当前代际时才解锁，避免旧任务的 finally 解锁后来启动的新任务。
      if (generation === own) locked = false
    }
  }
  /** 手动释放锁（例如操作取消后立即允许重试）。 */
  guarded.release = () => {
    // 让当前代际失效：立即允许下一次调用，同时旧任务的 finally 不再能影响新任务。
    generation += 1
    locked = false
  }
  return guarded
}

/**
 * 判断最近一次结果是否与当前操作目标匹配，用于并发操作冲突语义。
 * @param {{device?: string, version?: string}} lastResult 最近一次操作结果
 * @param {{device?: string, version?: string}} expected 本次操作目标
 * @returns {{conflict: boolean, message: string}}
 */
export function describeConflict(lastResult, expected) {
  const last = lastResult || {}
  const target = expected || {}

  if (last.device && target.device && last.device !== target.device) {
    return { conflict: true, message: `操作结果属于“${last.device}”，与当前目标“${target.device}”不匹配` }
  }
  if (last.version && target.version && last.version !== target.version) {
    return { conflict: true, message: `操作结果版本为 ${last.version}，与目标版本 ${target.version} 不一致` }
  }
  return { conflict: false, message: '' }
}
