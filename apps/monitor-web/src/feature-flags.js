/**
 * 分阶段发布用的功能开关。
 *
 * 原则：
 * 1. 实时监控与设备控制属于核心能力，永久开启，任何开关都不能停用；
 * 2. 其余新功能默认开启，出问题时可在系统管理页即时停用并立即生效；
 * 3. 开关状态只保存在本机浏览器，不包含任何凭据；
 * 4. 读取开关不产生副作用，缺失或损坏的本地存储按默认值回退。
 */

export const FLAG_STORAGE_KEY = 'revc.feature-flags'

/** 核心能力开关：不允许被停用。 */
export const CORE_FLAGS = Object.freeze({
  realtimeMonitoring: '实时监控',
  deviceControl: '设备控制',
})

export const DEFAULT_FLAGS = Object.freeze({
  realtimeMonitoring: true,
  deviceControl: true,
  commandPalette: true,
  dataQualityMarks: true,
  reconnectHint: true,
  regionMap: true,
  anomalyDetection: true,
  diagnosticExport: true,
  sceneAutomation: true,
  notificationCenter: true,
})

export const FLAG_LABELS = Object.freeze({
  realtimeMonitoring: '实时监控',
  deviceControl: '设备控制',
  commandPalette: '全局命令面板',
  dataQualityMarks: '数据质量标记',
  reconnectHint: '断线重连提示',
  regionMap: '区域拓扑视图',
  anomalyDetection: '异常检测',
  diagnosticExport: '诊断包导出',
  sceneAutomation: '自动化场景',
  notificationCenter: '通知中心',
})

function readStorage(storage) {
  if (!storage) return {}
  try {
    const raw = storage.getItem(FLAG_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeStorage(storage, value) {
  if (!storage) return false
  try {
    storage.setItem(FLAG_STORAGE_KEY, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}

/** 归一化开关集合：只保留已知键，核心能力强制开启。 */
export function normalizeFlags(input = {}) {
  const flags = { ...DEFAULT_FLAGS }
  for (const key of Object.keys(DEFAULT_FLAGS)) {
    if (Object.prototype.hasOwnProperty.call(input, key)) {
      flags[key] = Boolean(input[key])
    }
  }
  for (const key of Object.keys(CORE_FLAGS)) flags[key] = true
  return flags
}

export function createFlagStore({ storage = globalThis.localStorage } = {}) {
  let flags = normalizeFlags(readStorage(storage))
  const listeners = new Set()

  function notify() {
    for (const listener of listeners) {
      try {
        listener({ ...flags })
      } catch {
        /* 监听器异常不影响其他订阅者 */
      }
    }
  }

  return {
    get all() {
      return { ...flags }
    },
    isEnabled(name) {
      return Boolean(flags[name])
    },
    set(name, enabled) {
      if (!Object.prototype.hasOwnProperty.call(DEFAULT_FLAGS, name)) return false
      if (Object.prototype.hasOwnProperty.call(CORE_FLAGS, name)) return false
      flags = normalizeFlags({ ...flags, [name]: Boolean(enabled) })
      writeStorage(storage, flags)
      notify()
      return true
    },
    toggle(name) {
      return this.set(name, !flags[name])
    },
    reset() {
      flags = normalizeFlags({})
      writeStorage(storage, flags)
      notify()
      return { ...flags }
    },
    reload() {
      flags = normalizeFlags(readStorage(storage))
      notify()
      return { ...flags }
    },
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

export const flagStore = createFlagStore()

export function isEnabled(name) {
  return flagStore.isEnabled(name)
}
