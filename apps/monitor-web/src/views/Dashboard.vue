<script setup>
import { liquidGlass as vLiquidGlass } from '../liquid-glass'
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import MetricCard from '../components/monitor/MetricCard.vue'
import DevvizNodeTable from '../components/monitor/devviz-node-table.vue'
import ReconnectHint from '../components/ui/ReconnectHint.vue'
import { api, session } from '../stores/session'
import { can } from '../permissions'
import { network } from '../offline.js'
import { restoreFocus } from '../focus-restore.js'
import { STATUS, createStatusMachine, guardDuplicate, withTimeout } from '../state'
import { STALE_MS, age, cadence, dur, endpoint, fields, number, roleName, sessionNote, stamp, telemetryStatus } from '../format'
import { createRetryController } from '../data-quality.js'
import { summarizeSensor } from '../quality-marks.js'

const HistoryTrend = defineAsyncComponent(() => import('../components/EnvironmentTrend.vue'))
const RegionMap = defineAsyncComponent(() => import('../components/monitor/RegionMap.vue'))
const DeviceDetailPanel = defineAsyncComponent(() => import('../components/monitor/DeviceDetailPanel.vue'))
const NotificationCenter = defineAsyncComponent(() => import('../components/monitor/NotificationCenter.vue'))
const DeviceView = defineAsyncComponent(() => import('./DeviceView.vue'))

const props = defineProps({
  hasAnalysisWorkspace: Boolean,
  // 深链里的目标设备：命中已配置设备时自动选中，否则沿用原有默认选择。
  device: { type: String, default: '' },
})

const monitorPages = [
  { id: 'overview', name: '设备总览', icon: 'grid', description: '查看现场读数、采集趋势与执行器状态' },
  { id: 'devices', name: '设备管理', icon: 'chip', description: '查看采集端点与继电器，并维护设备登记' },
  { id: 'history', name: '历史曲线', icon: 'trend', description: '回放本次服务运行期间最近十分钟的现场读数' },
  { id: 'alerts', name: '运行提醒', icon: 'bell', description: '查看上报超时、连接和采集质量提醒' },
  { id: 'events', name: '操作记录', icon: 'terminal', description: '查看本次服务运行期间的设备控制回执' }
]

const pages = computed(() => monitorPages.filter(page => page.id !== 'history' || !props.hasAnalysisWorkspace))
const current = ref('overview')
const railNav = ref(null)
const guide = ref(null)
const detailDialog = ref(null)
const detailId = ref('')
const detailItem = computed(() => mapItems.value.find(item => item.id === detailId.value) || null)
let dialogTrigger = null
const selected = ref('')
const viewMode = ref('table')
const users = ref([])
// 归属列仅管理员可见，子用户不暴露其他账户信息。
const ownerNames = computed(() => can(session, 'user:read')
  ? Object.fromEntries(users.value.map(user => [user.id, user.displayName || user.username]))
  : null)
const mapData = ref({ devices: [], regions: [] })
const mapSelectedId = ref('')
const notifyOpen = ref(false)
const unreadCount = ref(0)
// 通知中心的触发控件（铃铛按钮）：关闭后把焦点还回去。
const notifyButton = ref(null)
let notifyTrigger = null
// 继电器控制使用统一状态机：请求中 → 等待设备回报 → 成功 / 失败 / 超时。
const relayState = createStatusMachine(STATUS.IDLE)
const pending = computed(() => relayState.status === STATUS.PENDING || relayState.status === STATUS.WAITING)
const feedback = ref('')
const failure = computed(() => relayState.status === STATUS.FAILED || relayState.status === STATUS.TIMEOUT)
// 客户端看门狗略高于服务端 15 秒设备回执等待，避免用浏览器侧超时提前误判设备结果。
const COMMAND_TIMEOUT_MS = 30_000
// 切换目标设备时递增令牌并取消在途请求，防止把上一台设备的结果显示给当前设备。
let relayToken = 0
let relayCancel = null
const alertFilter = ref('all')
const toast = reactive({ show: false, message: '', tone: 'info', timer: null })
const data = ref({ now: Date.now(), devices: [], sensors: [], events: [], sensorLink: false, sensorsConfigured: false })
const serviceConnected = ref(false)
const connected = computed(() => serviceConnected.value && network.online)
const canControl = computed(() => can(session, 'device:control'))
const canManageAutomation = computed(() => can(session, 'system:manage'))
const automationEnabled = ref(undefined)
const automationSaving = ref(false)
const automationError = ref('')
let automationRevision = 0
// 断线重连状态：记录已重试次数与下一次尝试时间，界面上明示而不是静默轮询。
const reconnect = ref({ attempt: 0, nextAttemptAt: 0, nextDelayMs: 0 })
const retry = createRetryController({ baseMs: 1000, maxMs: 30_000 })
const error = ref('')
const loaded = ref(false)
const authError = ref('')
const conflict = ref('')
const dataState = ref('loading')
const confirmPending = ref(false)
let timer
let active = true
let refreshQueued = false
let refreshing = false

const page = computed(() => pages.value.find(p => p.id === current.value) || pages.value[0])
const target = computed(() => data.value.devices.find(d => d.role === selected.value))
const confirmations = reactive(new Map())
const confirmation = computed(() => confirmations.get(selected.value))
// A command receipt and dashboard telemetry both use server timestamps.
const relayReport = computed(() => {
  const device = target.value
  const ack = confirmation.value
  if (device && ack && !(device.seen > ack.at)) return { state: ack.action, at: ack.at }
  return { state: device?.state, at: device?.seen }
})
const relayReady = computed(() => canControl.value && connected.value && automationEnabled.value === false &&
  !automationSaving.value && target.value?.fresh &&
  target.value.connected !== false && ['on', 'off'].includes(relayReport.value.state))
watch(() => data.value.devices, devices => {
  for (const device of devices) {
    const ack = confirmations.get(device.role)
    if (!ack || !(device.seen > ack.at)) continue
    confirmations.delete(device.role)
    if (device.role === selected.value && device.state !== ack.action && relayState.status === STATUS.SUCCESS) {
      relayState.reset()
      feedback.value = ''
    }
  }
})
const configuredDevices = computed(() => data.value.devices.filter(device => device.configured))
const deviceName = computed(() => new Map(configuredDevices.value.map(device => [device.role, roleName(device)])))
// 已加载过数据但本机服务当前断开：界面停留在上次快照，只标「待确认 / 上次快照」，不伪装设备离线。
const stale = computed(() => loaded.value && !connected.value)

// 四类问题分开呈现：继电器上报超时（带观测年龄）、网关订阅缺失（sensorLink 权威，不归咎端点）、
// 传感器样本过旧（更新延迟，带延迟时长）与采集值无效。浏览器/服务断开的快照语境由 stale 覆盖。
const alerts = computed(() => {
  const { devices, sensors, sensorsConfigured, sensorLink, now } = data.value
  const rows = devices.filter(d => !d.fresh).map(d => ({
    name: deviceName.value.get(d.role) || d.role,
    role: d.role,
    text: telemetryStatus(d, { stale: stale.value }) + (d.seen ? ' · ' + age(d.seen, now) : ''),
    seen: d.seen,
    page: 'devices',
    category: 'connection',
    severity: 2,
  }))
  if (!sensorLink) rows.push({ name: '采集网关', text: sensorsConfigured ? '等待遥测连接' : '尚未配置采集订阅', page: props.hasAnalysisWorkspace ? 'devices' : 'history', category: 'connection', severity: 2, seen: now })
  else for (const s of sensors) {
    if (s.seen && now - s.seen > STALE_MS) rows.push({ name: endpoint(s), role: s.id, text: '更新延迟 · ' + dur(now - s.seen), seen: s.seen, page: 'devices', category: 'collection', severity: 1 })
    else if (Object.values(s.readings).includes(null)) rows.push({ name: endpoint(s), role: s.id, text: '采集值无效', seen: s.seen, page: 'devices', category: 'collection', severity: 3 })
  }
  for (const event of data.value.events.filter(item => !item.ok).slice(0, 8)) {
    rows.push({
      name: deviceName.value.get(event.role) || event.role,
      role: event.role,
      text: `${event.action === 'on' ? '开启' : '关闭'}操作未确认`,
      seen: event.at,
      page: 'events',
      category: 'control',
      severity: 3,
    })
  }
  return rows.sort((a, b) => b.severity - a.severity || (b.seen || 0) - (a.seen || 0))
})
const filteredAlerts = computed(() => alertFilter.value === 'all'
  ? alerts.value
  : alerts.value.filter(item => item.category === alertFilter.value))
const online = computed(() => nodes.value.filter(node => node.status === '在线').length)
const nodes = computed(() => {
  const boards = data.value.devices.map(d => ({
    id: d.role,
    name: deviceName.value.get(d.role) || d.role,
    kind: '继电器',
    status: telemetryStatus(d, { stale: stale.value }),
    fresh: d.fresh,
    owner: d.ownerUserId,
    seen: d.seen,
    detail: d.state ? (d.state === 'on' ? '手动 · 开启' : '手动 · 关闭') : '等待设备状态',
    count: d.count,
    pace: cadence(d.timing)
  }))
  const sensors = data.value.sensors.map(s => ({
    id: s.id,
    name: endpoint(s),
    kind: '传感器',
    status: telemetryStatus(s, { stale: stale.value, link: data.value.sensorLink }),
    fresh: s.fresh,
    owner: s.ownerUserId,
    seen: s.seen,
    detail: Object.entries(s.readings).map(([k, v]) => `${number(v)} ${fields[k]?.[1] || ''}`).join(' / '),
    count: s.count,
    pace: cadence(s.timing),
    // 数据质量标记：只陈述观测事实，正常时保持安静，异常时才升级为可读提示。
    quality: summarizeSensor(s, { now: data.value.now })
  }))
  return [...boards, ...sensors]
})
const controlState = computed(() => {
  const status = relayState.status
  if (status === STATUS.PENDING) return 'submitting'
  if (status === STATUS.WAITING) return 'waiting'
  if (status === STATUS.SUCCESS) return 'confirmed'
  if (status === STATUS.TIMEOUT) return 'timeout'
  if (status === STATUS.FAILED || status === STATUS.CANCELLED) return 'failed'
  return relayReport.value.state || 'unknown'
})
const reports = computed(() => data.value.devices.reduce((total, d) => total + (d.count || 0), 0) + data.value.sensors.reduce((total, s) => total + (s.count || 0), 0))
const dateLabel = computed(() => new Date(data.value.now).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' }))
const connText = computed(() => connected.value ? '本机服务已连接' : loaded.value ? '正在重连本机服务' : '正在连接本机服务')
const liveText = computed(() => connected.value ? (online.value ? '现场数据持续更新中' : '等待现场数据') : loaded.value ? '当前显示最近一次读数' : '正在连接现场')
const metrics = computed(() => ['temperature', 'humidity', 'illuminance'].map(field => {
  const sensor = [...data.value.sensors].filter(s => field in s.readings).sort((a, b) => Number(b.fresh) - Number(a.fresh) || b.seen - a.seen)[0]
  const liveNow = sensor && connected.value && sensor.fresh
  // 仅在网关订阅正常且页面与服务连通时判定「更新延迟」；订阅缺失由采集网关提醒单独说明。
  const delayed = sensor && sensor.seen && connected.value && data.value.sensorLink && data.value.now - sensor.seen > STALE_MS
  const ageText = delayed ? '更新延迟 ' + dur(data.value.now - sensor.seen) : age(sensor?.seen, data.value.now)
  const pace = cadence(sensor?.timing)
  return {
    field,
    label: fields[field][0],
    unit: fields[field][1],
    value: sensor?.readings[field] ?? '—',
    caption: sensor ? (liveNow ? '实时' : '最近一次') : '待采集',
    detail: sensor ? `${endpoint(sensor)} · ${ageText}${pace ? ' · ' + pace : ''}` : '等待采集端点上报'
  }
}))
// 继电器回报节奏：观测年龄、p95 间隔与会话事实（会话变化/时钟回退），只陈述事实，不推断断电或重启。
const targetTiming = computed(() => {
  const t = target.value
  if (!t) return ''
  return [age(t.seen, data.value.now), cadence(t.timing), sessionNote(t.timing)].filter(Boolean).join(' · ')
})

function navigate(id) {
  current.value = id
  window.scrollTo({ top: 0, behavior: 'instant' })
  nextTick(() => {
    railNav.value?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' })
  })
}
watch(() => props.hasAnalysisWorkspace, available => {
  if (available && current.value === 'history') navigate('overview')
})
function showToast(message, tone = 'info') {
  window.clearTimeout(toast.timer)
  Object.assign(toast, { show: true, message, tone })
  toast.timer = window.setTimeout(() => { toast.show = false }, tone === 'error' ? 7000 : 3500)
}
async function refresh() {
  if (!active) return
  if (document.hidden || !network.online || refreshing) {
    refreshQueued = true
    return
  }
  clearTimeout(timer)
  refreshQueued = false
  refreshing = true
  const revision = automationRevision
  try {
    const snapshot = await api('dashboard')
    if (!active || !network.online) return
    data.value = snapshot
    if (revision === automationRevision && !automationSaving.value) {
      const enabled = snapshot.automationControlEnabled
      automationEnabled.value = typeof enabled === 'boolean' ? enabled : null
    }
    syncSelectedDevice()
    applyRouteDevice()
    serviceConnected.value = true
    error.value = ''
    loaded.value = true
    retry.recordSuccess()
    reconnect.value = { ...retry.state }
  } catch (cause) {
    if (!active || !network.online) return
    serviceConnected.value = false
    error.value = cause.message || '无法获取实时数据'
    retry.recordFailure()
    reconnect.value = { ...retry.state }
  } finally {
    refreshing = false
    if (active) timer = setTimeout(refresh, refreshQueued || connected.value ? 1000 : Math.max(1000, retry.state.nextDelayMs))
  }
}

watch(() => network.online, online => {
  if (online) refresh()
  else {
    serviceConnected.value = false
    refreshQueued = true
  }
})

async function loadUsers() {
  if (!can(session, 'user:read')) return
  try {
    const reply = await api('users')
    users.value = reply.users || []
  } catch {
    users.value = []
  }
}
function onVisibilityChange() {
  if (!document.hidden && refreshQueued) {
    refreshQueued = false
    refresh()
  }
}
// 设备是否「已回报但超时」：服务端会阻塞等待设备回执，未收到回执时以超时错误返回。
function isAckTimeout(error) {
  if (!error) return false
  if (error.message === 'REQUEST_TIMEOUT' || error.code === 'REQUEST_TIMEOUT' || error.category === 'timeout') return true
  return typeof error.message === 'string' && error.message.includes('未收到匹配的设备回执')
}

async function saveAutomation(enabled) {
  if (!canManageAutomation.value || !connected.value || automationSaving.value) return
  automationRevision += 1
  automationSaving.value = true
  automationError.value = ''
  try {
    const result = await api('automation-control', { enabled }, 'PUT')
    if (typeof result.enabled !== 'boolean') throw new Error('无法确认控制方式')
    automationEnabled.value = result.enabled
    if (pending.value) {
      onTargetChange()
      feedback.value = '已停止等待旧指令，请以设备回报为准。'
    }
  } catch (cause) {
    automationEnabled.value = undefined
    automationError.value = cause.message || '保存控制方式失败'
  } finally {
    automationRevision += 1
    automationSaving.value = false
    refresh()
  }
}

// 继电器指令分级反馈：网页已接收 → 已下发到本机服务 → 设备已回报确认。
// guardDuplicate 阻止并发重复提交；relayToken 保证切换设备后旧结果不会写进新目标。
const submitCommand = guardDuplicate(async (action) => {
  const role = selected.value
  const label = deviceName.value.get(role) || role
  if (!role || !relayReady.value || pending.value) return
  // 用 set 强制回到「请求中」：新一轮指令允许从任意终态重新开始。
  relayState.set(STATUS.PENDING)
  feedback.value = `指令已提交，正在下发到 ${label}…`
  const token = ++relayToken
  const [request, cancel] = withTimeout(api(`devices/${role}/command`, { action }), COMMAND_TIMEOUT_MS)
  relayCancel = cancel
  // 提前挂载拒绝处理器：切换设备时请求会被取消，这里避免出现未处理拒绝。
  let settled = false
  request.then(() => { settled = true }, () => { settled = true })
  try {
    // 让「请求中」短暂可感知，再进入「等待设备回报」。
    await new Promise(resolve => window.setTimeout(resolve, 320))
    if (token !== relayToken) return
    if (!settled) {
      relayState.transition(STATUS.WAITING)
      feedback.value = `正在等待 ${label} 回执…`
    }
    const reply = await request
    if (token !== relayToken) return
    if (reply?.ok !== true || reply.role !== role || reply.action !== action || !Number.isFinite(reply.at)) {
      relayState.transition(STATUS.FAILED)
      feedback.value = `${label} 的回执不完整或与本次指令不匹配，请到「操作记录」核对。`
      return
    }
    // Replayed receipts are historical and must not override live telemetry.
    if (!reply.replayed && !(target.value?.seen > reply.at)) confirmations.set(role, reply)
    relayState.transition(STATUS.SUCCESS)
    const elapsed = typeof reply.elapsed === 'number' ? ` · 耗时 ${(reply.elapsed / 1000).toFixed(1)}s` : ''
    // 幂等回放：服务端已执行过同一请求，不会重复下发设备命令，界面如实说明。
    const replayNote = reply.replayed ? ' · 本次为同一请求的幂等回放，未重复下发' : ''
    feedback.value = `上次指令：${label} 已回报并确认${reply.action === 'on' ? '开启' : '关闭'} · ${stamp(reply.at)}${elapsed}${replayNote}`
    showToast(feedback.value, 'success')
  } catch (error) {
    if (token !== relayToken) return
    if (error?.message === 'REQUEST_CANCELLED') {
      relayState.reset()
      feedback.value = ''
      return
    }
    if (isAckTimeout(error)) {
      relayState.transition(STATUS.TIMEOUT)
      feedback.value = `等候 ${label} 的回执超时，无法确认是否执行，请到「操作记录」核对。`
    } else if (error?.code === 'CONTROL_MODE_CHANGED') {
      relayState.reset()
      feedback.value = error.message
      refresh()
      return
    } else if (error?.code === 'AUTOMATION_CONTROL_ENABLED' || error?.code === 'CONTROL_MODE_UNAVAILABLE') {
      automationRevision += 1
      automationEnabled.value = error.code === 'AUTOMATION_CONTROL_ENABLED' ? true : null
      relayState.transition(STATUS.FAILED)
      feedback.value = error.message
      refresh()
    } else if (error?.code === 'RATE_LIMITED') {
      relayState.transition(STATUS.FAILED)
      feedback.value = `操作过于频繁：${error?.message || '一分钟内对同一设备的操作次数已达上限，请稍后再试。'}`
    } else {
      relayState.transition(STATUS.FAILED)
      feedback.value = `${label} ${action === 'on' ? '开启' : '关闭'}指令失败：${error?.message || '未知错误'}`
    }
    showToast(feedback.value, 'error')
  } finally {
    if (relayCancel === cancel) relayCancel = null
  }
})

let relayGesture
let relayDragged = false

function startRelayGesture(event) {
  relayDragged = false
  if (!relayReady.value || pending.value || !event.isPrimary || event.button !== 0 ||
      !event.target.closest('.relay-track')) return
  relayGesture = { id: event.pointerId, x: event.clientX }
  event.currentTarget.setPointerCapture(event.pointerId)
}

function endRelayGesture(event) {
  if (relayGesture?.id !== event.pointerId) return
  const distance = event.clientX - relayGesture.x
  relayGesture = null
  if (event.type !== 'pointerup' || Math.abs(distance) < 12) return
  relayDragged = true
  const action = distance > 0 ? 'on' : 'off'
  if (relayReport.value.state !== action) submitCommand(action)
}

function toggleRelay(event) {
  if (relayDragged && event.detail !== 0) return
  return submitCommand(relayReport.value.state === 'on' ? 'off' : 'on')
}

// 切换目标设备：取消在途请求并清空上一台设备的状态，避免回报与目标不匹配。
function onTargetChange() {
  relayToken += 1
  if (relayCancel) { relayCancel(); relayCancel = null }
  // 释放防重复锁：旧命令尚未 settle 时，也能立刻向新目标下发指令；
  // release() 让旧代际失效，旧命令迟到的 finally 不会再误解锁新命令。
  submitCommand.release()
  relayState.reset()
  feedback.value = ''
}
function applyDeviceReply(reply) {
  data.value.devices = reply.devices
  syncSelectedDevice()
  applyRouteDevice()
}

// 地图数据独立拉取：接口不可用时降级为「仅有列表」，不阻塞实时刷新。
async function loadMap() {
  try {
    const reply = await api('map')
    mapData.value = { devices: reply.devices || [], regions: reply.regions || [] }
  } catch {
    mapData.value = { devices: [], regions: [] }
  }
}

async function loadUnread() {
  try {
    const reply = await api('notifications')
    unreadCount.value = reply.unread ?? (reply.items || []).filter(item => !item.read).length
  } catch {
    unreadCount.value = 0
  }
}

// 通知中心由铃铛按钮打开：打开时记住这个按钮，关闭后把焦点还回去，
// 让键盘用户不必从头 Tab。按钮已被卸载时安全跳过，不抛异常。
watch(notifyOpen, open => {
  if (open) {
    notifyTrigger = notifyButton.value
    return
  }
  const previous = notifyTrigger
  notifyTrigger = null
  restoreFocus(previous)
}, { flush: 'post' })

// 地图项 = 本机实时节点 + 地图坐标/区域/告警数。
const mapItems = computed(() => {
  const located = new Map((mapData.value.devices || []).map(item => [item.role, item]))
  // 地图接口当前不返回告警数，这里用本机实时提醒统计补上，保证异常徽标可用。
  const alertCount = new Map()
  for (const row of alerts.value) {
    if (!row.role) continue
    alertCount.set(row.role, (alertCount.get(row.role) || 0) + 1)
  }
  const base = nodes.value.map(node => {
    const extra = located.get(node.id) || {}
    return {
      id: node.id,
      name: node.name,
      kind: node.kind,
      status: node.status,
      fresh: node.fresh,
      seen: node.seen,
      detail: node.detail,
      location: extra.location || null,
      region: extra.region || '',
      alerts: extra.alerts || alertCount.get(node.id) || 0,
      readings: extra.readings || null,
    }
  })
  // 地图独有但本机尚未上报的设备也保留，避免登记后立刻消失。
  for (const item of mapData.value.devices || []) {
    if (base.some(entry => entry.id === item.role)) continue
    base.push({
      id: item.role,
      name: item.name || item.role,
      kind: '设备',
      status: item.status || '等待上报',
      fresh: false,
      seen: null,
      detail: '',
      location: item.location || null,
      region: item.region || '',
      alerts: item.alerts || alertCount.get(item.role) || 0,
      readings: item.readings || null,
    })
  }
  return base
})

const mapSelectedItem = computed(() => mapItems.value.find(item => item.id === mapSelectedId.value) || null)

function selectOnMap(id) {
  mapSelectedId.value = id
  const node = nodes.value.find(item => item.id === id)
  if (node?.kind === '继电器') setTarget(id)
}

function useInRelayControl(id) {
  if (!canControl.value) return
  detailDialog.value?.close()
  navigate('overview')
  setTarget(id)
  mapSelectedId.value = ''
  showToast('已在继电器控制中选中该设备', 'info')
}
// 统一改写目标设备：切换后清空上一台设备的控制状态。
function setTarget(role) {
  if (selected.value === role) return
  selected.value = role
  onTargetChange()
}
function syncSelectedDevice() {
  if (configuredDevices.value.some(device => device.role === selected.value)) return
  setTarget(configuredDevices.value[0]?.role || '')
}
// 深链设备落地：只在第一次命中时应用，避免后续轮询把用户手动切换的目标改回去。
let routeDeviceApplied = false
function applyRouteDevice() {
  if (routeDeviceApplied) return
  const role = props.device
  if (!role) return
  // 未登记、未配置或当前账户无权查看的设备不在列表里，保持原有默认选择。
  if (!configuredDevices.value.some(device => device.role === role)) return
  routeDeviceApplied = true
  setTarget(role)
}
// 深链设备随 URL 变化（含浏览器前进/后退）时重新落地一次。
watch(() => props.device, role => {
  routeDeviceApplied = false
  if (role) applyRouteDevice()
})
function openGuide(event) {
  dialogTrigger = event.currentTarget
  guide.value.showModal()
}

function openDetails(id, trigger) {
  dialogTrigger = trigger
  detailId.value = id
  detailDialog.value.showModal()
  nextTick(() => detailDialog.value?.querySelector('button')?.focus())
}

function restoreDialogFocus() {
  dialogTrigger?.focus()
  dialogTrigger = null
}

onMounted(() => {
  refresh()
  loadUsers()
  loadMap()
  loadUnread()
  document.addEventListener('visibilitychange', onVisibilityChange)
})
onUnmounted(() => {
  active = false
  onTargetChange()
  window.clearTimeout(toast.timer)
  clearTimeout(timer)
  document.removeEventListener('visibilitychange', onVisibilityChange)
})
</script>
<template>
  <div class="workspace glass-workspace">
    <aside class="rail glass-local-scene">
      <div class="navtitle">监控功能</div>
      <nav ref="railNav" v-liquid-glass class="glass-surface glass-local-nav" aria-label="监控功能导航">
        <button
          v-for="p in pages"
          :key="p.id"
          :class="{ selected: current === p.id }"
          :aria-current="current === p.id ? 'page' : undefined"
          :data-nav-id="p.id"
          @click="navigate(p.id)"
        >
          <UiIcon :name="p.icon" :size="17"/>
          <span>{{ p.name }}</span>
          <span v-if="p.id === 'alerts' && alerts.length" class="counter">{{ alerts.length }}</span>
          <UiIcon v-else-if="current === p.id" class="push" name="chevron" :size="12"/>
        </button>
      </nav>
    </aside>

    <main class="content">
      <div class="heading">
        <div>
          <h1>{{ page.name }}</h1>
          <p>{{ page.description }}</p>
        </div>
        <div class="datebox glass-local-scene" v-liquid-glass><span class="glass-material" aria-hidden="true"></span>
          <span class="connlabel"><i class="dot" :class="{ ok: connected }"/>{{ connText }}</span>
          <ReconnectHint :connected="connected" :reconnect="reconnect" />
          <span class="datetext">{{ dateLabel }}</span>
          <button
            ref="notifyButton"
            class="iconbutton"
            :aria-label="notifyOpen ? '关闭通知中心' : (unreadCount ? `打开通知中心，${unreadCount} 条未读` : '打开通知中心')"
            :aria-expanded="notifyOpen"
            @click="notifyOpen = !notifyOpen"
          >
            <UiIcon name="bell" :size="19"/>
            <i v-if="unreadCount" class="indicator"/>
          </button>
          <button class="m-button small" @click="openGuide"><UiIcon name="info" :size="13"/>接入说明</button>
        </div>
      </div>

      <div v-if="error || !network.online || stale" class="connbanner" role="status">
        <span class="connbanner-icon"><UiIcon name="wifi" :size="18"/></span>
        <div>
          <strong>{{ loaded ? '正在等待本机服务连接' : '暂时无法获取实时数据' }}</strong>
          <p>{{ !network.online ? '网络已断开' : error || '正在同步数据' }}。连接恢复后会自动更新。</p>
          <p v-if="stale">上次快照 {{ stamp(data.now) }}</p>
        </div>
        <ReconnectHint :connected="connected" :reconnect="reconnect" />
        <button class="m-button small" @click="openGuide">查看接入说明<UiIcon name="arrow" :size="12"/></button>
      </div>

      <template v-if="current === 'overview'">
        <div class="livebar" aria-live="polite">
          <span><i class="dot" :class="{ ok: connected && online > 0 }"/>{{ liveText }}</span>
          <span>{{ stale ? '离线快照 · ' : '' }}{{ loaded ? (connected ? '最近刷新' : '最近成功刷新') + ' ' + stamp(data.now) : '尚未刷新' }}</span>
        </div>
        <section class="metrics" aria-label="关键指标" aria-live="polite">
          <MetricCard
            v-for="m in metrics"
            :key="m.field"
            v-bind="m"
            icon="activity"
            :loading="!loaded"
          />
          <MetricCard
            label="在线设备"
            :value="online"
            unit="台"
            :caption="stale ? '上次快照' : connected ? '已上报' : '待确认'"
            :detail="`共 ${nodes.length} 台设备与端点`"
            icon="chip"
          />
          <MetricCard
            label="运行提醒"
            :value="alerts.length"
            unit="条"
            :caption="stale ? '上次快照' : '当前'"
            detail="设备连通与采集状态"
            icon="bell"
          />
        </section>
      </template>

      <div :key="current" class="panels page-enter" :class="{ overview: current === 'overview' }">
        <div class="primary">
          <HistoryTrend
            v-if="current === 'history' && !hasAnalysisWorkspace"
            :sensors="data.sensors"
            :now="data.now"
          />

          <component
            :is="DeviceView"
            v-if="current === 'devices'"
            :data="data"
            :nodes="nodes"
            :connected="connected"
            :stale="stale"
            @inspect="openDetails"
            @updated="applyDeviceReply"
            @notice="payload => showToast(payload.message, payload.tone)"
          />

          <section v-if="current === 'overview'" class="panel" tabindex="-1">
            <div class="panelhead">
              <div>
                <h2>设备状态</h2>
                <p>{{ online }} 台在线 · {{ nodes.length }} 台设备与端点{{ stale ? ' · 上次快照' : '' }}</p>
              </div>
              <div v-liquid-glass class="panel-actions glass-local-scene"><span class="glass-material" aria-hidden="true"></span>
                <div class="viewtoggle" role="group" aria-label="设备视图切换">
                  <button
                    type="button"
                    :class="{ selected: viewMode === 'table' }"
                    :aria-pressed="viewMode === 'table'"
                    @click="viewMode = 'table'"
                  >
                    列表
                  </button>
                  <button
                    type="button"
                    :class="{ selected: viewMode === 'map' }"
                    :aria-pressed="viewMode === 'map'"
                    @click="viewMode = 'map'"
                  >
                    区域地图
                  </button>
                </div>
                <button v-if="current === 'overview'" class="link" @click="navigate('devices')">
                  全部设备<UiIcon name="arrow" :size="13"/>
                </button>
              </div>
            </div>
            <template v-if="viewMode === 'map'">
              <RegionMap
                :items="mapItems"
                :regions="mapData.regions || []"
                :selected="mapSelectedId"
                :now="data.now"
                :connected="connected"
                :stale="stale"
                @select="selectOnMap"
                @close="mapSelectedId = ''"
              />
              <div class="mapdetail">
                <DeviceDetailPanel
                  :item="mapSelectedItem"
                  :now="data.now"
                  :connected="connected"
                  :stale="stale"
                  :can-control="canControl"
                  @close="mapSelectedId = ''"
                  @select-relay="useInRelayControl"
                />
              </div>
            </template>
            <DevvizNodeTable
              v-else
              :nodes="nodes"
              :data="data"
              :now="data.now"
              :connected="connected"
              :stale="stale"
              :owner-names="ownerNames"
              @inspect="openDetails"
            />
            <div v-if="!nodes.length" class="empty-state">
              <UiIcon name="search" :size="25"/>
              <strong>{{ loaded ? '等待设备上报' : '正在获取设备数据' }}</strong>
              <span>{{ loaded ? '设备登记后，等待首次回报即可显示实时状态。' : '页面会在收到数据后自动更新。' }}</span>
              <button v-if="loaded" class="m-button small" @click="openGuide">查看接入说明</button>
            </div>
          </section>

          <section v-if="current === 'alerts'" class="panel">
            <div class="panelhead">
              <h2>{{ stale ? '上次快照提醒' : '当前提醒' }}</h2>
              <span class="count">{{ filteredAlerts.length }} / {{ alerts.length }} 条未处理</span>
            </div>
            <div class="filterbar" role="group" aria-label="提醒分类筛选">
              <button v-for="item in [
                ['all', '全部'], ['connection', '连接'], ['collection', '采集'], ['control', '控制']
              ]" :key="item[0]" :class="{ selected: alertFilter === item[0] }" @click="alertFilter = item[0]">
                {{ item[1] }}
              </button>
            </div>
            <div class="alert-list" aria-live="polite">
              <button v-for="a in filteredAlerts" :key="a.category + '-' + a.name + '-' + a.seen" class="listrow alert-row" @click="navigate(a.page)">
                <i class="dot" :class="{ amber: a.severity < 3, bad: a.severity === 3 }"/>
                <strong>{{ a.name }}</strong>
                <span>{{ a.text }}</span>
                <small>{{ stamp(a.seen) }}</small>
              </button>
            </div>
            <div v-if="!filteredAlerts.length" class="empty-state">
              <UiIcon name="check" :size="25"/>
              <strong>当前筛选下没有提醒</strong>
              <span>设备连接、采集质量和控制回执暂未发现需要处理的问题。</span>
            </div>
          </section>

          <section v-if="current === 'events'" class="panel">
            <div class="panelhead">
              <h2>控制回执</h2>
              <span class="count">最近 {{ data.events.length }} 条</span>
            </div>
            <div v-for="(e, i) in data.events" :key="e.at + '-' + i" class="listrow">
              <i class="dot" :class="{ ok: e.ok }"/><strong>{{ deviceName.get(e.role) || e.role }}</strong><span>{{ e.action === 'on' ? '开启' : '关闭' }} · {{ e.ok ? '设备已确认' : '待核对' }}</span><small>{{ stamp(e.at) }}</small>
            </div>
            <p v-if="!data.events.length" class="blank">本次运行尚无网页开关操作</p>
          </section>
        </div>

        <aside v-if="current === 'overview'" class="controls">
          <section v-if="canControl || canManageAutomation" class="panel control">
            <div class="panelhead">
              <h2>继电器控制</h2>
              <UiIcon name="power" :size="18"/>
            </div>
            <div class="controlbody">
              <template v-if="configuredDevices.length">
                <label class="m-field">
                  目标设备
                  <select v-model="selected" :disabled="pending" aria-label="目标设备" @change="onTargetChange">
                    <option v-for="device in configuredDevices" :key="device.role" :value="device.role">{{ roleName(device) }}</option>
                  </select>
                </label>
                <div class="output" :class="`control-${controlState}`">
                  <div>
                    <small>{{ stale ? '最近回报' : '设备回报' }}</small>
                    <strong>{{ relayReport.state === 'on' ? '已开启' : relayReport.state === 'off' ? '已关闭' : '等待上报' }}</strong>
                    <small v-if="targetTiming" class="paceline">{{ targetTiming }}</small>
                  </div>
                  <span class="pill status-pill" :class="{ good: target?.fresh && connected, neutral: !target?.fresh }">
                    <i class="dot" :class="{ ok: target?.fresh && connected }"/>{{ target ? telemetryStatus(target, { stale }) : '连接中' }}
                  </span>
                </div>
              </template>
              <div class="relay-actions">
                <button v-if="configuredDevices.length" type="button" role="switch" class="relay-switch" aria-label="继电器电源"
                  :aria-checked="relayReport.state === 'on'" :disabled="!relayReady" :aria-disabled="pending"
                  aria-describedby="relay-feedback" @click="toggleRelay" @pointerdown="startRelayGesture"
                  @pointerup="endRelayGesture" @pointercancel="endRelayGesture" @lostpointercapture="endRelayGesture">
                  <span class="relay-track" aria-hidden="true"></span>
                  <span>{{ pending ? '等待设备确认…' : '继电器电源' }}</span>
                </button>
                <button v-if="automationEnabled !== null" type="button" role="switch" class="relay-switch"
                  aria-label="自动化控制" :aria-checked="automationEnabled === true" aria-describedby="automation-info"
                  :disabled="!canManageAutomation || !connected || automationSaving || automationEnabled === undefined"
                  @click="saveAutomation(!automationEnabled)">
                  <span class="relay-track" aria-hidden="true"></span>
                  <span>{{ automationSaving ? '保存中…' : '自动化控制' }}</span>
                </button>
                <button v-if="automationEnabled === null && canManageAutomation" type="button" class="relay-switch"
                  :disabled="!connected || automationSaving" @click="saveAutomation(false)">
                  {{ automationSaving ? '保存中…' : '恢复手动控制' }}
                </button>
              </div>
              <p v-if="configuredDevices.length" id="relay-feedback" class="feedback" :class="{ bad: failure, waiting: pending, success: controlState === 'confirmed' }" :role="failure ? 'alert' : 'status'" aria-live="polite">
                <span class="statechip" :class="`chip-${relayState.status}`">{{ relayState.label }}</span>
                {{ feedback || (relayReport.at ? (stale ? '上次回报 ' : '最新回报 ') + stamp(relayReport.at) : '等待设备回报后可控制') }}
              </p>
              <p id="automation-info" class="feedback" aria-live="polite">
                <template v-if="automationEnabled === true">
                  继电器由自动化规则控制。
                  <a v-if="can(session, 'rule:read')" href="#automation">前往自动化中心</a>
                </template>
                <template v-else-if="automationEnabled === false">可手动操作已授权设备。</template>
                <template v-else-if="automationEnabled === null">控制方式不可用，两种控制均已暂停。</template>
                <template v-else>正在确认控制方式。</template>
              </p>
              <p v-if="automationError" class="feedback bad" role="alert">{{ automationError }}</p>
            </div>
            <div v-if="!configuredDevices.length" class="empty-control">
              <UiIcon name="chip" :size="24"/>
              <strong>暂无可控制设备</strong>
              <span>请先在设备管理中登记继电器设备。</span>
              <button class="m-button small" @click="navigate('devices')">添加设备</button>
            </div>
          </section>

          <section class="panel">
            <div class="panelhead">
              <h2>现场提醒</h2>
              <UiIcon name="bell" :size="17"/>
            </div>
            <div v-if="alerts.length" class="brief">
              <div v-for="a in alerts.slice(0, 3)" :key="a.name">
                <i class="dot amber"/><span>{{ a.name }}</span><small>{{ a.text }}</small>
              </div>
            </div>
            <p v-else class="blank">当前设备上报正常</p>
            <button class="footlink" @click="navigate('alerts')">查看全部提醒<UiIcon name="arrow" :size="13"/></button>
          </section>
        </aside>
      </div>

      <footer class="foot">
        <span>
          <UiIcon name="clock" :size="13"/>{{ loaded ? (connected ? '最近刷新' : '最近成功刷新') + ' ' + stamp(data.now) : '尚未刷新' }}
        </span>
        <span>本次服务运行已接收 {{ reports }} 条回报</span>
      </footer>
    </main>
  </div>

  <Transition name="toast">
    <aside v-if="toast.show" class="toast" :class="toast.tone" role="status" aria-live="polite">
      <UiIcon :name="toast.tone === 'error' ? 'shield' : toast.tone === 'success' ? 'check' : 'info'" :size="17"/>
      <span>{{ toast.message }}</span>
      <button aria-label="关闭提示" @click="toast.show = false"><UiIcon name="close" :size="13"/></button>
    </aside>
  </Transition>

  <NotificationCenter
    :open="notifyOpen"
    @close="notifyOpen = false"
    @changed="loadUnread"
  />

  <dialog ref="detailDialog" aria-label="设备详情" @close="detailId = ''; restoreDialogFocus()">
    <DeviceDetailPanel v-if="detailId" :item="detailItem" :now="data.now" :connected="connected" :stale="stale"
      :can-control="canControl" @close="detailDialog.close()" @select-relay="useInRelayControl" />
  </dialog>
  <dialog ref="guide" @close="restoreDialogFocus" aria-labelledby="guide-title" @click="e => { if (e.target === guide) guide.close() }">
    <div class="dialoghead">
      <h2 id="guide-title">设备接入说明</h2>
      <button class="iconbutton" aria-label="关闭接入说明" @click="guide.close()">
        <UiIcon name="close" :size="16"/>
      </button>
    </div>
    <ol>
      <li>
        <strong>独立继电器通道</strong>
        <p>每台继电器通过专用 MQTT 通道上报，互不影响；最近 15 秒内有回报的设备才可操作。</p>
      </li>
      <li>
        <strong>环境遥测</strong>
        <p>环境读数来自 RevC 网关的 Modbus 采集端点；图表按接收时间保留最近十分钟，每四秒显示一个读数。</p>
      </li>
      <li>
        <strong>操作回执</strong>
        <p>网页指令只作用于所选设备，完成后在「操作记录」中显示设备确认回执。</p>
      </li>
    </ol>
    <div class="dialognote">
      <UiIcon name="shield" :size="15"/>本机控制台仅监听 127.0.0.1，登录凭证只保存在本机，不会上传。
    </div>
    <div class="dialogfoot">
      <button class="m-button primary" @click="guide.close()">我知道了</button>
    </div>
  </dialog>
</template>

<style>
.m-field { display: grid; gap: 7px; font-size: 13px; }
.workspace { display: grid; grid-template-columns: 202px minmax(0, 1fr); min-height: 100vh; }
.rail { display: flex; flex-direction: column; border-right: 1px solid var(--color-border); padding: 28px 14px 21px; background: var(--color-bg-surface-2); }
.navtitle { color: var(--app-meta); font-size: 12px; padding: 0 12px 10px; }
.rail nav { display: grid; gap: 4px; position: relative; }
.rail nav button { display: flex; align-items: center; text-align: left; gap: 10px; min-height: 44px; padding: 10px 12px; border-radius: 7px; background: transparent; color: var(--app-muted); transition: background-color 160ms ease, color 160ms ease, transform 160ms ease; }
.rail nav button:hover { background: var(--color-bg-surface-3); }
.rail nav button.selected { position: relative; color: var(--app-accent); background: var(--app-accent-soft); }
.rail nav button.selected::before { content: ''; position: absolute; left: 0; width: 3px; height: 22px; border-radius: 0 3px 3px 0; background: var(--app-accent); }
.rail nav button:active { transform: scale(.98); }
.push, .counter { margin-left: auto; }
.counter { font-size: 11px; font-weight: 600; padding: 1px 6px; border-radius: 4px; color: var(--status-delay-fg); background: var(--status-delay-bg); }
.content { min-width: 0; padding: 22px clamp(16px, 2.4vw, 40px) 14px; }
.heading, .livebar, .panelhead, .panelnote, .foot, .datebox, .output, .chartfilters, .listrow { display: flex; align-items: center; }
.heading, .livebar, .panelhead, .output, .foot { justify-content: space-between; gap: 12px; }
.datebox, .foot, .livebar, .panelhead p, .heading p, .m-field, .chartfilters label, .panelnote, .blank, .listrow small, .connlabel { color: var(--app-muted); }
.livebar, .foot, .datebox, .connlabel { font-size: 12px; }
.heading { margin: 26px 0 24px; }
.heading h1 { font-size: clamp(22px, 2.3vw, 29px); font-weight: 650; letter-spacing: -.02em; }
.heading p { font-size: 13px; margin-top: 5px; }
.datebox { gap: 12px; }
.connlabel { white-space: nowrap; }
.connbanner { display: flex; align-items: center; gap: 12px; border: 1px solid var(--app-border); background: var(--color-bg-surface-3); border-radius: 8px; padding: 14px 16px; margin-bottom: 10px; }
.connbanner-icon { display: grid; place-items: center; flex: none; width: 24px; height: 32px; color: var(--app-muted); }
.connbanner > div { flex: 1; min-width: 0; }
.connbanner strong { font-size: 13px; font-weight: 600; }
.connbanner p { margin: 3px 0 0; font-size: 12px; line-height: 1.7; color: var(--app-muted); }
.livebar { min-height: 35px; margin-bottom: 8px; }
.metrics { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); grid-auto-rows: minmax(150px, 1fr); gap: 14px; margin-bottom: 17px; }
.panels, .panels > .primary, .panels > .controls { display: grid; gap: 16px; align-content: start; min-width: 0; }
.panels.overview { grid-template-columns: minmax(0, 1fr) minmax(215px, 27%); align-items: start; }
.panelhead { padding: 17px 18px 12px; }
.panelhead h2, dialog h2 { font-size: 16px; font-weight: 650; }
.panelhead p { font-size: 12px; margin-top: 3px; }
.panelhead > svg { color: var(--app-accent); }
.panelnote, .footlink { border-top: 1px solid var(--color-border); padding: 13px 18px; font-size: 12px; gap: 7px; }
.legend { width: 15px; height: 3px; border-radius: 2px; }
.chartfilters { flex-wrap: wrap; gap: 6px 10px; padding: 0 18px 6px; }
.chartfilters label { display: flex; align-items: center; gap: 5px; font-size: 11px; }
.chartfilters select { font-size: 12px; padding: 4px; max-width: 100%; min-height: 44px; min-width: 96px; }
.plot { display: block; width: 100%; height: auto; max-height: 255px; }
.plot text { font-size: 11px; fill: var(--chart-axis); font-variant-numeric: tabular-nums; }
.emptychart { min-height: 165px; display: grid; place-content: center; justify-items: center; gap: 8px; color: var(--app-meta); }
.controlbody { padding: 0 18px 14px; }
.controlbody .m-field { font-size: 12px; }
.output { padding: 12px; margin: 12px 0; background: var(--color-bg-surface-2); border: 1px solid var(--color-border); border-radius: 8px; }
.output small { color: var(--app-meta); }
.output strong { display: block; font-size: 19px; margin-top: 3px; }
.output .paceline { display: block; margin-top: 6px; }
.pill { color: var(--app-muted); white-space: nowrap; display: inline-flex; gap: 5px; align-items: center; font-size: 12px; }
.pill.good { color: var(--status-online-fg); }
.quality-pill { margin-left: 6px; padding: 2px 8px; border: 1px solid var(--app-border); border-radius: 999px; font-size: 11px; color: var(--app-muted); }
.quality-pill .dot { width: 6px; height: 6px; }
.quality-pill.quality-warning { color: var(--warning); border-color: var(--warning-border); background: var(--warning-soft); }
.quality-pill.quality-error { color: var(--danger); border-color: var(--danger-border); background: var(--danger-soft); }
.relay-actions { display: grid; grid-template-columns: repeat(2, minmax(0, max-content)); gap: 8px; container-type: inline-size; }
#automation-info a { color: var(--color-focus); text-decoration: underline; }
.relay-switch {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 44px;
  padding: 4px 12px 4px 6px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-pill);
  background: var(--app-surface);
  color: var(--app-text);
  font: inherit;
  font-size: var(--font-xs);
  text-align: left;
  user-select: none;
  cursor: pointer;
}
.relay-switch:focus-visible { outline: 2px solid var(--color-focus); outline-offset: 2px; }
.relay-switch:is(:disabled, [aria-disabled='true']) { cursor: not-allowed; color: var(--app-muted); }
.relay-track {
  display: flex;
  align-items: center;
  flex: 0 0 48px;
  touch-action: pan-y;
  height: 28px;
  padding: 3px;
  border-radius: inherit;
  background: var(--app-muted);
}
.relay-track::before {
  content: '';
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: #fff;
  transition: transform 180ms ease;
}
.relay-switch[aria-checked='true'] .relay-track { background: #35745f; }
.relay-switch[aria-checked='true'] .relay-track::before { transform: translateX(20px); }
.relay-switch:is(:disabled, [aria-disabled='true']) .relay-track { opacity: .65; }
@container (max-width: 275px) {
  .relay-actions .relay-switch { gap: 4px; padding-inline: 4px 6px; }
  .relay-actions .relay-track { flex-basis: 32px; height: 20px; }
  .relay-actions .relay-track::before { width: 14px; height: 14px; }
  .relay-actions .relay-switch[aria-checked='true'] .relay-track::before { transform: translateX(12px); }
}
@media (prefers-reduced-motion: reduce) { .relay-track::before { transition: none; } }
@media (forced-colors: active) {
  .relay-track { border: 1px solid ButtonText; }
  .relay-track::before { background: ButtonText; }
}
.feedback { color: var(--app-muted); font-size: 12px; margin-top: 9px; min-height: 17px; }
.feedback.bad { color: var(--danger); }
.link, .footlink { background: transparent; color: var(--app-accent); font-size: 12px; min-height: 44px; }
.footlink { width: 100%; justify-content: space-between; }
.brief { padding: 0 18px 7px; }
.brief div { display: flex; gap: 7px; align-items: center; padding: 6px 0; }
.brief small { margin-left: auto; color: var(--app-meta); }
.blank { padding: 12px 18px 20px; font-size: 13px; }
.count { color: var(--app-meta); font-size: 12px; }
.listrow { padding: 12px 18px; width: 100%; text-align: left; gap: 10px; background: var(--color-bg-surface); border-top: 1px solid var(--app-border); }
.listrow small { margin-left: auto; }
.tablewrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 12px; table-layout: fixed; }
th, td { text-align: left; padding: 9px 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
th:first-child, td:first-child { width: 25%; padding-left: 18px; }
th:nth-child(2), td:nth-child(2) { width: 17%; }
th:nth-child(3), td:nth-child(3) { width: 25%; }
th { color: var(--app-muted); background: var(--color-bg-surface-2); font-weight: 500; }
td { border-top: 1px solid var(--color-border); font-variant-numeric: tabular-nums; }
td strong { font-weight: 550; }
td small { display: block; margin-top: 2px; color: var(--app-meta); font-size: 11px; }
.foot { margin-top: 18px; padding-bottom: 4px; }
.foot svg { color: var(--color-text-muted); }
dialog { box-sizing: border-box; padding: 23px; width: min(420px, calc(100vw - 24px)); color: var(--app-text); animation: dialog-surface-enter 190ms ease-out both; }
dialog p { line-height: 1.6; margin: 12px 0; color: var(--app-muted); }
.dialoghead { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
dialog ol { margin: 14px 0 0; padding-left: 20px; }
dialog li { margin: 10px 0; font-size: 13px; color: var(--app-muted); }
dialog li strong { color: var(--app-text); font-weight: 600; }
dialog li p { margin: 6px 0 0; font-size: 13px; line-height: 1.7; }
.dialognote { display: flex; align-items: flex-start; gap: 8px; margin-top: 14px; padding: 10px 12px; border-radius: 6px; background: var(--app-accent-soft); color: var(--app-muted); font-size: 12px; line-height: 1.6; }
.dialognote svg { flex: none; color: var(--app-accent); }
.dialogfoot { display: flex; justify-content: flex-end; margin-top: 16px; }
@media (max-width: 1120px) {
  .workspace { grid-template-columns: 170px minmax(0, 1fr); }
  .rail { padding-inline: 10px; }
  .metrics { gap: 8px; }
  .metric-card { padding: 13px !important; }
  .content { padding-inline: 17px; }
  .panels.overview { grid-template-columns: minmax(0, 1fr) 215px; }
  .datebox { gap: 7px; }
  .chartfilters { gap: 4px; }
}
@media (max-width: 860px) {
  .workspace { display: block; }
  .rail { position: static; height: auto; display: block; padding: 12px 16px 8px; border-right: 0; border-bottom: 1px solid var(--app-border); }
  .navtitle { display: none; }
  .rail nav { display: flex; gap: 4px; overflow-x: auto; scroll-snap-type: x proximity; overscroll-behavior-x: contain; scrollbar-width: none; mask-image: linear-gradient(to right, transparent, black 12px, black calc(100% - 12px), transparent); padding-bottom: 3px; }
  .rail nav button { min-height: 44px; padding: 10px 12px; white-space: nowrap; font-size: 13px; scroll-snap-align: start; transition: background-color 180ms ease, color 180ms ease, transform 180ms ease; }
  .rail nav button.selected::before, .rail nav::-webkit-scrollbar { display: none; }
  .rail nav button > .push { display: none; }
  .content { padding-top: 12px; }
  .heading { margin: 17px 0 10px; }
  .metric-value strong { font-size: 25px !important; }
}
@media (max-width: 690px) {
  .metrics { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .panels.overview { display: flex; flex-direction: column; }
  .panels > .controls, .panels > .primary { width: 100%; }
  .panels > .controls { order: -1; grid-template-columns: 1fr; }
  .panels > .controls > .panel:nth-child(2) { display: none; }
  .controlbody { display: grid; grid-template-columns: 1fr 1fr; align-items: end; gap: 8px; }
  .controlbody .output { margin: 0; padding: 4px 8px; }
  .output strong { font-size: 15px; margin: 0; }
  .controlbody .relay-actions { grid-column: 1 / -1; }
  .controlbody .feedback { grid-column: 1 / -1; margin: 0; }
  .datebox .datetext { display: none; }
  .content { padding-inline: 12px; }
  .livebar span:last-child { font-size: 11px; }
  .chartfilters label { font-size: 10px; }
  .foot { flex-wrap: wrap; }
  .metric-card { padding: 10px !important; }
  .metric-bottom { min-height: 18px !important; }
  .metric-value { margin: 3px 0 !important; }
  .rail nav svg { width: 14px; }
  .rail nav button { gap: 4px; }
  .metric-caption { font-size: 10px !important; }
  .datebox .m-button { white-space: nowrap; }
  th, td { padding: 8px 10px; }
  th:first-child, td:first-child { padding-left: 12px; }
}
@media (max-width: 470px) {
  .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .metrics > .metric-card:last-child { grid-column: 1 / -1; }
  .heading { flex-direction: column; align-items: stretch; gap: 10px; }
  .datebox { justify-content: space-between; }
  .connbanner { flex-direction: column; align-items: stretch; gap: 10px; }
  .connbanner-icon { height: 24px; }
  dialog { padding: 18px; }
  .m-button, .iconbutton, .rail nav button, input, select { min-height: 44px; }
  .iconbutton { min-width: 44px; }
  .iconbutton { margin-bottom: max(0px, env(safe-area-inset-bottom)); }
}
.page-enter { animation: page-enter 190ms ease-out both; }
.filterbar {
  display: flex;
  gap: 7px;
  padding: 0 18px 12px;
}
.filterbar button {
  min-height: 38px;
  padding: 7px 13px;
  border: 1px solid var(--app-border);
  border-radius: 999px;
  background: var(--app-surface);
  color: var(--app-muted);
}
.filterbar button.selected {
  border-color: var(--app-accent);
  background: var(--app-accent-soft);
  color: var(--app-accent);
  font-weight: 650;
}
.viewtoggle {
  display: inline-flex;
  gap: 4px;
  padding: 3px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-pill);
  background: var(--app-surface-2);
}
.viewtoggle button {
  min-height: 44px;
  padding: 5px 13px;
  border: 0;
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--app-muted);
  font-size: 12px;
  cursor: pointer;
  transition: background-color 160ms ease, color 160ms ease;
}
.viewtoggle button.selected {
  background: var(--app-surface);
  color: var(--app-accent);
  font-weight: 650;
  box-shadow: var(--shadow-sm);
}
.mapdetail {
  padding: 0 18px 16px;
}
.mapdetail:empty {
  display: none;
}
.alert-row { transition: background-color 160ms ease; }
.alert-row:hover { background: var(--app-surface-2); }
.status-pill {
  min-height: 28px;
  padding: 4px 9px;
  border: 1px solid var(--app-border);
  border-radius: 999px;
  background: var(--app-surface-2);
}
.status-pill.good { color: var(--app-accent); border-color: var(--success); background: var(--success-soft); }
.status-pill.amber { color: var(--warning); border-color: var(--warning-border); background: var(--warning-soft); }
.status-pill.bad { color: var(--danger); border-color: var(--danger-border); background: var(--danger-soft); }
.status-pill.neutral { color: var(--app-muted); }
.status-pill .dot { background: currentColor; }
.status-pill.good .dot { animation: status-breathe 2.8s ease-in-out infinite; }
.device-row { transition: background-color 160ms ease, transform 160ms ease; }
.device-row:nth-child(even) { background: var(--app-surface-2); }
.device-row:hover { background: var(--app-hover); }
.device-row:focus-within { outline: 2px solid var(--app-accent); outline-offset: -2px; }
.table-row-enter-active, .table-row-leave-active { transition: opacity 180ms ease, transform 180ms ease; }
.table-row-enter-from, .table-row-leave-to { opacity: 0; transform: translateY(-5px); }
.empty-state {
  display: grid;
  justify-items: center;
  gap: 7px;
  padding: 34px 18px;
  color: var(--app-muted);
  text-align: center;
}
.empty-state svg { color: var(--app-accent); }
.empty-state strong { color: var(--app-text); }
.empty-state span { max-width: 390px; line-height: 1.6; }
.control-waiting { border-color: var(--warning-border); background: var(--warning-soft); }
.control-confirmed { border-color: var(--success); background: var(--success-soft); }
.control-failed { border-color: var(--danger-border); background: var(--danger-soft); }
.control-submitting { border-color: var(--warning-border); background: var(--warning-soft); }
.control-timeout { border-color: var(--danger-border); border-style: dashed; background: var(--danger-soft); }
.control-on { border-color: var(--success); }
.control-off { border-color: var(--app-border); }
.feedback.waiting { color: var(--warning); }
.feedback.success { color: var(--success); }
.statechip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-right: 6px;
  padding: 1px 8px;
  border: 1px solid var(--app-border);
  border-radius: 999px;
  background: var(--app-surface);
  color: var(--app-muted);
  font-size: 11px;
  font-weight: 600;
  line-height: 17px;
  white-space: nowrap;
  vertical-align: 1px;
  transition: color 200ms ease, border-color 200ms ease, background-color 200ms ease;
}
.statechip::before {
  content: '';
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}
.statechip.chip-pending,
.statechip.chip-waiting { border-color: var(--warning-border); background: var(--warning-soft); color: var(--warning); }
.statechip.chip-success { border-color: var(--success); background: var(--success-soft); color: var(--success); }
.statechip.chip-failed,
.statechip.chip-timeout { border-color: var(--danger-border); background: var(--danger-soft); color: var(--danger); }
.statechip.chip-cancelled { color: var(--app-muted); }
.empty-control {
  display: grid;
  justify-items: center;
  gap: 7px;
  padding: 30px 18px;
  color: var(--app-muted);
  text-align: center;
}
.empty-control svg { color: var(--app-accent); }
.empty-control strong { color: var(--app-text); }
.empty-control span { line-height: 1.6; }
.empty-control .m-button { margin-top: 4px; }
.toast {
  position: fixed;
  z-index: 20;
  top: 18px;
  right: 18px;
  display: flex;
  align-items: center;
  gap: 9px;
  width: min(390px, calc(100vw - 32px));
  padding: 13px 14px;
  border: 1px solid var(--app-border);
  border-radius: 11px;
  background: var(--app-surface);
  box-shadow: var(--shadow-md);
  font-size: 12px;
}
.toast.success { border-color: var(--success); }
.toast.error { border-color: var(--danger); color: var(--danger); }
.toast button { margin-left: auto; background: transparent; color: inherit; }
.toast-enter-active, .toast-leave-active { transition: opacity 180ms ease, transform 180ms ease; }
.toast-enter-from, .toast-leave-to { opacity: 0; transform: translateY(-8px); }
.dialoghead { animation: dialog-enter 190ms ease-out both; }
@keyframes page-enter { from { opacity: .92; } to { opacity: 1; } }
@keyframes status-breathe { 0%, 100% { opacity: .75; } 50% { opacity: 1; } }
@keyframes dialog-enter { from { opacity: 0; transform: scale(.98); } to { opacity: 1; transform: scale(1); } }
.panel-actions {
  display: flex;
  align-items: center;
}
@media (max-width: 520px) {
  .filterbar { overflow-x: auto; padding-bottom: 10px; }
  .filterbar button { min-height: 44px; white-space: nowrap; }
  .toast { top: 12px; right: 12px; }
}
@media (prefers-reduced-motion: reduce) {
  .workspace, .page-enter, .status-pill.good .dot, .device-row, .table-row-enter-active,
  .table-row-leave-active, .toast-enter-active, .toast-leave-active, .dialoghead { animation: none; transition: none; }
}
</style>
