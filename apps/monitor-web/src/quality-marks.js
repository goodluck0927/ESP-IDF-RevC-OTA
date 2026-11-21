/**
 * 数据质量标记（第五轮 · 数据质量与诊断能力）。
 *
 * 把服务端的采样序列转换成可展示的质量结论：
 *   正常 / 数据缺失 / 重复上报 / 乱序上报 / 上报超时 / 数值越界 / 设备重启 / 疑似故障。
 *
 * 质量标记只陈述观测事实（时间间隔、重复次数、取值范围、归零次数），
 * 不做确定性诊断，也不替用户下结论。
 */
import { QUALITY, QUALITY_LABELS } from './data-quality.js'

const DEFAULT_STALE_MS = 15_000
const DUPLICATE_MS = 500
const VALUE_LIMIT = 1e12

/** 质量 → 视觉色调。error 需要人工处理，warning 只需留意，ok 表示健康。 */
export const QUALITY_TONES = {
  [QUALITY.OK]: 'ok',
  [QUALITY.MISSING]: 'error',
  [QUALITY.DUPLICATE]: 'warning',
  [QUALITY.OUT_OF_ORDER]: 'warning',
  [QUALITY.STALE]: 'warning',
  [QUALITY.OUT_OF_RANGE]: 'error',
  [QUALITY.RESET]: 'warning',
  [QUALITY.SUSPECTED_FAULT]: 'error',
}

// 判定优先级：越靠前越需要人工介入。
const PRECEDENCE = [
  QUALITY.OUT_OF_RANGE,
  QUALITY.MISSING,
  QUALITY.STALE,
  QUALITY.RESET,
  QUALITY.OUT_OF_ORDER,
  QUALITY.DUPLICATE,
]

function pickWorse(current, candidate) {
  if (!candidate || candidate === QUALITY.OK) return current
  if (!current || current === QUALITY.OK) return candidate
  const currentRank = PRECEDENCE.indexOf(current)
  const candidateRank = PRECEDENCE.indexOf(candidate)
  if (candidateRank === -1) return current
  if (currentRank === -1) return candidate
  return candidateRank < currentRank ? candidate : current
}

/**
 * 汇总单条指标序列的质量。
 * @param {Array<[number, number]>} series 服务端接收时间 + 数值
 */
export function summarizeField(series, { now = Date.now(), staleMs = DEFAULT_STALE_MS, limits = {} } = {}) {
  const points = Array.isArray(series) ? series : []
  const duplicateWindow = Number(limits.duplicateMs) > 0 ? Number(limits.duplicateMs) : DUPLICATE_MS
  // 单次扫描完成全部判定：控制台每秒刷新一次，这里不做 Map/排序等额外分配，
  // 避免长时间运行时的 GC 压力随端点数量放大。
  let samples = 0
  let duplicateCount = 0
  let outOfOrderCount = 0
  let outOfRange = false
  let zeroRun = 0
  let maxZeroRun = 0
  let lastArrival = -Infinity
  let lastBucket = -Infinity
  let lastGoodAt = null
  let lastSeenArrival = null

  for (const point of points) {
    const arrival = Number(point?.[0])
    const value = Number(point?.[1])
    if (!Number.isFinite(arrival)) continue
    samples += 1
    const bucket = Math.floor(arrival / duplicateWindow)
    if (arrival <= lastArrival) {
      outOfOrderCount += 1
    } else if (arrival - lastArrival <= duplicateWindow || bucket === lastBucket) {
      duplicateCount += 1
    }
    if (arrival > lastArrival) lastArrival = arrival
    if (bucket !== lastBucket && arrival >= lastArrival) lastBucket = bucket
    if (Number.isFinite(value)) {
      if (Math.abs(value) >= VALUE_LIMIT) {
        outOfRange = true
      } else {
        lastGoodAt = arrival
      }
      if (value === 0) {
        zeroRun += 1
        if (zeroRun > maxZeroRun) maxZeroRun = zeroRun
      } else {
        zeroRun = 0
      }
    }
    lastSeenArrival = arrival
  }

  const resetSuspected = maxZeroRun >= (Number(limits.faultCount) > 0 ? Number(limits.faultCount) : 4)
  const last = lastSeenArrival === null ? null : { arrival: lastSeenArrival }

  let quality = QUALITY.OK
  if (!samples) quality = QUALITY.MISSING
  if (outOfRange) quality = pickWorse(quality, QUALITY.OUT_OF_RANGE)
  if (last && now - last.arrival > staleMs) quality = pickWorse(quality, QUALITY.STALE)
  if (resetSuspected) quality = pickWorse(quality, QUALITY.RESET)
  if (outOfOrderCount) quality = pickWorse(quality, QUALITY.OUT_OF_ORDER)
  if (duplicateCount) quality = pickWorse(quality, QUALITY.DUPLICATE)

  return {
    quality,
    label: QUALITY_LABELS[quality] || quality,
    tone: QUALITY_TONES[quality] || 'ok',
    // samples 是去重后的有效采样数，scanned 是收到的原始点数。
    samples: Math.max(0, samples - duplicateCount),
    scanned: samples,
    duplicateCount,
    outOfOrderCount,
    resetSuspected,
    lastGoodAt,
    lastArrival: last ? last.arrival : null,
    staleMs: last ? Math.max(0, now - last.arrival) : null,
  }
}

/**
 * 汇总一个采集端点的全部指标，输出整体质量与逐指标明细。
 */
export function summarizeSensor(sensor, { now = Date.now(), staleMs = DEFAULT_STALE_MS, limits = {} } = {}) {
  const series = sensor?.series ?? {}
  const fields = Object.keys(series)
  const perField = {}
  let quality = QUALITY.OK
  let duplicateCount = 0
  let outOfOrderCount = 0
  let lastGoodAt = null
  let worstStaleMs = null
  for (const field of fields) {
    const summary = summarizeField(series[field], { now, staleMs, limits })
    perField[field] = summary
    quality = pickWorse(quality, summary.quality)
    duplicateCount += summary.duplicateCount
    outOfOrderCount += summary.outOfOrderCount
    if (Number.isFinite(summary.lastGoodAt)) {
      lastGoodAt = lastGoodAt === null ? summary.lastGoodAt : Math.max(lastGoodAt, summary.lastGoodAt)
    }
    if (Number.isFinite(summary.staleMs)) {
      worstStaleMs = worstStaleMs === null ? summary.staleMs : Math.max(worstStaleMs, summary.staleMs)
    }
  }
  if (!fields.length) quality = QUALITY.MISSING
  return {
    quality,
    label: QUALITY_LABELS[quality] || quality,
    tone: QUALITY_TONES[quality] || 'ok',
    duplicateCount,
    outOfOrderCount,
    lastGoodAt,
    staleMs: worstStaleMs,
    perField,
    fields,
  }
}

/**
 * 生成一句可读的说明，交代「发生了什么」以及「下一步怎么做」。
 */
export function describeQuality(summary, { name = '' } = {}) {
  const subject = name ? `${name} ` : ''
  switch (summary.quality) {
    case QUALITY.MISSING:
      return `${subject}尚未收到该端点的有效采样，请检查采集链路与订阅配置。`
    case QUALITY.OUT_OF_RANGE:
      return `${subject}出现超出合理范围的读数，已在曲线上标出异常点，请确认传感器是否故障。`
    case QUALITY.STALE:
      return `${subject}最近一次上报已超过 ${Math.round((summary.staleMs ?? 0) / 1000)} 秒未更新，页面显示的是最后一次快照。`
    case QUALITY.RESET:
      return `${subject}连续多次上报 0 值，疑似设备重启或掉线，建议核对设备供电与固件版本。`
    case QUALITY.OUT_OF_ORDER:
      return `${subject}收到乱序上报（${summary.outOfOrderCount} 次），曲线按接收时间排序，未出现回跳。`
    case QUALITY.DUPLICATE:
      return `${subject}存在重复上报（${summary.duplicateCount} 次），已按接收时间去重。`
    default:
      return `${subject}数据质量正常，最近一次成功更新于 ${summary.lastGoodAt ? new Date(summary.lastGoodAt).toLocaleTimeString('zh-CN', { hour12: false }) : '未知'}。`
  }
}
