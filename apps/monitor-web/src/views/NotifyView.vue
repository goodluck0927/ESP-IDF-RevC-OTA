<script setup>
import { computed, onMounted, ref } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import { api } from '../stores/session'
import { formatRelativeTime, stamp } from '../format'

// 后端告警状态取值：new / acknowledged / processing / resolved / ignored。
const ALERT_STATUS = {
  new: '新告警',
  acknowledged: '已确认',
  processing: '处理中',
  resolved: '已恢复',
  ignored: '已忽略',
}

const ALERT_LEVEL = {
  critical: '严重',
  warning: '警告',
  info: '提示',
}

const DEFAULT_SETTINGS = {
  repeatMinutes: 30,
  escalateMinutes: 60,
  quietHours: '',
  recoveryNotice: true,
  sound: true,
}

const alerts = ref([])
const notifications = ref([])
const loading = ref(true)
const backendError = ref('')
const error = ref('')
const notice = ref('')
const activeTab = ref('alerts')
const settings = ref({ ...DEFAULT_SETTINGS })
const notes = ref({})
const owners = ref({})
const dues = ref({})
const savingId = ref('')
const audit = ref([])

const unread = computed(() => notifications.value.filter(item => !item.read).length)
// 通知投递失败会写进审计日志，这里直接读出来显示原因，避免静默丢失。
const failedDeliveries = computed(() => audit.value.filter(entry => entry.result && entry.result !== 'success'))
const counts = computed(() => {
  const map = { new: 0, acknowledged: 0, processing: 0, resolved: 0, ignored: 0 }
  alerts.value.forEach(alert => {
    if (map[alert.status] !== undefined) map[alert.status] += 1
  })
  return map
})

function statusLabel(status) {
  return ALERT_STATUS[status] || status || ALERT_STATUS.new
}

function statusClass(status) {
  if (status === 'resolved') return 'is-resolved'
  if (status === 'ignored') return 'is-ignored'
  if (status === 'processing') return 'is-processing'
  if (status === 'acknowledged') return 'is-acknowledged'
  return 'is-new'
}

function levelClass(level) {
  if (level === 'critical') return 'is-critical'
  if (level === 'warning') return 'is-warning'
  return 'is-info'
}

function timeText(value) {
  if (!value) return '—'
  return `${stamp(value)}（${formatRelativeTime(value)}）`
}

function dueText(value) {
  if (!value) return ''
  return `截止：${stamp(value)}`
}

function replaceAlert(updated) {
  if (!updated || !updated.id) return
  alerts.value = alerts.value.map(alert => (alert.id === updated.id ? updated : alert))
}

async function loadAlerts() {
  try {
    const reply = await api('alerts')
    alerts.value = reply.items || []
    backendError.value = reply.error || ''
  } catch (e) {
    backendError.value = e.message
    alerts.value = []
  }
}

async function loadNotifications() {
  try {
    const reply = await api('notifications')
    notifications.value = reply.items || []
  } catch (e) {
    notifications.value = []
  }
}

async function loadAudit() {
  try {
    const reply = await api('audit')
    audit.value = reply.items || []
  } catch {
    audit.value = []
  }
}

async function acknowledge(alert) {
  savingId.value = alert.id
  error.value = ''
  try {
    const updated = await api(`alerts/${alert.id}/acknowledge`, {
      note: notes.value[alert.id] || '',
      owner: owners.value[alert.id] || '',
      due: dues.value[alert.id] ? new Date(dues.value[alert.id]).getTime() || 0 : 0,
    })
    replaceAlert(updated)
    notes.value = { ...notes.value, [alert.id]: '' }
    notice.value = `已确认告警「${alert.message || alert.id}」`
  } catch (e) {
    error.value = e.message
  } finally {
    savingId.value = ''
  }
}

async function setStatus(alert, status) {
  savingId.value = alert.id
  error.value = ''
  try {
    const updated = await api(`alerts/${alert.id}/status`, { status })
    replaceAlert(updated)
    notice.value = `告警「${alert.message || alert.id}」已更新为${statusLabel(status)}`
  } catch (e) {
    error.value = e.message
  } finally {
    savingId.value = ''
  }
}

async function addNote(alert) {
  savingId.value = alert.id
  error.value = ''
  try {
    const updated = await api(`alerts/${alert.id}/notes`, { note: notes.value[alert.id] || '' })
    replaceAlert(updated)
    notes.value = { ...notes.value, [alert.id]: '' }
    notice.value = '处理备注已保存'
  } catch (e) {
    error.value = e.message
  } finally {
    savingId.value = ''
  }
}

async function markRead(item) {
  try {
    await api(`notifications/${item.id}/read`, {})
    notifications.value = notifications.value.map(entry => (entry.id === item.id ? { ...entry, read: true } : entry))
  } catch (e) {
    error.value = e.message
  }
}

async function markAllRead() {
  try {
    await api('notifications/read-all', {})
    notifications.value = notifications.value.map(entry => ({ ...entry, read: true }))
    notice.value = '全部通知已标记为已读'
  } catch (e) {
    error.value = e.message
  }
}

async function saveSettings() {
  error.value = ''
  notice.value = ''
  try {
    const reply = await api('settings', {
      repeatMinutes: Number(settings.value.repeatMinutes) || 0,
      escalateMinutes: Number(settings.value.escalateMinutes) || 0,
      quietHours: (settings.value.quietHours || '').trim(),
      recoveryNotice: Boolean(settings.value.recoveryNotice),
      sound: Boolean(settings.value.sound),
    })
    if (reply?.settings) settings.value = { ...DEFAULT_SETTINGS, ...reply.settings }
    notice.value = '通知策略已保存'
  } catch (e) {
    error.value = e.message
  }
}

onMounted(async () => {
  await Promise.all([loadAlerts(), loadNotifications(), loadAudit(), loadSettings()])
  loading.value = false
})

async function loadSettings() {
  try {
    const reply = await api('settings')
    settings.value = { ...DEFAULT_SETTINGS, ...(reply.settings || {}), quietHours: reply.settings?.quietHours || '' }
  } catch {
    settings.value = { ...DEFAULT_SETTINGS }
  }
}
</script>

<template>
  <section class="panel">
    <div class="panelhead">
      <div>
        <h2>通知与值班</h2>
        <p>{{ alerts.length }} 条告警 · {{ unread }} 条未读通知</p>
      </div>
      <UiIcon name="bell" :size="18" />
    </div>

    <div class="notify-tabs" role="tablist" aria-label="通知视图切换">
      <button type="button" role="tab" :aria-selected="activeTab === 'alerts'" :class="{ 'is-active': activeTab === 'alerts' }" @click="activeTab = 'alerts'">
        告警值班
      </button>
      <button type="button" role="tab" :aria-selected="activeTab === 'inbox'" :class="{ 'is-active': activeTab === 'inbox' }" @click="activeTab = 'inbox'">
        通知收件箱
      </button>
      <button type="button" role="tab" :aria-selected="activeTab === 'policy'" :class="{ 'is-active': activeTab === 'policy' }" @click="activeTab = 'policy'">
        通知策略
      </button>
    </div>

    <p v-if="backendError" class="m-notice warning" role="status">通知服务：{{ backendError }}</p>
    <p v-if="error" class="m-notice warning" role="alert">{{ error }}</p>
    <p v-else-if="notice" class="m-notice" role="status">{{ notice }}</p>

    <div v-if="activeTab === 'alerts'" class="notify-body">
      <p v-if="loading" class="blank" role="status">正在加载告警…</p>
      <p v-else-if="!alerts.length" class="blank">当前没有需要处理的告警。</p>
      <div v-else class="notify-summary" role="status">
        <span>新告警 {{ counts.new }}</span>
        <span>已确认 {{ counts.acknowledged }}</span>
        <span>处理中 {{ counts.processing }}</span>
        <span>已恢复 {{ counts.resolved }}</span>
        <span>已忽略 {{ counts.ignored }}</span>
      </div>
      <article v-for="alert in alerts" :key="alert.id" class="notify-row" :class="statusClass(alert.status)">
        <div class="notify-row-head">
          <span class="notify-level" :class="levelClass(alert.level)">{{ ALERT_LEVEL[alert.level] || '提示' }}</span>
          <strong>{{ alert.message || alert.id }}</strong>
          <span class="notify-status">{{ statusLabel(alert.status) }}</span>
          <small class="push">{{ timeText(alert.createdAt) }}</small>
        </div>
        <div class="notify-meta">
          <span>来源：{{ alert.source || '未知' }}</span>
          <span v-if="alert.owner">负责人：{{ alert.owner }}</span>
          <span v-if="alert.due">{{ dueText(alert.due) }}</span>
        </div>
        <ul v-if="alert.notes && alert.notes.length" class="notify-notes">
          <li v-for="(entry, index) in alert.notes" :key="index">
            <span class="push">{{ stamp(entry.at) }}</span>
            <span>{{ entry.note }}</span>
          </li>
        </ul>
        <div class="notify-note-inputs">
          <label class="notify-field">
            <span>处理备注</span>
            <input v-model.trim="notes[alert.id]" placeholder="记录处理过程" />
          </label>
          <label class="notify-field notify-field--short">
            <span>负责人</span>
            <input v-model.trim="owners[alert.id]" placeholder="值班人" />
          </label>
          <label class="notify-field notify-field--short">
            <span>截止时间</span>
            <input v-model="dues[alert.id]" type="datetime-local" />
          </label>
        </div>
        <div class="notify-actions">
          <button type="button" class="m-button small primary" :disabled="savingId === alert.id" @click="acknowledge(alert)">确认</button>
          <button type="button" class="m-button small" :disabled="savingId === alert.id" @click="setStatus(alert, 'processing')">处理中</button>
          <button type="button" class="m-button small" :disabled="savingId === alert.id" @click="setStatus(alert, 'resolved')">恢复</button>
          <button type="button" class="m-button small" :disabled="savingId === alert.id" @click="setStatus(alert, 'ignored')">忽略</button>
          <button type="button" class="m-button small" :disabled="savingId === alert.id" @click="addNote(alert)">保存备注</button>
        </div>
      </article>
    </div>

    <div v-else-if="activeTab === 'inbox'" class="notify-body">
      <div class="notify-inbox-head">
        <span>{{ unread }} 条未读</span>
        <button type="button" class="m-button small" :disabled="!unread" @click="markAllRead">全部标记已读</button>
      </div>
      <p v-if="failedDeliveries.length" class="m-notice warning" role="alert">
        有 {{ failedDeliveries.length }} 条通知投递失败，失败原因已写入系统日志。
      </p>
      <ul v-if="failedDeliveries.length" class="notify-notes">
        <li v-for="entry in failedDeliveries" :key="entry.id || entry.at">
          <span class="push">{{ stamp(entry.at) }}</span>
          <span>{{ entry.action }} · {{ entry.target }} · {{ entry.detail || entry.result }}</span>
        </li>
      </ul>
      <p v-if="!notifications.length" class="blank">收件箱为空。</p>
      <article v-for="item in notifications" :key="item.id" class="notify-row" :class="{ 'is-unread': !item.read }">
        <div class="notify-row-head">
          <span class="notify-level" :class="levelClass(item.level)">{{ ALERT_LEVEL[item.level] || item.type || '通知' }}</span>
          <strong>{{ item.title || item.message }}</strong>
          <span class="notify-status">{{ item.read ? '已读' : '未读' }}</span>
          <small class="push">{{ timeText(item.at) }}</small>
        </div>
        <p class="notify-message">{{ item.message }}</p>
        <div class="notify-actions">
          <button type="button" class="m-button small" :disabled="item.read" @click="markRead(item)">标记已读</button>
        </div>
      </article>
    </div>

    <div v-else class="notify-body">
      <div class="notify-policy-grid">
        <label class="notify-field">
          <span>重复提醒间隔（分钟）</span>
          <input v-model.number="settings.repeatMinutes" type="number" min="0" />
        </label>
        <label class="notify-field">
          <span>静默时段</span>
          <input v-model.trim="settings.quietHours" placeholder="22:00-06:00，留空表示不静默" />
        </label>
        <label class="notify-field">
          <span>升级策略（未处理分钟数）</span>
          <input v-model.number="settings.escalateMinutes" type="number" min="0" />
        </label>
        <label class="notify-field notify-field--check">
          <span>恢复后发送恢复通知</span>
          <input v-model="settings.recoveryNotice" type="checkbox" />
        </label>
        <label class="notify-field notify-field--check">
          <span>告警时播放提示音</span>
          <input v-model="settings.sound" type="checkbox" />
        </label>
      </div>
      <button type="button" class="m-button primary" @click="saveSettings">保存通知策略</button>
    </div>
  </section>
</template>

<style scoped>
@media (prefers-reduced-motion: reduce) {
  .notify-row, .notify-status { transition: none; }
}

.notify-tabs {
  display: flex;
  gap: 8px;
  padding: 0 18px 12px;
}

.notify-tabs button {
  min-height: 44px;
  padding: 0 14px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-pill);
  background: var(--app-surface);
  color: var(--app-muted);
  cursor: pointer;
  font-size: var(--font-sm);
  transition: background-color 180ms ease, color 180ms ease, border-color 180ms ease;
}

.notify-tabs button.is-active {
  border-color: var(--app-accent);
  background: var(--app-accent-soft);
  color: var(--app-accent);
}

.notify-body {
  display: grid;
  gap: 10px;
  padding: 0 18px 16px;
}

.notify-row {
  display: grid;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--app-border);
  border-left: 3px solid var(--app-border);
  border-radius: var(--radius-md);
  background: var(--app-surface);
  transition: border-color 200ms ease, background-color 200ms ease;
}

.notify-row.is-new {
  border-left-color: var(--danger);
}

.notify-row.is-acknowledged {
  border-left-color: var(--status-delayed);
}

.notify-row.is-processing {
  border-left-color: var(--status-info);
}

.notify-row.is-resolved {
  border-left-color: var(--success);
}

.notify-row.is-ignored {
  opacity: 0.7;
}

.notify-row.is-unread {
  background: var(--app-accent-soft);
}

.notify-row-head {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.notify-row-head strong {
  font-size: var(--font-sm);
  overflow-wrap: anywhere;
}

.notify-level {
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  background: var(--neutral-100);
  color: var(--app-muted);
  font-size: var(--font-xs);
}

.notify-level.is-critical {
  background: var(--danger-soft);
  color: var(--danger);
}

.notify-level.is-warning {
  background: var(--warning-soft);
  color: var(--warning);
}

.notify-status {
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  background: var(--neutral-100);
  color: var(--app-muted);
  font-size: var(--font-xs);
  transition: background-color 200ms ease, color 200ms ease;
}

.notify-status.is-failed {
  background: var(--danger-soft);
  color: var(--danger);
}

.notify-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  color: var(--app-muted);
  font-size: var(--font-xs);
}

.notify-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  padding: 8px 12px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-sm);
  background: var(--app-surface-2);
  color: var(--app-muted);
  font-size: var(--font-xs);
}

.notify-notes {
  display: grid;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
  color: var(--app-muted);
  font-size: var(--font-xs);
}

.notify-notes li {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: baseline;
}

.notify-notes .push {
  color: var(--app-meta);
  font-variant-numeric: tabular-nums;
}

.notify-note-inputs {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.notify-field {
  display: grid;
  gap: 4px;
  min-width: 220px;
  flex: 1 1 220px;
}

.notify-field--short {
  min-width: 130px;
  flex: 0 1 150px;
}

.notify-field--check {
  display: flex;
  gap: 8px;
  align-items: center;
  min-width: 0;
  flex: 0 0 auto;
}

.notify-field span {
  color: var(--app-muted);
  font-size: var(--font-xs);
}

.notify-field input:not([type="checkbox"]) {
  min-height: 44px;
  width: 100%;
  padding: 0 10px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-sm);
  background: var(--app-surface-2);
  color: var(--app-text);
  font: inherit;
  font-size: var(--font-sm);
}

.notify-field input[type="checkbox"] {
  min-width: 44px;
  min-height: 44px;
}

.notify-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.notify-message {
  margin: 0;
  color: var(--app-muted);
  font-size: var(--font-xs);
  overflow-wrap: anywhere;
}

.notify-inbox-head {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
  justify-content: space-between;
  color: var(--app-muted);
  font-size: var(--font-xs);
}

.notify-policy-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 12px;
}

@media (max-width: 640px) {
  .notify-field,
  .notify-field--short {
    min-width: 100%;
    flex: 1 1 100%;
  }
}
</style>
