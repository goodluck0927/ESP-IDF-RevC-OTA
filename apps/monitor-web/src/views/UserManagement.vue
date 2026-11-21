<script setup>
import { liquidGlass as vLiquidGlass } from '../liquid-glass'
import '../styles/system.css'
import { computed, onMounted, ref } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import { api, session } from '../stores/session'
import { can, PERMISSION_LABELS, ROLE_LABELS } from '../permissions'
import { stamp } from '../format'

const users = ref([])
const roles = ref([])
const grants = ref([])
const deviceCounts = ref({})
const loading = ref(true)
const error = ref('')
const notice = ref('')
const saving = ref(false)

const draft = ref({
  name: '', displayName: '', role: 'sub_user', password: '', permissions: [],
})

const resetDraft = ref({ id: '', name: '', password: '' })
const deviceHandling = ref('unassign')
const transferTarget = ref('')

const canAssign = computed(() => session.role === 'admin')
const defaultGrants = computed(() => roles.value.find(role => role.id === 'sub_user')?.permissions || [])
const canSave = computed(() => can(session, draft.value.id ? 'user:update' : 'user:create'))

function selectGrants(all) {
  draft.value.permissions = all ? grants.value.map(item => item.id) : []
}

async function load() {
  loading.value = true
  error.value = ''
  try {
    const reply = await api('users')
    users.value = reply.users || []
    roles.value = reply.roles || []
    grants.value = reply.grants || []
    deviceCounts.value = reply.deviceCounts || {}
  } catch (e) {
    error.value = e.message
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
  error.value = ''
  notice.value = ''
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
    notice.value = draft.value.id ? '用户已更新' : '用户已创建'
    reset()
    await load()
  } catch (e) {
    error.value = e.message
  } finally {
    saving.value = false
  }
}

async function toggleActive(user) {
  if (!window.confirm(`确定${user.active === false ? '启用' : '停用'}用户「${user.name}」吗？`)) return
  try {
    await api(`users/${user.id}`, { active: user.active === false }, 'PATCH')
    await load()
  } catch (e) {
    error.value = e.message
  }
}

async function remove(user) {
  const count = deviceCounts.value[user.id] || 0
  const handling = count > 0 ? deviceHandling.value : 'unassign'
  const target = handling === 'transfer' ? users.value.find(item => item.id === transferTarget.value) : null
  if (count > 0 && handling === 'transfer' && !target) {
    error.value = '请选择接收设备的子用户。'
    return
  }
  const detail = count > 0
    ? `该用户拥有 ${count} 台设备，设备将${handling === 'transfer' ? `转移给「${target.displayName || target.name}」` : handling === 'delete' ? '一并删除' : '置为未归属'}。`
    : '该用户当前没有名下设备。'
  if (!window.confirm(`确定删除用户「${user.name}」吗？${detail}`)) return
  try {
    const body = count > 0 ? { deviceHandling: handling } : {}
    if (handling === 'transfer') body.transferTo = target.id
    await api(`users/${user.id}`, body, 'DELETE')
    notice.value = '用户已删除'
    await load()
  } catch (e) {
    error.value = e.message
  }
}

// 管理员重置口令后强制该账户下次登录修改，服务端会同时注销其旧会话。
async function resetPassword(user) {
  if (resetDraft.value.id !== user.id) {
    resetDraft.value = { id: user.id, name: user.name, password: '' }
    return
  }
  if (resetDraft.value.password.length < 8) {
    error.value = '新密码至少 8 位。'
    return
  }
  if (!window.confirm(`确定重置「${user.name}」的密码吗？该用户需在下次登录后立即修改密码。`)) return
  try {
    await api(`users/${user.id}/password`, { password: resetDraft.value.password })
    notice.value = `已重置「${user.name}」的密码，该账户旧会话已失效`
    resetDraft.value = { id: '', name: '', password: '' }
    await load()
  } catch (e) {
    error.value = e.message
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
    <p v-else-if="error" class="blank bad" role="alert">{{ error }}</p>
    <p v-else-if="!users.length" class="blank">尚未创建子用户。点击下方「创建用户」开始分配设备。</p>
    <p v-else-if="notice" class="blank good">{{ notice }}</p>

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
              <button v-if="user.manageable && can(session, 'user:update')" type="button" class="system-link" @click="toggleActive(user)">{{ user.active === false ? '启用' : '停用' }}</button>
              <button v-if="user.manageable && can(session, 'user:update')" type="button" class="system-link" @click="resetPassword(user)">重置密码</button>
              <button v-if="user.manageable && can(session, 'user:delete')" type="button" class="system-danger" @click="remove(user)">删除</button>
            </div>
            <div v-if="resetDraft.id === user.id" class="system-reset">
              <input v-model="resetDraft.password" type="password" autocomplete="new-password" placeholder="新密码，至少 8 位" />
              <button type="button" class="m-button small primary" @click="resetPassword(user)">确认重置</button>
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
