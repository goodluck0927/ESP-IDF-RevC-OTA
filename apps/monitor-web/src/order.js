// 列表顺序的本地持久化。
// 当前后端只按插入顺序保存规则与场景，没有提供重排接口，
// 因此界面把顺序写在 localStorage，并在同一台浏览器内保持一致。
// 后端补齐重排接口后，只需把 writeOrder 的结果同步提交即可。

const ORDER_KEYS = {
  rules: 'revc.ruleOrder',
  scenes: 'revc.sceneOrder',
}

function storage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function readOrder(scope) {
  const store = storage()
  if (!store) return []
  try {
    const raw = store.getItem(ORDER_KEYS[scope] || scope)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter(item => typeof item === 'string') : []
  } catch {
    return []
  }
}

export function writeOrder(scope, ids) {
  const store = storage()
  if (!store) return
  try {
    store.setItem(ORDER_KEYS[scope] || scope, JSON.stringify([...ids]))
  } catch {
    // 隐私模式下写入失败时忽略：顺序仅影响展示，不影响规则生效。
  }
}

/** 按本地保存的顺序重排列表；新出现的条目追加到末尾，已删除的条目丢弃。 */
export function applyOrder(list = [], order = [], key = 'id') {
  if (!order.length) return [...list]
  const rank = new Map(order.map((id, index) => [id, index]))
  // 未被本地顺序覆盖的新条目排到末尾，不会被隐藏。
  return [...list].sort((left, right) => {
    const leftRank = rank.has(left[key]) ? rank.get(left[key]) : Number.MAX_SAFE_INTEGER
    const rightRank = rank.has(right[key]) ? rank.get(right[key]) : Number.MAX_SAFE_INTEGER
    if (leftRank !== rightRank) return leftRank - rightRank
    return 0
  })
}
