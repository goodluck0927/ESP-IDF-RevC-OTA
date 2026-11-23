// 会话内可搜索目标：把当前会话可见的设备与场景转成与 BASE_COMMANDS 同构的动态命令，
// 供全局命令面板在静态导航之外直接定位到具体对象。
// 本模块由命令面板首次打开时动态载入，不进入首屏分块；拉取失败时降级为空列表，
// 静态导航命令照常可用，面板不报错、不阻塞。

import { api } from './stores/session.js'
import { roleName } from './format.js'

// 动态命令的 id 前缀：与静态命令的 id 空间隔离，合并去重时互不覆盖。
export const DEVICE_PREFIX = 'device:'
export const SCENE_PREFIX = 'scene:'

// 设备 → 动态命令。显示名复用 format.js 的 roleName，避免另写一套命名规则；
// role 同时进 keywords，方便运维直接按角色名检索。
export function buildDeviceCommands(devices = []) {
  const list = Array.isArray(devices) ? devices : []
  return list
    .filter(device => device?.role)
    .map(device => ({
      id: DEVICE_PREFIX + device.role,
      label: `设备：${roleName(device)}`,
      keywords: ['device', '设备', String(device.role)],
      workspace: 'monitor',
      target: { device: String(device.role) },
    }))
}

// 场景 → 动态命令。显示名取场景自身的 name 字段，与场景编排页显示一致。
export function buildSceneCommands(scenes = []) {
  const list = Array.isArray(scenes) ? scenes : []
  return list
    .filter(scene => scene?.id)
    .map(scene => ({
      id: SCENE_PREFIX + scene.id,
      label: `场景：${scene.name || scene.id}`,
      keywords: ['scene', '场景', String(scene.id)],
      workspace: 'automation',
      target: { scene: String(scene.id) },
    }))
}

// 单个接口的降级读取：接口不可用时返回空命令而不是抛出，
// 保证面板仍可使用静态导航命令。
async function readSection(loader, path, build) {
  try {
    const reply = await loader(path)
    return { commands: build(reply), ok: true }
  } catch {
    return { commands: [], ok: false }
  }
}

// 会话内缓存：面板第二次打开不重复请求。全部接口都失败时不写缓存，
// 下次打开仍可重试；换人登录时用 refreshTargetCommands 强制刷新。
let cached = null
let inflight = null
let generation = 0

async function fetchAll(loader, token) {
  const [deviceSection, sceneSection] = await Promise.all([
    readSection(loader, 'devices', reply => buildDeviceCommands(reply?.devices)),
    readSection(loader, 'scenes', reply => buildSceneCommands(reply?.scenes)),
  ])
  const commands = [...deviceSection.commands, ...sceneSection.commands]
  // 刷新期间发出的旧请求不再写回缓存，避免覆盖新会话的结果。
  if (token === generation && (deviceSection.ok || sceneSection.ok)) cached = commands
  return commands
}

// 拉取会话内的设备与场景命令。loader 缺省走会话 api，测试可注入假实现。
export async function loadTargetCommands(loader = api) {
  if (cached) return cached
  if (!inflight) {
    const token = generation
    inflight = fetchAll(loader, token)
  }
  try {
    return await inflight
  } finally {
    inflight = null
  }
}

// 显式刷新：丢弃缓存并重新拉取（换人登录后旧目标不再适用）。
export async function refreshTargetCommands(loader = api) {
  generation += 1
  cached = null
  inflight = null
  return loadTargetCommands(loader)
}

// 清空缓存：登出或会话切换时调用，避免把上一位用户的设备名留在面板里。
export function clearTargetCommands() {
  generation += 1
  cached = null
  inflight = null
}
