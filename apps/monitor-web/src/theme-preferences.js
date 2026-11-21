export const THEMES = Object.freeze([
  { id: 'light', label: '浅色标准', description: '日常办公与管理', dark: false, color: '#29674f', background: '#f5f6f4' },
  { id: 'dark', label: '深色夜间值守', description: '低光环境长时间监控', dark: true, color: '#69b995', background: '#151c1b' },
  { id: 'contrast', label: '高对比无障碍', description: '清晰边界与强化焦点', dark: false, color: '#004f2d', background: '#ffffff' },
  { id: 'outdoor', label: '户外强光', description: '现场操作与大触控区', dark: false, color: '#005b38', background: '#ffffff' },
  { id: 'wallboard', label: '大屏展示', description: '值班室状态轮播', dark: true, color: '#78d7ab', background: '#101917' },
  { id: 'compact', label: '紧凑专业', description: '高密度工程数据', dark: false, color: '#285e49', background: '#f2f5f3' },
  { id: 'vision', label: '视觉值守', description: '摄像头与人工复核', dark: true, color: '#74cfa5', background: '#111817' },
])

export const WALLBOARD_PAGES = Object.freeze(['monitor', 'platform', 'analysis', 'vision', 'operations'])
export const themePreference = { theme: 'system', wallboardIntervalSeconds: 30 }

export function normalizeThemePreference(value) {
  const data = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const interval = Number(data.wallboardIntervalSeconds)
  return {
    theme: data.theme === 'system' || THEMES.some(item => item.id === data.theme) ? data.theme : 'system',
    wallboardIntervalSeconds: Number.isInteger(interval) && interval >= 10 && interval <= 300 ? interval : 30,
  }
}

export function themeDefinition(id) {
  return THEMES.find(item => item.id === id) || THEMES[0]
}

export function resolveTheme(preference = themePreference, systemDark = false) {
  const selected = normalizeThemePreference(preference).theme
  return selected === 'system' ? (systemDark ? 'dark' : 'light') : selected
}

export function nextWallboardPage(current, visibleIds) {
  const pages = WALLBOARD_PAGES.filter(id => visibleIds.includes(id))
  if (!pages.length) return 'monitor'
  return pages[(pages.indexOf(current) + 1 + pages.length) % pages.length]
}

export function canToggleTheme(target, event) {
  if (event?.isComposing || event?.keyCode === 229) return false
  if (['TEXTAREA', 'SELECT'].includes(target?.tagName)) return false
  if (target?.tagName === 'INPUT' && !target.disabled && !target.readOnly) return false
  return !target?.isContentEditable && !target?.closest?.('[contenteditable="true"]')
}

export function shouldRotateWallboard({ theme, hidden = false, reducedMotion = false, editing = false }) {
  return theme === 'wallboard' && !hidden && !reducedMotion && !editing
}

export function contrastRatio(foreground, background) {
  const luminance = (hex) => {
    const channels = hex.replace('#', '').match(/.{2}/g).map(value => parseInt(value, 16) / 255)
    const [red, green, blue] = channels.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    return red * 0.2126 + green * 0.7152 + blue * 0.0722
  }
  const high = Math.max(luminance(foreground), luminance(background))
  const low = Math.min(luminance(foreground), luminance(background))
  return (high + 0.05) / (low + 0.05)
}
