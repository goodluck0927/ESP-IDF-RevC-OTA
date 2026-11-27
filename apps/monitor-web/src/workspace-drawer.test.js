import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const appSource = readFileSync(join(here, 'App.vue'), 'utf8')
const drawerSource = readFileSync(join(here, 'components', 'ui', 'WorkspaceDrawer.vue'), 'utf8')
const routeSource = readFileSync(join(here, 'workspace-route.js'), 'utf8')
const workspaceStyleSource = readFileSync(join(here, 'styles', 'workspace.css'), 'utf8')
const themeSource = readFileSync(join(here, 'themes', 'liquid-glass.css'), 'utf8')

const views = [
  'Dashboard.vue',
  'AnalysisView.vue',
  'SceneView.vue',
  'OperationsView.vue',
  'FieldOpsView.vue',
  'VisionView.vue',
  'UserManagement.vue',
  'AccountView.vue',
  'SystemView.vue',
]

test('手机和平板使用右侧抽屉布局', () => {
  assert.ok(appSource.includes("import('./components/ui/WorkspaceDrawer.vue')"), 'App 应异步挂载工作区抽屉')
  const mobileStart = appSource.indexOf('@media (max-width: 860px)')
  const mobileEnd = appSource.indexOf('@media (prefers-reduced-motion: reduce)', mobileStart)
  const mobileCss = appSource.slice(mobileStart, mobileEnd)
  assert.ok(mobileCss.includes('.workspace-nav-frame { display: none; }'), '窄屏应隐藏横向一级导航')
  assert.ok(mobileCss.includes('.account-menu { display: none; }'), '窄屏应隐藏顶栏账户按钮')
  const themeMobileStart = themeSource.lastIndexOf('@media (max-width: 860px)')
  const themeMobileEnd = themeSource.indexOf('@media (prefers-reduced-motion: reduce)', themeMobileStart)
  const themeMobileCss = themeSource.slice(themeMobileStart, themeMobileEnd)
  assert.ok(themeMobileCss.includes('.workspace-nav-frame { display: none; }'), '全局主题窄屏规则应保持最终隐藏一级导航')
  assert.ok(drawerSource.includes('@media (max-width: 860px)'), '抽屉应限定在窄屏显示')
  assert.ok(drawerSource.includes('grid-area: 1 / 2;'), '汉堡按钮应占据顶栏右侧')
  assert.ok(workspaceStyleSource.includes('.console-workspace > .rail {\n    display: none;'), '窄屏应隐藏页面内横向 Tab 栏')
})

test('抽屉沿用既有主题并保留焦点行为', () => {
  assert.ok(drawerSource.includes('var(--app-surface)'), '抽屉应使用既有表面变量')
  assert.ok(drawerSource.includes('var(--app-accent)'), '抽屉应使用既有强调色变量')
  assert.ok(drawerSource.includes('var(--color-focus)'), '抽屉应使用既有焦点变量')
  assert.equal(/#[0-9a-f]{3,8}\b|rgba?\(/i.test(drawerSource), false, '抽屉不应写死主题色')
  assert.ok(drawerSource.includes('role="dialog"'), '抽屉应声明对话框角色')
  assert.ok(drawerSource.includes('aria-modal="true"'), '抽屉应声明模态状态')
  assert.ok(drawerSource.includes("event.key === 'Escape'"), '抽屉应支持 Esc 关闭')
  assert.ok(drawerSource.includes("event.key !== 'Tab'"), '抽屉应实现 Tab 焦点圈闭')
  assert.ok(drawerSource.includes('captureFocus()'), '抽屉应记录打开前焦点')
  assert.ok(drawerSource.includes('restoreFocus(trigger)'), '抽屉关闭后应归还焦点')
  assert.ok(drawerSource.includes("document.body.style.overflow = 'hidden'"), '抽屉打开时应锁定正文滚动')
})

test('分类是纯标题，模块是父项，页面内 Tab 是子项', () => {
  assert.ok(drawerSource.includes('<p class="drawer-section-title">{{ group.label }}</p>'), '分类应渲染为纯标题')
  assert.ok(!drawerSource.includes('expandedGroup'), '分类不应再承担展开状态')
  assert.ok(drawerSource.includes('expandedWorkspace'), '具体工作区模块应是唯一父项')
  assert.ok(drawerSource.includes("automation: [\n    { id: 'scenes', name: '场景编排' }"), '自动化中心应是父项')
  assert.ok(drawerSource.includes("{ id: 'alerts', name: '告警值班' }"), '告警值班应是自动化中心子项')
  assert.ok(drawerSource.includes("{ id: 'energy', name: '能耗与用水' }"), '运营与维护应是父项')
  assert.ok(drawerSource.includes('{ id: \'report\', name: \'报表中心\' }'), '报表中心应是数据分析子项')
  assert.ok(drawerSource.includes('select(workspace.id, child.id)'), '子项点击应携带页面内 Tab')
})

test('父项单开折叠且子项错峰展示', () => {
  assert.ok(drawerSource.includes('const expandedWorkspace = ref(current.value)'), '抽屉应记录当前唯一展开父项')
  assert.ok(drawerSource.includes('expandedWorkspace.value = expandedWorkspace.value === workspace.id ? null : workspace.id'), '点击父项应切换唯一展开状态')
  assert.ok(drawerSource.includes(':aria-expanded="workspace.children.length ? expandedWorkspace === workspace.id : undefined"'), '父项应声明展开状态')
  assert.ok(drawerSource.includes(':aria-controls="workspace.children.length ? `${workspace.id}-drawer-items` : undefined"'), '父项应关联子项区域')
  assert.ok(drawerSource.includes(':inert="expandedWorkspace !== workspace.id"'), '折叠子项不应进入焦点序列')
  assert.ok(drawerSource.includes('grid-template-rows: auto 0fr;'), '折叠父项应压缩子项高度')
  assert.ok(drawerSource.includes('grid-template-rows: auto 1fr;'), '展开父项应释放高度并推移后续栏目')
  assert.ok(drawerSource.includes('transition: grid-template-rows 220ms ease;'), '容器高度应平滑变化')
  assert.ok(drawerSource.includes("'--child-index': String(childIndex)"), '子项应携带错峰序号')
  assert.ok(drawerSource.includes('transition-delay: calc(var(--child-index) * 12ms);'), '子项应有轻微错峰动画')
})

test('抽屉子项通过 tab 深链直达页面内容', () => {
  assert.ok(appSource.includes('tab: route.value.tab'), 'App 应把 tab 传给页面')
  for (const view of views) {
    const source = readFileSync(join(here, 'views', view), 'utf8')
    assert.match(source, /tab:\s*\{\s*type:\s*String,\s*default:\s*''\s*\}/, `${view} 应声明 tab 属性`)
    assert.match(source, /watch\(\(\)\s*=>\s*props\.tab/, `${view} 应监听 tab 深链`)
  }
  assert.ok(drawerSource.includes("buildWorkspaceHash(id, tab ? { tab } : {})"), '抽屉应组装 tab 深链')
  assert.ok(routeSource.includes("'metric', 'device', 'scene', 'tab'"), '路由应保留既有参数并支持 tab')
})
