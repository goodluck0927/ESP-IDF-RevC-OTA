<script setup>
import { liquidGlass as vLiquidGlass } from '../liquid-glass'
import '../styles/system.css'
import { computed, onMounted, ref } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import { busyKeyFor, createBusyTracker, createMessageStore } from '../operation-busy.js'
import { api, session } from '../stores/session'
import { can, PERMISSION_LABELS, ROLE_LABELS } from '../permissions'
import { stamp } from '../format'

const users = ref([])
const roles = ref([])
const grants = ref([])
const deviceCounts = ref({})
const loading = ref(true)
const saving = ref(false)

// 第十三轮：破坏性操作按 key 登记在飞状态，不同语义、不同用户互不阻塞；
// 提示按来源分槽存放，不同操作的结果提示不会互相覆盖。
const busyKeys = ref([])
const busyTracker = createBusyTracker(keys => { busyKeys.value = keys })
const messages = ref([])
const messageStore = createMessageStore(list => { messages.value = list })

// key 命名表：不同语义的操作必须使用不同的 key，否则会互相吞掉点击。
// 表单保存：save-user。
// 按用户细分：toggle-active:<id> / remove-user:<id> / reset-password:<id>。
const LOAD_KEY = 'load'
const SAVE_KEY = busyKeyFor('save-user')

// 展示策略：操作结果优先，加载失败单独占一行。
// 删除成功后紧随其后的刷新失败写进自己的提示位，不会盖掉「用户已删除」。
const latestMessage = computed(() => {
  const rows = messages.value.filter(row => row.source !== LOAD_KEY)
  return rows.length ? rows[rows.length - 1] : null
})
const loadMessage = computed(() => messages.value.find(row => row.source === LOAD_KEY) || null)

const draft = ref({
  name: '', displayName: '', role: 'sub_user', password: '', permissions: [],
})

const resetDraft = ref({ id: '', name: '', password: '' })
const deviceHandling = ref('unassign')
const transferTarget = ref('')

const canAssign = computed(() => session.role === 'admin')
const defaultGrants = computed(() => roles.value.find(role => role.id === 'sub_user')?.permissions || [])
const canSave = computed(() => can(session, draft.value.id ? 'user:update' : 'user:create'))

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

// 按钮进行中文案：只有正在跑的那一个按钮切换文案，同一行的其它按钮不受影响。
function toggleActiveText(user) {
  if (!isBusy(busyKeyFor('toggle-active', user.id))) return user.active === false ? '启用' : '停用'
  return user.active === false ? '启用中…' : '停用中…'
}

function removeText(user) {
  return isBusy(busyKeyFor('remove-user', user.id)) ? '删除中…' : '删除'
}

function resetPasswordText(user) {
  return isBusy(busyKeyFor('reset-password', user.id)) ? '重置中…' : '重置密码'
}

function selectGrants(all) {
  draft.value.permissions = all ? grants.value.map(item => item.id) : []
}

async function load() {
  loading.value = true
  clearMessage(LOAD_KEY)
  try {
    const reply = await api('users')
    users.value = reply.users || []
    roles.value = reply.roles || []
    grants.value = reply.grants || []
    deviceCounts.value = reply.deviceCounts || {}
  } catch (e) {
    setMessage(LOAD_KEY, 'error', e.message)
  } finally {
    loading.value = false
  }
}

function reset() {
  draft.value = { name: '', displayName: '', role: 'sub_user', password: '', permissions: [] }
}

function edit(user) {
  draft.value = {
    id: user.id, name: user.name, displayName: user.displayName || user.name,
    role: user.role, password: '', permissions: grants.value.map(item => item.id).filter(id => user.permissions?.includes(id)),
  }
}

async function save() {
  if (saving.value) return
  saving.value = true
  clearMessage(SAVE_KEY)
  try {
    const payload = {
      name: draft.value.name,
      displayName: draft.value.displayName || draft.value.name,
    }
    if (canAssign.value || !draft.value.id) payload.role = draft.value.role
    if (canAssign.value) payload.permissions = draft.value.role === 'sub_user' ? draft.value.permissions : []
    if (draft.value.password) payload.password = draft.value.password
    if (draft.value.id) await api(`users/${draft.value.id}`, payload, 'PATCH')
    else await api('users', payload)
    setMessage(SAVE_KEY, 'notice', draft.value.id ? '用户已更新' : '用户已创建')
    reset()
    await load()
  } catch (e) {
    setMessage(SAVE_KEY, 'error', e.message)
  } finally {
    saving.value = false
  }
}

// 停用/启用：按"停用中…/启用中…"按钮文案反馈，同一用户的重复点击会被拦下。
async function toggleActive(user) {
  const key = busyKeyFor('toggle-active', user.id)
  if (!beginOperation(key, user.active === false ? '启用用户' : '停用用户')) return
  if (!window.confirm(`确定${user.active === false ? '启用' : '停用'}用户「${user.name}」吗？`)) {
    endOperation(key)
    return
  }
  try {
    await api(`users/${user.id}`, { active: user.active === false }, 'PATCH')
    setMessage(key, 'notice', `用户「${user.name}」已${user.active === false ? '启用' : '停用'}。`)
    await load()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

// 删除用户：确认弹窗与设备处理方式（移交 / 一并删除 / 解除归属）语义不变，
// 只多一层"进行中"保护，避免重复提交出第二次删除。
async function remove(user) {
  const key = busyKeyFor('remove-user', user.id)
  const count = deviceCounts.value[user.id] || 0
  const handling = count > 0 ? deviceHandling.value : 'unassign'
  const target = handling === 'transfer' ? users.value.find(item => item.id === transferTarget.value) : null
  if (count > 0 && handling === 'transfer' && !target) {
    setMessage(key, 'error', '请选择接收设备的子用户。')
    return
  }
  const detail = count > 0
    ? `该用户拥有 ${count} 台设备，设备将${handling === 'transfer' ? `转移给「${target.displayName || target.name}」` : handling === 'delete' ? '一并删除' : '置为未归属'}。`
    : '该用户当前没有名下设备。'
  if (!beginOperation(key, '删除用户')) return
  if (!window.confirm(`确定删除用户「${user.name}」吗？${detail}`)) {
    endOperation(key)
    return
  }
  try {
    const body = count > 0 ? { deviceHandling: handling } : {}
    if (handling === 'transfer') body.transferTo = target.id
    await api(`users/${user.id}`, body, 'DELETE')
    // 删除结果先落位，随后的刷新失败写进自己的提示位，不会盖掉这条结果。
    setMessage(key, 'notice', '用户已删除')
    await load()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

// 管理员重置口令后强制该账户下次登录修改，服务端会同时注销其旧会话。
// 行内"重置密码"与"确认重置"两个入口共用同一个 key，任何一个都不会重复提交。
async function resetPassword(user) {
  if (resetDraft.value.id !== user.id) {
    resetDraft.value = { id: user.id, name: user.name, password: '' }
    return
  }
  const key = busyKeyFor('reset-password', user.id)
  if (!beginOperation(key, '重置密码')) return
  try {
    if (resetDraft.value.password.length < 8) {
      setMessage(key, 'error', '新密码至少 8 位。')
      return
    }
    if (!window.confirm(`确定重置「${user.name}」的密码吗？该用户需在下次登录后立即修改密码。`)) return
    await api(`users/${user.id}/password`, { password: resetDraft.value.password })
    setMessage(key, 'notice', `已重置「${user.name}」的密码，该账户旧会话已失效`)
    resetDraft.value = { id: '', name: '', password: '' }
    await load()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

onMounted(load)
</script>

<template>
  <section class="panel user-management">
    <div class="panelhead">
      <div>
        <h2>用户管理</h2>
        <p>{{ users.length }} 个子用户 · {{ Object.keys(deviceCounts).length }} 个归属分组</p>
      </div>
      <span class="pill good">服务端权限</span>
    </div>

    <p v-if="loading" class="blank" role="status">正在加载用户…</p>
    <p v-else-if="latestMessage" class="blank" :class="latestMessage.kind === 'error' ? 'bad' : 'good'">{{ latestMessage.text }}</p>
    <p v-else-if="!users.length" class="blank">尚未创建子用户。点击下方「创建用户」开始分配设备。</p>
    <p v-if="loadMessage" class="blank bad" role="alert">{{ loadMessage.text }}</p>

    <div v-if="users.length" class="user-table-wrap">
    <table class="system-table">
      <thead>
        <tr>
          <th>用户名</th>
          <th>显示名称</th>
          <th>角色</th>
          <th>状态</th>
          <th>设备数</th>
          <th>最近登录</th>
          <th>权限</th>
          <th>操作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="user in users" :key="user.id">
          <td>{{ user.name }}</td>
          <td>{{ user.displayName || user.name }}</td>
          <td>{{ ROLE_LABELS[user.role] || user.role }}</td>
          <td><span class="pill" :class="user.active === false ? 'bad' : 'good'">{{ user.active === false ? '已停用' : '正常' }}</span></td>
          <td>{{ deviceCounts[user.id] || 0 }}</td>
          <td>{{ user.lastLoginAt ? stamp(user.lastLoginAt) : '从未登录' }}</td>
          <td>{{ (user.permissions || []).map(p => PERMISSION_LABELS[p] || p).join('、') || '—' }}</td>
          <td>
            <div class="system-row-actions">
              <button v-if="user.manageable && can(session, 'user:update')" type="button" class="system-link" @click="edit(user)">编辑</button>
              <button v-if="user.manageable && can(session, 'user:update')" type="button" class="system-link" :disabled="isBusy(busyKeyFor('toggle-active', user.id))" @click="toggleActive(user)">{{ toggleActiveText(user) }}</button>
              <button v-if="user.manageable && can(session, 'user:update')" type="button" class="system-link" :disabled="isBusy(busyKeyFor('reset-password', user.id))" @click="resetPassword(user)">{{ resetPasswordText(user) }}</button>
              <button v-if="user.manageable && can(session, 'user:delete')" type="button" class="system-danger" :disabled="isBusy(busyKeyFor('remove-user', user.id))" @click="remove(user)">{{ removeText(user) }}</button>
            </div>
            <div v-if="resetDraft.id === user.id" class="system-reset">
              <input v-model="resetDraft.password" type="password" autocomplete="new-password" placeholder="新密码，至少 8 位" />
              <button type="button" class="m-button small primary" :disabled="isBusy(busyKeyFor('reset-password', user.id))" @click="resetPassword(user)">{{ isBusy(busyKeyFor('reset-password', user.id)) ? '重置中…' : '确认重置' }}</button>
              <button type="button" class="m-button small" @click="resetDraft = { id: '', name: '', password: '' }">取消</button>
            </div>
          </td>
        </tr>
      </tbody>
    </table>
    </div>

    <form v-if="draft.id || can(session, 'user:create')" class="system-form user-form" @submit.prevent="save">
      <h4>{{ draft.id ? '编辑用户' : '创建用户' }}</h4>
      <label class="system-field">
        <span>用户名</span>
        <input v-model.trim="draft.name" autocomplete="off" placeholder="3-32 位字母、数字、下划线或连字符" required />
      </label>
      <label class="system-field">
        <span>显示名称</span>
        <input v-model.trim="draft.displayName" autocomplete="off" placeholder="例如：温室一号值班员" />
      </label>
      <label v-if="canAssign" class="system-field">
        <span>角色</span>
        <select v-model="draft.role">
          <option v-for="role in roles.filter(r => r.id !== 'admin')" :key="role.id" :value="role.id">{{ role.label || role.id }}</option>
        </select>
      </label>
      <label class="system-field">
        <span>{{ draft.id ? '重置密码（留空表示不修改）' : '初始密码' }}</span>
        <input v-model="draft.password" type="password" autocomplete="new-password" placeholder="至少 8 位" :required="!draft.id" />
      </label>
      <fieldset v-if="canAssign && draft.role === 'sub_user'" class="grant-panel">
        <legend>下发权限</legend>
        <div v-liquid-glass class="grant-toolbar glass-local-scene">
          <span class="glass-material" aria-hidden="true"></span>
          <span>已选 {{ draft.permissions.length }} / {{ grants.length }} 项</span>
          <button type="button" class="m-button small" :disabled="!grants.length || draft.permissions.length === grants.length" @click="selectGrants(true)">全选</button>
          <button type="button" class="m-button small" :disabled="!draft.permissions.length" @click="selectGrants(false)">清空</button>
        </div>
        <p class="system-hint">默认权限：{{ defaultGrants.map(id => PERMISSION_LABELS[id]).join('、') }}。OTA 升级仅管理员可用。</p>
        <div class="system-perms">
        <label v-for="grant in grants" :key="grant.id" class="system-perm">
          <span class="perm-check">
            <input type="checkbox" :value="grant.id" v-model="draft.permissions" />
            <i aria-hidden="true"></i>
          </span>
          <span>{{ grant.label || grant.id }}</span>
        </label>
        </div>
      </fieldset>
      <div class="system-form-actions">
        <button type="submit" class="m-button primary" :disabled="saving || !canSave">
          {{ saving ? '保存中…' : draft.id ? '保存修改' : '创建用户' }}
        </button>
        <button type="button" class="m-button" @click="reset">重置</button>
      </div>
    </form>

    <div v-if="can(session, 'user:delete') && can(session, 'system:manage')" class="system-form user-form user-handling">
      <h4>删除用户时的设备处理方式</h4>
      <label class="system-field">
        <span>默认策略</span>
        <select v-model="deviceHandling">
          <option value="unassign">置为未归属（保留设备档案）</option>
          <option value="transfer">转移给其他子用户</option>
          <option value="delete">一并删除该用户的设备</option>
        </select>
      </label>
      <label v-if="deviceHandling === 'transfer'" class="system-field">
        <span>接收用户</span>
        <select v-model="transferTarget">
          <option value="">请选择</option>
          <option v-for="user in users" :key="user.id" :value="user.id">{{ user.displayName || user.name }}</option>
        </select>
      </label>
      <p class="system-hint">删除用户会保留审计记录，其创建的规则与场景将自动停用。</p>
    </div>
  </section>
</template>
