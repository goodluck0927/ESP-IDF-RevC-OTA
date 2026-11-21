<script setup>
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue'
import NetworkBanner from './components/ui/NetworkBanner.vue'
import { flagStore } from './feature-flags'
import { api, session, restore, signOut } from './stores/session'
import { can } from './permissions'
import { WORKSPACES, visibleWorkspaces as visibleWorkspacesFor, workspaceName } from './workspaces'
import { applyThemePreference, configureThemePersistence, destroyThemeManager, resetThemePreference, saveThemePreference, themeState, toggleLightDark } from './theme-manager'
import { canToggleTheme, nextWallboardPage, shouldRotateWallboard, themeDefinition } from './theme-preferences'

const LoginView = defineAsyncComponent(() => import('./views/LoginView.vue'))
const CommandPalette = defineAsyncComponent(() => import('./components/ui/CommandPalette.vue'))
const Dashboard = defineAsyncComponent(() => import('./views/Dashboard.vue'))
const PlatformView = defineAsyncComponent(() => import('./views/PlatformView.vue'))
const AnalysisView = defineAsyncComponent(() => import('./views/AnalysisView.vue'))
const ReportView = defineAsyncComponent(() => import('./views/ReportView.vue'))
const SceneView = defineAsyncComponent(() => import('./views/SceneView.vue'))
const OperationsView = defineAsyncComponent(() => import('./views/OperationsView.vue'))
const FieldOpsView = defineAsyncComponent(() => import('./views/FieldOpsView.vue'))
const VisionView = defineAsyncComponent(() => import('./views/VisionView.vue'))
const SystemView = defineAsyncComponent(() => import('./views/SystemView.vue'))
const UserManagement = defineAsyncComponent(() => import('./views/UserManagement.vue'))
const AccountView = defineAsyncComponent(() => import('./views/AccountView.vue'))
const error = ref('')
const workspace = ref('monitor')
const globalSearch = ref('')
const commandOpen = ref(false)
const accountOpen = ref(false)
const commandEnabled = ref(flagStore.isEnabled('commandPalette'))
// 服务端功能开关：管理员停用某个模块后，导航入口同步隐藏。
const pluginState = ref({})
const themeNotice = ref('')
const themeSaving = ref(false)
const clock = ref(new Date())
const reducedMotion = ref(window.matchMedia('(prefers-reduced-motion: reduce)').matches)
const pageHidden = ref(document.hidden)
let rotationTimer = null
let clockTimer = null
let flagSubscription = null
configureThemePersistence(api)

// 一级工作区清单集中在 workspaces.js，导航可见性与权限规则共用同一份定义。
const workspaces = WORKSPACES

const workspaceView = computed(() => {
  if (session.twoFactorSetupRequired && session.role === 'admin') return AccountView
  if (workspace.value === 'platform') return PlatformView
  if (workspace.value === 'analysis') return AnalysisView
  if (workspace.value === 'automation') return SceneView
  if (workspace.value === 'operations') return OperationsView
  if (workspace.value === 'field') return FieldOpsView
  if (workspace.value === 'vision') return VisionView
  if (workspace.value === 'users') return UserManagement
  if (workspace.value === 'account') return AccountView
  if (workspace.value === 'system') return SystemView
  return Dashboard
})

const visibleWorkspaces = computed(() => visibleWorkspacesFor(session, pluginState.value))


const workspaceLabel = computed(() => workspaceName(workspace.value))
const wallboard = computed(() => themeState.resolved === 'wallboard')
const currentTheme = computed(() => themeDefinition(themeState.resolved))
const clockText = computed(() => clock.value.toLocaleTimeString('zh-CN', { hour12: false }))

// 支持 #monitor / #analysis / #automation / #system 深链，PWA 快捷方式据此直达工作区。
const WORKSPACE_HASHES = ['platform', 'monitor', 'analysis', 'automation', 'operations', 'field', 'vision', 'users', 'account', 'system']

function workspaceFromHash() {
  const key = (window.location.hash || '').replace(/^#\/?/, '')
  return WORKSPACE_HASHES.includes(key) ? key : ''
}

// 切换工作区时同步地址栏，便于收藏与 PWA 快捷方式直达；不写入历史记录。
function setWorkspace(id) {
  if (session.twoFactorSetupRequired && session.role === 'admin') id = 'account'
  workspace.value = id
  const next = `#${id}`
  if (window.location.hash !== next) window.history.replaceState(null, '', next)
}

function syncRotation() {
  window.clearInterval(rotationTimer)
  window.clearInterval(clockTimer)
  rotationTimer = null
  clockTimer = null
  if (!wallboard.value || !session.user) return
  clockTimer = window.setInterval(() => { clock.value = new Date() }, 1000)
  rotationTimer = window.setInterval(() => {
    const editing = !canToggleTheme(document.activeElement)
    if (!shouldRotateWallboard({ theme: themeState.resolved, hidden: pageHidden.value, reducedMotion: reducedMotion.value, editing })) return
    setWorkspace(nextWallboardPage(workspace.value, visibleWorkspaces.value.map(item => item.id)))
  }, themeState.wallboardIntervalSeconds * 1000)
}

async function changeThemePreference(value) {
  if (themeSaving.value) return
  themeSaving.value = true
  themeNotice.value = '正在保存主题偏好…'
  try {
    const reply = await saveThemePreference(value)
    session.themePreference = reply
    themeNotice.value = '主题偏好已保存到此账户。'
  } catch (cause) {
    applyThemePreference(session.themePreference)
    themeNotice.value = `主题未保存：${cause.message}。请检查网络后重试。`
  } finally {
    themeSaving.value = false
  }
}

function onThemeShortcut(event) {
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'l' && canToggleTheme(event.target, event)) {
    event.preventDefault()
    changeThemePreference({ ...themeState, theme: ['light', 'dark'].includes(themeState.resolved) ? (themeState.resolved === 'dark' ? 'light' : 'dark') : 'light' })
    return true
  }
  return false
}

function onVisibilityChange() {
  pageHidden.value = document.hidden
}

watch(() => session.themePreference, value => {
  if (session.user && value) applyThemePreference(value)
}, { immediate: true })
watch(() => session.user, (user, previous) => {
  if (!user && previous) resetThemePreference()
})
watch([wallboard, () => themeState.wallboardIntervalSeconds, () => session.user], syncRotation)

function onHashChange() {
  const next = workspaceFromHash()
  if (next) setWorkspace(next)
}

function openUserManagement() {
  accountOpen.value = false
  setWorkspace(can(session, 'user:read') ? 'users' : 'system')
}

// 管理员重置密码后必须先改密，否则写操作会被服务端拒绝；界面直接引导到账户页。
watch(() => session.mustChangePassword, (flag) => {
  if (flag) setWorkspace('account')
})

watch(() => session.twoFactorSetupRequired, (flag) => {
  if (flag && session.role === 'admin') setWorkspace('account')
}, { immediate: true })

function onGlobalKey(event) {
  if (onThemeShortcut(event)) return
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && commandEnabled.value) {
    event.preventDefault()
    commandOpen.value = true
    return
  }
  if (event.key === 'Escape' && commandOpen.value) {
    commandOpen.value = false
    return
  }
  if (event.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target?.tagName)) {
    event.preventDefault()
    document.querySelector('.global-search input')?.focus()
  }
}

function onCommandSelect(command) {
  if (!command?.workspace) return
  setWorkspace(command.workspace)
}

async function init() {
  error.value = ''
  try {
    await restore()
    await loadPluginState()
  } catch {
    error.value = '暂时无法连接本机服务'
  }
}

// 读取服务端功能开关；读取失败时按全部启用处理，不影响监控入口。
async function loadPluginState() {
  try {
    const reply = await api('r7/governance/plugins/state')
    pluginState.value = reply.plugins || {}
  } catch {
    pluginState.value = {}
  }
}

onMounted(() => {
  init()
  syncRotation()
  window.addEventListener('keydown', onGlobalKey)
  window.addEventListener('hashchange', onHashChange)
  document.addEventListener('visibilitychange', onVisibilityChange)
  flagSubscription = flagStore.subscribe(state => {
    commandEnabled.value = state.commandPalette
    if (!state.commandPalette) commandOpen.value = false
  })
  const initial = workspaceFromHash()
  if (initial) workspace.value = initial
})
onUnmounted(() => {
  window.removeEventListener('keydown', onGlobalKey)
  window.removeEventListener('hashchange', onHashChange)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  window.clearInterval(rotationTimer)
  window.clearInterval(clockTimer)
  flagSubscription?.()
  destroyThemeManager()
})
</script>

<template>
  <div v-if="!session.ready" class="startup" role="status">
    {{ error || '正在连接本机控制台…' }}
    <button v-if="error" class="m-button" @click="init">重试</button>
  </div>
  <div v-else-if="session.user" class="app-shell">
    <header class="workspace-bar">
      <div class="workspace-brand">
        <strong>智云物联空间</strong>
        <small>{{ workspaceLabel }}</small>
      </div>
      <nav v-if="!wallboard" class="workspace-nav" aria-label="一级工作区导航">
        <button
          v-for="w in visibleWorkspaces"
          :key="w.id"
          type="button"
          :class="{ selected: workspace === w.id }"
          :aria-current="workspace === w.id ? 'page' : undefined"
          @click="setWorkspace(w.id)"
        >
          <span>{{ w.name }}</span>
        </button>
      </nav>
      <button v-if="!wallboard" type="button" class="account-menu" @click="accountOpen = !accountOpen">
        <span>{{ session.displayName || session.user }}</span>
      </button>
      <label v-if="!wallboard" class="global-search">
        <input v-model="globalSearch" type="search" placeholder="搜索设备、传感器、规则、告警或设置" aria-label="全局搜索" />
        <kbd>/</kbd>
      </label>
      <div v-if="wallboard" class="wallboard-clock">
        <small>大屏值守 · {{ currentTheme.label }} · {{ themeState.wallboardIntervalSeconds }} 秒轮播</small>
        <time :datetime="clock.toISOString()">{{ clockText }}</time>
        <button type="button" class="m-button" @click="setWorkspace('account')">退出大屏</button>
      </div>
    </header>
    <CommandPalette v-if="commandEnabled" :open="commandOpen" @close="commandOpen = false" @select="onCommandSelect" />
    <NetworkBanner />
    <Transition name="workspace-fade" mode="out-in">
      <component :is="workspaceView" :key="workspace" :global-search="globalSearch" />
    </Transition>
    <p class="theme-toast" role="status" aria-live="polite" :class="{ 'is-error': themeNotice.includes('未保存') }">{{ themeNotice }}</p>
    <div v-if="accountOpen" class="account-panel" role="dialog" aria-label="账户菜单">
      <strong>{{ session.displayName || session.user }}</strong>
      <small>{{ session.role === 'admin' ? '管理员 · 全部设备' : '子用户 · 我的设备' }}</small>
      <button v-if="can(session, 'user:read')" type="button" @click="openUserManagement">用户管理</button>
      <button type="button" @click="accountOpen = false; setWorkspace('account')">我的账户</button>
      <button type="button" @click="signOut(); accountOpen = false">退出登录</button>
    </div>
  </div>
  <LoginView v-else />
</template>

<style>
.app-shell {
  min-height: 100vh;
  background: var(--color-bg-page);
}

.workspace-bar {
  position: sticky;
  top: 0;
  z-index: 20;
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-2) var(--space-4);
  background: var(--color-bg-surface);
  border-bottom: var(--border-width) solid var(--color-border);
}

.workspace-brand {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.workspace-brand strong {
  font-size: 14px;
  color: var(--color-text-primary);
}

.workspace-brand small {
  font-size: 11px;
  color: var(--color-text-secondary);
}

.workspace-nav {
  display: flex;
  gap: 6px;
  overflow-x: auto;
  scroll-snap-type: x proximity;
  scrollbar-width: none;
}

.workspace-nav::-webkit-scrollbar {
  display: none;
}

.workspace-nav button {
  flex: 0 0 auto;
  min-height: 44px;
  padding: 0 14px;
  border: var(--border-width) solid transparent;
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--color-text-secondary);
  font-size: 13px;
  cursor: pointer;
  scroll-snap-align: center;
  transition: background-color var(--transition-normal) ease, color var(--transition-normal) ease, border-color var(--transition-normal) ease;
}

.workspace-nav button:hover {
  background: var(--color-bg-surface-3);
}

.workspace-nav button.selected {
  background: var(--color-accent-soft);
  border-color: var(--color-accent);
  color: var(--color-accent);
  font-weight: 600;
}

.global-search {
  position: relative;
  display: flex;
  align-items: center;
  margin-left: auto;
}

.global-search input {
  min-height: 44px;
  min-width: 200px;
  padding: 0 34px 0 12px;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-surface-2);
  color: var(--color-text-primary);
  font-size: 13px;
}

.global-search kbd {
  position: absolute;
  right: 10px;
  font-size: 11px;
  color: var(--color-text-secondary);
}

.account-menu {
  min-height: 44px;
  min-width: 44px;
  padding: 0 14px;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-pill);
  background: var(--color-bg-surface-2);
  color: var(--color-text-primary);
  font-size: 13px;
  cursor: pointer;
}

.account-panel {
  position: fixed;
  top: 64px;
  right: 18px;
  z-index: 40;
  display: grid;
  gap: var(--space-2);
  min-width: 220px;
  padding: var(--space-3);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-bg-surface);
  box-shadow: var(--shadow-popover);
  animation: account-in var(--transition-normal) ease;
}

.account-panel strong {
  font-size: 13px;
}

.account-panel small {
  color: var(--color-text-secondary);
  font-size: 11px;
}

.account-panel button {
  min-height: 44px;
  padding: 0 12px;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-surface-2);
  color: var(--color-text-primary);
  text-align: left;
  cursor: pointer;
}

@keyframes account-in {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}

.theme-toast:empty { display: none; }
.theme-toast { position: fixed; right: var(--space-4); bottom: var(--space-4); z-index: 60; max-width: min(420px, calc(100vw - 32px)); padding: var(--space-3); border: var(--border-width) solid var(--color-border); border-radius: var(--radius-md); background: var(--color-bg-surface); box-shadow: var(--shadow-popover); color: var(--status-online-fg); }
.theme-toast.is-error { color: var(--status-error-fg); background: var(--status-error-bg); }
.wallboard-clock button { min-height: var(--control-height); }
.workspace-fade-enter-active, .workspace-fade-leave-active { transition: opacity var(--transition-normal) ease; }
.workspace-fade-enter-from, .workspace-fade-leave-to { opacity: 0; }

@media (max-width: 860px) {
  .workspace-bar {
    flex-wrap: wrap;
    gap: 10px;
  }

  .workspace-nav {
    order: 3;
    width: 100%;
  }

  .global-search {
    margin-left: 0;
  }

  .global-search input {
    min-width: 0;
    width: 100%;
  }
}

@media (prefers-reduced-motion: reduce) {
  .workspace-nav button {
    transition: none;
  }

  .account-panel {
    animation: none;
  }
  .workspace-fade-enter-active, .workspace-fade-leave-active { transition: none; }
}
</style>
