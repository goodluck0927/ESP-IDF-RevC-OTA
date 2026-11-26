<script setup>
import WorkspaceFrame from '../components/ui/WorkspaceFrame.vue'
import { computed, onMounted, ref } from 'vue'
import { api, session } from '../stores/session.js'
import { can } from '../permissions.js'
import HierarchyAccessPanel from '../components/platform/HierarchyAccessPanel.vue'

const loading = ref(false)
const error = ref('')
const hierarchy = ref(null)
const overview = ref(null)
const comparison = ref(null)
const form = ref({
  organizationName: '默认组织',
  siteName: '一号温室',
  siteType: 'greenhouse',
  timezone: 'Asia/Shanghai',
})
const siteForm = ref({ name: '', type: 'greenhouse', location: '', ownerName: '', areaSizeM2: '' })
const SITE_TYPES = [
  ['greenhouse', '温室'], ['plastic_house', '大棚'], ['workshop', '车间'],
  ['campus', '园区'], ['lab', '实验室'], ['warehouse', '仓储'], ['custom', '自定义'],
]
const blankSite = () => ({ name: '', type: 'greenhouse', location: '', ownerName: '', areaSizeM2: '' })

const initialized = computed(() => Boolean(hierarchy.value?.initialized))
const sites = computed(() => overview.value?.sites || [])
const metrics = computed(() => comparison.value?.metrics || [])
const canManage = computed(() => can(session, 'system:manage'))
const canCompare = computed(() => can(session, 'report:export'))
const comparisonError = ref('')

async function load() {
  loading.value = true
  error.value = ''
  try {
    hierarchy.value = await api('r9/platform/hierarchy')
    comparisonError.value = ''
    overview.value = null
    comparison.value = null
    if (hierarchy.value?.initialized) {
      const [overviewReply, comparisonReply] = await Promise.all([
        api('r9/platform/overview'),
        canCompare.value
          ? api('r9/platform/comparison?metrics=temperature,humidity,illuminance,co2')
          : Promise.resolve({ metrics: [], sites: [] }),
      ])
      overview.value = overviewReply
      comparison.value = comparisonReply
    }
  } catch (err) {
    error.value = err.message
  } finally {
    loading.value = false
  }
}

async function initialize() {
  if (!canManage.value) return
  error.value = ''
  try {
    await api('r9/platform/initialize', { ...form.value })
    await load()
  } catch (err) {
    error.value = err.message
  }
}

async function createSite() {
  if (!canManage.value) return
  error.value = ''
  try {
    const payload = { ...siteForm.value }
    if (payload.areaSizeM2 !== '') payload.areaSizeM2 = Number(payload.areaSizeM2)
    else delete payload.areaSizeM2
    await api('r9/platform/sites', payload)
    siteForm.value = blankSite()
    await load()
  } catch (err) {
    error.value = err.message
  }
}

onMounted(load)
</script>

<template>
  <WorkspaceFrame title="平台总览" description="按组织、站点和区域查看设备，并比较各站点的运行情况。">
    <template #actions>
      <button class="m-button" type="button" :disabled="loading" @click="load">刷新</button>
    </template>
  <section class="workspace-view platform-view">
    <p v-if="error" class="notice bad" role="alert">{{ error }}</p>
    <p v-if="comparisonError" class="notice bad" role="alert">{{ comparisonError }}</p>
    <div v-if="!initialized" class="panel">
      <h3>{{ canManage ? '初始化平台层级' : '站点层级尚未初始化' }}</h3>
      <p>{{ canManage ? '将创建默认组织、默认站点和默认区域。现有设备归属保持不变，迁移后可逐步挂接到层级。' : '请联系管理员完成站点配置；当前账户不能自行初始化组织层级。' }}</p>
      <form v-if="canManage" class="site-form" @submit.prevent="initialize">
        <label><span>组织名称</span><input v-model.trim="form.organizationName" required /></label>
        <label><span>站点名称</span><input v-model.trim="form.siteName" required /></label>
        <label>
          <span>站点类型</span>
          <select v-model="form.siteType">
            <option v-for="[value, label] in SITE_TYPES" :key="value" :value="value">{{ label }}</option>
          </select>
        </label>
        <button class="m-button primary" type="submit">初始化</button>
      </form>
    </div>
    <template v-else>
      <div class="metric-grid">
        <article class="metric-card"><strong>{{ overview?.totalSites || 0 }}</strong><span>站点</span></article>
        <article class="metric-card"><strong>{{ overview?.totalAreas || 0 }}</strong><span>区域</span></article>
        <article class="metric-card"><strong>{{ overview?.totalDevices || 0 }}</strong><span>设备</span></article>
        <article class="metric-card"><strong>{{ overview?.totalAlerts || 0 }}</strong><span>告警</span></article>
      </div>
      <div class="panel">
        <div class="panel-title"><h3>站点健康度</h3><small>{{ overview?.scope === 'organization' ? '组织全局范围' : '已授权站点范围' }}</small></div>
        <div class="site-grid">
          <article v-for="site in sites" :key="site.id" class="site-card">
            <strong>{{ site.name }}</strong>
            <dl>
              <dt>类型</dt><dd>{{ site.type }}</dd>
              <dt>区域</dt><dd>{{ site.areaCount }}</dd>
              <dt>健康分</dt><dd>{{ site.healthScore ?? '未知' }}</dd>
              <dt>在线率</dt><dd>{{ site.onlineRate == null ? '未知' : `${Math.round(site.onlineRate * 100)}%` }}</dd>
            </dl>
          </article>
        </div>
      </div>
      <div v-if="canCompare" class="panel">
        <div class="panel-title"><h3>跨站点对比</h3><small>基于已授权站点和已挂接传感器的真实读数。</small></div>
        <table class="data-table">
          <thead>
            <tr><th>站点</th><th v-for="metric in metrics" :key="metric">{{ metric }}</th></tr>
          </thead>
          <tbody>
            <tr v-for="site in comparison?.sites || []" :key="site.id">
              <td>{{ site.name }}</td>
              <td v-for="metric in metrics" :key="metric">
                {{ site.metrics?.[metric]?.average ?? '暂无数据' }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="canManage" class="panel">
        <h3>新增站点</h3>
        <form class="site-form" @submit.prevent="createSite">
          <label><span>站点名称</span><input v-model.trim="siteForm.name" required /></label>
          <label>
            <span>站点类型</span>
            <select v-model="siteForm.type">
              <option v-for="[value, label] in SITE_TYPES" :key="value" :value="value">{{ label }}</option>
            </select>
          </label>
          <label><span>位置</span><input v-model.trim="siteForm.location" /></label>
          <label><span>负责人</span><input v-model.trim="siteForm.ownerName" /></label>
          <label><span>面积（m²）</span><input v-model.number="siteForm.areaSizeM2" min="0" /></label>
          <button class="m-button primary" type="submit">创建站点</button>
        </form>
      </div>
      <HierarchyAccessPanel :hierarchy="hierarchy" @changed="load" @error="comparisonError = $event" />
    </template>
  </section>
  </WorkspaceFrame>
</template>

<style scoped src="../styles/platform.css"></style>
