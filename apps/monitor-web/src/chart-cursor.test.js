import test from 'node:test'
import assert from 'node:assert/strict'
import { nextCursorPoint } from './chart-cursor.js'

// 与组件一致的时间→像素线性映射：left 为绘图区左缘，300 000ms 视口映射到 310px 宽。
const PLOT_LEFT = 55
const PLOT_W = 310
const SPAN = 300_000
const toX = (time) => PLOT_LEFT + (time - 0) / SPAN * PLOT_W

const series = [
  [0, 24.1], [60_000, 24.8], [120_000, 25.2], [180_000, 25.9], [240_000, 26.4],
]

test('普通序列左移：选择像素 x 小于游标的最近数据点', () => {
  const cursorX = toX(series.at(-1)[0])
  assert.deepEqual(nextCursorPoint(series, cursorX, toX, -1), series.at(-2))
  // 连续左移逐点前进
  const third = nextCursorPoint(series, toX(series.at(-2)[0]), toX, -1)
  assert.deepEqual(third, series.at(-3))
})

test('普通序列右移：选择像素 x 大于游标的最近数据点', () => {
  const cursorX = toX(series[0][0])
  assert.deepEqual(nextCursorPoint(series, cursorX, toX, 1), series[1])
  // 连续右移逐点前进
  const third = nextCursorPoint(series, toX(series[1][0]), toX, 1)
  assert.deepEqual(third, series[2])
})

test('左边界：无更小像素 x 的候选点，返回 null 保持原位', () => {
  const cursorX = toX(series[0][0])
  assert.equal(nextCursorPoint(series, cursorX, toX, -1), null)
})

test('右边界：无更大像素 x 的候选点，返回 null 保持原位', () => {
  const cursorX = toX(series.at(-1)[0])
  assert.equal(nextCursorPoint(series, cursorX, toX, 1), null)
})

test('重合 x 点：同 x 的重复点不造成错误跳转', () => {
  // x=120_000 处有两个重合点，其余位置唯一。
  const coincident = [
    [0, 24.1], [60_000, 24.8], [120_000, 25.2], [120_000, 25.5], [180_000, 25.9],
  ]
  // 游标停在重合 x 上：左右都跳过同 x 点，落到严格更小/更大的最近点。
  assert.deepEqual(nextCursorPoint(coincident, toX(120_000), toX, -1), [60_000, 24.8])
  assert.deepEqual(nextCursorPoint(coincident, toX(120_000), toX, 1), [180_000, 25.9])
  // 游标在重合 x 右侧：左移落在重合点之一，不得越过重合 x 跳到更远的点。
  const fromRight = nextCursorPoint(coincident, toX(180_000), toX, -1)
  assert.equal(fromRight[0], 120_000)
  assert.ok(fromRight === coincident[2] || fromRight === coincident[3])
  // 连续左移经过重合点后再左移，仍落到严格更小的下一点。
  const nextLeft = nextCursorPoint(coincident, toX(fromRight[0]), toX, -1)
  assert.deepEqual(nextLeft, [60_000, 24.8])
})

test('密集序列（QA 同构数据）连续左右移动与边界行为', () => {
  const now = Date.now()
  const qa = Array.from({ length: 90 }, (_, index) => [now - (89 - index) * 3_000, 25 + index * 0.01])
  // 从最新点连续左移 3 次，逐点后退 3 秒一格。
  let cursorX = toX(qa.at(-1)[0])
  for (const expected of [qa.at(-2), qa.at(-3), qa.at(-4)]) {
    const next = nextCursorPoint(qa, cursorX, toX, -1)
    assert.deepEqual(next, expected)
    cursorX = toX(next[0])
  }
  // 回到最早点后左移无候选，保持原位。
  cursorX = toX(qa[0][0])
  assert.equal(nextCursorPoint(qa, cursorX, toX, -1), null)
  // 从最早点右移一格。
  assert.deepEqual(nextCursorPoint(qa, cursorX, toX, 1), qa[1])
})
