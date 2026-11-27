// 工作区深链的 hash 形如 #/工作区?metric=...&device=...&scene=...，由浏览器前进/后退、
// 登录恢复和外部深链共用同一套解析与组装。
// 查询串是否追加用 toString() 判空，不依赖部分旧浏览器行为不一致的
// URLSearchParams.size；该模块随首屏加载，保持实现精简。

// 从 location.hash 解析工作区路由。# 后与工作区 ID 后的斜杠可选；
// ID 为空回退 monitor，未知 ID 原样返回，由 App 的可见性逻辑再回退。
export function parseWorkspaceRoute(hash = '') {
  const [rawId, query] = hash.replace(/^#\/?/, '').split('?')
  const params = new URLSearchParams(query)
  return {
    id: rawId.replace(/\/*$/, '') || 'monitor',
    metric: params.get('metric') || '',
    device: params.get('device') || '',
    scene: params.get('scene') || '',
    tab: params.get('tab') || '',
  }
}

// 组装工作区 hash。只写入 metric、device、scene 三个已支持参数，查询串为空不追加
// 问号；值里的空格与特殊字符由 URLSearchParams 编码，解析端同套编码还原。
export function buildWorkspaceHash(id, context = {}) {
  const params = new URLSearchParams
  for (const key of ['metric', 'device', 'scene', 'tab']) if (context[key]) params.set(key, context[key])
  return `#${id}${params.toString() ? `?${params}` : ''}`
}
