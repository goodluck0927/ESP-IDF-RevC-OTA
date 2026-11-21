<script setup>
import { liquidGlass as vLiquidGlass } from '../liquid-glass'
import '../styles/patterns.css'
import { computed, onMounted, ref } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import { api } from '../stores/session'
import { stamp } from '../format'

const TABS = [
  { id: 'energy', name: '能耗与用水' },
  { id: 'strategy', name: '温室策略' },
  { id: 'ticket', name: '运维工单' },
  { id: 'health', name: '设备健康度' },
]

const TICKET_STATUS = {
  pending: '待处理',
  processing: '处理中',
  waiting_device: '等待设备',
  resolved: '已解决',
  closed: '已关闭',
}

const TICKET_PRIORITY = { low: '低', normal: '普通', high: '高', critical: '紧急' }
const STRATEGY_STATUS = { draft: '草稿', published: '已发布', disabled: '已停用', archived: '已归档' }

const activeTab = ref('energy')
const loading = ref(true)
const error = ref('')
const notice = ref('')
const busy = ref('')

const energy = ref({ items: [], total: {}, reminders: [], groups: {}, note: '' })
const profiles = ref([])
const strategies = ref([])
const strategyNote = ref('')
const tickets = ref([])
const ticketCounts = ref({})
const overdue = ref(0)
const health = ref({ items: [], note: '' })

const profileForm = ref({ deviceRole: '', name: '', deviceType: 'relay', ratedPowerW: 0, energyPrice: 0, flowLpm: 0, waterPrice: 0, region: '' })
const ticketForm = ref({ title: '', type: 'manual', priority: 'normal', deviceRole: '', assignee: '', description: '' })
const strategyForm = ref({ name: '', crop: '', region: '', schedule: { start: '06:00', end: '20:00' }, targets: { temperature: { min: 18, max: 28 } }, actions: [{ kind: 'ventilation', deviceRole: '', state: 'on' }] })

const healthRows = computed(() => health.value.items || [])
const badHealth = computed(() => healthRows.value.filter(row => row.status !== 'good'))
const estimatedCost = computed(() => (energy.value.total?.energyCost || 0) + (energy.value.total?.waterCost || 0))

function numberText(value, digits = 2) {
  const number = Number(value || 0)
  return number.toFixed(digits)
}

function statusClass(status) {
  if (status === 'good') return 'is-good'
  if (status === 'warning') return 'is-warning'
  return 'is-critical'
}

async function loadEnergy() {
  const [summary, list] = await Promise.all([
    api('r7/energy/summary'),
    api('r7/energy/profiles'),
  ])
  energy.value = summary
  profiles.value = list.items || []
}

async function loadStrategies() {
  const reply = await api('r7/strategies')
  strategies.value = reply.items || []
  strategyNote.value = reply.note || ''
}

async function loadTickets() {
  const reply = await api('r7/tickets')
  tickets.value = reply.items || []
  ticketCounts.value = reply.counts || {}
  overdue.value = reply.overdue || 0
}

async function loadHealth() {
  health.value = await api('r7/health')
}

async function loadAll() {
  loading.value = true
  error.value = ''
  try {
    await Promise.all([loadEnergy(), loadStrategies(), loadTickets(), loadHealth()])
  } catch (e) {
    error.value = e.message
  } finally {
    loading.value = false
  }
}

async function saveProfile() {
  if (busy.value) return
  busy.value = 'profile'
  error.value = ''
  notice.value = ''
  try {
    await api('r7/energy/profiles', { ...profileForm.value })
    notice.value = '能耗配置已保存。'
    profileForm.value = { deviceRole: '', name: '', deviceType: 'relay', ratedPowerW: 0, energyPrice: 0, flowLpm: 0, waterPrice: 0, region: '' }
    await loadEnergy()
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = ''
  }
}

async function removeProfile(item) {
  if (busy.value) return
  if (!window.confirm(`确定删除「${item.name}」的能耗配置吗？`)) return
  busy.value = item.id
  error.value = ''
  try {
    await api(`r7/energy/profiles/${item.id}`, {}, 'DELETE')
    notice.value = '能耗配置已删除。'
    await loadEnergy()
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = ''
  }
}

async function publishStrategy(item) {
  if (busy.value) return
  if (!window.confirm(`发布后策略将对真实设备生效，确定发布「${item.name}」吗？`)) return
  busy.value = item.id
  error.value = ''
  try {
    await api(`r7/strategies/${item.id}/publish`, { confirmed: true })
    notice.value = `策略「${item.name}」已发布。`
    await loadStrategies()
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = ''
  }
}

async function simulateStrategy(item) {
  if (busy.value) return
  busy.value = item.id
  error.value = ''
  notice.value = ''
  try {
    const reply = await api(`r7/strategies/${item.id}/simulate`, {})
    const actions = (reply.actions || []).length
    notice.value = `模拟完成：命中 ${reply.matched ?? 0} 条条件，将执行 ${actions} 个动作（模拟不会下发真实命令）。`
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = ''
  }
}

async function checkConflicts(item) {
  if (busy.value) return
  busy.value = item.id
  error.value = ''
  notice.value = ''
  try {
    const reply = await api(`r7/strategies/${item.id}/conflicts`)
    const list = reply.items || reply.conflicts || []
    notice.value = list.length ? `发现 ${list.length} 处冲突：${list.map(row => row.message || row.reason).join('；')}` : '未发现冲突。'
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = ''
  }
}

async function createStrategy() {
  if (busy.value) return
  busy.value = 'strategy'
  error.value = ''
  notice.value = ''
  try {
    await api('r7/strategies', JSON.parse(JSON.stringify(strategyForm.value)))
    notice.value = '策略草稿已保存，发布后才会对真实设备生效。'
    await loadStrategies()
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = ''
  }
}

async function createTicket() {
  if (busy.value) return
  busy.value = 'ticket'
  error.value = ''
  notice.value = ''
  try {
    await api('r7/tickets', { ...ticketForm.value })
    notice.value = '工单已创建。'
    ticketForm.value = { title: '', type: 'manual', priority: 'normal', deviceRole: '', assignee: '', description: '' }
    await loadTickets()
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = ''
  }
}

async function moveTicket(item, status) {
  if (busy.value) return
  busy.value = item.id
  error.value = ''
  try {
    await api(`r7/tickets/${item.id}`, { status })
    notice.value = `工单已更新为「${TICKET_STATUS[status] || status}」。`
    await loadTickets()
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = ''
  }
}

onMounted(loadAll)
</script>

<template>
  <section class="panel opsview">
    <div class="panelhead">
      <div>
        <h2>运营与维护</h2>
        <p>能耗用水 · 温室策略 · 运维工单 · 设备健康度</p>
      </div>
      <UiIcon name="gauge" :size="18" />
    </div>

    <div v-liquid-glass class="glass-local-scene glass-content-tabs">
      <span class="glass-material" aria-hidden="true"></span>
      <nav class="ops-tabs glass-tab-scroll" role="tablist" aria-label="运营视图切换">
        <button v-for="tab in TABS" :key="tab.id" type="button" role="tab" :aria-selected="activeTab === tab.id" :class="{ 'is-active': activeTab === tab.id }" @click="activeTab = tab.id">
          {{ tab.name }}
        </button>
      </nav>
    </div>

    <p v-if="error" class="m-notice warning" role="alert">{{ error }}</p>
    <p v-else-if="notice" class="m-notice" role="status" aria-live="polite">{{ notice }}</p>
    <p v-if="loading" class="m-notice" role="status">正在加载运营数据…</p>

    <template v-if="activeTab === 'energy'">
      <div class="ops-metrics">
        <article class="ops-metric"><span>用电估算</span><strong>{{ numberText(energy.total?.energyKwh) }} <em>kWh</em></strong></article>
        <article class="ops-metric"><span>用水估算</span><strong>{{ numberText(energy.total?.waterL, 1) }} <em>L</em></strong></article>
        <article class="ops-metric"><span>成本估算</span><strong>{{ numberText(estimatedCost) }} <em>元</em></strong></article>
        <article class="ops-metric"><span>提醒</span><strong>{{ (energy.reminders || []).length }} <em>条</em></strong></article>
      </div>
      <p class="ops-note">{{ energy.note }}</p>

      <div v-if="(energy.reminders || []).length" class="ops-reminders">
        <article v-for="item in energy.reminders" :key="item.deviceRole + item.reason" class="ops-reminder" :class="item.level === 'warning' ? 'is-warning' : 'is-info'">
          <strong>{{ item.deviceRole }}</strong>
          <span>{{ item.message }}</span>
        </article>
      </div>

      <h3 class="ops-subhead">设备能耗配置</h3>
      <form class="ops-form" @submit.prevent="saveProfile">
        <label class="ops-field"><span>设备角色</span><input v-model.trim="profileForm.deviceRole" required placeholder="例如 relay-1" /></label>
        <label class="ops-field"><span>名称</span><input v-model.trim="profileForm.name" placeholder="例如 一号温室补光" /></label>
        <label class="ops-field ops-field--short"><span>设备类型</span>
          <select v-model="profileForm.deviceType">
            <option value="led">LED 灯具</option>
            <option value="pump">水泵</option>
            <option value="fan">风机</option>
            <option value="heater">加热器</option>
            <option value="relay">继电器</option>
            <option value="other">其他</option>
          </select>
        </label>
        <label class="ops-field ops-field--short"><span>额定功率 W</span><input v-model.number="profileForm.ratedPowerW" type="number" min="0" step="1" /></label>
        <label class="ops-field ops-field--short"><span>电价 元/kWh</span><input v-model.number="profileForm.energyPrice" type="number" min="0" step="0.01" /></label>
        <label class="ops-field ops-field--short"><span>流量 L/min</span><input v-model.number="profileForm.flowLpm" type="number" min="0" step="0.1" /></label>
        <label class="ops-field ops-field--short"><span>水价 元/L</span><input v-model.number="profileForm.waterPrice" type="number" min="0" step="0.01" /></label>
        <button type="submit" class="m-button primary" :disabled="busy === 'profile'">保存配置</button>
      </form>

      <div class="ops-table-wrap">
        <table class="ops-table">
          <thead><tr><th>设备</th><th>类型</th><th>功率</th><th>估算用量</th><th>估算成本</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-if="!profiles.length"><td colspan="6" class="ops-empty">尚未配置设备能耗参数，先补充额定功率与单价后才能估算用量。</td></tr>
            <tr v-for="item in profiles" :key="item.id">
              <td><strong>{{ item.name }}</strong><small>{{ item.deviceRole }}</small></td>
              <td>{{ item.deviceType }}</td>
              <td>{{ item.ratedPowerW }} W</td>
              <td>{{ numberText((energy.items.find(row => row.deviceRole === item.deviceRole) || {}).energyKwh) }} kWh</td>
              <td>{{ numberText((energy.items.find(row => row.deviceRole === item.deviceRole) || {}).energyCost) }} 元</td>
              <td><button type="button" class="ops-link" :disabled="busy === item.id" @click="removeProfile(item)">删除</button></td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>

    <template v-else-if="activeTab === 'strategy'">
      <p class="ops-note">{{ strategyNote }}</p>
      <form class="ops-form" @submit.prevent="createStrategy">
        <label class="ops-field"><span>策略名称</span><input v-model.trim="strategyForm.name" required placeholder="例如 高温启动通风" /></label>
        <label class="ops-field ops-field--short"><span>作物</span><input v-model.trim="strategyForm.crop" required placeholder="例如 番茄" /></label>
        <label class="ops-field ops-field--short"><span>区域</span><input v-model.trim="strategyForm.region" placeholder="例如 一号温室" /></label>
        <label class="ops-field ops-field--short"><span>开始 HH:mm</span><input v-model.trim="strategyForm.schedule.start" placeholder="06:00" /></label>
        <label class="ops-field ops-field--short"><span>结束 HH:mm</span><input v-model.trim="strategyForm.schedule.end" placeholder="20:00" /></label>
        <label class="ops-field ops-field--short"><span>温度下限 ℃</span><input v-model.number="strategyForm.targets.temperature.min" type="number" step="0.5" /></label>
        <label class="ops-field ops-field--short"><span>温度上限 ℃</span><input v-model.number="strategyForm.targets.temperature.max" type="number" step="0.5" /></label>
        <label class="ops-field ops-field--short"><span>动作类型</span>
          <select v-model="strategyForm.actions[0].kind">
            <option value="ventilation">通风</option>
            <option value="irrigation">灌溉</option>
            <option value="lighting">补光</option>
            <option value="heating">加热</option>
            <option value="shading">遮阳</option>
          </select>
        </label>
        <label class="ops-field ops-field--short"><span>动作设备</span><input v-model.trim="strategyForm.actions[0].deviceRole" required placeholder="例如 fan-1" /></label>
        <label class="ops-field ops-field--short"><span>动作状态</span>
          <select v-model="strategyForm.actions[0].state"><option value="on">开启</option><option value="off">关闭</option></select>
        </label>
        <button type="submit" class="m-button primary" :disabled="busy === 'strategy'">保存草稿</button>
      </form>

      <div class="ops-cards">
        <article v-if="!strategies.length" class="ops-empty">尚未创建温室策略。策略保存为草稿后需手动发布，发布前不会控制真实设备。</article>
        <article v-for="item in strategies" :key="item.id" class="ops-card">
          <header>
            <strong>{{ item.name }}</strong>
            <span class="pill" :class="item.status === 'published' ? 'good' : 'warn'">{{ STRATEGY_STATUS[item.status] || item.status }}</span>
          </header>
          <p class="ops-note">{{ item.crop }} · {{ item.region || '未指定区域' }} · {{ item.schedule?.start }}-{{ item.schedule?.end }} · 版本 {{ item.version }}</p>
          <div class="ops-card-actions">
            <button type="button" class="m-button small" :disabled="busy === item.id" @click="simulateStrategy(item)">模拟</button>
            <button type="button" class="m-button small" :disabled="busy === item.id" @click="checkConflicts(item)">冲突检查</button>
            <button type="button" class="m-button small primary" :disabled="busy === item.id" @click="publishStrategy(item)">发布</button>
          </div>
        </article>
      </div>
    </template>

    <template v-else-if="activeTab === 'ticket'">
      <div class="ops-metrics">
        <article class="ops-metric"><span>待处理</span><strong>{{ ticketCounts.pending || 0 }} <em>单</em></strong></article>
        <article class="ops-metric"><span>处理中</span><strong>{{ ticketCounts.processing || 0 }} <em>单</em></strong></article>
        <article class="ops-metric"><span>等待设备</span><strong>{{ ticketCounts.waiting_device || 0 }} <em>单</em></strong></article>
        <article class="ops-metric"><span>已逾期</span><strong>{{ overdue }} <em>单</em></strong></article>
      </div>

      <form class="ops-form" @submit.prevent="createTicket">
        <label class="ops-field"><span>工单标题</span><input v-model.trim="ticketForm.title" required placeholder="例如 补光灯不亮" /></label>
        <label class="ops-field ops-field--short"><span>类型</span>
          <select v-model="ticketForm.type"><option value="manual">人工发现</option><option value="alarm">告警</option><option value="inspection">巡检异常</option><option value="health">健康度</option></select>
        </label>
        <label class="ops-field ops-field--short"><span>优先级</span>
          <select v-model="ticketForm.priority"><option value="low">低</option><option value="normal">普通</option><option value="high">高</option><option value="critical">紧急</option></select>
        </label>
        <label class="ops-field ops-field--short"><span>设备角色</span><input v-model.trim="ticketForm.deviceRole" placeholder="可留空" /></label>
        <label class="ops-field ops-field--short"><span>负责人</span><input v-model.trim="ticketForm.assignee" placeholder="可留空" /></label>
        <button type="submit" class="m-button primary" :disabled="busy === 'ticket'">创建工单</button>
      </form>

      <div class="ops-table-wrap">
        <table class="ops-table">
          <thead><tr><th>标题</th><th>状态</th><th>优先级</th><th>设备</th><th>创建时间</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-if="!tickets.length"><td colspan="6" class="ops-empty">暂无运维工单。工单可由告警、巡检异常、健康度或人工发现创建。</td></tr>
            <tr v-for="item in tickets" :key="item.id">
              <td><strong>{{ item.title }}</strong><small>{{ item.description || '无备注' }}</small></td>
              <td><span class="pill" :class="item.status === 'resolved' || item.status === 'closed' ? 'good' : 'warn'">{{ TICKET_STATUS[item.status] || item.status }}</span></td>
              <td>{{ TICKET_PRIORITY[item.priority] || item.priority }}</td>
              <td>{{ item.deviceRole || '—' }}</td>
              <td>{{ stamp(item.createdAt) }}</td>
              <td class="ops-row-actions">
                <button v-if="item.status === 'pending'" type="button" class="ops-link" :disabled="busy === item.id" @click="moveTicket(item, 'processing')">开始处理</button>
                <button v-if="item.status === 'processing'" type="button" class="ops-link" :disabled="busy === item.id" @click="moveTicket(item, 'resolved')">标记已解决</button>
                <button v-if="item.status === 'resolved'" type="button" class="ops-link" :disabled="busy === item.id" @click="moveTicket(item, 'closed')">关闭</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>

    <template v-else>
      <p class="ops-note">{{ health.note }}</p>
      <div class="ops-table-wrap">
        <table class="ops-table">
          <thead><tr><th>对象</th><th>评分</th><th>状态</th><th>最近上报</th><th>失败次数</th><th>建议</th></tr></thead>
          <tbody>
            <tr v-if="!healthRows.length"><td colspan="6" class="ops-empty">尚未发现可评估的设备或采集端点。</td></tr>
            <tr v-for="row in healthRows" :key="row.kind + row.id">
              <td><strong>{{ row.name }}</strong><small>{{ row.kind === 'sensor' ? '采集端点' : '继电器' }} · {{ row.id }}</small></td>
              <td class="ops-score">{{ row.score }}</td>
              <td><span class="pill" :class="statusClass(row.status)">{{ row.status === 'good' ? '正常' : row.status === 'warning' ? '警告' : '异常' }}</span></td>
              <td>{{ row.lastSeen ? stamp(row.lastSeen) : '从未上报' }}</td>
              <td>{{ row.failureCount || 0 }}</td>
              <td class="ops-advice">{{ row.advice }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="badHealth.length" class="ops-note">共 {{ badHealth.length }} 项需要关注；健康度只反映连接与回执等可解释指标，不会自动下发控制命令。</p>
    </template>
  </section>
</template>

<style>
.opsview { display: block; }
.ops-metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; padding: 0 18px 12px; }
.ops-metric { gap: 6px; }
.ops-metric span { font-size: var(--font-xs); color: var(--app-muted); }
.ops-metric strong { font-size: 22px; font-variant-numeric: tabular-nums; letter-spacing: -0.01em; }
.ops-metric em { font-style: normal; font-size: 12px; font-weight: 500; color: var(--app-muted); }
.ops-note { margin: 0 18px 12px; font-size: var(--font-xs); color: var(--app-muted); line-height: 1.7; }
.ops-subhead { margin: 6px 18px 10px; font-size: 13px; }
.ops-reminders { display: grid; gap: 8px; padding: 0 18px 12px; }
.ops-reminder { display: grid; gap: 4px; padding: 10px 12px; border: 1px solid var(--app-border); border-left-width: 3px; border-radius: 10px; background: var(--app-surface); font-size: var(--font-xs); }
.ops-reminder.is-warning { border-left-color: var(--warn, #d9a441); }
.ops-reminder.is-info { border-left-color: var(--app-accent); }
.ops-field { min-width: 190px; flex-basis: 190px; }
.ops-row-actions { display: flex; gap: 6px; }
.ops-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; padding: 0 18px 18px; }
.ops-card header { display: flex; gap: 8px; align-items: center; justify-content: space-between; }
.ops-card-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.ops-score { font-variant-numeric: tabular-nums; font-weight: 600; }
.ops-advice { white-space: normal !important; color: var(--app-muted); line-height: 1.6; }
</style>
