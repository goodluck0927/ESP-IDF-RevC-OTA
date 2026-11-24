<script setup>
import '../styles/theme-visual.css'
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import { api } from '../stores/session'
import { stamp } from '../format'
import { readMjpeg } from '../vision-mjpeg'
import { createBackoffScheduler } from '../data-quality.js'
import { busyKeyFor, createBusyTracker, createMessageStore } from '../operation-busy.js'

// 与 AnalysisView/ReportView 一致：按需加载既有的重连提示组件，不另造一套样式。
const ReconnectHint = defineAsyncComponent(() => import('../components/ui/ReconnectHint.vue'))

const TABS = [
  { id: 'camera', name: '摄像头链路' },
  { id: 'inference', name: '推理编排' },
  { id: 'event', name: '视觉事件' },
  { id: 'review', name: '复核与统计' },
  { id: 'media', name: '媒体与存储' },
  { id: 'rules', name: '视觉规则' },
  { id: 'truth', name: '设备真实状态' },
]

const CAMERA_STATUS = { online: '在线', offline: '离线', unknown: '未知', unconfigured: '未配置' }
const HEALTH_STATUS = { online: '链路在线', offline: '链路断线', degraded: '链路降级', unknown: '链路未知' }
const LAMP_INFERENCE_STATUS = {
  calibration_mismatch: '画面尺寸与灯位标定不符',
  connecting: '正在连接', uncalibrated: '推理已连接 · 灯泡位置未标定', live: '实时识别',
  no_source: '未配置取流', disabled: '已停用', camera_unavailable: '摄像头暂不可用',
  inference_unavailable: '推理服务暂不可用', stale: '画面已过期',
}
const LAMP_STATE = { on: '点亮', off: '熄灭', unknown: '未知' }
const LAMP_UNKNOWN_REASON = {
  no_detection: '本帧未检出有效灯泡框',
  outside_region: '灯位内无匹配框',
  conflicting_detections: '检测结果冲突',
  stabilizing: '等待连续识别确认',
  occluded: '模型判为遮挡',
  state_unclassified: '未识别出亮灭',
}
const INFERENCE_STATE = { running: '推理中', paused: '推理已暂停', stopped: '推理已停止', failed: '推理失败', unknown: '推理状态未知' }
const EVENT_STATUS = {
  detected: '检测到目标',
  changed: '状态变化',
  sustained: '持续异常',
  recovered: '已恢复',
  confirmed: '人工确认',
  false_positive: '误报',
  false_negative: '漏报',
}
const LED_STAGE = {
  unknown: '未知',
  suspected_on: '疑似开启',
  suspected_off: '疑似关闭',
  confirmed_on: '确认开启',
  confirmed_off: '确认关闭',
  lost: '状态丢失',
}
const GRADE = {
  suspect: '低风险疑似',
  sustained: '中风险持续',
  confirmed: '高风险确认',
  recovered: '已恢复',
  false_alarm: '人工误报',
}
const RISK = { low: '低', medium: '中', high: '高' }
const REVIEW_OUTCOME = {
  confirmed: '确认为真实',
  false_positive: '误报',
  missed: '漏报',
  ignored: '忽略',
  observing: '待观察',
}
const RECORDING_POLICY = {
  off: '不录制',
  event: '事件触发前后',
  always: '一直录制',
  scheduled: '定时录制',
  manual: '手动录制',
}
const CONSISTENCY = {
  consistent: '控制与实际一致',
  mismatch: '控制与实际不一致',
  unknown: '证据不足',
}
const CATEGORY_LABEL = { led: 'LED 灯具', flame: '火焰', person: '人员', smoke: '烟雾', device: '设备状态', zone: '危险区域' }

const activeTab = ref('camera')
const previewId = ref('')
const liveFrame = ref('')
const liveStatus = ref('')
// 摄像头直播的重连状态：与仪表盘口径一致，明示已重试次数与下一次尝试时间。
const liveReconnect = ref({ attempt: 0, nextAttemptAt: 0, nextDelayMs: 0 })
const liveConnected = computed(() => liveStatus.value === '直播中')
const loading = ref(true)

// 第十二轮：进行中的操作按 key 追踪，不同语义、不同条目的操作互不阻塞；
// 提示信息按来源分槽存放，不同操作的结果提示不会互相覆盖。
const busyKeys = ref([])
const busyTracker = createBusyTracker(keys => { busyKeys.value = keys })
const messages = ref([])
const messageStore = createMessageStore(list => { messages.value = list })
const latestMessage = computed(() => messages.value[messages.value.length - 1] || null)

// key 命名表：不同语义的操作必须使用不同的 key，否则会互相吞掉点击。
// 全局表单操作：camera / model / events / queue / rule。
// 按条目细分：delete-camera:<id> / delete-model:<id> / review-event:<id> /
// review-outcome:<id> / recording:<id> / media:<id> / preview:<id> /
// toggle-rule:<id> / delete-rule:<id>。
// 复合 key：model-action:<action>:<modelId> / inference:<action>[:<cameraId>] /
// storage:<action>。
const LOAD_KEY = 'load'

function isBusy(key) {
  return busyKeys.value.includes(key)
}

function setMessage(source, kind, text) {
  messageStore.set(source, kind, text)
}

// 每个操作只复位自己那条提示位，别的操作的未读提示保留。
function clearMessage(source) {
  messageStore.clear(source)
}

// 入口守卫：只检查"我自己"这个 key 有没有在跑。
// 重入 → 给出可读提示；别的操作在跑 → 不阻止，允许并行。
function beginOperation(key, label) {
  if (!busyTracker.start(key)) {
    setMessage(key, 'notice', `「${label}」正在执行中，请稍候再试。`)
    return false
  }
  clearMessage(key)
  return true
}

function endOperation(key) {
  busyTracker.finish(key)
}

// 模型操作：同一个模型上的不同动作（热加载 / 灰度 / 回滚）互不阻塞。
function modelActionKey(action, modelId) {
  return `model-action:${action}:${modelId}`
}

// 推理状态操作：全局降级 / 恢复与按摄像头的调整分开计。
function inferenceKey(action, cameraId) {
  return cameraId ? `inference:${action}:${cameraId}` : `inference:${action}`
}

const cameras = ref([])
const previewHealth = ref(new Map())
let healthTimer
let lampTimer
let lampRequest
let lampShown = false
const lampSample = ref(null)
const lampReadFailed = ref(false)
const lampRows = computed(() => ['lamp1', 'lamp2'].map(id => ({
  id,
  state: 'unknown',
  ...lampSample.value?.lamps?.find(lamp => lamp.id === id),
})))
let healthRequestRunning = false
const models = ref([])
const events = ref([])
const inference = ref({ ready: false, reason: '' })
const stats = ref({})
const summary = ref({})

const cameraForm = ref({ name: '', regionId: '', siteId: '', protocol: 'rtsp', url: '', channel: 1, width: 1920, height: 1080, fps: 15, timeSync: 'ntp', recording: 'off', enabled: true })
const modelForm = ref({ name: '', version: 'v1', classes: 'led_on, led_off, flame', inputSize: 640, confidenceThreshold: 0.45, nmsThreshold: 0.45, intervalMs: 1000, device: 'cpu' })
const eventFilter = ref('')
const selectedEventId = ref('')

// 第八轮：链路诊断、推理编排、复核统计、媒体存储、视觉规则与设备真实状态。
const diagnostics = ref([])
const metrics = ref({})
const versions = ref([])
const jobs = ref([])
const systemEvents = ref([])
const reviewQueue = ref([])
const statistics = ref({})
const mediaItems = ref([])
const storage = ref({})
const rules = ref([])
const truth = ref({ devices: [], summary: {} })
const r8Notice = ref('')
const reviewFilter = ref('')
const ruleForm = ref({
  name: '',
  categories: 'flame',
  grades: 'confirmed',
  minConfidence: 0.6,
  minDurationMs: 1500,
  deviceRoles: '',
  cooldownMs: 300000,
  actionKind: 'alert',
  actionTarget: '',
})

function itemsOf(reply, key = 'items') {
  return Array.isArray(reply) ? reply : (Array.isArray(reply?.[key]) ? reply[key] : [])
}

async function safeFetch(path, fallback) {
  // 第八轮接口按模块独立降级：单个模块不可用时不影响其它页签。
  try {
    return await api(path)
  } catch (error) {
    r8Notice.value = `${path} 暂不可用：${error.message}`
    return fallback
  }
}

function withPreviewHealth(row) {
  const sample = previewHealth.value.get(row.cameraId || row.id)
  if (!sample) return row
  return {
    ...row,
    ...sample,
    healthState: sample.status,
    previewHealth: true,
    latencyMs: null,
    fps: null,
    dropRate: null,
    disconnectCount: null,
  }
}

const cameraRows = computed(() => cameras.value.map(withPreviewHealth))
const diagnosticRows = computed(() => diagnostics.value.map(withPreviewHealth))
const onlineCount = computed(() => cameraRows.value.filter(item => item.status === 'online').length)
const flameEvents = computed(() => events.value.filter(item => item.category === 'flame').length)
const pausedJobs = computed(() => jobs.value.filter(item => item.state === 'paused'))
const runningJobs = computed(() => jobs.value.filter(item => item.state === 'running'))
const runtimeState = computed(() => {
  // 有任一任务运行时保留就绪提示，同时列出独立暂停的任务数。
  if (runningJobs.value.length || (inference.value.ready && !jobs.value.length)) return { tone: 'ready', title: '推理服务已就绪', detail: `推理设备 ${inference.value.device || 'cpu'}，置信度阈值 ${inference.value.confidenceThreshold ?? '—'}${pausedJobs.value.length ? `；${pausedJobs.value.length} 个任务暂停，不代表摄像头断线。` : ''}` }
  if (pausedJobs.value.length) return { tone: 'paused', title: '推理已暂停', detail: `${pausedJobs.value.length} 个任务暂停；这不代表摄像头已断线。` }
  if (inference.value.ready) return { tone: 'ready', title: '推理服务已就绪', detail: `推理设备 ${inference.value.device || 'cpu'}，置信度阈值 ${inference.value.confidenceThreshold ?? '—'}` }
  return { tone: 'offline', title: '推理未就绪', detail: inference.value.reason || '未部署推理运行时，画面事件不会被自动识别。' }
})
const offlineCount = computed(() => diagnosticRows.value.filter(item =>
  ['offline', 'degraded'].includes(item.healthState || item.status),
).length)
const unknownCount = computed(() => diagnosticRows.value.filter(item =>
  (item.healthState || item.status) === 'unknown',
).length)
const statisticsRows = computed(() => {
  const rows = []
  const push = (dimension, key, item) => {
    if (!item || typeof item !== 'object') return
    const rate = (value) => (value == null ? '—' : `${(Number(value) * 100).toFixed(1)}%`)
    rows.push({
      dimension,
      key: key || '—',
      total: item.total ?? 0,
      falsePositiveRate: rate(item.falsePositiveRate),
      falseNegativeRate: rate(item.falseNegativeRate),
      avgConfidence: rate(item.avgConfidence),
    })
  }
  Object.entries(statistics.value || {}).forEach(([dimension, group]) => {
    if (!group || typeof group !== 'object') return
    if (Array.isArray(group)) {
      group.forEach(item => push(dimension, item.key || item.id || item.name, item))
      return
    }
    Object.entries(group).forEach(([key, item]) => push(dimension, key, item))
  })
  return rows
})
const falsePositiveRate = computed(() => {
  // 误报率只基于真实事件里人工复核的结果统计，不伪造样本量。
  const wrong = events.value.filter(item => item.status === 'false_positive').length
  const reviewed = events.value.filter(item => ['confirmed', 'false_positive', 'false_negative'].includes(item.status)).length
  if (!reviewed) return '—'
  return `${((wrong / reviewed) * 100).toFixed(1)}%`
})

function statusPill(status) {
  if (status === 'online' || status === 'confirmed' || status === 'recovered') return 'good'
  if (status === 'offline' || status === 'false_positive' || status === 'false_negative') return 'bad'
  return 'warn'
}

function cameraState(row) {
  const state = row.healthState || row.status || 'unknown'
  if (row.previewHealth) {
    const details = {
      online: '已从 RTSP 取到画面。',
      offline: '本次 RTSP 检查未取到画面。',
      unknown: '暂未取得 RTSP 检查结果。',
    }
    return { kind: state, label: HEALTH_STATUS[state], detail: details[state] }
  }
  return {
    kind: state,
    label: HEALTH_STATUS[state] || CAMERA_STATUS[state] || state,
    detail: state === 'offline'
      ? `${row.error || '取流中断'}；${row.nextRetryInMs > 0 ? `预计 ${Math.ceil(row.nextRetryInMs / 1000)} 秒后重连（第 ${row.consecutiveFailures || 1} 次）` : '等待下一次重连'}`
      : state === 'degraded' ? '链路可用性下降，请结合推理任务状态判断。'
        : state === 'online' ? '链路上报在线；不代表当前已加载画面。' : '尚无足够的链路健康数据。',
  }
}

const selectedEvent = computed(() => events.value.find(item => item.id === selectedEventId.value) || null)
const selectedCamera = computed(() => cameras.value.find(item => item.id === selectedEvent.value?.cameraId) || null)

function eventTone(event) {
  if (!event) return 'review'
  if (event.grade === 'false_alarm' || event.status === 'false_positive' || event.reviewOutcome === 'false_positive' || event.reviewState === 'false_positive') return 'false-positive'
  if (event.category === 'flame') return 'fire'
  if (event.category === 'led' && event.ledState === 'off') return 'led-off'
  if (event.category === 'led') return 'led-on'
  return 'review'
}

function eventKindLabel(event) {
  if (eventTone(event) === 'false-positive') return '人工误报'
  if (event?.category === 'led') return `LED ${LED_STAGE[event.ledStage] || (event.ledState === 'on' ? '开启' : event.ledState === 'off' ? '关闭' : '未知')}`
  return CATEGORY_LABEL[event?.category] || event?.category || '待复核'
}

function eventConfidence(event) {
  const score = event?.confidenceScore ?? event?.confidence
  return score == null ? '—' : `${(Number(score) * 100).toFixed(0)}%`
}

// bbox 仅用于事件定位示意；它不是视频帧，未收到坐标时明确显示无定位信息。
// 后端按单一模型输入尺寸缩放 x/y/w/h；已归一化坐标按同一比例使用，避免宽高比失真。
const eventBox = computed(() => {
  const box = selectedEvent.value?.bbox
  if (!box || ![box.x, box.y, box.w, box.h].every(value => Number.isFinite(Number(value)))) return null
  const raw = ['x', 'y', 'w', 'h'].map(key => Number(box[key]))
  if (raw[2] <= 0 || raw[3] <= 0) return null
  const pixelSpace = Math.max(raw[0] + raw[2], raw[1] + raw[3]) > 1
  const divisor = pixelSpace ? Number(selectedCamera.value?.width) || 640 : 1
  const [x, y, w, h] = raw.map(value => value / divisor)
  const left = Math.min(1, Math.max(0, x))
  const top = Math.min(1, Math.max(0, y))
  const right = Math.min(1, Math.max(left, x + w))
  const bottom = Math.min(1, Math.max(top, y + h))
  if (right <= left || bottom <= top) return null
  return { x: left * 100, y: top * 100, w: (right - left) * 100, h: (bottom - top) * 100 }
})

function inspectEvent(event) {
  selectedEventId.value = event.id
  document.getElementById('vision-event-locator')?.scrollIntoView({ block: 'nearest' })
}

function listOf(reply, key = 'items') {
  if (Array.isArray(reply)) return reply
  if (Array.isArray(reply?.[key])) return reply[key]
  if (Array.isArray(reply?.[`${key}s`])) return reply[`${key}s`]
  return []
}

async function createCamera() {
  const key = busyKeyFor('camera')
  if (!beginOperation(key, '登记摄像头')) return
  try {
    await api('r7/vision/cameras', { ...cameraForm.value })
    setMessage(key, 'notice', '摄像头已登记。')
    cameraForm.value = { name: '', regionId: '', siteId: '', protocol: 'rtsp', url: '', channel: 1, width: 1920, height: 1080, fps: 15, timeSync: 'ntp', recording: 'off', enabled: true }
    await loadAll()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function removeCamera(item) {
  const key = busyKeyFor('delete-camera', item.id)
  if (!beginOperation(key, '删除摄像头')) return
  if (!window.confirm(`确定删除摄像头「${item.name}」吗？相关视觉事件会保留。`)) {
    endOperation(key)
    return
  }
  try {
    await api(`r7/vision/cameras/${item.id}`, { confirmed: true }, 'DELETE')
    setMessage(key, 'notice', '摄像头已删除。')
    await loadAll()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

const liveCamera = computed(() => cameras.value.find(camera => camera.id === previewId.value && camera.enabled !== false))

function checkStream(item) {
  const key = busyKeyFor('preview', item.id)
  if (!beginOperation(key, '打开实时画面')) return
  try {
    previewId.value = item.id
    document.getElementById('vision-live')?.scrollIntoView({ block: 'nearest' })
  } finally {
    endOperation(key)
  }
}

watch(() => activeTab.value === 'camera' ? liveCamera.value?.id : '', (id, previous, onCleanup) => {
  if (!id) return
  let connection
  let watchdog
  let stopped = false
  let framed = false
  // 第九轮：断流重连改为指数退避。摄像头不可用时不再按固定 2.5 秒反复打本机服务，
  // 重试间隔随失败次数增长并封顶 30 秒，接口与仪表盘共用同一套退避原语。
  const backoff = createBackoffScheduler({ baseMs: 2500, maxMs: 30000, factor: 2 })

  async function connect() {
    const current = new AbortController()
    connection = current
    liveStatus.value = '正在连接…'
    const armWatchdog = () => {
      clearTimeout(watchdog)
      watchdog = setTimeout(() => current.abort(), 15000)
    }
    armWatchdog()
    try {
      const response = await fetch(`/api/r7/vision/cameras/${encodeURIComponent(id)}/live.mjpeg`, {
        signal: current.signal,
        cache: 'no-store',
      })
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        await response.body?.cancel()
        if (!stopped) liveStatus.value = response.status === 404 ? '该通道未配置实时画面。' : '请登录有权限的账号后再打开画面。'
        return
      }
      if (!response.ok || !response.headers.get('Content-Type')?.startsWith('multipart/x-mixed-replace')) {
        await response.body?.cancel()
        throw new Error('Preview unavailable')
      }
      for await (const frame of readMjpeg(response.body)) {
        if (stopped) return
        armWatchdog()
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(reader.result)
          reader.onerror = () => reject(reader.error)
          reader.readAsDataURL(frame)
        })
        if (stopped) return
        liveFrame.value = dataUrl
        liveStatus.value = '直播中'
        if (!framed) {
          // 真正取到画面才算连接成功：只建立连接就重置会让“连上就断”的链路退回固定间隔。
          framed = true
          backoff.controller.recordSuccess()
          liveReconnect.value = { ...backoff.controller.state }
        }
      }
    } catch {
      // An interrupted stream is retried below unless the operator closed it.
    } finally {
      clearTimeout(watchdog)
      current.abort()
    }
    if (stopped) return
    liveFrame.value = ''
    // 断流：记录一次失败，按退避时长安排下一次重连并把等待时间告诉用户。
    backoff.controller.recordFailure()
    liveReconnect.value = { ...backoff.controller.state }
    const waitSeconds = Math.max(1, Math.ceil(liveReconnect.value.nextDelayMs / 1000))
    liveStatus.value = `画面连接中断，${waitSeconds} 秒后重连（第 ${liveReconnect.value.attempt} 次）`
    backoff.schedule(() => { void connect() })
  }

  onCleanup(() => {
    stopped = true
    connection?.abort()
    clearTimeout(watchdog)
    backoff.cancel()
    liveFrame.value = ''
    liveStatus.value = ''
    liveReconnect.value = { attempt: 0, nextAttemptAt: 0, nextDelayMs: 0 }
  })
  void connect()
})

async function createModel() {
  const key = busyKeyFor('model')
  if (!beginOperation(key, '登记模型')) return
  try {
    const payload = {
      ...modelForm.value,
      classes: modelForm.value.classes.split(',').map(item => item.trim()).filter(Boolean),
    }
    await api('r7/vision/models', payload)
    setMessage(key, 'notice', '模型资产已登记。权重可稍后在模型资产页面绑定。')
    modelForm.value = { name: '', version: 'v1', classes: 'led_on, led_off, flame', inputSize: 640, confidenceThreshold: 0.45, nmsThreshold: 0.45, intervalMs: 1000, device: 'cpu' }
    await loadAll()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function removeModel(item) {
  const key = busyKeyFor('delete-model', item.id)
  if (!beginOperation(key, '删除模型')) return
  if (!window.confirm(`确定删除模型「${item.name}」吗？`)) {
    endOperation(key)
    return
  }
  try {
    await api(`r7/vision/models/${item.id}`, { confirmed: true }, 'DELETE')
    setMessage(key, 'notice', '模型资产已删除。')
    await loadAll()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function reviewEvent(item, decision) {
  const key = busyKeyFor('review-event', item.id)
  if (!beginOperation(key, '复核视觉事件')) return
  try {
    await api(`r7/vision/events/${item.id}/review`, { decision })
    setMessage(key, 'notice', decision === 'confirmed' ? '已人工确认该检测结果。' : '已标记为误报/漏报，用于后续模型效果统计。')
    await loadAll()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function refreshEvents() {
  const key = busyKeyFor('events')
  if (!beginOperation(key, '刷新视觉事件')) return
  try {
    const query = eventFilter.value ? `?status=${encodeURIComponent(eventFilter.value)}` : ''
    const reply = await api(`r7/vision/events${query}`)
    events.value = listOf(reply, 'event')
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function loadR8() {
  const [diag, met, vers, jobList, sys, queue, stat, media, store, ruleList, truthView] = await Promise.all([
    safeFetch('r8/vision/cameras/diagnostics', { items: [] }),
    safeFetch('r8/vision/inference/metrics', {}),
    safeFetch('r8/vision/models/versions', { items: [] }),
    safeFetch('r8/vision/jobs', { items: [] }),
    safeFetch('r8/vision/system-events', { items: [] }),
    safeFetch('r8/vision/review/queue', { items: [] }),
    safeFetch('r8/vision/statistics', {}),
    safeFetch('r8/vision/media', { items: [] }),
    safeFetch('r8/vision/storage', {}),
    safeFetch('r8/vision/rules', { items: [] }),
    safeFetch('r8/vision/truth', { devices: [], summary: {} }),
  ])
  diagnostics.value = itemsOf(diag)
  metrics.value = met || {}
  versions.value = itemsOf(vers)
  jobs.value = itemsOf(jobList)
  systemEvents.value = itemsOf(sys)
  reviewQueue.value = itemsOf(queue)
  statistics.value = stat || {}
  mediaItems.value = itemsOf(media)
  storage.value = store || {}
  rules.value = itemsOf(ruleList)
  truth.value = truthView || { devices: [], summary: {} }
}

async function loadAll() {
  loading.value = true
  clearMessage(LOAD_KEY)
  try {
    const reply = await api('r7/vision/overview')
    cameras.value = listOf(reply, 'camera')
    models.value = listOf(reply, 'model')
    events.value = listOf(reply, 'event')
    inference.value = reply.inference || { ready: false, reason: '' }
    stats.value = reply.stats || {}
    summary.value = reply.summary || {}
    await loadR8()
  } catch (e) {
    setMessage(LOAD_KEY, 'error', e.message)
  } finally {
    loading.value = false
  }
}

async function setRecording(item, policy) {
  const key = busyKeyFor('recording', item.id)
  if (!beginOperation(key, '更新录像策略')) return
  try {
    await api(`r8/vision/cameras/${item.id}/recording`, { recordingPolicy: policy })
    setMessage(key, 'notice', `「${item.name}」录像策略已更新为${RECORDING_POLICY[policy] || policy}。`)
    await loadR8()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function runModelAction(action, modelId, payload) {
  const key = modelActionKey(action, modelId)
  if (!beginOperation(key, '模型操作')) return
  try {
    const reply = await api(`r8/vision/models/${modelId}/${action}`, payload || {})
    setMessage(key, 'notice', reply.detail || reply.status || '操作已完成。')
    await loadR8()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function toggleInference(cameraId, action) {
  const key = inferenceKey(action, cameraId)
  if (!beginOperation(key, '调整推理状态')) return
  try {
    const body = cameraId ? { cameraId } : { reason: '管理员手动调整推理状态' }
    const reply = await api(`r8/vision/inference/${action}`, body)
    setMessage(key, 'notice', reply.detail || '推理状态已更新。')
    await loadR8()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function submitReview(item, outcome) {
  const key = busyKeyFor('review-outcome', item.id)
  if (!beginOperation(key, '记录复核结论')) return
  try {
    await api(`r8/vision/events/${item.id}/review`, { outcome, intoTraining: outcome === 'missed' })
    setMessage(key, 'notice', `已记录复核结论：${REVIEW_OUTCOME[outcome] || outcome}。`)
    await loadR8()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function refreshQueue() {
  const key = busyKeyFor('queue')
  if (!beginOperation(key, '刷新复核队列')) return
  try {
    const query = reviewFilter.value ? `?category=${encodeURIComponent(reviewFilter.value)}` : ''
    const reply = await safeFetch(`r8/vision/review/queue${query}`, { items: [] })
    reviewQueue.value = itemsOf(reply)
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function openMedia(mediaId) {
  const key = busyKeyFor('media', mediaId)
  if (!beginOperation(key, '获取授权链接')) return
  try {
    const reply = await api(`r8/vision/media/${mediaId}/link`, { ttlSeconds: 300 })
    window.open(reply.url, '_blank', 'noopener')
    setMessage(key, 'notice', `授权链接已签发，有效期至 ${stamp(reply.expiresAt)}，过期后需重新申请。`)
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function storageAction(action, payload) {
  const key = busyKeyFor('storage', action)
  if (!beginOperation(key, '存储处理')) return
  try {
    const reply = await api(`r8/vision/storage/${action}`, payload || {})
    const steps = Array.isArray(reply.steps) ? reply.steps.map(step => step.detail).join('；') : ''
    setMessage(key, 'notice', steps || reply.detail || '存储处理已完成。')
    await loadR8()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function createRule() {
  const key = busyKeyFor('rule')
  if (!beginOperation(key, '创建视觉规则')) return
  try {
    const payload = {
      name: ruleForm.value.name,
      categories: ruleForm.value.categories.split(',').map(item => item.trim()).filter(Boolean),
      grades: ruleForm.value.grades.split(',').map(item => item.trim()).filter(Boolean),
      minConfidence: Number(ruleForm.value.minConfidence) || 0,
      minDurationMs: Number(ruleForm.value.minDurationMs) || 0,
      conditions: {
        categories: ruleForm.value.categories.split(',').map(item => item.trim()).filter(Boolean),
        grades: ruleForm.value.grades.split(',').map(item => item.trim()).filter(Boolean),
        minConfidence: Number(ruleForm.value.minConfidence) || 0,
        minDurationMs: Number(ruleForm.value.minDurationMs) || 0,
        deviceRoles: ruleForm.value.deviceRoles.split(',').map(item => item.trim()).filter(Boolean),
      },
      actions: [{
        kind: ruleForm.value.actionKind,
        target: ruleForm.value.actionTarget,
        cooldownMs: Number(ruleForm.value.cooldownMs) || 300000,
        requireDeviceAck: ruleForm.value.actionKind === 'relay',
      }],
      cooldownMs: Number(ruleForm.value.cooldownMs) || 300000,
    }
    await api('r8/vision/rules', payload)
    setMessage(key, 'notice', '视觉规则已创建。')
    ruleForm.value.name = ''
    await loadR8()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function toggleRule(rule) {
  const key = busyKeyFor('toggle-rule', rule.id)
  if (!beginOperation(key, '切换视觉规则')) return
  try {
    await api(`r8/vision/rules/${rule.id}`, { enabled: !rule.enabled }, 'PATCH')
    await loadR8()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function removeRule(rule) {
  const key = busyKeyFor('delete-rule', rule.id)
  if (!beginOperation(key, '删除视觉规则')) return
  if (!window.confirm(`确定删除视觉规则「${rule.name}」吗？`)) {
    endOperation(key)
    return
  }
  try {
    await api(`r8/vision/rules/${rule.id}`, { confirmed: true }, 'DELETE')
    setMessage(key, 'notice', '视觉规则已删除。')
    await loadR8()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function refreshPreviewHealth() {
  if (document.hidden || healthRequestRunning) return
  healthRequestRunning = true
  try {
    const rows = await Promise.all(cameras.value.filter(camera => camera.enabled !== false).map(async camera => {
      try {
        const response = await fetch(`/api/r7/vision/cameras/${encodeURIComponent(camera.id)}/preview-health`, {
          signal: AbortSignal.timeout(12000), cache: 'no-store',
        })
        if (response.ok) return [camera.id, (await response.json()).sample]
      } catch { /* Drop old readings when a fresh check is unavailable. */ }
      return [camera.id, null]
    }))
    previewHealth.value = new Map(rows.filter(([, sample]) => sample))
  } finally {
    healthRequestRunning = false
  }
}

async function refreshLampInference() {
  if (!lampShown) return
  if (document.hidden) {
    lampRequest?.abort()
    if (lampSample.value) lampSample.value = { ...lampSample.value, status: 'stale', lamps: [] }
    return
  }
  if (lampRequest) return
  const request = new AbortController()
  lampRequest = request
  const timeout = window.setTimeout(() => request.abort(), 4000)
  try {
    const response = await fetch('/api/r7/vision/lamp-inference', {
      signal: request.signal, cache: 'no-store',
    })
    if (!response.ok) throw new Error('lamp inference unavailable')
    const { sample } = await response.json()
    if (!lampShown || document.hidden) return
    lampSample.value = sample
    lampReadFailed.value = false
  } catch {
    if (lampShown) {
      lampReadFailed.value = Boolean(lampSample.value)
      if (lampReadFailed.value) {
        lampSample.value = { ...lampSample.value, lamps: [] }
      }
    }
  } finally {
    window.clearTimeout(timeout)
    if (lampRequest === request) lampRequest = null
  }
}

onMounted(() => {
  lampShown = true
  lampTimer = window.setInterval(refreshLampInference, 2000)
  document.addEventListener('visibilitychange', refreshLampInference)
  void refreshLampInference()
  healthTimer = window.setInterval(refreshPreviewHealth, 30000)
  document.addEventListener('visibilitychange', refreshPreviewHealth)
  void loadAll().then(refreshPreviewHealth)
})
onUnmounted(() => {
  lampShown = false
  lampRequest?.abort()
  window.clearInterval(lampTimer)
  document.removeEventListener('visibilitychange', refreshLampInference)
  window.clearInterval(healthTimer)
  document.removeEventListener('visibilitychange', refreshPreviewHealth)
})
</script>

<template>
  <section class="panel visionview">
    <div class="panelhead">
      <div>
        <h2>视觉智能</h2>
        <p>摄像头登记 · YOLO11 模型资产 · 视觉事件与人工复核</p>
      </div>
      <UiIcon name="camera" :size="18" />
    </div>

    <nav class="vision-tabs" role="tablist" aria-label="视觉智能视图切换">
      <button v-for="tab in TABS" :key="tab.id" type="button" role="tab" :aria-selected="activeTab === tab.id" :class="{ 'is-active': activeTab === tab.id }" @click="activeTab = tab.id">
        {{ tab.name }}
      </button>
    </nav>

    <p v-if="latestMessage && latestMessage.kind === 'error'" class="m-notice warning" role="alert">{{ latestMessage.text }}</p>
    <p v-else-if="latestMessage" class="m-notice" role="status" aria-live="polite">{{ latestMessage.text }}</p>
    <p v-if="r8Notice" class="m-notice warning" role="status">{{ r8Notice }}</p>
    <p v-if="loading" class="m-notice" role="status">正在加载视觉智能数据…</p>

    <div class="vision-metrics">
      <article class="vision-metric"><span>摄像头</span><strong>{{ cameras.length }} <em>路 · 在线 {{ onlineCount }}</em></strong></article>
      <article class="vision-metric"><span>链路诊断</span><strong>{{ offlineCount }} <em>路异常<span v-if="unknownCount"> · {{ unknownCount }} 路未知</span></em></strong></article>
      <article class="vision-metric"><span>火焰事件</span><strong>{{ flameEvents }} <em>条</em></strong></article>
      <article class="vision-metric"><span>状态不一致</span><strong>{{ (truth.summary || {}).mismatch || 0 }} <em>台设备</em></strong></article>
    </div>

    <div v-if="!lampSample || jobs.length" class="vision-runtime" :class="`is-${runtimeState.tone}`">
      <strong>{{ runtimeState.title }}</strong>
      <span>{{ runtimeState.detail }}</span>
      <small>检测框来自实际推理。</small>
    </div>

    <section v-if="lampSample && ['camera', 'inference'].includes(activeTab)" class="vision-block vision-lamps" aria-label="灯泡识别">
      <h3>灯泡识别</h3>
      <p class="vision-hint">{{ lampSample.cameraName }} · {{ lampSample.modelVersion }}</p>
      <p class="vision-hint" role="status">{{ lampReadFailed ? '状态暂不可用' : (LAMP_INFERENCE_STATUS[lampSample.status] || '状态未知') }}<template v-if="lampSample.frameAt"> · 最近画面 {{ stamp(lampSample.frameAt) }}</template></p>
      <div class="vision-row-actions">
        <span v-for="(lamp, index) in lampRows" :key="lamp.id" class="pill"
          :class="lamp.state === 'on' ? 'good' : 'warn'">
          灯泡 {{ index + 1 }} · {{ LAMP_STATE[lamp.state] || '未知' }}<template
            v-if="lampSample.status === 'live' && lamp.state === 'unknown' && LAMP_UNKNOWN_REASON[lamp.reason]"
          >（{{ LAMP_UNKNOWN_REASON[lamp.reason] }}）</template>
        </span>
      </div>
    </section>

    <template v-if="activeTab === 'camera'">
      <section id="vision-live" class="vision-block">
        <h3>实时监控画面</h3>
        <div class="vision-row-actions" aria-label="选择实时码流">
          <button v-for="camera in cameras.filter(item => item.enabled !== false)" :key="camera.id"
            type="button" class="vision-link" :aria-pressed="previewId === camera.id" @click="previewId = camera.id">
            {{ camera.name }}
          </button>
          <button v-if="liveCamera" type="button" class="vision-link" @click="previewId = ''">关闭画面</button>
        </div>
        <div class="vision-live-status">
          <p class="vision-hint" role="status">{{ liveStatus || '选择一个码流打开实时画面。' }}</p>
          <ReconnectHint :connected="liveConnected" :reconnect="liveReconnect" />
        </div>
        <img v-if="liveFrame" :src="liveFrame" :alt="liveCamera?.name || '实时监控画面'" />
      </section>
      <form class="vision-form" @submit.prevent="createCamera">
        <label class="vision-field"><span>名称</span><input v-model.trim="cameraForm.name" required placeholder="例如 一号温室东侧" /></label>
        <label class="vision-field vision-field--short"><span>协议</span>
          <select v-model="cameraForm.protocol"><option value="rtsp">RTSP</option><option value="onvif">ONVIF</option><option value="usb">USB</option><option value="lan">局域网 IPC</option></select>
        </label>
        <label class="vision-field"><span>地址</span><input v-model.trim="cameraForm.url" placeholder="rtsp://192.168.1.64/stream" /></label>
        <label class="vision-field vision-field--short"><span>通道</span><input v-model.number="cameraForm.channel" type="number" min="1" max="32" /></label>
        <label class="vision-field vision-field--short"><span>分辨率</span><input v-model.number="cameraForm.width" type="number" min="64" step="16" placeholder="宽" /></label>
        <label class="vision-field vision-field--short"><span>帧率</span><input v-model.number="cameraForm.fps" type="number" min="1" max="60" placeholder="fps" /></label>
        <label class="vision-field vision-field--short"><span>录制策略</span>
          <select v-model="cameraForm.recording"><option value="off">不录制</option><option value="event">事件录制</option><option value="always">持续录制</option></select>
        </label>
        <button type="submit" class="m-button primary" :disabled="isBusy(busyKeyFor('camera'))">登记摄像头</button>
      </form>

      <div class="vision-table-wrap">
        <table class="vision-table">
          <thead><tr><th>名称</th><th>协议</th><th>状态</th><th>最近帧</th><th>录制</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-if="!cameras.length"><td colspan="6" class="vision-empty">尚未登记摄像头。</td></tr>
            <tr v-for="item in cameraRows" :key="item.id">
              <td><strong>{{ item.name }}</strong><small>{{ item.regionId || '未指定区域' }}</small></td>
              <td>{{ item.protocol }}</td>
              <td><span class="pill" :class="statusPill(item.status)">{{ CAMERA_STATUS[item.status] || item.status }}</span></td>
              <td>{{ item.lastFrameAt ? stamp(item.lastFrameAt) : '尚无画面' }}</td>
              <td>{{ item.recording }}</td>
              <td class="vision-row-actions">
                <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('preview', item.id))" @click="checkStream(item)">预览</button>
                <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('delete-camera', item.id))" @click="removeCamera(item)">删除</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <section class="vision-block">
        <h3>连接诊断与录像策略</h3>
        <div class="vision-table-wrap">
          <table class="vision-table">
            <thead><tr><th>摄像头</th><th>链路状态</th><th>延迟 / 帧率</th><th>丢帧率</th><th>断线次数</th><th>最近帧</th><th>录像策略</th></tr></thead>
            <tbody>
              <tr v-if="!diagnostics.length"><td colspan="7" class="vision-empty">暂无摄像头健康数据。</td></tr>
              <tr v-for="row in diagnosticRows" :key="row.id || row.cameraId">
                <td><strong>{{ row.name || row.cameraName || row.id }}</strong><small>{{ row.protocol || '—' }}</small></td>
                <td><span class="pill" :class="statusPill(row.healthState || row.status)">{{ HEALTH_STATUS[row.healthState || row.status] || row.healthState || row.status }}</span><small class="vision-link-detail">{{ cameraState(row).detail }}</small></td>
                <td>{{ row.latencyMs != null ? row.latencyMs + ' ms' : '—' }} / {{ row.fps != null ? row.fps + ' fps' : '—' }}</td>
                <td>{{ row.dropRate != null ? (Number(row.dropRate) * 100).toFixed(1) + '%' : '—' }}</td>
                <td>{{ row.disconnectCount ?? '—' }}</td>
                <td>{{ row.lastFrameAt ? stamp(row.lastFrameAt) : '尚无画面' }}</td>
                <td class="vision-row-actions">
                  <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('recording', row.id || row.cameraId))" @click="setRecording({ id: row.id || row.cameraId, name: row.name }, 'event')">事件录制</button>
                  <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('recording', row.id || row.cameraId))" @click="setRecording({ id: row.id || row.cameraId, name: row.name }, 'always')">持续录制</button>
                  <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('recording', row.id || row.cameraId))" @click="setRecording({ id: row.id || row.cameraId, name: row.name }, 'off')">停止</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>

    <template v-else-if="activeTab === 'inference'">
      <form class="vision-form" @submit.prevent="createModel">
        <label class="vision-field"><span>模型名称</span><input v-model.trim="modelForm.name" required placeholder="例如 yolo11-led-flame" /></label>
        <label class="vision-field vision-field--short"><span>版本</span><input v-model.trim="modelForm.version" placeholder="v1" /></label>
        <label class="vision-field"><span>类别</span><input v-model.trim="modelForm.classes" placeholder="led_on, led_off, flame" /></label>
        <label class="vision-field vision-field--short"><span>输入尺寸</span><input v-model.number="modelForm.inputSize" type="number" step="32" min="128" /></label>
        <label class="vision-field vision-field--short"><span>置信度阈值</span><input v-model.number="modelForm.confidenceThreshold" type="number" step="0.05" min="0" max="1" /></label>
        <label class="vision-field vision-field--short"><span>NMS 阈值</span><input v-model.number="modelForm.nmsThreshold" type="number" step="0.05" min="0" max="1" /></label>
        <label class="vision-field vision-field--short"><span>推理间隔 ms</span><input v-model.number="modelForm.intervalMs" type="number" step="100" min="100" /></label>
        <label class="vision-field vision-field--short"><span>部署设备</span>
          <select v-model="modelForm.device"><option value="cpu">CPU</option><option value="gpu">GPU</option><option value="edge">边缘节点</option></select>
        </label>
        <button type="submit" class="m-button primary" :disabled="isBusy(busyKeyFor('model'))">登记模型</button>
      </form>

      <div class="vision-table-wrap">
        <table class="vision-table">
          <thead><tr><th>模型</th><th>版本</th><th>类别</th><th>运行状态</th><th>阈值</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-if="!models.length"><td colspan="6" class="vision-empty">尚未登记模型。</td></tr>
            <tr v-for="item in models" :key="item.id">
              <td><strong>{{ item.name }}</strong><small>{{ item.device }}</small></td>
              <td>{{ item.version }}<small>{{ item.rolloutState === 'canary' ? `灰度 ${item.canaryPercent}%` : (item.rolloutState === 'disabled' ? '已停用' : '正式') }}</small></td>
              <td class="vision-classes">{{ (item.classes || []).join('、') || '—' }}</td>
              <td><span class="pill" :class="item.runtimeStatus === 'ready' ? 'good' : 'warn'">{{ item.runtimeStatus === 'ready' ? '已加载' : item.runtimeStatus === 'failed' ? '加载失败' : '未加载' }}</span></td>
              <td>{{ item.confidenceThreshold }} / {{ item.nmsThreshold }}</td>
              <td class="vision-row-actions">
                <button type="button" class="vision-link" :disabled="isBusy(modelActionKey('hot-load', item.id))" @click="runModelAction('hot-load', item.id)">热加载</button>
                <button type="button" class="vision-link" :disabled="isBusy(modelActionKey('rollout', item.id))" @click="runModelAction('rollout', item.id, { rolloutState: 'canary', canaryPercent: 20 })">灰度 20%</button>
                <button type="button" class="vision-link" :disabled="isBusy(modelActionKey('rollback', item.id))" @click="runModelAction('rollback', item.id)">回滚</button>
                <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('delete-model', item.id))" @click="removeModel(item)">删除</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <section class="vision-block">
        <h3>推理性能面板</h3>
        <div class="vision-metrics">
          <article class="vision-metric"><span>推理 FPS</span><strong>{{ metrics.fps ?? '—' }}</strong></article>
          <article class="vision-metric"><span>平均推理耗时</span><strong>{{ metrics.avgLatencyMs != null ? metrics.avgLatencyMs + ' ms' : '—' }}</strong></article>
          <article class="vision-metric"><span>错误 / 重启</span><strong>{{ metrics.errorCount ?? 0 }} <em>/ {{ metrics.restartCount ?? 0 }}</em></strong></article>
          <article class="vision-metric"><span>运行中任务</span><strong>{{ metrics.runningJobs ?? jobs.length }} <em>个</em></strong></article>
        </div>
        <div class="vision-row-actions">
          <button type="button" class="vision-link" :disabled="isBusy(inferenceKey('degrade', ''))" @click="toggleInference('', 'degrade')">推理降级</button>
          <button type="button" class="vision-link" :disabled="isBusy(inferenceKey('resume', ''))" @click="toggleInference('', 'resume')">恢复推理</button>
        </div>
      </section>

      <section class="vision-block">
        <h3>推理任务</h3>
        <div class="vision-table-wrap">
          <table class="vision-table">
            <thead><tr><th>任务</th><th>摄像头</th><th>模型</th><th>参数</th><th>状态</th></tr></thead>
            <tbody>
              <tr v-if="!jobs.length"><td colspan="5" class="vision-empty">尚未配置推理任务。</td></tr>
              <tr v-for="row in jobs" :key="row.id">
                <td><strong>{{ row.name || row.id }}</strong><small>{{ row.id }}</small></td>
                <td>{{ row.cameraName || row.cameraId || '—' }}</td>
                <td>{{ row.modelName || row.modelId || '—' }}<small>{{ row.device || '' }}</small></td>
                <td>{{ row.inputSize || '—' }} / {{ row.confidence ?? '—' }} / {{ row.nms ?? '—' }}</td>
                <td><span class="pill" :class="row.state === 'running' ? 'good' : (row.state === 'paused' ? 'warn' : 'bad')">{{ INFERENCE_STATE[row.state] || row.state || INFERENCE_STATE.unknown }}</span><small v-if="row.state === 'paused'">链路可与推理暂停同时独立存在</small></td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="vision-block">
        <h3>模型版本与发布</h3>
        <div class="vision-table-wrap">
          <table class="vision-table">
            <thead><tr><th>版本</th><th>模型</th><th>发布状态</th><th>校验值</th><th>加载时间</th></tr></thead>
            <tbody>
              <tr v-if="!versions.length"><td colspan="5" class="vision-empty">暂无模型版本记录。</td></tr>
              <tr v-for="row in versions" :key="row.id">
                <td><strong>{{ row.version }}</strong><small>{{ row.id }}</small></td>
                <td>{{ row.modelName || row.modelId || '—' }}</td>
                <td><span class="pill" :class="row.rolloutState === 'active' ? 'good' : (row.rolloutState === 'canary' ? 'warn' : '')">{{ row.rolloutState || '—' }}</span></td>
                <td class="vision-classes">{{ row.checksum || '—' }}</td>
                <td>{{ row.loadedAt ? stamp(row.loadedAt) : '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="vision-block">
        <h3>系统事件</h3>
        <div class="vision-table-wrap">
          <table class="vision-table">
            <thead><tr><th>时间</th><th>类型</th><th>对象</th><th>说明</th></tr></thead>
            <tbody>
              <tr v-if="!systemEvents.length"><td colspan="4" class="vision-empty">暂无系统事件。</td></tr>
              <tr v-for="row in systemEvents" :key="row.id">
                <td>{{ row.at ? stamp(row.at) : '—' }}</td>
                <td>{{ row.type || row.kind || '—' }}</td>
                <td>{{ row.target || row.cameraId || '—' }}</td>
                <td class="vision-classes">{{ row.detail || row.message || '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>

    <template v-else-if="activeTab === 'event'">
      <div class="vision-filter">
        <label class="vision-field vision-field--short"><span>事件状态</span>
          <select v-model="eventFilter">
            <option value="">全部</option>
            <option value="detected">检测到目标</option>
            <option value="changed">状态变化</option>
            <option value="sustained">持续异常</option>
            <option value="recovered">已恢复</option>
            <option value="confirmed">人工确认</option>
            <option value="false_positive">误报</option>
          </select>
        </label>
        <button type="button" class="m-button" :disabled="isBusy(busyKeyFor('events'))" @click="refreshEvents">刷新</button>
      </div>

      <section id="vision-event-locator" class="vision-block vision-watch">
        <div class="vision-watch-heading"><h3>检测事件定位</h3><span class="vision-evidence-label">事件记录示意 · 非实时画面</span></div>
        <p class="vision-hint">此处预览检测框坐标。</p>
        <label class="vision-field"><span>选择事件</span>
          <select v-model="selectedEventId" aria-label="选择要查看检测框的事件">
            <option value="">请选择已上报事件</option>
            <option v-for="item in events" :key="item.id" :value="item.id">{{ eventKindLabel(item) }} · {{ item.cameraName || item.cameraId }} · {{ stamp(item.startedAt) }}</option>
          </select>
        </label>
        <div v-if="selectedEvent" class="visionwatch-panel" :class="`is-${eventTone(selectedEvent)}`">
          <div class="vision-watch-meta">
            <strong>{{ eventKindLabel(selectedEvent) }}</strong>
            <span>{{ selectedCamera?.name || selectedEvent.cameraName || selectedEvent.cameraId }} · 可信度 {{ eventConfidence(selectedEvent) }}</span>
            <span>{{ EVENT_STATUS[selectedEvent.status] || selectedEvent.status }} · {{ selectedEvent.endedAt ? '事件已结束' : '事件记录中的状态' }}</span>
          </div>
          <div class="detection-stage" role="img" :aria-label="`${eventKindLabel(selectedEvent)}，可信度 ${eventConfidence(selectedEvent)}，事件检测框示意，非视频画面`">
            <div v-if="eventBox" class="detection-box" :class="`is-${eventTone(selectedEvent)}`" :style="{ left: eventBox.x + '%', top: eventBox.y + '%', width: eventBox.w + '%', height: eventBox.h + '%' }">
              <span class="detection-label">{{ eventKindLabel(selectedEvent) }} · {{ eventConfidence(selectedEvent) }}</span>
            </div>
            <span v-else class="detection-empty">该事件未提供有效检测框坐标</span>
          </div>
        </div>
        <p v-else class="vision-empty">选择事件，查看检测框。</p>
      </section>

      <div class="vision-table-wrap">
        <table class="vision-table">
          <thead><tr><th>类别</th><th>摄像头</th><th>可信度</th><th>状态机</th><th>分级</th><th>风险</th><th>状态</th><th>开始时间</th><th>复核</th></tr></thead>
          <tbody>
            <tr v-if="!events.length"><td colspan="9" class="vision-empty">暂无视觉事件。</td></tr>
            <tr v-for="item in events" :key="item.id">
              <td><strong>{{ CATEGORY_LABEL[item.category] || item.category }}</strong><small>{{ item.ledState ? `LED ${item.ledState}` : '' }}</small></td>
              <td>{{ item.cameraName || item.cameraId }}</td>
              <td>{{ (item.confidenceScore ?? item.confidence) != null ? `${(Number(item.confidenceScore ?? item.confidence) * 100).toFixed(0)}%` : '—' }}</td>
              <td>{{ LED_STAGE[item.ledStage] || (item.ledState ? LED_STAGE[item.ledState === 'on' ? 'confirmed_on' : 'confirmed_off'] : '—') }}</td>
              <td><span class="pill" :class="item.grade === 'confirmed' ? 'bad' : (item.grade === 'sustained' ? 'warn' : '')">{{ GRADE[item.grade] || '—' }}</span></td>
              <td><span class="pill" :class="item.riskLevel === 'high' ? 'bad' : (item.riskLevel === 'medium' ? 'warn' : 'good')">{{ RISK[item.riskLevel] || '—' }}</span></td>
              <td><span class="pill" :class="statusPill(item.status)">{{ EVENT_STATUS[item.status] || item.status }}</span></td>
              <td>{{ stamp(item.startedAt) }}</td>
              <td class="vision-row-actions">
                <button type="button" class="vision-link" :aria-pressed="selectedEventId === item.id" @click="inspectEvent(item)">定位示意</button>
                <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('review-outcome', item.id))" @click="submitReview(item, 'confirmed')">确认</button>
                <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('review-outcome', item.id))" @click="submitReview(item, 'false_positive')">误报</button>
                <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('review-outcome', item.id))" @click="submitReview(item, 'missed')">漏报</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>

    <template v-else-if="activeTab === 'review'">
      <div class="vision-filter">
        <label class="vision-field vision-field--short"><span>事件类别</span>
          <select v-model="reviewFilter">
            <option value="">全部</option>
            <option value="led">LED 灯具</option>
            <option value="flame">火焰</option>
            <option value="person">人员</option>
            <option value="smoke">烟雾</option>
          </select>
        </label>
        <button type="button" class="m-button" :disabled="isBusy(busyKeyFor('queue'))" @click="refreshQueue">刷新队列</button>
      </div>

      <section class="vision-block">
        <h3>人工复核队列</h3>
        <p class="vision-hint">标记为漏报的记录会进入训练集。</p>
        <div class="vision-table-wrap">
          <table class="vision-table">
            <thead><tr><th>事件</th><th>类别</th><th>可信度</th><th>分级</th><th>复核状态</th><th>操作</th></tr></thead>
            <tbody>
              <tr v-if="!reviewQueue.length"><td colspan="6" class="vision-empty">没有待复核事件。</td></tr>
              <tr v-for="row in reviewQueue" :key="row.id">
                <td><strong>{{ row.cameraName || row.cameraId }}</strong><small>{{ row.id }}</small></td>
                <td>{{ CATEGORY_LABEL[row.category] || row.category }}</td>
                <td>{{ (row.confidenceScore ?? row.confidence) != null ? `${(Number(row.confidenceScore ?? row.confidence) * 100).toFixed(0)}%` : '—' }}</td>
                <td><span class="pill" :class="row.grade === 'confirmed' ? 'bad' : (row.grade === 'sustained' ? 'warn' : '')">{{ GRADE[row.grade] || '—' }}</span></td>
                <td><span class="pill" :class="statusPill(row.reviewState || row.status)">{{ REVIEW_OUTCOME[row.reviewOutcome || row.status] || row.reviewState || '待复核' }}</span></td>
                <td class="vision-row-actions">
                  <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('review-outcome', row.id))" @click="submitReview(row, 'confirmed')">真实</button>
                  <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('review-outcome', row.id))" @click="submitReview(row, 'false_positive')">误报</button>
                  <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('review-outcome', row.id))" @click="submitReview(row, 'missed')">漏报</button>
                  <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('review-outcome', row.id))" @click="submitReview(row, 'observing')">待观察</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="vision-block">
        <h3>模型效果统计</h3>
        <p class="vision-hint">按模型、类别和摄像头统计。</p>
        <div class="vision-table-wrap">
          <table class="vision-table">
            <thead><tr><th>维度</th><th>键</th><th>样本</th><th>误报率</th><th>漏报率</th><th>平均置信度</th></tr></thead>
            <tbody>
              <tr v-if="!statisticsRows.length"><td colspan="6" class="vision-empty">暂无复核样本。</td></tr>
              <tr v-for="row in statisticsRows" :key="row.dimension + row.key">
                <td>{{ row.dimension }}</td>
                <td>{{ row.key }}</td>
                <td>{{ row.total }}</td>
                <td>{{ row.falsePositiveRate }}</td>
                <td>{{ row.falseNegativeRate }}</td>
                <td>{{ row.avgConfidence }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>

    <template v-else-if="activeTab === 'media'">
      <section class="vision-block">
        <h3>视频与截图存储</h3>
        <p class="vision-hint">媒体通过短期授权链接访问。</p>
        <div class="vision-metrics">
          <article class="vision-metric"><span>已用容量</span><strong>{{ storage.usedBytes != null ? (storage.usedBytes / 1048576).toFixed(1) + ' MB' : '—' }}</strong></article>
          <article class="vision-metric"><span>媒体数量</span><strong>{{ storage.mediaCount ?? mediaItems.length }} <em>条</em></strong></article>
          <article class="vision-metric"><span>预计可保留</span><strong>{{ storage.estimatedDays != null ? storage.estimatedDays + ' 天' : '—' }}</strong></article>
          <article class="vision-metric"><span>待清理 / 受保护</span><strong>{{ storage.cleanupPending ?? '—' }} <em>/ {{ storage.protectedCount ?? '—' }}</em></strong></article>
        </div>
        <div class="vision-row-actions">
          <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('storage', 'cleanup'))" @click="storageAction('cleanup')">按保留策略清理</button>
          <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('storage', 'low-space'))" @click="storageAction('low-space')">存储不足处理</button>
        </div>
        <p v-if="storage.estimated" class="vision-hint">容量为按已登记媒体推算的估算值，未接入磁盘分区统计。</p>
      </section>

      <section class="vision-block">
        <h3>媒体清单</h3>
        <div class="vision-table-wrap">
          <table class="vision-table">
            <thead><tr><th>文件</th><th>类型</th><th>大小</th><th>SHA-256</th><th>保留至</th><th>操作</th></tr></thead>
            <tbody>
              <tr v-if="!mediaItems.length"><td colspan="6" class="vision-empty">暂无媒体文件。截图与事件片段登记后会在这里列出，并带校验值。</td></tr>
              <tr v-for="row in mediaItems" :key="row.id">
                <td><strong>{{ row.filename || row.path }}</strong><small>{{ row.eventId || '—' }}</small></td>
                <td>{{ row.kind || 'snapshot' }}</td>
                <td>{{ row.sizeBytes != null ? (row.sizeBytes / 1024).toFixed(1) + ' KB' : '—' }}</td>
                <td class="vision-classes">{{ (row.sha256 || '').slice(0, 16) || '—' }}</td>
                <td>{{ row.retentionDays != null ? row.retentionDays + ' 天' : '—' }}</td>
                <td class="vision-row-actions">
                  <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('media', row.id))" @click="openMedia(row.id)">获取授权链接</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>

    <template v-else-if="activeTab === 'rules'">
      <form class="vision-form" @submit.prevent="createRule">
        <label class="vision-field"><span>规则名称</span><input v-model.trim="ruleForm.name" required placeholder="例如 高温火焰联动告警" /></label>
        <label class="vision-field"><span>事件类别</span><input v-model.trim="ruleForm.categories" placeholder="flame" /></label>
        <label class="vision-field vision-field--short"><span>关注等级</span><input v-model.trim="ruleForm.grades" placeholder="confirmed" /></label>
        <label class="vision-field vision-field--short"><span>最小置信度</span><input v-model.number="ruleForm.minConfidence" type="number" step="0.05" min="0" max="1" /></label>
        <label class="vision-field vision-field--short"><span>最小持续 ms</span><input v-model.number="ruleForm.minDurationMs" type="number" step="500" min="0" /></label>
        <label class="vision-field"><span>关联设备角色</span><input v-model.trim="ruleForm.deviceRoles" placeholder="light-1, fan-1" /></label>
        <label class="vision-field vision-field--short"><span>动作</span>
          <select v-model="ruleForm.actionKind"><option value="alert">生成告警</option><option value="ticket">生成工单</option><option value="record">仅记录</option><option value="relay">继电器控制</option></select>
        </label>
        <label class="vision-field vision-field--short"><span>动作目标</span><input v-model.trim="ruleForm.actionTarget" placeholder="设备角色（继电器动作必填）" /></label>
        <label class="vision-field vision-field--short"><span>冷却 ms</span><input v-model.number="ruleForm.cooldownMs" type="number" step="1000" min="1000" /></label>
        <button type="submit" class="m-button primary" :disabled="isBusy(busyKeyFor('rule'))">创建视觉规则</button>
      </form>
      <p class="vision-hint">继电器规则评估要求冷却时间及设备回报。</p>

      <div class="vision-table-wrap">
        <table class="vision-table">
          <thead><tr><th>规则</th><th>条件</th><th>动作</th><th>冷却</th><th>触发</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-if="!rules.length"><td colspan="6" class="vision-empty">尚未创建视觉规则。</td></tr>
            <tr v-for="row in rules" :key="row.id">
              <td><strong>{{ row.name }}</strong><small>{{ row.enabled ? '已启用' : '已停用' }}</small></td>
              <td class="vision-classes">{{ (row.conditions?.categories || []).join('、') || '—' }}<small>可信度 ≥ {{ row.conditions?.minConfidence ?? 0 }} · 持续 ≥ {{ row.conditions?.minDurationMs ?? 0 }} ms</small></td>
              <td class="vision-classes">{{ (row.actions || []).map(item => item.kind + (item.target ? '→' + item.target : '')).join('、') }}</td>
              <td>{{ row.cooldownMs }} ms</td>
              <td>{{ row.firedCount ?? 0 }} 次</td>
              <td class="vision-row-actions">
                <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('toggle-rule', row.id))" @click="toggleRule(row)">{{ row.enabled ? '停用' : '启用' }}</button>
                <button type="button" class="vision-link" :disabled="isBusy(busyKeyFor('delete-rule', row.id))" @click="removeRule(row)">删除</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>

    <template v-else-if="activeTab === 'truth'">
      <div class="vision-metrics">
        <article class="vision-metric"><span>设备总数</span><strong>{{ (truth.summary || {}).deviceTotal ?? 0 }} <em>台</em></strong></article>
        <article class="vision-metric"><span>状态不一致</span><strong>{{ (truth.summary || {}).mismatch ?? 0 }} <em>台</em></strong></article>
        <article class="vision-metric"><span>证据不足</span><strong>{{ (truth.summary || {}).unknown ?? 0 }} <em>台</em></strong></article>
        <article class="vision-metric"><span>高风险</span><strong>{{ (truth.summary || {}).highRisk ?? 0 }} <em>台</em></strong></article>
      </div>
      <section class="vision-block">
        <h3>继电器回报 · 传感器 · 视觉识别 · 人工复核</h3>
        <p class="vision-hint">绑定设备角色后才比对视觉与设备回报。</p>
        <div class="vision-table-wrap">
          <table class="vision-table">
            <thead><tr><th>设备</th><th>继电器回报</th><th>视觉结论</th><th>一致性</th><th>风险</th><th>说明</th></tr></thead>
            <tbody>
              <tr v-if="!(truth.devices || []).length"><td colspan="6" class="vision-empty">暂无设备状态数据。</td></tr>
              <tr v-for="row in truth.devices || []" :key="row.role">
                <td><strong>{{ row.name || row.role }}</strong><small>{{ row.region || '未指定区域' }}</small></td>
                <td><span class="pill" :class="row.relayState === 'on' ? 'good' : (row.relayState === 'off' ? '' : 'warn')">{{ row.relayState === 'on' ? '开启' : (row.relayState === 'off' ? '关闭' : '无回报') }}</span></td>
                <td>{{ row.visionState === 'on' ? '开启' : (row.visionState === 'off' ? '关闭' : '无结论') }}<small>{{ LED_STAGE[row.visionStage] || '' }}</small></td>
                <td><span class="pill" :class="row.consistency === 'consistent' ? 'good' : (row.consistency === 'mismatch' ? 'bad' : 'warn')">{{ CONSISTENCY[row.consistency] || '未知' }}</span></td>
                <td><span class="pill" :class="row.riskLevel === 'high' ? 'bad' : (row.riskLevel === 'medium' ? 'warn' : 'good')">{{ RISK[row.riskLevel] || '—' }}</span></td>
                <td class="vision-classes">{{ row.consistencyReason || '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </section>
</template>

<style scoped>
.visionview { display: block; }
.vision-tabs { display: flex; gap: 6px; padding: 0 18px 12px; overflow-x: auto; scroll-snap-type: x proximity; }
.vision-tabs button { min-height: 44px; padding: 8px 14px; border: 1px solid var(--app-border); border-radius: 999px; background: var(--app-surface); color: var(--app-muted); font-size: var(--font-xs); white-space: nowrap; scroll-snap-align: start; }
.vision-tabs button.is-active { color: var(--app-accent); border-color: var(--app-accent); background: var(--app-accent-soft); }
.vision-metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; padding: 0 18px 12px; }
.vision-metric { display: grid; gap: 6px; padding: 14px 16px; border: 1px solid var(--app-border); border-radius: 12px; background: var(--app-surface); }
.vision-metric span { font-size: var(--font-xs); color: var(--app-muted); }
.vision-metric strong { font-size: 22px; font-variant-numeric: tabular-nums; }
.vision-metric em { font-style: normal; font-size: 12px; font-weight: 500; color: var(--app-muted); }
.vision-runtime { display: grid; gap: 4px; margin: 0 18px 14px; padding: 12px 14px; border: 1px solid var(--app-border); border-left-width: 3px; border-radius: 10px; background: var(--app-surface); font-size: var(--font-xs); }
.vision-runtime strong { font-size: 13px; }
.vision-runtime span { color: var(--app-muted); }
.vision-runtime small { color: var(--app-muted); line-height: 1.7; }
.vision-runtime.is-ready { border-left-color: var(--status-online); }
.vision-runtime.is-paused { border-left-color: var(--status-delayed); }
.vision-runtime.is-offline { border-left-color: var(--status-offline); }
.vision-form { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-end; padding: 0 18px 14px; }
.vision-field { display: grid; gap: 5px; min-width: 180px; flex: 1 1 180px; font-size: var(--font-xs); color: var(--app-muted); }
.vision-field--short { min-width: 130px; flex: 0 1 150px; }
.vision-field input, .vision-field select { min-height: 44px; padding: 8px 10px; border: 1px solid var(--app-border); border-radius: 8px; background: var(--app-surface); color: var(--app-text); font-size: 13px; }
.vision-filter { display: flex; gap: 10px; align-items: flex-end; padding: 0 18px 14px; }
.vision-table-wrap { overflow-x: auto; padding: 0 18px 18px; }
.vision-table { width: 100%; border-collapse: collapse; font-size: var(--font-xs); }
.vision-table th, .vision-table td { padding: 10px 12px; text-align: left; border-bottom: 1px solid var(--app-border); white-space: nowrap; }
.vision-table th { color: var(--app-muted); font-weight: 500; }
.vision-table td strong { display: block; font-weight: 600; }
.vision-table td small { display: block; color: var(--app-muted); margin-top: 2px; }
.vision-table tbody tr:nth-child(even) { background: var(--app-surface-2); }
.vision-table tbody tr:hover { background: var(--app-accent-soft); }
.vision-empty { text-align: center; color: var(--app-muted); padding: 24px 12px !important; white-space: normal !important; line-height: 1.8; }
.vision-link { min-height: 44px; padding: 0 10px; border: 0; background: transparent; color: var(--app-accent); font-size: var(--font-xs); }
.vision-row-actions { display: flex; gap: 4px; }
#vision-live .vision-row-actions { flex-wrap: wrap; }
/* 第九轮：直播状态与重连提示同行，退避等待时间对用户可见。 */
.vision-live-status { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.vision-live-status .vision-hint { margin-bottom: 0; }
#vision-live button[aria-pressed='true'] { background: var(--app-accent-soft); border-radius: 8px; font-weight: 600; }
.vision-classes { white-space: normal !important; max-width: 240px; }
@media (prefers-reduced-motion: reduce) { .vision-tabs { scroll-behavior: auto; } }
.vision-block { padding: 4px 18px 18px; }
.vision-block img { display: block; width: 100%; max-width: 960px; height: auto; }
.vision-lamps .vision-row-actions { flex-wrap: wrap; gap: 8px; }
.vision-block h3 { margin: 8px 0 4px; font-size: 13px; font-weight: 600; color: var(--app-text); }
.vision-hint { margin: 0 0 10px; font-size: 12px; line-height: 1.8; color: var(--app-muted); }
/* 第八轮：状态标签使用轻量过渡，颜色变化不作为唯一信息来源。 */
.vision-table .pill { transition: background-color 200ms ease, color 200ms ease, border-color 200ms ease; }
.vision-meter { position: relative; height: 8px; border-radius: 999px; background: var(--app-surface-2); overflow: hidden; }
.vision-meter span { position: absolute; inset: 0 auto 0 0; border-radius: 999px; background: var(--app-accent); transition: width 320ms ease-out; }
.vision-meter.is-high span { background: var(--app-danger, #c0392b); }
.vision-meter.is-warn span { background: var(--warn, #d9a441); }
/* 第八轮：复核队列新事件淡入，处理后保留位置。 */
.vision-row-enter-active { transition: opacity 220ms ease, transform 220ms ease; }
.vision-row-enter-from { opacity: 0; transform: translateY(6px); }
.vision-row-leave-active { transition: opacity 160ms ease; position: absolute; }
.vision-row-leave-to { opacity: 0; }
@media (prefers-reduced-motion: reduce) {
  .vision-row-enter-active, .vision-row-leave-active { transition: none; }
  .vision-row-enter-from, .vision-row-leave-to { transform: none; }
  .vision-meter span { transition: none; }
  .vision-table .pill { transition: none; }
}
</style>
