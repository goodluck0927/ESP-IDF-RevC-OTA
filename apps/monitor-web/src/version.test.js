import test from 'node:test'
import assert from 'node:assert/strict'
import { consoleRelease, consoleVersion, isReleaseBuild, releaseMatches, versionLabel } from './version.js'

test('未注入构建版本时回退为 dev', () => {
  // 单元测试环境没有 Vite define，__REVC_VERSION__ 未定义。
  assert.equal(consoleVersion, 'dev')
  assert.equal(isReleaseBuild(), false)
  assert.equal(versionLabel(), '开发版本')
})

test('版本号可在诊断与请求头中稳定读取', async () => {
  const { session } = await import('./stores/session.js')
  assert.equal(typeof session.version, 'string')
  assert.ok(session.version.length > 0)
})

test('发布号缺失时无法判断网页与后端是否同批', () => {
  assert.equal(consoleRelease, '')
  assert.equal(releaseMatches('rel-1'), null)
  assert.equal(releaseMatches(''), null)
})
