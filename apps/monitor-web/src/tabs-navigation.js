// Tabs 键盘导航的纯逻辑：把一次按键换算成新的选中索引。
// 数据分析、运营视图、自动化中心三个 tablist 共用这一份实现，
// 便于用 node:test 覆盖回绕与边界这些容易出错的分支。

const NEXT_KEYS = ['ArrowRight', 'ArrowDown']
const PREVIOUS_KEYS = ['ArrowLeft', 'ArrowUp']
const EDGE_KEYS = ['Home', 'End']

// 该按键是否属于 tablist 的导航键。
// 命中时调用方要 preventDefault（避免页面同时横向滚动）并切换选中项。
export function isTabNavigationKey(key) {
  return NEXT_KEYS.includes(key) || PREVIOUS_KEYS.includes(key) || EDGE_KEYS.includes(key)
}

// 由当前索引与按键算出新的选中索引：
// - ArrowRight / ArrowDown：下一个，到末尾回绕到 0；
// - ArrowLeft / ArrowUp：上一个，到开头回绕到 count - 1；
// - Home：0；End：count - 1；
// - 其他按键：保持当前索引不变。
// count 不是正整数（0、负数、NaN）时没有合法索引，一律返回 0，绝不抛异常。
// options.orientation 只描述 tablist 的排布方向，当前不改变计算结果：
// 横排与竖排都接受上下左右四个方向键，同一个实现因此能服务三个视图。
export function nextTabIndex(currentIndex, key, count, options = {}) {
  void options?.orientation
  const total = Number.isFinite(count) ? Math.floor(count) : 0
  // 没有可选的标签时不存在合法索引，统一回落到 0。
  if (total <= 0) return 0
  const index = Number.isFinite(currentIndex) ? Math.floor(currentIndex) : 0
  // 越界的当前索引先归一化到 [0, total - 1]，再参与回绕计算。
  const safe = ((index % total) + total) % total
  if (NEXT_KEYS.includes(key)) return (safe + 1) % total
  if (PREVIOUS_KEYS.includes(key)) return (safe - 1 + total) % total
  if (key === 'Home') return 0
  if (key === 'End') return total - 1
  return safe
}
