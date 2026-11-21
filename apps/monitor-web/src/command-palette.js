/** 全局命令面板索引：静态导航 + 当前会话内可搜索目标。 */
export const BASE_COMMANDS = [
  { id: 'monitor', label: '前往：实时监控', keywords: ['overview', '总览', '监控'], workspace: 'monitor' },
  { id: 'analysis', label: '前往：数据分析', keywords: ['history', '报表', '曲线'], workspace: 'analysis' },
  { id: 'automation', label: '前往：自动化中心', keywords: ['rule', 'scene', '规则', '场景'], workspace: 'automation' },
  { id: 'operations', label: '前往：运营与维护', keywords: ['energy', 'ticket', 'health', '能耗', '工单', '健康度'], workspace: 'operations' },
  { id: 'field', label: '前往：现场作业', keywords: ['qr', 'photo', 'inspection', '扫码', '拍照', '巡检'], workspace: 'field' },
  { id: 'vision', label: '前往：视觉智能', keywords: ['camera', 'yolo', '火焰', '摄像头', '视觉'], workspace: 'vision' },
  { id: 'system', label: '前往：系统管理', keywords: ['user', 'audit', 'webhook', '用户', '审计', '设置'], workspace: 'system' },
  { id: 'devices', label: '前往：设备管理', keywords: ['device', '设备', '添加', '删除'], workspace: 'monitor', section: 'devices' },
  { id: 'rules', label: '前往：规则链', keywords: ['rule', '规则', '自动化'], workspace: 'automation', section: 'rules' },
  { id: 'alerts', label: '前往：运行提醒', keywords: ['alert', '告警', '提醒'], workspace: 'monitor', section: 'alerts' },
  { id: 'self-check', label: '前往：系统自检', keywords: ['health', '诊断', '自检'], workspace: 'system', section: 'self-check' },
]

function normalize(value) {
  return String(value || '').trim().toLowerCase()
}

export function filterCommands(commands, query, limit = 8) {
  const text = normalize(query)
  if (!text) return commands.slice(0, limit)
  const scored = []
  for (const command of commands) {
    const haystack = [command.label, command.keywords?.join(' ') || ''].join(' ').toLowerCase()
    const index = haystack.indexOf(text)
    if (index >= 0) scored.push({ command, score: command.label.toLowerCase().startsWith(text) ? 0 : index + 1 })
  }
  return scored.sort((a, b) => a.score - b.score).slice(0, limit).map(item => item.command)
}
