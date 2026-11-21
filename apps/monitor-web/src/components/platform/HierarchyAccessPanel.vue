<script setup>
import '../../styles/hierarchy-access.css'
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { api, session } from '../../stores/session.js'
import { can } from '../../permissions.js'
import {
  GRANT_KIND_LABELS,
  GRANT_SCOPE_LABELS,
  expiryToTimestamp,
  formatExpiry,
  grantStatus,
  isGrantRevocable,
  localDateTimeValue,
  resourceOptions,
  revokeConfirmationText,
  validateGrantDraft,
} from '../../hierarchy-access.js'

const props = defineProps({
  hierarchy: { type: Object, default: null },
  compact: { type: Boolean, default: false },
})
const emit = defineEmits(['changed', 'error'])

const loading = ref(false)
const error = ref('')
const notice = ref('')
const users = ref([])
const usersLoaded = ref(false)
const usersError = ref('')
const savingArea = ref(false)
const savingGrant = ref(false)
const revokingId = ref('')
const pendingRevoke = ref(null)
const confirmInput = ref('')
const revokeConfirmInput = ref(null)
const grants = ref([])
const now = ref(Date.now())

const areaForm = reactive({ siteId: '', parentId: '', name: '', floorplan: '' })
const grantForm = reactive({
  userId: '', kind: 'site', resourceId: '', scope: 'read', expiresAt: '',
})
const revokeMessage = computed(() => pendingRevoke.value
  ? revokeConfirmationText(pendingRevoke.value, {
    userName: userName(pendingRevoke.value.userId),
    resourceName: resourceName(pendingRevoke.value),
  })
  : '')
const isAdmin = computed(() => (session.isAdmin || session.role === 'admin') && can(session, 'system:manage'))
const canManageAreas = computed(() => can(session, 'system:manage'))
const canReadUsers = computed(() => can(session, 'user:read'))
const initialized = computed(() => props.hierarchy?.initialized === true)
const visibleGrants = computed(() => isAdmin.value
  ? grants.value
  : grants.value.filter(grant => ['有效', '长期有效'].includes(grantStatus(grant, now.value))))
const sites = computed(() => resourceOptions(props.hierarchy, 'site'))
const grantResources = computed(() => resourceOptions(props.hierarchy, grantForm.kind))
const parentOptions = computed(() => resourceOptions(props.hierarchy, 'area', areaForm.siteId))
const busy = computed(() => loading.value || savingArea.value || savingGrant.value || Boolean(revokingId.value))

function reportError(err) {
  const message = typeof err === 'string' ? err : err?.message || '操作失败，请重试。'
  error.value = message
  notice.value = ''
  emit('error', message)
}

async function loadGrants() {
  if (!can(session, 'user:read') && !can(session, 'device:read')) {
    grants.value = []
    return
  }
  loading.value = true
  error.value = ''
  try {
    const reply = await api('r9/platform/grants')
    grants.value = Array.isArray(reply?.grants) ? reply.grants : []
    now.value = Date.now()
  } catch (err) {
    grants.value = []
    reportError(err)
  } finally {
    loading.value = false
  }
}

async function loadUsers() {
  if (!canReadUsers.value) return
  usersError.value = ''
  try {
    const reply = await api('users')
    users.value = Array.isArray(reply?.users) ? reply.users : []
    usersLoaded.value = true
    if (!users.value.some(user => String(user.id) === grantForm.userId)) grantForm.userId = ''
  } catch (err) {
    users.value = []
    usersLoaded.value = false
    usersError.value = `无法加载用户列表：${err?.message || '请求失败'}`
  }
}

function resetArea() {
  areaForm.siteId = ''
  areaForm.parentId = ''
  areaForm.name = ''
  areaForm.floorplan = ''
}

function resetGrant() {
  grantForm.userId = ''
  grantForm.kind = 'site'
  grantForm.resourceId = ''
  grantForm.scope = 'read'
  grantForm.expiresAt = localDateTimeValue(Date.now() + 7 * 24 * 60 * 60 * 1000)
}

async function refreshData() {
  await Promise.all([loadGrants(), isAdmin.value ? loadUsers() : Promise.resolve()])
}

async function createArea() {
  if (savingArea.value) return
  error.value = ''
  notice.value = ''
  if (!canManageAreas.value || !initialized.value) return
  if (!areaForm.siteId) return reportError('请选择区域所属站点。')
  if (!areaForm.name.trim()) return reportError('请输入区域名称。')
  savingArea.value = true
  try {
    await api('r9/platform/areas', {
      siteId: areaForm.siteId,
      parentId: areaForm.parentId || '',
      name: areaForm.name.trim(),
      floorplan: areaForm.floorplan.trim(),
    })
    notice.value = `区域「${areaForm.name.trim()}」已创建。`
    resetArea()
    emit('changed', { type: 'area' })
  } catch (err) {
    reportError(err)
  } finally {
    savingArea.value = false
  }
}

async function createGrant() {
  if (savingGrant.value) return
  error.value = ''
  notice.value = ''
  if (!isAdmin.value || !initialized.value) return
  if (!canReadUsers.value) return reportError('当前账户无法读取用户列表，不能创建授权。')
  if (!usersLoaded.value) return reportError('用户列表尚未成功加载，请重试后再创建授权。')
  const validationError = validateGrantDraft(grantForm)
  if (validationError) return reportError(validationError)
  if (!users.value.some(user => String(user.id) === grantForm.userId)) {
    return reportError('所选用户不在用户列表中，请刷新后重新选择。')
  }
  if (!grantResources.value.some(item => item.value === grantForm.resourceId)) {
    return reportError('所选资源不在当前层级中，请重新选择。')
  }
  savingGrant.value = true
  try {
    await api('r9/platform/grants', {
      userId: grantForm.userId,
      kind: grantForm.kind,
      resourceId: grantForm.resourceId,
      scope: grantForm.scope,
      expiresAt: expiryToTimestamp(grantForm.expiresAt),
    })
    const user = userName(grantForm.userId)
    const resource = grantResources.value.find(item => item.value === grantForm.resourceId)?.label || ''
    resetGrant()
    notice.value = `已向「${user}」授予「${resource}」的临时权限。`
    await loadGrants()
    emit('changed', { type: 'grant' })
  } catch (err) {
    reportError(err)
  } finally {
    savingGrant.value = false
  }
}

function userName(id) {
  const user = users.value.find(item => String(item.id) === String(id))
  if (user) return user.displayName || user.name || String(id)
  if (String(session.userId) === String(id)) return session.displayName || session.user || '当前用户'
  return String(id || '未知用户')
}

function resourceName(grant) {
  return resourceOptions(props.hierarchy, grant?.kind).find(item => item.value === String(grant?.resourceId))?.label
    || String(grant?.resourceId || '未知资源')
}

function askRevoke(grant) {
  if (!isAdmin.value || !isGrantRevocable(grant, now.value) || revokingId.value) return
  error.value = ''
  notice.value = ''
  pendingRevoke.value = grant
  confirmInput.value = ''
}

function cancelRevoke() {
  if (revokingId.value) return
  pendingRevoke.value = null
  confirmInput.value = ''
}

async function confirmRevoke() {
  const grant = pendingRevoke.value
  if (!isAdmin.value || !grant || !grant.id || revokingId.value) return
  if (confirmInput.value !== '撤销') return
  revokingId.value = String(grant.id)
  error.value = ''
  notice.value = ''
  try {
    await api(`r9/platform/grants/${encodeURIComponent(grant.id)}`, { confirmed: true }, 'DELETE')
    pendingRevoke.value = null
    confirmInput.value = ''
    now.value = Date.now()
    await loadGrants()
    if (error.value) return
    notice.value = '授权已撤销，列表已更新。'
    emit('changed', { type: 'revoke' })
  } catch (err) {
    reportError(err)
  } finally {
    revokingId.value = ''
  }
}

watch(() => props.hierarchy, () => {
  if (!sites.value.some(site => site.value === areaForm.siteId)) {
    areaForm.siteId = ''
    areaForm.parentId = ''
  }
  if (!grantResources.value.some(item => item.value === grantForm.resourceId)) grantForm.resourceId = ''
})
watch(() => grantForm.kind, () => {
  grantForm.resourceId = ''
})
watch(() => areaForm.siteId, () => {
  areaForm.parentId = ''
})
watch(pendingRevoke, async value => {
  if (!value) return
  await nextTick()
  revokeConfirmInput.value?.focus()
})

onMounted(() => {
  resetGrant()
  refreshData()
})
</script>

<template>
  <section class="hierarchy-access panel" :class="{ 'is-compact': compact }" aria-labelledby="hierarchy-access-title">
    <header class="access-head">
      <div>
        <h3 id="hierarchy-access-title">区域与临时授权</h3>
        <p>按站点或区域授予限时权限；到期后自动失效。</p>
      </div>
      <button class="m-button" type="button" :disabled="busy" @click="refreshData">刷新授权</button>
    </header>

    <p v-if="error" class="access-notice is-error" role="alert">{{ error }}</p>
    <p v-if="notice" class="access-notice is-success" aria-live="polite" role="status">{{ notice }}</p>

    <div v-if="!initialized" class="access-empty">
      <strong>平台层级尚未初始化</strong>
      <p>{{ isAdmin ? '请先在平台总览中完成初始化，再创建区域或管理授权。' : '管理员尚未配置站点层级，如需访问请联系管理员。' }}</p>
    </div>
    <template v-else>
      <p v-if="!isAdmin" class="access-hint">当前为只读视图，仅显示本人当前有效的授权。</p>

      <div v-if="isAdmin || canManageAreas" class="access-admin-grid">
        <form class="access-form" aria-labelledby="area-form-title" @submit.prevent="createArea">
          <h4 id="area-form-title">创建区域</h4>
          <div class="access-fields">
            <label>
              <span>所属站点</span>
              <select v-model="areaForm.siteId" required :disabled="savingArea || !sites.length">
                <option value="" disabled>请选择站点</option>
                <option v-for="site in sites" :key="site.value" :value="site.value">{{ site.label }}</option>
              </select>
            </label>
            <label>
              <span>父级区域（可选）</span>
              <select v-model="areaForm.parentId" :disabled="savingArea || !areaForm.siteId || !parentOptions.length">
                <option value="">无，作为顶层区域</option>
                <option v-for="area in parentOptions" :key="area.value" :value="area.value">{{ area.label }}</option>
              </select>
            </label>
            <label>
              <span>区域名称</span>
              <input v-model="areaForm.name" required maxlength="80" autocomplete="off" :disabled="savingArea" />
            </label>
            <label>
              <span>平面图地址（可选）</span>
              <input v-model="areaForm.floorplan" type="url" maxlength="500" autocomplete="off" placeholder="https://…" :disabled="savingArea" />
            </label>
          </div>
          <p v-if="!sites.length" class="access-hint">当前没有可用站点，请先创建站点。</p>
          <button class="m-button primary" type="submit" :disabled="savingArea || !sites.length">
            {{ savingArea ? '正在创建…' : '创建区域' }}
          </button>
        </form>

        <form class="access-form" aria-labelledby="grant-form-title" @submit.prevent="createGrant">
          <h4 id="grant-form-title">授予临时权限</h4>
          <div v-if="!canReadUsers" class="access-hint">当前账户没有用户列表读取权限，无法创建授权。</div>
          <template v-else>
            <div class="access-fields">
              <label>
                <span>被授权用户</span>
                <select v-model="grantForm.userId" required :disabled="savingGrant || !usersLoaded || !users.length">
                  <option value="" disabled>请选择已有用户</option>
                  <option v-for="user in users" :key="user.id" :value="String(user.id)">
                    {{ user.displayName || user.name }}（{{ user.name }}）
                  </option>
                </select>
              </label>
              <label>
                <span>资源类型</span>
                <select v-model="grantForm.kind" required :disabled="savingGrant">
                  <option value="site">站点</option>
                  <option value="area">区域</option>
                </select>
              </label>
              <label>
                <span>授权{{ GRANT_KIND_LABELS[grantForm.kind] }}</span>
                <select v-model="grantForm.resourceId" required :disabled="savingGrant || !grantResources.length">
                  <option value="" disabled>请选择{{ GRANT_KIND_LABELS[grantForm.kind] }}</option>
                  <option v-for="resource in grantResources" :key="resource.value" :value="resource.value">
                    {{ resource.siteName ? `${resource.label}（${resource.siteName}）` : resource.label }}
                  </option>
                </select>
              </label>
              <label>
                <span>权限范围</span>
                <select v-model="grantForm.scope" required :disabled="savingGrant">
                  <option value="read">读取</option>
                  <option value="control">控制</option>
                  <option value="manage">管理</option>
                </select>
              </label>
              <label class="access-wide-field">
                <span>到期时间（本地时间）</span>
                <input v-model="grantForm.expiresAt" type="datetime-local" required :disabled="savingGrant" />
              </label>
            </div>
            <p v-if="usersError" class="access-inline-error" role="alert">
              {{ usersError }}
              <button class="m-button small" type="button" :disabled="busy" @click="loadUsers">重试加载用户</button>
            </p>
            <p v-else-if="usersLoaded && !users.length" class="access-hint">用户列表为空，暂无可授权用户。</p>
            <p v-if="!grantResources.length" class="access-hint">当前没有可选的{{ GRANT_KIND_LABELS[grantForm.kind] }}。</p>
            <button class="m-button primary" type="submit" :disabled="savingGrant || !usersLoaded || !users.length || !grantResources.length">
              {{ savingGrant ? '正在授权…' : '创建授权' }}
            </button>
          </template>
        </form>
      </div>

      <section class="access-records" aria-labelledby="grant-records-title">
        <div class="access-records-head">
          <h4 id="grant-records-title">{{ isAdmin ? '授权记录' : '我的授权' }}</h4>
          <span>{{ visibleGrants.length }} 条</span>
        </div>
        <p v-if="loading" class="access-hint" aria-live="polite">正在读取授权记录…</p>
        <div v-else-if="!visibleGrants.length && !error" class="access-empty">
          <strong>{{ isAdmin ? '暂无授权记录' : '您暂无有效授权' }}</strong>
          <p>{{ isAdmin ? '创建授权后，记录会显示在这里。' : '如需访问站点或区域，请联系管理员授权。' }}</p>
        </div>
        <ul v-else class="access-grant-list">
          <li v-for="grant in visibleGrants" :key="grant.id" class="access-grant">
            <div class="access-grant-main">
              <strong class="access-user">{{ userName(grant.userId) }}</strong>
              <span class="access-resource">{{ GRANT_KIND_LABELS[grant.kind] || grant.kind }} · {{ resourceName(grant) }}</span>
              <div class="access-grant-meta">
                <span class="access-scope">{{ GRANT_SCOPE_LABELS[grant.scope] || grant.scope }}</span>
                <span>到期：{{ formatExpiry(grant.expiresAt) }}</span>
                <span class="access-status" :class="{ 'is-active': grantStatus(grant, now) === '有效' || grantStatus(grant, now) === '长期有效' }">
                  {{ grantStatus(grant, now) }}
                </span>
              </div>
            </div>
            <button
              v-if="isAdmin && isGrantRevocable(grant, now)"
              class="m-button small danger"
              type="button"
              :disabled="busy"
              @click="askRevoke(grant)"
            >撤销授权</button>
          </li>
        </ul>
      </section>
    </template>

    <div v-if="pendingRevoke" class="access-confirm" role="group" aria-labelledby="revoke-confirm-title">
      <h4 id="revoke-confirm-title">确认撤销授权</h4>
      <p>{{ revokeMessage }}</p>
      <form @submit.prevent="confirmRevoke">
        <label>
          <span>请输入“撤销”以确认</span>
          <input
            ref="revokeConfirmInput"
            v-model="confirmInput"
            required
            autocomplete="off"
            :disabled="Boolean(revokingId)"
          />
        </label>
        <div class="access-confirm-actions">
          <button class="m-button danger" type="submit" :disabled="Boolean(revokingId) || confirmInput !== '撤销'">
            {{ revokingId ? '正在撤销…' : '确认撤销' }}
          </button>
          <button class="m-button" type="button" :disabled="Boolean(revokingId)" @click="cancelRevoke">取消</button>
        </div>
      </form>
    </div>
  </section>
</template>
