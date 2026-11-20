export const names = { lamp1: '灯泡 1', lamp2: '灯泡 2', fan: '风扇' }
export const fields = {
  temperature: ['空气温度', '°C'],
  humidity: ['空气湿度', '%RH'],
  illuminance: ['光照度', 'lx'],
  co2: ['二氧化碳', 'ppm'],
  soil_temperature: ['土壤温度', '°C'],
  soil_moisture: ['土壤湿度', '%'],
}
// 判定样本是否新鲜的统一阈值：与服务端快照的 15 秒口径一致，也用于继电器操作保护。
export const STALE_MS = 15000

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})
const readingFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })

export function stamp(time) {
  return time ? timeFormat.format(time) : '—'
}
export function endpoint({ readings, connector, address }) {
  let label = '采集端点'
  if ('temperature' in readings || 'humidity' in readings) label = '空气温湿度'
  else if ('illuminance' in readings) label = '光照'
  else if ('co2' in readings) label = '二氧化碳'
  else if ('soil_moisture' in readings || 'soil_temperature' in readings) label = '土壤温湿度'
  return label + ' · ' + connector + ' / ' + address
}
export function number(value) {
  return Number.isFinite(value) ? readingFormat.format(value) : '—'
}
export function deviceStatus(device) {
  if (device.fresh) return '在线'
  if (device.seen) return '上报超时'
  return device.configured ? '等待上报' : '待配置'
}

// 毫秒时长：800 毫秒 / 4.0 秒 / 2 分 05 秒。非法或缺失输入返回空串，旧后端无 timing 字段时自然退化为纯年龄展示。
export function dur(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return Math.round(ms) + ' 毫秒'
  if (ms < 60000) return (ms / 1000).toFixed(1) + ' 秒'
  return Math.floor(ms / 60000) + ' 分 ' + String(Math.floor((ms % 60000) / 1000)).padStart(2, '0') + ' 秒'
}
// 距某次上报的观测年龄：3 秒前 / 2 分 05 秒前 / 1 小时 05 分前；从未上报时给出等待文案。
export function age(seen, now) {
  if (!seen) return '等待首次上报'
  const seconds = Math.max(0, Math.floor((now - seen) / 1000))
  if (seconds < 60) return seconds + ' 秒前'
  if (seconds < 3600) return Math.floor(seconds / 60) + ' 分 ' + String(seconds % 60).padStart(2, '0') + ' 秒前'
  return Math.floor(seconds / 3600) + ' 小时 ' + String(Math.floor((seconds % 3600) / 60)).padStart(2, '0') + ' 分前'
}
// 采集节奏摘要：取近 60 个有效间隔的 p95；统计窗口为空或字段缺失时返回空串（兼容旧后端）。
export function cadence(timing) {
  if (!timing || !timing.intervalCount || !Number.isFinite(timing.p95GapMs)) return ''
  return 'p95 ' + dur(timing.p95GapMs)
}
// 继电器连接事实：只陈述 MQTT 会话变化与运行时钟回退的次数，不推断断电或物理重启。
export function sessionNote(timing) {
  if (!timing) return ''
  const bits = []
  if (timing.sessionChanges) bits.push('会话变化 ' + timing.sessionChanges)
  if (timing.uptimeBacksteps) bits.push('时钟回退 ' + timing.uptimeBacksteps)
  return bits.join(' · ')
}
