import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const source = file => readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8')

test('平台页按管理员角色限制写表单，授权用户仍可查看站点对比', () => {
  const view = source('./views/PlatformView.vue')
  assert.match(view, /session\.role === 'admin'/)
  assert.match(view, /<form v-if="isAdmin" class="site-form" @submit\.prevent="initialize">/)
  assert.match(view, /<div v-if="isAdmin" class="panel">/)
  assert.match(view, /<div v-if="canCompare" class="panel">/)
  assert.match(view, /if \(!isAdmin\.value\) return/)
})

test('层级错误独立显示，空健康数据不伪造数值', () => {
  const view = source('./views/PlatformView.vue')
  assert.match(view, /v-if="comparisonError" class="notice bad" role="alert"/)
  assert.match(view, /@error="comparisonError = \$event"/)
  assert.match(view, /site\.healthScore \?\? '未知'/)
  assert.match(view, /已授权站点和已挂接传感器的真实读数/)
})

test('两步验证开通限制同样适用于手动修改地址栏', () => {
  const app = source('./App.vue')
  const handler = app.match(/function onHashChange\(\) \{[\s\S]*?\n\}/)?.[0]
  assert.ok(handler)
  assert.match(handler, /setWorkspace\(next\)/)
  assert.match(app, /if \(session\.twoFactorSetupRequired && session\.role === 'admin'\) id = 'account'/)
})
