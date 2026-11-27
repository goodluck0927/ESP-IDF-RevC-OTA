<script setup>
import WorkspaceFrame from '../components/ui/WorkspaceFrame.vue'
import WorkspaceTabs from '../components/ui/WorkspaceTabs.vue'
import '../styles/system.css'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import { busyKeyFor, createBusyTracker, createMessageStore } from '../operation-busy.js'
import { api, saveFailureReason, session } from '../stores/session'
import { PERMISSION_LABELS, ROLE_LABELS } from '../permissions'
import { stamp } from '../format'
import { THEMES } from '../theme-preferences'
import { saveThemePreference, themeState } from '../theme-manager'

const currentPassword = ref('')
const newPassword = ref('')
const confirmPassword = ref('')
const sections = [
  { id: 'overview', name: '账户概览', icon: 'grid' },
  { id: 'security', name: '安全设置', icon: 'shield' },
  { id: 'sessions', name: '登录会话', icon: 'clock' },
  { id: 'display', name: '显示偏好', icon: 'settings' },
]
const props = defineProps({
  tab: { type: String, default: '' },
})
const activeTab = ref(session.mustChangePassword || session.twoFactorSetupRequired ? 'security' : 'overview')
const accountPanel = ref(null)
watch(() => props.tab, nextTab => {
  if (session.mustChangePassword || session.twoFactorSetupRequired) return
  if (sections.some(item => item.id === nextTab)) activeTab.value = nextTab
}, { immediate: true })

async function openAccountSection(section) {
  activeTab.value = section
  await nextTick()
  accountPanel.value?.focus()
}
const sessions = ref([])
const sessionsLoading = ref(false)
let sessionListRequest = 0
const sessionsReady = ref(false)
const twoFactorReady = ref(false)
const revokeOthersDialog = ref(null)
const revokingOthers = ref(false)
const remainingSessions = computed(() => sessions.value.filter(item => !item.current).length)
const orderedSessions = computed(() => [...sessions.value].sort((left, right) =>
  Number(right.current) - Number(left.current) || right.createdAt - left.createdAt))
const twoFactorEnabled = ref(false)
const twoFactorSetupRequired = ref(false)
const twoFactorPending = ref(false)
const twoFactorSecret = ref('')
const twoFactorUri = ref('')
const recoveryCodes = ref([])
const disableCode = ref('')
const enableCode = ref('')
const twoFactorBusy = ref(false)
const themeBusy = ref(false)
const themeError = ref('')
const themeNotice = ref('')

// 第十五轮：改密码与会话撤销按 key 登记"进行中"状态。
// 两个操作的语义完全无关，互不阻塞；不同会话之间的撤销也互不阻塞。
const busyKeys = ref([])
const busyTracker = createBusyTracker(keys => { busyKeys.value = keys })
// 提示按来源分槽存放：每个操作只复位自己那条提示位，
// "密码已更新"与"会话已撤销"不会互相擦除。
const messages = ref([])
const messageStore = createMessageStore(list => { messages.value = list })

// key 命名表：
//   修改密码：change-password（页面上只有一个密码表单）。
//   撤销会话：revoke-session:<会话 id>（按会话细分）。
//   两步验证：two-factor（四个 2FA 操作沿用原有的互斥语义，共用一个提示来源）。
//   会话列表加载：load-sessions（加载失败有独立提示位，不覆盖操作结果）。
const TWO_FACTOR_KEY = 'two-factor'
const LOAD_KEY = 'load-sessions'
const REVOKE_OTHERS_KEY = 'revoke-other-sessions'

// 展示策略：操作结果优先，加载失败单独占一行。
const latestMessage = computed(() => {
  const rows = messages.value.filter(row => row.source !== LOAD_KEY)
  return rows.length ? rows[rows.length - 1] : null
})
const loadMessage = computed(() => messages.value.find(row => row.source === LOAD_KEY) || null)

function isBusy(key) {
  return busyKeys.value.includes(key)
}

function setMessage(source, kind, text) {
  messageStore.set(source, kind, text)
}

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

// 轮播间隔先写本地草稿，themeState 只保留服务端确认过的偏好，失败由 theme-manager 回滚。
const wallboardDraft = ref(themeState.wallboardIntervalSeconds)

const isAdmin = computed(() => session.isAdmin || session.role === 'admin')
// 管理员会话不携带逐项权限清单，这里按角色说明，避免显示成「仅基础读取」。
const permissions = computed(() => isAdmin.value
  ? '全部权限（管理员）'
  : (session.permissions || []).map(item => PERMISSION_LABELS[item] || item).join('、') || '仅基础读取')
const mustChange = computed(() => Boolean(session.mustChangePassword))
const securityRequired = computed(() => Boolean(session.twoFactorSetupRequired || twoFactorSetupRequired.value) && !twoFactorEnabled.value)
const securityLabel = computed(() => {
  if (mustChange.value) return '需要修改密码'
  if (securityRequired.value) return '需要开启两步验证'
  if (!twoFactorReady.value) return '状态待确认'
  return twoFactorEnabled.value ? '两步验证已开启' : '两步验证未开启'
})
const themeOptions = [{ id: 'system', label: '跟随系统', description: '随系统切换浅色或深色' }, ...THEMES]
const themeLabel = computed(() => themeOptions.find(item => item.id === themeState.theme)?.label || '跟随系统')

async function changeTheme(event) {
  if (themeBusy.value) {
    const container = event.target.closest('.theme-options');
    container.querySelector(`input[value="${themeState.theme}"]`).checked = true;
    return;
  }
  const theme = event.target.value
  themeBusy.value = true
  themeError.value = ''
  themeNotice.value = ''
  try {
    const reply = await saveThemePreference({ ...themeState, theme })
    session.themePreference = reply
    themeNotice.value = '主题已保存，仅对当前账户生效。'
  } catch (cause) {
    themeError.value = `主题未能保存：${saveFailureReason(cause)}。`
  } finally {
    themeBusy.value = false
  }
}

async function changeWallboardInterval() {
  if (themeBusy.value) return
  themeError.value = ''
  themeNotice.value = ''
  const value = Number(wallboardDraft.value)
  if (!Number.isInteger(value) || value < 10 || value > 300) {
    wallboardDraft.value = themeState.wallboardIntervalSeconds
    themeError.value = '请输入 10 至 300 秒的整数。'
    return
  }
  if (value === themeState.wallboardIntervalSeconds) {
    wallboardDraft.value = themeState.wallboardIntervalSeconds
    return
  }
  themeBusy.value = true
  try {
    const reply = await saveThemePreference({ ...themeState, wallboardIntervalSeconds: value })
    session.themePreference = reply
    themeNotice.value = '轮播间隔已保存。'
  } catch (cause) {
    themeError.value = `轮播间隔未能保存：${saveFailureReason(cause)}。`
  } finally {
    wallboardDraft.value = themeState.wallboardIntervalSeconds
    themeBusy.value = false
  }
}

async function loadSessions() {
  const requestId = ++sessionListRequest
  sessionsLoading.value = true
  clearMessage(LOAD_KEY)
  try {
    const reply = await api('me/sessions')
    if (requestId !== sessionListRequest) return
    sessions.value = reply.items || []
    sessionsReady.value = true
  } catch (e) {
    if (requestId === sessionListRequest) setMessage(LOAD_KEY, 'error', e.message)
  } finally {
    if (requestId === sessionListRequest) sessionsLoading.value = false
  }
}

async function revokeOthers() {
  if (revokingOthers.value || !remainingSessions.value) return
  revokingOthers.value = true
  clearMessage(REVOKE_OTHERS_KEY)
  try {
    const reply = await api('me/sessions/revoke-others', {})
    sessions.value = sessions.value.filter(item => item.current)
    setMessage(REVOKE_OTHERS_KEY, 'notice', reply.revoked
      ? `已退出 ${reply.revoked} 个其他会话。`
      : '其他会话已退出或过期。')
    revokeOthersDialog.value?.close()
    await loadSessions()
    await nextTick()
    accountPanel.value?.focus()
  } catch (e) {
    revokeOthersDialog.value?.close()
    setMessage(REVOKE_OTHERS_KEY, 'error', e.message)
  } finally {
    revokingOthers.value = false
  }
}

// 修改密码：校验先行——两次输入不一致或长度不足时直接给出提示，不进入"进行中"状态。
// 入口守卫只拦自己的重入，与撤销会话互不阻塞。
async function changePassword() {
  const key = busyKeyFor('change-password')
  if (newPassword.value !== confirmPassword.value) {
    setMessage(key, 'error', '两次输入的新密码不一致。')
    return
  }
  if (newPassword.value.length < 8) {
    setMessage(key, 'error', '新密码至少 8 位。')
    return
  }
  if (!beginOperation(key, '修改密码')) return
  try {
    await api('me/password', { currentPassword: currentPassword.value, password: newPassword.value })
    setMessage(key, 'notice', '密码已更新。')
    currentPassword.value = ''
    newPassword.value = ''
    confirmPassword.value = ''
    session.mustChangePassword = false
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    endOperation(key)
  }
}

// 撤销会话：按会话 id 登记 key，不同会话互不阻塞，
// 与修改密码也互不阻塞（两者语义无关）。
async function revoke(item) {
  const key = busyKeyFor('revoke-session', item.id)
  if (!beginOperation(key, '撤销会话')) return
  if (!window.confirm(`确定撤销${item.current ? '当前' : ''}会话「${item.name}」吗？`)) {
    endOperation(key)
    return
  }
  // 当前会话撤销后要跳回登录页：这一行保持禁用直到页面跳走，
  // 避免重复触发多次跳转定时器。
  let keepLocked = false
  try {
    await api(`me/sessions/${item.id}/revoke`, {})
    if (item.current) {
      keepLocked = true
      setMessage(key, 'notice', '当前会话已撤销，请重新登录。')
      sessions.value = sessions.value.filter(entry => entry.id !== item.id)
      window.setTimeout(() => { window.location.href = window.location.pathname }, 1200)
      return
    }
    sessions.value = sessions.value.filter(entry => entry.id !== item.id)
    setMessage(key, 'notice', '会话已撤销。')
    await loadSessions()
  } catch (e) {
    setMessage(key, 'error', e.message)
  } finally {
    if (!keepLocked) endOperation(key)
  }
}

async function loadTwoFactor() {
  try {
    const reply = await api('me/two-factor')
    twoFactorEnabled.value = Boolean(reply.enabled)
    twoFactorSetupRequired.value = Boolean(reply.setupRequired)
    twoFactorReady.value = true
    twoFactorPending.value = Boolean(reply.setupPending)
  } catch {
    twoFactorReady.value = false
  }
}

async function enableTwoFactor() {
  if (twoFactorBusy.value) return
  twoFactorBusy.value = true
  clearMessage(TWO_FACTOR_KEY)
  try {
    const reply = await api('me/two-factor', {}, 'POST')
    twoFactorSecret.value = reply.secret || ''
    twoFactorUri.value = reply.uri || ''
    recoveryCodes.value = reply.recoveryCodes || []
    twoFactorPending.value = true
    enableCode.value = ''
    setMessage(TWO_FACTOR_KEY, 'notice', '请将密钥添加到验证器，再输入动态码完成开通；此时尚未改变登录要求。')
  } catch (e) {
    setMessage(TWO_FACTOR_KEY, 'error', e.message)
  } finally {
    twoFactorBusy.value = false
  }
}

async function confirmTwoFactor() {
  if (twoFactorBusy.value) return
  twoFactorBusy.value = true
  clearMessage(TWO_FACTOR_KEY)
  try {
    await api('me/two-factor', { code: enableCode.value.trim() }, 'POST')
    twoFactorEnabled.value = true
    twoFactorReady.value = true
    twoFactorPending.value = false
    twoFactorSetupRequired.value = false
    session.twoFactorSetupRequired = false
    enableCode.value = ''
    setMessage(TWO_FACTOR_KEY, 'notice', '两步验证已正式开启，下次登录将要求动态码。请保存本页的恢复码。')
  } catch (e) {
    setMessage(TWO_FACTOR_KEY, 'error', e.message)
  } finally {
    twoFactorBusy.value = false
  }
}

async function cancelTwoFactorSetup() {
  if (twoFactorBusy.value) return
  twoFactorBusy.value = true
  clearMessage(TWO_FACTOR_KEY)
  try {
    await api('me/two-factor', { cancel: true }, 'DELETE')
    dismissTwoFactorSecret()
    twoFactorPending.value = false
    enableCode.value = ''
    setMessage(TWO_FACTOR_KEY, 'notice', '已取消本次开通，登录要求未改变。')
  } catch (e) {
    setMessage(TWO_FACTOR_KEY, 'error', e.message)
  } finally {
    twoFactorBusy.value = false
  }
}

async function disableTwoFactor() {
  if (twoFactorBusy.value) return
  if (!disableCode.value.trim()) {
    setMessage(TWO_FACTOR_KEY, 'error', '请先输入一次动态验证码，再关闭两步验证。')
    return
  }
  twoFactorBusy.value = true
  clearMessage(TWO_FACTOR_KEY)
  try {
    await api('me/two-factor', { code: disableCode.value.trim() }, 'DELETE')
    twoFactorEnabled.value = false
    twoFactorSecret.value = ''
    twoFactorUri.value = ''
    recoveryCodes.value = []
    disableCode.value = ''
    setMessage(TWO_FACTOR_KEY, 'notice', '两步验证已关闭。')
  } catch (e) {
    setMessage(TWO_FACTOR_KEY, 'error', e.message)
  } finally {
    twoFactorBusy.value = false
  }
}

function dismissTwoFactorSecret() {
  twoFactorSecret.value = ''
  twoFactorUri.value = ''
  recoveryCodes.value = []
}

onMounted(() => {
  loadSessions()
  loadTwoFactor()
})
</script>

<template>
  <WorkspaceFrame class="account-workspace" title="我的账户" :description="`${session.displayName || session.user} · ${ROLE_LABELS[session.role] || session.role}`"
    navigation-title="账户功能">
    <template #navigation>
      <WorkspaceTabs v-model="activeTab" id-prefix="account" label="账户功能" :items="sections" />
    </template>
    <template #actions>
      <span class="pill account-status" :class="mustChange || securityRequired ? 'bad' : twoFactorEnabled ? 'good' : ''">
        {{ securityLabel }}
      </span>
    </template>

    <div class="account-messages">
      <p v-if="mustChange" class="m-notice warning" role="alert">请先修改管理员重置的初始密码。</p>
      <p v-if="securityRequired" class="m-notice warning" role="alert">
        管理员需要开启两步验证。开启前仅可查看数据、退出登录和设置两步验证。
      </p>
      <p v-if="latestMessage && latestMessage.kind === 'error'" class="m-notice warning" role="alert">{{ latestMessage.text }}</p>
      <p v-else-if="latestMessage" class="m-notice" role="status">{{ latestMessage.text }}</p>
    </div>

    <div ref="accountPanel" class="account-content" role="tabpanel" tabindex="-1" :id="`account-panel-${activeTab}`" :aria-labelledby="`account-tab-${activeTab}`">
      <template v-if="activeTab === 'overview'">
        <div class="account-summary">
          <button type="button" class="panel account-summary-card" @click="openAccountSection('security')">
            <span><UiIcon name="shield" />安全设置</span><strong>{{ securityLabel }}</strong>
          </button>
          <button type="button" class="panel account-summary-card" @click="openAccountSection('sessions')">
            <span><UiIcon name="clock" />登录会话</span><strong>{{ sessionsReady && !loadMessage ? `${sessions.length} 个会话` : '状态待确认' }}</strong>
          </button>
          <button type="button" class="panel account-summary-card" @click="openAccountSection('display')">
            <span><UiIcon name="settings" />当前显示偏好</span><strong>{{ themeLabel }}</strong>
          </button>
        </div>
        <section class="panel account-card">
          <h2>账户信息</h2>
          <dl class="account-facts">
            <div><dt>用户名</dt><dd>{{ session.user }}</dd></div>
            <div><dt>角色</dt><dd>{{ ROLE_LABELS[session.role] || session.role }}</dd></div>
            <div><dt>权限</dt><dd>{{ permissions }}</dd></div>
            <div><dt>数据范围</dt><dd>{{ isAdmin ? '全部设备' : '仅本人名下设备' }}</dd></div>
          </dl>
        </section>
      </template>
      <div v-else-if="activeTab === 'security'" class="account-security-grid">
        <section class="panel account-card">
          <h2>两步验证</h2>
          <p class="blank">
            开启后，登录需要额外输入验证器应用生成的 6 位动态码，可显著降低口令泄露风险。
          </p>
          <p class="m-notice" role="status">
            当前状态：<strong>{{ !twoFactorReady ? '状态待确认' : twoFactorEnabled ? '已开启' : twoFactorPending ? '待动态码确认' : '未开启' }}</strong>
          </p>

          <div v-if="twoFactorSecret" class="twofactor-secret">
            <p class="m-notice warning" role="alert">
              密钥与恢复码只显示这一次，请立即离线保存；动态码确认前不会开启两步验证。
            </p>
            <label class="system-field">
              <span>验证器密钥</span>
              <code class="twofactor-code">{{ twoFactorSecret }}</code>
            </label>
            <label class="system-field">
              <span>验证器链接</span>
              <code class="twofactor-code">{{ twoFactorUri }}</code>
            </label>
            <div class="system-field">
              <span>一次性恢复码</span>
              <ul class="twofactor-codes">
                <li v-for="item in recoveryCodes" :key="item"><code>{{ item }}</code></li>
              </ul>
            </div>
            <form v-if="twoFactorPending" class="system-form" @submit.prevent="confirmTwoFactor">
              <label class="system-field">
                <span>输入验证器中的 6 位动态码以完成开通</span>
                <input v-model="enableCode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required />
              </label>
              <div class="system-form-actions">
                <button type="submit" class="m-button primary" :disabled="twoFactorBusy">确认并开启</button>
                <button type="button" class="m-button" :disabled="twoFactorBusy" @click="cancelTwoFactorSetup">取消开通</button>
              </div>
            </form>
            <div v-else class="system-form-actions">
              <button type="button" class="m-button primary" @click="dismissTwoFactorSecret">我已保存</button>
            </div>
          </div>

          <div v-else-if="twoFactorEnabled" class="system-form">
            <label class="system-field">
              <span>动态验证码</span>
              <input v-model="disableCode" inputmode="numeric" autocomplete="one-time-code" maxlength="8" placeholder="6 位动态码" />
            </label>
            <div class="system-form-actions">
              <button type="button" class="system-danger" :disabled="twoFactorBusy" @click="disableTwoFactor">
                {{ twoFactorBusy ? '处理中…' : '关闭两步验证' }}
              </button>
            </div>
          </div>

          <div v-else class="system-form-actions">
            <button type="button" class="m-button primary" :disabled="twoFactorBusy" @click="enableTwoFactor">
              {{ twoFactorBusy ? '处理中…' : '开启两步验证' }}
            </button>
          </div>
        </section>
        <section class="panel account-card">
          <h2>修改密码</h2>
          <p v-if="isAdmin" class="blank">管理员口令由部署配置维护，如需重置请联系运维人员。</p>
          <form v-else class="system-form" @submit.prevent="changePassword">
            <label class="system-field">
              <span>当前密码</span>
              <input v-model="currentPassword" type="password" autocomplete="current-password" required />
            </label>
            <label class="system-field">
              <span>新密码</span>
              <input v-model="newPassword" type="password" autocomplete="new-password" minlength="8" required />
            </label>
            <label class="system-field">
              <span>确认新密码</span>
              <input v-model="confirmPassword" type="password" autocomplete="new-password" minlength="8" required />
            </label>
            <div class="system-form-actions">
              <button type="submit" class="m-button primary" :disabled="isBusy(busyKeyFor('change-password'))">
                {{ isBusy(busyKeyFor('change-password')) ? '保存中…' : '更新密码' }}
              </button>
            </div>
          </form>
        </section>
      </div>
      <section v-else-if="activeTab === 'sessions'" class="panel account-card">
        <div class="account-card-heading">
          <div>
            <h2>登录会话</h2>
            <p>查看当前账户的有效会话及到期时间。</p>
          </div>
          <div class="system-form-actions">
            <button type="button" class="m-button" :disabled="sessionsLoading || revokingOthers" @click="loadSessions">
              {{ sessionsLoading ? '刷新中…' : '刷新' }}
            </button>
            <button type="button" class="system-danger" :disabled="!remainingSessions || sessionsLoading || revokingOthers || Boolean(loadMessage)"
              @click="revokeOthersDialog.showModal()">退出其他会话</button>
          </div>
        </div>
        <p v-if="loadMessage" class="m-notice warning" role="alert">会话列表刷新失败。{{ loadMessage.text }}</p>
        <p v-if="sessionsLoading && !sessionsReady" class="system-hint" role="status">正在读取会话…</p>
        <p v-else-if="sessionsReady && !remainingSessions && !loadMessage" class="system-hint">当前账户没有其他有效会话。</p>
        <article v-for="item in orderedSessions" :key="item.id" class="system-row account-session-row">
          <div>
            <strong>{{ item.current ? '当前会话' : '其他会话' }}</strong>
            <small v-if="item.createdAt">登录于 {{ stamp(item.createdAt * 1000) }}</small>
            <small>到期于 {{ stamp(item.expiresAt * 1000) }}</small>
          </div>
          <div class="system-row-actions">
            <button type="button" class="system-danger" :disabled="isBusy(busyKeyFor('revoke-session', item.id))" @click="revoke(item)">
              {{ isBusy(busyKeyFor('revoke-session', item.id)) ? '撤销中…' : '撤销' }}
            </button>
          </div>
        </article>
      </section>
      <template v-else>
        <section class="panel account-card">
          <h2>主题与显示</h2>
          <div class="theme-options" role="group" aria-label="界面主题">
            <label v-for="item in themeOptions" :key="item.id" class="theme-option" :class="{ selected: themeState.theme === item.id }">
              <input type="radio" name="theme" :value="item.id" :checked="themeState.theme === item.id" :aria-disabled="themeBusy || undefined" @change="changeTheme" />
              <i v-if="item.id !== 'system'" class="theme-swatch" :data-theme="item.id" aria-hidden="true" />
              <span><strong>{{ item.label }}</strong><small>{{ item.description }}</small></span>
            </label>
          </div>
          <label v-if="themeState.resolved === 'wallboard'" class="system-field">
            <span>大屏轮播间隔（秒，10–300）</span>
            <input v-model.number="wallboardDraft" type="number" min="10" max="300" step="1" :readonly="themeBusy || undefined" @change="changeWallboardInterval" />
          </label>
          <p v-if="themeState.resolved === 'wallboard'" class="system-hint">按实际有权限的工作区轮播；页面进入后台、正在编辑或减少动态效果时暂停。</p>
          <p v-else class="system-hint">快捷键 Ctrl/⌘ + Shift + L 切换浅色/深色；切换不刷新页面，保留筛选、滚动位置和表单输入。</p>
          <p v-if="themeError" class="m-notice warning" role="alert">{{ themeError }}</p>
          <p v-else-if="themeNotice" class="m-notice" role="status">{{ themeNotice }}</p>
          <p v-else-if="themeBusy" class="system-hint" role="status">正在保存显示偏好…</p>
        </section>
      </template>
    </div>

    <dialog ref="revokeOthersDialog" class="account-dialog" aria-labelledby="account-revoke-title" @cancel="revokingOthers && $event.preventDefault()">
      <h2 id="account-revoke-title">退出其他会话</h2>
      <p>其他浏览器需重新登录，当前会话会保持登录。</p>
      <div class="system-form-actions">
        <button type="button" class="m-button" autofocus :disabled="revokingOthers" @click="revokeOthersDialog.close()">取消</button>
        <button type="button" class="system-danger" :disabled="revokingOthers || !remainingSessions" @click="revokeOthers">
          {{ revokingOthers ? '正在处理…' : '确认退出' }}
        </button>
      </div>
    </dialog>
  </WorkspaceFrame>
</template>

<style scoped>
.account-content { display: grid; gap: 16px; }
.account-summary, .account-security-grid { display: grid; gap: 14px; }
.account-summary { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.account-security-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; }
.account-summary-card {
  display: grid; gap: 12px; min-height: 110px; padding: 18px;
  color: var(--color-text-primary); text-align: left;
}
.account-summary-card:hover { border-color: var(--color-accent); }
.account-summary-card span { display: flex; align-items: center; gap: 8px; color: var(--app-muted); }
.account-summary-card svg { color: var(--app-accent); flex: none; }
.account-summary-card strong { font-size: clamp(17px, 2vw, 24px); overflow-wrap: anywhere; }
.account-card { padding: clamp(14px, 2vw, 22px); }
.account-card h2 { margin: 0 0 12px; font-size: 17px; }
.account-card > .blank, .account-card .m-notice { margin-inline: 0; }
.account-status { margin-inline: 4px; }
.account-messages .m-notice { margin-inline: 0; }
.account-facts { display: grid; gap: 0; margin: 0; }
.account-facts > div {
  display: grid; grid-template-columns: 76px minmax(0, 1fr); gap: 8px;
  padding-block: 12px; border-top: 1px solid var(--app-border);
}
.account-facts dt { color: var(--app-muted); }
.account-facts dd { margin: 0; overflow-wrap: anywhere; }
.account-card-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.account-card-heading h2 { margin: 0; }
.account-card-heading p { margin: 5px 0 0; color: var(--app-muted); }
.account-card-heading .system-form-actions { margin: 0; }
.account-session-row:first-of-type { margin-top: 14px; }
.account-session-row small { display: block; }
.account-dialog { width: min(440px, calc(100% - 32px)); padding: 20px; }
.account-dialog p { margin-block: 12px; color: var(--app-muted); }
.account-dialog .system-form-actions { justify-content: flex-end; }
@media (max-width: 690px) {
  .account-summary, .account-security-grid { grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .account-summary-card { min-height: 82px; gap: 8px; padding: 14px; }
}

.theme-options { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 248px), 1fr)); gap: var(--space-2); margin-bottom: var(--space-3); }
.theme-option { display: flex; align-items: center; gap: var(--space-3); min-height: var(--control-height); padding: var(--space-2); border: var(--border-width) solid var(--color-border); border-radius: var(--radius-md); cursor: pointer; }
.theme-option.selected { border-color: var(--color-accent); background: var(--color-accent-soft); }
.theme-option input { width: 20px; min-width: 20px; }
.theme-option span { display: grid; gap: 2px; }
.theme-option small { color: var(--color-text-secondary); }
.theme-swatch { flex: none; width: 28px; height: 28px; border: 2px solid var(--color-accent); border-radius: var(--radius-sm); background: linear-gradient(135deg, var(--color-bg-surface) 50%, var(--color-accent-soft) 50%); }
.theme-option:has(input:focus-visible) { outline: 2px solid var(--color-focus); outline-offset: 2px; }

.twofactor-secret {
  display: grid;
  gap: 12px;
}

.twofactor-code,
.twofactor-codes code {
  display: block;
  border: 1px solid var(--app-border);
  background: var(--app-background);
  font-family: var(--app-mono, ui-monospace, monospace);
  font-size: 12px;
}

.twofactor-code {
  padding: 8px 10px;
  border-radius: 8px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.twofactor-codes {
  margin: 0;
  padding: 0;
  list-style: none;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
  gap: 6px;
}

.twofactor-codes code {
  padding: 6px 8px;
  border-radius: 6px;
  text-align: center;
}
</style>
