import assert from 'node:assert/strict'
import test from 'node:test'
import { can } from './permissions.js'

test('管理员权限只在前端辅助展示，普通账户不能伪造系统管理权限', () => {
  const user = { user: 'child', role: 'sub_user', isAdmin: false, permissions: ['device:read'] }
  assert.equal(can(user, 'device:read'), true)
  assert.equal(can(user, 'system:manage'), false)
  assert.equal(can(user, 'report:export'), false)
  assert.equal(can({ ...user, isAdmin: true }, 'system:manage'), true)
})
