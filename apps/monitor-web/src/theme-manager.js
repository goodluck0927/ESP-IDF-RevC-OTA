import { reactive } from 'vue'
import { normalizeThemePreference, resolveTheme, themeDefinition } from './theme-preferences.js'

export const themeState = reactive({ ...normalizeThemePreference(), resolved: 'light', ready: false })
let media = null
let watcher = null
let apiClient = null
let revision = 0
let confirmedPreference = normalizeThemePreference()

function syncPwa(theme) {
  const definition = themeDefinition(theme)
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', definition.color)
  document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', definition.dark ? 'dark' : 'light')
  document.querySelector('link[rel="manifest"]')?.setAttribute('href', `/manifest.webmanifest?theme=${theme}`)
  document.querySelector('link[rel="icon"]')?.setAttribute('href', `/icon.svg?theme=${theme}`)
}

export function applyResolvedTheme(theme) {
  const definition = themeDefinition(theme)
  themeState.resolved = definition.id
  document.documentElement.dataset.theme = definition.id
  document.documentElement.style.colorScheme = definition.dark ? 'dark' : 'light'
  document.documentElement.classList.toggle('theme-dark', definition.dark)
  syncPwa(definition.id)
  window.dispatchEvent(new CustomEvent('revc-theme-change', { detail: { theme: definition.id } }))
}

export function applyThemePreference(value) {
  confirmedPreference = normalizeThemePreference(value)
  Object.assign(themeState, confirmedPreference)
  sessionThemePreference(confirmedPreference)
  applyResolvedTheme(resolveTheme(themeState, media?.matches))
  themeState.ready = true
}

export function resetThemePreference() {
  // 退出或切换账户时使所有旧在途响应失效，再恢复匿名界面的系统主题。
  revision += 1
  applyThemePreference()
}

function sessionThemePreference(value) {
  window.dispatchEvent(new CustomEvent('revc-theme-preference', { detail: normalizeThemePreference(value) }))
}

export function initializeTheme() {
  if (!media) {
    media = window.matchMedia('(prefers-color-scheme: dark)')
    watcher = () => {
      if (themeState.theme === 'system') applyResolvedTheme(resolveTheme(themeState, media.matches))
    }
    media.addEventListener('change', watcher)
  }
  applyResolvedTheme(resolveTheme(themeState, media.matches))
}

export async function saveThemePreference(value) {
  if (!apiClient) throw new Error('主题服务尚未初始化')
  const currentRevision = ++revision
  const preference = normalizeThemePreference(value)
  const previousPreference = { ...confirmedPreference }
  // 立即反馈但不提前宣称持久化成功；服务端响应以当前账户的最后一次操作为准。
  Object.assign(themeState, preference)
  applyResolvedTheme(resolveTheme(themeState, media?.matches))
  try {
    const reply = await apiClient(preferencesPath(), preference, 'PUT')
    if (currentRevision !== revision) return normalizeThemePreference(themeState)
    applyThemePreference(reply)
    return reply
  } catch (error) {
    // 仅当前操作失败时回滚；旧请求不能覆盖较新的成功保存或新账户偏好。
    if (currentRevision === revision) applyThemePreference(previousPreference)
    throw error
  }
}

export function configureThemePersistence(client) {
  apiClient = client
}

export function preferencesPath() {
  return 'me/preferences'
}

export function toggleLightDark() {
  return saveThemePreference({ ...themeState, theme: themeState.resolved === 'dark' ? 'light' : 'dark' })
}

export function destroyThemeManager() {
  media?.removeEventListener('change', watcher)
  media = null
  watcher = null
}
