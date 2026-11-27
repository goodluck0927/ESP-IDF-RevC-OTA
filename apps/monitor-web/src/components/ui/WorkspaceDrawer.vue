<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { captureFocus, restoreFocus } from '../../focus-restore.js'
import { buildWorkspaceHash, parseWorkspaceRoute } from '../../workspace-route.js'
import { session } from '../../stores/session.js'
import { themeState } from '../../theme-manager.js'
import { liquidGlass as vLiquidGlass } from '../../liquid-glass.js'

const props = defineProps({
  workspaces: { type: Array, required: true },
  accountOpen: { type: Boolean, default: false },
  accountError: { type: String, default: '' },
  signingOut: { type: Boolean, default: false },
})

const emit = defineEmits(['openAccount', 'logOut'])

const groups = [
  { id: 'realtime', label: '实时', ids: ['monitor', 'analysis', 'vision'] },
  { id: 'operations', label: '运营', ids: ['automation', 'operations', 'field'] },
  { id: 'management', label: '管理', ids: ['platform', 'users', 'account', 'system'] },
]

const baseWorkspaceChildren = {
  monitor: [
    { id: 'overview', name: '设备总览' },
    { id: 'devices', name: '设备管理' },
    { id: 'history', name: '历史曲线' },
    { id: 'alerts', name: '运行提醒' },
    { id: 'events', name: '操作记录' },
  ],
  analysis: [
    { id: 'trend', name: '趋势与异常' },
    { id: 'report', name: '报表中心' },
  ],
  vision: [
    { id: 'camera', name: '摄像头链路' },
    { id: 'inference', name: '推理编排' },
    { id: 'event', name: '视觉事件' },
    { id: 'review', name: '复核与统计' },
    { id: 'media', name: '媒体与存储' },
    { id: 'rules', name: '视觉规则' },
    { id: 'truth', name: '设备真实状态' },
  ],
  automation: [
    { id: 'scenes', name: '场景编排' },
    { id: 'rules', name: '规则链' },
    { id: 'alerts', name: '告警值班' },
    { id: 'inbox', name: '通知收件箱' },
    { id: 'policy', name: '通知策略' },
  ],
  operations: [
    { id: 'energy', name: '能耗与用水' },
    { id: 'strategy', name: '温室策略' },
    { id: 'ticket', name: '运维工单' },
    { id: 'health', name: '设备健康度' },
  ],
  field: [
    { id: 'qr', name: '二维码' },
    { id: 'scan', name: '扫码记录' },
    { id: 'photo', name: '现场照片' },
    { id: 'task', name: '巡检任务' },
    { id: 'route', name: '巡检路线' },
    { id: 'report', name: '巡检报告' },
  ],
  platform: [],
  users: [
    { id: 'directory', name: '用户目录' },
    { id: 'ownership', name: '设备归属' },
  ],
  account: [
    { id: 'overview', name: '账户概览' },
    { id: 'security', name: '安全设置' },
    { id: 'sessions', name: '登录会话' },
    { id: 'display', name: '显示偏好' },
  ],
  system: [
    { id: 'roles', name: '角色与权限' },
    { id: 'audit', name: '审计日志' },
    { id: 'webhooks', name: 'Webhook' },
    { id: 'settings', name: '系统设置' },
    { id: 'selfcheck', name: '系统自检' },
    { id: 'flags', name: '功能开关' },
    { id: 'governance', name: '系统治理' },
    { id: 'maturity', name: '成熟度监控' },
  ],
}

const panelRef = ref(null)
const accountPanelRef = ref(null)
const closeButtonRef = ref(null)
const open = ref(false)
const route = ref(parseWorkspaceRoute(window.location.hash))

const workspaceChildren = computed(() => {
  const children = Object.fromEntries(Object.entries(baseWorkspaceChildren)
    .map(([id, items]) => [id, items.map(item => ({ ...item }))]))
  if (session.role === 'admin') children.system.splice(7, 0, { id: 'ota', name: 'OTA 升级' })
  return children
})

const current = computed(() => {
  if (session.mustChangePassword || (session.twoFactorSetupRequired && session.role === 'admin')) return 'account'
  const id = route.value.id
  return props.workspaces.some(workspace => workspace.id === id)
    ? id
    : props.workspaces.some(workspace => workspace.id === 'monitor') ? 'monitor' : 'account'
})

const currentChildren = computed(() => workspaceChildren.value[current.value] || [])
const currentTab = computed(() => {
  const requested = route.value.tab
  if (route.value.id === current.value && currentChildren.value.some(child => child.id === requested)) return requested
  return currentChildren.value[0]?.id || ''
})
const expandedWorkspace = ref(current.value)

const groupedWorkspaces = computed(() => groups.map(group => ({
  ...group,
  items: group.ids.flatMap(id => {
    const workspace = props.workspaces.find(item => item.id === id)
    return workspace ? [{ ...workspace, children: workspaceChildren.value[id] || [] }] : []
  }),
})))

const canManageUsers = computed(() => props.workspaces.some(workspace => workspace.id === 'users'))
const wallboard = computed(() => themeState.resolved === 'wallboard')

let trigger = null
const compactMedia = window.matchMedia('(max-width: 860px)')

function onKeydown(event) {
  if (event.key === 'Escape') {
    event.preventDefault()
    open.value = false
    return
  }
  if (event.key !== 'Tab') return
  const items = [...panelRef.value?.querySelectorAll('button, [href], input, select, textarea') ?? []]
    .filter(item => !item.disabled && item.getClientRects().length)
  if (!items.length) return
  const first = items[0]
  const last = items[items.length - 1]
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  }
}

function onMediaChange(event) {
  if (!event.matches) open.value = false
}

function onHashChange() {
  route.value = parseWorkspaceRoute(window.location.hash)
}

watch(current, id => {
  expandedWorkspace.value = id
})

function select(id, tab = '') {
  if (!props.workspaces.some(workspace => workspace.id === id)) return
  window.location.hash = buildWorkspaceHash(id, tab ? { tab } : {})
  open.value = false
}

function toggleWorkspace(workspace) {
  if (!workspace.children.length) {
    select(workspace.id)
    return
  }
  expandedWorkspace.value = expandedWorkspace.value === workspace.id ? null : workspace.id
}

watch(open, async opened => {
  if (opened) {
    expandedWorkspace.value = current.value
    trigger = captureFocus()
    document.body.style.overflow = 'hidden'
    await nextTick()
    closeButtonRef.value?.focus()
    return
  }
  document.body.style.overflow = ''
  restoreFocus(trigger)
  trigger = null
}, { flush: 'post' })

watch(() => props.accountOpen, async opened => {
  if (!opened) return
  await nextTick()
  accountPanelRef.value?.querySelector('button')?.focus()
}, { flush: 'post', immediate: true })

watch(wallboard, value => {
  if (value) open.value = false
})

onMounted(() => {
  compactMedia.addEventListener('change', onMediaChange)
  window.addEventListener('hashchange', onHashChange)
})

onBeforeUnmount(() => {
  document.body.style.overflow = ''
  compactMedia.removeEventListener('change', onMediaChange)
  window.removeEventListener('hashchange', onHashChange)
  if (trigger) {
    restoreFocus(trigger)
    trigger = null
  }
})
</script>

<template>
  <button
    v-if="!wallboard"
    type="button"
    class="workspace-drawer-button"
    :aria-expanded="open"
    :aria-controls="open ? 'workspace-drawer' : undefined"
    :aria-label="open ? '关闭工作区导航' : '打开工作区导航'"
    @click="open = !open"
  >
    <span class="workspace-drawer-lines" aria-hidden="true">
      <span></span>
      <span></span>
      <span></span>
    </span>
  </button>
  <div
    v-if="accountOpen && !wallboard"
    id="workspace-account-panel"
    ref="accountPanelRef"
    v-liquid-glass
    class="account-panel glass-surface glass-tinted"
    role="group"
    aria-label="账户菜单"
  >
    <strong>{{ session.displayName || session.user }}</strong>
    <small>{{ session.role === 'admin' ? '管理员' : session.role === 'auditor' ? '审计员' : '子用户' }}</small>
    <button v-if="canManageUsers" type="button" @click="emit('openAccount', 'users')">用户管理</button>
    <button type="button" @click="emit('openAccount', 'account')">我的账户</button>
    <button type="button" :disabled="signingOut" @click="emit('logOut')">{{ signingOut ? '正在退出…' : '退出登录' }}</button>
    <span v-if="accountError" role="alert">{{ accountError }}</span>
  </div>
  <div v-if="open && !wallboard" class="drawer-backdrop" @click.self="open = false">
    <aside
      id="workspace-drawer"
      ref="panelRef"
      class="drawer-panel"
      role="dialog"
      aria-modal="true"
      aria-label="工作区导航"
      @keydown="onKeydown"
    >
      <header class="drawer-header">
        <div class="drawer-brand">
          <strong>智云物联空间</strong>
          <small>{{ session.displayName || session.user || '当前账户' }}</small>
        </div>
        <button ref="closeButtonRef" type="button" class="drawer-close" aria-label="关闭工作区导航" @click="open = false">
          <span aria-hidden="true">×</span>
        </button>
      </header>

      <div class="drawer-groups" role="group" aria-label="工作区分类">
        <section
          v-for="group in groupedWorkspaces"
          :key="group.id"
          class="drawer-section"
          :aria-label="group.label"
        >
          <p class="drawer-section-title">{{ group.label }}</p>
          <div
            v-for="workspace in group.items"
            :key="workspace.id"
            class="drawer-group"
            :class="{ expanded: expandedWorkspace === workspace.id }"
          >
            <button
              type="button"
              :aria-expanded="workspace.children.length ? expandedWorkspace === workspace.id : undefined"
              :aria-controls="workspace.children.length ? `${workspace.id}-drawer-items` : undefined"
              :aria-current="!workspace.children.length && current === workspace.id ? 'page' : undefined"
              :class="{ selected: current === workspace.id }"
              @click="toggleWorkspace(workspace)"
            >
              <span>{{ workspace.name }}</span>
              <svg v-if="workspace.children.length" viewBox="0 0 20 20" aria-hidden="true">
                <path d="M5 7.5l5 5 5-5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </button>
            <nav
              v-if="workspace.children.length"
              :id="`${workspace.id}-drawer-items`"
              class="drawer-nav"
              :aria-label="`${workspace.name}功能`"
              :inert="expandedWorkspace !== workspace.id"
            >
              <button
                v-for="(child, childIndex) in workspace.children"
                :key="child.id"
                type="button"
                :class="{ selected: current === workspace.id && currentTab === child.id }"
                :aria-current="current === workspace.id && currentTab === child.id ? 'page' : undefined"
                :style="{ '--child-index': String(childIndex) }"
                @click="select(workspace.id, child.id)"
              >
                <span>{{ child.name }}</span>
                <svg viewBox="0 0 20 20" aria-hidden="true">
                  <path d="M7 5l6 5-6 5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </button>
            </nav>
          </div>
        </section>
      </div>
    </aside>
  </div>
</template>

<style scoped>
.workspace-drawer-button {
  display: none;
  width: 44px;
  height: 44px;
  min-height: 44px;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--color-text-primary);
  cursor: pointer;
}

.workspace-drawer-lines {
  display: grid;
  gap: 4px;
  width: 20px;
}

.workspace-drawer-lines span {
  height: 2px;
  border-radius: 2px;
  background: currentColor;
}

.workspace-drawer-button:focus-visible {
  outline: 2px solid var(--color-focus);
  outline-offset: 2px;
}

.drawer-backdrop {
  position: fixed;
  inset: 0;
  z-index: 70;
  background: var(--app-overlay);
  animation: drawer-fade 160ms ease-out;
}

.drawer-panel {
  position: absolute;
  top: 0;
  right: 0;
  display: flex;
  flex-direction: column;
  width: min(86vw, 360px);
  height: 100%;
  overflow: hidden;
  border-left: 1px solid var(--app-border);
  background: var(--app-surface);
  box-shadow: var(--shadow-dialog);
  animation: drawer-enter 200ms ease-out;
}

.drawer-header {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px;
  padding: 18px 16px 12px;
  border-bottom: 1px solid var(--app-border);
  background: var(--app-surface-2);
}

.drawer-brand {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.drawer-brand strong {
  color: var(--app-text);
  font-size: 15px;
}

.drawer-brand small {
  color: var(--app-muted);
  font-size: 11px;
}

.drawer-close {
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  min-height: 44px;
  border-radius: 50%;
  color: var(--app-muted);
  background: transparent;
  font-size: 22px;
  line-height: 1;
}

.drawer-close:hover,
.drawer-close:focus-visible {
  color: var(--app-accent);
  background: var(--app-accent-soft);
}

.drawer-groups {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 12px;
  padding: 12px 10px;
  overflow-y: auto;
  border-bottom: 1px solid var(--app-border);
  background: var(--app-surface);
}

.drawer-section {
  display: grid;
  gap: 8px;
}

.drawer-section-title {
  margin: 0;
  padding: 0 12px;
  color: var(--app-muted);
  font-size: 11px;
  font-weight: 650;
  letter-spacing: .08em;
}

.drawer-group {
  display: grid;
  grid-template-rows: auto 0fr;
  overflow: hidden;
  transition: grid-template-rows 220ms ease;
}

.drawer-group.expanded {
  grid-template-rows: auto 1fr;
}

.drawer-group > button {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 0 12px;
  text-align: left;
  transition: color 160ms ease, background 160ms ease;
}

.drawer-group.expanded > button svg {
  transform: rotate(180deg);
  transition: transform 180ms ease;
}

.drawer-groups button {
  min-height: 44px;
  border-radius: 10px;
  color: var(--app-muted);
  background: transparent;
  font-size: 13px;
}

.drawer-groups button.selected,
.drawer-groups button:hover {
  color: var(--app-accent);
  background: var(--app-accent-soft);
}

.drawer-nav {
  min-height: 0;
  overflow: hidden;
  margin-left: 14px;
  padding: 6px 0 10px;
}

.drawer-group:not(.expanded) .drawer-nav {
  visibility: hidden;
}

.drawer-nav button {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 52px;
  padding: 0 12px;
  border-radius: 10px;
  color: var(--app-text);
  text-align: left;
  font-size: 14px;
  opacity: 0;
  transform: translateY(4px);
  transition: opacity 180ms ease, transform 180ms ease;
}

.drawer-group.expanded .drawer-nav button {
  opacity: 1;
  transform: translateY(0);
  transition-delay: calc(var(--child-index) * 12ms);
}

.drawer-nav button:hover,
.drawer-nav button:focus-visible,
.drawer-nav button.selected {
  color: var(--app-accent);
  background: var(--app-accent-soft);
}

.drawer-nav button.selected {
  font-weight: 650;
}

.drawer-nav button svg {
  width: 18px;
  height: 18px;
  color: currentColor;
}

button:focus-visible {
  outline: 2px solid var(--color-focus);
  outline-offset: -2px;
}

@keyframes drawer-fade {
  from { opacity: 0; }
}

@keyframes drawer-enter {
  from { transform: translateX(18px); opacity: .96; }
}

@media (prefers-reduced-motion: reduce) {
  .drawer-backdrop,
  .drawer-panel,
  .drawer-group,
  .drawer-group > button,
  .drawer-group.expanded > button svg,
  .drawer-nav button {
    animation: none;
    transition: none;
  }
}

@media (min-width: 861px) {
  .drawer-backdrop {
    display: none;
  }
}

@media (max-width: 860px) {
  .workspace-drawer-button {
    display: inline-flex;
    grid-area: 1 / 2;
    justify-self: end;
  }
}
</style>
