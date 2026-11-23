// 弹层关闭后必须把焦点还给打开它的控件，键盘用户才能继续操作。
// 这里只放与框架无关、可单测的纯逻辑：记录活动元素，以及安全地把焦点还回去。

// 记录当前获得焦点的元素；页面没有可聚焦内容时返回 null。
// scope 用于单测注入，默认取浏览器 document。
export function captureFocus(scope = globalThis.document) {
  const active = scope?.activeElement ?? null
  if (!active) return null
  // body 只是默认停留点，不是真正的触发控件，记下来也没有可归还的语义。
  if (active === scope?.body) return null
  return active
}

// 把焦点还给此前记录的元素：元素已卸载或不可聚焦时返回 false，绝不抛异常。
export function restoreFocus(element) {
  if (!element) return false
  if (typeof element.focus !== 'function') return false
  // 已从文档移除的元素（例如切换工作区后被卸载的控件）不能再聚焦。
  if (element.isConnected === false) return false
  try {
    element.focus()
  } catch {
    return false
  }
  return true
}
