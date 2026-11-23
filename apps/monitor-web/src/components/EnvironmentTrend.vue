<script setup>
import '../styles/theme-visual.css'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import UiIcon from './UiIcon.vue'
import { endpoint, fields, number, stamp, formatTrendDelta } from '../format'
import { nextCursorPoint } from '../chart-cursor.js'
import { downsample } from '../analysis/summary.js'
import { createTimeline, timelineSeries } from '../data-quality.js'
import { describeQuality, summarizeField } from '../quality-marks.js'

const props = defineProps({
  sensors: { type: Array, required: true },
  now: { type: Number, required: true },
  compareIds: { type: Array, default: () => [] },
  overlayFields: { type: Array, default: () => [] },
  compact: { type: Boolean, default: false },
})
const source = ref('')
const field = ref('temperature')
const minutes = ref(5)
const plot = ref(null)
const hoverPoint = ref(null)
const zoom = ref(1)
const offset = ref(0)
const dragging = ref(false)
const dragStart = ref(0)
const dragOrigin = ref(0)
const showTable = ref(false)

// 尺寸自适应：观察常驻根节点而不是条件渲染的 svg，无数据⇄有数据、
// 表格⇄图表切换时观察器保持有效，卸载统一断开。chartW 为内容区像素宽，
// 初始 0 表示尚未测量：客户端挂载时先同步量出真实宽度，测量完成前绘图层
// 隐藏，不会先按固定宽度渲染再跳宽；svg 不再用固定 viewBox，1 用户单位 =
// 1 像素，图高、文字与圆点保持自然尺寸。
const wrap = ref(null)
const chartW = ref(0)
let resizeObserver = null

function measureWrapWidth() {
  const el = wrap.value
  if (!el) return 0
  const style = getComputedStyle(el)
  const width = el.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight)
  return Number.isFinite(width) && width > 0 ? Math.round(width) : 0
}

function syncWrapWidth() {
  const width = measureWrapWidth()
  if (width > 0) chartW.value = width
}

onMounted(() => {
  syncWrapWidth()
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(([entry]) => {
      const width = entry?.contentRect?.width ?? 0
      if (width > 0) chartW.value = Math.round(width)
    })
    resizeObserver.observe(wrap.value)
    return
  }
  window.addEventListener('resize', syncWrapWidth)
})
onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  window.removeEventListener('resize', syncWrapWidth)
})

const sensors = computed(() => [...props.sensors].sort((a, b) => a.id.localeCompare(b.id)))
const sensor = computed(() => sensors.value.find(s => s.id === source.value)
  ?? sensors.value.find(s => 'temperature' in s.readings) ?? sensors.value[0])
const selected = computed(() => {
  const readings = sensor.value?.readings ?? {}
  return field.value in readings ? field.value : Object.keys(readings)[0]
})
// 视口：zoom 缩放比例，offset 为向右平移的毫秒数；拖动与滚轮只改变视口，不改动原始数据。
const viewport = computed(() => {
  const full = minutes.value * 60_000
  const span = full / zoom.value
  const shift = Math.min(Math.max(offset.value, 0), Math.max(0, full - span))
  return { from: props.now - full + shift, to: props.now - full + shift + span, span, full }
})
const good = computed(() => points.value.filter(([, v]) => Number.isFinite(v)))
const lastPoint = computed(() => good.value.at(-1))
const prevPoint = computed(() => good.value.at(-2))
const trend = computed(() => {
  if (!lastPoint.value || !prevPoint.value || lastPoint.value[0] <= prevPoint.value[0]) return null
  return formatTrendDelta(prevPoint.value[1], lastPoint.value[1], fields[selected.value]?.[1] || '')
})

// 布局：网格、阈值、曲线、标记、提示边界与命中区域共用同一组绘图坐标。
const layout = computed(() => {
  const left = 55
  const right = Math.max(left + 60, chartW.value - 25)
  const top = 29
  const bottom = 169
  return { left, right, top, bottom, plotW: right - left, plotH: bottom - top }
})
const x = (time) => layout.value.left
  + (time - viewport.value.from) / viewport.value.span * layout.value.plotW
const y = (value) => layout.value.bottom
  - (value - scale.value[0]) / (scale.value[1] - scale.value[0]) * layout.value.plotH

// 阈值：低饱和背景带、虚线阈值线、异常点标记
const THRESHOLDS = { temperature: [15, 30], humidity: [40, 80], illuminance: [30000, 60000], co2: [800, 1500], soil_temperature: [12, 30], soil_moisture: [30, 70] }
const threshold = computed(() => THRESHOLDS[selected.value] || null)
const bandRect = computed(() => {
  if (!threshold.value) return null
  const [lo, hi] = threshold.value
  const yLo = y(hi)
  const yHi = y(lo)
  return { y: Math.min(yLo, yHi), height: Math.abs(yLo - yHi) }
})
const anomalyPoints = computed(() => {
  if (!threshold.value) return []
  const [lo, hi] = threshold.value
  return good.value.filter(([, v]) => v < lo || v > hi).slice(-12)
})

// 降采样：数据量大时按桶聚合，保持交互流畅
const MAX_POINTS = 120
// 时间线只按服务端接收时间排序并去掉重复/乱序点，保证曲线不会回跳。
const timeline = computed(() => createTimeline(sensor.value?.series?.[selected.value] ?? []))
const points = computed(() => {
  const all = timelineSeries(timeline.value)
    .filter(([t]) => t >= viewport.value.from && t <= viewport.value.to)
  if (all.length <= MAX_POINTS) return all
  return downsample(all, MAX_POINTS)
})
// 当前指标的数据质量：正常时安静，异常时给出可读标记与下一步建议。
const metricQuality = computed(() => summarizeField(sensor.value?.series?.[selected.value] ?? [], { now: props.now }))
const qualityHint = computed(() => describeQuality(metricQuality.value, { name: sensor.value ? endpoint(sensor.value) : '' }))

// 对比设备：多条曲线叠加绘制，同单位共享刻度。
const compareSeries = computed(() => props.compareIds
  .filter((id) => id && id !== sensor.value?.id)
  .map((id) => {
    const item = sensors.value.find(s => s.id === id)
    if (!item || !(selected.value in (item.readings || {}))) return null
    const raw = (item.series?.[selected.value] ?? [])
      .filter(([t]) => t >= viewport.value.from && t <= viewport.value.to)
    const points = raw.length > MAX_POINTS ? downsample(raw, MAX_POINTS) : raw
    return { id, name: item.name || id, points }
  })
  .filter(Boolean))

// 叠加指标：不同单位各自归一化绘制，避免同轴误导。
const overlaySeries = computed(() => props.overlayFields
  .filter((key) => key && key !== selected.value && key in (sensor.value?.readings || {}))
  .map((key) => {
    const raw = (sensor.value?.series?.[key] ?? [])
      .filter(([t]) => t >= viewport.value.from && t <= viewport.value.to)
    if (!raw.length) return null
    const values = raw.map(([, value]) => value).filter(Number.isFinite)
    if (!values.length) return null
    const low = Math.min(...values)
    const high = Math.max(...values)
    const span = high - low || 1
    return {
      key,
      label: fields[key]?.[0] || key,
      unit: fields[key]?.[1] || '',
      points: raw.map(([time, value]) => [time, Number.isFinite(value) ? (value - low) / span : null]),
    }
  })
  .filter(Boolean))

// 新数据点进入：一次小范围扩散环
const pulsePoint = ref(null)
watch(() => lastPoint.value?.[0], (t, oldT) => {
  if (t && oldT && t !== oldT && !pulsePoint.value) {
    pulsePoint.value = t
    setTimeout(() => { pulsePoint.value = null }, 360)
  }
})
const scale = computed(() => {
  const all = [
    ...good.value.map(([, v]) => v),
    ...compareSeries.value.flatMap((item) => item.points.map(([, v]) => v).filter(Number.isFinite)),
  ]
  if (!all.length) return [0, 1]
  const values = all
  const low = Math.min(...values)
  const high = Math.max(...values)
  const padding = Math.max((high - low) * 0.18, 0.2)
  return [low - padding, high + padding]
})
function buildLine(series) {
  const segments = []
  let previous = null
  for (const [time, value] of series) {
    if (!Number.isFinite(value)) {
      previous = null
      continue
    }
    const command = previous !== null && time - previous <= 15_000 ? 'L' : 'M'
    segments.push(command + x(time).toFixed(1) + ' ' + y(value).toFixed(1))
    previous = time
  }
  return segments.join(' ')
}
const line = computed(() => buildLine(points.value))
const hasGap = computed(() => good.value.some(([time], index) => index > 0 && time - good.value[index - 1][0] > 15_000))
const compareLines = computed(() => compareSeries.value.map((item) => ({
  ...item,
  d: buildLine(item.points),
})))
const overlayLines = computed(() => overlaySeries.value.map((item) => ({
  ...item,
  d: buildLine(item.points),
})))

// 悬停、拖动、键盘与聚焦共用同一套坐标换算：svg 无 viewBox，1 用户单位 =
// 1 像素，svgLocalX 取实际渲染后的 svg 盒子原点，timeAt/x 互为逆映射，
// 吸附统一走 nearestPoint，命中区域就是上面的 layout 绘图区。
function svgLocalX(clientX) {
  return clientX - (plot.value?.getBoundingClientRect().left ?? 0)
}
function timeAt(svgX) {
  const { left, plotW } = layout.value
  return viewport.value.from + (svgX - left) / plotW * viewport.value.span
}
function nearestPoint(time) {
  return good.value.reduce((closest, point) =>
    Math.abs(point[0] - time) < Math.abs(closest[0] - time) ? point : closest, good.value[0])
}
function snapHoverTo(time) {
  hoverPoint.value = good.value.length ? nearestPoint(time) : null
}

// 悬停与拖动共用一个命中层：拖动时平移视口，其余时候吸附最近数据点。
function onPointerMove(event) {
  if (!plot.value) return
  const svgX = svgLocalX(event.clientX)
  if (dragging.value) {
    // 拖动平移：指针位移经同一套 timeAt 映射换算为时间位移。
    const deltaMs = timeAt(svgLocalX(dragStart.value)) - timeAt(svgX)
    const { full, span } = viewport.value
    offset.value = Math.min(Math.max(dragOrigin.value + deltaMs, 0), Math.max(0, full - span))
    return
  }
  snapHoverTo(timeAt(svgX))
}

function clearHover() {
  hoverPoint.value = null
  dragging.value = false
}

function moveKeyboardCursor(delta) {
  if (!good.value.length) return
  const anchor = hoverPoint.value
  if (!anchor) {
    // 聚焦游标与指针吸附同源：经 x→timeAt→nearestPoint 映射落到最新点。
    snapHoverTo(timeAt(x(good.value.at(-1)[0])))
    return
  }
  if (delta === 0) return
  // 左右移动沿渲染后的像素位置取相邻数据点，与绘制共用 x 映射。
  const next = nextCursorPoint(good.value, x(anchor[0]), x, delta)
  hoverPoint.value = next ?? anchor
}

// 缩放：滚轮或按钮，仅改变视口比例，不改动数据本身。
function applyZoom(factor) {
  zoom.value = Math.min(8, Math.max(1, Number((zoom.value * factor).toFixed(2))))
  if (zoom.value === 1) offset.value = 0
}

function onWheel(event) {
  if (!event.ctrlKey && !event.metaKey) return
  event.preventDefault()
  applyZoom(event.deltaY < 0 ? 1.2 : 1 / 1.2)
}

function onPointerDown(event) {
  clearHover()
  dragging.value = true
  dragStart.value = event.clientX
  dragOrigin.value = offset.value
  event.currentTarget.setPointerCapture?.(event.pointerId)
}

function onPointerUp() {
  dragging.value = false
}

function resetViewport() {
  zoom.value = 1
  offset.value = 0
}

function download() {
  if (!selected.value || !good.value.length) return
  const [label, unit] = fields[selected.value]
  const rows = [['接收时间 (UTC)', '采集端点', '指标', '数值', '单位']]
  const name = endpoint(sensor.value)
  for (const [time, value] of points.value) {
    rows.push([new Date(time).toISOString(), name, label, value ?? '', unit])
  }
  const csv = '\uFEFF' + rows.map(row => row.join(',')).join('\r\n')
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = [label, sensor.value.connector, sensor.value.address, minutes.value + '分钟'].join('-') + '.csv'
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}

// 图表文字替代：供读屏与无法查看曲线时使用。
const tableRows = computed(() => good.value.slice(-40).reverse().map(([time, value]) => ({
  time,
  value,
  text: `${stamp(time)} · ${number(value)} ${fields[selected.value]?.[1] || ''}`,
})))
</script>

<template>
  <section ref="wrap" class="panel trend" aria-label="环境趋势">
    <div class="panelhead">
      <div><h2>环境趋势</h2><p>按采集端点查看最近读数</p></div>
      <div class="trend-actions">
        <div class="zoomgroup" role="group" aria-label="图表缩放">
          <button class="m-button small" type="button" aria-label="缩小时间范围" :disabled="zoom <= 1" @click="applyZoom(1 / 1.4)">－</button>
          <span class="zoomlevel">{{ zoom }}×</span>
          <button class="m-button small" type="button" aria-label="放大时间范围" :disabled="zoom >= 8" @click="applyZoom(1.4)">＋</button>
          <button class="m-button small" type="button" aria-label="重置时间范围" :disabled="zoom === 1" @click="resetViewport">重置</button>
        </div>
        <button class="m-button small" type="button" aria-label="切换数据表" :aria-pressed="showTable" @click="showTable = !showTable">
          <UiIcon name="grid" :size="14" />{{ showTable ? '看曲线' : '看数据' }}
        </button>
        <button class="m-button small" :disabled="!good.length" @click="download">
          <UiIcon name="download" :size="14" />导出
        </button>
      </div>
    </div>
    <div class="chartfilters">
      <label>采集端点
        <select aria-label="选择采集端点" :value="sensor?.id ?? ''" @change="source = $event.target.value">
          <option v-if="!sensors.length" value="">等待设备</option>
          <option v-for="item in sensors" :key="item.id" :value="item.id">{{ endpoint(item) }}</option>
        </select>
      </label>
      <label>指标
        <select aria-label="趋势指标" :value="selected" @change="field = $event.target.value">
          <option v-for="(_, key) in sensor?.readings" :key="key" :value="key">{{ fields[key][0] }}</option>
        </select>
      </label>
      <label>时间
        <select v-model.number="minutes" aria-label="趋势时间范围">
          <option v-for="range in [1, 5, 10]" :key="range" :value="range">{{ range }} 分钟</option>
        </select>
      </label>
      <span
        v-if="metricQuality.quality !== 'ok'"
        class="quality-pill"
        :class="`quality-${metricQuality.tone}`"
        :title="qualityHint"
      ><i class="dot" />{{ metricQuality.label }}</span>
    </div>
    <svg v-if="lastPoint && !showTable" ref="plot" class="plot" :class="{ 'is-pending': chartW <= 0 }" role="img"
         :aria-label="fields[selected][0] + '趋势，' + good.length + ' 个数据点'">
      <g v-for="n in [0, 1, 2, 3, 4]" :key="n">
        <line class="chart-grid" :x1="layout.left" :x2="layout.right" :y1="layout.top + n * layout.plotH / 4" :y2="layout.top + n * layout.plotH / 4" stroke="var(--chart-grid)" stroke-dasharray="3 4" />
        <text :x="layout.left - 10" :y="layout.top + 4 + n * layout.plotH / 4" text-anchor="end">{{ number(scale[1] - (scale[1] - scale[0]) * n / 4) }}</text>
      </g>
      <text :x="layout.left" y="15">{{ fields[selected][1] }}<tspan v-if="trend" dx="10" :fill="trend.direction === 'up' ? 'var(--danger)' : trend.direction === 'down' ? 'var(--success)' : 'var(--app-muted)'">{{ trend.text }}</tspan></text>
      <rect v-if="bandRect" class="threshold-band" :x="layout.left" :width="layout.plotW" :y="bandRect.y" :height="bandRect.height" rx="4" aria-hidden="true" />
      <template v-if="threshold">
        <line v-for="t in threshold" :key="t" class="threshold-line" :x1="layout.left" :x2="layout.right" :y1="y(t)" :y2="y(t)" />
      </template>
      <path class="trend-line" :d="line" pathLength="1" fill="none" stroke="var(--chart-line-primary)" :stroke-width="'var(--chart-stroke-width)'" stroke-linecap="round" />
      <path v-for="item in compareLines" :key="item.id" class="compare-line" :d="item.d" fill="none" :aria-label="item.name" />
      <path v-for="item in overlayLines" :key="item.key" class="overlay-line" :d="item.d" fill="none" />
      <circle class="trend-point" :cx="x(lastPoint[0])" :cy="y(lastPoint[1])" r="3.5" fill="var(--chart-line-primary)" />
      <circle v-if="pulsePoint" :cx="x(pulsePoint)" :cy="y(good.find(([t]) => t === pulsePoint)?.[1] ?? lastPoint[1])" class="pulse-ring" r="3.5" fill="none" stroke="var(--chart-line-primary)" stroke-width="2" />
      <circle v-for="(point, i) in anomalyPoints" :key="i" :cx="x(point[0])" :cy="y(point[1])" r="4" class="anomaly-point" />
      <g v-if="hoverPoint" class="hover-guide" aria-hidden="true">
        <line :x1="x(hoverPoint[0])" :x2="x(hoverPoint[0])" :y1="layout.top" :y2="layout.bottom" />
        <circle :cx="x(hoverPoint[0])" :cy="y(hoverPoint[1])" r="5" />
        <g :transform="`translate(${Math.min(layout.right - 96, Math.max(layout.left, x(hoverPoint[0]) - 48))}, ${layout.top + 9})`">
          <rect width="96" height="42" rx="7" />
          <text x="10" y="17">{{ stamp(hoverPoint[0]) }}</text>
          <text x="10" y="33">{{ number(hoverPoint[1]) }} {{ fields[selected][1] }}</text>
        </g>
      </g>
      <text :x="layout.left" y="193">{{ stamp(viewport.from) }}</text>
      <text v-if="layout.plotW >= 170" :x="layout.left + layout.plotW / 2" y="193" text-anchor="middle">{{ stamp((viewport.from + viewport.to) / 2) }}</text>
      <text :x="layout.right" y="193" text-anchor="end">{{ stamp(viewport.to) }}</text>
      <rect
        class="plot-hit"
        :class="{ 'is-dragging': dragging }"
        :x="layout.left" :y="layout.top" :width="layout.plotW" :height="layout.plotH"
        tabindex="0"
        aria-label="图表数据点游标，使用左右方向键移动"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
        @pointerleave="clearHover"
        @wheel="onWheel"
        @keydown.left.prevent="moveKeyboardCursor(-1)"
        @keydown.right.prevent="moveKeyboardCursor(1)"
        @focus="moveKeyboardCursor(0)"
        @blur="clearHover"
      />
    </svg>
    <div v-else-if="!lastPoint" class="emptychart"><UiIcon name="trend" :size="26" /><span>所选时段暂无有效读数</span></div>
    <div v-else class="tablewrap chart-table">
      <table>
        <caption class="visually-hidden">{{ fields[selected][0] }}最近 {{ tableRows.length }} 个数据点</caption>
        <thead><tr><th scope="col">时间</th><th scope="col">数值</th></tr></thead>
        <tbody>
          <tr v-for="row in tableRows" :key="row.time">
            <td class="tnum">{{ stamp(row.time) }}</td>
            <td class="tnum">{{ number(row.value) }} {{ fields[selected][1] }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-if="hasGap" class="panelnote">曲线断开表示两次有效上报间隔超过 15 秒。</p>
    <div v-if="compareLines.length" class="panelnote">
      <span v-for="item in compareLines" :key="item.id" class="compare-chip">
        <i class="legend legend--compare" />{{ item.name }}
      </span>
    </div>
    <div v-if="overlayLines.length" class="panelnote">
      <span v-for="item in overlayLines" :key="item.key" class="compare-chip">
        <i class="legend legend--overlay" />{{ item.label }}（独立刻度）
      </span>
    </div>
    <div class="panelnote">
      <span class="legend"></span>{{ selected ? fields[selected][0] : '采集数据' }}
      <span class="push">{{ good.length }} 个时间点</span>
      <span v-if="trend" class="trend-note" :class="`trend-note--${trend.direction}`">{{ trend.text }}</span>
    </div>
  </section>
</template>

<style scoped>
.plot {
  display: block;
  width: 100%;
  height: 207px;
}
/* 测量完成前隐藏绘图层但保留占位高度，避免首帧按未测量宽度绘制后跳宽。 */
.plot.is-pending {
  visibility: hidden;
}
.plot text {
  fill: var(--chart-axis);
}
.chart-grid {
  stroke: var(--chart-grid);
}
.trend-point {
  fill: var(--chart-line-primary);
}
.trend-line {
  stroke: var(--chart-line-primary);
  stroke-dasharray: 1;
  stroke-dashoffset: 1;
  animation: trend-draw 620ms ease-out forwards;
}
.hover-guide line {
  stroke: var(--chart-axis);
  stroke-width: 1;
  stroke-dasharray: 3 3;
}
.hover-guide circle {
  fill: var(--chart-line-primary);
  stroke: var(--app-surface);
  stroke-width: 2;
  transform-box: fill-box;
  transform-origin: center;
  animation: point-grow 160ms ease-out;
}
.hover-guide rect {
  fill: var(--app-surface);
  stroke: var(--app-border);
  filter: drop-shadow(0 4px 10px var(--app-overlay));
}
.hover-guide text {
  fill: var(--app-text);
  font-size: 11px;
}
.plot-hit {
  fill: transparent;
  cursor: crosshair;
  outline: none;
}
.plot-hit:focus {
  stroke: var(--app-accent);
  stroke-width: 1.5;
  stroke-dasharray: 4 3;
}
.plot-hit.is-dragging {
  cursor: grabbing;
}
.threshold-band {
  fill: var(--chart-area);
  stroke: none;
}
.threshold-line {
  stroke: var(--chart-threshold);
  stroke-width: 1;
  stroke-dasharray: 4 4;
}
.anomaly-point {
  fill: var(--chart-threshold);
  stroke: var(--app-surface);
  stroke-width: 1.2;
}
.pulse-ring {
  animation: point-pulse 300ms ease-out forwards;
}
.trend-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
}
.zoomgroup {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.zoomgroup .m-button {
  min-width: 44px;
  min-height: 44px;
}
.zoomlevel {
  min-width: 38px;
  text-align: center;
  font-size: 12px;
  color: var(--app-meta);
  font-variant-numeric: tabular-nums;
}
.compare-line {
  stroke: var(--chart-line-secondary);
  stroke-width: 1.8;
  stroke-dasharray: 5 4;
  opacity: 0.85;
}
.overlay-line {
  stroke: var(--status-delayed);
  stroke-width: 1.6;
  stroke-dasharray: 2 3;
  opacity: 0.8;
}
.legend--compare {
  background: var(--chart-line-secondary);
}
.legend--overlay {
  background: var(--status-delayed);
}
.compare-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-right: 12px;
  font-size: 12px;
  color: var(--app-muted);
}
.chart-table {
  max-height: 260px;
  overflow: auto;
  margin: 0 18px 12px;
}
.chart-table table {
  width: 100%;
  font-size: 12px;
}
.chart-table th,
.chart-table td {
  padding: 6px 8px;
}
@keyframes trend-draw { to { stroke-dashoffset: 0; } }
@keyframes point-pulse {
  from { transform: scale(1); opacity: 0.85; }
  to { transform: scale(4); opacity: 0; }
}
@keyframes point-grow { from { transform: scale(.7); opacity: .4; } to { transform: scale(1); opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  .trend-line { animation: none; stroke-dashoffset: 0; }
  .pulse-ring { animation: none; opacity: 0; }
  .hover-guide circle { animation: none; }
}
</style>
