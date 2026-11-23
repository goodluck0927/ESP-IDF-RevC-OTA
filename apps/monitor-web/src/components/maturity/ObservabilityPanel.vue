<script setup>
import '../../styles/maturity.css'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { api } from '../../stores/session.js'
import { stamp } from '../../format.js'
import { createLoadCoordinator, loadFailureMessage, readableError } from '../../observability-panel-state.js'

let alive = true
const requests = new AbortController()
const loading = ref(false)
const loads = createLoadCoordinator(pending => {
  if (alive) loading.value = pending
})
const error = ref('')
const notice = ref('')
const overview = ref(null)
const security = ref(null)
const lifecycle = ref(null)
const recovery = ref(null)
const ai = ref(null)
const drillForm = ref({ file: '', password: '' })
const cameraId = ref('')
const modelId = ref('')
// 两个语义无关的操作各自持有进行中状态：互不覆盖、互不禁用，同一个操作不可重入。
const drillBusy = ref(false)
const cameraBusy = ref(false)
const health = computed(() => overview.value?.health || {})
const dimensions = computed(() => health.value?.dimensions || {})
const requestsMetrics = computed(() => overview.value?.requests || {})
const inference = computed(() => overview.value?.vision?.metrics?.throughput || {})
const version = computed(() => overview.value?.version || 'dev')
const dimensionList = computed(() => [
  { id: 'devices', name: '设备在线率', value: dimensions.value.devices?.rate, score: dimensions.value.devices?.score },
  { id: 'data', name: '当前数据完整率', value: dimensions.value.data?.rate, score: dimensions.value.data?.score },
  { id: 'inference', name: '推理任务可用率', value: dimensions.value.inference?.rate, score: dimensions.value.inference?.score },
  { id: 'alerts', name: '告警处理率', value: dimensions.value.alerts?.rate, score: dimensions.value.alerts?.score },
  { id: 'storage', name: '存储健康度', score: dimensions.value.storage?.score },
])

function percent(value) {
  return value === null || value === undefined ? '未知' : `${(Number(value) * 100).toFixed(1)}%`
}

function metric(value, suffix = '') {
  return value === null || value === undefined ? '暂无真实数据' : `${value}${suffix}`
}

async function performLoad(token) {
  if (!alive || !token.isCurrent()) return
  error.value = ''
  const signal = requests.signal
  const results = await Promise.allSettled([
    api('r10/observability/overview', undefined, 'GET', { signal }),
    api('r10/observability/security', undefined, 'GET', { signal }),
    api('r10/observability/lifecycle', undefined, 'GET', { signal }),
    api('r10/recovery/overview', undefined, 'GET', { signal }),
    api('r10/ai/overview', undefined, 'GET', { signal }),
  ])
  // 卸载或代次失效后，旧响应一个字段都不能写回。
  if (!alive || !token.isCurrent()) return
  const failure = loadFailureMessage(results)
  if (failure) error.value = failure
  if (results[0].status === 'fulfilled') overview.value = results[0].value
  if (results[1].status === 'fulfilled') security.value = results[1].value
  if (results[2].status === 'fulfilled') lifecycle.value = results[2].value
  if (results[3].status === 'fulfilled') recovery.value = results[3].value
  if (results[4].status === 'fulfilled') ai.value = results[4].value
}

function load({ afterWrite = false } = {}) {
  if (!alive) return Promise.resolve()
  return loads.start(performLoad, { afterWrite })
}

async function runDrill() {
  if (!alive) return
  if (drillBusy.value) {
    notice.value = '恢复演练正在执行中，请稍候再试。'
    return
  }
  if (!window.confirm('在隔离临时目录执行恢复演练，不覆盖线上配置。确定继续吗？')) return
  drillBusy.value = true
  error.value = ''
  try {
    const reply = await api('r10/recovery/drills', {
      ...drillForm.value, scope: 'config', confirmed: true,
    }, 'POST', { signal: requests.signal })
    if (!alive) return
    notice.value = reply.status === 'passed'
      ? `隔离恢复演练通过，耗时 ${reply.durationMs}ms，未修改生产配置。`
      : `演练未通过：${(reply.failedSteps || []).map(item => item.reason || item).join('；')}`
    drillForm.value.password = ''
    // 写入成功后必须有一轮在成功之后发出的读取；若旧读取在飞，先等它结束再补刷。
    await load({ afterWrite: true })
  } catch (err) {
    if (!alive) return
    error.value = readableError(err, '恢复演练请求失败，请稍后重试。')
  } finally {
    if (alive) drillBusy.value = false
  }
}

async function recoverCamera() {
  if (!alive) return
  if (cameraBusy.value) {
    notice.value = '摄像头恢复检查正在执行中，请稍候再试。'
    return
  }
  if (!cameraId.value || !window.confirm('将对选定摄像头发起一次真实恢复检查，确定继续吗？')) return
  cameraBusy.value = true
  error.value = ''
  try {
    const reply = await api('r10/recovery/actions', {
      kind: 'camera', cameraId: cameraId.value, confirmed: true, reason: '管理员手动恢复检查',
    }, 'POST', { signal: requests.signal })
    if (!alive) return
    notice.value = reply.status === 'recovered' ? '摄像头已确认恢复。' : '恢复动作已记录，设备仍待确认；未将其标为成功。'
    await load({ afterWrite: true })
  } catch (err) {
    if (!alive) return
    error.value = readableError(err, '摄像头恢复检查请求失败，请稍后重试。')
  } finally {
    if (alive) cameraBusy.value = false
  }
}

onMounted(() => { void load() })
onBeforeUnmount(() => {
  alive = false
  requests.abort()
  loads.cancel()
})
</script>

<template>
  <section class="maturity" aria-labelledby="maturity-title">
    <header class="maturity-head">
      <div>
        <h3 id="maturity-title">系统成熟度与可观测性</h3>
        <p>第十轮 · 运行健康、恢复演练与 AI 运营记录。未知指标不参与健康分平均。</p>
      </div>
      <button class="m-button" type="button" :disabled="loading" @click="load()">{{ loading ? '读取中' : '刷新指标' }}</button>
    </header>
    <p v-if="error" class="maturity-error" role="alert">{{ error }}</p>
    <p v-if="notice" class="maturity-notice" aria-live="polite">{{ notice }}</p>

    <div class="maturity-score-grid">
      <article class="maturity-score">
        <span>系统健康评分</span>
        <strong>{{ health.score ?? '未知' }}</strong>
        <small>版本 {{ version }} · {{ stamp(health.generatedAt) }}</small>
      </article>
      <article v-for="item in dimensionList" :key="item.id" class="maturity-dimension" :class="{ 'is-unknown': item.score === null || item.score === undefined }">
        <span>{{ item.name }}</span>
        <strong>{{ item.score ?? '未知' }}</strong>
        <div v-if="item.value !== null && item.value !== undefined" class="maturity-progress" role="progressbar" :aria-label="item.name" :aria-valuenow="Math.round(item.value * 100)" aria-valuemin="0" aria-valuemax="100">
          <i :style="{ transform: `scaleX(${item.value})` }" />
        </div>
        <small>{{ item.value === undefined ? '按剩余磁盘计算' : percent(item.value) }}</small>
      </article>
    </div>
    <p class="maturity-hint">{{ health.scoreNote }}</p>

    <div class="maturity-grid">
      <section class="maturity-card">
        <h4>请求与设备控制</h4>
        <dl class="maturity-metrics">
          <div><dt>QPS（本进程样本）</dt><dd>{{ metric(requestsMetrics.qps) }}</dd></div>
          <div><dt>延迟 P50 / P95 / P99</dt><dd>{{ metric(requestsMetrics.latencyMs?.p50, 'ms') }} / {{ metric(requestsMetrics.latencyMs?.p95, 'ms') }} / {{ metric(requestsMetrics.latencyMs?.p99, 'ms') }}</dd></div>
          <div><dt>接口错误率 / 超时率</dt><dd>{{ percent(requestsMetrics.errorRate) }} / {{ percent(requestsMetrics.timeoutRate) }}</dd></div>
          <div><dt>设备控制成功率</dt><dd>{{ percent(overview?.business?.control?.successRate) }}</dd></div>
          <div><dt>规则 / 场景执行次数</dt><dd>{{ overview?.business?.rules?.triggerCount ?? 0 }} / {{ overview?.business?.rules?.sceneRunCount ?? 0 }}</dd></div>
        </dl>
        <small>{{ requestsMetrics.retryNote }}</small>
      </section>
      <section class="maturity-card">
        <h4>容量与推理监控</h4>
        <dl class="maturity-metrics">
          <div><dt>设备 / 传感器 / 摄像头</dt><dd>{{ overview?.capacity?.devices ?? 0 }} / {{ overview?.capacity?.sensors ?? 0 }} / {{ overview?.capacity?.cameras ?? 0 }}</dd></div>
          <div><dt>拉流 / 推理任务 / 视觉事件</dt><dd>{{ overview?.capacity?.concurrentStreams ?? 0 }} / {{ overview?.capacity?.inferenceJobs ?? 0 }} / {{ overview?.capacity?.visionEvents ?? 0 }}</dd></div>
          <div><dt>磁盘使用</dt><dd>{{ percent(overview?.capacity?.storage?.usedRate) }}</dd></div>
          <div><dt>推理 FPS / 平均延迟</dt><dd>{{ metric(inference.avgFps) }} / {{ metric(inference.avgLatencyMs, 'ms') }}</dd></div>
          <div><dt>显存 / 内存</dt><dd>{{ metric(inference.avgGpuPercent, '%') }} / {{ metric(inference.avgMemoryMb, 'MB') }}</dd></div>
        </dl>
        <small>{{ overview?.capacity?.hostResources?.note }}</small>
      </section>
    </div>

    <section class="maturity-card">
      <h4>备份校验与隔离恢复演练</h4>
      <p class="maturity-hint">核心监控/控制 RTO ≤ 5 分钟，视觉 RTO ≤ 10 分钟；演练仅校验解密、路径安全和文件一致性，不覆盖生产状态。</p>
      <form v-if="recovery" class="maturity-form" @submit.prevent="runDrill">
        <label>备份文件<input v-model.trim="drillForm.file" required placeholder="backup-….revbak" autocomplete="off" /></label>
        <label>备份口令<input v-model="drillForm.password" type="password" required minlength="12" autocomplete="off" /></label>
        <button class="m-button primary" type="submit" :disabled="drillBusy">{{ drillBusy ? '隔离校验中' : '执行恢复演练' }}</button>
      </form>
      <p v-else class="maturity-hint">恢复模块未就绪，不能执行演练；请查看服务端降级原因。</p>
      <article v-for="item in recovery?.drills?.slice(0, 5)" :key="item.id" class="maturity-row">
        <div><strong>{{ item.status === 'passed' ? '演练通过' : '演练失败' }} · {{ item.restoredCount || 0 }} 个文件</strong><small>{{ stamp(item.startedAt) }} · 实测 {{ item.durationMs }}ms · RTO {{ item.rtoMet ? '达标' : '未达标' }}</small></div>
        <small>{{ item.improvement || item.advice || '请保留报告并检查失败步骤。' }}</small>
      </article>
      <form v-if="overview?.vision?.total" class="maturity-form" @submit.prevent="recoverCamera">
        <label>摄像头恢复检查<input v-model.trim="cameraId" required placeholder="输入当前可见摄像头 ID" /></label>
        <button class="m-button" type="submit" :disabled="cameraBusy">{{ cameraBusy ? '恢复检查中' : '记录恢复时间线' }}</button>
      </form>
      <p class="maturity-hint">当前为管理员显式触发的恢复编排；后台自动重连、进程 supervisor 与自动重调度仍需受控运行环境支持。</p>
    </section>

    <div class="maturity-grid">
      <section class="maturity-card">
        <h4>安全巡检</h4>
        <details v-for="item in security?.items || []" :key="item.id" class="maturity-check" :data-status="item.status">
          <summary><span>{{ item.status === 'ok' ? '通过' : item.status === 'warning' ? '需处理' : '未知' }}</span>{{ item.name }}</summary>
          <p>{{ item.advice }}</p>
        </details>
        <small>{{ security?.note }}</small>
      </section>
      <section class="maturity-card">
        <h4>AI 运营与生命周期</h4>
        <template v-if="ai">
          <p>样本 {{ ai.samples?.total ?? ai.totalSamples ?? 0 }} · 数据集 {{ ai.datasets?.total ?? ai.totalDatasets ?? 0 }} · 训练记录 {{ ai.trainingRuns?.total ?? ai.totalTrainingRuns ?? 0 }}</p>
          <p class="maturity-hint">Precision、Recall、mAP 与误报/漏报率仅采用外部真实训练记录；本面板不生成虚构指标。灰度与回滚在视觉智能页执行。</p>
        </template>
        <p v-else class="maturity-hint">AI 运营账本未就绪；真实 YOLO 推理仍取决于受控运行时与模型权重。</p>
        <ul class="maturity-lifecycle">
          <li v-for="item in lifecycle?.items || []" :key="item.kind"><strong>{{ item.kind }}</strong><span>{{ item.retention }} · {{ item.action }}</span></li>
        </ul>
        <small>{{ lifecycle?.note }}</small>
      </section>
    </div>
  </section>
</template>
