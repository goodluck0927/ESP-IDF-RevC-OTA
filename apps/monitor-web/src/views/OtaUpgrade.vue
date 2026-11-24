<script setup>
import { computed, reactive, ref, watch } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import { api } from '../stores/session'
import {
  buildOtaCommands,
  createActivationId,
  formatBytes,
  isActivationId,
  preflightRelease,
  validateBaseUrl,
} from '../ota/preflight'
import {
  classifyActivationError,
  classifyActivationResult,
  classifyActiveLookup,
  classifyDeviceReport,
  scopeDeviceReports,
  selectLatestDeviceReport,
  validateStoredRelease,
} from '../ota/workflow'

const imageFile = ref(null)
const manifestFile = ref(null)
const manifestObject = ref(null)
const preflight = ref(null)
const analyzing = ref(false)
const preflightError = ref('')
const copied = ref('')
let preflightGeneration = 0
const backendBusy = ref('')
const backendError = ref('')
const publishResult = ref(null)
const activationResult = ref(null)
const activeResult = ref(null)
const reportResult = ref(null)
const reportDeviceId = ref('')
const reportDeviceValid = computed(() => !reportDeviceId.value.trim() || /^[a-z0-9][a-z0-9-]{0,47}$/.test(reportDeviceId.value.trim()))
const activationId = ref(createActivationId())
const activationFrozen = ref(false)
const firstActivation = ref(false)
const activeResolved = ref(false)
let manifestParseGeneration = 0
const shell = ref('powershell')
const baseUrl = ref('https://ota.example.com')
const tokenFile = ref('/etc/revc-ota/service.token')
const expectedActiveVersion = ref('')
const schedule = reactive({
  window: '维护窗口 22:00–23:00',
  canary: '10',
  observationMinutes: '30',
  rollbackVersion: '',
})
const checklist = reactive({
  backup: false,
  power: false,
  network: false,
  rollbackArtifact: false,
  operator: false,
})
const stages = reactive({
  publish: 'pending',
  activation: 'pending',
  device: 'pending',
})

const baseUrlState = computed(() => {
  try {
    return { ok: true, ...validateBaseUrl(baseUrl.value) }
  } catch (error) {
    return { ok: false, message: error.message }
  }
})
const manifestReady = computed(() => Boolean(preflight.value?.ok))
const activeVersionMatches = computed(() =>
  firstActivation.value
  || Boolean(activeResult.value && expectedActiveVersion.value.trim() && activeResult.value.version === expectedActiveVersion.value.trim())
)
const activationReady = computed(() =>
  isActivationId(activationId.value)
  && activeResolved.value
  && (firstActivation.value || Boolean(expectedActiveVersion.value.trim()))
)
const commands = computed(() => {
  if (!manifestReady.value) return []
  try {
    return buildOtaCommands({
      manifest: preflight.value.manifest,
      imageName: imageFile.value?.name || 'app.bin',
      manifestName: manifestFile.value?.name || `${preflight.value.manifest.release_id}.json`,
      baseUrl: baseUrl.value,
      tokenFile: tokenFile.value,
      activationId: activationId.value,
      expectedActiveVersion: firstActivation.value ? '' : expectedActiveVersion.value.trim(),
      shell: shell.value,
    })
  } catch {
    return []
  }
})
const failedChecks = computed(() => preflight.value?.checks.filter(check => check.status === 'fail') || [])
const warningChecks = computed(() => preflight.value?.checks.filter(check => check.status === 'warn') || [])
const deviceReports = computed(() => Array.isArray(reportResult.value?.reports) ? reportResult.value.reports : [])
const remainingCapacity = computed(() => preflight.value ? preflight.value.compatibility.slotCapacity - preflight.value.image.size : 0)
const scheduleReady = computed(() => {
  const canary = Number(schedule.canary)
  const observation = Number(schedule.observationMinutes)
  return Boolean(
    schedule.window.trim()
    && Number.isInteger(canary) && canary >= 1 && canary <= 100
    && Number.isFinite(observation) && observation >= 1
    && schedule.rollbackVersion.trim()
    && schedule.rollbackVersion.trim() !== preflight.value?.manifest.version
  )
})
const rolloutReady = computed(() =>
  Object.values(checklist).every(Boolean) &&
  manifestReady.value &&
  activationReady.value &&
  activeVersionMatches.value &&
  scheduleReady.value
)
const currentStage = computed(() => {
  if (!manifestReady.value) return { label: '本地预检', hint: '请选择并校验镜像与 manifest' }
  if (!publishResult.value) return { label: '发布存储', hint: '预检通过后先执行发布，不激活设备' }
  if (!activationResult.value) return { label: '激活指针', hint: '完成 CAS 基线确认与灰度检查后激活' }
  return { label: '设备应用', hint: '按验收名单逐台核对版本、报告时间和 applied 状态' }
})
const activationBlockers = computed(() => {
  const blockers = []
  if (!manifestReady.value) blockers.push('预检未通过')
  if (!publishResult.value) blockers.push('版本尚未发布')
  if (!activeResolved.value) blockers.push('active 基线未确认')
  if (!firstActivation.value && !expectedActiveVersion.value.trim()) blockers.push('缺少当前 active 版本')
  if (!activeVersionMatches.value) blockers.push('CAS 基线与查询结果不一致')
  if (!scheduleReady.value) blockers.push('灰度计划未完成')
  const unchecked = Object.entries(checklist).filter(([, checked]) => !checked).length
  if (unchecked) blockers.push(`${unchecked} 项检查未完成`)
  return blockers
})

function resetReleaseResults() {
  publishResult.value = null
  activationResult.value = null
  activeResult.value = null
  reportResult.value = null
  activeResolved.value = false
  firstActivation.value = false
  expectedActiveVersion.value = ''
  Object.assign(stages, { publish: 'pending', activation: 'pending', device: 'pending' })
}

function startNewAttempt() {
  resetReleaseResults()
  activationFrozen.value = false
  activationId.value = createActivationId()
}

watch([imageFile, manifestObject], async ([image, manifest]) => {
  const generation = ++preflightGeneration
  preflightError.value = ''
  preflight.value = null
  analyzing.value = Boolean(image && manifest)
  if (!image || !manifest) return
  try {
    const result = await preflightRelease({
      imageBuffer: await image.arrayBuffer(),
      manifestObject: manifest,
      imageName: image.name,
      manifestName: manifestFile.value?.name || 'manifest.json',
    })
    if (generation === preflightGeneration) preflight.value = result
  } catch (error) {
    if (generation === preflightGeneration) preflightError.value = error.message || '预检失败'
  } finally {
    if (generation === preflightGeneration) analyzing.value = false
  }
}, { deep: false })

async function chooseImage(event) {
  if (activationFrozen.value) {
    event.target.value = ''
    backendError.value = '激活记录已冻结；如需新尝试，请开始新尝试'
    return
  }
  resetReleaseResults()
  if (activationId.value) activationId.value = createActivationId()
  imageFile.value = event.target.files?.[0] || null
}

async function chooseManifest(event) {
  if (activationFrozen.value) {
    event.target.value = ''
    backendError.value = '激活记录已冻结；如需新尝试，请开始新尝试'
    return
  }
  const file = event.target.files?.[0] || null
  const generation = ++manifestParseGeneration
  resetReleaseResults()
  activationId.value = createActivationId()
  manifestFile.value = file
  manifestObject.value = null
  if (!file) return
  try {
    const parsed = JSON.parse(await file.text())
    if (generation === manifestParseGeneration) manifestObject.value = parsed
  } catch {
    if (generation === manifestParseGeneration) preflightError.value = 'manifest 不是合法 JSON'
  }
}

async function copyText(id, text) {
  try {
    await navigator.clipboard.writeText(text)
    copied.value = id
    window.setTimeout(() => {
      if (copied.value === id) copied.value = ''
    }, 1800)
  } catch {
    copied.value = ''
    backendError.value = '浏览器未允许复制，请手动选择命令文本'
  }
}

function regenerateActivation() {
  if (activationFrozen.value) return
  activationId.value = createActivationId()
  stages.activation = 'pending'
}

function markStage(stage, value) {
  stages[stage] = value
}

async function publishRelease() {
  if (!manifestReady.value || !imageFile.value || !manifestFile.value || backendBusy.value) return
  if (!window.confirm('确认只执行“发布存储”吗？此操作不会激活版本，也不会使设备升级。')) return
  backendBusy.value = 'publish'
  backendError.value = ''
  try {
    const form = new FormData()
    form.append('manifest', manifestFile.value, manifestFile.value.name)
    form.append('image', imageFile.value, imageFile.value.name)
    const result = await api('ota/releases', form)
    if (!validateStoredRelease(result, preflight.value.manifest.release_id)) {
      throw new Error('发布响应的 release_id 或存储状态与当前工件不一致')
    }
    publishResult.value = result
    stages.publish = 'stored'
    stages.activation = 'pending'
  } catch (error) {
    backendError.value = error.message
  } finally {
    backendBusy.value = ''
  }
}

async function activateRelease() {
  if (!manifestReady.value || !activationReady.value || !rolloutReady.value || activationFrozen.value || backendBusy.value) return
  if (!window.confirm('确认只执行“active 激活”吗？设备是否升级仍以 applied 报告为准。')) return
  backendBusy.value = 'activate'
  backendError.value = ''
  activationFrozen.value = true
  try {
    const result = await api(`ota/releases/${encodeURIComponent(preflight.value.manifest.release_id)}/activate`, {
      activation_id: activationId.value,
      expected_active_version: firstActivation.value ? null : expectedActiveVersion.value.trim(),
      compatibility_target: {
        chip: preflight.value.manifest.chip,
        board_id: preflight.value.manifest.board_id,
        partition_layout: preflight.value.manifest.partition_layout,
      },
      artifact_type: 'application',
    })
    activationResult.value = result
    stages.publish = 'stored'
    stages.activation = classifyActivationResult(result, preflight.value.manifest.release_id)
  } catch (error) {
    backendError.value = error.message
    stages.activation = classifyActivationError(error)
  } finally {
    backendBusy.value = ''
  }
}

async function queryActivation() {
  if (!isActivationId(activationId.value) || backendBusy.value) return
  backendBusy.value = 'activation-status'
  backendError.value = ''
  try {
    const result = await api(`ota/activations/${encodeURIComponent(activationId.value)}`)
    activationResult.value = result
    stages.activation = classifyActivationResult(result, preflight.value?.manifest.release_id)
  } catch (error) {
    backendError.value = error.message
    stages.activation = classifyActivationError(error)
  } finally {
    backendBusy.value = ''
  }
}

async function queryActive() {
  if (!manifestReady.value || backendBusy.value) return
  backendBusy.value = 'active'
  backendError.value = ''
  try {
    const target = preflight.value.manifest
    const query = new URLSearchParams({
      chip: target.chip,
      board_id: target.board_id,
      partition_layout: target.partition_layout,
    })
    activeResult.value = await api(`ota/active?${query}`)
    if (!activationFrozen.value) {
      expectedActiveVersion.value = activeResult.value.version || ''
      firstActivation.value = false
    }
    activeResolved.value = true
  } catch (error) {
    if (classifyActiveLookup(error) === 'first') {
      activeResult.value = null
      if (!activationFrozen.value) {
        expectedActiveVersion.value = ''
        firstActivation.value = true
      }
      activeResolved.value = true
    } else {
      backendError.value = error.message
      activeResolved.value = false
    }
  } finally {
    backendBusy.value = ''
  }
}

async function queryReports() {
  if (!manifestReady.value || !reportDeviceValid.value || backendBusy.value) return
  const release = preflight.value.manifest.release_id
  const generation = preflightGeneration
  const deviceId = reportDeviceId.value.trim()
  const query = deviceId ? `?${new URLSearchParams({ device_id: deviceId })}` : ''
  backendBusy.value = 'reports'
  backendError.value = ''
  reportResult.value = null
  stages.device = 'pending'
  try {
    const result = await api(`ota/releases/${encodeURIComponent(release)}/reports${query}`)
    if (generation !== preflightGeneration) return
    const scoped = scopeDeviceReports(result, release, deviceId)
    if (!scoped) throw new Error('设备报告与当前发布不匹配')
    reportResult.value = scoped
    if (deviceId) {
      const latest = selectLatestDeviceReport(scoped)
      stages.device = latest === null ? 'pending' : classifyDeviceReport(latest)
    }
  } catch (error) {
    if (generation !== preflightGeneration) return
    backendError.value = error.message
    stages.device = 'unobservable'
  } finally {
    backendBusy.value = ''
  }
}

function formatReportTime(value) {
  if (!Number.isSafeInteger(value)) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : date.toISOString()
}

function downloadAudit() {
  if (!preflight.value) return
  const queriedDeviceId = reportResult.value?.queriedDeviceId
  const verifiedReport = queriedDeviceId && stages.device === 'applied' ? selectLatestDeviceReport(reportResult.value) : null
  const audit = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    release_id: preflight.value.manifest.release_id,
    version: preflight.value.manifest.version,
    compatibility_target: {
      chip: preflight.value.manifest.chip,
      board_id: preflight.value.manifest.board_id,
      partition_layout: preflight.value.manifest.partition_layout,
    },
    activation_id: activationId.value,
    expected_active_version: firstActivation.value ? null : expectedActiveVersion.value.trim() || null,
    preflight: preflight.value.checks,
    rollout_plan: { ...schedule },
    operator_checklist: { ...checklist },
    stage_attestation: { ...stages },
    verification_scope: {
      preflight: preflight.value ? 'local-browser' : 'not-run',
      publish: publishResult.value ? 'service-response' : 'not-run',
      activation: activationResult.value ? 'service-response-or-query' : 'not-run',
      device_applied: verifiedReport ? 'device-report' : 'not-proven',
      ...(verifiedReport && { device_report: {
        device_id: queriedDeviceId,
        attempt_id: verifiedReport.attempt_id,
        version: verifiedReport.version,
        received_at_ms: verifiedReport.received_at_ms,
      } }),
    },
    security_note: 'This file contains no service token and no firmware bytes.',
  }
  const blob = new Blob([JSON.stringify(audit, null, 2)], { type: 'application/json' })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = `${preflight.value.manifest.release_id}-ota-audit.json`
  link.click()
  URL.revokeObjectURL(link.href)
}
</script>

<template>
  <div class="ota-upgrade">
    <section class="panel ota-hero">
      <div class="panelhead">
        <div>
          <h2>OTA 升级工作台</h2>
          <p>浏览器执行本地预检，并仅通过同源受控 API 发起显式操作；service token 始终留在服务端。</p>
        </div>
        <div class="stage-summary" :data-stage="currentStage.label">
          <small>当前阶段</small>
          <strong>{{ currentStage.label }}</strong>
          <span>{{ currentStage.hint }}</span>
        </div>
      </div>
      <div class="flow">
        <div><strong>1</strong><span>本地预检</span><small>镜像、manifest、兼容性</small></div>
        <i/>
        <div><strong>2</strong><span>发布存储</span><small>publish ≠ 设备升级</small></div>
        <i/>
        <div><strong>3</strong><span>激活指针</span><small>设备下次拉取目标</small></div>
        <i/>
        <div><strong>4</strong><span>设备应用</span><small>以 applied 报告为准</small></div>
      </div>
    </section>

    <div v-if="backendError" class="panel notice bad" role="alert">
      <UiIcon name="close" :size="16"/>
      <span>{{ backendError }}</span>
    </div>

    <div class="ota-grid">
      <section class="panel">
        <div class="panelhead">
          <div>
            <h2>工件预检</h2>
            <p>文件仅在当前浏览器内存中读取，不上传、不持久化。</p>
          </div>
          <span class="pill" :class="{ good: manifestReady, bad: failedChecks.length }">
            {{ analyzing ? '检查中' : preflightError ? '预检失败' : manifestReady ? '可以继续' : '等待文件' }}
          </span>
        </div>

        <div class="file-grid">
          <label class="filebox">
            <span><UiIcon name="file" :size="18"/>应用镜像</span>
            <input type="file" accept=".bin,application/octet-stream" @change="chooseImage">
            <strong>{{ imageFile?.name || '选择 app.bin' }}</strong>
            <small>{{ imageFile ? formatBytes(imageFile.size) : '校验 ESP 头、描述符、版本与 SHA-256' }}</small>
          </label>
          <label class="filebox">
            <span><UiIcon name="database" :size="18"/>发布 manifest</span>
            <input type="file" accept=".json,application/json" @change="chooseManifest">
            <strong>{{ manifestFile?.name || '选择 manifest.json' }}</strong>
            <small>{{ manifestFile ? '已读取 JSON，等待交叉校验' : '校验严格字段、URL 与槽位容量' }}</small>
          </label>
        </div>

        <p v-if="preflightError" class="notice bad" role="alert">{{ preflightError }}</p>
        <div v-if="preflight" class="checks">
          <div v-for="check in preflight.checks" :key="check.id" class="check">
            <i class="dot" :class="{ ok: check.status === 'pass', amber: check.status === 'warn' }"/>
            <strong>{{ check.label }}</strong>
            <span :class="{ badtext: check.status === 'fail' }">{{ check.detail }}</span>
            <UiIcon :name="check.status === 'fail' ? 'close' : 'check'" :size="14"/>
          </div>
        </div>
        <p v-else class="blank">选择镜像与 manifest 后，本页会生成不联网的预检结论。</p>
        <div class="publish-actions">
          <button
            class="m-button primary"
            :disabled="!manifestReady || Boolean(backendBusy)"
            @click="publishRelease"
          >
            <UiIcon name="download" :size="14"/>
            {{ backendBusy === 'publish' ? '正在发布…' : '发布到 OTA 后端' }}
          </button>
          <span class="publish-state" :class="{ done: Boolean(publishResult) }">
            <i class="mark" aria-hidden="true"/>
            {{ publishResult ? `已存储 ${publishResult.release_id} · 尚未激活` : '发布成功后仍需单独激活' }}
          </span>
        </div>
        <div v-if="manifestReady" class="preflight-summary">
          <span :class="{ good: !failedChecks.length, warn: Boolean(failedChecks.length) }">
            {{ failedChecks.length }} 项失败 · {{ warningChecks.length }} 项提醒
          </span>
          <span>镜像 {{ formatBytes(preflight.image.size) }} · 剩余 {{ formatBytes(remainingCapacity) }}</span>
        </div>
      </section>

      <section class="panel">
        <div class="panelhead">
          <div>
            <h2>兼容目标</h2>
            <p>三个兼容字段必须与设备侧目标完全一致。</p>
          </div>
          <UiIcon name="chip" :size="18"/>
        </div>
        <div v-if="preflight" class="target">
          <div><small>芯片</small><strong>{{ preflight.manifest.chip }}</strong></div>
          <div><small>板型</small><strong>{{ preflight.manifest.board_id }}</strong></div>
          <div><small>分区布局</small><strong>{{ preflight.compatibility.partitionLayout }}</strong></div>
          <div><small>应用槽容量</small><strong>{{ formatBytes(preflight.compatibility.slotCapacity) }}</strong></div>
          <div><small>镜像占用</small><strong>{{ formatBytes(preflight.image.size) }}</strong></div>
          <div><small>剩余容量</small><strong>{{ formatBytes(remainingCapacity) }}</strong></div>
          <div><small>配置版本</small><strong>{{ preflight.manifest.config_schema_min }}–{{ preflight.manifest.config_schema_max }}</strong></div>
          <div><small>最低 Bootstrap</small><strong>{{ preflight.manifest.min_bootstrap_version }}</strong></div>
        </div>
        <div v-else class="emptytarget">
          <UiIcon name="shield" :size="24"/>
          <strong>等待 manifest</strong>
          <p>将显示槽位余量、配置版本和兼容布局。</p>
        </div>
        <div class="notice target-notice">
          <UiIcon name="info" :size="15"/>
          <span><strong>布局不可互换。</strong> legacy-c3-4m-v1 与 revc-4m-v1 是不同兼容目标，跨布局必须走串行迁移，不能通过 App OTA 直接切换。</span>
        </div>
      </section>

      <section class="panel command-panel">
        <div class="panelhead">
          <div>
            <h2>安全命令生成</h2>
            <p>命令只引用 token 文件路径；不会保存或显示 token 原文。</p>
          </div>
          <label class="shell-switch">
            <span>命令格式</span>
            <select v-model="shell">
              <option value="powershell">PowerShell</option>
              <option value="sh">POSIX shell</option>
            </select>
          </label>
        </div>

        <div class="command-form">
          <label>
            服务 origin
            <input v-model.trim="baseUrl" type="url" placeholder="https://ota.example.com">
            <small v-if="!baseUrlState.ok" class="badtext">{{ baseUrlState.message }}</small>
            <small v-else>纯 origin；{{ baseUrlState.dev ? '开发回环 HTTP 将附加 --dev' : 'HTTPS 证书将正常校验' }}</small>
          </label>
          <label>
            当前 active 版本
            <input v-model.trim="expectedActiveVersion" type="text" placeholder="1.2.2" :disabled="firstActivation || !activeResolved || activationFrozen">
            <small v-if="!firstActivation && !expectedActiveVersion.trim()" class="badtext">
              先查询当前 active 版本。
            </small>
            <small v-else>先查询 active，再确认 CAS 基线；查询失败时禁止激活。</small>
          </label>
          <label class="checkline">
            <input :checked="firstActivation" type="checkbox" disabled>
            <span><strong>这是首次激活</strong><small>服务返回该兼容目标没有 active 版本时自动勾选。</small></span>
          </label>
          <label>
            activation_id
            <div class="inputaction">
              <input :value="activationId" readonly aria-label="activation ID">
              <button class="m-button small" type="button" :disabled="activationFrozen" @click="regenerateActivation">新建</button>
              <button v-if="activationFrozen" class="m-button small" type="button" :disabled="Boolean(backendBusy)" @click="startNewAttempt">开始新尝试</button>
            </div>
            <small>激活开始后 ID 冻结；超时、断线和 409 只能使用同一 ID 查询。</small>
          </label>
          <div class="command-form-note">
            <strong>生成前确认</strong>
            <span>origin、CAS 基线与 activation_id 分开填写；首次激活只作为一种明确例外。</span>
          </div>
        </div>

        <div v-if="commands.length" class="commands">
          <article v-for="command in commands" :key="command.id">
            <div>
              <strong>{{ command.title }}</strong>
              <p>{{ command.description }}</p>
            </div>
            <button
              class="m-button small"
              :disabled="command.id === 'activate' && (!activationReady || !baseUrlState.ok)"
              @click="copyText(command.id, command.code)"
            >
              {{ copied === command.id ? '已复制' : '复制' }}
            </button>
            <pre><code>{{ command.code }}</code></pre>
          </article>
        </div>
        <p v-else class="blank">预检通过且 origin 合法后生成五步命令。</p>
        <div class="action-barrier" :class="{ ready: !activationBlockers.length }">
          <UiIcon :name="activationBlockers.length ? 'shield' : 'check'" :size="15"/>
          <div>
            <strong>{{ activationBlockers.length ? '激活前仍需完成' : '激活前检查已完成' }}</strong>
            <p>{{ activationBlockers.length ? activationBlockers.join(' · ') : '可以显式执行激活；设备完成仍以 applied 报告为准。' }}</p>
          </div>
        </div>
        <div class="realtime-actions">
          <button class="m-button" :disabled="!manifestReady || Boolean(backendBusy)" @click="queryActive">
            {{ backendBusy === 'active' ? '查询中…' : '查询当前 active' }}
          </button>
          <button
            class="m-button primary"
            :disabled="!publishResult || !rolloutReady || activationFrozen || Boolean(backendBusy)"
            @click="activateRelease"
          >
            {{ backendBusy === 'activate' ? '正在激活…' : '激活已发布版本' }}
          </button>
          <button class="m-button" :disabled="!isActivationId(activationId) || Boolean(backendBusy)" @click="queryActivation">
            {{ backendBusy === 'activation-status' ? '查询中…' : '查询激活记录' }}
          </button>
        </div>
      </section>

      <section class="panel">
        <div class="panelhead">
          <div>
            <h2>灰度与回滚准备</h2>
            <p>把升级拆成可观察、可停止、可回退的发布窗口。</p>
          </div>
          <UiIcon name="clock" :size="18"/>
        </div>
        <div class="rollout-form">
          <label>升级窗口<input v-model="schedule.window"></label>
          <label>首批比例<input v-model="schedule.canary" type="number" min="1" max="100"></label>
          <label>观察时间（分钟）<input v-model="schedule.observationMinutes" type="number" min="1"></label>
          <label>已知可回滚版本<input v-model.trim="schedule.rollbackVersion" placeholder="1.2.2"></label>
        </div>
        <div class="checklist">
          <label><input v-model="checklist.backup" type="checkbox">已保存当前配置与设备清单</label>
          <label><input v-model="checklist.power" type="checkbox">首批设备供电稳定，可承受重启</label>
          <label><input v-model="checklist.network" type="checkbox">升级窗口网络与 MQTT 链路已确认</label>
          <label><input v-model="checklist.rollbackArtifact" type="checkbox">旧版本镜像与 manifest 可重新发布</label>
          <label><input v-model="checklist.operator" type="checkbox">操作员已确认 CAS、冲突与停止条件</label>
        </div>
        <div class="readiness" :class="{ good: rolloutReady }">
          <UiIcon :name="rolloutReady ? 'check' : 'shield'" :size="16"/>
          {{ rolloutReady ? '发布前检查已完成' : '完成预检与全部检查项后进入灰度' }}
        </div>
      </section>

      <section class="panel timeline-panel">
        <div class="panelhead">
          <div>
            <h2>升级状态语义</h2>
            <p>复制命令不会推进状态；状态由操作员根据真实证据如实记录。</p>
          </div>
          <button class="m-button small" :disabled="!preflight" @click="downloadAudit">
            <UiIcon name="download" :size="13"/>导出审计摘要
          </button>
        </div>
        <div class="timeline">
          <div>
            <span class="step">A</span>
            <strong>已上传</strong>
            <p>publish 成功仅表示版本已存储，设备什么都没收到。</p>
            <select v-model="stages.publish" aria-label="上传状态">
              <option value="pending">待执行</option>
              <option value="stored">已存储、未激活</option>
              <option value="failed">失败</option>
            </select>
          </div>
          <div>
            <span class="step">B</span>
            <strong>已激活</strong>
            <p>active 指针已移动，不代表设备下载、校验或重启完成。</p>
            <select v-model="stages.activation" aria-label="激活状态">
              <option value="pending">待执行</option>
              <option value="unknown">结果未知，待同一 ID 查询</option>
              <option value="activated">已激活 / already_active</option>
              <option value="conflict">409 冲突，停止并审计</option>
              <option value="failed">失败</option>
            </select>
          </div>
          <div>
            <span class="step">C</span>
            <strong>设备已应用</strong>
            <p>只有设备上报 status: applied 才代表新固件正在运行。</p>
            <select :value="stages.device" disabled aria-label="单台设备最新报告状态">
              <option value="pending">等待设备报告</option>
              <option value="downloading">下载中</option>
              <option value="pending_verify">等待校验/重启</option>
              <option value="applied">applied · 此设备已应用</option>
              <option value="failed">failed</option>
              <option value="rolled_back">rolled_back</option>
              <option value="unobservable">当前页面无法观察</option>
            </select>
          </div>
        </div>
        <div v-if="publishResult || activationResult || activeResult || reportResult" class="api-results">
          <div v-if="publishResult">
            <small>发布结果</small>
            <strong>{{ publishResult.release_id }} · {{ publishResult.stored ? '新入库' : '已存在' }}</strong>
          </div>
          <div v-if="activeResult">
            <small>active 指针</small>
            <strong>{{ activeResult.version }} · {{ activeResult.release_id }}</strong>
          </div>
          <div v-if="activationResult">
            <small>激活记录</small>
            <strong>{{ activationResult.status }} · {{ activationResult.activation_id }}</strong>
          </div>
          <div v-if="reportResult">
            <small>设备报告查询范围</small>
            <strong>{{ reportResult.release_id }} · {{ reportResult.queriedDeviceId || '全部设备' }}</strong>
            <small>已返回 {{ deviceReports.length }} 条</small>
          </div>
        </div>
        <div class="report-filters">
          <label for="ota-report-device">验收设备 ID</label>
          <input id="ota-report-device" v-model="reportDeviceId" type="text" maxlength="48" :disabled="Boolean(backendBusy)"
            :aria-invalid="!reportDeviceValid" aria-describedby="ota-report-scope" placeholder="留空查询全部设备">
          <small id="ota-report-scope">填写登记的设备 ID 后点击「查询设备报告」。每次最多返回最近 200 条，时间为 UTC。</small>
          <button type="button" class="m-button" :disabled="!manifestReady || !reportDeviceValid || Boolean(backendBusy)" @click="queryReports">
            {{ backendBusy === 'reports' ? '查询中…' : '查询设备报告' }}
          </button>
        </div>
        <p v-if="reportResult && !deviceReports.length" role="status">此查询范围内暂无报告。</p>
        <div v-if="deviceReports.length" class="ota-report-table" tabindex="0" role="region" aria-label="设备报告明细">
          <table>
            <thead><tr><th scope="col">设备 ID</th><th scope="col">版本</th><th scope="col">状态</th><th scope="col">服务端收到时间</th><th scope="col">尝试 ID</th><th scope="col">结果代码</th></tr></thead>
            <tbody>
              <tr v-for="report in deviceReports" :key="`${report.attempt_id}:${report.status}`">
                <td>{{ report.device_id }}</td>
                <td>{{ report.version }}</td>
                <td>{{ report.status }}</td>
                <td>{{ formatReportTime(report.received_at_ms) }}</td>
                <td>{{ report.attempt_id }}</td>
                <td>{{ report.code || '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="diagnostics">
          <strong>冲突与异常处理</strong>
          <p><b>ACTIVATION_VERSION_CONFLICT</b>：CAS 不匹配，指针未移动；查询当前 active，重新评估后开始新尝试。</p>
          <p><b>ACTIVATION_ID_CONFLICT</b>：同 ID 请求内容不同，立即停止并审计，不得静默更换 ID。</p>
          <p><b>超时 / 断线 / 不可解析响应</b>：标记“结果未知”，只用同一 activation_id 查询收敛。</p>
        </div>
      </section>
    </div>

    <section class="panel ota-guide">
      <div class="panelhead">
        <div>
          <h2>推荐升级流程</h2>
          <p>页面优化的重点是把预检、发布、激活和设备应用彻底分开。</p>
        </div>
        <UiIcon name="shield" :size="18"/>
      </div>
      <ol>
        <li><strong>固定兼容目标。</strong>确认 chip、board_id、partition_layout，并保存当前 active 版本。</li>
        <li><strong>本地 pack 预检。</strong>拒绝 merged 镜像、版本不一致、SHA-256 不一致和槽位超限。</li>
        <li><strong>小批量发布与激活。</strong>使用稳定 activation_id 和 expected_active_version，先灰度再扩面。</li>
        <li><strong>等待设备证据。</strong>观察下载、校验、重启及 applied 报告；不要以 publish/activate 代替完成。</li>
        <li><strong>异常时停止。</strong>409、结果未知或 failed/rolled_back 时不自动重试，先查询与审计。</li>
      </ol>
    </section>
  </div>
</template>

<style>
.ota-upgrade .report-filters { display: grid; gap: 6px; margin-block: 12px; }
.ota-upgrade .report-filters input { min-height: 44px; width: min(100%, 360px); }
.ota-report-table { max-width: 100%; overflow-x: auto; }
.ota-report-table table { width: 100%; border-collapse: collapse; }
.ota-report-table :is(th, td) { padding: 8px 10px; text-align: left; border-bottom: 1px solid var(--line); }
.ota-upgrade {
  --line: var(--app-border);
  --surface-2: var(--app-surface-2);
  --accent: var(--app-accent);
  --accent-soft: var(--app-accent-soft);
  --muted: var(--app-muted);
  --text: var(--app-text);
  display: grid;
  gap: 18px;
}
.ota-grid { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(320px, .85fr); gap: 18px; align-items: start; }
.ota-hero, .command-panel, .timeline-panel, .ota-guide { grid-column: 1 / -1; }
.ota-upgrade > .notice { margin: 0; }
.flow { display: grid; grid-template-columns: 1fr 28px 1fr 28px 1fr 28px 1fr; align-items: center; gap: 8px; padding: 0 18px 18px; }
.flow > div { display: grid; grid-template-columns: 32px 1fr; align-items: center; gap: 2px 10px; min-height: 76px; padding: 14px; border: 1px solid var(--line); border-radius: 14px; background: var(--surface-2); }
.flow strong { grid-row: 1 / 3; display: grid; place-items: center; width: 32px; height: 32px; border-radius: 50%; background: var(--accent-soft); color: var(--accent); }
.flow span { font-weight: 750; }
.flow small { color: var(--muted); }
.flow > i { height: 2px; border-radius: 2px; background: var(--line); position: relative; }
.flow > i::after { content: ''; position: absolute; right: 0; top: -3px; border: 4px solid transparent; border-left-color: var(--line); }
.stage-summary {
  display: grid;
  gap: 3px;
  min-width: 190px;
  max-width: 280px;
  padding: 11px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface-2);
  text-align: left;
}
.stage-summary small { color: var(--muted); }
.stage-summary strong { color: var(--text); }
.stage-summary span { color: var(--muted); font-size: 12px; line-height: 1.5; }
.file-grid, .command-form, .rollout-form { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
.file-grid { padding: 0 18px; }
.filebox { display: grid; align-content: start; gap: 9px; min-height: 142px; padding: 18px; border: 1px dashed var(--line); border-radius: 14px; cursor: pointer; transition: border-color 160ms ease, background-color 160ms ease; }
.filebox:hover { border-color: var(--accent); background: var(--accent-soft); }
.filebox:focus-within { border-color: var(--accent); background: var(--accent-soft); }
.filebox > span { display: flex; align-items: center; gap: 7px; color: var(--muted); font-size: 12px; font-weight: 750; }
.filebox input { position: absolute; width: 1px; height: 1px; opacity: 0; }
.filebox strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.filebox small, .command-form small, .target small { color: var(--muted); }
.checks { display: grid; gap: 7px; margin: 0 18px; }
.check { display: grid; grid-template-columns: 8px minmax(110px, .4fr) minmax(0, 1fr) 16px; gap: 9px; align-items: center; padding: 9px 11px; border-radius: 10px; background: var(--surface-2); font-size: 12px; }
.check span { color: var(--muted); }
.target { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin: 0 18px; }
.target > div { display: grid; gap: 3px; min-width: 0; padding: 11px; border: 1px solid var(--line); border-radius: 11px; }
.target > div strong { overflow-wrap: anywhere; }
.emptytarget { display: grid; place-items: center; gap: 7px; padding: 38px 18px; color: var(--muted); text-align: center; }
.notice { display: flex; align-items: flex-start; gap: 9px; margin: 12px 18px 0; padding: 11px 12px; border: 1px solid var(--line); border-radius: 11px; color: var(--muted); font-size: 12px; line-height: 1.6; }
.target-notice { margin-bottom: 18px; }
.notice.bad { border-color: var(--danger); color: var(--danger); }
.notice.amber { border-color: var(--warning); color: var(--warning); }
.shell-switch { display: grid; gap: 5px; color: var(--muted); font-size: 11px; }
.shell-switch select { min-width: 156px; min-height: 44px; }
.command-form > label, .rollout-form label {
  display: grid;
  align-content: start;
  gap: 8px;
  min-width: 0;
  padding: 13px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface-2);
  font-size: 12px;
  font-weight: 700;
}
.command-form input, .rollout-form input, .command-form select {
  min-height: 44px;
  font: inherit;
}
.checkline { grid-template-columns: 18px 1fr; align-items: start; }
.checkline input { width: 18px; min-height: 18px; margin-top: 3px; }
.checkline span { display: grid; gap: 3px; }
.checkline small { font-weight: 500; }
.inputaction { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; gap: 10px; align-items: center; }
.inputaction input { min-width: 0; }
.inputaction .m-button { min-height: 44px; min-width: 76px; padding-inline: 14px; }
.commands { display: grid; gap: 10px; margin: 16px 18px 0; }
.publish-actions, .realtime-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; margin: 16px 18px 0; }
.publish-actions > button { min-height: 44px; margin: 0; padding-inline: 16px; }
.publish-state {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  padding: 0 12px 0 14px;
  border-left: 1px solid var(--line);
  color: var(--muted);
  font-size: 12px;
}
.publish-state .mark {
  width: 7px;
  height: 7px;
  flex: none;
  border-radius: 50%;
  background: var(--muted);
}
.publish-state.done { color: var(--success); }
.publish-state.done .mark { background: var(--success); }
.publish-actions { padding-bottom: 18px; }
.preflight-summary { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 18px 18px; font-size: 12px; }
.preflight-summary span { display: inline-flex; align-items: center; padding: 5px 9px; border-radius: 999px; background: var(--surface-2); color: var(--muted); }
.preflight-summary .good { color: var(--success); }
.preflight-summary .warn { color: var(--danger); }
.api-results { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; margin: 13px 18px 0; }
.api-results > div { display: grid; gap: 4px; min-width: 0; padding: 11px; border: 1px solid var(--line); border-radius: 10px; }
.api-results small { color: var(--muted); }
.commands article { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px 12px; padding: 13px; border: 1px solid var(--line); border-radius: 12px; }
.commands article p { margin-top: 3px; color: var(--muted); font-size: 11px; }
.commands pre { grid-column: 1 / -1; margin: 0; padding: 11px; overflow: auto; border-radius: 9px; background: var(--code-bg, #101713); color: var(--code-text, #d8f5df); font-size: 11px; line-height: 1.65; }
.action-barrier { display: flex; align-items: flex-start; gap: 10px; margin: 18px 18px 0; padding: 13px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface-2); }
.action-barrier.ready { border-color: var(--success); background: var(--success-soft); }
.action-barrier svg { flex: none; color: var(--muted); }
.action-barrier.ready svg { color: var(--success); }
.action-barrier strong { font-size: 12px; }
.action-barrier p { margin: 3px 0 0; color: var(--muted); font-size: 12px; line-height: 1.6; }
.command-form, .rollout-form, .checklist { margin-inline: 18px; }
.command-form { column-gap: 18px; row-gap: 16px; }
.command-form-note {
  display: grid;
  grid-column: 1 / -1;
  gap: 4px;
  align-self: end;
  padding: 11px 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface-2);
  font-size: 12px;
}
.command-form-note span { color: var(--muted); line-height: 1.5; }
.checklist { display: grid; gap: 8px; margin-top: 16px; }
.checklist label {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 44px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 10px;
  font-size: 12px;
}
.checklist input { width: 18px; min-height: 18px; flex: none; }
.readiness { display: flex; align-items: center; gap: 8px; margin: 14px 18px 18px; padding: 11px; border-radius: 10px; background: var(--surface-2); color: var(--muted); font-weight: 750; }
.readiness.good { background: var(--success-soft, var(--accent-soft)); color: var(--success, var(--accent)); }
.timeline { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin: 0 18px; }
.timeline > div { position: relative; display: grid; gap: 8px; padding: 15px; border: 1px solid var(--line); border-radius: 13px; }
.step { display: grid; place-items: center; width: 27px; height: 27px; border-radius: 8px; background: var(--accent-soft); color: var(--accent); font-weight: 800; }
.timeline p { min-height: 46px; color: var(--muted); font-size: 12px; }
.diagnostics { display: grid; gap: 6px; margin: 13px 18px 18px; padding: 13px; border-radius: 11px; background: var(--surface-2); font-size: 12px; }
.diagnostics p { color: var(--muted); }
.ota-guide ol { display: grid; grid-template-columns: repeat(5, 1fr); gap: 10px; margin: 0 18px 18px; padding: 0; list-style: none; counter-reset: guide; }
.ota-guide li { counter-increment: guide; display: grid; gap: 7px; padding: 13px; border-top: 2px solid var(--accent); background: var(--surface-2); }
.ota-guide li::before { content: counter(guide); color: var(--accent); font-weight: 850; }
.ota-guide li { font-size: 12px; color: var(--muted); }
.ota-guide li strong { color: var(--text); }
.badtext { color: var(--danger) !important; }
.command-panel > .blank {
  margin: 16px 18px 0;
  padding: 14px;
  border: 1px dashed var(--line);
  border-radius: 11px;
  background: var(--surface-2);
}
.realtime-actions { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); padding-bottom: 18px; }
.realtime-actions .m-button { min-height: 44px; }
@media (prefers-reduced-motion: reduce) {
  .filebox { transition: none; }
}
@media (max-width: 980px) {
  .ota-grid { grid-template-columns: 1fr; }
  .ota-hero, .command-panel, .timeline-panel, .ota-guide { grid-column: auto; }
  .flow { grid-template-columns: 1fr 1fr; }
  .flow > i { display: none; }
  .ota-hero .panelhead { align-items: flex-start; }
  .stage-summary { max-width: none; }
  .timeline, .ota-guide ol { grid-template-columns: 1fr; }
  .api-results { grid-template-columns: 1fr; }
  .realtime-actions { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 640px) {
  .file-grid, .command-form, .rollout-form, .target { grid-template-columns: 1fr; }
  .flow { grid-template-columns: 1fr; }
  .check { grid-template-columns: 8px 1fr 16px; }
  .check span { grid-column: 2 / 3; }
  .publish-actions, .realtime-actions { align-items: stretch; }
  .publish-actions > .m-button, .realtime-actions > .m-button { width: 100%; }
  .publish-actions { display: grid; grid-template-columns: 1fr; }
  .publish-state { padding: 10px 12px 0; border-left: 0; border-top: 1px solid var(--line); }
  .realtime-actions { grid-template-columns: 1fr; }
  .stage-summary { padding: 10px 12px; }
  .commands article { grid-template-columns: 1fr; }
  .commands article > .m-button { justify-self: stretch; }
  .inputaction { grid-template-columns: 1fr 1fr; }
  .inputaction input { grid-column: 1 / -1; }
}
</style>
