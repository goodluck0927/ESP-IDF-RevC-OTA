<script setup>
import WorkspaceFrame from '../components/ui/WorkspaceFrame.vue'
import WorkspaceTabs from '../components/ui/WorkspaceTabs.vue'
import { liquidGlass as vLiquidGlass } from '../liquid-glass'
import '../styles/system.css'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import { busyKeyFor, createBusyTracker, createMessageStore } from '../operation-busy.js'
import { api, session } from '../stores/session'
import { can, PERMISSION_LABELS, ROLE_LABELS } from '../permissions'

const users = ref([])
const props = defineProps({
  tab: { type: String, default: '' },
})
const roles = ref([])
const grants = ref([])
const deviceCounts = ref({})
const loading = ref(true)
const loaded = ref(false)
let loadVersion = 0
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

const resetDraft = ref({ id: '', password: '' })
const deviceHandling = ref('unassign')
const transferTarget = ref('')

const tab = ref('directory')
const tabs = [
  { id: 'directory', name: '用户目录', icon: 'grid' },
  { id: 'ownership', name: '设备归属', icon: 'nodes' },
]
watch(() => props.tab, nextTab => {
  if (tabs.some(item => item.id === nextTab)) tab.value = nextTab
}, { immediate: true })
const canSetHandling = computed(() => can(session, 'user:delete') && can(session, 'system:manage'))
const activeTab = computed(() => canSetHandling.value ? tab.value : 'directory')
const handlingLabels = { unassign: '置为未归属', transfer: '转移给其他账户', delete: '一并删除设备' }

const query = ref('')
const roleFilter = ref('')
const statusFilter = ref('')
const openUserId = ref('')
const searchInput = ref(null)
const directoryList = ref(null)
const createButton = ref(null)
const editorOpen = ref(false)
const nameInput = ref(null)
const resetInput = ref([])
const loginDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

const enabledCount = computed(() => users.value.filter(user => user.active !== false).length)
const ownedDeviceCount = computed(() => users.value.reduce((sum, user) => sum + (deviceCounts.value[user.id] || 0), 0))
const filterRoles = computed(() => {
  const options = new Map(roles.value.map(role => [role.id, role.label || ROLE_LABELS[role.id] || role.id]))
  for (const user of users.value) {
    if (!options.has(user.role)) options.set(user.role, roleName(user))
  }
  return [...options].map(([id, label]) => ({ id, label }))
})
const hasFilters = computed(() => Boolean(query.value.trim() || roleFilter.value || statusFilter.value))
const visibleUsers = computed(() => {
  const term = query.value.trim().toLowerCase()
  return users.value.filter(user => {
    if (roleFilter.value && user.role !== roleFilter.value) return false
    if (statusFilter.value && (user.active === false ? 'disabled' : 'enabled') !== statusFilter.value) return false
    return !term || [user.name, user.displayName].some(value => String(value || '').toLowerCase().includes(term))
  })
})

const canAssign = computed(() => session.role === 'admin')
const defaultGrants = computed(() => roles.value.find(role => role.id === 'sub_user')?.permissions || [])
const canSave = computed(() => can(session, draft.value.id ? 'user:update' : 'user:create'))

function roleName(user) {
  return user.roleLabel || ROLE_LABELS[user.role] || user.role
}

function lastLogin(user) {
  const value = new Date(user.lastLoginAt)
  return user.lastLoginAt && !Number.isNaN(value.valueOf()) ? loginDate.format(value) : '从未登录'
}

function clearFilters() {
  query.value = ''
  roleFilter.value = ''
  statusFilter.value = ''
  searchInput.value?.focus()
}

function selectTab(nextTab) {
  if (tab.value === nextTab) return
  tab.value = nextTab
  draft.value.password = ''
  resetDraft.value = { id: '', password: '' }
}

function toggleDetails(user) {
  openUserId.value = openUserId.value === user.id ? '' : user.id
  resetDraft.value = { id: '', password: '' }
}

function restoreDirectoryFocus(userId = '') {
  const buttons = directoryList.value?.querySelectorAll('[data-user-id]') || []
  const row = Array.from(buttons).find(button => button.dataset.userId === String(userId))
  const target = row || (!userId && createButton.value) || searchInput.value
  target?.focus()
}

async function cancelPassword() {
  const userId = resetDraft.value.id
  resetDraft.value = { id: '', password: '' }
  await nextTick()
  restoreDirectoryFocus(userId)
}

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
  const version = ++loadVersion
  loading.value = true
  clearMessage(LOAD_KEY)
  try {
    const reply = await api('users')
    if (version !== loadVersion) return
    users.value = reply.users || []
    roles.value = reply.roles || []
    grants.value = reply.grants || []
    deviceCounts.value = reply.deviceCounts || {}
    loaded.value = true
  } catch (e) {
    if (version === loadVersion) setMessage(LOAD_KEY, 'error', e.message)
  } finally {
    if (version === loadVersion) loading.value = false
  }
}

function reset() {
  draft.value = { name: '', displayName: '', role: 'sub_user', password: '', permissions: [] }
}

async function createUser() {
  if (saving.value) return
  reset()
  editorOpen.value = true
  await nextTick()
  nameInput.value?.focus()
}

async function closeEditor() {
  const userId = draft.value.id
  editorOpen.value = false
  reset()
  await nextTick()
  restoreDirectoryFocus(userId)
}

async function edit(user) {
  if (saving.value) return
  draft.value = {
    id: user.id, name: user.name, displayName: user.displayName || user.name,
    role: user.role, password: '', permissions: grants.value.map(item => item.id).filter(id => user.permissions?.includes(id)),
  }
  editorOpen.value = true
  await nextTick()
  nameInput.value?.focus()
}

async function save() {
  if (saving.value || !canSave.value) return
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
    await load()
  } catch (e) {
    setMessage(SAVE_KEY, 'error', e.message)
    return
  } finally {
    saving.value = false
  }
  await closeEditor()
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
    if (document.activeElement === document.body) restoreDirectoryFocus(user.id)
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
  const handling = count > 0 && canSetHandling.value ? deviceHandling.value : 'unassign'
  const target = handling === 'transfer' ? users.value.find(item => item.id === transferTarget.value) : null
  if (handling === 'transfer' && (!target || target.id === user.id)) {
    setMessage(key, 'error', '请选择与待删除账户不同的设备接收账户。')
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
    if (document.activeElement === document.body) restoreDirectoryFocus(user.id)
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
    resetDraft.value = { id: user.id, password: '' }
    await nextTick()
    resetInput.value[0]?.focus()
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
    if (resetDraft.value.id === user.id) await cancelPassword()
    await load()
    if (document.activeElement === document.body) restoreDirectoryFocus(user.id)
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

onMounted(load)
</script>

<template>
  <WorkspaceFrame class="users-workspace" title="用户管理" navigation-title="账户管理"
    description="查找账户、查看访问权限，管理用户和设备归属。">
    <template v-if="canSetHandling" #navigation>
      <WorkspaceTabs :model-value="activeTab" id-prefix="users" label="用户管理功能" :items="tabs" @update:model-value="selectTab" />
    </template>
    <template v-if="activeTab === 'directory' && can(session, 'user:create')" #actions>
      <button ref="createButton" type="button" class="m-button primary" :disabled="saving || !loaded" @click="createUser">
        <UiIcon name="plus" :size="17" /> 创建用户
      </button>
    </template>

    <p v-if="latestMessage" class="user-feedback" :class="latestMessage.kind === 'error' ? 'bad' : 'good'"
      :role="latestMessage.kind === 'error' ? 'alert' : 'status'">{{ latestMessage.text }}</p>
    <div v-if="loadMessage" class="user-feedback bad user-load-error">
      <p role="alert">{{ loaded ? '目录可能尚未刷新。' : '无法加载用户目录。' }}{{ loadMessage.text }}</p>
      <button type="button" class="m-button" @click="load">重新加载</button>
    </div>

    <section v-if="activeTab === 'directory'" id="users-panel-directory" class="user-management"
      :role="canSetHandling ? 'tabpanel' : undefined" :aria-labelledby="canSetHandling ? 'users-tab-directory' : 'user-directory-title'">
      <dl class="user-summary">
        <div class="panel"><dt>账户总数</dt><dd>{{ loaded ? users.length : '—' }}</dd></div>
        <div class="panel"><dt>已启用</dt><dd>{{ loaded ? enabledCount : '—' }}</dd></div>
        <div class="panel"><dt>已停用</dt><dd>{{ loaded ? users.length - enabledCount : '—' }}</dd></div>
        <div class="panel"><dt>目录账户名下设备</dt><dd>{{ loaded ? ownedDeviceCount : '—' }}</dd></div>
      </dl>

      <form v-if="editorOpen && (draft.id ? can(session, 'user:update') : can(session, 'user:create'))"
        class="system-form user-form" aria-labelledby="user-editor-title" @submit.prevent="save">
        <h2 id="user-editor-title" class="user-editor-title">{{ draft.id ? '编辑用户' : '创建用户' }}</h2>
        <label class="system-field">
          <span>用户名</span>
          <input ref="nameInput" v-model.trim="draft.name" autocomplete="off" placeholder="3–32 位字母、数字、下划线或连字符" required />
        </label>
        <label class="system-field">
          <span>显示名称</span>
          <input v-model.trim="draft.displayName" autocomplete="off" />
        </label>
        <label v-if="canAssign" class="system-field">
          <span>角色</span>
          <select v-model="draft.role">
            <option v-for="role in roles.filter(r => r.id !== 'admin')" :key="role.id" :value="role.id">{{ role.label || role.id }}</option>
          </select>
        </label>
        <label class="system-field">
          <span>{{ draft.id ? '重置密码（留空表示不修改）' : '初始密码' }}</span>
          <input v-model="draft.password" type="password" autocomplete="new-password" placeholder="至少 8 位" :required="!draft.id" minlength="8" />
        </label>
        <fieldset v-if="canAssign && draft.role === 'sub_user'" class="grant-panel">
          <legend>下发权限</legend>
          <div v-liquid-glass class="grant-toolbar glass-local-scene">
            <span class="glass-material" aria-hidden="true"></span>
            <span>已选 {{ draft.permissions.length }} / {{ grants.length }} 项</span>
            <button type="button" class="m-button small" :disabled="!grants.length || draft.permissions.length === grants.length" @click="selectGrants(true)">全选</button>
            <button type="button" class="m-button small" :disabled="!draft.permissions.length" @click="selectGrants(false)">清空</button>
          </div>
          <p class="system-hint">角色基础权限：{{ defaultGrants.map(id => PERMISSION_LABELS[id] || id).join('、') }}。OTA 仅管理员可用。</p>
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
          <button type="button" class="m-button" :disabled="saving" @click="closeEditor">取消</button>
        </div>
      </form>

      <section class="panel user-directory" aria-labelledby="user-directory-title">
        <header class="user-section-heading">
          <div>
            <h2 id="user-directory-title">用户目录</h2>
            <p v-if="loaded" role="status">显示 {{ visibleUsers.length }} / {{ users.length }} 个账户</p>
          </div>
          <p v-if="loading" role="status">{{ loaded ? '正在刷新…' : '正在加载用户…' }}</p>
        </header>
        <div v-if="loaded" class="user-filters">
          <label class="system-field user-search-field">
            <span>搜索姓名或账户</span>
            <span v-liquid-glass class="user-search glass-surface">
              <UiIcon name="search" :size="17" />
              <input ref="searchInput" v-model="query" type="search" autocomplete="off" placeholder="输入显示名称或用户名" />
            </span>
          </label>
          <label class="system-field">
            <span>角色</span>
            <select v-model="roleFilter">
              <option value="">全部角色</option>
              <option v-for="role in filterRoles" :key="role.id" :value="role.id">{{ role.label }}</option>
            </select>
          </label>
          <label class="system-field">
            <span>状态</span>
            <select v-model="statusFilter">
              <option value="">全部状态</option>
              <option value="enabled">已启用</option>
              <option value="disabled">已停用</option>
            </select>
          </label>
          <button type="button" class="m-button" :disabled="!hasFilters" @click="clearFilters">清除筛选</button>
        </div>

        <div v-if="visibleUsers.length" class="user-directory-labels user-row-grid" aria-hidden="true">
          <span>账户</span><span>角色</span><span>状态</span><span>名下设备</span><span></span>
        </div>
        <ul v-if="visibleUsers.length" ref="directoryList" class="user-directory-list">
          <li v-for="user in visibleUsers" :key="user.id" class="user-directory-row" :class="{ 'is-open': openUserId === user.id }">
            <button type="button" class="user-row-trigger user-row-grid" :data-user-id="user.id"
              :aria-expanded="openUserId === user.id" :aria-controls="`user-details-${user.id}`" @click="toggleDetails(user)">
              <span class="user-identity"><strong>{{ user.displayName || user.name }}</strong><small>{{ user.name }}</small></span>
              <span class="user-role-label">{{ roleName(user) }}</span>
              <span class="user-state pill" :class="user.active === false ? 'bad' : 'good'">{{ user.active === false ? '已停用' : '已启用' }}</span>
              <span class="user-device-count"><span class="user-mobile-label">名下设备 </span>{{ deviceCounts[user.id] || 0 }} 台</span>
              <UiIcon class="user-detail-chevron" name="chevron" :size="16" />
            </button>

            <div v-show="openUserId === user.id" :id="`user-details-${user.id}`" class="user-details">
              <template v-if="openUserId === user.id">
                <dl class="user-detail-facts">
                  <div><dt>最近登录</dt><dd>{{ lastLogin(user) }}</dd></div>
                  <div><dt>密码状态</dt><dd>{{ user.mustChangePassword ? '下次登录需修改' : '无需强制修改' }}</dd></div>
                </dl>
                <div class="user-permission-detail">
                  <h3>有效权限 <span>{{ user.permissions?.length || 0 }} 项</span></h3>
                  <ul v-if="user.permissions?.length" class="user-permission-list">
                    <li v-for="permission in user.permissions" :key="permission">{{ PERMISSION_LABELS[permission] || permission }}</li>
                  </ul>
                  <p v-else class="system-hint">此账户暂无有效权限。</p>
                </div>
                <p v-if="user.active === false" class="system-hint">该账户已停用，无法登录。</p>
                <div v-if="user.manageable && (can(session, 'user:update') || can(session, 'user:delete'))" class="system-row-actions">
                  <button v-if="can(session, 'user:update')" type="button" class="system-link" @click="edit(user)">编辑</button>
                  <button v-if="can(session, 'user:update')" type="button" class="system-link" :disabled="isBusy(busyKeyFor('toggle-active', user.id))" @click="toggleActive(user)">{{ toggleActiveText(user) }}</button>
                  <button v-if="can(session, 'user:update') && resetDraft.id !== user.id" type="button" class="system-link" :disabled="isBusy(busyKeyFor('reset-password', user.id))" @click="resetPassword(user)">{{ resetPasswordText(user) }}</button>
                  <button v-if="can(session, 'user:delete')" type="button" class="system-danger" :disabled="isBusy(busyKeyFor('remove-user', user.id))" @click="remove(user)">{{ removeText(user) }}</button>
                </div>
                <p v-else class="system-hint">当前账户对此用户仅有查看权限。</p>
                <form v-if="resetDraft.id === user.id && user.manageable && can(session, 'user:update')" class="system-reset" @submit.prevent="resetPassword(user)">
                  <label class="system-field">
                    <span>新密码</span>
                    <input ref="resetInput" v-model="resetDraft.password" type="password" autocomplete="new-password" placeholder="至少 8 位" />
                  </label>
                  <button type="submit" class="m-button small primary" :disabled="isBusy(busyKeyFor('reset-password', user.id))">{{ isBusy(busyKeyFor('reset-password', user.id)) ? '重置中…' : '确认重置' }}</button>
                  <button type="button" class="m-button small" @click="cancelPassword">取消</button>
                </form>
                <p v-if="canSetHandling && user.manageable && deviceCounts[user.id]" class="system-hint">
                  删除此账户时，名下设备将{{ handlingLabels[deviceHandling] }}。
                </p>
              </template>
            </div>
          </li>
        </ul>
        <p v-else-if="loaded" class="user-empty">
          {{ hasFilters ? '没有符合筛选条件的账户。' : '目录中暂无账户。' }}
        </p>
      </section>
    </section>

    <section v-else id="users-panel-ownership" class="panel user-management user-ownership"
      role="tabpanel" aria-labelledby="users-tab-ownership">
      <header class="user-section-heading">
        <div><h2>删除账户时的设备归属</h2><p>选择删除有名下设备的账户时采用的策略。</p></div>
      </header>
      <div class="system-form user-form user-handling">
        <label class="system-field">
          <span>处理方式</span>
          <select v-model="deviceHandling">
            <option value="unassign">置为未归属（保留档案）</option>
            <option value="transfer">转移给其他账户</option>
            <option value="delete">一并删除设备</option>
          </select>
        </label>
        <label v-if="deviceHandling === 'transfer'" class="system-field">
          <span>接收账户</span>
          <select v-model="transferTarget">
            <option value="">请选择</option>
            <option v-for="user in users" :key="user.id" :value="user.id">{{ user.displayName || user.name }}（{{ user.name }}）</option>
          </select>
        </label>
        <p class="system-hint">策略在本次页面操作中生效。删除账户会保留审计记录，并停用其创建的规则与场景。</p>
      </div>
    </section>
  </WorkspaceFrame>
</template>

<style scoped>
/* Keep the policy tab available when the shared wallboard theme hides rails. */
:global([data-theme="wallboard"] .console-workspace.users-workspace.has-rail > .rail) { display: flex; }
@media (min-width: 861px) {
  :global([data-theme="wallboard"] .console-workspace.users-workspace.has-rail) { grid-template-columns: 170px minmax(0, 1fr); }
}

.user-management { min-width: 0; gap: 16px; overflow-wrap: anywhere; }
.user-summary {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
  margin: 0;
}
.user-summary .panel { padding: 14px 16px; min-width: 0; }
.user-summary dt { color: var(--app-muted); font-size: var(--font-sm); }
.user-summary dd { margin: 4px 0 0; font-size: clamp(22px, 3vw, 28px); font-weight: 650; font-variant-numeric: tabular-nums; }
.user-directory { min-width: 0; }
.user-section-heading { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: start; gap: 8px; padding: 16px; }
.user-section-heading h2 { margin: 0; font-size: var(--font-md); }
.user-section-heading p { margin: 4px 0 0; color: var(--app-muted); font-size: var(--font-sm); }
.user-filters {
  display: grid;
  grid-template-columns: minmax(0, 2fr) repeat(2, minmax(0, 1fr)) auto;
  align-items: end;
  gap: 12px;
  padding: 0 16px 16px;
}
.system-field, .system-field :is(input, select) { min-width: 0; }
.user-search { position: relative; display: flex; align-items: center; border: 1px solid var(--app-border); border-radius: var(--radius-sm); }
.user-search svg { position: absolute; z-index: 1; left: 12px; color: var(--app-muted); pointer-events: none; }
.user-search input { position: relative; z-index: 1; padding-inline-start: 36px; border: none; background: transparent; }
.user-row-grid { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1fr) minmax(0, 1fr) minmax(0, .85fr) 16px; align-items: center; gap: 12px; }
.user-directory-labels { padding: 8px 16px; background: var(--app-surface-2); color: var(--app-muted); font-size: var(--font-xs); font-weight: 600; }
.user-directory-list, .user-permission-list { margin: 0; padding: 0; list-style: none; }
.user-directory-row + .user-directory-row { border-top: 1px solid var(--app-border); }
.user-row-trigger {
  width: 100%; min-width: 0; min-height: 56px; padding: 10px 16px;
  border: 0; background: transparent; color: var(--app-text); text-align: start; font: inherit; cursor: pointer;
}
.user-row-trigger:hover, .user-directory-row.is-open .user-row-trigger { background: var(--app-surface-2); }
.user-row-trigger:focus-visible { outline: 2px solid var(--color-focus); outline-offset: -3px; }
.user-identity { display: grid; gap: 2px; min-width: 0; }
.user-identity strong { font-size: var(--font-sm); }
.user-identity small, .user-role-label, .user-device-count { color: var(--app-muted); font-size: var(--font-xs); }
.user-state { justify-self: start; max-width: 100%; }
.user-detail-chevron { justify-self: end; color: var(--app-muted); }
.user-directory-row.is-open .user-detail-chevron { transform: rotate(90deg); }
.user-mobile-label { display: none; }
.user-details { display: grid; min-width: 0; gap: 12px; border-top: 1px solid var(--app-border); padding: 16px; }
.user-detail-facts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin: 0; }
.user-detail-facts dt, .user-permission-detail h3 span { color: var(--app-muted); font-weight: 400; font-size: var(--font-xs); }
.user-detail-facts dd { margin: 4px 0 0; font-size: var(--font-sm); }
.user-permission-detail h3 { margin: 0 0 8px; font-size: var(--font-sm); }
.user-permission-detail h3 span { margin-inline-start: 6px; }
.user-permission-list { display: flex; flex-wrap: wrap; gap: 6px; }
.user-permission-list li { min-width: 0; padding: 4px 8px; border: 1px solid var(--app-border); border-radius: var(--radius-pill); color: var(--app-muted); font-size: var(--font-xs); }
.user-management .user-form { grid-template-columns: repeat(2, minmax(0, 1fr)); max-width: none; margin: 0; gap: 12px; padding: 16px; }
.user-editor-title { grid-column: 1 / -1; margin: 0; font-size: var(--font-md); }
.user-management .user-handling { margin: 0 16px 16px; }
.user-management .system-reset { align-items: end; margin-top: 0; }
.system-reset label { flex: 0 1 260px; width: 100%; }
.grant-panel { margin: 0; }
.grant-panel .system-hint { margin-block: 8px; }
.user-management :is(button, select, input:not([type="checkbox"])) { min-height: 44px; }
.user-empty { margin: 0; padding: 16px; border-top: 1px solid var(--app-border); color: var(--app-muted); }
.user-feedback { margin: 0 0 12px; padding: 12px 16px; border: 1px solid var(--app-border); border-radius: var(--radius-sm); overflow-wrap: anywhere; }
.user-feedback.good { background: var(--success-soft); color: var(--success); }
.user-feedback.bad { background: var(--danger-soft); color: var(--danger); }
.user-load-error { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.user-load-error p { margin: 0; }
.user-load-error button { min-height: 44px; }

@media (max-width: 720px) {
  .user-management :is(button, input, select) { scroll-margin-top: 128px; }
  .user-summary { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .user-filters { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .user-search-field { grid-column: 1 / -1; }
  .user-filters button { justify-self: start; }
  .user-directory-labels { display: none; }
  .user-directory-list { border-top: 1px solid var(--app-border); }
  .user-row-grid { grid-template-columns: auto minmax(0, 1fr) auto; gap: 8px; }
  .user-identity { grid-column: 1 / 3; grid-row: 1; }
  .user-role-label { grid-column: 1; grid-row: 2; }
  .user-state { grid-column: 3; grid-row: 2; }
  .user-device-count { grid-column: 2; grid-row: 2; }
  .user-detail-chevron { grid-column: 3; grid-row: 1; }
  .user-mobile-label { display: inline; }
  .user-management .user-form { grid-template-columns: minmax(0, 1fr); }
}
</style>
