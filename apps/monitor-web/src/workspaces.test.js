import test from 'node:test'
import assert from 'node:assert/strict'
import { visibleWorkspaces, WORKSPACES, workspaceName } from './workspaces.js'

const admin = { user: 'admin', role: 'admin', isAdmin: true, permissions: [] }
const subUser = { user: 'sub-1', role: 'sub_user', permissions: ['device:read', 'alert:read', 'rule:read'] }
const auditor = { user: 'auditor-1', role: 'auditor', permissions: ['device:read', 'alert:read', 'rule:read', 'audit:read', 'report:export'] }

test('管理员可见全部工作区', () => {
  const ids = visibleWorkspaces(admin).map(item => item.id)
  assert.deepEqual(ids, WORKSPACES.map(item => item.id))
})

test('子用户看不到用户管理与系统管理', () => {
  const ids = visibleWorkspaces(subUser).map(item => item.id)
  assert.equal(ids.includes('users'), false)
  assert.equal(ids.includes('system'), false)
  assert.equal(ids.includes('account'), true)
  assert.equal(ids.includes('monitor'), true)
})

test('平台总览按设备读取权限展示', () => {
  assert.equal(visibleWorkspaces(admin).some(item => item.id === 'platform'), true)
  assert.equal(visibleWorkspaces(subUser).some(item => item.id === 'platform'), true)
})

test('审计员可见系统管理但看不到用户管理', () => {
  const ids = visibleWorkspaces(auditor).map(item => item.id)
  assert.equal(ids.includes('system'), true)
  assert.equal(ids.includes('users'), false)
})

test('工作区名称有稳定回退', () => {
  assert.equal(workspaceName('users'), '用户管理')
  assert.equal(workspaceName('unknown'), '实时监控')
})

test('服务端停用模块后对应入口不再展示', () => {
  const ids = visibleWorkspaces(admin, { vision: false, fieldOps: false }).map(item => item.id)
  assert.equal(ids.includes('vision'), false)
  assert.equal(ids.includes('field'), false)
  assert.equal(ids.includes('operations'), true)
  assert.equal(ids.includes('monitor'), true)
})

test('核心模块不会被停用开关隐藏', () => {
  const ids = visibleWorkspaces(admin, { realtime: false }).map(item => item.id)
  assert.equal(ids.includes('monitor'), true)
})
