<script setup>
import WorkspaceFrame from '../components/ui/WorkspaceFrame.vue'
import WorkspaceTabs from '../components/ui/WorkspaceTabs.vue'
import '../styles/patterns.css'
import { computed, onMounted, ref, watch } from 'vue'
import { busyKeyFor, createBusyTracker, createMessageStore } from '../operation-busy.js'
import { api } from '../stores/session'
import { stamp } from '../format'

const TABS = [
  { id: 'qr', name: '二维码', icon: 'scan' },
  { id: 'scan', name: '扫码记录', icon: 'clock' },
  { id: 'photo', name: '现场照片', icon: 'camera' },
  { id: 'task', name: '巡检任务', icon: 'check' },
  { id: 'route', name: '巡检路线', icon: 'nodes' },
  { id: 'report', name: '巡检报告', icon: 'file' },
]

const props = defineProps({
  tab: { type: String, default: '' },
})

const QR_KINDS = { device: '设备', camera: '摄像头', region: '区域', inspection_point: '巡检点' }
const TASK_STATUS = { pending: '待开始', in_progress: '进行中', paused: '已暂停', done: '已完成', overdue: '已逾期', cancelled: '已取消' }
const ITEM_STATUS = { pending: '待检查', ok: '正常', abnormal: '异常', missing_photo: '缺照片', out_of_range: '超限', skipped: '已跳过' }
const SEVERITY = { low: '低', medium: '中', high: '高' }

const activeTab = ref('qr')
const loading = ref(true)
watch(() => props.tab, nextTab => {
  if (TABS.some(item => item.id === nextTab)) activeTab.value = nextTab
}, { immediate: true })

// 第十二轮：进行中的操作按 key 追踪，不同语义、不同条目的操作互不阻塞；
// 提示信息按来源分槽存放，不同操作的结果提示不会互相覆盖。
const busyKeys = ref([])
const busyTracker = createBusyTracker(keys => { busyKeys.value = keys })
const messages = ref([])
const messageStore = createMessageStore(list => { messages.value = list })
const latestMessage = computed(() => messages.value[messages.value.length - 1] || null)

// key 命名表：不同语义的操作必须使用不同的 key，否则会互相吞掉点击。
// 全局表单操作：qr / scan / photo / photo-pick / task / route / checkin。
// 按条目细分：delete-qr:<id> / delete-photo:<id> / annotate-photo:<id> /
// open-task:<id> / move-task:<id> / update-item:<id> / skip-item:<id> /
// escalate-item:<id> / delete-route:<id>。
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

const codes = ref([])
const scans = ref([])
const photos = ref([])
const tasks = ref([])
const openTask = ref(null)

const qrForm = ref({ kind: 'device', target: '', label: '', region: '', site: '' })
const scanForm = ref({ payload: '' })
const photoForm = ref({ relatedType: 'device', relatedId: '', note: '', data: '', filename: '', contentType: '' })
const taskForm = ref({ name: '', region: '', site: '', assignee: '', period: 'daily', targets: '', routeId: '' })

const photoInput = ref(null)
const qrPending = ref(null)

// 第八轮：巡检路线、扫码签到、照片标注、异常升级与巡检报告。
const routes = ref([])
const reports = ref({})
const routeForm = ref({ name: '', regionId: '', siteId: '', responsible: '', stops: '' })
const checkinForm = ref({ payload: '', taskId: '', itemId: '', position: '' })
const skipReason = ref({})
const annotateForm = ref({})
const r8Notice = ref('')

async function safeFetch(path, fallback) {
  try {
    return await api(path)
  } catch (error) {
    r8Notice.value = `第八轮功能暂不可用：${error.message}`
    return fallback
  }
}

async function loadRoutes() {
  const reply = await safeFetch('r8/field-ops/routes', { items: [] })
  routes.value = reply.items || []
}

async function createRoute() {
  const key = busyKeyFor('route')
  if (!beginOperation(key, '创建巡检路线')) return
  try {
    const stops = routeForm.value.stops.split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .map((line, index) => {
        const [targetId, label, start, end] = line.split('|').map(part => part.trim())
        return {
          targetId,
          label: label || targetId,
          order: index + 1,
          required: true,
          timeWindow: start && end ? { start, end } : undefined,
        }
      })
    await api('r8/field-ops/routes', { ...routeForm.value, stops })
    setMessage(key, 'notice', '巡检路线已创建。')
    routeForm.value = { name: '', regionId: '', siteId: '', responsible: '', stops: '' }
    await loadRoutes()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function deleteRoute(item) {
  const key = busyKeyFor('delete-route', item.id)
  if (!beginOperation(key, '删除巡检路线')) return
  if (!window.confirm(`确定删除巡检路线「${item.name}」吗？历史签到记录会保留。`)) {
    endOperation(key)
    return
  }
  try {
    await api(`r8/field-ops/routes/${item.id}`, { confirmed: true }, 'DELETE')
    setMessage(key, 'notice', '巡检路线已删除。')
    await loadRoutes()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function submitCheckin() {
  const key = busyKeyFor('checkin')
  if (!beginOperation(key, '扫码签到')) return
  try {
    const reply = await api('r8/field-ops/checkin', {
      payload: checkinForm.value.payload.trim(),
      taskId: checkinForm.value.taskId,
      itemId: checkinForm.value.itemId,
      position: checkinForm.value.position,
    })
    setMessage(key, 'notice', `签到成功：${reply.label || reply.target}，已绑定任务 ${reply.taskId}。`)
    checkinForm.value.payload = ''
    await loadScans()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function skipItem(task, item) {
  const key = busyKeyFor('skip-item', item.id)
  const reason = String(skipReason.value[item.id] || '').trim()
  if (!reason) {
    setMessage(key, 'error', '请填写跳过原因，便于后续复核。')
    return
  }
  if (!beginOperation(key, '跳过巡检项')) return
  try {
    await api(`r8/field-ops/tasks/${task.id}/items/${item.id}/skip`, { reason })
    setMessage(key, 'notice', '巡检项已跳过并记录原因。')
    skipReason.value = { ...skipReason.value, [item.id]: '' }
    openTask.value = await api(`r8/field-ops/tasks/${task.id}`)
    await loadTasks()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function annotatePhoto(photo) {
  const key = busyKeyFor('annotate-photo', photo.id)
  if (!beginOperation(key, '保存照片标注')) return
  const form = annotateForm.value[photo.id] || {}
  try {
    await api(`r8/field-ops/photos/${photo.id}/annotate`, {
      severity: form.severity || 'medium',
      note: form.note || '',
      tags: String(form.tags || '').split(',').map(item => item.trim()).filter(Boolean),
      relatedDeviceId: form.relatedDeviceId || '',
      regions: String(form.regionsText || '').split('\n').map(line => line.trim()).filter(Boolean)
        .map(line => {
          const [x, y, w, h, label] = line.split(',').map(part => part.trim())
          return { x, y, w, h, label }
        }),
    })
    setMessage(key, 'notice', '照片标注已保存。')
    await loadPhotos()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function escalateItem(task, item, kind) {
  const key = busyKeyFor('escalate-item', item.id)
  if (!beginOperation(key, '升级巡检异常')) return
  try {
    const reply = await api(`r8/field-ops/tasks/${task.id}/items/${item.id}/escalate`, {
      kind,
      note: `巡检异常：${item.label || item.id}`,
    })
    setMessage(key, 'notice', reply.detail || (kind === 'alert' ? '已生成告警。' : '已生成运维工单。'))
    await loadReport(task)
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function loadReport(task) {
  const reply = await safeFetch(`r8/field-ops/tasks/${task.id}/report`, null)
  if (reply) reports.value = { ...reports.value, [task.id]: reply }
}

async function loadReports() {
  await Promise.all((tasks.value || []).map(loadReport))
}

const pendingTasks = computed(() => tasks.value.filter(item => item.status === 'pending' || item.status === 'in_progress'))

function statusPill(status) {
  if (status === 'done' || status === 'ok') return 'good'
  if (status === 'abnormal' || status === 'missing_photo' || status === 'overdue' || status === 'out_of_range') return 'bad'
  return 'warn'
}

async function loadQr() {
  const reply = await api('field-ops/qr')
  codes.value = reply.items || []
}

async function loadScans() {
  const reply = await api('field-ops/scans')
  scans.value = reply.items || []
}

async function loadPhotos() {
  const [reply, annotated] = await Promise.all([
    api('field-ops/photos'), safeFetch('r8/field-ops/annotations', { items: [] }),
  ])
  photos.value = reply.items || []
  annotateForm.value = Object.fromEntries(photos.value.map(photo => {
    const item = (annotated.items || []).find(annotation => annotation.photoId === photo.id)
    return [photo.id, {
      severity: item?.severity || 'medium', note: item?.note || '', tags: (item?.tags || []).join(','),
      relatedDeviceId: item?.relatedDeviceId || '', regionsText: (item?.regions || [])
        .map(box => `${box.x},${box.y},${box.w},${box.h},${box.label || ''}`).join('\n'),
    }]
  }))
}

async function loadTasks() {
  const reply = await api('field-ops/inspection/tasks')
  tasks.value = reply.items || []
}

async function loadAll() {
  loading.value = true
  clearMessage(LOAD_KEY)
  try {
    await Promise.all([loadQr(), loadScans(), loadPhotos(), loadTasks()])
    await loadRoutes()
    await loadReports()
  } catch (e) {
    setMessage(LOAD_KEY, 'error', e.message)
  } finally {
    loading.value = false
  }
}

async function createQr() {
  const key = busyKeyFor('qr')
  if (!beginOperation(key, '生成二维码')) return
  try {
    const created = await api('field-ops/qr', { ...qrForm.value })
    qrPending.value = created
    setMessage(key, 'notice', '二维码已生成，可下载矢量图后打印张贴。')
    qrForm.value = { kind: 'device', target: '', label: '', region: '', site: '' }
    await loadQr()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function deleteQr(item) {
  const key = busyKeyFor('delete-qr', item.id)
  if (!beginOperation(key, '删除二维码')) return
  if (!window.confirm(`确定删除二维码「${item.label}」吗？`)) {
    endOperation(key)
    return
  }
  try {
    await api(`field-ops/qr/${item.id}`, {}, 'DELETE')
    setMessage(key, 'notice', '二维码已删除。')
    await loadQr()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function submitScan() {
  const key = busyKeyFor('scan')
  if (!beginOperation(key, '扫码定位')) return
  try {
    const reply = await api('field-ops/scan', { payload: scanForm.value.payload.trim() })
    setMessage(key, 'notice', `扫码定位成功：${reply.label || reply.target || '目标'}。已记录本次操作。`)
    scanForm.value.payload = ''
    await loadScans()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function onPhotoPicked(event) {
  const file = event.target.files && event.target.files[0]
  if (!file) return
  // 选文件与上传照片是两个不同的操作，提示也分槽存放，互不覆盖。
  const key = busyKeyFor('photo-pick')
  if (file.size > 8 * 1024 * 1024) {
    setMessage(key, 'error', '照片不能超过 8MB，请压缩后再上传。')
    event.target.value = ''
    return
  }
  clearMessage(key)
  const reader = new FileReader()
  reader.onload = () => {
    const result = String(reader.result || '')
    const base64 = result.includes(',') ? result.split(',')[1] : result
    photoForm.value.data = base64
    photoForm.value.filename = file.name
    photoForm.value.contentType = file.type || 'image/jpeg'
  }
  reader.onerror = () => { setMessage(key, 'error', '读取照片失败，请重新选择。') }
  reader.readAsDataURL(file)
}

async function uploadPhoto() {
  const key = busyKeyFor('photo')
  if (!photoForm.value.data) {
    setMessage(key, 'error', '请先选择现场照片。')
    return
  }
  if (!photoForm.value.relatedId.trim()) {
    setMessage(key, 'error', '请填写关联对象 ID（设备、工单或巡检项）。')
    return
  }
  if (!beginOperation(key, '上传照片')) return
  try {
    await api('field-ops/photos', { ...photoForm.value })
    setMessage(key, 'notice', '现场照片已上传。')
    photoForm.value = { relatedType: 'device', relatedId: '', note: '', data: '', filename: '', contentType: '' }
    if (photoInput.value) photoInput.value.value = ''
    await loadPhotos()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function deletePhoto(item) {
  const key = busyKeyFor('delete-photo', item.id)
  if (!beginOperation(key, '删除现场照片')) return
  if (!window.confirm('删除后照片进入软删除状态，操作会写入审计日志。确定删除吗？')) {
    endOperation(key)
    return
  }
  try {
    await api(`field-ops/photos/${item.id}`, {}, 'DELETE')
    setMessage(key, 'notice', '照片已删除。')
    await loadPhotos()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function createTask() {
  const key = busyKeyFor('task')
  if (!beginOperation(key, '创建巡检任务')) return
  try {
    const payload = {
      name: taskForm.value.name,
      region: taskForm.value.region,
      site: taskForm.value.site,
      assignee: taskForm.value.assignee,
      period: taskForm.value.period,
      routeId: taskForm.value.routeId || undefined,
      targets: taskForm.value.targets.split(',').map(item => item.trim()).filter(Boolean),
      items: [
        { kind: 'device_status', label: '检查设备状态', expected: '在线' },
        { kind: 'sensor_reading', label: '记录传感器读数' },
        { kind: 'led_switch', label: '确认 LED 开关状态' },
        { kind: 'fire_safety', label: '消防与火焰安全检查' },
        { kind: 'photo', label: '现场拍照留证', requirePhoto: true },
        { kind: 'qr_signin', label: '二维码签到' },
      ],
    }
    await api('field-ops/inspection/tasks', payload)
    setMessage(key, 'notice', '巡检任务已创建。')
    taskForm.value = { name: '', region: '', site: '', assignee: '', period: 'daily', targets: '', routeId: '' }
    await loadTasks()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function openTaskDetail(task) {
  const key = busyKeyFor('open-task', task.id)
  if (!beginOperation(key, '查看巡检任务明细')) return
  try {
    try {
      openTask.value = await api(`r8/field-ops/tasks/${task.id}`)
    } catch {
      openTask.value = await api(`field-ops/inspection/tasks/${task.id}`)
    }
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function moveTask(task, action) {
  const key = busyKeyFor('move-task', task.id)
  if (!beginOperation(key, '更新巡检任务状态')) return
  try {
    await api(`field-ops/inspection/tasks/${task.id}/state`, { action })
    setMessage(key, 'notice', `任务状态已更新为「${TASK_STATUS[action] || action}」。`)
    openTask.value = null
    await loadTasks()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function updateItem(task, item, status) {
  const key = busyKeyFor('update-item', item.id)
  if (!beginOperation(key, '更新巡检项')) return
  try {
    await api(`field-ops/inspection/tasks/${task.id}/items/${item.id}`, { status })
    openTask.value = await api(`field-ops/inspection/tasks/${task.id}`)
    await loadTasks()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

function downloadQr(item) {
  window.open(`/api/field-ops/qr/${item.id}.svg`, '_blank', 'noopener')
}

onMounted(loadAll)
</script>

<template>
  <WorkspaceFrame :title="TABS.find(item => item.id === activeTab)?.name"
    description="查看现场标签、扫码记录、照片和巡检任务。" navigation-title="现场功能">
    <template #navigation>
      <WorkspaceTabs v-model="activeTab" id-prefix="field" label="现场功能" :items="TABS" />
    </template>
  <section class="workspace-module panel fieldview" role="tabpanel" :id="`field-panel-${activeTab}`" :aria-labelledby="`field-tab-${activeTab}`">

    <p v-if="latestMessage && latestMessage.kind === 'error'" class="m-notice warning" role="alert">{{ latestMessage.text }}</p>
    <p v-else-if="latestMessage" class="m-notice" role="status" aria-live="polite">{{ latestMessage.text }}</p>
    <p v-if="r8Notice" class="m-notice warning" role="status">{{ r8Notice }}</p>
    <p v-if="loading" class="m-notice" role="status">正在加载现场作业数据…</p>

    <template v-if="activeTab === 'qr'">
      <form class="field-form" @submit.prevent="createQr">
        <label class="field-input"><span>类型</span>
          <select v-model="qrForm.kind">
            <option value="device">设备</option>
            <option value="camera">摄像头</option>
            <option value="region">区域</option>
            <option value="inspection_point">巡检点</option>
          </select>
        </label>
        <label class="field-input"><span>目标</span><input v-model.trim="qrForm.target" required placeholder="设备角色 / 摄像头 ID" /></label>
        <label class="field-input"><span>标签</span><input v-model.trim="qrForm.label" placeholder="打印在标签上的文字" /></label>
        <label class="field-input field-input--short"><span>区域</span><input v-model.trim="qrForm.region" placeholder="可留空" /></label>
        <button type="submit" class="m-button primary" :disabled="isBusy(busyKeyFor('qr'))">生成二维码</button>
      </form>

      <div v-if="qrPending" class="field-preview">
        <div class="field-qr-image" v-html="qrPending.svg"></div>
        <div>
          <strong>{{ qrPending.label }}</strong>
          <p class="field-note">载荷：<code>{{ qrPending.payload }}</code></p>
          <p class="field-note">二维码自带归属签名，扫码时即可校验真伪与设备归属，无法越权访问他人设备。</p>
        </div>
      </div>

      <div class="field-table-wrap">
        <table class="field-table">
          <thead><tr><th>标签</th><th>类型</th><th>目标</th><th>扫码次数</th><th>最近扫码</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-if="!codes.length"><td colspan="6" class="field-empty">尚未生成二维码。可为设备、摄像头、区域或巡检点生成现场标签。</td></tr>
            <tr v-for="item in codes" :key="item.id">
              <td><strong>{{ item.label }}</strong><small>{{ item.region || '未指定区域' }}</small></td>
              <td>{{ QR_KINDS[item.kind] || item.kind }}</td>
              <td>{{ item.target }}</td>
              <td>{{ item.scanCount || 0 }}</td>
              <td>{{ item.lastScanAt ? stamp(item.lastScanAt) : '从未扫码' }}</td>
              <td class="field-row-actions">
                <button type="button" class="field-link" @click="downloadQr(item)">下载</button>
                <button type="button" class="field-link" :disabled="isBusy(busyKeyFor('delete-qr', item.id))" @click="deleteQr(item)">删除</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>

    <template v-else-if="activeTab === 'scan'">
      <form class="field-form" @submit.prevent="submitScan">
        <label class="field-input field-input--wide"><span>扫码内容</span><input v-model.trim="scanForm.payload" required placeholder="粘贴二维码载荷或 field-ops:// 链接" /></label>
        <button type="submit" class="m-button primary" :disabled="isBusy(busyKeyFor('scan'))">解析并记录</button>
      </form>
      <div class="field-table-wrap">
        <table class="field-table">
          <thead><tr><th>目标</th><th>类型</th><th>扫码时间</th><th>操作者</th><th>离线缓存</th></tr></thead>
          <tbody>
            <tr v-if="!scans.length"><td colspan="5" class="field-empty">暂无扫码记录。扫码会记录操作者、时间与设备归属。</td></tr>
            <tr v-for="item in scans" :key="item.id">
              <td><strong>{{ item.label || item.target }}</strong><small>{{ item.target }}</small></td>
              <td>{{ QR_KINDS[item.kind] || item.kind }}</td>
              <td>{{ stamp(item.scannedAt) }}</td>
              <td>{{ item.by || item.userName || '—' }}</td>
              <td>{{ item.offline ? '离线补传' : '实时' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>

    <template v-else-if="activeTab === 'photo'">
      <form class="field-form" @submit.prevent="uploadPhoto">
        <label class="field-input field-input--short"><span>关联类型</span>
          <select v-model="photoForm.relatedType">
            <option value="device">设备</option>
            <option value="alert">告警</option>
            <option value="visual_event">视觉事件</option>
            <option value="work_order">工单</option>
            <option value="inspection_task">巡检任务</option>
            <option value="inspection_item">巡检项</option>
          </select>
        </label>
        <label class="field-input"><span>关联对象 ID</span><input v-model.trim="photoForm.relatedId" required placeholder="例如 relay-1" /></label>
        <label class="field-input"><span>备注</span><input v-model.trim="photoForm.note" placeholder="可留空" /></label>
        <label class="field-input field-input--short"><span>选择照片</span><input ref="photoInput" type="file" accept="image/jpeg,image/png,image/webp" @change="onPhotoPicked" /></label>
        <button type="submit" class="m-button primary" :disabled="isBusy(busyKeyFor('photo'))">上传照片</button>
      </form>
      <p class="field-note field-note--block">仅支持 JPEG、PNG、WebP，单张不超过 8MB。删除为软删除并写入审计日志，子用户只能访问自己的现场资料。</p>

      <div class="field-photos">
        <p v-if="!photos.length" class="field-empty">暂无现场照片。</p>
        <figure v-for="item in photos" :key="item.id" class="field-photo">
          <img :src="`/api/field-ops/photos/${item.id}/thumb`" :alt="item.note || '现场照片缩略图'" loading="lazy" />
          <figcaption>
            <strong>{{ item.relatedType }} · {{ item.relatedId }}</strong>
            <small>{{ item.note || '无备注' }} · {{ stamp(item.createdAt) }}</small>
          </figcaption>
          <div class="field-annotation">
            <strong>问题标注</strong>
            <label><span>严重程度</span><select v-model="annotateForm[item.id].severity"><option value="low">低</option><option value="medium">中</option><option value="high">高</option></select></label>
            <label><span>问题标签</span><input v-model="annotateForm[item.id].tags" placeholder="标签用逗号分隔" /></label>
            <label><span>区域框</span><textarea v-model="annotateForm[item.id].regionsText" rows="2" placeholder="x,y,宽,高,标签；每行一个"></textarea></label>
            <label><span>标注备注</span><input v-model="annotateForm[item.id].note" placeholder="记录问题与处理建议" /></label>
            <button type="button" class="field-link" :disabled="isBusy(busyKeyFor('annotate-photo', item.id))" @click="annotatePhoto(item)">保存标注</button>
          </div>
          <button type="button" class="field-link" :disabled="isBusy(busyKeyFor('delete-photo', item.id))" @click="deletePhoto(item)">删除</button>
        </figure>
      </div>
    </template>

    <template v-else-if="activeTab === 'task'">
      <form class="field-form" @submit.prevent="createTask">
        <label class="field-input"><span>任务名称</span><input v-model.trim="taskForm.name" required placeholder="例如 一号温室每日巡检" /></label>
        <label class="field-input field-input--short"><span>区域</span><input v-model.trim="taskForm.region" placeholder="可留空" /></label>
        <label class="field-input field-input--short"><span>负责人</span><input v-model.trim="taskForm.assignee" placeholder="可留空" /></label>
        <label class="field-input field-input--short"><span>周期</span>
          <select v-model="taskForm.period"><option value="daily">每日</option><option value="weekly">每周</option><option value="monthly">每月</option><option value="once">单次</option></select>
        </label>
        <label class="field-input"><span>巡检目标</span><input v-model.trim="taskForm.targets" placeholder="设备角色，逗号分隔" /></label>
        <label class="field-input"><span>关联路线</span><select v-model="taskForm.routeId"><option value="">自动匹配路线</option><option v-for="route in routes" :key="route.id" :value="route.id">{{ route.name }}</option></select></label>
        <button type="submit" class="m-button primary" :disabled="isBusy(busyKeyFor('task'))">创建任务</button>
      </form>

      <p class="field-note field-note--block">共 {{ tasks.length }} 个任务，其中 {{ pendingTasks.length }} 个待开始或进行中。</p>

      <div class="field-table-wrap">
        <table class="field-table">
          <thead><tr><th>任务</th><th>区域</th><th>负责人</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-if="!tasks.length"><td colspan="6" class="field-empty">暂无巡检任务。可按区域、设备类型和周期生成巡检计划并派发任务。</td></tr>
            <tr v-for="item in tasks" :key="item.id">
              <td><strong>{{ item.name }}</strong><small>{{ (item.items || []).length }} 个巡检项</small></td>
              <td>{{ item.region || '—' }}</td>
              <td>{{ item.assignee || '—' }}</td>
              <td><span class="pill" :class="statusPill(item.status)">{{ TASK_STATUS[item.status] || item.status }}</span></td>
              <td>{{ stamp(item.createdAt) }}</td>
              <td class="field-row-actions">
                <button type="button" class="field-link" :disabled="isBusy(busyKeyFor('open-task', item.id))" @click="openTaskDetail(item)">明细</button>
                <button v-if="item.status === 'pending'" type="button" class="field-link" :disabled="isBusy(busyKeyFor('move-task', item.id))" @click="moveTask(item, 'start')">开始</button>
                <button v-if="item.status === 'in_progress'" type="button" class="field-link" :disabled="isBusy(busyKeyFor('move-task', item.id))" @click="moveTask(item, 'complete')">完成</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <section v-if="openTask" class="field-task-detail">
        <header>
          <strong>{{ openTask.name }}</strong>
          <span class="pill" :class="statusPill(openTask.status)">{{ TASK_STATUS[openTask.status] || openTask.status }}</span>
        </header>
        <p class="field-note">
          巡检项 {{ openTask.progress?.total || 0 }} 项，已完成 {{ openTask.progress?.checked || 0 }} 项，
          异常 {{ openTask.progress?.abnormal || 0 }} 项，缺照片 {{ openTask.progress?.missingPhoto || 0 }} 项。
        </p>
        <ul class="field-items">
          <li v-for="entry in openTask.items" :key="entry.id">
            <div>
              <strong>{{ entry.label }}</strong>
              <small>{{ entry.kind }} · 期望 {{ entry.expected || '—' }} · 实测 {{ entry.value || '—' }}</small>
              <small v-if="entry.required">必检项</small>
              <small v-if="entry.timeWindow">时间窗 {{ entry.timeWindow.start }}–{{ entry.timeWindow.end }}</small>
              <small v-if="entry.checkins?.length">已签到 {{ entry.checkins.length }} 次</small>
            </div>
            <span class="pill" :class="statusPill(entry.status)">{{ ITEM_STATUS[entry.status] || entry.status }}</span>
            <div class="field-item-actions">
              <button type="button" class="field-link" :disabled="isBusy(busyKeyFor('update-item', entry.id))" @click="updateItem(openTask, entry, 'ok')">正常</button>
              <button type="button" class="field-link" :disabled="isBusy(busyKeyFor('update-item', entry.id))" @click="updateItem(openTask, entry, 'abnormal')">异常</button>
              <button type="button" class="field-link" :disabled="isBusy(busyKeyFor('escalate-item', entry.id))" @click="escalateItem(openTask, entry, 'alert')">转告警</button>
              <button type="button" class="field-link" :disabled="isBusy(busyKeyFor('escalate-item', entry.id))" @click="escalateItem(openTask, entry, 'ticket')">转工单</button>
            </div>
            <div class="field-skip">
              <input v-model="skipReason[entry.id]" placeholder="跳过原因（必检项必填）" />
              <button type="button" class="field-link" :disabled="isBusy(busyKeyFor('skip-item', entry.id))" @click="skipItem(openTask, entry)">跳过</button>
            </div>
          </li>
        </ul>
        <div class="field-detail-actions">
          <a class="m-button small" :href="`/api/field-ops/inspection/tasks/${openTask.id}/export.csv`">导出 CSV</a>
          <a class="m-button small" :href="`/api/field-ops/inspection/tasks/${openTask.id}/export.pdf`">导出 PDF</a>
          <button type="button" class="m-button small" @click="openTask = null">关闭</button>
        </div>
      </section>
    </template>

    <template v-else-if="activeTab === 'route'">
      <form class="field-form" @submit.prevent="createRoute">
        <label class="field-input"><span>路线名称</span><input v-model.trim="routeForm.name" required placeholder="例如 一号温室晨检" /></label>
        <label class="field-input field-input--short"><span>区域</span><input v-model.trim="routeForm.regionId" placeholder="区域 ID" /></label>
        <label class="field-input field-input--short"><span>站点</span><input v-model.trim="routeForm.siteId" placeholder="站点 ID" /></label>
        <label class="field-input field-input--short"><span>负责人</span><input v-model.trim="routeForm.responsible" placeholder="负责人" /></label>
        <label class="field-input field-input--wide"><span>路线节点（每行：目标ID | 名称 | 开始 | 结束）</span>
          <textarea v-model="routeForm.stops" rows="4" placeholder="light-1 | 补光灯 | 08:00 | 08:20"></textarea>
        </label>
        <button type="submit" class="m-button primary" :disabled="isBusy(busyKeyFor('route'))">创建巡检路线</button>
      </form>
      <p class="field-note field-note--block">路线节点按顺序执行；时间窗格式为 HH:MM，开始时间必须早于结束时间。路线节点为必检项，跳过时必须填写原因。</p>

      <div class="field-table-wrap">
        <table class="field-table">
          <thead><tr><th>路线</th><th>节点数</th><th>负责人</th><th>状态</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-if="!routes.length"><td colspan="5" class="field-empty">尚未创建巡检路线。创建后可以在巡检任务中按路线顺序执行并扫码签到。</td></tr>
            <tr v-for="row in routes" :key="row.id">
              <td><strong>{{ row.name }}</strong><small>{{ row.regionId || '未指定区域' }}</small></td>
              <td>{{ (row.stops || []).length }} 个</td>
              <td>{{ row.responsible || '—' }}</td>
              <td><span class="pill" :class="row.enabled ? 'good' : 'warn'">{{ row.enabled ? '已启用' : '已停用' }}</span></td>
              <td class="field-row-actions">
                <button type="button" class="field-link" :disabled="isBusy(busyKeyFor('delete-route', row.id))" @click="deleteRoute(row)">删除</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>

    <template v-else-if="activeTab === 'report'">
      <section class="field-r8-checkin">
        <h3>扫码签到</h3>
        <p class="field-note">扫码签到绑定到具体巡检任务与巡检项，校验二维码签名与账户归属，越权不能签到。</p>
        <form class="field-form" @submit.prevent="submitCheckin">
          <label class="field-input field-input--wide"><span>二维码内容</span><input v-model="checkinForm.payload" required placeholder="field-ops://device/light-1?q=...&s=..." /></label>
          <label class="field-input field-input--short"><span>巡检任务 ID</span><input v-model.trim="checkinForm.taskId" required placeholder="任务 ID" /></label>
          <label class="field-input field-input--short"><span>巡检项 ID</span><input v-model.trim="checkinForm.itemId" placeholder="可留空自动匹配" /></label>
          <label class="field-input field-input--short"><span>位置</span><input v-model.trim="checkinForm.position" placeholder="位置描述" /></label>
          <button type="submit" class="m-button primary" :disabled="isBusy(busyKeyFor('checkin'))">扫码签到</button>
        </form>
      </section>

      <div class="field-table-wrap">
        <table class="field-table">
          <thead><tr><th>任务</th><th>完成率</th><th>异常项</th><th>超时项</th><th>照片</th><th>签到</th><th>升级</th><th>负责人</th></tr></thead>
          <tbody>
            <tr v-if="!tasks.length"><td colspan="8" class="field-empty">暂无巡检任务，创建任务后可在这里查看巡检报告。</td></tr>
            <tr v-for="row in tasks" :key="row.id">
              <td><strong>{{ row.name }}</strong><small>{{ row.region || '未指定区域' }}</small></td>
              <td>
                <div class="field-meter" :class="reports[row.id]?.overdue ? 'is-warn' : ''">
                  <span :style="{ width: (reports[row.id]?.completionRate || 0) + '%' }"></span>
                </div>
                <small>{{ reports[row.id]?.completionRate ?? '—' }}%（{{ reports[row.id]?.completedItems ?? 0 }}/{{ reports[row.id]?.totalItems ?? 0 }}）</small>
              </td>
              <td>{{ reports[row.id]?.abnormalItems ?? 0 }}</td>
              <td>{{ reports[row.id]?.overdueItems ?? 0 }}</td>
              <td>{{ reports[row.id]?.photoCount ?? 0 }}</td>
              <td>{{ reports[row.id]?.checkinCount ?? 0 }}</td>
              <td>{{ reports[row.id]?.escalationCount ?? 0 }}</td>
              <td>{{ reports[row.id]?.responsible || '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </section>
  </WorkspaceFrame>
</template>

<style>
.fieldview { display: block; }
.field-note { margin: 0; font-size: var(--font-xs); color: var(--app-muted); line-height: 1.7; }
.field-note--block { padding: 0 18px 12px; }
.field-note code { font-family: var(--app-mono, ui-monospace, monospace); overflow-wrap: anywhere; }
.field-preview { display: flex; gap: 16px; align-items: flex-start; margin: 0 18px 14px; padding: 14px 16px; border: 1px solid var(--app-border); border-radius: 12px; background: var(--app-surface); }
.field-qr-image { flex: 0 0 auto; width: 128px; }
.field-qr-image svg { width: 128px; height: 128px; }
.field-row-actions { display: flex; gap: 4px; }
.field-photos { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 12px; padding: 0 18px 18px; }
.field-photo { margin: 0; display: grid; gap: 6px; padding: 10px; border: 1px solid var(--app-border); border-radius: 12px; background: var(--app-surface); }
.field-photo img { width: 100%; aspect-ratio: 4 / 3; object-fit: cover; border-radius: 8px; background: var(--app-surface-2); }
.field-photo figcaption { display: grid; gap: 2px; font-size: var(--font-xs); }
.field-photo figcaption small { color: var(--app-muted); }
.field-annotation { display: grid; gap: 8px; padding-top: 8px; border-top: 1px solid var(--app-border); }
.field-annotation label { display: grid; gap: 4px; font-size: var(--font-xs); color: var(--app-muted); }
.field-annotation input, .field-annotation select, .field-annotation textarea { min-height: 44px; padding: 8px; border: 1px solid var(--app-border); border-radius: 8px; background: var(--app-surface); color: var(--app-text); font: inherit; }
.field-annotation textarea { resize: vertical; }
.field-task-detail { margin: 0 18px 18px; padding: 14px 16px; border: 1px solid var(--app-border); border-radius: 12px; background: var(--app-surface); }
.field-task-detail header { display: flex; gap: 10px; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.field-items { list-style: none; margin: 12px 0; padding: 0; display: grid; gap: 8px; }
.field-items li { display: grid; grid-template-columns: 1fr auto auto; gap: 10px; align-items: center; padding: 8px 0; border-bottom: 1px solid var(--app-border); }
.field-items li strong { display: block; font-size: var(--font-xs); }
.field-items li small { color: var(--app-muted); font-size: 12px; }
.field-item-actions { display: flex; gap: 2px; }
.field-detail-actions { display: flex; flex-wrap: wrap; gap: 8px; }
@media (max-width: 640px) { .field-items li { grid-template-columns: 1fr; } .field-preview { flex-direction: column; } }
.field-r8-checkin { padding: 4px 18px 8px; }
.field-r8-checkin h3 { margin: 8px 0 4px; font-size: 13px; font-weight: 600; color: var(--app-text); }
.field-skip { display: flex; gap: 6px; grid-column: 1 / -1; align-items: center; }
.field-skip input { min-height: 40px; flex: 1; padding: 6px 10px; border: 1px solid var(--app-border); border-radius: 8px; background: var(--app-surface); color: var(--app-text); font-size: 12px; }
.field-meter { position: relative; height: 8px; min-width: 120px; border-radius: 999px; background: var(--app-surface-2); overflow: hidden; }
.field-meter span { position: absolute; inset: 0 auto 0 0; border-radius: 999px; background: var(--app-accent); transition: width 320ms ease-out; }
.field-meter.is-warn span { background: var(--warn, #d9a441); }
/* 第八轮：巡检路线节点逐步点亮，异常节点轻量放大，不改变行高。 */
.field-items li { transition: background-color 220ms ease; }
.field-items li.is-abnormal { background: var(--app-accent-soft); }
@media (prefers-reduced-motion: reduce) {
  .field-meter span { transition: none; }
  .field-items li { transition: none; }
}
</style>
