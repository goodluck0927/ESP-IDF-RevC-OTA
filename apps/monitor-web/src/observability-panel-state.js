// 系统成熟度面板专用：只被异步加载的 ObservabilityPanel 引用，避免增加首屏依赖。

/** 加载代次协调器：同一时刻只有一次加载在飞，重入合并到当前这一次。 */
export function createLoadCoordinator(onPendingChange = () => {}) {
  let current = null

  return {
    start(task, { afterWrite = false } = {}) {
      if (current) {
        if (afterWrite && current.started) current.refreshQueued = true
        return current.promise
      }
      const batch = { started: false, refreshQueued: false }
      const token = { isCurrent: () => current === batch }
      batch.promise = Promise.resolve().then(async () => {
        let result
        try {
          while (token.isCurrent()) {
            batch.started = true
            batch.refreshQueued = false
            result = await task(token)
            if (!batch.refreshQueued) break
          }
          return result
        } finally {
          if (token.isCurrent()) {
            current = null
            onPendingChange(false)
          }
        }
      })
      current = batch
      onPendingChange(true)
      return batch.promise
    },
    cancel() {
      if (!current) return
      current = null
      onPendingChange(false)
    },
    get pending() {
      return current !== null
    },
  }
}

/** 非 Error 拒绝也提供稳定、可读的失败信息，绝不写入 undefined。 */
export function readableError(reason, fallback = '请求失败，请稍后重试。') {
  if (typeof reason?.message === 'string' && reason.message.trim()) return reason.message
  if (typeof reason === 'string' && reason.trim()) return reason
  return fallback
}

const LOAD_LABELS = ['系统总览', '安全巡检', '数据生命周期', '恢复能力总览', 'AI 运营']

/** 汇总一次加载中真正失败的请求；全部成功时返回空字符串。 */
export function loadFailureMessage(results, labels = LOAD_LABELS) {
  const failed = []
  results.forEach((result, index) => {
    if (result?.status === 'rejected') failed.push({ label: labels[index] || `第 ${index + 1} 项`, reason: result.reason })
  })
  if (!failed.length) return ''
  return `以下指标读取失败：${failed.map(item => item.label).join('、')}。首个失败原因：${readableError(failed[0].reason, '原因未知，请查看本机服务日志。')}`
}
