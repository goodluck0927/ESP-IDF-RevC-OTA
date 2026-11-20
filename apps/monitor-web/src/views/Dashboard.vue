<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import MetricCard from '../components/monitor/MetricCard.vue'
import EnvironmentTrend from '../components/EnvironmentTrend.vue'
import RuleChain from './RuleChain.vue'
import OtaUpgrade from './OtaUpgrade.vue'
import { api, signOut } from '../stores/session'
import { STALE_MS, age, cadence, deviceStatus, dur, endpoint, fields, names, number, sessionNote, stamp } from '../format'

const pages = [
  { id: 'overview', name: '设备总览', icon: 'grid', description: '查看现场读数、采集趋势与执行器状态' },
  { id: 'devices', name: '设备管理', icon: 'chip', description: '查看采集端点与三路继电器的最新回报' },
  { id: 'history', name: '历史曲线', icon: 'trend', description: '回放本次服务运行期间最近十分钟的现场读数' },
  { id: 'alerts', name: '运行提醒', icon: 'bell', description: '查看上报超时、连接和采集质量提醒' },
  { id: 'rules', name: '规则链', icon: 'terminal', description: '配置传感器条件触发的继电器动作规则' },
  { id: 'ota', name: 'OTA 升级', icon: 'download', description: '预检应用镜像、生成安全升级命令并记录三阶段状态' },
  { id: 'events', name: '操作记录', icon: 'terminal', description: '查看本次服务运行期间的设备控制回执' }
]

const current = ref('overview')
const search = ref('')
const searchBox = ref(null)
const guide = ref(null)
const selected = ref('lamp1')
const pending = ref(false)
const feedback = ref('')
const failure = ref(false)
const data = ref({ now: Date.now(), devices: [], sensors: [], events: [], sensorLink: false, sensorsConfigured: false })
const connected = ref(false)
const error = ref('')
const loaded = ref(false)
let timer
let active = true

const page = computed(() => pages.find(p => p.id === current.value) || pages[0])
const target = computed(() => data.value.devices.find(d => d.role === selected.value))
// 已加载过数据但本机服务当前断开：界面停留在上次快照，只标「待确认 / 上次快照」，不伪装设备离线。
const stale = computed(() => loaded.value && !connected.value)

// 四类问题分开呈现：继电器上报超时（带观测年龄）、网关订阅缺失（sensorLink 权威，不归咎端点）、
// 传感器样本过旧（更新延迟，带延迟时长）与采集值无效。浏览器/服务断开的快照语境由 stale 覆盖。
const alerts = computed(() => {
  const { devices, sensors, sensorsConfigured, sensorLink, now } = data.value
  const rows = devices.filter(d => !d.fresh).map(d => ({
    name: names[d.role],
    text: deviceStatus(d) + (d.seen ? ' · ' + age(d.seen, now) : ''),
    seen: d.seen,
    page: 'devices'
  }))
  if (!sensorLink) rows.push({ name: '采集网关', text: sensorsConfigured ? '等待遥测连接' : '尚未配置采集订阅', page: 'history' })
  else for (const s of sensors) {
    if (s.seen && now - s.seen > STALE_MS) rows.push({ name: endpoint(s), text: '更新延迟 · ' + dur(now - s.seen), seen: s.seen, page: 'devices' })
    else if (Object.values(s.readings).includes(null)) rows.push({ name: endpoint(s), text: '采集值无效', seen: s.seen, page: 'devices' })
  }
  return rows
})
const online = computed(() => data.value.devices.filter(d => d.fresh).length + data.value.sensors.filter(s => s.fresh).length)
const nodes = computed(() => {
  const boards = data.value.devices.map(d => ({
    id: d.role,
    name: names[d.role],
    kind: '继电器',
    status: stale.value && d.fresh ? '待确认' : deviceStatus(d),
    fresh: d.fresh,
    seen: d.seen,
    detail: d.state ? (d.state === 'on' ? '手动 · 开启' : '手动 · 关闭') : '等待设备状态',
    count: d.count,
    pace: cadence(d.timing)
  }))
  const sensors = data.value.sensors.map(s => ({
    id: s.id,
    name: endpoint(s),
    kind: '传感器',
    status: stale.value && s.fresh ? '待确认' : !data.value.sensorLink ? (s.seen ? '待遥测' : '等待上报') : s.fresh ? '在线' : '更新延迟',
    fresh: s.fresh,
    seen: s.seen,
    detail: Object.entries(s.readings).map(([k, v]) => `${number(v)} ${fields[k][1]}`).join(' / '),
    count: s.count,
    pace: cadence(s.timing)
  }))
  return [...boards, ...sensors]
})
const visibleNodes = computed(() => nodes.value.filter(n => current.value !== 'devices' || `${n.name} ${n.kind} ${n.id}`.toLowerCase().includes(search.value.trim().toLowerCase())))
const reports = computed(() => data.value.devices.reduce((total, d) => total + (d.count || 0), 0) + data.value.sensors.reduce((total, s) => total + (s.count || 0), 0))
const dateLabel = computed(() => new Date(data.value.now).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' }))
const connText = computed(() => connected.value ? '本机服务已连接' : loaded.value ? '正在重连本机服务' : '正在连接本机服务')
const liveText = computed(() => connected.value ? (online.value ? '现场数据持续更新中' : '等待现场数据') : loaded.value ? '当前显示最近一次读数' : '正在连接现场')
const metrics = computed(() => ['temperature', 'humidity', 'illuminance'].map(field => {
  const sensor = [...data.value.sensors].filter(s => field in s.readings).sort((a, b) => Number(b.fresh) - Number(a.fresh) || b.seen - a.seen)[0]
  const liveNow = sensor && connected.value && sensor.fresh
  // 仅在网关订阅正常且页面与服务连通时判定「更新延迟」；订阅缺失由采集网关提醒单独说明。
  const delayed = sensor && sensor.seen && connected.value && data.value.sensorLink && data.value.now - sensor.seen > STALE_MS
  const ageText = delayed ? '更新延迟 ' + dur(data.value.now - sensor.seen) : age(sensor?.seen, data.value.now)
  const pace = cadence(sensor?.timing)
  return {
    field,
    label: fields[field][0],
    unit: fields[field][1],
    value: sensor?.readings[field] ?? '—',
    caption: sensor ? (liveNow ? '实时' : '最近一次') : '待采集',
    detail: sensor ? `${endpoint(sensor)} · ${ageText}${pace ? ' · ' + pace : ''}` : '等待采集端点上报'
  }
}))
// 继电器回报节奏：观测年龄、p95 间隔与会话事实（会话变化/时钟回退），只陈述事实，不推断断电或重启。
const targetTiming = computed(() => {
  const t = target.value
  if (!t) return ''
  return [age(t.seen, data.value.now), cadence(t.timing), sessionNote(t.timing)].filter(Boolean).join(' · ')
})

function navigate(id) {
  current.value = id
  if (id !== 'devices') search.value = ''
  window.scrollTo({ top: 0, behavior: 'instant' })
}
function onKey(e) {
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target?.tagName) || e.target?.isContentEditable || document.querySelector('dialog[open]')) return
  e.preventDefault()
  searchBox.value?.focus()
}
async function refresh() {
  try {
    const snapshot = await api('dashboard')
    if (active) { data.value = snapshot; connected.value = true; error.value = ''; loaded.value = true }
  } catch (e) {
    if (active) { connected.value = false; error.value = e.message || '无法获取实时数据' }
  } finally {
    if (active) timer = setTimeout(refresh, 1000)
  }
}
async function operate(action) {
  const role = selected.value
  if (pending.value || !connected.value || !target.value?.fresh) return
  pending.value = true
  failure.value = false
  feedback.value = `等待${names[role]}回执…`
  try {
    const reply = await api(`devices/${role}/command`, { action })
    feedback.value = `${names[role]}已确认${reply.action === 'on' ? '开启' : '关闭'} · ${stamp(reply.at)}`
  } catch (e) {
    failure.value = true
    feedback.value = e.message
  } finally {
    pending.value = false
  }
}
async function logout() {
  try { await signOut() } catch (e) { error.value = e.message }
}
onMounted(() => { refresh(); window.addEventListener('keydown', onKey) })
onUnmounted(() => { active = false; clearTimeout(timer); window.removeEventListener('keydown', onKey) })
</script>
<template>
  <div class="workspace">
    <aside class="rail">
      <div class="brand">
        <span class="brandmark"><UiIcon name="leaf" :size="26"/></span>
        <div>
          <strong>智云物联空间</strong>
          <small>传感器与设备控制台</small>
        </div>
      </div>
      <div class="navtitle">工作空间</div>
      <nav aria-label="监控功能导航">
        <button
          v-for="p in pages"
          :key="p.id"
          :class="{ selected: current === p.id }"
          :aria-current="current === p.id ? 'page' : undefined"
          @click="navigate(p.id)"
        >
          <UiIcon :name="p.icon" :size="17"/>
          <span>{{ p.name }}</span>
          <span v-if="p.id === 'alerts' && alerts.length" class="counter">{{ alerts.length }}</span>
          <UiIcon v-else-if="current === p.id" class="push" name="chevron" :size="12"/>
        </button>
      </nav>
      <div class="railfoot">
        <strong><i class="dot" :class="{ ok: connected }"/>{{ connText }}</strong>
        <small>管理员 · 本地工作空间</small>
        <button class="signout" @click="logout">退出登录<UiIcon name="arrow" :size="13"/></button>
      </div>
    </aside>

    <main class="content">
      <header class="toolbar">
        <div class="crumb">控制台<UiIcon name="chevron" :size="12"/><span>{{ page.name }}</span></div>
        <div class="tools">
          <label class="search">
            <UiIcon name="search" :size="15"/>
            <input
              ref="searchBox"
              v-model="search"
              placeholder="搜索设备，回车查看"
              aria-label="搜索设备"
              @keydown.enter="navigate('devices')"
            />
            <kbd>/</kbd>
          </label>
          <button
            class="iconbutton"
            :aria-label="alerts.length ? `查看运行提醒，${alerts.length} 条待处理` : '查看运行提醒'"
            @click="navigate('alerts')"
          >
            <UiIcon name="bell" :size="19"/>
            <i v-if="alerts.length" class="indicator"/>
          </button>
        </div>
      </header>

      <div class="heading">
        <div>
          <h1>{{ page.name }}</h1>
          <p>{{ page.description }}</p>
        </div>
        <div class="datebox">
          <span class="connlabel"><i class="dot" :class="{ ok: connected }"/>{{ connText }}</span>
          <span class="datetext">{{ dateLabel }}</span>
          <button class="m-button small" @click="guide.showModal()"><UiIcon name="info" :size="13"/>接入说明</button>
        </div>
      </div>

      <div v-if="error" class="connbanner" role="status">
        <span class="connbanner-icon"><UiIcon name="wifi" :size="18"/></span>
        <div>
          <strong>{{ loaded ? '正在等待本机服务连接' : '暂时无法获取实时数据' }}</strong>
          <p>{{ error }}。连接恢复后，设备状态与现场读数会自动继续更新。</p>
        </div>
        <button class="m-button small" @click="guide.showModal()">查看接入说明<UiIcon name="arrow" :size="12"/></button>
      </div>

      <template v-if="current === 'overview'">
        <div class="livebar">
          <span><i class="dot" :class="{ ok: connected && online > 0 }"/>{{ liveText }}</span>
          <span>{{ loaded ? (connected ? '最近刷新' : '最近成功刷新') + ' ' + stamp(data.now) : '尚未刷新' }}</span>
        </div>
        <section class="metrics" aria-label="关键指标">
          <MetricCard
            v-for="m in metrics"
            :key="m.field"
            v-bind="m"
            icon="activity"
            :loading="!loaded"
          />
          <MetricCard
            label="在线设备"
            :value="online"
            unit="台"
            :caption="stale ? '上次快照' : connected ? '已上报' : '待确认'"
            :detail="`共 ${nodes.length} 台设备与端点`"
            icon="chip"
          />
          <MetricCard
            label="运行提醒"
            :value="alerts.length"
            unit="条"
            :caption="stale ? '上次快照' : '当前'"
            detail="设备连通与采集状态"
            icon="bell"
          />
        </section>
      </template>

      <div class="panels" :class="{ overview: current === 'overview' }">
        <div class="primary">
          <EnvironmentTrend
            v-if="['overview', 'history'].includes(current)"
            :sensors="data.sensors"
            :now="data.now"
          />

          <section v-if="['overview', 'devices'].includes(current)" class="panel">
            <div class="panelhead">
              <div>
                <h2>设备状态</h2>
                <p>{{ online }} 台在线 · {{ nodes.length }} 台设备与端点{{ stale ? ' · 上次快照' : '' }}</p>
              </div>
              <button v-if="current === 'overview'" class="link" @click="navigate('devices')">
                全部设备<UiIcon name="arrow" :size="13"/>
              </button>
            </div>
            <div class="tablewrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">设备</th>
                    <th scope="col">连接</th>
                    <th scope="col">最新状态</th>
                    <th scope="col">上报时间</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="n in visibleNodes" :key="n.id">
                    <td><strong>{{ n.name }}</strong><small>{{ n.kind }}</small></td>
                    <td>
                      <span class="pill" :class="{ good: n.fresh && connected }"><i class="dot" :class="{ ok: n.fresh && connected }"/>{{ n.status }}</span>
                    </td>
                    <td>{{ n.detail }}</td>
                    <td>
                      {{ stamp(n.seen) }}
                      <small v-if="n.seen">{{ age(n.seen, data.now) }}{{ n.pace ? ' · ' + n.pace : '' }}</small>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p v-if="!visibleNodes.length" class="blank">{{ search ? '没有匹配的设备' : '等待设备上报' }}</p>
          </section>

          <section v-if="current === 'alerts'" class="panel">
            <div class="panelhead">
              <h2>{{ stale ? '上次快照提醒' : '当前提醒' }}</h2>
              <span class="count">{{ alerts.length }} 条</span>
            </div>
            <button v-for="a in alerts" :key="a.name" class="listrow" @click="navigate(a.page)">
              <i class="dot amber"/><strong>{{ a.name }}</strong><span>{{ a.text }}</span><small>{{ stamp(a.seen) }}</small>
            </button>
            <p v-if="!alerts.length" class="blank">设备连接与采集状态正常</p>
          </section>

          <RuleChain v-if="current === 'rules'" />

          <OtaUpgrade v-if="current === 'ota'" />

          <section v-if="current === 'events'" class="panel">
            <div class="panelhead">
              <h2>控制回执</h2>
              <span class="count">最近 {{ data.events.length }} 条</span>
            </div>
            <div v-for="(e, i) in data.events" :key="e.at + '-' + i" class="listrow">
              <i class="dot" :class="{ ok: e.ok }"/><strong>{{ names[e.role] }}</strong><span>{{ e.action === 'on' ? '开启' : '关闭' }} · {{ e.ok ? '设备已确认' : '待核对' }}</span><small>{{ stamp(e.at) }}</small>
            </div>
            <p v-if="!data.events.length" class="blank">本次运行尚无网页开关操作</p>
          </section>
        </div>

        <aside v-if="current === 'overview'" class="controls">
          <section class="panel control">
            <div class="panelhead">
              <h2>继电器控制</h2>
              <UiIcon name="power" :size="18"/>
            </div>
            <div class="controlbody">
              <label class="m-field">
                目标设备
                <select v-model="selected" :disabled="pending" aria-label="目标设备" @change="feedback = ''">
                  <option v-for="(name, role) in names" :key="role" :value="role">{{ name }}</option>
                </select>
              </label>
              <div class="output">
                <div>
                  <small>{{ stale ? '最近回报' : '设备回报' }}</small>
                  <strong>{{ target?.state ? (target.state === 'on' ? '已开启' : '已关闭') : '等待上报' }}</strong>
                  <small v-if="targetTiming" class="paceline">{{ targetTiming }}</small>
                </div>
                <span class="pill" :class="{ good: target?.fresh && connected }">
                  <i class="dot" :class="{ ok: target?.fresh && connected }"/>{{ target ? (stale && target.fresh ? '待确认' : deviceStatus(target)) : '连接中' }}
                </span>
              </div>
              <div class="actions">
                <button class="m-button primary" :disabled="pending || !connected || !target?.fresh" @click="operate('on')">开启</button>
                <button class="m-button" :disabled="pending || !connected || !target?.fresh" @click="operate('off')">关闭</button>
              </div>
              <p class="feedback" :class="{ bad: failure }" role="status">
                {{ feedback || (target?.seen ? (stale ? '上次回报 ' : '最新回报 ') + stamp(target.seen) : '等待设备回报后可控制') }}
              </p>
            </div>
          </section>

          <section class="panel">
            <div class="panelhead">
              <h2>现场提醒</h2>
              <UiIcon name="bell" :size="17"/>
            </div>
            <div v-if="alerts.length" class="brief">
              <div v-for="a in alerts.slice(0, 3)" :key="a.name">
                <i class="dot amber"/><span>{{ a.name }}</span><small>{{ a.text }}</small>
              </div>
            </div>
            <p v-else class="blank">当前设备上报正常</p>
            <button class="footlink" @click="navigate('alerts')">查看全部提醒<UiIcon name="arrow" :size="13"/></button>
          </section>
        </aside>
      </div>

      <footer class="foot">
        <span>
          <UiIcon name="clock" :size="13"/>{{ loaded ? (connected ? '最近刷新' : '最近成功刷新') + ' ' + stamp(data.now) : '尚未刷新' }}
        </span>
        <span>本次服务运行已接收 {{ reports }} 条回报</span>
      </footer>
    </main>
  </div>

  <dialog ref="guide" aria-labelledby="guide-title" @click="e => { if (e.target === guide) guide.close() }">
    <div class="dialoghead">
      <h2 id="guide-title">设备接入说明</h2>
      <button class="iconbutton" aria-label="关闭接入说明" @click="guide.close()">
        <UiIcon name="close" :size="16"/>
      </button>
    </div>
    <ol>
      <li>
        <strong>三路独立通道</strong>
        <p>三台继电器各自通过专用 MQTT 通道上报，互不影响；最近 15 秒内有回报的设备才可操作。</p>
      </li>
      <li>
        <strong>环境遥测</strong>
        <p>环境读数来自 RevC 网关的 Modbus 采集端点；图表按接收时间保留最近十分钟，每四秒显示一个读数。</p>
      </li>
      <li>
        <strong>操作回执</strong>
        <p>网页指令只作用于所选设备，完成后在「操作记录」中显示设备确认回执。</p>
      </li>
    </ol>
    <div class="dialognote">
      <UiIcon name="shield" :size="15"/>本机控制台仅监听 127.0.0.1，登录凭证只保存在本机，不会上传。
    </div>
    <div class="dialogfoot">
      <button class="m-button primary" @click="guide.close()">我知道了</button>
    </div>
  </dialog>
</template>
