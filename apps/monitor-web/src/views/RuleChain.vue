<script setup>
import { computed, onMounted, reactive, ref } from 'vue'
import UiIcon from '../components/UiIcon.vue'
import { api } from '../stores/session'
import { fields, names, number } from '../format'

const sensorOptions = Object.entries(fields).map(([value, [label, unit]]) => ({ value, label, unit }))
const actionOptions = [
  { value: 'on', label: '开启' },
  { value: 'off', label: '关闭' },
]

const rules = ref([])
const events = ref([])
const backendError = ref('')
const loading = ref(true)
const draft = reactive({ sensor: 'temperature', operator: '>', value: '25', target: 'fan', action: 'off' })
const error = ref('')
const notice = ref('')

const sensorLabel = computed(() => sensorOptions.find(item => item.value === draft.sensor)?.label || draft.sensor)
const targetLabel = computed(() => names[draft.target] || draft.target)

async function createRule() {
  error.value = ''
  notice.value = ''
  const value = Number(draft.value)
  if (!Number.isFinite(value)) {
    error.value = '请输入有效的数值'
    return
  }
  try {
    const reply = await api('rules', {
      sensor: draft.sensor,
      operator: draft.operator,
      threshold: value,
      target: draft.target,
      action: draft.action,
      enabled: true,
    })
    rules.value = reply.rules
    events.value = reply.events
    backendError.value = reply.error || ''
    notice.value = '规则已保存，条件满足时自动执行'
  } catch (e) {
    error.value = e.message
  }
}

async function toggleRule(rule) {
  try {
    const reply = await api(`rules/${rule.id}`, { enabled: !rule.enabled }, 'PATCH')
    applyReply(reply)
    notice.value = ''
  } catch (e) {
    error.value = e.message
  }
}

async function removeRule(id) {
  try {
    const reply = await api(`rules/${id}`, undefined, 'DELETE')
    applyReply(reply)
    notice.value = ''
  } catch (e) {
    error.value = e.message
  }
}

function describe(rule) {
  const sensor = sensorOptions.find(item => item.value === rule.sensor)
  return `${sensor?.label || rule.sensor} ${rule.operator} ${number(rule.value)} ${sensor?.unit || ''}`
}

function actionText(rule) {
  return `${names[rule.target]} ${rule.action === 'on' ? '开启' : '关闭'}`
}

function applyReply(reply) {
  rules.value = reply.rules
  events.value = reply.events
  backendError.value = reply.error || ''
}

onMounted(async () => {
  try {
    const reply = await api('rules')
    applyReply(reply)
  } catch (e) {
    backendError.value = e.message
  } finally {
    loading.value = false
  }
})
</script>

<template>
  <section class="panel">
    <div class="panelhead">
      <div>
        <h2>自动化规则链</h2>
        <p>{{ rules.length }} 条规则 · 保存于本机控制台</p>
      </div>
      <UiIcon name="grid" :size="18"/>
    </div>

    <form class="ruleform" @submit.prevent="createRule">
      <label>
        条件字段
        <select v-model="draft.sensor">
          <option v-for="option in sensorOptions" :key="option.value" :value="option.value">
            {{ option.label }}
          </option>
        </select>
      </label>
      <label>
        判定
        <select v-model="draft.operator">
          <option v-for="operator in ['>', '<', '>=', '<=', '=']" :key="operator" :value="operator">{{ operator }}</option>
        </select>
      </label>
      <label>
        阈值
        <input v-model.trim="draft.value" inputmode="decimal" autocomplete="off"/>
      </label>
      <label>
        目标设备
        <select v-model="draft.target">
          <option v-for="(name, role) in names" :key="role" :value="role">{{ name }}</option>
        </select>
      </label>
      <label>
        执行动作
        <select v-model="draft.action">
          <option v-for="option in actionOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
        </select>
      </label>
      <button class="m-button primary" type="submit">添加规则</button>
    </form>

    <p class="rulepreview">{{ sensorLabel }} {{ draft.operator }} {{ draft.value }} → {{ targetLabel }} {{ draft.action === 'on' ? '开启' : '关闭' }}</p>
    <p v-if="backendError" class="rulefeedback bad">规则服务：{{ backendError }}</p>
    <p v-if="error" class="rulefeedback bad">{{ error }}</p>
    <p v-else-if="notice" class="rulefeedback good">{{ notice }}</p>

    <div v-if="rules.length" class="rulelist">
      <div v-for="rule in rules" :key="rule.id" class="ruleitem">
        <strong>{{ describe(rule) }}</strong>
        <span>→ {{ actionText(rule) }}</span>
        <label class="ruleswitch">
          <input type="checkbox" :checked="rule.enabled" @change="toggleRule(rule)"/>
          <small>{{ rule.enabled ? '启用' : '停用' }}</small>
        </label>
        <button class="ruledelete" type="button" @click="removeRule(rule.id)">删除</button>
      </div>
    </div>
    <p v-else-if="!loading" class="blank">还没有规则。添加条件后，条件满足时会自动执行。</p>

    <div class="panelhead rulehistoryhead">
      <div>
        <h3>自动触发记录</h3>
        <p>最近 {{ events.length }} 次条件满足后的执行结果</p>
      </div>
    </div>
    <div v-if="events.length" class="rulelist">
      <div v-for="event in events" :key="event.at + '-' + event.seq" class="ruleitem">
        <strong>{{ describe(event) }}</strong>
        <span>→ {{ actionText(event) }}</span>
        <span class="rulestatus">{{ event.ok ? '已确认' : '未确认' }}</span>
        <small>{{ number(event.value) }}</small>
      </div>
    </div>
    <p v-else class="blank">暂无自动触发记录</p>
  </section>
</template>

<style scoped>
.ruleform {
  display: grid;
  grid-template-columns: repeat(5, minmax(120px, 1fr)) auto;
  gap: 10px;
  padding: 0 18px 10px;
}

.ruleform label {
  display: grid;
  gap: 5px;
  font-size: 12px;
}

.ruleform select,
.ruleform input {
  min-height: 34px;
}

.rulepreview,
.rulefeedback {
  margin: 0 18px 8px;
  color: var(--app-meta);
  font-size: 12px;
}

.rulefeedback.good {
  color: var(--app-accent);
}

.rulefeedback.bad {
  color: var(--danger);
}

.rulelist {
  padding: 4px 18px 12px;
}

.ruleitem {
  display: grid;
  grid-template-columns: minmax(170px, 1fr) minmax(130px, 1fr) auto auto;
  gap: 10px;
  align-items: center;
  padding: 10px 0;
  border-top: 1px solid var(--app-line, #e1e9e3);
}

.ruleswitch {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}

.ruledelete {
  background: transparent;
  border: 0;
  color: var(--danger);
  cursor: pointer;
  font-size: 12px;
}
</style>
