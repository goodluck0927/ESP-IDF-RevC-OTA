import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const visionSource = readFileSync(join(here, 'views', 'VisionView.vue'), 'utf8')

// 第九轮：摄像头直播断流重连改为指数退避，不再按固定间隔无限打本机服务。
test('摄像头直播重连改用退避调度器而不是固定间隔', () => {
  assert.match(visionSource, /import \{ createBackoffScheduler \} from '\.\.\/data-quality\.js'/)
  assert.match(visionSource, /createBackoffScheduler\(\{ baseMs: 2500, maxMs: 30000, factor: 2 \}\)/)
  assert.doesNotMatch(visionSource, /setTimeout\(connect,\s*\d+\)/)
})

test('断流重连前先记录失败并把退避等待时间告诉用户', () => {
  assert.match(visionSource, /backoff\.controller\.recordFailure\(\)/)
  assert.match(visionSource, /backoff\.schedule\(\(\) => \{ void connect\(\) \}\)/)
  assert.match(visionSource, /画面连接中断，\$\{waitSeconds\} 秒后重连/)
})

test('取到画面后重置退避计数，避免偶发断流被历史失败次数拖慢', () => {
  assert.match(visionSource, /backoff\.controller\.recordSuccess\(\)/)
})

test('切换摄像头或离开摄像头页时立即停止重连', () => {
  assert.match(visionSource, /backoff\.cancel\(\)/)
  assert.match(visionSource, /stopped = true/)
})

test('重连状态复用既有的 ReconnectHint 组件呈现', () => {
  // 与 AnalysisView/ReportView 一致，按需加载既有组件，不另造一套样式。
  assert.match(visionSource, /defineAsyncComponent\(\(\) => import\('\.\.\/components\/ui\/ReconnectHint\.vue'\)\)/)
  assert.match(visionSource, /<ReconnectHint :connected="liveConnected" :reconnect="liveReconnect" \/>/)
})
