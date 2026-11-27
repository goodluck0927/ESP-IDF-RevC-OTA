import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { BASE_COMMANDS, filterCommands } from './command-palette.js'
import {
  DEVICE_PREFIX,
  SCENE_PREFIX,
  buildDeviceCommands,
  buildSceneCommands,
  clearTargetCommands,
  loadTargetCommands,
  refreshTargetCommands,
} from './command-targets.js'
import { buildWorkspaceHash, parseWorkspaceRoute } from './workspace-route.js'

const here = dirname(fileURLToPath(import.meta.url))
const read = (...parts) => readFileSync(join(here, ...parts), 'utf8')

const paletteSource = read('components', 'ui', 'CommandPalette.vue')
const appSource = read('App.vue')
const dashboardSource = read('views', 'Dashboard.vue')
const sceneSource = read('views', 'SceneView.vue')

const devices = [
  { role: 'dev-01', name: '温室一号', configured: true },
  { role: 'dev-02', name: '', configured: false },
]
const scenes = [
  { id: 'scene-night', name: '夜间降温', enabled: true },
  { id: 'scene-morning', name: '清晨通风', enabled: false },
]

function replyLoader(path) {
  if (path === 'devices') return { devices }
  if (path === 'scenes') return { scenes }
  throw new Error(`未知接口：${path}`)
}

// 一、动态命令生成：结构与 BASE_COMMANDS 同构，字段与定位信息正确。
test('动态命令生成：设备与场景的命令字段与 BASE_COMMANDS 同构', () => {
  const deviceCommands = buildDeviceCommands(devices)
  assert.equal(deviceCommands.length, 2)
  assert.deepEqual(deviceCommands[0], {
    id: `${DEVICE_PREFIX}dev-01`,
    label: '设备：温室一号',
    keywords: ['device', '设备', 'dev-01'],
    workspace: 'monitor',
    target: { device: 'dev-01' },
  })
  // 显示名复用 format.js 的 roleName：没有 name 时回退到 role。
  assert.equal(deviceCommands[1].label, '设备：dev-02')
  assert.deepEqual(deviceCommands[1].target, { device: 'dev-02' })

  const sceneCommands = buildSceneCommands(scenes)
  assert.equal(sceneCommands.length, 2)
  assert.deepEqual(sceneCommands[0], {
    id: `${SCENE_PREFIX}scene-night`,
    label: '场景：夜间降温',
    keywords: ['scene', '场景', 'scene-night'],
    workspace: 'automation',
    target: { scene: 'scene-night' },
  })
  // 场景显示名取场景自身的 name 字段，与场景编排页一致。
  assert.equal(sceneCommands[1].label, '场景：清晨通风')
})

test('动态命令生成：id 不与静态命令冲突，也不互相重复', () => {
  const staticIds = new Set(BASE_COMMANDS.map(command => command.id))
  const dynamic = [...buildDeviceCommands(devices), ...buildSceneCommands(scenes)]
  const dynamicIds = dynamic.map(command => command.id)
  for (const id of dynamicIds) {
    assert.ok(!staticIds.has(id), `动态命令 id ${id} 与静态命令冲突`)
    assert.ok(id.includes(':'), `动态命令 id ${id} 应带类型前缀`)
  }
  assert.equal(new Set(dynamicIds).size, dynamicIds.length)
})

test('动态命令生成：缺字段的条目被跳过，不产生空 id', () => {
  assert.deepEqual(buildDeviceCommands([{ name: '没有角色' }, null, { role: '' }]), [])
  assert.deepEqual(buildSceneCommands([{ name: '没有 id' }, null, { id: '' }]), [])
  assert.deepEqual(buildDeviceCommands(undefined), [])
  assert.deepEqual(buildSceneCommands('不是数组'), [])
})

// 二、失败降级：接口不可用时返回空列表而不是抛错，静态命令照常可用。
test('失败降级：接口全部失败时返回空列表，不抛出异常', async () => {
  clearTargetCommands()
  const failing = async () => { throw new Error('本机服务不可用') }
  const commands = await loadTargetCommands(failing)
  assert.deepEqual(commands, [])
})

test('失败降级：单个接口失败时另一个接口的目标照常返回', async () => {
  clearTargetCommands()
  const halfFailing = async path => {
    if (path === 'scenes') throw new Error('场景接口不可用')
    return replyLoader(path)
  }
  const commands = await loadTargetCommands(halfFailing)
  assert.deepEqual(commands.map(command => command.id), ['device:dev-01', 'device:dev-02'])
})

test('失败降级：全部失败时不写缓存，下次打开仍会重试', async () => {
  clearTargetCommands()
  let calls = 0
  const failing = async () => { calls += 1; throw new Error('本机服务不可用') }
  await loadTargetCommands(failing)
  await loadTargetCommands(failing)
  // 一次加载请求设备与场景两个接口；两次加载共 4 次，说明失败没有写缓存。
  assert.equal(calls, 4)
})

test('会话内缓存：第二次打开不重复请求，显式刷新才重新拉取', async () => {
  clearTargetCommands()
  let calls = 0
  const loader = async path => {
    calls += 1
    return replyLoader(path)
  }
  const first = await loadTargetCommands(loader)
  const second = await loadTargetCommands(loader)
  assert.equal(calls, 2, '设备与场景各请求一次，第二次打开命中缓存')
  assert.deepEqual(second, first)
  const refreshed = await refreshTargetCommands(loader)
  assert.equal(calls, 4)
  assert.deepEqual(refreshed, first)
})

// 三、过滤：动态命令能被现有的 filterCommands 按中文名检索到。
test('过滤：动态命令可通过中文设备名与场景名检索到', () => {
  const merged = [...BASE_COMMANDS, ...buildDeviceCommands(devices), ...buildSceneCommands(scenes)]
  const deviceHits = filterCommands(merged, '温室一号', 24)
  assert.equal(deviceHits.length, 1)
  assert.equal(deviceHits[0].id, 'device:dev-01')
  assert.equal(deviceHits[0].target.device, 'dev-01')

  const sceneHits = filterCommands(merged, '夜间降温', 24)
  assert.equal(sceneHits.length, 1)
  assert.equal(sceneHits[0].id, 'scene:scene-night')
  assert.equal(sceneHits[0].target.scene, 'scene-night')

  // 角色名与场景 id 也可检索。
  assert.equal(filterCommands(merged, 'dev-02', 24)[0].id, 'device:dev-02')
  assert.equal(filterCommands(merged, 'scene-morning', 24)[0].id, 'scene:scene-morning')
})

test('过滤：静态命令始终可检索，动态命令不会顶掉静态条目', () => {
  const merged = [...BASE_COMMANDS, ...buildDeviceCommands(devices), ...buildSceneCommands(scenes)]
  const hits = filterCommands(merged, '前往', 24)
  assert.ok(hits.length >= 11)
  for (const command of BASE_COMMANDS) {
    assert.ok(hits.some(hit => hit.id === command.id), `静态命令 ${command.id} 被动态命令挤掉了`)
  }
})

// 四、深链往返：scene 参数进得去也出得来，旧链接解析结果不变。
test('深链往返：scene 参数组装与解析一致', () => {
  assert.equal(buildWorkspaceHash('automation', { scene: 'scene-night' }), '#automation?scene=scene-night')
  assert.deepEqual(parseWorkspaceRoute('#automation?scene=scene-night'), {
    id: 'automation',
    metric: '',
    device: '',
    scene: 'scene-night',
    tab: '',
  })
  assert.deepEqual(parseWorkspaceRoute(buildWorkspaceHash('automation', { scene: 'scene-night' })), {
    id: 'automation',
    metric: '',
    device: '',
    scene: 'scene-night',
    tab: '',
  })
  // scene 为空时不追加查询串，与 metric / device 的既有行为一致。
  assert.equal(buildWorkspaceHash('monitor', { scene: '' }), '#monitor')
  assert.equal(buildWorkspaceHash('monitor', { device: 'dev-01', scene: 'scene-night' }), '#monitor?device=dev-01&scene=scene-night')
})

test('深链往返：旧链接（无查询串 / 只有 metric / 只有 device）解析结果不变', () => {
  assert.deepEqual(parseWorkspaceRoute('#monitor'), { id: 'monitor', metric: '', device: '', scene: '', tab: '' })
  assert.deepEqual(parseWorkspaceRoute('#analysis?metric=temperature'), {
    id: 'analysis',
    metric: 'temperature',
    device: '',
    scene: '',
    tab: '',
  })
  assert.deepEqual(parseWorkspaceRoute('#monitor?device=dev-01'), {
    id: 'monitor',
    metric: '',
    device: 'dev-01',
    scene: '',
    tab: '',
  })
  assert.ok('scene' in parseWorkspaceRoute('#monitor'), 'scene 必须出现在解析结果里')
})

// 五、源码级断言：动态命令与深链落地必须真的接在视图上。
test('源码级：命令面板真的合并并过滤静态与动态命令', () => {
  assert.match(paletteSource, /dynamicCommands\s*:\s*\{\s*type:\s*Array/)
  assert.match(paletteSource, /\[\.\.\.BASE_COMMANDS,\s*\.\.\.props\.dynamicCommands\]/)
  assert.match(paletteSource, /filterCommands\(mergedCommands\.value, query\.value, RESULT_LIMIT\)/)
  // 结果条数上限必须大于 filterCommands 的默认值 8，否则空查询时看不到动态目标。
  const limit = Number(paletteSource.match(/RESULT_LIMIT\s*=\s*(\d+)/)?.[1])
  assert.ok(limit > 8, `RESULT_LIMIT 必须大于 8，当前是 ${limit}`)
  // 键盘长按 ↓ 时把选中项滚进可视区，避免选中看不见的那一行。
  assert.match(paletteSource, /scrollIntoView/)
})

test('源码级：App 侧真的用目标字段切换工作区，并把动态命令传给面板', () => {
  assert.match(appSource, /import\('\.\/command-targets\.js'\)/)
  assert.match(appSource, /:dynamic-commands="commandTargets"/)
  assert.match(appSource, /const target = command\.target \|\| \{\}/)
  assert.match(appSource, /if \(target\.device\) context\.device = target\.device/)
  assert.match(appSource, /if \(target\.scene\) context\.scene = target\.scene/)
  assert.match(appSource, /setWorkspace\(command\.workspace, context\)/)
  // 面板首次打开时才拉取目标，不在启动时请求。
  assert.match(appSource, /watch\(commandOpen, open => \{/)
})

test('源码级：监控页真的消费 URL 的 device 参数', () => {
  assert.match(dashboardSource, /device:\s*\{\s*type:\s*String/)
  assert.match(dashboardSource, /props\.device/)
  assert.match(dashboardSource, /applyRouteDevice/)
  // 只在命中已配置设备时自动选中，未命中时沿用原有默认选择。
  assert.match(dashboardSource, /configuredDevices\.value\.some\(device => device\.role === role\)/)
})

test('源码级：场景编排页真的消费 URL 的 scene 参数', () => {
  assert.match(sceneSource, /props\.context\?\.scene/)
  assert.match(sceneSource, /applyRouteScene/)
  assert.match(sceneSource, /scenes\.value\.find\(item => item\.id === id\)/)
})
