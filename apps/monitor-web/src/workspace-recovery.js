const RECOVERY_KEY_PREFIX = 'revc:workspace-reload:'

export function workspaceRecoveryKey({ pathname, hash }) {
  const workspace = (hash || '').replace(/^#\/?/, '').split('?')[0] || 'monitor'
  return RECOVERY_KEY_PREFIX + pathname + '#' + workspace
}

// 先记录再刷新，避免同一个资源持续不可用时在新文档里重复刷新。
export function reserveWorkspaceReload(key, reconnected = false) {
  try {
    const storage = window.sessionStorage
    const marker = storage.getItem(key)
    if (!reconnected && marker) return false
    storage.setItem(key, marker === '1' ? '2' : '1')
    return true
  } catch {
    return false
  }
}

export function workspaceReloadMarker(key) {
  try {
    return window.sessionStorage.getItem(key)
  } catch {
    return null
  }
}

export function clearWorkspaceReload(key, previousMarker) {
  if (!previousMarker) return
  try {
    const storage = window.sessionStorage
    // 旧请求超时后即使又成功，也不能清掉它刚触发的新一轮刷新标记。
    if (storage.getItem(key) === previousMarker) storage.removeItem(key)
  } catch {
    // 存储受限时仍可正常显示工作区。
  }
}
