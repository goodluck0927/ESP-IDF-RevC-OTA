export const GRANT_KIND_LABELS = { site: '站点', area: '区域' }
export const GRANT_SCOPE_LABELS = { read: '读取', control: '控制', manage: '管理' }

/** datetime-local 按浏览器本地时区转换为后端需要的毫秒时间戳。 */
export function expiryToTimestamp(value, now = Date.now()) {
  if (typeof value !== 'string') return null
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value)
  if (!match) return null
  const [, year, month, day, hour, minute, second = '0'] = match
  const parts = [year, month, day, hour, minute, second].map(Number)
  const date = new Date(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5])
  if (!Number.isFinite(date.getTime())) return null
  const valid = date.getFullYear() === parts[0]
    && date.getMonth() === parts[1] - 1
    && date.getDate() === parts[2]
    && date.getHours() === parts[3]
    && date.getMinutes() === parts[4]
    && date.getSeconds() === parts[5]
  const timestamp = date.getTime()
  return valid && Number.isSafeInteger(timestamp) && timestamp > now ? timestamp : null
}

export function formatExpiry(value) {
  if (Number(value) === 0) return '长期有效'
  const timestamp = Number(value)
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) return '时间无效'
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime())) return '时间无效'
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(date)
}

export function localDateTimeValue(timestamp) {
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime())) return ''
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function validateGrantDraft(draft, now = Date.now()) {
  if (typeof draft?.userId !== 'string' || !draft.userId.trim()) return '请选择被授权用户。'
  if (!Object.hasOwn(GRANT_KIND_LABELS, draft.kind)) return '请选择站点或区域授权。'
  if (typeof draft.resourceId !== 'string' || !draft.resourceId.trim()) {
    return `请选择授权${GRANT_KIND_LABELS[draft.kind]}。`
  }
  if (!Object.hasOwn(GRANT_SCOPE_LABELS, draft.scope)) return '请选择有效的权限范围。'
  if (typeof draft.expiresAt !== 'string' || !draft.expiresAt) return '请选择授权到期时间。'
  if (expiryToTimestamp(draft.expiresAt, now) === null) {
    return '授权到期时间无效或已过去，请选择未来的有效时间。'
  }
  return ''
}

/** 只列出层级中真实存在的资源；区域可按所属站点进一步筛选。 */
export function resourceOptions(hierarchy, kind, siteId = '') {
  if (!['site', 'area'].includes(kind) || !hierarchy) return []
  const sites = Array.isArray(hierarchy.sites) ? hierarchy.sites : []
  const areas = Array.isArray(hierarchy.areas) ? hierarchy.areas : []
  const rows = kind === 'site' ? sites : areas
  return rows
    .filter(item => item && String(item.id || '') && (!siteId || item.siteId === siteId))
    .map(item => ({
      value: String(item.id),
      label: String(item.name || item.id),
      siteId: kind === 'area' ? String(item.siteId || '') : '',
      siteName: kind === 'area'
        ? String(sites.find(site => site.id === item.siteId)?.name || '')
        : '',
    }))
}

export function grantStatus(grant, now = Date.now()) {
  if (grant?.revokedAt) return '已撤销'
  const expiresAt = Number(grant?.expiresAt)
  if (expiresAt === 0) return '长期有效'
  return Number.isFinite(expiresAt) && expiresAt > now ? '有效' : '已过期'
}

export function isGrantRevocable(grant, now = Date.now()) {
  return Boolean(grant?.id) && ['有效', '长期有效'].includes(grantStatus(grant, now))
}

export function revokeConfirmationText(grant, { userName = '', resourceName = '' } = {}) {
  const user = userName || grant?.userId || '未知用户'
  const resource = resourceName || grant?.resourceId || '未知资源'
  const kind = GRANT_KIND_LABELS[grant?.kind] || '资源'
  const scope = GRANT_SCOPE_LABELS[grant?.scope] || '未知'
  return `确定撤销用户「${user}」对${kind}「${resource}」的${scope}权限吗？撤销后该授权立即失效，此操作不能撤回。`
}
