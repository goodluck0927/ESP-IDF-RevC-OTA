export function roleName(device) {
  return device?.name || device?.role || '未知设备'
}
export const fields = {
  temperature: ['空气温度', '°C'],
  humidity: ['空气湿度', '%RH'],
  illuminance: ['光照强度', 'lx'],
  co2: ['二氧化碳', 'ppm'],
  soil_temperature: ['土壤温度', '°C'],
  soil_moisture: ['土壤湿度', '%'],
}

// 判定本机是否处于新鲜的统一阈值：与主板时钟采样的 15 秒窗口一致，与温度/湿度快速采集对齐，用于离线快照处理。
export const STALE_MS = 15000

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})
const readingFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })
const metricFormat = new Intl.NumberFormat('zh-CN')

export function stamp(time) {
  return time ? timeFormat.format(time) : '—'
}
export function endpoint({ readings, connector, address }) {
  let label = '采集端点'
  if ('temperature' in readings || 'humidity' in readings) label = '空气环境站'
  else if ('illuminance' in readings) label = '光照'
  else if ('co2' in readings) label = '二氧化碳'
  else if ('soil_moisture' in readings || 'soil_temperature' in readings) label = '土壤环境站'
  return label + ' · ' + connector + ' / ' + address
}
export function number(value) {
  return Number.isFinite(value) ? readingFormat.format(value) : '—'
}
export function telemetryStatus(device, { stale = false, link = true } = {}) {
  if (!device.seen) return '从未上报'
  if (stale) return '快照 · 状态待确认'
  if (device.connected === false) return '离线'
  if (!link || !device.fresh) return '数据已过期'
  return '在线'
}

export function deviceStatus(device) {
  if (device.fresh) return '在线'
  if (device.seen) return '上报延迟'
  return device.configured ? '等待上报' : '未配置'
}

// 毫秒时长：00 毫秒 / 4.0 秒 / 2 分 05 秒。非有限或负输入返回空串，旧版会话内 timing 字段自动退化为纯中文表达。
export function dur(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return Math.round(ms) + ' 毫秒'
  if (ms < 60000) return (ms / 1000).toFixed(1) + ' 秒'
  return Math.floor(ms / 60000) + ' 分 ' + String(Math.floor((ms % 60000) / 1000)).padStart(2, '0') + ' 秒'
}
// 距最近上报的相对时差：00 秒 / 4.0 分钟 / 2 小时 05 分钟前；从未上报时给出等待文案。
export function age(seen, now) {
  if (!seen) return '等待首次上报'
  const seconds = Math.max(0, Math.floor((now - seen) / 1000))
  if (seconds < 60) return seconds + ' 秒前'
  if (seconds < 3600) return Math.floor(seconds / 60) + ' 分 ' + String(seconds % 60).padStart(2, '0') + ' 秒前'
  return Math.floor(seconds / 3600) + ' 小时 ' + String(Math.floor((seconds % 3600) / 60)).padStart(2, '0') + ' 分钟前'
}
// 传感器采集节奏摘要：取最近 60 个有效间隔的 p95；采样为空或字段缺失时返回空串（保留离线后恢复的正常显示）。
export function cadence(timing) {
  if (!timing || !timing.intervalCount || !Number.isFinite(timing.p95GapMs)) return ''
  return 'p95 ' + dur(timing.p95GapMs)
}
// 网关连接细节摘要：仅展示 MQTT 鉴权变化对通信链路时回复零点的影响统计，不做告警诊断或物理环境解读。
export function sessionNote(timing) {
  if (!timing) return ''
  const bits = []
  if (timing.sessionChanges) bits.push('鉴权变化 ' + timing.sessionChanges)
  if (timing.uptimeBacksteps) bits.push('运行回退 ' + timing.uptimeBacksteps)
  return bits.join(' · ')
}

// ===== 第三轮：等宽数字与趋势排版 =====

/**
 * 等宽数字排版：数字使用 tabular-nums，单位弱化显示。
 * @param {number} value 数值
 * @param {string} [unit] 单位
 * @param {number} [decimals] 小数位数
 */
export function formatMetricValue(value, unit = '', decimals) {
  if (!Number.isFinite(value)) return '—'
  const formatter = decimals === undefined
    ? metricFormat
    : new Intl.NumberFormat('zh-CN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
  const text = formatter.format(value)
  return unit ? `${text} ${unit}` : text
}

/**
 * 趋势差值：返回“较上次 +0.6°C”与方向。
 */
export function formatTrendDelta(prev, next, unit = '') {
  if (!Number.isFinite(prev) || !Number.isFinite(next)) {
    return { text: '较上次 —', direction: 'flat' }
  }
  const delta = next - prev
  let direction = 'flat'
  if (delta > 0) direction = 'up'
  else if (delta < 0) direction = 'down'
  const sign = delta > 0 ? '+' : delta < 0 ? '-' : ''
  const text = delta === 0
    ? '较上次持平'
    : `较上次 ${sign}${formatMetricValue(Math.abs(delta), unit, 1)}`
  return { text, direction }
}

/**
 * 相对时间：“3 分钟前”。
 */
export function formatRelativeTime(iso, now = Date.now()) {
  if (!iso) return '从未'
  const time = typeof iso === 'number' ? iso : Date.parse(iso)
  if (!Number.isFinite(time)) return '时间未知'
  const seconds = Math.max(0, Math.floor((now - time) / 1000))
  if (seconds < 5) return '刚刚'
  if (seconds < 60) return `${seconds} 秒前`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`
  return `${Math.floor(seconds / 86400)} 天前`
}

/**
 * 数据快照时间：“快照时间 HH:mm:ss”。
 */
export function formatStaleSince(iso) {
  if (!iso) return ''
  const time = typeof iso === 'number' ? iso : Date.parse(iso)
  if (!Number.isFinite(time)) return ''
  return '快照时间 ' + timeFormat.format(new Date(time))
}
