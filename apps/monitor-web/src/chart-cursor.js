// 键盘游标相邻点选择的纯函数：与绘制共用同一套时间→像素映射。
// 左方向取像素 x 严格小于游标的最近数据点，右方向取严格大于的最近数据点；
// 同 x 的重合/重复点不作为跳转目标，某方向没有候选点时返回 null，由调用方保持原位。

/**
 * @param {Array<[number, number]>} points 按时间升序的 [时间, 数值] 数据点
 * @param {number} cursorX 游标当前像素 x
 * @param {(time: number) => number} toX 时间到像素 x 的映射
 * @param {number} direction -1 向左，1 向右
 * @returns {Array<[number, number]> | null} 相邻数据点；该方向无候选时为 null
 */
export function nextCursorPoint(points, cursorX, toX, direction) {
  return points.reduce((best, point) => {
    const dx = toX(point[0]) - cursorX
    if (direction < 0 ? dx >= 0 : dx <= 0) return best
    return !best || Math.abs(dx) < Math.abs(toX(best[0]) - cursorX) ? point : best
  }, null)
}
