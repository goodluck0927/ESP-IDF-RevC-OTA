<script setup>
import { computed } from 'vue'
import {
  ACTION_KINDS,
  CONDITION_KINDS,
  CONDITION_KIND_LABELS,
  ACTION_KIND_LABELS,
  METRIC_FIELDS,
  NOTIFY_TARGETS,
} from '../../scenes'

const props = defineProps({
  scene: { type: Object, required: true },
  devices: { type: Array, default: () => [] },
})

const emit = defineEmits(['update'])

const deviceOptions = computed(() => props.devices.map(device => ({
  value: device.role,
  label: device.name || device.role,
})))

function patch(part) {
  emit('update', { ...props.scene, ...part })
}

function updateCondition(index, key, value) {
  const conditions = props.scene.conditions.map((condition, i) => (i === index ? { ...condition, [key]: value } : condition))
  patch({ conditions })
}

// 切换条件类型时补齐该类型必需字段，避免出现缺 field 的半成品条件。
function setConditionKind(index, kind) {
  const current = props.scene.conditions[index] || {}
  const next = { ...current, kind }
  if (kind === 'metric') {
    next.field = 'temperature'
    next.operator = '>'
    next.value = ''
  } else if (kind === 'device') {
    next.field = 'status'
    next.operator = '='
    next.value = 'offline'
    next.device = next.device || ''
  } else {
    next.field = 'time'
    next.operator = 'between'
    next.value = '22:00-05:00'
  }
  const conditions = props.scene.conditions.map((condition, i) => (i === index ? next : condition))
  patch({ conditions })
}

function updateAction(index, key, value) {
  const actions = props.scene.actions.map((action, i) => (i === index ? { ...action, [key]: value } : action))
  patch({ actions })
}

function addCondition() {
  patch({ conditions: [...props.scene.conditions, { kind: 'metric', field: 'temperature', operator: '>', value: '' }] })
}

function removeCondition(index) {
  patch({ conditions: props.scene.conditions.filter((_, i) => i !== index) })
}

function addAction() {
  patch({ actions: [...props.scene.actions, { kind: 'device', device: '', target: 'on' }] })
}

function removeAction(index) {
  patch({ actions: props.scene.actions.filter((_, i) => i !== index) })
}
</script>

<template>
  <div class="scene-editor">
    <fieldset class="scene-block">
      <legend>条件组合（全部满足才触发）</legend>
      <div v-for="(condition, index) in scene.conditions" :key="`condition-${index}`" class="scene-row">
        <label class="scene-field">
          <span>类型</span>
          <select
            :value="condition.kind"
            @change="setConditionKind(index, $event.target.value)"
          >
            <option v-for="kind in CONDITION_KINDS" :key="kind" :value="kind">
              {{ CONDITION_KIND_LABELS[kind] }}
            </option>
          </select>
        </label>

        <label v-if="condition.kind === 'metric'" class="scene-field">
          <span>指标</span>
          <select
            :value="condition.field"
            @change="updateCondition(index, 'field', $event.target.value)"
          >
            <option v-for="(label, key) in METRIC_FIELDS" :key="key" :value="key">{{ label }}</option>
          </select>
        </label>

        <label v-if="condition.kind === 'device'" class="scene-field">
          <span>设备</span>
          <select
            :value="condition.device || ''"
            @change="updateCondition(index, 'device', $event.target.value)"
          >
            <option value="">请选择设备</option>
            <option v-for="option in deviceOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select>
        </label>

        <label class="scene-field scene-field--short">
          <span>判定</span>
          <select
            :value="condition.operator"
            @change="updateCondition(index, 'operator', $event.target.value)"
          >
            <option value=">">大于</option>
            <option value="<">小于</option>
            <option value=">=">大于等于</option>
            <option value="<=">小于等于</option>
            <option value="=">等于</option>
            <option v-if="condition.kind === 'schedule'" value="between">落在区间</option>
          </select>
        </label>

        <label class="scene-field scene-field--short">
          <span>{{ condition.kind === 'schedule' ? '区间（时-时）' : condition.kind === 'device' ? '期望状态' : '阈值' }}</span>
          <select
            v-if="condition.kind === 'device'"
            :value="condition.value"
            @change="updateCondition(index, 'value', $event.target.value)"
          >
            <option value="online">在线</option>
            <option value="offline">离线</option>
          </select>
          <input
            v-else
            :value="condition.value"
            :inputmode="condition.kind === 'schedule' ? 'text' : 'decimal'"
            :placeholder="condition.kind === 'schedule' ? '例如 22:00-05:00' : '例如 30'"
            @input="updateCondition(index, 'value', $event.target.value)"
          />
        </label>

        <button type="button" class="scene-remove" :aria-label="`删除第 ${index + 1} 项条件`" @click="removeCondition(index)">移除</button>
      </div>
      <p v-if="!scene.conditions.length" class="scene-hint">尚未添加条件，场景不会触发。</p>
      <button type="button" class="m-button small" @click="addCondition">添加条件</button>
    </fieldset>

    <fieldset class="scene-block">
      <legend>动作组合（按顺序执行）</legend>
      <div v-for="(action, index) in scene.actions" :key="`action-${index}`" class="scene-row">
        <label class="scene-field">
          <span>动作</span>
          <select :value="action.kind" @change="updateAction(index, 'kind', $event.target.value)">
            <option v-for="kind in ACTION_KINDS" :key="kind" :value="kind">
              {{ ACTION_KIND_LABELS[kind] }}
            </option>
          </select>
        </label>

        <label v-if="action.kind === 'device'" class="scene-field">
          <span>目标设备</span>
          <select :value="action.device || ''" @change="updateAction(index, 'device', $event.target.value)">
            <option value="">请选择设备</option>
            <option v-for="option in deviceOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select>
        </label>

        <label v-if="action.kind === 'device'" class="scene-field scene-field--short">
          <span>动作</span>
          <select :value="action.target" @change="updateAction(index, 'target', $event.target.value)">
            <option value="on">开启</option>
            <option value="off">关闭</option>
          </select>
        </label>

        <label v-if="action.kind === 'notify'" class="scene-field scene-field--short">
          <span>通知对象</span>
          <select :value="action.target" @change="updateAction(index, 'target', $event.target.value)">
            <option v-for="option in NOTIFY_TARGETS" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select>
        </label>

        <label v-if="action.kind === 'notify'" class="scene-field scene-field--wide">
          <span>通知内容</span>
          <input
            :value="action.message"
            placeholder="例如：温度超限，已开启通风"
            @input="updateAction(index, 'message', $event.target.value)"
          />
        </label>

        <label v-if="action.kind === 'record'" class="scene-field scene-field--wide">
          <span>事件备注</span>
          <input :value="action.note" placeholder="例如：触发灌溉流程" @input="updateAction(index, 'note', $event.target.value)" />
        </label>

        <label v-if="action.kind === 'wait'" class="scene-field scene-field--short">
          <span>等待秒数</span>
          <input type="number" min="0" :value="Math.round((action.ms || 0) / 1000)" @input="updateAction(index, 'ms', Number($event.target.value) * 1000)" />
        </label>

        <label v-if="action.kind === 'retry'" class="scene-field scene-field--short">
          <span>重试次数</span>
          <input type="number" min="0" :value="action.times || 1" @input="updateAction(index, 'times', Number($event.target.value))" />
        </label>

        <button type="button" class="scene-remove" :aria-label="`删除第 ${index + 1} 项动作`" @click="removeAction(index)">移除</button>
      </div>
      <p v-if="!scene.actions.length" class="scene-hint">尚未添加动作。</p>
      <button type="button" class="m-button small" @click="addAction">添加动作</button>
    </fieldset>
  </div>
</template>

<style scoped>
.scene-editor {
  display: grid;
  gap: 14px;
}

.scene-block {
  display: grid;
  gap: 10px;
  margin: 0;
  padding: 12px 14px 14px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-md);
  background: var(--app-surface-2);
}

.scene-block legend {
  padding: 0 6px;
  color: var(--app-muted);
  font-size: var(--font-xs);
}

.scene-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: end;
}

.scene-field {
  display: grid;
  gap: 4px;
  min-width: 150px;
  flex: 1 1 150px;
}

.scene-field span {
  color: var(--app-muted);
  font-size: var(--font-xs);
}

.scene-field--short {
  min-width: 110px;
  flex: 0 1 130px;
}

.scene-field--wide {
  min-width: 220px;
  flex: 2 1 220px;
}

.scene-field select,
.scene-field input {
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

.scene-remove {
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid var(--danger-border);
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--danger);
  cursor: pointer;
  font-size: var(--font-xs);
}

.scene-hint {
  margin: 0;
  color: var(--app-muted);
  font-size: var(--font-xs);
}

@media (max-width: 640px) {
  .scene-field,
  .scene-field--short,
  .scene-field--wide {
    min-width: 100%;
    flex: 1 1 100%;
  }
}
</style>
