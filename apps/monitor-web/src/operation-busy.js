// 运营视图的并发操作状态：把"是否忙"和"忙的是谁"拆成两件事。
// 每个操作在开始时登记自己的唯一 key，结束时只移除自己那个 key，
// 于是不同语义、不同条目的操作互不阻塞，也不会互相吞掉点击。

// 操作 key 登记表。start 登记成功返回 true；同一个 key 重复登记（重入）返回 false。
// onChange 在集合发生变化后回调，参数是当前所有 key 的快照。
export function createBusyTracker(onChange) {
  const keys = new Set()
  const emit = () => { if (onChange) onChange([...keys]) }
  return {
    // 登记 key；已存在则拒绝并返回 false（表示这是一次重入）。
    start(key) {
      if (keys.has(key)) return false
      keys.add(key)
      emit()
      return true
    },
    // 只移除自己那个 key，不影响其它 key；移除不存在的 key 不抛异常。
    finish(key) {
      const removed = keys.delete(key)
      if (removed) emit()
      return removed
    },
    // 该 key 当前是否有操作在跑。
    isBusy(key) {
      return keys.has(key)
    },
    // 是否存在任何进行中的操作。
    hasAny() {
      return keys.size > 0
    },
    // 当前所有进行中操作的 key 快照。
    keys() {
      return [...keys]
    },
  }
}

// 生成互不冲突的操作 key：带 id 的用 "动作:id"，不带 id 的用动作名本身。
export function busyKeyFor(action, id) {
  if (id === undefined || id === null || id === '') return String(action)
  return `${action}:${id}`
}

// 提示信息按来源分槽存放：每个操作只复位自己那条提示位，
// 别的操作的未读提示不会被一次后续的复位擦掉。
// 列表按"最近一次更新在后"排序，界面只展示最后一条。
export function createMessageStore(onChange) {
  const entries = new Map()
  const emit = () => { if (onChange) onChange([...entries.values()]) }
  return {
    // 复位某个来源的提示位；没有则什么都不做，也不抛异常。
    clear(source) {
      const removed = entries.delete(source)
      if (removed) emit()
      return removed
    },
    // 写入某个来源的提示位（同来源覆盖旧值，并移到最新位置）。
    set(source, kind, text) {
      entries.delete(source)
      entries.set(source, { source, kind, text })
      emit()
      return true
    },
    // 最近一次写入的提示；没有任何提示时返回 null。
    latest() {
      const list = [...entries.values()]
      return list.length ? list[list.length - 1] : null
    },
    // 全部提示位快照，按最近一次更新在后排序。
    list() {
      return [...entries.values()]
    },
  }
}
