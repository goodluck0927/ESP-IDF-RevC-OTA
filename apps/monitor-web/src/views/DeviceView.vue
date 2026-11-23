<script setup>
import { computed, onMounted, reactive, ref } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import DevvizNodeTable from '../components/monitor/devviz-node-table.vue'
import { busyKeyFor, createBusyTracker, createMessageStore } from '../operation-busy.js'
import { api } from '../stores/session'
import { can } from '../permissions'
import { session } from '../stores/session'
import { roleName } from '../format'

const props = defineProps({
  data: { type: Object, required: true },
  nodes: { type: Array, required: true },
  connected: { type: Boolean, default: false },
  stale: { type: Boolean, default: false },
})
const emit = defineEmits(['updated', 'notice', 'inspect'])

const draft = reactive({
  role: '',
  name: '',
  protocol: 'revc-single-topic-v1',
  host: '127.0.0.1',
  port: 1883,
  channel: '',
  device_id: '',
  client_id: '',
  board_mac: '',
  username: '',
  password: '',
  gpio: 0,
  active_low: true,
  region: '',
  locX: '',
  locY: '',
})

// 第十六轮：进行中的操作按 key 追踪，不同语义、不同设备互不阻塞；
// 提示信息按来源分槽存放，不同操作的结果提示不会互相覆盖。
const busyKeys = ref([])
const busyTracker = createBusyTracker(keys => { busyKeys.value = keys })
const messages = ref([])
const messageStore = createMessageStore(list => { messages.value = list })
const latestMessage = computed(() => messages.value[messages.value.length - 1] || null)

// key 命名表：不同语义的操作必须使用不同的 key，否则会互相吞掉点击。
// 全局表单操作：add-device。
// 按设备细分：transfer:<role> / remove:<role>。
const ADD_KEY = busyKeyFor('add-device')

const users = ref([])
const owners = computed(() => users.value.map(user => ({ id: user.id, name: user.displayName || user.name })))
// 只有管理员能看到归属信息；子用户不显示他人账户名称。
const ownerNames = computed(() => can(session, 'user:read')
  ? Object.fromEntries(users.value.map(user => [user.id, user.displayName || user.name]))
  : null)
const canTransfer = computed(() => can(session, 'system:manage'))
const formOpen = ref(props.nodes.length === 0)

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

async function loadUsers() {
  if (!can(session, 'user:read')) return
  try {
    const reply = await api('users')
    users.value = reply.users || []
  } catch {
    users.value = []
  }
}

// 设备转移会改变可见性与控制权，必须二次确认后才提交，服务端再次校验权限。
async function transferOwner({ role, ownerUserId }) {
  const key = busyKeyFor('transfer', role)
  if (!beginOperation(key, '转移归属')) return
  const target = users.value.find(user => user.id === ownerUserId)
  const label = target ? (target.displayName || target.name) : '未归属'
  if (!window.confirm(`确定将设备「${role}」转移给「${label}」吗？转移后对方即可查看并控制该设备。`)) {
    endOperation(key)
    emit('updated', props.data)
    return
  }
  try {
    const reply = await api(`devices/${role}/owner`, { ownerUserId })
    const device = props.data.devices.find(item => item.role === role)
    if (device) device.ownerUserId = reply.ownerUserId || ''
    const text = `设备归属已更新为「${label}」`
    setMessage(key, 'notice', text)
    emit('notice', { message: text, tone: 'success' })
    emit('updated', props.data)
  } catch (e) {
    setMessage(key, 'error', e.message)
    emit('notice', { message: e.message, tone: 'error' })
  } finally {
    endOperation(key)
  }
}


async function addDevice() {
  const key = ADD_KEY
  if (!beginOperation(key, '登记设备')) return
  try {
    // 显式列出要提交的字段，避免把仅用于表单的 locX/locY 写进设备档案。
    const payload = {
      role: draft.role,
      name: draft.name || draft.role,
      protocol: draft.protocol,
      host: draft.host,
      port: Number(draft.port),
      channel: draft.channel,
      device_id: draft.device_id,
      client_id: draft.client_id,
      board_mac: draft.board_mac,
      username: draft.username,
      password: draft.password,
      gpio: Number(draft.gpio),
      active_low: draft.active_low,
    }
    // 区域用于地图分区，位置用 0-100 的百分比换算成归一化坐标。
    if (draft.region.trim()) payload.region = draft.region.trim()
    const x = Number(draft.locX)
    const y = Number(draft.locY)
    if (draft.locX !== '' && draft.locY !== '' && Number.isFinite(x) && Number.isFinite(y)) {
      payload.location = { x: Math.min(1, Math.max(0, x / 100)), y: Math.min(1, Math.max(0, y / 100)) }
    }
    const reply = await api('devices', payload)
    emit('updated', reply)
    const text = '设备已登记，等待本机控制台完成 MQTT 连接。'
    setMessage(key, 'notice', text)
    emit('notice', { message: text, tone: 'success' })
    draft.role = ''
    draft.name = ''
    draft.channel = ''
    draft.device_id = ''
    draft.client_id = ''
    draft.board_mac = ''
    draft.username = ''
    draft.password = ''
    draft.region = ''
    draft.locX = ''
    draft.locY = ''
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

async function removeDevice(device) {
  if (!device) return
  const key = busyKeyFor('remove', device.role)
  if (!beginOperation(key, '删除设备')) return
  const confirmed = window.confirm(`确定删除“${roleName(device)}”吗？相关自动规则会一并移除。`)
  if (!confirmed) {
    endOperation(key)
    return
  }
  try {
    const reply = await api(`devices/${device.role}`, undefined, 'DELETE')
    emit('updated', reply)
    const text = `已删除 ${roleName(device)}`
    setMessage(key, 'notice', text)
    emit('notice', { message: text, tone: 'success' })
  } catch (e) {
    setMessage(key, 'error', e.message)
    emit('notice', { message: e.message, tone: 'error' })
  } finally {
    endOperation(key)
  }
}

onMounted(loadUsers)
</script>

<template>
  <section class="panel deviceview">
    <div class="panelhead">
      <div>
        <h2>设备登记</h2>
        <p>{{ nodes.length }} 台设备与端点{{ stale ? ' · 上次快照' : '' }}</p>
      </div>
      <span class="pill" :class="{ good: nodes.length, bad: !nodes.length }">
        {{ nodes.length ? '可增删' : '暂无设备' }}
      </span>
    </div>

    <details class="device-form" :open="formOpen" @toggle="formOpen = $event.target.open">
      <summary>
        <span class="device-form-title">
          <UiIcon name="plus" :size="15"/>
          登记新设备
        </span>
        <small>填写后由本机控制台建立 MQTT 连接，可在下方列表随时删除</small>
      </summary>
      <form class="device-form-body" @submit.prevent="addDevice">
        <div class="device-form-fields">
          <label>设备 ID<input v-model.trim="draft.role" autocomplete="off" placeholder="pump1" required/></label>
          <label>显示名称<input v-model.trim="draft.name" autocomplete="off" placeholder="水泵 1"/></label>
          <label>MQTT 地址<input v-model.trim="draft.host" autocomplete="off" required/></label>
          <label>端口<input v-model.number="draft.port" type="number" min="1" max="65535" required/></label>
          <label>专属通道<input v-model.trim="draft.channel" autocomplete="off" placeholder="site/pump1/status" required/></label>
          <label>设备标识<input v-model.trim="draft.device_id" autocomplete="off" required/></label>
          <label>客户端 ID<input v-model.trim="draft.client_id" autocomplete="off" required/></label>
          <label>板卡 MAC<input v-model.trim="draft.board_mac" autocomplete="off" required/></label>
          <label>用户名<input v-model.trim="draft.username" autocomplete="off" required/></label>
          <label>MQTT 密码<input v-model.trim="draft.password" type="password" autocomplete="new-password" required/></label>
          <label>GPIO<input v-model.number="draft.gpio" type="number" min="0" max="40" required/></label>
          <label>低电平有效<input v-model="draft.active_low" type="checkbox"/></label>
          <label>区域<input v-model.trim="draft.region" autocomplete="off" placeholder="例如 温室 A"/></label>
          <label>位置 X %<input v-model.number="draft.locX" type="number" min="0" max="100" step="1" placeholder="0-100"/></label>
          <label>位置 Y %<input v-model.number="draft.locY" type="number" min="0" max="100" step="1" placeholder="0-100"/></label>
        </div>
        <div class="device-form-actions">
          <p>设备 ID 一经登记不可修改；需要更换时先删除再重新登记。</p>
          <button class="m-button primary" type="submit" :disabled="isBusy(ADD_KEY)">
            <UiIcon name="plus" :size="14"/>
            {{ isBusy(ADD_KEY) ? '登记中…' : '添加设备' }}
          </button>
        </div>
      </form>
    </details>

    <p v-if="latestMessage" class="device-feedback" :class="{ bad: latestMessage.kind === 'error' }" role="status">
      {{ latestMessage.text }}
    </p>

    <DevvizNodeTable
      v-if="nodes.length"
      :nodes="nodes"
      :data="data"
      :now="data.now"
      :connected="connected"
      :stale="stale"
      :busy-keys="busyKeys"
      :owner-names="ownerNames"
      :owners="owners"
      :can-transfer="canTransfer"
      manageable
      @remove="removeDevice"
      @transfer="transferOwner"
      @inspect="(id, trigger) => emit('inspect', id, trigger)"
    />

    <div v-if="!nodes.length" class="empty-state">
      <UiIcon name="search" :size="25"/>
      <strong>尚未登记任何设备</strong>
      <span>展开上方「登记新设备」填写 MQTT 参数，登记后即可控制继电器。</span>
    </div>
  </section>
</template>

<style scoped>
.device-form {
  margin: 0 18px 14px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-sm);
  background: var(--app-surface-2);
}
.device-form > summary {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  min-height: 44px;
  padding: 10px 14px;
  cursor: pointer;
  list-style: none;
}
.device-form > summary::-webkit-details-marker { display: none; }
.device-form > summary:focus-visible {
  outline: 2px solid var(--app-accent);
  outline-offset: -2px;
}
.device-form-title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  font-weight: 700;
}
.device-form > summary small { color: var(--app-muted); font-size: 12px; }
.device-form-body {
  display: grid;
  gap: 14px;
  padding: 4px 14px 14px;
}
.device-form-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 10px 12px;
}
.device-form label {
  display: grid;
  gap: 5px;
  font-size: 12px;
  color: var(--app-muted);
}
.device-form input {
  min-height: 44px;
  padding: 8px 10px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-sm);
  background: var(--app-surface);
  font: inherit;
  width: 100%;
}
.device-form input:focus-visible {
  outline: none;
  border-color: var(--app-accent);
  box-shadow: var(--focus-ring);
}
.device-form input[type='checkbox'] {
  min-height: 44px;
  width: auto;
  justify-self: start;
}
.device-form-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
}
.device-form-actions p {
  margin: 0;
  color: var(--app-muted);
  font-size: 12px;
}
.device-form-actions .m-button { min-height: 44px; padding-inline: 18px; }
.device-feedback {
  margin: 0 18px 10px;
  padding: 8px 10px;
  border: 1px solid var(--success-border);
  border-radius: var(--radius-sm);
  background: var(--success-soft);
  color: var(--success);
  font-size: 12px;
}
.device-feedback.bad {
  border-color: var(--danger-border);
  background: var(--danger-soft);
  color: var(--danger);
}
.empty-state {
  display: grid;
  justify-items: center;
  gap: 7px;
  padding: 28px 18px;
  color: var(--app-meta);
  text-align: center;
}
.empty-state strong { color: var(--app-text); }
.empty-state span { font-size: 12px; }
@media (max-width: 520px) {
  .device-form-fields { grid-template-columns: 1fr; }
  .device-form-actions { align-items: stretch; flex-direction: column; }
  .device-form-actions .m-button { width: 100%; }
}
</style>
