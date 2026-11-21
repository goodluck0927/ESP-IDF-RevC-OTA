import {createApp} from 'vue'
import App from './App.vue'
import './theme.css'
import './themes/variants.css'
import './themes/components.css'
import './styles/controls.css'
import './console.css'
import './themes/liquid-glass.css'
import './observability'
import { initializeTheme } from './theme-manager.js'
initializeTheme()
createApp(App).mount('#app')

// PWA：仅在生产构建下注册 service worker，离线时提供启动页与快照。
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      /* 注册失败不影响在线使用 */
    })
  })
}
