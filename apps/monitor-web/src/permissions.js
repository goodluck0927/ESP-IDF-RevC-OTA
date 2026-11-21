export const ROLES = ['admin', 'sub_user', 'viewer', 'operator', 'auditor']

export const ROLE_LABELS = {
  admin: '管理员',
  sub_user: '子用户',
  viewer: '查看者',
  operator: '操作员',
  auditor: '审计员',
}

export const PERMISSION_LABELS = {
  'user:read': '查看用户',
  'user:create': '创建用户',
  'user:update': '修改用户',
  'user:delete': '删除用户',
  'device:read': '查看设备',
  'device:create': '添加设备',
  'device:update': '编辑设备',
  'device:delete': '删除设备',
  'device:control': '控制设备',
  'alert:read': '查看告警',
  'alert:acknowledge': '处理告警',
  'rule:read': '查看规则',
  'rule:write': '配置规则',
  'ota:read': '查看 OTA 任务',
  'ota:execute': '执行 OTA',
  'report:export': '导出报表',
  'audit:read': '查看审计日志',
  'system:manage': '系统设置',
  'field:manage': '现场作业、摄像头与运维管理',
}

export function can(session, permission) {
  if (!session?.user) return false
  if (session.role === 'admin') return true
  if (permission.startsWith('ota:')) return false
  if (session.isAdmin) return true
  return Boolean((session.permissions || []).includes(permission))
}

export function hasAny(session, permissions) {
  return permissions.some(permission => can(session, permission))
}
