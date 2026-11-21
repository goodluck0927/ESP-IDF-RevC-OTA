/**
 * 数据分析纯逻辑：摘要生成、异常检测、健康度评估、降采样。
 * 所有函数无副作用，便于单测与复用。摘要只做数据解释，不做确定性诊断。
 */

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/**
 * 采集端历史保留窗口，与后端 runtime.HISTORY_MS 保持一致。
 * 采集端只回传最近 10 分钟曲线，界面据此提示实际覆盖范围，避免把短窗口当成长时间跨度。
 */
export const RETENTION_MS = 10 * MINUTE

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function round(value, digits = 1) {
  if (!isFiniteNumber(value)) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function finitePairs(series) {
  if (!Array.isArray(series)) return []
  return series.filter((item) => Array.isArray(item) && isFiniteNumber(item[0]) && isFiniteNumber(item[1]))
}

/**
 * 按时间范围过滤序列。
 */
export function filterByRange(series, from, to) {
  return finitePairs(series).filter(([time]) => time >= from && time <= to)
}

/**
 * 降采样：数据量大时按等宽时间桶聚合为均值，保持趋势形状。
 */
export function downsample(series, maxPoints = 120) {
  const all = finitePairs(series)
  if (!Number.isFinite(maxPoints) || maxPoints <= 0) return all
  if (all.length <= maxPoints) return all
  const bucketSize = all.length / maxPoints
  const buckets = []
  for (let index = 0; index < all.length; index += bucketSize) {
    const slice = all.slice(Math.floor(index), Math.floor(index + bucketSize))
    if (!slice.length) continue
    const mid = slice[Math.floor(slice.length / 2)]
    const average = slice.reduce((sum, [, value]) => sum + value, 0) / slice.length
    buckets.push([mid[0], round(average, 2)])
  }
  return buckets
}

/**
 * 阈值区间内累计超出时长（毫秒）。
 */
export function exceedDuration(series, thresholds, sampleMs = 15_000) {
  if (!Array.isArray(thresholds) || thresholds.length !== 2) return 0
  const [low, high] = thresholds
  const points = finitePairs(series)
  if (!points.length) return 0
  let duration = 0
  for (let index = 1; index < points.length; index += 1) {
    const [previousTime, previousValue] = points[index - 1]
    const [time, value] = points[index]
    const outside = value < low || value > high
    if (!outside) continue
    const gap = time - previousTime
    duration += gap > 0 ? Math.min(gap, sampleMs * 2) : sampleMs
  }
  // 单点超限也按一个采样周期计入，避免异常被漏掉。
  const only = points.length === 1 ? points[0] : null
  if (only && (only[1] < low || only[1] > high)) duration += sampleMs
  return duration
}

function formatDuration(ms) {
  if (!isFiniteNumber(ms) || ms <= 0) return '0 分钟'
  if (ms < MINUTE) return `${Math.round(ms / 1000)} 秒`
  if (ms < HOUR) return `${Math.round(ms / MINUTE)} 分钟`
  const hours = Math.floor(ms / HOUR)
  const minutes = Math.round((ms % HOUR) / MINUTE)
  return minutes ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`
}

function formatRange(from, to) {
  const start = new Date(from)
  const end = new Date(to)
  const pad = (value) => String(value).padStart(2, '0')
  return `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())} ${pad(start.getHours())}:${pad(start.getMinutes())} 至 ${pad(end.getHours())}:${pad(end.getMinutes())}`
}

/**
 * 覆盖范围说明：所选窗口长于采集端实际保留的历史时，明确告知真实覆盖跨度。
 * 避免把 10 分钟的短窗口呈现成 24 小时趋势。
 * @param {{from:number,to:number}|null} range 实际覆盖区间
 * @param {number} requestedMs 用户选择的时间窗口
 * @param {number} count 采样点数量
 * @returns {string} 说明文案，空串表示无需提示
 */
export function describeCoverage(range, requestedMs, count = 0) {
  if (!range || !isFiniteNumber(requestedMs) || requestedMs <= 0) return ''
  const span = range.to - range.from
  if (span >= requestedMs * 0.9) return ''
  const points = count ? `，共 ${count} 个采样点` : ''
  return `采集端仅保留最近 ${formatDuration(RETENTION_MS)} 内的历史数据，所选窗口实际覆盖 ${formatDuration(span)}${points}。`
}

/**
 * 生成可读摘要：平均值、最高/最低值、超过阈值时长。
 * 返回结构化数据，由界面负责排版；不返回确定性诊断结论。
 */
export function summarizeSeries(series, options = {}) {
  const {
    unit = '',
    label = '指标',
    thresholds = null,
    rangeMs = HOUR,
    now = Date.now(),
    source = '本机采集',
  } = options
  const points = finitePairs(series)
  if (!points.length) {
    return {
      ok: false,
      text: `${label}在该时段没有有效读数，暂时无法生成摘要。`,
      source,
      range: null,
      stats: null,
    }
  }
  const to = points.at(-1)[0]
  const from = Math.max(points[0][0], to - rangeMs)
  const scoped = points.filter(([time]) => time >= from)
  const values = scoped.map(([, value]) => value)
  const average = round(values.reduce((sum, value) => sum + value, 0) / values.length, 1)
  const max = round(Math.max(...values), 1)
  const min = round(Math.min(...values), 1)
  const over = thresholds ? exceedDuration(scoped, thresholds) : 0
  const parts = [
    `过去 ${formatDuration(to - from)}平均${label} ${average}${unit}`,
    `最高 ${max}${unit}`,
  ]
  if (min !== max) parts.push(`最低 ${min}${unit}`)
  if (thresholds) parts.push(`超过阈值 ${formatDuration(over)}`)
  return {
    ok: true,
    text: parts.join('，') + '。',
    source,
    range: { from, to, text: formatRange(from, to) },
    stats: { average, max, min, count: scoped.length, overDurationMs: over },
  }
}

/**
 * 趋势方向建议：只描述可观察到的变化，不做因果判断。
 */
export function describeTrend(series, options = {}) {
  const { unit = '', label = '指标', sampleMs = 15_000 } = options
  const points = finitePairs(series)
  if (points.length < 3) return null
  const window = Math.max(2, Math.round((options.window ?? 5)))
  const recent = points.slice(-window)
  const earlier = points.slice(-window * 2, -window)
  if (!earlier.length) return null
  const recentMean = recent.reduce((sum, [, value]) => sum + value, 0) / recent.length
  const earlierMean = earlier.reduce((sum, [, value]) => sum + value, 0) / earlier.length
  const delta = round(recentMean - earlierMean, 1)
  if (!isFiniteNumber(delta) || delta === 0) return null
  const direction = delta > 0 ? 'up' : 'down'
  const rate = round(Math.abs(delta) / Math.max(1, (recent.at(-1)[0] - earlier[0][0]) / MINUTE), 2)
  const phrase = direction === 'down'
    ? `${label}持续下降，建议检查相关设备与供液情况`
    : `${label}持续上升，建议确认现场散热与通风条件`
  return {
    direction,
    delta,
    unit,
    rate,
    text: `${phrase}（近期均值变化 ${delta > 0 ? '+' : '-'}${Math.abs(delta)}${unit}，约 ${rate}${unit}/分钟）。`,
    sampleMs,
  }
}

/**
 * 异常检测：滑动平均 + 标准差 + 变化率 + 长时间不变。
 * 方法简单可解释，每条异常都带触发条件与建议动作。
 */
export function detectAnomalies(series, options = {}) {
  const {
    unit = '',
    label = '指标',
    window = 5,
    stdFactor = 2,
    rateLimit = null,
    flatMs = 0,
    thresholds = null,
    source = '本机采集',
  } = options
  const points = finitePairs(series)
  const anomalies = []
  if (points.length < 3) return anomalies
  const size = Math.max(2, window)

  for (let index = 0; index < points.length; index += 1) {
    const [time, value] = points[index]
    if (thresholds) {
      const [low, high] = thresholds
      if (value < low || value > high) {
        anomalies.push({
          id: `threshold-${time}`,
          type: '阈值超限',
          severity: 'high',
          source,
          condition: `${label} ${value}${unit} 超出阈值 ${low}~${high}${unit}`,
          startedAt: time,
          durationMs: 0,
          lastValue: round(value, 1),
          advice: value > high ? '检查散热、通风与负载，必要时降低运行强度' : '检查供能、保温与采集端供电',
        })
        continue
      }
    }

    if (index < size) continue
    const windowPoints = points.slice(index - size, index)
    const values = windowPoints.map(([, item]) => item)
    const mean = values.reduce((sum, item) => sum + item, 0) / values.length
    const variance = values.reduce((sum, item) => sum + (item - mean) ** 2, 0) / values.length
    const deviation = Math.sqrt(variance)

    if (deviation > 0 && Math.abs(value - mean) > deviation * stdFactor) {
      anomalies.push({
        id: `deviation-${time}`,
        type: '偏离滑动平均',
        severity: 'medium',
        source,
        condition: `${label} ${value}${unit} 偏离 ${size} 点滑动平均 ${round(mean, 1)}${unit} 超过 ${stdFactor} 倍标准差`,
        startedAt: time,
        durationMs: 0,
        lastValue: round(value, 1),
        advice: '核对该时刻前后的现场变化与设备日志，确认是否为真实波动',
      })
      continue
    }
    // 完全平稳的窗口没有标准差可用，此时任何明显偏离都视为突变。
    if (deviation === 0 && Math.abs(value - mean) > 1e-9) {
      anomalies.push({
        id: `deviation-${time}`,
        type: '偏离滑动平均',
        severity: 'medium',
        source,
        condition: `${label} ${value}${unit} 偏离 ${size} 点滑动平均 ${round(mean, 1)}${unit}`,
        startedAt: time,
        durationMs: 0,
        lastValue: round(value, 1),
        advice: '核对该时刻前后的现场变化与设备日志，确认是否为真实波动',
      })
      continue
    }

    if (rateLimit !== null && isFiniteNumber(rateLimit) && rateLimit > 0) {
      const [previousTime, previousValue] = points[index - 1]
      const elapsed = time - previousTime
      if (elapsed > 0) {
        const rate = Math.abs(value - previousValue) / (elapsed / MINUTE)
        if (rate > rateLimit) {
          anomalies.push({
            id: `rate-${time}`,
            type: '变化率突增',
            severity: 'medium',
            source,
            condition: `${label} 变化率 ${round(rate, 2)}${unit}/分钟 超过 ${rateLimit}${unit}/分钟`,
            startedAt: time,
            durationMs: 0,
            lastValue: round(value, 1),
            advice: '确认是否发生开关动作、环境突变或传感器接触异常',
          })
          continue
        }
      }
    }

    if (flatMs > 0) {
      const same = windowPoints.every(([, item]) => item === windowPoints[0][1])
      if (same && value === windowPoints[0][1]) {
        anomalies.push({
          id: `flat-${time}`,
          type: '长时间不变',
          severity: 'low',
          source,
          condition: `${label} 连续 ${size} 个采样点保持 ${value}${unit}`,
          startedAt: windowPoints[0][0],
          durationMs: time - windowPoints[0][0],
          lastValue: round(value, 1),
          advice: '确认传感器是否卡滞或已停止采样，必要时现场查看',
        })
      }
    }
  }
  return anomalies
}

/**
 * 数据缺失检测：相邻采样间隔超过期望值。
 */
export function detectGaps(series, expectedMs = 15_000, options = {}) {
  const { label = '指标', source = '本机采集' } = options
  const points = finitePairs(series)
  const gaps = []
  for (let index = 1; index < points.length; index += 1) {
    const delta = points[index][0] - points[index - 1][0]
    if (delta > expectedMs * 2) {
      gaps.push({
        id: `gap-${points[index - 1][0]}`,
        type: '数据缺失',
        severity: 'medium',
        source,
        condition: `${label} 上报间隔 ${Math.round(delta / 1000)} 秒，超过期望 ${Math.round(expectedMs / 1000)} 秒`,
        startedAt: points[index - 1][0],
        durationMs: delta,
        lastValue: round(points[index - 1][1], 1),
        advice: '检查采集端供电与网关链路，确认是否发生离线',
      })
    }
  }
  return gaps
}

/**
 * 设备健康度：上报频率、延迟、失败率、最近离线。
 */
export function computeHealth(device, options = {}) {
  const { now = Date.now(), expectedMs = 15_000 } = options
  const timing = device?.timing || {}
  const seen = device?.seen ?? null
  const intervalMs = timing.p95GapMs ?? timing.medianGapMs ?? null
  const cadenceMs = isFiniteNumber(intervalMs) && intervalMs > 0 ? intervalMs : null
  const latencyMs = seen ? Math.max(0, now - seen) : null
  const failureRate = isFiniteNumber(timing.failureRate)
    ? timing.failureRate
    : isFiniteNumber(timing.failures) && isFiniteNumber(timing.samples) && timing.samples > 0
      ? timing.failures / timing.samples
      : null
  const lastOffline = device?.lastOffline ?? timing.lastOffline ?? null

  const problems = []
  if (!seen) problems.push('尚未上报')
  if (latencyMs !== null && latencyMs > expectedMs * 3) problems.push('上报延迟偏高')
  if (cadenceMs !== null && cadenceMs > expectedMs * 4) problems.push('上报频率偏低')
  if (failureRate !== null && failureRate > 0.1) problems.push('失败率偏高')

  const otherProblems = problems.filter((item) => item !== '尚未上报')
  let status = 'good'
  let statusLabel = '正常'
  if (otherProblems.length >= 2) {
    status = 'bad'
    statusLabel = '需维护'
  } else if (otherProblems.length === 1) {
    status = 'amber'
    statusLabel = '需关注'
  } else if (!seen) {
    status = 'neutral'
    statusLabel = '待确认'
  }

  return {
    role: device?.role ?? '',
    name: device?.name || device?.role || '未知设备',
    type: device?.kind || (device?.state === undefined ? '采集端点' : '继电器'),
    cadenceMs,
    latencyMs,
    failureRate,
    lastOffline,
    status,
    statusLabel,
    problems,
    advice: problems.length ? '建议安排一次现场巡检，核对供电、链路与固件版本' : '暂无维护建议',
  }
}

/**
 * 合并同一来源的异常记录，按开始时间排序并计算持续时间。
 */
export function mergeAnomalies(groups) {
  const all = groups.flatMap((group) => group || [])
  const byId = new Map()
  for (const item of all) {
    const existing = byId.get(item.id)
    if (!existing) {
      byId.set(item.id, { ...item })
      continue
    }
    existing.durationMs = Math.max(existing.durationMs || 0, item.durationMs || 0)
    existing.startedAt = Math.min(existing.startedAt || item.startedAt, item.startedAt)
  }
  return [...byId.values()].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
}
