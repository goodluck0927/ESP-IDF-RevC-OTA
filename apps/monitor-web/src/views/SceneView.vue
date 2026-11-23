<script setup>
import { liquidGlass as vLiquidGlass } from '../liquid-glass'
import { computed, defineAsyncComponent, nextTick, onMounted, ref, watch } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import { isTabNavigationKey, nextTabIndex } from '../tabs-navigation.js'
const RuleChain = defineAsyncComponent(() => import('./RuleChain.vue'))
const NotifyView = defineAsyncComponent(() => import('./NotifyView.vue'))
const SceneEditor = defineAsyncComponent(() => import('../components/scene/scene-editor.vue'))
const SceneExecutionTimeline = defineAsyncComponent(() => import('../components/scene/scene-execution-timeline.vue'))
import { api } from '../stores/session'
import { applyOrder, readOrder, writeOrder } from '../order'
import {
  EXECUTION_STRATEGIES,
  SCENE_TEMPLATES,
  actionLabel,
  buildSceneFromTemplate,
  conditionLabel,
  detectSceneConflicts,
  emptyScene,
  moveItem,
  normalizeStrategy,
  simulateScene,
  strategyLabel,
  summarizeSceneChanges,
} from '../scenes'

const scenes = ref([])
const templates = ref(SCENE_TEMPLATES)
const devices = ref([])
const readings = ref({})
const connected = ref({})
const runs = ref([])
const loading = ref(true)
const backendError = ref('')
const notice = ref('')
const error = ref('')
const saving = ref(false)
const selectedId = ref('')
const draft = ref(null)
const conflicts = ref([])
const simulation = ref(null)
const section = ref('scenes')
const sceneSearch = ref('')
const searchQuery = computed(() => sceneSearch.value.trim().toLowerCase())

const props = defineProps({
  context: { type: Object, default: () => ({}) },
})

// 自动化中心内三个子功能：场景编排、规则链、通知与值班。
const sections = [
  { id: 'scenes', name: '场景编排', description: '多步骤条件与动作编排' },
  { id: 'rules', name: '规则链', description: '传感器条件触发的继电器动作' },
  { id: 'notify', name: '通知与值班', description: '告警生命周期、通知策略与值班记录' },
]

// tablist 的 roving tabindex 与方向键导航：只有选中的 tab 可 Tab 到达，
// 方向键在 tablist 内切换选中项并把焦点带走。
const tabList = ref(null)

async function onTabKeydown(event) {
  if (!isTabNavigationKey(event.key)) return
  // 方向键不应该同时让页面横向滚动。
  event.preventDefault()
  const current = sections.findIndex(item => item.id === section.value)
  const target = nextTabIndex(current, event.key, sections.length)
  const next = sections[target]
  if (!next) return
  section.value = next.id
  await nextTick()
  tabList.value?.querySelector(`#automation-tab-${next.id}`)?.focus()
}

watch(() => props.context.metric, metric => {
  // 深链同时指向场景时以场景为准：场景页优先，避免被 metric 切到规则链。
  if (metric && !props.context?.scene) section.value = 'rules'
}, { immediate: true })

const selected = computed(() => scenes.value.find(scene => scene.id === selectedId.value) || null)
const deviceName = computed(() => {
  const map = new Map(devices.value.map(device => [device.role, device.name || device.role]))
  return role => map.get(role) || role
})
const sceneRuns = computed(() => runs.value.filter(run => run.sceneId === selectedId.value))

// 场景列表按名称、条件、动作与执行策略过滤。
const visibleScenes = computed(() => {
  const query = searchQuery.value
  if (!query) return scenes.value
  return scenes.value.filter(scene => {
    const summary = sceneSummary(scene)
    return [scene.name, summary.conditions, summary.actions, strategyLabel(scene.strategy)]
      .join(' ')
      .toLowerCase()
      .includes(query)
  })
})

// 保存前变更摘要：拿已保存的场景与当前草稿对比。
const changeSummary = computed(() => {
  if (!draft.value) return null
  const saved = selected.value
  const before = saved ? [saved] : []
  const after = [{ ...draft.value, id: saved ? saved.id : 'draft' }]
  return summarizeSceneChanges(before, after)
})
const changeLines = computed(() => {
  const changes = changeSummary.value
  if (!changes) return []
  const lines = []
  if (changes.added.length) lines.push(`新增：${changes.added.join('、')}`)
  if (changes.modified.length) lines.push(`修改：${changes.modified.join('、')}`)
  if (changes.disabled.length) lines.push(`停用：${changes.disabled.join('、')}`)
  if (changes.removed.length) lines.push(`删除：${changes.removed.join('、')}`)
  if (changes.reordered.length) lines.push(`顺序调整：${changes.reordered.join(' → ')}`)
  return lines
})

function sceneSummary(scene) {
  const conditions = (scene.conditions || []).map(condition => conditionLabel(condition, deviceName.value))
  const actions = (scene.actions || []).map(action => actionLabel(action, deviceName.value))
  return {
    conditions: conditions.join(' 且 ') || '未设置条件',
    actions: actions.join(' → ') || '未设置动作',
  }
}

function applyPayload(reply) {
  if (Array.isArray(reply?.scenes)) scenes.value = applyOrder(reply.scenes, readOrder('scenes'))
  if (Array.isArray(reply?.templates) && reply.templates.length) templates.value = reply.templates
  if (Array.isArray(reply?.runs)) runs.value = reply.runs
  backendError.value = reply?.error || ''
}

async function loadScenes() {
  try {
    const reply = await api('scenes')
    applyPayload(reply)
    applyRouteScene()
  } catch (e) {
    backendError.value = e.message
    scenes.value = []
  }
}

async function loadDevices() {
  try {
    const reply = await api('devices')
    devices.value = reply.devices || []
  } catch {
    devices.value = []
  }
}

async function loadContext() {
  try {
    const reply = await api('dashboard')
    readings.value = reply.sensors?.[0]?.readings || {}
    connected.value = Object.fromEntries((reply.devices || []).map(device => [device.role, device.connected]))
  } catch {
    readings.value = {}
    connected.value = {}
  }
}

function refreshConflicts() {
  conflicts.value = detectSceneConflicts(scenes.value)
}

function selectScene(scene) {
  selectedId.value = scene.id
  draft.value = JSON.parse(JSON.stringify(scene))
  simulation.value = null
  error.value = ''
  notice.value = ''
}

// 深链场景落地：URL 里的 scene 命中已有场景时自动选中；未命中则保持原有默认状态。
// 只在第一次命中时应用，避免后续刷新把用户手动改选的场景改回去。
let routeSceneApplied = false
function applyRouteScene() {
  if (routeSceneApplied) return
  const id = props.context?.scene
  if (!id) return
  const scene = scenes.value.find(item => item.id === id)
  if (!scene) return
  routeSceneApplied = true
  selectScene(scene)
  // 深链场景可能落在搜索结果之外：清掉搜索词并停在场景页，保证它可见。
  section.value = 'scenes'
  sceneSearch.value = ''
}

// 深链场景随 URL 变化（含浏览器前进/后退）时重新落地一次。
watch(() => props.context?.scene, id => {
  routeSceneApplied = false
  if (id) applyRouteScene()
})

function newScene() {
  selectedId.value = ''
  draft.value = emptyScene()
  simulation.value = null
  error.value = ''
  notice.value = ''
}

function useTemplate(template) {
  draft.value = buildSceneFromTemplate(template, devices.value)
  selectedId.value = ''
  simulation.value = null
  error.value = ''
  notice.value = `已按模板「${template.name}」创建草稿，保存后生效。`
}

function duplicateScene(scene) {
  draft.value = {
    ...JSON.parse(JSON.stringify(scene)),
    id: '',
    name: `${scene.name} 副本`,
  }
  selectedId.value = ''
  simulation.value = null
  error.value = ''
  notice.value = '已复制为新草稿，保存后生效。'
}

async function toggleEnabled(scene) {
  error.value = ''
  try {
    const reply = await api(`scenes/${scene.id}`, { enabled: !scene.enabled }, 'PATCH')
    const updated = reply?.name !== undefined ? reply : null
    if (updated) {
      scenes.value = scenes.value.map(item => (item.id === updated.id ? updated : item))
    } else {
      await loadScenes()
    }
    refreshConflicts()
    notice.value = scene.enabled === false ? `已启用「${scene.name}」` : `已停用「${scene.name}」`
  } catch (e) {
    error.value = e.message
  }
}

function scenePayload(source) {
  return {
    name: (source.name || '').trim(),
    conditions: (source.conditions || []).map(condition => ({ ...condition })),
    actions: (source.actions || []).map(action => ({ ...action })),
    strategy: normalizeStrategy(source.strategy),
    enabled: source.enabled !== false,
  }
}

async function saveScene() {
  if (!draft.value) return
  error.value = ''
  notice.value = ''
  const payload = scenePayload(draft.value)
  if (!payload.name) {
    error.value = '请填写场景名称'
    return
  }
  if (!payload.conditions.length) {
    error.value = '至少需要一个条件'
    return
  }
  if (!payload.actions.length) {
    error.value = '至少需要一个动作'
    return
  }
  saving.value = true
  try {
    const saved = draft.value.id
      ? await api(`scenes/${draft.value.id}`, payload, 'PATCH')
      : await api('scenes', payload)
    const scene = saved?.conditions ? saved : null
    if (scene) {
      scenes.value = scenes.value.map(item => (item.id === scene.id ? scene : item))
      if (!scenes.value.some(item => item.id === scene.id)) scenes.value = [...scenes.value, scene]
    } else {
      await loadScenes()
    }
    refreshConflicts()
    selectedId.value = scene?.id || selectedId.value
    draft.value = null
    notice.value = '场景已保存'
  } catch (e) {
    error.value = e.message
  } finally {
    saving.value = false
  }
}

async function removeScene(scene) {
  if (!window.confirm(`确定删除场景「${scene.name}」吗？该场景的历史执行记录会一并移除。`)) return
  error.value = ''
  try {
    await api(`scenes/${scene.id}`, undefined, 'DELETE')
    scenes.value = scenes.value.filter(item => item.id !== scene.id)
    writeOrder('scenes', scenes.value.map(item => item.id))
    refreshConflicts()
    if (selectedId.value === scene.id) {
      selectedId.value = ''
      draft.value = null
    }
    notice.value = `已删除「${scene.name}」`
  } catch (e) {
    error.value = e.message
  }
}

function reorder(index, offset) {
  const next = moveItem(scenes.value, index, index + offset)
  scenes.value = next
  writeOrder('scenes', next.map(scene => scene.id))
  refreshConflicts()
}

async function runSimulation() {
  if (!draft.value) return
  error.value = ''
  notice.value = ''
  // 已保存的场景走后端模拟接口，未保存草稿走本地推演，两者都不会下发真实命令。
  if (draft.value.id) {
    try {
      const reply = await api(`scenes/${draft.value.id}/test`, {})
      simulation.value = reply
      notice.value = '模拟测试完成，未改变任何真实设备'
      await loadScenes()
      return
    } catch (e) {
      error.value = e.message
      return
    }
  }
  const result = simulateScene(draft.value, {
    readings: readings.value,
    connected: connected.value,
    deviceName: deviceName.value,
  })
  simulation.value = result
  notice.value = result.matched
    ? '模拟测试完成，未改变任何真实设备'
    : '模拟测试结束：条件未满足'
}

onMounted(async () => {
  await Promise.all([loadScenes(), loadDevices(), loadContext()])
  refreshConflicts()
  loading.value = false
})
</script>

<template>
  <div v-liquid-glass class="glass-local-scene glass-content-tabs">
    <span class="glass-material" aria-hidden="true"></span>
    <nav ref="tabList" class="automation-tabs glass-tab-scroll" role="tablist" aria-label="自动化中心子功能" @keydown="onTabKeydown">
      <button
        v-for="item in sections"
        :key="item.id"
        :id="`automation-tab-${item.id}`"
        type="button"
        role="tab"
        :aria-selected="section === item.id"
        :aria-controls="`automation-panel-${item.id}`"
        :tabindex="section === item.id ? 0 : -1"
        :class="{ 'is-active': section === item.id }"
        @click="section = item.id"
      >
        <span>{{ item.name }}</span>
        <small>{{ item.description }}</small>
      </button>
    </nav>
  </div>

  <section
    class="panel glass-scene-panel"
    v-if="section === 'scenes'"
    role="tabpanel"
    :id="`automation-panel-${section}`"
    :aria-labelledby="`automation-tab-${section}`"
  >
    <div class="panelhead">
      <div>
        <h2>自动化场景中心</h2>
        <p>{{ scenes.length }} 个场景{{ searchQuery ? ` · 匹配 ${visibleScenes.length} 个` : '' }}</p>
      </div>
      <UiIcon name="puzzle" :size="18" />
    </div>

    <div class="scene-toolbar">
      <button type="button" class="m-button primary" @click="newScene">新建场景</button>
      <div class="scene-templates">
        <span class="scene-templates-label">常用模板</span>
        <button
          v-for="template in templates"
          :key="template.id || template.name"
          type="button"
          class="m-button small"
          :title="template.description || ''"
          @click="useTemplate(template)"
        >
          {{ template.name }}
        </button>
      </div>
    </div>

    <p v-if="backendError" class="m-notice warning" role="status">场景服务：{{ backendError }}</p>
    <p v-if="conflicts.length" class="m-notice warning" role="status">
      检测到 {{ conflicts.length }} 处场景冲突：{{ conflicts.map(item => item.message || item.reason).join('；') }}
    </p>
    <p v-if="error" class="m-notice warning" role="alert">{{ error }}</p>
    <p v-else-if="notice" class="m-notice" role="status">{{ notice }}</p>

    <div class="scene-layout">
      <div class="scene-list">
        <label v-liquid-glass class="scene-search glass-surface glass-tinted">
          <input
            v-model="sceneSearch"
            type="search"
            placeholder="搜索场景"
            aria-label="搜索场景"
          />
        </label>
        <p v-if="loading" class="blank" role="status">正在加载场景…</p>
        <p v-else-if="!visibleScenes.length" class="blank">
          {{ searchQuery ? '没有匹配的场景，换个关键词试试。' : '还没有场景。可从模板一键创建，或手动新建。' }}
        </p>
        <article
          v-for="scene in visibleScenes"
          :key="scene.id"
          class="scene-item"
          :class="{ 'is-active': scene.id === selectedId, 'is-disabled': scene.enabled === false }"
        >
          <button type="button" class="scene-item-main" @click="selectScene(scene)">
            <strong>{{ scene.name }}</strong>
            <span class="scene-item-desc">条件：{{ sceneSummary(scene).conditions }}</span>
            <span class="scene-item-desc">动作：{{ sceneSummary(scene).actions }}</span>
            <small>{{ strategyLabel(scene.strategy) }}</small>
          </button>
          <div class="scene-item-actions">
            <button type="button" class="scene-order" :disabled="scenes.indexOf(scene) === 0" :aria-label="`将 ${scene.name} 上移`" @click="reorder(scenes.indexOf(scene), -1)">上移</button>
            <button type="button" class="scene-order" :disabled="scenes.indexOf(scene) === scenes.length - 1" :aria-label="`将 ${scene.name} 下移`" @click="reorder(scenes.indexOf(scene), 1)">下移</button>
            <button type="button" class="scene-order" @click="duplicateScene(scene)">复制</button>
            <button type="button" class="scene-order" :aria-label="`${scene.enabled === false ? '启用' : '停用'} ${scene.name}`" @click="toggleEnabled(scene)">
              {{ scene.enabled === false ? '启用' : '停用' }}
            </button>
            <button type="button" class="scene-delete" :aria-label="`删除 ${scene.name}`" @click="removeScene(scene)">删除</button>
          </div>
        </article>
      </div>

      <div class="scene-detail">
        <template v-if="draft">
          <h3>{{ draft.id ? `编辑「${draft.name || '未命名场景'}」` : '新建场景草稿' }}</h3>
          <label class="scene-name">
            <span>场景名称</span>
            <input v-model.trim="draft.name" placeholder="例如：高温启动通风" />
          </label>
          <div class="scene-strategy">
            <label class="scene-name">
              <span>执行策略</span>
              <select v-model="draft.strategy.mode">
                <option v-for="item in EXECUTION_STRATEGIES" :key="item.value" :value="item.value">
                  {{ item.label }} · {{ item.detail }}
                </option>
              </select>
            </label>
            <label v-if="draft.strategy.mode === 'delayed'" class="scene-name">
              <span>延迟（秒）</span>
              <input type="number" min="0" :value="draft.strategy.delaySeconds" @input="draft.strategy.delaySeconds = Number($event.target.value)" />
            </label>
            <label v-if="draft.strategy.mode === 'sustained'" class="scene-name">
              <span>持续满足（分钟）</span>
              <input type="number" min="0" :value="Math.round(draft.strategy.sustainSeconds / 60)" @input="draft.strategy.sustainSeconds = Number($event.target.value) * 60" />
            </label>
            <label class="scene-name">
              <span>冷却时间（分钟）</span>
              <input type="number" min="0" :value="Math.round(draft.strategy.cooldownSeconds / 60)" @input="draft.strategy.cooldownSeconds = Number($event.target.value) * 60" />
            </label>
          </div>

          <SceneEditor :scene="draft" :devices="devices" @update="draft = $event" />

          <div class="scene-preview">
            <p class="scene-preview-title">执行预览</p>
            <p>条件：{{ (draft.conditions || []).map(condition => conditionLabel(condition, deviceName)).join(' 且 ') || '未设置' }}</p>
            <p>动作：{{ (draft.actions || []).map(action => actionLabel(action, deviceName)).join(' → ') || '未设置' }}</p>
            <p>策略：{{ strategyLabel(draft.strategy) }}</p>
          </div>

          <div v-if="changeLines.length" class="scene-preview">
            <p class="scene-preview-title">保存前变更摘要</p>
            <p v-for="line in changeLines" :key="line">{{ line }}</p>
          </div>

          <div class="scene-detail-actions">
            <button type="button" class="m-button" :disabled="saving" @click="runSimulation">模拟测试</button>
            <button type="button" class="m-button primary" :disabled="saving" @click="saveScene">
              {{ saving ? '保存中…' : '保存场景' }}
            </button>
            <button type="button" class="m-button" @click="draft = null; selectedId = ''">放弃编辑</button>
          </div>

          <SceneExecutionTimeline v-if="simulation" :steps="simulation.steps || []" title="模拟执行时间线" />
        </template>

        <template v-else-if="selected">
          <h3>「{{ selected.name }}」</h3>
          <p>条件：{{ sceneSummary(selected).conditions }}</p>
          <p>动作：{{ sceneSummary(selected).actions }}</p>
          <p>执行策略：{{ strategyLabel(selected.strategy) }}</p>
          <div class="scene-detail-actions">
            <button type="button" class="m-button primary" @click="selectScene(selected)">编辑</button>
            <button type="button" class="m-button" @click="duplicateScene(selected)">复制</button>
          </div>
          <SceneExecutionTimeline
            v-if="sceneRuns.length"
            :steps="sceneRuns.map(run => ({ id: run.id, label: run.sceneName || '执行', detail: run.result || '模拟执行', status: 'success' }))"
            title="最近执行记录"
          />
        </template>

        <p v-else class="blank">从左侧选择场景查看详情，或新建一个场景。</p>
      </div>
    </div>
  </section>

  <RuleChain
    v-else-if="section === 'rules'"
    :metric="context.metric"
    :source-device="context.device"
    role="tabpanel"
    :id="`automation-panel-${section}`"
    :aria-labelledby="`automation-tab-${section}`"
  />
  <NotifyView
    v-else
    role="tabpanel"
    :id="`automation-panel-${section}`"
    :aria-labelledby="`automation-tab-${section}`"
  />
</template>

<style scoped>
.automation-tabs button {
  flex: 0 0 auto;
  min-height: 44px;
  display: grid;
  gap: 2px;
  padding: 6px 14px;
  border: 1px solid var(--app-border);
  background: var(--app-surface);
  color: var(--app-muted);
  font-size: var(--font-xs);
  text-align: left;
  cursor: pointer;
  transition: background-color 180ms ease, border-color 180ms ease, color 180ms ease;
}

.automation-tabs button:hover {
  background: var(--app-hover);
}

.automation-tabs button.is-active {
  border-color: var(--app-accent);
  background: var(--app-accent-soft);
  color: var(--app-accent);
}

.automation-tabs button span {
  font-size: var(--font-sm);
  font-weight: 600;
}

.automation-tabs button small,
.scene-item-main small {
  color: var(--app-meta);
  font-size: var(--font-xs);
}

.automation-tabs button.is-active small {
  color: var(--app-accent);
}

.scene-toolbar {
  padding-block-start: 12px;
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
  padding: 0 18px 12px;
}

.scene-templates {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.scene-templates-label {
  color: var(--app-muted);
  font-size: var(--font-xs);
}

.scene-layout {
  display: grid;
  grid-template-columns: minmax(260px, 1fr) minmax(320px, 1.4fr);
  gap: 16px;
  padding: 0 18px 16px;
}

.scene-list {
  display: grid;
  gap: 8px;
  align-content: start;
}

.scene-item {
  display: grid;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-md);
  background: var(--app-surface);
  transition: border-color 180ms ease, background-color 180ms ease, opacity 180ms ease;
}

.scene-item.is-active {
  border-color: var(--app-accent);
  background: var(--app-accent-soft);
}

.scene-item.is-disabled {
  opacity: 0.62;
}

.scene-item-main {
  display: grid;
  gap: 4px;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  text-align: left;
}

.scene-item-main strong {
  font-size: var(--font-sm);
}

.scene-item-desc {
  color: var(--app-muted);
  font-size: var(--font-xs);
  overflow-wrap: anywhere;
}

.scene-item-actions,
.scene-detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.scene-order,
.scene-delete {
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-sm);
  background: var(--app-surface);
  color: var(--app-text);
  cursor: pointer;
  font-size: var(--font-xs);
}

.scene-order:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

@media (prefers-reduced-motion: reduce) {
  .automation-tabs button, .scene-item { transition: none; }
}

.scene-delete {
  border-color: var(--danger-border);
  background: var(--danger-soft);
  color: var(--danger);
}

.scene-detail {
  display: grid;
  gap: 12px;
  align-content: start;
  padding: 14px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-md);
  background: var(--app-surface-2);
}

.scene-detail h3 {
  margin: 0;
  font-size: var(--font-md);
}

.scene-name {
  display: grid;
  gap: 4px;
}

.scene-name span {
  color: var(--app-muted);
  font-size: var(--font-xs);
}

.scene-name :is(input, select) {
  min-height: 44px;
  width: 100%;
  padding: 0 10px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-sm);
  background: var(--app-surface);
  color: var(--app-text);
  font: inherit;
  font-size: var(--font-sm);
}

.scene-strategy {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px;
}

.scene-preview {
  display: grid;
  gap: 4px;
  padding: 10px 12px;
  border: 1px dashed var(--app-border);
  border-radius: var(--radius-sm);
  background: var(--app-surface);
}

.scene-preview p {
  margin: 0;
  color: var(--app-muted);
  font-size: var(--font-xs);
  overflow-wrap: anywhere;
}

.scene-preview-title {
  color: var(--app-text) !important;
  font-weight: 600;
}

@media (max-width: 900px) {
  .scene-layout {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
