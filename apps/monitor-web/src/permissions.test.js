import test from 'node:test'
import assert from 'node:assert/strict'
import { can, hasAny } from './permissions.js'

test('can rejects anonymous and grants admin', () => {
  assert.equal(can({}, 'device:read'), false)
  assert.equal(can({ user: 'admin', role: 'admin', permissions: [] }, 'system:manage'), true)
})

test('can checks explicit permissions for sub users', () => {
  const sub = { user: 'sub-1', role: 'sub_user', permissions: ['device:read'] }
  assert.equal(can(sub, 'device:read'), true)
  assert.equal(can(sub, 'device:control'), false)
  assert.equal(hasAny(sub, ['device:control', 'device:read']), true)
  assert.equal(hasAny(sub, ['device:control']), false)
})
