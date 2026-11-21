<script setup>
import { computed, ref, watch } from 'vue'
import UiIcon from '../UiIcon.vue'
import { api } from '../../stores/session'
import { stamp } from '../../format'

const props = defineProps({
  open: { type: Boolean, default: false },
})
const emit = defineEmits(['close', 'changed'])

const notifications = ref([])
const alerts = ref([])
const unread = ref(0)
const loading = ref(false)
const error = ref('')
const busyId = ref('')
const noteDraft = ref('')
const ownerDraft = ref('')
const dueDraft = ref('')
const openNote = ref('')
const tab = ref('all')

const LIFECYCLE = {
  new: { label: '新告警', tone: 'bad' },
  acknowledged: { label: '已确认', tone: 'amber' },
  processing: { label: '处理中', tone: 'info' },
  resolved: { label: '已恢复', tone: 'good' },
  ignored: { label: '已忽略', tone: 'neutral' },
}

const LEVEL = {
  critical: { label: '严重', tone: 'bad' },
  warning: { label: '警告', tone: 'amber' },
  info: { label: '提示', tone: 'info' },
}

const TYPE_ICON = {
  device: 'chip',
  threshold: 'activity',
  rule: 'terminal',
  ota: 'download',
  system: 'shield',
}

const filteredAlerts = computed(() => {
  if (tab.value === 'all') return alerts.value
  return alerts.value.filter(item => item.status === tab.value)
})

const pendingAlerts = computed(() => alerts.value.filter(item => item.status !== 'resolved' && item.status !== 'ignored').length)

async function load() {
  loading.value = true
  error.value = ''
  try {
    const [note, alert] = await Promise.all([
      api('notifications').catch(() => ({ items: [], unread: 0 })),
      api('alerts').catch(() => ({ items: [] })),
    ])
    notifications.value = note.items || []
    unread.value = note.unread ?? notifications.value.filter(item => !item.read).length
    alerts.value = alert.items || []
  } catch (e) {
    error.value = e.message || '无法获取通知'
  } finally {
    loading.value = false
  }
}

watch(() => props.open, value => {
  if (value) load()
}, { immediate: true })

async function markRead(item) {
  try {
    await api(`notifications/${encodeURIComponent(item.id)}/read`, {})
    item.read = true
    unread.value = Math.max(0, unread.value - 1)
    emit('changed')
  } catch (e) {
    error.value = e.message
  }
}

async function markAllRead() {
  try {
    await api('notifications/read-all', {})
    for (const item of notifications.value) item.read = true
    unread.value = 0
    emit('changed')
  } catch (e) {
    error.value = e.message
  }
}

async function changeStatus(alert, status) {
  if (busyId.value) return
  busyId.value = alert.id
  error.value = ''
  try {
    const reply = await api(`alerts/${encodeURIComponent(alert.id)}/status`, { status })
    applyReply(reply)
  } catch (e) {
    error.value = e.message
  } finally {
    busyId.value = ''
  }
}

async function acknowledge(alert) {
  if (busyId.value) return
  busyId.value = alert.id
  error.value = ''
  try {
    // 后端只在字段非 None 时写入，空值传 null 可避免追加空备注或把截止时间写成非法数字。
    const due = dueDraft.value ? new Date(dueDraft.value).getTime() : null
    const reply = await api(`alerts/${encodeURIComponent(alert.id)}/acknowledge`, {
      note: noteDraft.value.trim() || null,
      owner: ownerDraft.value.trim() || null,
      due: Number.isFinite(due) ? due : null,
    })
    applyReply(reply)
    noteDraft.value = ''
    ownerDraft.value = ''
    dueDraft.value = ''
    openNote.value = ''
  } catch (e) {
    error.value = e.message
  } finally {
    busyId.value = ''
  }
}

async function addNote(alert) {
  if (busyId.value || !noteDraft.value.trim()) return
  busyId.value = alert.id
  error.value = ''
  try {
    const reply = await api(`alerts/${encodeURIComponent(alert.id)}/notes`, { note: noteDraft.value.trim() })
    applyReply(reply)
    noteDraft.value = ''
  } catch (e) {
    error.value = e.message
  } finally {
    busyId.value = ''
  }
}

function applyReply(reply) {
  // 告警变更接口返回单条更新后的告警，按 id 就地替换，避免整表重载丢失筛选状态。
  if (!reply || !reply.id) return
  const index = alerts.value.findIndex(item => item.id === reply.id)
  if (index >= 0) alerts.value.splice(index, 1, reply)
  else alerts.value.unshift(reply)
  emit('changed')
}

function lifecycle(item) {
  return LIFECYCLE[item.status] || LIFECYCLE.new
}

function level(item) {
  return LEVEL[item.level] || LEVEL.info
}

function onKey(event) {
  if (event.key === 'Escape') emit('close')
}
</script>

<template>
  <Transition name="notify-slide">
    <aside v-if="open" class="notifycenter" role="dialog" aria-label="通知中心" @keydown="onKey">
      <header class="notifyhead">
        <div>
          <h2>通知中心</h2>
          <p>{{ unread }} 条未读 · {{ pendingAlerts }} 条待处理告警</p>
        </div>
        <button class="iconbutton" type="button" aria-label="关闭通知中心" @click="emit('close')">
          <UiIcon name="close" :size="16"/>
        </button>
      </header>

      <div class="notifytabs" role="group" aria-label="通知分类">
        <button type="button" :class="{ selected: tab === 'all' }" @click="tab = 'all'">全部</button>
        <button type="button" :class="{ selected: tab === 'new' }" @click="tab = 'new'">新告警</button>
        <button type="button" :class="{ selected: tab === 'processing' }" @click="tab = 'processing'">处理中</button>
        <button type="button" :class="{ selected: tab === 'resolved' }" @click="tab = 'resolved'">已恢复</button>
      </div>

      <p v-if="error" class="notifyerror" role="alert">{{ error }}</p>
      <p v-if="loading" class="blank">正在加载通知…</p>

      <section class="notifyblock" aria-label="系统通知">
        <div class="notifyblockhead">
          <h3>系统通知</h3>
          <button v-if="unread" class="link" type="button" @click="markAllRead">全部标记已读</button>
        </div>
        <ul v-if="notifications.length" class="notifylist">
          <li v-for="item in notifications" :key="item.id" class="notifyitem" :class="{ unread: !item.read }">
            <span class="notifyicon" :class="`tone-${level(item).tone}`">
              <UiIcon :name="TYPE_ICON[item.type] || 'info'" :size="15"/>
            </span>
            <div class="notifybody">
              <strong>{{ item.title }}</strong>
              <span>{{ item.message }}</span>
              <small>{{ stamp(item.at) }}</small>
            </div>
            <button
              v-if="!item.read"
              class="m-button small"
              type="button"
              :aria-label="`将通知“${item.title}”标记为已读`"
              @click="markRead(item)"
            >
              已读
            </button>
          </li>
        </ul>
        <p v-else-if="!loading" class="blank">暂无系统通知</p>
      </section>

      <section class="notifyblock" aria-label="告警处理">
        <div class="notifyblockhead">
          <h3>告警处理</h3>
          <span class="count">{{ filteredAlerts.length }} 条</span>
        </div>
        <ul v-if="filteredAlerts.length" class="notifylist">
          <li v-for="item in filteredAlerts" :key="item.id" class="notifyitem alertitem">
            <span class="notifyicon" :class="`tone-${level(item).tone}`">
              <UiIcon name="bell" :size="15"/>
            </span>
            <div class="notifybody">
              <strong>{{ item.source || '系统告警' }}</strong>
              <span>{{ item.message }}</span>
              <small>
                {{ stamp(item.createdAt || item.at) }}
                <template v-if="item.owner"> · 负责人 {{ item.owner }}</template>
                <template v-if="item.due"> · 截止 {{ stamp(item.due) }}</template>
              </small>
              <span class="lifecycle" :class="`tone-${lifecycle(item).tone}`">{{ lifecycle(item).label }}</span>
              <ul v-if="item.notes && item.notes.length" class="notelogs">
                <li v-for="(note, index) in item.notes" :key="index">
                  {{ typeof note === 'string' ? note : note.note }}
                  <small v-if="typeof note !== 'string' && note.at"> · {{ stamp(note.at) }}</small>
                </li>
              </ul>
            </div>
            <div class="notifyactions">
              <button
                v-if="item.status === 'new'"
                class="m-button small primary"
                type="button"
                :disabled="busyId === item.id"
                @click="acknowledge(item)"
              >
                确认
              </button>
              <button
                v-if="item.status === 'acknowledged' || item.status === 'processing'"
                class="m-button small"
                type="button"
                :disabled="busyId === item.id"
                @click="changeStatus(item, 'processing')"
              >
                处理中
              </button>
              <button
                v-if="item.status !== 'resolved' && item.status !== 'ignored'"
                class="m-button small"
                type="button"
                :disabled="busyId === item.id"
                @click="changeStatus(item, 'resolved')"
              >
                恢复
              </button>
              <button
                v-if="item.status !== 'resolved' && item.status !== 'ignored'"
                class="m-button small danger"
                type="button"
                :disabled="busyId === item.id"
                @click="changeStatus(item, 'ignored')"
              >
                忽略
              </button>
              <button
                class="link"
                type="button"
                :aria-expanded="openNote === item.id"
                @click="openNote = openNote === item.id ? '' : item.id"
              >
                备注
              </button>
            </div>
            <div v-if="openNote === item.id" class="notefields">
              <label>负责人<input v-model="ownerDraft" placeholder="值班人" autocomplete="off"/></label>
              <label>截止时间<input v-model="dueDraft" type="datetime-local" autocomplete="off"/></label>
              <label class="notewide">处理备注<input v-model="noteDraft" placeholder="记录处理过程" autocomplete="off"/></label>
              <button class="m-button small primary" type="button" :disabled="busyId === item.id" @click="addNote(item)">保存备注</button>
            </div>
          </li>
        </ul>
        <p v-else-if="!loading" class="blank">当前筛选下没有告警</p>
      </section>
    </aside>
  </Transition>
</template>

<style scoped>
.notifycenter {
  position: fixed;
  top: 0;
  right: 0;
  z-index: 40;
  display: grid;
  align-content: start;
  gap: 12px;
  width: min(420px, 100vw);
  max-height: 100vh;
  padding: 16px;
  overflow-y: auto;
  border-left: 1px solid var(--app-border);
  background: var(--app-surface);
  box-shadow: var(--shadow-lg);
}
.notifyhead {
  display: flex;
  align-items: start;
  justify-content: space-between;
  gap: 10px;
}
.notifyhead h2 { margin: 0; font-size: var(--font-md); }
.notifyhead p { margin: 3px 0 0; color: var(--app-meta); font-size: 12px; }
.notifytabs {
  display: flex;
  gap: 6px;
}
.notifytabs button {
  min-height: 38px;
  padding: 6px 12px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-pill);
  background: var(--app-surface);
  color: var(--app-muted);
  font-size: 12px;
  cursor: pointer;
}
.notifytabs button.selected {
  border-color: var(--app-accent);
  background: var(--app-accent-soft);
  color: var(--app-accent);
  font-weight: 650;
}
.notifyerror {
  margin: 0;
  padding: 8px 10px;
  border: 1px solid var(--danger-border);
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 12px;
}
.notifyblock {
  display: grid;
  gap: 8px;
}
.notifyblockhead {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.notifyblockhead h3 { margin: 0; font-size: 13px; color: var(--app-muted); }
.notifyblockhead .count { font-size: 12px; color: var(--app-meta); }
.notifylist {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.notifyitem {
  display: grid;
  grid-template-columns: 26px minmax(0, 1fr) auto;
  gap: 8px;
  align-items: start;
  padding: 10px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-md);
  background: var(--app-surface);
  transition: background-color 200ms ease, border-color 200ms ease;
}
.notifyitem.unread {
  border-color: var(--app-accent-border, var(--app-border));
  background: var(--app-accent-soft);
}
.notifyitem.alertitem { grid-template-columns: 26px minmax(0, 1fr); }
.notifyitem.alertitem .notifyactions { grid-column: 2 / -1; }
.notifyicon {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  background: var(--status-unknown-soft);
  color: var(--status-unknown);
}
.notifyicon.tone-bad { background: var(--danger-soft); color: var(--danger); }
.notifyicon.tone-amber { background: var(--warning-soft); color: var(--warning); }
.notifyicon.tone-info { background: var(--status-info-soft); color: var(--status-info); }
.notifyicon.tone-good { background: var(--success-soft); color: var(--success); }
.notifybody {
  display: grid;
  gap: 3px;
  min-width: 0;
}
.notifybody strong { font-size: 13px; overflow-wrap: anywhere; }
.notifybody span { font-size: 12px; color: var(--app-muted); overflow-wrap: anywhere; }
.notifybody small { font-size: 11px; color: var(--app-meta); }
.lifecycle {
  justify-self: start;
  margin-top: 4px;
  padding: 2px 8px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-pill);
  background: var(--status-unknown-soft);
  color: var(--status-unknown);
  font-size: 11px;
  transition: background-color 220ms ease, color 220ms ease, border-color 220ms ease;
}
.lifecycle.tone-bad { background: var(--danger-soft); color: var(--danger); border-color: var(--danger-border); }
.lifecycle.tone-amber { background: var(--warning-soft); color: var(--warning); border-color: var(--warning-border); }
.lifecycle.tone-info { background: var(--status-info-soft); color: var(--status-info); border-color: var(--status-info-border); }
.lifecycle.tone-good { background: var(--success-soft); color: var(--success); border-color: var(--success-border); }
.notelogs {
  display: grid;
  gap: 2px;
  margin: 4px 0 0;
  padding: 0;
  list-style: none;
}
.notelogs li {
  font-size: 11px;
  color: var(--app-meta);
  padding-left: 8px;
  border-left: 2px solid var(--app-border);
}
.notifyactions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.notefields {
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.notefields label {
  display: grid;
  gap: 4px;
  font-size: 11px;
  color: var(--app-muted);
}
.notefields input {
  min-height: 40px;
  padding: 8px 10px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-sm);
  background: var(--app-surface);
  font: inherit;
}
.notefields input:focus-visible {
  outline: none;
  border-color: var(--app-accent);
  box-shadow: var(--focus-ring);
}
.notewide { grid-column: 1 / -1; }
.blank { margin: 0; padding: 14px 0; color: var(--app-meta); font-size: 12px; }
.notify-slide-enter-active, .notify-slide-leave-active {
  transition: opacity 200ms ease, transform 200ms ease;
}
.notify-slide-enter-from, .notify-slide-leave-to {
  opacity: 0;
  transform: translateX(12px);
}
@media (prefers-reduced-motion: reduce) {
  .notify-slide-enter-active, .notify-slide-leave-active { transition: none; }
  .notify-slide-enter-from, .notify-slide-leave-to { transform: none; }
  .notifyitem, .lifecycle { transition: none; }
}
@media (max-width: 520px) {
  .notefields { grid-template-columns: 1fr; }
}
</style>
