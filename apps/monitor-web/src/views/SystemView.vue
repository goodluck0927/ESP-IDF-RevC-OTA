<script setup>
import { liquidGlass as vLiquidGlass } from '../liquid-glass'
import '../styles/system.css'
import { computed, defineAsyncComponent, onMounted, ref, watch } from 'vue'
import UiIcon from '../components/UiIcon.vue'
const ObservabilityPanel = defineAsyncComponent(() => import('../components/maturity/ObservabilityPanel.vue'))
const OtaUpgrade = defineAsyncComponent(() => import('./OtaUpgrade.vue'))
import { api, session } from '../stores/session'
import { stamp } from '../format'
import { PERMISSION_LABELS as ACCOUNT_PERMISSION_LABELS } from '../permissions'
import { CORE_FLAGS, DEFAULT_FLAGS, FLAG_LABELS, flagStore } from '../feature-flags'
import {
  buildDiagnosticBundle,
  collectLocalChecks,
  DIAGNOSTIC_LEVELS,
  diagnosticFileName,
  resolveServerTime,
} from '../diagnostics'

defineProps({ canManageUsers: Boolean })

const ROLES = [
  { id: 'admin', label: '管理员', permissions: ['user:read', 'user:create', 'user:update', 'user:delete', 'system:manage'] },
  { id: 'sub_user', label: '子用户', permissions: ['device:read'] },
  { id: 'viewer', label: '查看者', permissions: ['device:read', 'report:export'] },
  { id: 'operator', label: '操作员', permissions: ['device:read', 'device:control', 'rule:read', 'rule:write', 'report:export'] },
  { id: 'auditor', label: '审计员', permissions: ['device:read', 'audit:read', 'report:export'] },
]

const PERMISSION_LABELS = ACCOUNT_PERMISSION_LABELS
const PERMISSIONS = Object.keys(PERMISSION_LABELS)
const WEBHOOK_EVENTS = [
  { value: 'device_status', label: '设备状态' },
  { value: 'alert', label: '告警' },
  { value: 'rule', label: '规则触发' },
  { value: 'ota', label: 'OTA 状态' },
]

const DEFAULT_SETTINGS = {
  repeatMinutes: 30,
  escalateMinutes: 60,
  quietHours: '',
  recoveryNotice: true,
  sound: true,
  wallboardTheme: 'wallboard',
}

const activeTab = ref('roles')
const showOta = computed(() => Boolean(session.user) && session.role === 'admin')
const activeSystemSection = ref('')
const roles = ref(ROLES)
const audit = ref([])
const webhooks = ref([])
const deliveries = ref([])
const settings = ref({ ...DEFAULT_SETTINGS })
const loading = ref(true)
const backendError = ref('')
const error = ref('')
const notice = ref('')
const saving = ref(false)
const flags = ref(flagStore.all)

const toggleableFlags = Object.keys(DEFAULT_FLAGS).filter(key => !CORE_FLAGS[key])

function toggleFlag(name) {
  flagStore.toggle(name)
  flags.value = flagStore.all
}

function resetFlags() {
  flagStore.reset()
  flags.value = flagStore.all
}
const checking = ref(false)
const selfCheckNotice = ref('')
watch(activeTab, () => { selfCheckNotice.value = '' })
watch(selfCheckNotice, (message, _previous, onCleanup) => {
  if (!message) return
  const timer = setTimeout(() => { selfCheckNotice.value = '' }, 5000)
  onCleanup(() => clearTimeout(timer))
})
const checks = ref([])
const serverTime = ref(NaN)

const draftWebhook = ref({ id: '', url: '', events: ['device_status', 'alert'], secret: '', enabled: true })

// 第七轮系统治理：多站点、插件注册表与加密备份。
const sites = ref([])
const plugins = ref([])
const backups = ref([])
const siteForm = ref({ name: '', code: '', location: '', timezone: '' })
const backupPassword = ref('')
const backupPassword2 = ref('')
const restoreForm = ref({ file: '', password: '' })
const governanceError = ref('')

const currentRole = computed(() => {
  const roleId = session.role || 'admin'
  return roles.value.find(role => role.id === roleId) || roles.value[0]
})

function can(permission) {
  if (session.isAdmin) return true
  return (session.permissions || currentRole.value?.permissions || []).includes(permission)
}

async function loadRoles() {
  try {
    const reply = await api('users')
    if (reply.roles?.length) roles.value = reply.roles
  } catch (e) {
    // 角色清单有本地兜底，缺少 user:read 时保留内置定义，不阻断系统管理其他页签。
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

async function loadWebhooks() {
  try {
    const reply = await api('webhooks')
    webhooks.value = reply.webhooks || []
    deliveries.value = reply.deliveries || []
  } catch {
    webhooks.value = []
  }
}

async function loadGovernance() {
  governanceError.value = ''
  try {
    const [siteReply, pluginReply, backupReply] = await Promise.all([
      api('r7/governance/sites'),
      api('r7/governance/plugins'),
      api('r7/governance/backups'),
    ])
    sites.value = siteReply.sites || []
    plugins.value = pluginReply.plugins || []
    backups.value = backupReply.backups || []
  } catch (e) {
    governanceError.value = e.message
  }
}

async function saveSite() {
  error.value = ''
  notice.value = ''
  try {
    await api('r7/governance/sites', { ...siteForm.value })
    notice.value = '站点已保存。'
    siteForm.value = { name: '', code: '', location: '', timezone: '' }
    await loadGovernance()
  } catch (e) {
    error.value = e.message
  }
}

async function removeSite(item) {
  if (!window.confirm(`确定删除站点「${item.name}」吗？`)) return
  error.value = ''
  notice.value = ''
  try {
    await api(`r7/governance/sites/${item.id}`, { confirmed: true }, 'DELETE')
    notice.value = '站点已删除。'
    await loadGovernance()
  } catch (e) {
    error.value = e.message
  }
}

async function togglePlugin(item) {
  error.value = ''
  notice.value = ''
  try {
    const reply = await api(`r7/governance/plugins/${item.id}/toggle`, { enabled: !item.enabled })
    plugins.value = reply.plugins || []
    notice.value = `「${item.name}」已${item.enabled ? '停用' : '启用'}。`
  } catch (e) {
    error.value = e.message
  }
}

async function createBackup() {
  error.value = ''
  notice.value = ''
  if (backupPassword.value.length < 12) {
    error.value = '备份口令至少 12 位。'
    return
  }
  if (backupPassword.value !== backupPassword2.value) {
    error.value = '两次输入的备份口令不一致。'
    return
  }
  try {
    const reply = await api('r7/governance/backups', { password: backupPassword.value })
    notice.value = `备份已生成：${reply.file}（${reply.size} 字节）。口令不会被保存，请自行保管。`
    backupPassword.value = ''
    backupPassword2.value = ''
    await loadGovernance()
  } catch (e) {
    error.value = e.message
  }
}

async function restoreBackup() {
  error.value = ''
  notice.value = ''
  if (!restoreForm.value.file) {
    error.value = '请选择要恢复的备份文件。'
    return
  }
  if (!window.confirm('恢复会覆盖当前配置（账户凭据会被保留）。确定继续吗？')) return
  try {
    const reply = await api('r7/governance/backups/restore', {
      file: restoreForm.value.file,
      password: restoreForm.value.password,
      confirmed: true,
    })
    notice.value = `恢复完成：已还原 ${reply.restored.length} 个配置文件。`
    restoreForm.value = { file: '', password: '' }
    await loadGovernance()
  } catch (e) {
    error.value = e.message
  }
}

async function loadSettings() {
  try {
    const reply = await api('settings')
    settings.value = { ...DEFAULT_SETTINGS, ...(reply.settings || {}), quietHours: reply.settings?.quietHours || '' }
  } catch {
    settings.value = { ...DEFAULT_SETTINGS }
  }
}

function resetWebhookForm() {
  draftWebhook.value = { id: '', url: '', events: ['device_status', 'alert'], secret: '', enabled: true }
}

function editWebhook(hook) {
  draftWebhook.value = { ...hook, events: hook.events || ['device_status', 'alert'], secret: '' }
}

async function saveWebhook() {
  error.value = ''
  notice.value = ''
  saving.value = true
  try {
    const payload = { url: (draftWebhook.value.url || '').trim(), events: draftWebhook.value.events || [], enabled: draftWebhook.value.enabled !== false }
    if (!payload.secret) delete payload.secret
    if (!payload.url) {
      error.value = '请填写 Webhook 目标地址'
      saving.value = false
      return
    }
    const reply = draftWebhook.value.id
      ? await api(`webhooks/${draftWebhook.value.id}`, payload, 'PATCH')
      : await api('webhooks', payload)
    const saved = reply?.id ? reply : null
    if (saved) {
      webhooks.value = draftWebhook.value.id
        ? webhooks.value.map(hook => (hook.id === saved.id ? saved : hook))
        : [...webhooks.value, saved]
    } else {
      await loadWebhooks()
    }
    notice.value = draftWebhook.value.id ? 'Webhook 已更新' : 'Webhook 已创建'
    resetWebhookForm()
  } catch (e) {
    error.value = e.message
  } finally {
    saving.value = false
  }
}

async function removeWebhook(hook) {
  if (!window.confirm(`确定删除 Webhook「${hook.url}」吗？`)) return
  error.value = ''
  try {
    await api(`webhooks/${hook.id}`, undefined, 'DELETE')
    webhooks.value = webhooks.value.filter(item => item.id !== hook.id)
    notice.value = 'Webhook 已删除'
  } catch (e) {
    error.value = e.message
  }
}

async function testWebhook(hook) {
  error.value = ''
  notice.value = ''
  try {
    const reply = await api(`webhooks/${hook.id}/test`, {})
    notice.value = reply.ok
      ? '测试投递成功，投递记录已写入审计日志'
      : `测试投递失败：${reply.error || '未知原因'}`
  } catch (e) {
    error.value = e.message
  }
}

function deliveriesFor(hook) {
  return deliveries.value.filter(entry => entry.target === hook.id)
}

async function runSelfCheck() {
  checking.value = true
  selfCheckNotice.value = ''
  error.value = ''
  notice.value = ''
  const started = Date.now()
  let serverVersion = ''
  try {
    const reply = await api('health')
    serverTime.value = resolveServerTime(reply)
    serverVersion = typeof reply?.version === 'string' ? reply.version : ''
  } catch {
    serverTime.value = NaN
  }
  const responseTimes = session.requestLog.slice(-20).map(item => item.ms)
  checks.value = collectLocalChecks({ serverTime: serverTime.value, responseTimes, serverVersion })
  if (activeTab.value === 'selfcheck' && !checks.value.some(item => item.status === 'error')) {
    selfCheckNotice.value = `自检完成，耗时 ${Date.now() - started} ms。`
  }
  checking.value = false
}

function levelLabel(status) {
  return DIAGNOSTIC_LEVELS[status]?.label || status
}

async function exportDiagnostics() {
  selfCheckNotice.value = ''
  error.value = ''
  notice.value = ''
  try {
    const bundle = buildDiagnosticBundle({ serverTime: serverTime.value })
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = diagnosticFileName(bundle)
    anchor.rel = 'noopener'
    anchor.click()
    URL.revokeObjectURL(url)
    selfCheckNotice.value = '诊断包已生成。'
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
      wallboardTheme: settings.value.wallboardTheme,
    })
    if (reply?.settings) settings.value = { ...DEFAULT_SETTINGS, ...reply.settings }
    notice.value = '系统设置已保存'
  } catch (e) {
    error.value = e.message
  }
}

onMounted(async () => {
  await Promise.all([loadRoles(), loadAudit(), loadWebhooks(), loadSettings(), loadGovernance()])
  loading.value = false
})
</script>

<template>
  <section class="panel">
    <div class="panelhead">
      <div>
        <h2>系统管理</h2>
        <p>当前角色：{{ currentRole?.name || '管理员' }} · 用户、审计、Webhook 与设置</p>
      </div>
      <UiIcon name="settings" :size="18" />
    </div>

    <div v-liquid-glass class="glass-local-scene glass-content-tabs">
      <span class="glass-material" aria-hidden="true"></span>
      <div class="system-tabs glass-tab-scroll" role="tablist" aria-label="系统管理视图切换">
        <button type="button" role="tab" :aria-selected="activeTab === 'roles'" :class="{ 'is-active': activeTab === 'roles' }" @click="activeTab = 'roles'">角色与权限</button>
        <button type="button" role="tab" :aria-selected="activeTab === 'audit'" :class="{ 'is-active': activeTab === 'audit' }" @click="activeTab = 'audit'">审计日志</button>
        <button type="button" role="tab" :aria-selected="activeTab === 'webhooks'" :class="{ 'is-active': activeTab === 'webhooks' }" @click="activeTab = 'webhooks'">Webhook</button>
        <button type="button" role="tab" :aria-selected="activeTab === 'settings'" :class="{ 'is-active': activeTab === 'settings' }" @click="activeTab = 'settings'">系统设置</button>
        <button type="button" role="tab" :aria-selected="activeTab === 'selfcheck'" :class="{ 'is-active': activeTab === 'selfcheck' }" @click="activeTab = 'selfcheck'">系统自检</button>
        <button type="button" role="tab" :aria-selected="activeTab === 'flags'" :class="{ 'is-active': activeTab === 'flags' }" @click="activeTab = 'flags'">功能开关</button>
        <button type="button" role="tab" :aria-selected="activeTab === 'governance'" :class="{ 'is-active': activeTab === 'governance' }" @click="activeTab = 'governance'">系统治理</button>
        <button v-if="showOta" type="button" role="tab" :aria-selected="activeTab === 'ota'" :class="{ 'is-active': activeTab === 'ota' }" @click="activeTab = 'ota'">OTA 升级</button>
        <button type="button" role="tab" :aria-selected="activeTab === 'maturity'" :class="{ 'is-active': activeTab === 'maturity' }" @click="activeTab = 'maturity'">成熟度监控</button>
      </div>
    </div>

    <p v-if="backendError" class="m-notice warning" role="status">系统服务：{{ backendError }}</p>
    <p v-if="error" class="m-notice warning" role="alert">{{ error }}</p>
    <p v-else-if="notice" class="m-notice" role="status">{{ notice }}</p>

    <div v-if="activeTab === 'roles'" class="system-body">
      <div class="system-grid">
        <div class="system-column">
          <h3>角色与权限</h3>
          <p class="system-hint">这里显示各角色的默认权限。</p>
          <div v-if="canManageUsers" class="system-form-actions">
            <a class="m-button" href="#users">前往用户管理分配权限</a>
          </div>
          <article v-for="role in roles" :key="role.id" class="system-role">
            <strong>{{ role.label || role.name }}</strong>
            <div class="system-perms">
              <span
                v-for="permission in PERMISSIONS"
                :key="permission"
                class="system-perm"
                :class="{ 'is-on': (role.permissions || []).includes(permission) }"
              >
                {{ PERMISSION_LABELS[permission] }}
              </span>
            </div>
          </article>
        </div>
      </div>
    </div>

    <div v-else-if="activeTab === 'audit'" class="system-body">
      <p v-if="!audit.length" class="blank">暂无审计记录。</p>
      <div v-else class="system-table-wrap">
        <table class="system-table">
          <thead>
            <tr>
              <th scope="col">时间</th>
              <th scope="col">操作者</th>
              <th scope="col">动作</th>
              <th scope="col">目标</th>
              <th scope="col">结果</th>
              <th scope="col">来源</th>
              <th scope="col">备注</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="entry in audit" :key="entry.id || entry.at">
              <td class="tnum">{{ stamp(entry.at) }}</td>
              <td>{{ entry.actor || entry.user || '—' }}</td>
              <td>{{ entry.action || '—' }}</td>
              <td class="system-wrap-cell">{{ entry.target || '—' }}</td>
              <td>
                <span class="system-result" :class="entry.result === 'success' ? 'is-ok' : 'is-failed'">
                  {{ entry.result === 'success' ? '成功' : (entry.result || '失败') }}
                </span>
              </td>
              <td>{{ entry.source || '—' }}</td>
              <td class="system-wrap-cell">{{ entry.detail || '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-else-if="activeTab === 'webhooks'" class="system-body">
      <div class="system-grid">
        <div class="system-column">
          <h3>Webhook 配置</h3>
          <p v-if="!webhooks.length" class="blank">还没有配置 Webhook。</p>
          <article v-for="hook in webhooks" :key="hook.id" class="system-row system-row--stack">
            <div>
              <small>{{ hook.url }}</small>
              <small>事件：{{ (hook.events || []).join('、') }}</small>
              <small>密钥：{{ hook.secretMask ? '已配置（不回显明文）' : '未配置' }}</small>
              <small>状态：{{ hook.enabled === false ? '已停用' : '启用' }}</small>
              <small v-if="hook.lastDelivery">最近投递：{{ stamp(hook.lastDelivery) }}</small>
              <small v-if="hook.lastError" class="system-error-text">最近失败：{{ hook.lastError }}</small>
            </div>
            <div class="system-row-actions">
              <button type="button" class="system-link" @click="editWebhook(hook)">编辑</button>
              <button type="button" class="system-link" @click="testWebhook(hook)">测试发送</button>
              <button type="button" class="system-danger" @click="removeWebhook(hook)">删除</button>
            </div>
            <ul v-if="deliveriesFor(hook).length" class="system-deliveries">
              <li v-for="delivery in deliveriesFor(hook)" :key="delivery.id || delivery.at">
                <span class="tnum">{{ stamp(delivery.at) }}</span>
                <span>{{ delivery.result === 'success' ? '投递成功' : `投递失败：${delivery.detail || delivery.result}` }}</span>
              </li>
            </ul>
          </article>

          <form class="system-form" @submit.prevent="saveWebhook">
            <h4>{{ draftWebhook.id ? '编辑 Webhook' : '新增 Webhook' }}</h4>
            <label class="system-field">
              <span>目标地址</span>
              <input v-model.trim="draftWebhook.url" placeholder="https://example.internal/hook" />
            </label>
            <label class="system-field">
              <span>事件类型</span>
              <select v-model="draftWebhook.events" multiple size="4">
                <option v-for="event in WEBHOOK_EVENTS" :key="event.value" :value="event.value">{{ event.label }}</option>
              </select>
            </label>
            <label class="system-field">
              <span>签名密钥（留空表示不修改，仅写入服务端）</span>
              <input v-model="draftWebhook.secret" type="password" autocomplete="new-password" placeholder="仅写入服务端" />
            </label>
            <label class="system-field system-field--check">
              <span>启用该 Webhook</span>
              <input v-model="draftWebhook.enabled" type="checkbox" />
            </label>
            <div class="system-form-actions">
              <button type="submit" class="m-button primary" :disabled="saving">
                {{ draftWebhook.id ? '保存修改' : '创建 Webhook' }}
              </button>
              <button type="button" class="m-button" @click="resetWebhookForm">重置</button>
            </div>
            <p class="system-hint">密钥与密码不会回显，也不会写入前端日志、报表或导出文件。</p>
          </form>
        </div>
      </div>
    </div>

    <div v-else-if="activeTab === 'selfcheck'" class="system-body">
      <div class="selfcheck-actions">
        <button type="button" class="m-button primary" :disabled="checking" @click="runSelfCheck">
          {{ checking ? '正在检查…' : '立即自检' }}
        </button>
        <button type="button" class="m-button" :disabled="checking" @click="exportDiagnostics">导出诊断包</button>
      </div>
      <p v-if="selfCheckNotice" class="m-notice" role="status">{{ selfCheckNotice }}</p>
      <p v-if="!checks.length" class="blank">尚未运行自检。自检会检查网页版本、API、时间同步、最近错误和请求耗时。</p>
      <ul v-else class="selfcheck-list" role="status">
        <li v-for="check in checks" :key="check.id" :class="`is-${check.status}`">
          <div>
            <strong>{{ check.label }} · {{ levelLabel(check.status) }}</strong>
            <small>{{ check.detail }}</small>
            <small v-if="check.advice">{{ check.advice }}</small>
          </div>
        </li>
      </ul>
      <p class="system-hint">诊断包为 JSON，包含版本、指标、脱敏日志和错误码，不包含密码、令牌、Cookie、MQTT 密码或证书私钥。</p>
    </div>

    <div v-else-if="activeTab === 'governance'" class="system-body">
      <p v-if="governanceError" class="m-notice warning" role="status">系统治理：{{ governanceError }}</p>
      <div class="system-grid">
        <div class="system-governance-stack">
          <div class="system-column">
            <h3>多站点</h3>
            <p class="system-hint">站点用于区分温室、车间或地块，子用户只能看到自己名下的站点。</p>
            <form class="system-form" @submit.prevent="saveSite">
              <label class="system-field"><span>站点名称</span><input v-model.trim="siteForm.name" required placeholder="例如 一号温室" /></label>
              <label class="system-field"><span>编号</span><input v-model.trim="siteForm.code" placeholder="例如 GH-1" /></label>
              <label class="system-field"><span>位置</span><input v-model.trim="siteForm.location" placeholder="例如 A 区东侧" /></label>
              <div class="system-form-actions">
                <button type="submit" class="m-button primary">保存站点</button>
              </div>
            </form>
            <article v-for="site in sites" :key="site.id" class="system-row">
              <div>
                <strong>{{ site.name }}</strong>
                <small>{{ site.code || '无编号' }} · {{ site.location || '未填写位置' }}</small>
              </div>
              <div class="system-row-actions">
                <button type="button" class="system-danger" @click="removeSite(site)">删除</button>
              </div>
            </article>
            <p v-if="!sites.length" class="system-hint">尚未创建站点。</p>
          </div>

          <div class="system-column">
            <h3>加密备份与恢复</h3>
            <p class="system-hint">
              备份使用口令派生密钥加密并带完整性校验；导出内容已剔除口令哈希、二因素密钥与令牌。
            </p>
            <form class="system-form" @submit.prevent="createBackup">
              <label class="system-field"><span>备份口令（至少 12 位）</span><input v-model="backupPassword" type="password" autocomplete="new-password" minlength="12" /></label>
              <label class="system-field"><span>确认口令</span><input v-model="backupPassword2" type="password" autocomplete="new-password" minlength="12" /></label>
              <div class="system-form-actions">
                <button type="submit" class="m-button primary">生成备份</button>
              </div>
            </form>
            <article v-for="item in backups" :key="item.id" class="system-row">
              <div>
                <strong>{{ item.file }}</strong>
                <small>{{ item.size }} 字节 · {{ item.fileCount || 0 }} 个配置文件 · {{ stamp(item.createdAt) }}</small>
              </div>
            </article>
            <p v-if="!backups.length" class="system-hint">尚未生成备份。</p>
            <form class="system-form" @submit.prevent="restoreBackup">
              <label class="system-field">
                <span>要恢复的备份</span>
                <select v-model="restoreForm.file">
                  <option value="">请选择</option>
                  <option v-for="item in backups" :key="item.id" :value="item.file">{{ item.file }}</option>
                </select>
              </label>
              <label class="system-field"><span>备份口令</span><input v-model="restoreForm.password" type="password" autocomplete="current-password" /></label>
              <div class="system-form-actions">
                <button type="submit" class="system-danger">恢复配置</button>
              </div>
            </form>
          </div>
        </div>

        <div class="system-column">
          <h3>插件注册表</h3>
          <p class="system-hint">
            服务端开关：停用后对应模块的接口会直接拒绝请求，实时监控与设备控制属于核心能力，不可停用。
          </p>
          <article v-for="plugin in plugins" :key="plugin.id" class="system-row">
            <div>
              <strong>{{ plugin.name }}</strong>
              <small>{{ plugin.group }} · {{ plugin.description }}</small>
              <small v-if="plugin.unavailableReason">不可用原因：{{ plugin.unavailableReason }}</small>
            </div>
            <div class="system-row-actions">
              <label class="system-field system-field--check">
                <span>{{ plugin.enabled ? '已启用' : '已停用' }}</span>
                <input
                  type="checkbox"
                  :checked="plugin.enabled"
                  :disabled="plugin.core || !plugin.available"
                  :aria-label="`${plugin.name} 服务端开关`"
                  @change="togglePlugin(plugin)"
                />
              </label>
            </div>
          </article>
          <p v-if="!plugins.length" class="system-hint">插件清单为空。</p>
        </div>
      </div>
    </div>

    <div v-else-if="activeTab === 'flags'" class="system-body">
      <h3>功能开关</h3>
      <p class="system-hint">
        新功能可在这里快速停用，实时监控与设备控制属于核心能力，始终保持开启。
        开关状态只保存在本机浏览器，刷新页面后仍然生效。
      </p>
      <ul class="flag-list">
        <li v-for="name in toggleableFlags" :key="name" class="flag-row">
          <label class="system-field system-field--check">
            <span>{{ FLAG_LABELS[name] || name }}</span>
            <input
              type="checkbox"
              :checked="flags[name]"
              :aria-label="`${FLAG_LABELS[name] || name} 功能开关`"
              @change="toggleFlag(name)"
            />
          </label>
        </li>
      </ul>
      <button type="button" class="m-button" @click="resetFlags">恢复默认开关</button>
      <p class="system-hint">
        核心能力：{{ Object.keys(CORE_FLAGS).map(key => CORE_FLAGS[key]).join('、') }}（不可停用）。
      </p>
    </div>

    <div v-else-if="activeTab === 'maturity'" class="system-body">
      <ObservabilityPanel />
    </div>

    <div v-else-if="activeTab === 'ota' && showOta" class="system-body">
      <OtaUpgrade />
    </div>

    <div v-else class="system-body">
      <div class="system-settings">
        <label class="system-field">
          <span>重复提醒间隔（分钟）</span>
          <input v-model.number="settings.repeatMinutes" type="number" min="0" />
        </label>
        <label class="system-field">
          <span>升级策略（未处理分钟数）</span>
          <input v-model.number="settings.escalateMinutes" type="number" min="0" />
        </label>
        <label class="system-field">
          <span>静默时段</span>
          <input v-model.trim="settings.quietHours" placeholder="22:00-06:00，留空表示不静默" />
        </label>
        <label class="system-field system-field--check">
          <span>恢复后发送恢复通知</span>
          <input v-model="settings.recoveryNotice" type="checkbox" />
        </label>
        <label class="system-field">
          <span>大屏终端默认主题</span>
          <select v-model="settings.wallboardTheme">
            <option value="wallboard">大屏展示</option>
            <option value="dark">深色夜间值守</option>
            <option value="vision">视觉值守</option>
          </select>
        </label>
        <label class="system-field system-field--check">
          <span>告警时播放提示音</span>
          <input v-model="settings.sound" type="checkbox" />
        </label>
      </div>
      <div class="system-form-actions">
        <button type="button" class="m-button primary" @click="saveSettings">保存系统设置</button>
      </div>
      <p class="system-hint">
        平台设置保存在本机，只保存业务配置，不包含密码、令牌或证书私钥。大屏默认主题供新值守会话选用；个人主题仍保存在各自账户中，不会被其他用户覆盖。控制台版本：{{ session.version || 'dev' }}。
      </p>
    </div>
  </section>
</template>

<style scoped>
.selfcheck-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.selfcheck-list,
.flag-list {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.selfcheck-list li {
  padding: 11px 12px;
  border: 1px solid var(--app-border);
  border-left: 3px solid var(--app-accent);
  border-radius: 8px;
  background: var(--app-surface);
}

.selfcheck-list li strong,
.selfcheck-list li small {
  display: block;
}

.selfcheck-list li small {
  color: var(--app-muted);
}

.selfcheck-list li.is-warning {
  border-left-color: var(--warning);
}

.selfcheck-list li.is-error {
  border-left-color: var(--danger);
}

.selfcheck-list li.is-unknown {
  border-left-color: var(--app-muted);
}

.flag-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 44px;
  padding: 4px 12px;
  border: 1px solid var(--app-border, #dce1de);
  border-radius: 10px;
  background: var(--app-surface-2, #fafbfa);
}

.flag-row .system-field--check {
  width: 100%;
}

/* 桌面端保存按钮按内容收缩，窄屏维持整行节奏。 */
@media (min-width: 901px) {
  .system-body > .m-button {
    justify-self: start;
  }
}

</style>
