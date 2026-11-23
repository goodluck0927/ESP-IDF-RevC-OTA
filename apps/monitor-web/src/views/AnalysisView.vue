<script setup>
import { computed, defineAsyncComponent, nextTick, onMounted, ref } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import { isTabNavigationKey, nextTabIndex } from '../tabs-navigation.js'
const EnvironmentTrend = defineAsyncComponent(() => import('../components/EnvironmentTrend.vue'))
const ReconnectHint = defineAsyncComponent(() => import('../components/ui/ReconnectHint.vue'))
const ReportView = defineAsyncComponent(() => import('./ReportView.vue'))
import { api } from '../stores/session'
import { endpoint, fields, number, stamp, formatRelativeTime } from '../format'
import { useDashboardSource } from '../analysis/source.js'
import {
  computeHealth,
  describeCoverage,
  detectAnomalies,
  detectGaps,
  mergeAnomalies,
  summarizeSeries,
} from '../analysis/summary.js'

const props = defineProps({
  canOpenAutomation: Boolean,
  dashboard: { type: Object, default: () => ({}) },
  devices: { type: Array, default: () => [] },
  now: { type: Number, default: () => Date.now() },
})

const emit = defineEmits(['open-rules'])

// 报表中心属于非首屏模块，按需动态载入。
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

const rangeKey = ref('10m')
const metricKey = ref('temperature')
const tab = ref('trend')
const compareIds = ref([])
const overlayFields = ref([])
const anomalies = ref([])
const health = ref([])
const loading = ref(true)
const error = ref('')
const notice = ref('')

const TABS = [
  { id: 'trend', name: '趋势与异常', icon: 'trend' },
  { id: 'report', name: '报表中心', icon: 'file' },
]

// tablist 的 roving tabindex 与方向键导航：只有选中的 tab 可 Tab 到达，
// 方向键在 tablist 内切换选中项并把焦点带走。
const tabList = ref(null)

async function onTabKeydown(event) {
  if (!isTabNavigationKey(event.key)) return
  // 方向键不应该同时让页面横向滚动。
  event.preventDefault()
  const current = TABS.findIndex(item => item.id === tab.value)
  const target = nextTabIndex(current, event.key, TABS.length)
  const next = TABS[target]
  if (!next) return
  tab.value = next.id
  await nextTick()
  tabList.value?.querySelector(`#analysis-tab-${next.id}`)?.focus()
}

const RANGES = [
  { key: '10m', label: '最近 10 分钟', ms: 10 * 60_000 },
  { key: '1h', label: '过去 1 小时', ms: 3600_000 },
  { key: '24h', label: '过去 24 小时', ms: 86400_000 },
  { key: '7d', label: '过去 7 天', ms: 7 * 86400_000 },
]
const range = computed(() => RANGES.find((item) => item.key === rangeKey.value) || RANGES[1])

const sensors = computed(() => dashboard.value?.sensors || [])
const selectedMetric = computed(() => {
  const available = Object.keys(sensors.value[0]?.readings || {})
  return available.includes(metricKey.value) ? metricKey.value : available[0] || 'temperature'
})
const metricInfo = computed(() => fields[selectedMetric.value] || [selectedMetric.value, ''])

const seriesFor = (item, key) => (item?.series?.[key] ?? [])

const primarySeries = computed(() => {
  const item = sensors.value[0]
  return seriesFor(item, selectedMetric.value)
})

const summary = computed(() => summarizeSeries(primarySeries.value, {
  unit: metricInfo.value[1],
  label: metricInfo.value[0],
  thresholds: THRESHOLDS[selectedMetric.value] || null,
  rangeMs: range.value.ms,
  now: now.value,
  source: sensors.value[0] ? endpoint(sensors.value[0]) : '本机采集',
}))

const coverageNote = computed(() => describeCoverage(
  summary.value.range,
  range.value.ms,
  summary.value.stats?.count || 0,
))

const localAnomalies = computed(() => {
  const groups = []
  for (const item of sensors.value) {
    for (const [key, series] of Object.entries(item.series || {})) {
      const info = fields[key] || [key, '']
      groups.push(detectAnomalies(series, {
        unit: info[1],
        label: info[0],
        thresholds: THRESHOLDS[key] || null,
        source: endpoint(item),
        window: 5,
        stdFactor: 2,
        flatMs: 60_000,
      }).map(record => ({ ...record, field: key, device: item.id })))
      groups.push(detectGaps(series, 15_000, { label: info[0], source: endpoint(item) })
        .map(record => ({ ...record, field: key, device: item.id })))
    }
  }
  return mergeAnomalies(groups)
})

const allAnomalies = computed(() => {
  const remote = anomalies.value || []
  return mergeAnomalies([remote, localAnomalies.value])
})

// 健康度目标：继电器设备 + 采集端点，统一成本地可解释口径（上报频率、延迟、失败率、最近离线）。
const healthTargets = computed(() => [
  ...devices.value.map((device) => ({
    role: device.role || '',
    name: device.name || device.role || '未知设备',
    kind: device.kind || '继电器',
    seen: device.seen ?? null,
    timing: device.timing || {},
    lastOffline: device.lastOffline ?? null,
  })),
  ...sensors.value.map((sensor) => ({
    role: sensor.id || '',
    name: endpoint(sensor),
    kind: '采集端点',
    seen: sensor.seen ?? null,
    timing: sensor.timing || {},
    lastOffline: sensor.lastOffline ?? null,
  })),
])

const localHealth = computed(() => healthTargets.value.map((target) => computeHealth(target, { now: now.value })))

// 服务端健康度字段口径不同（status 为 online/stale/offline，耗时为 cadence/latency），统一归一化后再展示。
function normalizeRemoteHealth(item) {
  const status = item.status === 'online' ? 'good'
    : item.status === 'stale' ? 'amber'
      : item.status === 'offline' ? 'bad' : 'neutral'
  const statusLabel = { good: '正常', amber: '需关注', bad: '需维护', neutral: '待确认' }[status]
  const cadence = Number.isFinite(item.cadenceMs) ? item.cadenceMs
    : Number.isFinite(item.cadence) && item.cadence > 0 ? item.cadence : null
  const latency = Number.isFinite(item.latencyMs) ? item.latencyMs
    : Number.isFinite(item.latency) && item.latency > 0 ? item.latency : null
  const failure = Number.isFinite(item.failureRate) ? item.failureRate : null
  return {
    role: item.role || '',
    name: item.name || item.role || '未知设备',
    type: item.type === 'endpoint' ? '采集端点' : item.type === 'relay' ? '继电器' : (item.type || '设备'),
    cadenceMs: cadence,
    latencyMs: latency,
    failureRate: failure,
    lastOffline: item.lastOffline ?? null,
    status,
    statusLabel,
    advice: item.advice || '暂无维护建议',
  }
}

const allHealth = computed(() => {
  const known = new Set(localHealth.value.map((item) => item.role))
  const remote = (health.value || []).map(normalizeRemoteHealth).filter((item) => item.role && !known.has(item.role))
  return [...localHealth.value, ...remote]
})

const compareOptions = computed(() => sensors.value.map((item) => ({
  id: item.id,
  label: endpoint(item),
})))

function toggleCompare(id) {
  compareIds.value = compareIds.value.includes(id)
    ? compareIds.value.filter((item) => item !== id)
    : [...compareIds.value, id]
}

function toggleOverlay(key) {
  overlayFields.value = overlayFields.value.includes(key)
    ? overlayFields.value.filter((item) => item !== key)
    : [...overlayFields.value, key]
}

function severityTone(severity) {
  if (severity === 'high') return 'bad'
  if (severity === 'medium' || severity === 'warning') return 'amber'
  return 'neutral'
}

function healthTone(status) {
  if (status === 'good') return 'good'
  if (status === 'amber') return 'amber'
  if (status === 'bad') return 'bad'
  return 'neutral'
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`
  if (ms < 3600_000) return `${Math.round(ms / 60_000)} 分钟`
  const hours = Math.floor(ms / 3600_000)
  const minutes = Math.round((ms % 3600_000) / 60_000)
  return minutes ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`
}

onMounted(async () => {
  loading.value = true
  error.value = ''
  try {
    const [anomalyReply, healthReply] = await Promise.all([
      api('anomalies').catch(() => ({ items: [] })),
      api('health').catch(() => ({ items: [] })),
    ])
    anomalies.value = anomalyReply.items || []
    health.value = healthReply.items || []
    notice.value = anomalies.value.length
      ? `已同步服务端异常记录 ${anomalies.value.length} 条`
      : '服务端暂无异常记录，当前仅使用本机采样判定'
  } catch (e) {
    error.value = e.message || '无法读取异常与健康度数据'
  } finally {
    loading.value = false
  }
})
</script>

<template>
  <div class="analysis-view">
    <nav ref="tabList" class="analysis-tabs" role="tablist" aria-label="数据分析子视图" @keydown="onTabKeydown">
      <button
        v-for="item in TABS"
        :key="item.id"
        :id="`analysis-tab-${item.id}`"
        type="button"
        role="tab"
        class="analysis-tab"
        :class="{ selected: tab === item.id }"
        :aria-selected="tab === item.id"
        :aria-controls="`analysis-panel-${item.id}`"
        :tabindex="tab === item.id ? 0 : -1"
        @click="tab = item.id"
      >
        <UiIcon :name="item.icon" :size="16" />
        <span>{{ item.name }}</span>
      </button>
      <span class="analysis-sync">
        <span class="pill status-pill" :class="source.connected.value ? 'good' : 'bad'">
          <i class="dot" />{{ source.connected.value ? '实时同步中' : '连接中断' }}
        </span>
        <span class="analysis-sync-time">最近刷新 {{ source.snapshotAt.value ? formatRelativeTime(source.snapshotAt.value) : '—' }}</span>
        <span v-if="source.stale.value" class="pill status-pill amber"><i class="dot" />离线快照</span>
        <ReconnectHint :connected="source.connected.value" :reconnect="source.reconnect.value" />
      </span>
    </nav>

    <div class="analysis-panels" role="tabpanel" :id="`analysis-panel-${tab}`" :aria-labelledby="`analysis-tab-${tab}`">
    <template v-if="tab === 'trend'">
    <section class="panel">
      <div class="panelhead">
        <div>
          <h2>趋势分析</h2>
          <p>对比分析、智能摘要与异常统计</p>
        </div>
        <UiIcon name="trend" :size="18" />
      </div>

      <div class="analysis-filters">
        <label>时间范围
          <select v-model="rangeKey" aria-label="分析时间范围">
            <option v-for="item in RANGES" :key="item.key" :value="item.key">{{ item.label }}</option>
          </select>
        </label>
        <label>分析指标
          <select v-model="metricKey" aria-label="分析指标">
            <option v-for="key in Object.keys(sensors[0]?.readings || {})" :key="key" :value="key">
              {{ fields[key]?.[0] || key }}
            </option>
          </select>
        </label>
      </div>

      <div v-if="compareOptions.length > 1" class="analysis-chips">
        <span class="chips-label">对比设备</span>
        <button
          v-for="option in compareOptions"
          :key="option.id"
          type="button"
          class="chip"
          :class="{ 'chip--on': compareIds.includes(option.id) }"
          :aria-pressed="compareIds.includes(option.id)"
          @click="toggleCompare(option.id)"
        >
          {{ option.label }}
        </button>
      </div>

      <div v-if="Object.keys(sensors[0]?.readings || {}).length > 1" class="analysis-chips">
        <span class="chips-label">叠加指标</span>
        <button
          v-for="key in Object.keys(sensors[0]?.readings || {})"
          :key="key"
          type="button"
          class="chip"
          :class="{ 'chip--on': overlayFields.includes(key) }"
          :aria-pressed="overlayFields.includes(key)"
          @click="toggleOverlay(key)"
        >
          {{ fields[key]?.[0] || key }}
        </button>
      </div>

      <EnvironmentTrend
        v-if="sensors.length"
        :sensors="sensors"
        :now="now"
        :compare-ids="compareIds"
        :overlay-fields="overlayFields"
      />
      <div v-else class="emptychart"><UiIcon name="trend" :size="26" /><span>等待采集端点上报，暂无曲线数据</span></div>
    </section>

    <section class="panel">
      <div class="panelhead">
        <div>
          <h2>智能摘要</h2>
          <p>只做数据解释与建议，不做确定性诊断</p>
        </div>
        <span class="pill status-pill" :class="summary.ok ? 'good' : 'neutral'"><i class="dot" />{{ summary.ok ? '已生成' : '数据不足' }}</span>
      </div>
      <div class="summary-body" aria-live="polite">
        <p class="summary-text">{{ summary.text }}</p>
        <p v-if="summary.ok" class="summary-source">
          数据来源：{{ summary.source }} · 时间范围：{{ summary.range.text }}
        </p>
        <p v-if="summary.ok" class="summary-source">
          采样 {{ summary.stats.count }} 个点 · 平均 {{ number(summary.stats.average) }}{{ metricInfo[1] }}
          · 最高 {{ number(summary.stats.max) }}{{ metricInfo[1] }}
          · 最低 {{ number(summary.stats.min) }}{{ metricInfo[1] }}
        </p>
        <p v-if="coverageNote" class="summary-source summary-source--hint">{{ coverageNote }}</p>
      </div>
    </section>

    <section class="panel">
      <div class="panelhead">
        <div>
          <h2>异常统计</h2>
          <p>阈值超限、偏离滑动平均、变化率突增、数据缺失与长时间不变</p>
        </div>
        <span class="pill status-pill" :class="allAnomalies.length ? 'amber' : 'good'">
          <i class="dot" />{{ allAnomalies.length }} 条
        </span>
      </div>
      <p v-if="error" class="rulefeedback bad" role="alert">{{ error }}</p>
      <p v-else-if="notice" class="rulefeedback good" aria-live="polite">{{ notice }}</p>
      <div v-if="allAnomalies.length" class="tablewrap">
        <table>
          <caption class="visually-hidden">异常记录列表</caption>
          <thead>
            <tr>
              <th scope="col">类型</th>
              <th scope="col">触发条件</th>
              <th scope="col">开始时间</th>
              <th scope="col">持续</th>
              <th scope="col">最近读数</th>
              <th scope="col">建议动作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in allAnomalies" :key="item.id" class="anomaly-row">
              <td><span class="pill status-pill" :class="severityTone(item.severity)"><i class="dot" />{{ item.type }}</span></td>
              <td class="anomaly-condition">
                <strong>{{ item.condition }}</strong>
                <small>{{ item.source }}</small>
              </td>
              <td class="tnum">{{ stamp(item.startedAt) }}</td>
              <td class="tnum">{{ formatDuration(item.durationMs) }}</td>
              <td class="tnum">{{ number(item.lastValue) }}{{ Number.isFinite(item.lastValue) ? ' ' + (fields[item.field]?.[1] || '') : '' }}</td>
              <td class="anomaly-advice">
                {{ item.advice }}
                <button v-if="canOpenAutomation && fields[item.field]" type="button" class="m-button small"
                  @click="emit('open-rules', { metric: item.field, device: item.device || item.source })">按指标查看规则</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else-if="!loading" class="blank">当前时段没有检测到异常。</p>
      <p v-else class="blank">正在读取异常记录…</p>
    </section>

    <section class="panel">
      <div class="panelhead">
        <div>
          <h2>设备健康度</h2>
          <p>上报频率、延迟、失败率与最近离线</p>
        </div>
      </div>
      <div v-if="allHealth.length" class="tablewrap">
        <table>
          <caption class="visually-hidden">设备健康度列表</caption>
          <thead>
            <tr>
              <th scope="col">设备</th>
              <th scope="col">状态</th>
              <th scope="col">上报频率</th>
              <th scope="col">延迟</th>
              <th scope="col">失败率</th>
              <th scope="col">最近离线</th>
              <th scope="col">维护建议</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in allHealth" :key="item.role || item.name">
              <td><strong>{{ item.name }}</strong><small>{{ item.type }}</small></td>
              <td><span class="pill status-pill" :class="healthTone(item.status)"><i class="dot" />{{ item.statusLabel }}</span></td>
              <td class="tnum">{{ item.cadenceMs ? formatDuration(item.cadenceMs) : '—' }}</td>
              <td class="tnum">{{ item.latencyMs === null ? '—' : formatDuration(item.latencyMs) }}</td>
              <td class="tnum">{{ item.failureRate === null || item.failureRate === undefined ? '—' : (item.failureRate * 100).toFixed(1) + '%' }}</td>
              <td class="tnum">{{ item.lastOffline ? formatRelativeTime(item.lastOffline) : '—' }}</td>
              <td class="anomaly-advice">{{ item.advice }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="blank">暂无设备健康度数据。</p>
    </section>
    </template>

    <ReportView
      v-else
      :dashboard="dashboard"
      :devices="devices"
      :now="now"
    />
    </div>
  </div>
</template>

<style scoped>
.analysis-view {
  display: grid;
  gap: 16px;
}
/* tabpanel 包裹层：保持原先「多个面板之间 16px 间距」的排布。 */
.analysis-panels {
  display: grid;
  gap: 16px;
  min-width: 0;
}
.analysis-tabs {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 10px 14px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-lg);
  background: var(--app-surface);
}
.analysis-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 44px;
  padding: 0 14px;
  border: 1px solid transparent;
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--app-muted);
  font-size: 13px;
  cursor: pointer;
  transition: background-color 180ms ease, color 180ms ease, border-color 180ms ease, transform 180ms ease;
}
.analysis-tab:hover {
  background: var(--app-hover);
}
.analysis-tab:active {
  transform: scale(0.98);
}
.analysis-tab.selected {
  border-color: var(--app-accent);
  background: var(--app-accent-soft);
  color: var(--app-accent);
  font-weight: 600;
}
.analysis-sync {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
  font-size: 12px;
  color: var(--app-meta);
}
.analysis-sync-time {
  white-space: nowrap;
}
.analysis-filters {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  padding: 0 18px 12px;
}
.analysis-filters label {
  display: grid;
  gap: 5px;
  font-size: 12px;
}
.analysis-filters select {
  min-height: 44px;
  min-width: 160px;
}
.analysis-chips {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 0 18px 12px;
}
.chips-label {
  font-size: 12px;
  color: var(--app-meta);
}
.chip {
  min-height: 32px;
  padding: 6px 12px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-pill);
  background: var(--app-surface);
  color: var(--app-text);
  font-size: 12px;
  cursor: pointer;
  transition: background-color 150ms ease, border-color 150ms ease, transform 150ms ease;
}
.chip:hover { background: var(--app-hover); }
.chip:active { transform: scale(0.98); }
.chip--on {
  border-color: var(--app-accent);
  background: var(--app-accent-soft);
  color: var(--app-accent);
}
.summary-body {
  padding: 4px 18px 16px;
}
.summary-text {
  margin: 0 0 8px;
  font-size: 15px;
  line-height: 1.65;
  color: var(--app-text);
}
.summary-source {
  margin: 0 0 4px;
  font-size: 12px;
  color: var(--app-meta);
}
.summary-source--hint {
  color: var(--color-warning);
}
.anomaly-row {
  transition: background-color 250ms ease;
  animation: anomaly-in 250ms ease-out;
}
.anomaly-row:nth-child(even) { background: var(--app-surface-2); }
.anomaly-condition {
  overflow-wrap: anywhere;
}
.anomaly-condition small {
  display: block;
  color: var(--app-meta);
  font-size: 11px;
}
.anomaly-advice {
  overflow-wrap: anywhere;
  color: var(--app-muted);
}
@keyframes anomaly-in {
  from { opacity: 0.4; background: var(--app-accent-soft); }
  to { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .anomaly-row { animation: none; }
  .chip { transition: none; }
  .analysis-tab { transition: none; }
}
</style>
