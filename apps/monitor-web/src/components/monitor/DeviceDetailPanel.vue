<script setup>
import { computed } from 'vue'
import UiIcon from '../UiIcon.vue'
import { age, stamp } from '../../format'

const props = defineProps({
  item: { type: Object, default: null },
  now: { type: Number, required: true },
  connected: { type: Boolean, default: false },
  stale: { type: Boolean, default: false },
  canControl: { type: Boolean, default: false },
})
const emit = defineEmits(['close', 'select-relay'])

const readings = computed(() => {
  if (!props.item) return []
  if (props.item.readings && typeof props.item.readings === 'object') {
    return Object.entries(props.item.readings).map(([key, value]) => ({ key, value }))
  }
  return []
})

function tone(item) {
  if (!item) return 'neutral'
  if (item.fresh && props.connected) return 'good'
  if (/超时|失败|离线|无效/.test(item.status || '')) return 'bad'
  if (/延迟|待遥测|待确认/.test(item.status || '')) return 'amber'
  return 'neutral'
}
</script>

<template>
  <Transition name="detail-fade">
    <aside v-if="item" class="detailpanel" aria-label="设备详情" role="complementary">
      <header class="detailhead">
        <div>
          <strong>{{ item.name }}</strong>
          <small>{{ item.kind || '设备' }} · {{ item.id }}</small>
        </div>
        <button class="iconbutton" type="button" aria-label="关闭设备详情" @click="emit('close')">
          <UiIcon name="close" :size="15"/>
        </button>
      </header>

      <div class="detailstatus">
        <span class="pill status-pill" :class="tone(item)"><i class="dot"/>{{ item.status }}</span>
        <small>{{ item.seen ? `${stale ? '上次回报' : '最近回报'} ${stamp(item.seen)} · ${age(item.seen, now)}` : '尚未上报' }}</small>
      </div>

      <dl class="detailgrid">
        <div v-if="item.region"><dt>所在区域</dt><dd>{{ item.region }}</dd></div>
        <div v-if="item.alerts"><dt>未处理告警</dt><dd class="bad-text">{{ item.alerts }} 条</dd></div>
        <div><dt>设备类型</dt><dd>{{ item.kind || '设备' }}</dd></div>
        <div v-if="item.detail"><dt>最新状态</dt><dd>{{ item.detail }}</dd></div>
      </dl>

      <div v-if="readings.length" class="detailreadings">
        <h3>实时读数</h3>
        <ul>
          <li v-for="reading in readings" :key="reading.key">
            <span>{{ reading.key }}</span>
            <strong class="tnum">{{ reading.value ?? '—' }}</strong>
          </li>
        </ul>
      </div>

      <button
        v-if="canControl && item.kind === '继电器'"
        class="m-button primary detailaction"
        type="button"
        @click="emit('select-relay', item.id)"
      >
        在继电器控制中选中
      </button>
    </aside>
  </Transition>
</template>

<style scoped>
.detailpanel {
  display: grid;
  gap: 12px;
  padding: 14px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-lg);
  background: var(--app-surface);
}
.detailhead {
  display: flex;
  align-items: start;
  justify-content: space-between;
  gap: 8px;
}
.detailhead strong {
  display: block;
  font-size: var(--font-md);
  overflow-wrap: anywhere;
}
.detailhead small {
  color: var(--app-meta);
  font-size: 12px;
}
.detailstatus {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.detailstatus small {
  color: var(--app-muted);
  font-size: 12px;
}
.status-pill {
  min-height: 28px;
  padding: 4px 9px;
  border: 1px solid var(--app-border);
  border-radius: var(--radius-pill);
  background: var(--app-surface-2);
}
.status-pill.good { color: var(--success); border-color: var(--success-border); background: var(--success-soft); }
.status-pill.amber { color: var(--warning); border-color: var(--warning-border); background: var(--warning-soft); }
.status-pill.bad { color: var(--danger); border-color: var(--danger-border); background: var(--danger-soft); }
.status-pill .dot { background: currentColor; }
.detailgrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  margin: 0;
}
.detailgrid div { display: grid; gap: 2px; }
.detailgrid dt {
  color: var(--app-meta);
  font-size: 11px;
}
.detailgrid dd {
  margin: 0;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.bad-text { color: var(--danger); }
.detailreadings h3 {
  margin: 0 0 6px;
  font-size: 12px;
  color: var(--app-muted);
}
.detailreadings ul {
  display: grid;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.detailreadings li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 9px;
  border-radius: var(--radius-sm);
  background: var(--app-surface-2);
  font-size: 12px;
}
.detailaction { width: 100%; min-height: 44px; }
.detail-fade-enter-active, .detail-fade-leave-active {
  transition: opacity 180ms ease, transform 180ms ease;
}
.detail-fade-enter-from, .detail-fade-leave-to {
  opacity: 0;
  transform: translateX(8px);
}
@media (prefers-reduced-motion: reduce) {
  .detail-fade-enter-active, .detail-fade-leave-active { transition: none; }
  .detail-fade-enter-from, .detail-fade-leave-to { transform: none; }
}
</style>
