import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  expiryToTimestamp,
  formatExpiry,
  grantStatus,
  isGrantRevocable,
  localDateTimeValue,
  resourceOptions,
  revokeConfirmationText,
  validateGrantDraft,
} from './hierarchy-access.js'

const now = Date.UTC(2026, 10, 21, 12, 0, 0)
const validDraft = {
  userId: 'user-1',
  kind: 'site',
  resourceId: 'site-1',
  scope: 'read',
  expiresAt: localDateTimeValue(now + 60_000),
}
const hierarchy = {
  initialized: true,
  sites: [
    { id: 'site-1', name: '一号温室与实验园区' },
    { id: 'site-2', name: '二号站点' },
  ],
  areas: [
    { id: 'area-1', name: '种植区', siteId: 'site-1' },
    { id: 'area-2', name: '育苗区', siteId: 'site-2' },
  ],
}

test('到期时间按本地时间转换为毫秒时间戳，且往返保持同一本地值', () => {
  assert.equal(expiryToTimestamp(validDraft.expiresAt, now), now + 60_000)
  assert.equal(localDateTimeValue(expiryToTimestamp(validDraft.expiresAt, now)), validDraft.expiresAt)
})

test('到期时间拒绝空值、错误格式、不存在的日期与过去时间', () => {
  assert.equal(expiryToTimestamp('', now), null)
  assert.equal(expiryToTimestamp('2026-11-21', now), null)
  assert.equal(expiryToTimestamp('2026-02-30T10:00', now), null)
  assert.equal(expiryToTimestamp('2026-11-21T25:00', now), null)
  assert.equal(expiryToTimestamp(localDateTimeValue(now), now), null)
  assert.equal(expiryToTimestamp(localDateTimeValue(now - 1), now), null)
})

test('到期时间显示长期、有效日期与无效时间', () => {
  assert.equal(formatExpiry(0), '长期有效')
  assert.match(formatExpiry(now), /2026/)
  assert.match(formatExpiry(now), /20:00/)
  assert.equal(formatExpiry('not-a-date'), '时间无效')
  assert.equal(formatExpiry(-1), '时间无效')
})

test('授权校验要求真实用户、站点或区域、权限与未来到期时间', () => {
  assert.equal(validateGrantDraft(validDraft, now), '')
  assert.match(validateGrantDraft({ ...validDraft, userId: '  ' }, now), /用户/)
  assert.match(validateGrantDraft({ ...validDraft, kind: 'device' }, now), /站点或区域/)
  assert.match(validateGrantDraft({ ...validDraft, resourceId: '' }, now), /授权站点/)
  assert.match(validateGrantDraft({ ...validDraft, kind: 'area', resourceId: '' }, now), /授权区域/)
  assert.match(validateGrantDraft({ ...validDraft, scope: 'owner' }, now), /权限范围/)
  assert.match(validateGrantDraft({ ...validDraft, expiresAt: '' }, now), /到期时间/)
  assert.match(validateGrantDraft({ ...validDraft, expiresAt: '2026-02-30T10:00' }, now), /无效/)
  assert.match(validateGrantDraft({ ...validDraft, expiresAt: localDateTimeValue(now - 1000) }, now), /过去/)
})

test('资源选项来自层级中的真实站点和区域', () => {
  assert.deepEqual(resourceOptions(hierarchy, 'site'), [
    { value: 'site-1', label: '一号温室与实验园区', siteId: '', siteName: '' },
    { value: 'site-2', label: '二号站点', siteId: '', siteName: '' },
  ])
  assert.deepEqual(resourceOptions(hierarchy, 'area'), [
    { value: 'area-1', label: '种植区', siteId: 'site-1', siteName: '一号温室与实验园区' },
    { value: 'area-2', label: '育苗区', siteId: 'site-2', siteName: '二号站点' },
  ])
  assert.deepEqual(resourceOptions(hierarchy, 'area', 'site-1').map(item => item.value), ['area-1'])
  assert.deepEqual(resourceOptions(hierarchy, 'device'), [])
  assert.deepEqual(resourceOptions(null, 'site'), [])
  assert.deepEqual(resourceOptions({ sites: null, areas: null }, 'area'), [])
})

test('撤销确认文本包含用户、资源、权限及不可撤回说明', () => {
  const text = revokeConfirmationText(
    { userId: 'user-1', kind: 'area', resourceId: 'area-1', scope: 'control' },
    { userName: '值班员', resourceName: '育苗区域' },
  )
  assert.equal(text, '确定撤销用户「值班员」对区域「育苗区域」的控制权限吗？撤销后该授权立即失效，此操作不能撤回。')
  assert.match(text, /确定撤销/)
  assert.match(text, /不能撤回/)
})

test('撤销确认对缺少显示名的记录使用真实标识，不伪造用户名', () => {
  const text = revokeConfirmationText({ userId: 'user-2', kind: 'site', resourceId: 'site-2', scope: 'read' })
  assert.match(text, /user-2/)
  assert.match(text, /site-2/)
  assert.doesNotMatch(text, /管理员/)
})

test('仅未来或长期授权可以撤销，已撤销和已过期记录不可撤销', () => {
  assert.equal(grantStatus({ expiresAt: now + 1 }, now), '有效')
  assert.equal(grantStatus({ expiresAt: 0 }, now), '长期有效')
  assert.equal(grantStatus({ expiresAt: now }, now), '已过期')
  assert.equal(grantStatus({ expiresAt: now + 1, revokedAt: now }, now), '已撤销')
  assert.equal(isGrantRevocable({ id: 'g1', expiresAt: now + 1 }, now), true)
  assert.equal(isGrantRevocable({ id: 'g2', expiresAt: 0 }, now), true)
  assert.equal(isGrantRevocable({ id: 'g3', expiresAt: now - 1 }, now), false)
  assert.equal(isGrantRevocable({ id: 'g4', expiresAt: now + 1, revokedAt: now }, now), false)
  assert.equal(isGrantRevocable({ expiresAt: now + 1 }, now), false)
})

test('组件保留无障碍、真实接口与二次撤销确认标记', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const component = readFileSync(join(here, 'components', 'platform', 'HierarchyAccessPanel.vue'), 'utf8')
  assert.match(component, /import '\.\.\/\.\.\/styles\/hierarchy-access\.css'/)
  assert.match(component, /api\('r9\/platform\/grants'\)/)
  assert.match(component, /\{ confirmed: true \}, 'DELETE'\)/)
  assert.match(component, /role="alert"/)
  assert.match(component, /aria-live="polite"/)
  assert.match(component, /请输入“撤销”以确认/)
  assert.match(component, /:disabled="Boolean\(revokingId\) \|\| confirmInput !== '撤销'"/)
  assert.match(component, /hierarchy:\s*\{ type: Object, default: null \}/)
  assert.match(component, /compact:\s*\{ type: Boolean, default: false \}/)
  assert.match(component, /defineEmits\(\['changed', 'error'\]\)/)
  assert.match(component, /管理员尚未配置站点层级/)
  assert.match(component, /session\.role === 'admin'/)
  assert.match(component, /can\(session, 'system:manage'\)/)
})

test('独立样式提供 44px 控件、窄屏布局及减少动画支持', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const css = readFileSync(join(here, 'styles', 'hierarchy-access.css'), 'utf8')
  assert.match(css, /min-height:\s*44px/)
  assert.match(css, /@media \(max-width: 480px\)/)
  assert.match(css, /grid-template-columns:\s*minmax\(0, 1fr\)/)
  assert.match(css, /overflow-wrap:\s*anywhere/)
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/)
  const keyframes = css.match(/@keyframes\s+[\w-]+\s*\{([\s\S]*?)\}\s*(?:@media|$)/)?.[1] || ''
  assert.doesNotMatch(keyframes, /(?:^|[;{])\s*(?:width|height|top|left|margin|padding)\s*:/)
  for (const duration of css.matchAll(/animation:\s*[\w-]+\s+(\d+)ms/g)) {
    assert.ok(Number(duration[1]) <= 240)
  }
})
