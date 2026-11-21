/**
 * 多人协作与操作安全（第五轮 · 多人协作与操作安全）。
 *
 * 覆盖三件事：
 *   1. 乐观锁：用版本号判断配置是否被他人修改，冲突时不自动覆盖；
 *   2. 变更摘要：展示「修改前 → 修改后」，让操作者看清改动范围；
 *   3. 在线操作者：显示最近操作者，避免两人同时改同一台设备或同一条规则。
 */

export const CONFLICT_CODES = Object.freeze({
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  EDITOR_CONFLICT: 'EDITOR_CONFLICT',
})

export const CONFLICT_ADVICE = Object.freeze({
  [CONFLICT_CODES.VERSION_CONFLICT]: '你查看的版本已被他人修改。请查看最新版本后再决定是否重新提交，本次不会自动覆盖他人改动。',
  [CONFLICT_CODES.EDITOR_CONFLICT]: '同一配置正在被其他操作者编辑。请等待对方完成，或查看最新版本后再提交。',
})

/** 规范化版本号：缺失时按 0 处理，保证可比较。 */
export function normalizeVersion(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : 0
}

/**
 * 判断保存请求是否允许继续。
 * @returns {{conflict: boolean, code: string, message: string, advice: string}}
 */
export function checkSaveConflict({ baseVersion, currentVersion, editor = '' } = {}) {
  const base = normalizeVersion(baseVersion)
  const current = normalizeVersion(currentVersion)
  if (current > base) {
    return {
      conflict: true,
      code: CONFLICT_CODES.VERSION_CONFLICT,
      message: `配置已被他人修改：你基于版本 ${base}，当前版本为 ${current}。`,
      advice: CONFLICT_ADVICE[CONFLICT_CODES.VERSION_CONFLICT],
    }
  }
  if (editor) {
    return {
      conflict: true,
      code: CONFLICT_CODES.EDITOR_CONFLICT,
      message: `${editor} 正在编辑该配置。`,
      advice: CONFLICT_ADVICE[CONFLICT_CODES.EDITOR_CONFLICT],
    }
  }
  return { conflict: false, code: '', message: '', advice: '' }
}

function displayValue(value) {
  if (value === null || value === undefined || value === '') return '（空）'
  if (Array.isArray(value)) return value.length ? value.map(displayValue).join('、') : '（空列表）'
  if (typeof value === 'object') return JSON.stringify(value)
  if (typeof value === 'boolean') return value ? '是' : '否'
  return String(value)
}

/**
 * 生成变更摘要：只列出真正发生变化的字段。
 * @returns {{field: string, label: string, before: string, after: string, changed: boolean}[]}
 */
export function diffSummary(before = {}, after = {}, labels = {}) {
  const keys = [...new Set([...Object.keys(before || {}), ...Object.keys(after || {})])]
  return keys
    .filter(key => key !== 'version' && key !== 'updatedAt' && key !== 'updatedBy')
    .map(key => {
      const from = before?.[key]
      const to = after?.[key]
      const changed = JSON.stringify(from ?? null) !== JSON.stringify(to ?? null)
      return {
        field: key,
        label: labels[key] || key,
        before: displayValue(from),
        after: displayValue(to),
        changed,
      }
    })
}

export function changedSummaryLines(diff = []) {
  return diff.filter(item => item.changed).map(item => `${item.label}：${item.before} → ${item.after}`)
}

/**
 * 在线操作者状态：谁正在操作哪台设备或哪条配置。
 */
export function createPresenceTracker({ now = Date.now, ttlMs = 60_000 } = {}) {
  const entries = new Map()

  return {
    touch(actor, target = '') {
      const name = String(actor || '').trim()
      if (!name) return
      entries.set(`${name}::${target}`, { actor: name, target, at: now() })
    },
    leave(actor, target = '') {
      entries.delete(`${actor}::${target}`)
    },
    list() {
      const cutoff = now() - ttlMs
      const active = [...entries.values()].filter(item => item.at >= cutoff)
      return active.sort((a, b) => b.at - a.at)
    },
    clear() {
      entries.clear()
    },
  }
}

/** 判断本机浏览器是否与另一台设备同时在操作同一目标。 */
export function describeOperatorOverlap(presence = [], self = '') {
  const others = presence.filter(item => item.actor && item.actor !== self)
  if (!others.length) return { overlap: false, message: '' }
  const names = [...new Set(others.map(item => item.actor))]
  return {
    overlap: true,
    message: `其他操作者正在操作：${names.join('、')}。提交前请确认不会覆盖对方的改动。`,
  }
}
