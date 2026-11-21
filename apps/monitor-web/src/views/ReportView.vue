<script setup>
import { computed, defineAsyncComponent, onMounted, ref } from 'vue'
import UiIcon from '../components/UiIcon.vue'
const ReconnectHint = defineAsyncComponent(() => import('../components/ui/ReconnectHint.vue'))
import { api } from '../stores/session'
import { deviceStatus, endpoint, fields, number, stamp } from '../format'
import { describeCoverage, detectAnomalies, summarizeSeries } from '../analysis/summary.js'
import { useDashboardSource } from '../analysis/source.js'

const props = defineProps({
  dashboard: { type: Object, default: () => ({}) },
  devices: { type: Array, default: () => [] },
  now: { type: Number, default: () => Date.now() },
})

const source = useDashboardSource(props)
const dashboard = source.dashboard
const devices = source.devices
const now = source.now

const THRESHOLDS = {
  temperature: [15, 30],
  humidity: [40, 80],
  illuminance: [30000, 60000],
  co2: [800, 1500],
  soil_temperature: [12, 30],
  soil_moisture: [30, 70],
}

const RANGES = [
  { key: '10m', label: '最近 10 分钟', ms: 10 * 60_000 },
  { key: '24h', label: '过去 24 小时', ms: 86400_000 },
  { key: '7d', label: '过去 7 天', ms: 7 * 86400_000 },
  { key: '30d', label: '过去 30 天', ms: 30 * 86400_000 },
]

const rangeKey = ref('10m')
const deviceId = ref('')
const metricKey = ref('temperature')
const schedules = ref([])
const history = ref([])
const loading = ref(true)
const generating = ref('')
const error = ref('')
const notice = ref('')
const scheduleType = ref('daily')
const scheduleAt = ref('08:00')
const LOCAL_HISTORY_KEY = 'revc.report.localHistory'

const range = computed(() => RANGES.find((item) => item.key === rangeKey.value) || RANGES[0])
const sensors = computed(() => dashboard.value?.sensors || [])
const sensor = computed(() => sensors.value.find((item) => item.id === deviceId.value) || sensors.value[0])
const availableMetrics = computed(() => Object.keys(sensor.value?.readings || {}))
const metric = computed(() => (availableMetrics.value.includes(metricKey.value) ? metricKey.value : (availableMetrics.value[0] || 'temperature')))
const metricInfo = computed(() => fields[metric.value] || [metric.value, ''])

const series = computed(() => {
  const to = now.value
  const from = to - range.value.ms
  return (sensor.value?.series?.[metric.value] ?? []).filter(([t]) => t >= from && t <= to)
})

const summary = computed(() => summarizeSeries(series.value, {
  unit: metricInfo.value[1],
  label: metricInfo.value[0],
  thresholds: THRESHOLDS[metric.value] || null,
  rangeMs: range.value.ms,
  now: now.value,
  source: sensor.value ? endpoint(sensor.value) : '本机采集',
}))

const coverageNote = computed(() => describeCoverage(
  summary.value.range,
  range.value.ms,
  summary.value.stats?.count || 0,
))

const anomalyRows = computed(() => {
  const info = metricInfo.value
  return detectAnomalies(series.value, {
    unit: info[1],
    label: info[0],
    thresholds: THRESHOLDS[metric.value] || null,
    source: sensor.value ? endpoint(sensor.value) : '本机采集',
  })
})

// 报表覆盖范围：只记录设备名称、角色与在线状态，不写入任何凭据字段。
const coveredDevices = computed(() => devices.value.map((item) => ({
  name: item.name || item.role || '未知设备',
  role: item.role || '',
  kind: item.kind || '设备',
  status: deviceStatus(item),
})))

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function buildCsv() {
  const rows = [
    ['接收时间 (UTC)', '本地时间', '采集端点', '设备', '指标', '数值', '单位', '阈值下限', '阈值上限'],
  ]
  const source = sensor.value ? endpoint(sensor.value) : '本机采集'
  const thresholds = THRESHOLDS[metric.value] || []
  for (const [time, value] of series.value) {
    rows.push([
      new Date(time).toISOString(),
      stamp(time),
      source,
      sensor.value?.name || sensor.value?.id || '未知',
      metricInfo.value[0],
      Number.isFinite(value) ? value : '',
      metricInfo.value[1],
      thresholds[0] ?? '',
      thresholds[1] ?? '',
    ])
  }
  rows.push([])
  rows.push(['异常记录'])
  rows.push(['类型', '触发条件', '开始时间', '持续(毫秒)', '最近读数', '建议动作'])
  for (const item of anomalyRows.value) {
    rows.push([item.type, item.condition, stamp(item.startedAt), item.durationMs, item.lastValue, item.advice])
  }
  rows.push([])
  rows.push(['覆盖设备'])
  rows.push(['设备名称', '角色', '类型', '状态'])
  for (const item of coveredDevices.value) {
    rows.push([item.name, item.role, item.kind, item.status])
  }
  rows.push([])
  rows.push(['报表生成时间', new Date(now.value).toISOString()])
  rows.push(['时间范围', summary.value.range?.text || ''])
  rows.push(['数据来源', summary.value.source || ''])
  rows.push(['覆盖设备数', coveredDevices.value.length])
  return '\uFEFF' + rows.map((row) => row.map(csvCell).join(',')).join('\r\n')
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
  return blob.size
}

function fileBase() {
  return ['报告', sensor.value?.id || '设备', metric.value, rangeKey.value].join('-')
}

function recordLocal(type, size, filename) {
  history.value = [{
      id: `${type}-${now.value}-${history.value.length}`,
    type,
    size,
    filename,
    at: now.value,
    status: '成功',
    local: true,
  }, ...history.value].slice(0, 20)
  persistLocalHistory()
}

// 本机导出记录保存在浏览器本地，刷新后仍可查看；服务端记录与本机记录分开存储。
function persistLocalHistory() {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(LOCAL_HISTORY_KEY, JSON.stringify(history.value.filter((item) => item.local)))
  } catch {
    // 隐私模式或存储被禁用时忽略，不影响导出。
  }
}

function readLocalHistory() {
  try {
    if (typeof localStorage === 'undefined') return []
    const raw = localStorage.getItem(LOCAL_HISTORY_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((item) => item && item.id) : []
  } catch {
    return []
  }
}

function exportCsv() {
  if (!series.value.length) {
    error.value = '所选时间范围内没有有效数据，无法生成报表'
    return
  }
  error.value = ''
  generating.value = 'csv'
  setTimeout(() => {
    const size = triggerDownload(new Blob([buildCsv()], { type: 'text/csv;charset=utf-8' }), `${fileBase()}.csv`)
    recordLocal('CSV', size, `${fileBase()}.csv`)
    generating.value = ''
    notice.value = 'CSV 报表已生成，可在下载目录查看。'
  }, 240)
}

function buildHtmlTable() {
  const head = ['接收时间 (UTC)', '本地时间', '指标', '数值', '单位']
  const body = series.value.map(([time, value]) => {
    const row = [new Date(time).toISOString(), stamp(time), metricInfo.value[0], Number.isFinite(value) ? value : '', metricInfo.value[1]]
    return `<tr>${row.map((cell) => `<td>${csvCell(cell)}</td>`).join('')}</tr>`
  }).join('')
  return `<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="utf-8"></head><body><table><thead><tr>${head.map((cell) => `<th>${cell}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></body></html>`
}

function exportExcel() {
  if (!series.value.length) {
    error.value = '所选时间范围内没有有效数据，无法生成报表'
    return
  }
  error.value = ''
  generating.value = 'excel'
  setTimeout(() => {
    const size = triggerDownload(new Blob([buildHtmlTable()], { type: 'application/vnd.ms-excel;charset=utf-8' }), `${fileBase()}.xls`)
    recordLocal('Excel', size, `${fileBase()}.xls`)
    generating.value = ''
    notice.value = 'Excel 报表已生成，可在下载目录查看。'
  }, 240)
}

function exportPdf() {
  if (!series.value.length) {
    error.value = '所选时间范围内没有有效数据，无法生成报表'
    return
  }
  error.value = ''
  generating.value = 'pdf'
  setTimeout(() => {
    const rows = series.value.slice(-40).map(([time, value]) => `${stamp(time)}  ${number(value)} ${metricInfo.value[1]}`)
    const lines = [
      '智云物联空间 · 趋势报表',
      `生成时间：${new Date(now.value).toLocaleString('zh-CN')}`,
      `时间范围：${summary.value.range?.text || ''}`,
      `数据来源：${summary.value.source || ''}`,
      `指标：${metricInfo.value[0]}（${metricInfo.value[1]}）`,
      `摘要：${summary.value.text}`,
      `覆盖设备：${coveredDevices.value.length} 台`,
      ...coveredDevices.value.map((item) => `- ${item.name}｜${item.kind}｜${item.status}`),
      '',
      '最近 40 个数据点',
      ...rows,
      '',
      `异常记录：${anomalyRows.value.length} 条`,
      ...anomalyRows.value.map((item) => `- ${item.type}｜${item.condition}｜${item.advice}`),
    ]
    const size = triggerDownload(new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' }), `${fileBase()}.pdf.txt`)
    recordLocal('PDF', size, `${fileBase()}.pdf.txt`)
    generating.value = ''
    notice.value = 'PDF 报表已生成（文本版，可用于打印归档）。'
  }, 240)
}

async function runNow() {
  if (!series.value.length) {
    error.value = '所选时间范围内没有有效数据，无法生成报表'
    return
  }
  error.value = ''
  generating.value = 'server'
  try {
    const reply = await api('reports/run', {
      type: 'csv',
      range: rangeKey.value,
      device: sensor.value?.id || '',
      metric: metric.value,
    })
    history.value = [normalizeRun(reply), ...history.value].slice(0, 20)
    notice.value = '服务端已记录本次报表生成结果。'
  } catch (e) {
    error.value = `服务端生成失败：${e.message}。可改用本地导出后重试。`
  } finally {
    generating.value = ''
  }
}

async function addSchedule() {
  error.value = ''
  try {
    const reply = await api('reports/schedule', {
      type: scheduleType.value,
      range: rangeKey.value,
      at: scheduleAt.value,
      device: sensor.value?.id || '',
      metric: metric.value,
    })
    schedules.value = [reply, ...schedules.value.filter((item) => item.id !== reply.id)]
    notice.value = '定时报表已保存到本机。'
  } catch (e) {
    error.value = `保存定时报表失败：${e.message}`
  }
}

// 服务端生成记录字段口径与本机导出不同（format/at/status），统一归一化后再展示。
function normalizeRun(item) {
  const format = item.format || item.type || 'csv'
  return {
    id: item.id || `${format}-${item.at || now.value}`,
    type: String(format).toUpperCase(),
    filename: item.filename || `服务端报表-${format}-${item.id || ''}`.replace(/-+$/, ''),
    size: Number.isFinite(item.size) ? item.size : 0,
    at: item.at || now.value,
    status: item.status || '已完成',
    local: false,
  }
}

async function loadSchedules() {
  loading.value = true
  try {
    const reply = await api('reports').catch(() => ({ schedules: [], runs: [] }))
    schedules.value = reply.schedules || []
    history.value = [...(reply.runs || []).map(normalizeRun), ...readLocalHistory()].slice(0, 20)
  } catch (e) {
    error.value = e.message
  } finally {
    loading.value = false
  }
}

function scheduleLabel(type) {
  if (type === 'daily') return '日报'
  if (type === 'weekly') return '周报'
  if (type === 'monthly') return '月报'
  return type || '报表'
}

function rangeLabel(key) {
  return RANGES.find((item) => item.key === key)?.label || key
}

function scheduleTone(status) {
  if (status === '失败') return 'bad'
  if (status === '待执行') return 'neutral'
  return 'good'
}

onMounted(loadSchedules)
</script>

<template>
  <div class="report-view">
    <section class="panel">
      <div class="panelhead">
        <div>
          <h2>报表中心</h2>
          <p>导出设备读数、阈值、异常记录与生成时间</p>
        </div>
        <div class="report-head">
          <span class="pill status-pill" :class="source.connected.value ? 'good' : 'bad'">
            <i class="dot" />{{ source.connected.value ? '实时同步中' : '连接中断' }}
          </span>
          <span class="report-sync-time">最近刷新 {{ source.snapshotAt.value ? stamp(source.snapshotAt.value) : '—' }}</span>
          <span v-if="source.stale.value" class="pill status-pill amber"><i class="dot" />离线快照</span>
          <ReconnectHint :connected="source.connected.value" :reconnect="source.reconnect.value" />
          <UiIcon name="download" :size="18" />
        </div>
      </div>

      <div class="report-filters">
        <label>时间范围
          <select v-model="rangeKey" aria-label="报表时间范围">
            <option v-for="item in RANGES" :key="item.key" :value="item.key">{{ item.label }}</option>
          </select>
        </label>
        <label>设备
          <select v-model="deviceId" aria-label="报表设备">
            <option value="">第一个采集端点</option>
            <option v-for="item in sensors" :key="item.id" :value="item.id">{{ endpoint(item) }}</option>
          </select>
        </label>
        <label>指标
          <select v-model="metricKey" aria-label="报表指标">
            <option v-for="key in availableMetrics" :key="key" :value="key">{{ fields[key]?.[0] || key }}</option>
          </select>
        </label>
      </div>

      <div class="report-summary" aria-live="polite">
        <p class="summary-text">{{ summary.text }}</p>
        <p v-if="summary.ok" class="summary-source">
          数据来源：{{ summary.source }} · 时间范围：{{ summary.range.text }} · 采样 {{ summary.stats.count }} 点
        </p>
        <p v-if="coverageNote" class="summary-source summary-source--hint">{{ coverageNote }}</p>
      </div>

      <div class="report-actions">
        <button class="m-button primary" type="button" :disabled="!!generating || !series.length" @click="exportCsv">
          {{ generating === 'csv' ? '生成中…' : '导出 CSV' }}
        </button>
        <button class="m-button" type="button" :disabled="!!generating || !series.length" @click="exportExcel">
          {{ generating === 'excel' ? '生成中…' : '导出 Excel' }}
        </button>
        <button class="m-button" type="button" :disabled="!!generating || !series.length" @click="exportPdf">
          {{ generating === 'pdf' ? '生成中…' : '导出 PDF' }}
        </button>
        <button class="m-button" type="button" :disabled="!!generating || !series.length" @click="runNow">
          {{ generating === 'server' ? '生成中…' : '登记服务端生成记录' }}
        </button>
      </div>

      <p v-if="error" class="rulefeedback bad" role="alert">{{ error }}</p>
      <p v-else-if="notice" class="rulefeedback good" aria-live="polite">{{ notice }}</p>
    </section>

    <section class="panel">
      <div class="panelhead">
        <div>
          <h2>定时报表</h2>
          <p>日报、周报与月报保存在本机并记录生成结果</p>
        </div>
      </div>
      <div class="schedule-form">
        <label>类型
          <select v-model="scheduleType" aria-label="定时报表类型">
            <option value="daily">日报</option>
            <option value="weekly">周报</option>
            <option value="monthly">月报</option>
          </select>
        </label>
        <label>生成时间
          <input v-model="scheduleAt" type="time" aria-label="定时报表生成时间" />
        </label>
        <button class="m-button primary" type="button" @click="addSchedule">保存定时报表</button>
      </div>
      <div v-if="schedules.length" class="tablewrap">
        <table>
          <caption class="visually-hidden">定时报表列表</caption>
          <thead>
            <tr>
              <th scope="col">类型</th>
              <th scope="col">范围</th>
              <th scope="col">生成时间</th>
              <th scope="col">最近执行</th>
              <th scope="col">状态</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in schedules" :key="item.id">
              <td>{{ scheduleLabel(item.type) }}</td>
              <td>{{ rangeLabel(item.range) }}</td>
              <td class="tnum">{{ item.at }}</td>
              <td class="tnum">{{ item.lastRun ? stamp(item.lastRun) : '尚未执行' }}</td>
              <td><span class="pill status-pill" :class="scheduleTone(item.status)"><i class="dot" />{{ item.status || '已启用' }}</span></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else-if="!loading" class="blank">尚未设置定时报表。</p>
      <p v-else class="blank">正在读取定时报表…</p>
    </section>

    <section class="panel">
      <div class="panelhead">
        <div>
          <h2>生成记录</h2>
          <p>本机保留最近 {{ history.length }} 次报表生成结果</p>
        </div>
      </div>
      <div v-if="history.length" class="tablewrap">
        <table>
          <caption class="visually-hidden">报表生成记录</caption>
          <thead>
            <tr>
              <th scope="col">类型</th>
              <th scope="col">文件</th>
              <th scope="col">大小</th>
              <th scope="col">生成时间</th>
              <th scope="col">状态</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in history" :key="item.id">
              <td>{{ item.type }}</td>
              <td class="report-file">{{ item.filename }}</td>
              <td class="tnum">{{ item.size ? (item.size / 1024).toFixed(1) + ' KB' : '—' }}</td>
              <td class="tnum">{{ stamp(item.at) }}</td>
              <td><span class="pill status-pill" :class="item.status === '成功' ? 'good' : 'bad'"><i class="dot" />{{ item.status }}</span></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="blank">还没有生成过报表。</p>
    </section>
  </div>
</template>

<style scoped>
.report-view {
  display: grid;
  gap: 16px;
}
.report-filters {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  padding: 0 18px 12px;
}
.report-head {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--app-meta);
}
.report-sync-time {
  white-space: nowrap;
}
.report-filters label,
.schedule-form label {
  display: grid;
  gap: 5px;
  font-size: 12px;
}
.report-filters select,
.schedule-form select,
.schedule-form input {
  min-height: 44px;
  min-width: 160px;
}
.report-summary {
  padding: 0 18px 12px;
}
.summary-text {
  margin: 0 0 6px;
  font-size: 15px;
  line-height: 1.65;
}
.summary-source {
  margin: 0;
  font-size: 12px;
  color: var(--app-meta);
}
.summary-source--hint {
  margin-top: 4px;
  color: var(--color-warning);
}
.report-actions {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  padding: 0 18px 12px;
}
.report-actions .m-button {
  min-height: 44px;
}
.schedule-form {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  align-items: end;
  padding: 0 18px 12px;
}
.schedule-form .m-button {
  min-height: 44px;
}
.report-file {
  overflow-wrap: anywhere;
}
@media (max-width: 640px) {
  .report-actions .m-button,
  .schedule-form .m-button {
    width: 100%;
  }
}
</style>
