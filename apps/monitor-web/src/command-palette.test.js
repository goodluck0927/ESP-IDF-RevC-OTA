import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BASE_COMMANDS, filterCommands } from './command-palette.js'

test('空搜索返回基础命令', () => {
  const results = filterCommands(BASE_COMMANDS, '')
  assert.ok(results.length > 0)
  assert.ok(results.length <= 8)
})

test('搜索按标签和关键词匹配', () => {
  const results = filterCommands(BASE_COMMANDS, '自检')
  assert.equal(results[0]?.id, 'self-check')
  const ruleResults = filterCommands(BASE_COMMANDS, 'rule')
  assert.ok(ruleResults.some(item => item.id === 'rules'))
})

test('无匹配时返回空数组', () => {
  assert.deepEqual(filterCommands(BASE_COMMANDS, '不存在的命令'), [])
})
