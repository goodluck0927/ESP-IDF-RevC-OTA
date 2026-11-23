// 在异步分块内订阅 prefers-reduced-motion；立即回调一次初值，变化时再次回调。
// alive() 为假时不注册、不回调，返回 null；否则返回注销函数。兼容标准与旧式 MQL。
export function watchReducedMotion(targetRef, onChange, alive = () => true) {
  const mql = window.matchMedia('(prefers-reduced-motion: reduce)')
  if (!alive()) return null
  const change = event => { targetRef.value = event.matches; onChange() }
  change({ matches: mql.matches })
  let stop
  if (typeof mql.addEventListener === 'function') {
    mql.addEventListener('change', change)
    stop = () => mql.removeEventListener('change', change)
  } else {
    mql.addListener(change)
    stop = () => mql.removeListener(change)
  }
  return stop
}
