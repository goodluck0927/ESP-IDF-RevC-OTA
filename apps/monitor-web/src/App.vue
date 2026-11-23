<script setup>
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import NetworkBanner from './components/ui/NetworkBanner.vue'
import WorkspaceLoadState from './components/ui/WorkspaceLoadState.vue'
import { clearWorkspaceReload, workspaceRecoveryKey, workspaceReloadMarker } from './workspace-recovery.js'
import { buildWorkspaceHash, parseWorkspaceRoute } from './workspace-route.js'
import { network } from './offline.js'
import { flagStore } from './feature-flags'
import { api, session, restore, signOut } from './stores/session'
import { visibleWorkspaces as visibleWorkspacesFor, workspaceName } from './workspaces'
import { applyThemePreference, configureThemePersistence, destroyThemeManager, resetThemePreference, saveThemePreference, themeState } from './theme-manager'
import { canToggleTheme, nextWallboardPage, themeDefinition } from './theme-preferences'

import { liquidGlass as vLiquidGlass } from './liquid-glass'
import { glassDrag as vGlassDrag } from './glass-drag'

const LoginView = defineAsyncComponent(() => import('./views/LoginView.vue'))
const CommandPalette = defineAsyncComponent(() => import('./components/ui/CommandPalette.vue'))
function loadWorkspace(loader) {
  return defineAsyncComponent({
    async loader() {
      const recoveryKey = workspaceRecoveryKey(window.location)
      const previousMarker = workspaceReloadMarker(recoveryKey)
      const component = await loader()
      clearWorkspaceReload(recoveryKey, previousMarker)
      return component
    },
    loadingComponent: WorkspaceLoadState,
    errorComponent: WorkspaceLoadState,
    delay: 0,
    timeout: 15_000,
  })
}

const Dashboard = loadWorkspace(() => import('./views/Dashboard.vue'))
const PlatformView = loadWorkspace(() => import('./views/PlatformView.vue'))
const AnalysisView = loadWorkspace(() => import('./views/AnalysisView.vue'))
const SceneView = loadWorkspace(() => import('./views/SceneView.vue'))
const OperationsView = loadWorkspace(() => import('./views/OperationsView.vue'))
const FieldOpsView = loadWorkspace(() => import('./views/FieldOpsView.vue'))
const VisionView = loadWorkspace(() => import('./views/VisionView.vue'))
const SystemView = loadWorkspace(() => import('./views/SystemView.vue'))
const UserManagement = loadWorkspace(() => import('./views/UserManagement.vue'))
const AccountView = loadWorkspace(() => import('./views/AccountView.vue'))
const error = ref('')
const route = ref(readWorkspace())
const restoring = ref(false)
const accountButton = ref(null)
const accountPanel = ref(null)
const workspaceNav = ref(null)
const signingOut = ref(false)
const accountError = ref('')
const commandOpen = ref(false)
// 会话内的动态命令（设备、场景）：面板首次打开时才拉取，静态导航命令先行可用。
const commandTargets = ref([])
let commandTargetsUser = ''
let commandTargetsLoading = false
const accountOpen = ref(false)
const commandEnabled = ref(flagStore.isEnabled('commandPalette'))
// 服务端功能开关：管理员停用某个模块后，导航入口同步隐藏。
const pluginState = ref({})
const themeNotice = ref('')
const themeSaving = ref(false)
const clock = ref(new Date())
const reducedMotion = ref(false)
const pageHidden = ref(document.hidden)
let rotationTimer = null
let clockTimer = null
let flagSubscription = null
let stopMotionWatch = null
configureThemePersistence(api)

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
const workspace = computed(() => {
  if (session.mustChangePassword || (session.twoFactorSetupRequired && session.role === 'admin')) return 'account'
  return visibleWorkspaces.value.find(item => item.id === route.value.id)?.id
    || visibleWorkspaces.value.find(item => item.id === 'monitor')?.id
    || 'account'
})
const isMonitorView = computed(() => workspaceView.value === Dashboard)
const workspaceProps = computed(() => {
  if (isMonitorView.value) {
    return {
      hasAnalysisWorkspace: visibleWorkspaces.value.some(item => item.id === 'analysis'),
      // 深链指定的设备：命中已配置设备时由监控页自动选中。
      device: route.value.device,
    }
  }
  if (workspaceView.value === SceneView) return { context: route.value }
  if (workspaceView.value === AnalysisView) return { canOpenAutomation: visibleWorkspaces.value.some(item => item.id === 'automation'), onOpenRules: openRelatedRules }
  if (workspaceView.value === SystemView) {
    return { canManageUsers: session.role === 'admin' && visibleWorkspaces.value.some(item => item.id === 'users') }
  }
  return {}
})

watch(workspace, () => {
  nextTick(() => workspaceNav.value?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }))
}, { flush: 'post' })

watch([workspace, visibleWorkspaces, () => session.user, () => route.value.id], () => {
  if (session.user && workspace.value !== route.value.id) setWorkspace(workspace.value, {}, true)
}, { flush: 'post' })


const workspaceLabel = computed(() => workspaceName(workspace.value))
const wallboard = computed(() => themeState.resolved === 'wallboard')
const currentTheme = computed(() => themeDefinition(themeState.resolved))
const clockText = computed(() => clock.value.toLocaleTimeString('zh-CN', { hour12: false }))

function readWorkspace() {
  return parseWorkspaceRoute(window.location.hash)
}

function setWorkspace(id, context = {}, replace = false) {
  if (!visibleWorkspaces.value.some(item => item.id === id)) return
  const next = buildWorkspaceHash(id, context)
  if (window.location.hash !== next) window.history[replace ? 'replaceState' : 'pushState'](null, '', next)
  onHashChange()
}

function openRelatedRules(context) {
  setWorkspace('automation', context)
}

function syncRotation() {
  clearInterval(rotationTimer)
  clearInterval(clockTimer)
  rotationTimer = null
  clockTimer = null
  if (!wallboard.value || !session.user) return
  clockTimer = setInterval(() => { clock.value = new Date() }, 1000)
  rotationTimer = setInterval(() => {
    if (themeState.resolved !== 'wallboard' || pageHidden.value || reducedMotion.value || !canToggleTheme(document.activeElement)) return
    setWorkspace(nextWallboardPage(workspace.value, visibleWorkspaces.value.map(item => item.id)), {}, true)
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
  if (user !== previous) {
    // 换人后上一位用户的设备与场景立即失效：面板先清空，下次打开重新拉取。
    commandTargets.value = []
    commandTargetsUser = ''
  }
  if (!user && previous) {
    resetThemePreference()
    closeAccount(false)
    commandOpen.value = false
    window.history.replaceState(null, '', '#monitor')
    onHashChange()
  }
})
watch([wallboard, () => themeState.wallboardIntervalSeconds, () => session.user], syncRotation)

function onHashChange() {
  route.value = readWorkspace()
}

async function toggleAccount() {
  if (accountOpen.value) return closeAccount()
  accountError.value = ''
  accountOpen.value = true
  await nextTick()
  accountPanel.value?.querySelector('button')?.focus()
}

function closeAccount(restoreFocus = true) {
  accountOpen.value = false
  if (restoreFocus) accountButton.value?.focus()
}

function openAccountPage(id) {
  closeAccount()
  setWorkspace(id)
}

async function logOut() {
  signingOut.value = true
  accountError.value = ''
  try {
    await signOut()
    await nextTick()
    document.querySelector('input[autocomplete="username"]')?.focus()
  } catch (cause) {
    accountError.value = cause.message
  } finally {
    signingOut.value = false
  }
}

function onGlobalKey(event) {
  if (event.key === 'Escape' && accountOpen.value) {
    event.preventDefault()
    closeAccount()
    return
  }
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
  if (event.key === '/' && !event.defaultPrevented && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing) {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target?.tagName) || event.target?.isContentEditable || accountOpen.value || commandOpen.value || document.querySelector('dialog[open]')) return
    const input = document.querySelector('.scene-search input')
    if (!input?.getClientRects().length) return
    event.preventDefault()
    input.focus()
  }
}

function onCommandSelect(command) {
  if (!command?.workspace) return
  // 静态导航命令没有 target，只切工作区；动态目标命令带上定位参数，
  // 让工作区视图把具体设备或场景选中。
  const target = command.target || {}
  const context = {}
  if (target.device) context.device = target.device
  if (target.scene) context.scene = target.scene
  setWorkspace(command.workspace, context)
}

// 拉取会话内的设备与场景，作为命令面板的动态命令。
// 动态 import：目标模块只在面板首次打开时载入，不进首屏分块。
async function loadCommandTargets() {
  if (commandTargetsLoading) return
  commandTargetsLoading = true
  try {
    const mod = await import('./command-targets.js')
    const user = session.user || ''
    // 换人登录后上一位用户的目标不再适用，强制重新拉取。
    const commands = user === commandTargetsUser
      ? await mod.loadTargetCommands()
      : await mod.refreshTargetCommands()
    commandTargetsUser = user
    commandTargets.value = commands
  } catch {
    // 目标拉取失败：面板退化为只有静态导航命令，不报错、不阻塞使用。
    commandTargets.value = []
  } finally {
    commandTargetsLoading = false
  }
}

watch(commandOpen, open => {
  if (open) loadCommandTargets()
})

async function init() {
  if (restoring.value) return
  restoring.value = true
  error.value = ''
  try {
    await restore()
  } catch {
    error.value = '暂时无法连接本机服务'
  } finally {
    restoring.value = false
  }
}

watch(() => network.online, online => {
  if (online && !session.ready) init()
})

watch(() => session.user, async (user, _, onCleanup) => {
  let current = true
  onCleanup(() => { current = false })
  pluginState.value = {}
  if (!user) return
  try {
    const reply = await api('r7/governance/plugins/state')
    if (current && session.user === user) pluginState.value = reply.plugins || {}
  } catch {
    // 功能开关暂不可读时继续按会话权限显示页面。
  }
}, { immediate: true })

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
  stopMotionWatch = () => {}
  import('./rm.js').then(mod => {
    stopMotionWatch = mod.watchReducedMotion(reducedMotion, syncRotation, () => stopMotionWatch)
  }, () => {})
})
onUnmounted(() => {
  stopMotionWatch()
  stopMotionWatch = null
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
    {{ !network.online ? '网络已断开，恢复连接后会自动重试。' : error || '正在连接本机控制台…' }}
    <button v-if="error && network.online" class="m-button" @click="init">重试</button>
  </div>
  <div v-else-if="session.user" class="app-shell">
    <header class="workspace-bar" :class="{ 'workspace-scene': !wallboard }">
      <div class="workspace-brand">
        <strong>智云物联空间</strong>
        <small>{{ workspaceLabel }}</small>
      </div>
      <div v-if="!wallboard" v-liquid-glass class="workspace-nav-frame glass-surface">
        <nav ref="workspaceNav" v-glass-drag="setWorkspace" class="workspace-nav" aria-label="一级工作区导航">
          <button
            v-for="w in visibleWorkspaces"
            :key="w.id"
            :data-workspace="w.id"
            type="button"
            :class="{ selected: workspace === w.id }"
            :aria-current="workspace === w.id ? 'page' : undefined"
            @click="setWorkspace(w.id)"
          >
            <span>{{ w.name }}</span>
          </button>
        </nav>
      </div>
      <button v-if="!wallboard" ref="accountButton" v-liquid-glass type="button" class="account-menu glass-surface"
        :aria-expanded="accountOpen" :aria-controls="accountOpen ? 'workspace-account-panel' : undefined" @click="toggleAccount">
        <span>{{ session.displayName || session.user }}</span>
      </button>
      <div v-if="wallboard" class="wallboard-clock">
        <small>大屏值守 · {{ currentTheme.label }} · {{ themeState.wallboardIntervalSeconds }} 秒轮播</small>
        <time :datetime="clock.toISOString()">{{ clockText }}</time>
        <button type="button" class="m-button" @click="setWorkspace('account')">退出大屏</button>
      </div>
      <div v-if="accountOpen" id="workspace-account-panel" ref="accountPanel" v-liquid-glass class="account-panel glass-surface glass-tinted" role="group" aria-label="账户菜单">
        <strong>{{ session.displayName || session.user }}</strong>
        <small>{{ session.role === 'admin' ? '管理员' : session.role === 'auditor' ? '审计员' : '子用户' }}</small>
        <button v-if="visibleWorkspaces.some(item => item.id === 'users')" type="button" @click="openAccountPage('users')">用户管理</button>
        <button type="button" @click="openAccountPage('account')">我的账户</button>
        <button type="button" :disabled="signingOut" @click="logOut">{{ signingOut ? '正在退出…' : '退出登录' }}</button>
        <span v-if="accountError" role="alert">{{ accountError }}</span>
      </div>
    </header>
    <CommandPalette v-if="commandEnabled" :open="commandOpen" :dynamic-commands="commandTargets" @close="commandOpen = false" @select="onCommandSelect" />
    <NetworkBanner />
    <!-- 工作区允许多个根节点，切换不能等待旧视图的退场回调。 -->
    <component :is="workspaceView" :key="workspace" v-bind="workspaceProps" />
    <p class="theme-toast" role="status" aria-live="polite" :class="{ 'is-error': themeNotice.includes('未保存') }">{{ themeNotice }}</p>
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
  min-width: 0;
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

.account-menu {
  margin-inline-start: auto;
  flex: 0 0 auto;
  max-width: 12rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
  position: absolute;
  top: calc(100% + 4px);
  right: var(--space-4);
  z-index: 40;
  display: grid;
  gap: var(--space-2);
  width: min(260px, calc(100vw - 36px));
  box-sizing: border-box;
  overflow-wrap: anywhere;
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

@media (max-width: 860px) {
  .workspace-bar {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 6px 10px;
  }

  .workspace-nav-frame {
    grid-area: 2 / 1 / 3 / -1;
    width: 100%;
  }

  .account-menu { grid-area: 1 / 2; justify-self: end; max-width: min(42vw, 12rem); }
  .workspace-brand { overflow-wrap: anywhere; }
}

@media (prefers-reduced-motion: reduce) {
  .workspace-nav button {
    transition: none;
  }

  .account-panel {
    animation: none;
  }
}
</style>
