import { can, hasAny } from './permissions.js'

// 核心能力：与服务端 PLUGIN_MANIFESTS 的 core 项保持一致，不允许被开关停用。
export const CORE_PLUGIN_IDS = Object.freeze(['realtime', 'deviceControl'])

// 一级工作区与其可见权限的唯一事实来源：导航只显示有权访问的入口，
// 但真正的隔离由服务端按账户范围强制执行。
export const WORKSPACES = [
  { id: 'platform', name: '平台总览', icon: 'globe', description: '多站点、多租户、跨站点对比与层级授权', permission: 'device:read' },
  { id: 'monitor', name: '实时监控', icon: 'activity', description: '设备总览、关键指标、区域视图与当前告警', permission: 'device:read', plugin: 'realtime' },
  { id: 'analysis', name: '数据分析', icon: 'trend', description: '历史曲线、对比分析、报表与异常统计', permission: 'report:export', plugin: 'analysis' },
  { id: 'automation', name: '自动化中心', icon: 'puzzle', description: '规则链、场景、定时计划与通知策略', permission: 'rule:read', plugin: 'automation' },
  { id: 'operations', name: '运营与维护', icon: 'gauge', description: '能耗用水、温室策略、运维工单与设备健康度', permission: 'device:read', plugin: 'operations' },
  { id: 'field', name: '现场作业', icon: 'scan', description: '二维码定位、现场拍照、巡检计划与任务', permission: 'field:manage', plugin: 'fieldOps' },
  { id: 'vision', name: '视觉智能', icon: 'camera', description: '摄像头登记、YOLO11 模型资产与视觉事件', permission: 'field:manage', plugin: 'vision' },
  { id: 'users', name: '用户管理', icon: 'users', description: '子用户、权限、设备归属与会话', permissions: ['user:read', 'user:create', 'user:update', 'user:delete'], plugin: 'users' },
  { id: 'account', name: '我的账户', icon: 'user', description: '账户信息、密码与登录会话', always: true },
  { id: 'system', name: '系统管理', icon: 'settings', description: '角色、日志、Webhook 与系统设置', permissions: ['system:manage', 'audit:read'] },
]

export function visibleWorkspaces(session, pluginState = {}) {
  return WORKSPACES.filter(workspace => {
    if (workspace.always) return Boolean(session?.user)
    // 服务端把功能停用后，对应入口不再展示；权限判定仍以服务端为准。
    if (workspace.plugin && !CORE_PLUGIN_IDS.includes(workspace.plugin) && pluginState[workspace.plugin] === false) return false
    if (workspace.permission) return can(session, workspace.permission)
    if (workspace.permissions) return hasAny(session, workspace.permissions)
    return false
  })
}

export function workspaceName(id) {
  return WORKSPACES.find(workspace => workspace.id === id)?.name || '实时监控'
}
