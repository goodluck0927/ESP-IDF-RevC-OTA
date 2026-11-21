/* 智云物联空间 · 离线支持
 * 目标：
 * 1. 缓存静态资源，离线时仍能打开控制台外壳并查看最近一次快照；
 * 2. 离线时明确禁止发送设备控制，页面提示“恢复网络后可操作”；
 * 3. 恢复在线后广播事件，由页面同步状态，不自动执行排队中的危险操作。
 * 说明：本文件不缓存任何 API 响应正文，避免快照包含凭据或过期状态被误用。
 */

const CACHE_NAME = 'revc-console-shell-v1'
const SHELL_ASSETS = ['/', '/index.html', '/manifest.webmanifest', '/icon.svg']

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(SHELL_ASSETS).catch(() => undefined))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))))
      .then(() => self.clients.claim()),
  )
})

function broadcast(message) {
  self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    .then(clients => clients.forEach(client => client.postMessage(message)))
}

self.addEventListener('online', () => broadcast({ type: 'network', online: true }))
self.addEventListener('offline', () => broadcast({ type: 'network', online: false }))

self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  // API 一律走网络，绝不使用缓存兜底，避免展示过期或含凭据的数据。
  if (url.pathname.startsWith('/api/')) return

  // 导航请求：优先网络，离线时回退到缓存的应用外壳。
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then(response => {
          const copy = response.clone()
          caches.open(CACHE_NAME).then(cache => cache.put('/index.html', copy)).catch(() => undefined)
          return response
        })
        .catch(() => caches.match('/index.html').then(cached => cached || Response.error())),
    )
    return
  }

  // 静态资源：缓存优先，后台更新。
  event.respondWith(
    caches.match(request).then(cached => {
      const network = fetch(request)
        .then(response => {
          if (response.ok && response.type === 'basic') {
            const copy = response.clone()
            caches.open(CACHE_NAME).then(cache => cache.put(request, copy)).catch(() => undefined)
          }
          return response
        })
        .catch(() => cached)
      return cached || network
    }),
  )
})
