<script setup>
import { computed, ref } from 'vue'
import UiIcon from './UiIcon.vue'
import { endpoint, fields, number, stamp } from '../format'

const props = defineProps({ sensors: { type: Array, required: true }, now: { type: Number, required: true } })
const source = ref('')
const field = ref('temperature')
const minutes = ref(5)
const sensors = computed(() => [...props.sensors].sort((a, b) => a.id.localeCompare(b.id)))
const sensor = computed(() => sensors.value.find(s => s.id === source.value)
  ?? sensors.value.find(s => 'temperature' in s.readings) ?? sensors.value[0])
const selected = computed(() => {
  const readings = sensor.value?.readings ?? {}
  return field.value in readings ? field.value : Object.keys(readings)[0]
})
const start = computed(() => props.now - minutes.value * 60_000)
const points = computed(() => (sensor.value?.series[selected.value] ?? []).filter(([t]) => t >= start.value))
const good = computed(() => points.value.filter(([, v]) => Number.isFinite(v)))
const lastPoint = computed(() => good.value.at(-1))
const scale = computed(() => {
  if (!good.value.length) return [0, 1]
  const values = good.value.map(([, v]) => v)
  const low = Math.min(...values)
  const high = Math.max(...values)
  const padding = Math.max((high - low) * 0.18, 0.2)
  return [low - padding, high + padding]
})
const x = time => 55 + (time - start.value) / (props.now - start.value) * 580
const y = value => 169 - (value - scale.value[0]) / (scale.value[1] - scale.value[0]) * 140
const line = computed(() => {
  const segments = []
  let previous = null
  for (const [time, value] of points.value) {
    if (!Number.isFinite(value)) {
      previous = null
      continue
    }
    const command = previous !== null && time - previous <= 15_000 ? 'L' : 'M'
    segments.push(command + x(time).toFixed(1) + ' ' + y(value).toFixed(1))
    previous = time
  }
  return segments.join(' ')
})

function download() {
  if (!selected.value || !good.value.length) return
  const [label, unit] = fields[selected.value]
  const rows = [['接收时间 (UTC)', '采集端点', '指标', '数值', '单位']]
  const name = endpoint(sensor.value)
  for (const [time, value] of points.value) {
    rows.push([new Date(time).toISOString(), name, label, value ?? '', unit])
  }
  const csv = '\uFEFF' + rows.map(row => row.join(',')).join('\r\n')
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = [label, sensor.value.connector, sensor.value.address, minutes.value + '分钟'].join('-') + '.csv'
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}
</script>

<template>
  <section class="panel trend" aria-label="环境趋势">
    <div class="panelhead">
      <div><h2>环境趋势</h2><p>按采集端点查看最近读数</p></div>
      <button class="m-button small" :disabled="!good.length" @click="download">
        <UiIcon name="download" :size="14" />导出
      </button>
    </div>
    <div class="chartfilters">
      <label>采集端点
        <select aria-label="选择采集端点" :value="sensor?.id ?? ''" @change="source = $event.target.value">
          <option v-if="!sensors.length" value="">等待设备</option>
          <option v-for="item in sensors" :key="item.id" :value="item.id">{{ endpoint(item) }}</option>
        </select>
      </label>
      <label>指标
        <select aria-label="趋势指标" :value="selected" @change="field = $event.target.value">
          <option v-for="(_, key) in sensor?.readings" :key="key" :value="key">{{ fields[key][0] }}</option>
        </select>
      </label>
      <label>时间
        <select v-model.number="minutes" aria-label="趋势时间范围">
          <option v-for="range in [1, 5, 10]" :key="range" :value="range">{{ range }} 分钟</option>
        </select>
      </label>
    </div>
    <svg v-if="lastPoint" class="plot" viewBox="0 0 660 207" role="img"
         :aria-label="fields[selected][0] + '趋势，' + good.length + ' 个数据点'">
      <g v-for="n in [0, 1, 2, 3, 4]" :key="n">
        <line x1="55" x2="635" :y1="29 + n * 35" :y2="29 + n * 35" stroke="#dfe7e1" stroke-dasharray="3 4" />
        <text x="45" :y="33 + n * 35" text-anchor="end">{{ number(scale[1] - (scale[1] - scale[0]) * n / 4) }}</text>
      </g>
      <text x="55" y="15">{{ fields[selected][1] }}</text>
      <path :d="line" fill="none" stroke="#29674f" stroke-width="2.8" stroke-linecap="round" />
      <circle :cx="x(lastPoint[0])" :cy="y(lastPoint[1])" r="3.5" fill="#29674f" />
      <text x="55" y="193">{{ stamp(start) }}</text>
      <text x="345" y="193" text-anchor="middle">{{ stamp((start + now) / 2) }}</text>
      <text x="635" y="193" text-anchor="end">{{ stamp(now) }}</text>
    </svg>
    <div v-else class="emptychart"><UiIcon name="trend" :size="26" /><span>所选时段暂无有效读数</span></div>
    <div class="panelnote">
      <span class="legend"></span>{{ selected ? fields[selected][0] : '采集数据' }}
      <span class="push">{{ good.length }} 个时间点</span>
    </div>
  </section>
</template>
