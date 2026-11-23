/**
 * 报表导出纯逻辑：CSV 单元格转义（含公式注入防护）与 HTML 表格转义。
 * 与视图解耦，便于单测覆盖注入型输入；导出形态（BOM、CRLF、列序）保持不变。
 * CSV 与 HTML 是两套语义，职责必须分开：CSV 只做引用与公式中和，HTML 只做文本节点转义。
 */

// Excel / LibreOffice / Google Sheets 会把以下前缀的单元格当作公式求值。
const FORMULA_TRIGGERS = /^[=+\-@]/
// 前导制表符、回车同样会被表格软件当作公式候选前缀处理。
const CONTROL_TRIGGERS = /^[\t\r\n]/
// 只剥离空格类字符：制表符与回车要单独判定，否则危险前缀会被一并吞掉。
const LEADING_SPACES = /^[  \ufeff]+/

// 合法数字字面量：可选正负号 + 整数/小数 + 可选科学计数法。
// 必须整体匹配：-2+3、-1+cmd 这类含运算的载荷仍要中和。
// 千分位逗号不纳入判定：逗号的含义随区域设置变化，把「-1,234」当数值会损坏设备名等文本。
const NUMBER_LITERAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/

function toText(value) {
  return value === null || value === undefined ? '' : String(value)
}

/**
 * 公式注入中和。单元格内容若以 = + - @ 开头，或以制表符/回车开头，
 * 会被表格软件当作公式求值（例如 =HYPERLINK(...) 或 DDE 载荷）。
 * 统一前置单引号：这是表格软件通用的「按文本处理」标记，
 * 打开后仍显示原值，且内容不会被当作公式执行。
 * 纯数字字面量（负数读数、阈值等）按数值处理、不会被求值，因此豁免中和，
 * 保证 Excel 里的数值列仍是数值类型，可排序、筛选与绘图。
 * 豁免判定放在控制字符检查之后：以制表符/回车开头的单元格仍一律中和。
 */
export function neutralizeFormula(value) {
  const text = toText(value)
  if (!text) return text
  const trimmed = text.replace(LEADING_SPACES, '')
  if (CONTROL_TRIGGERS.test(trimmed)) return `'${text}`
  const core = trimmed.replace(/^[\t\r\n]+/, '')
  // 纯数字字面量按数值处理、不会被求值，因此豁免中和：
  // 负数读数等数值列在 Excel 里仍是数值，可排序、筛选与绘图。
  if (NUMBER_LITERAL.test(core.trim())) return text
  if (core && FORMULA_TRIGGERS.test(core)) return `'${text}`
  return text
}

/**
 * CSV 单元格：保留 RFC4180 引用规则，并在此之前完成公式注入中和。
 */
export function csvCell(value) {
  const text = neutralizeFormula(value)
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/**
 * HTML 文本节点转义：覆盖 & < > " '，防止单元格内容破坏表格结构。
 */
export function htmlCell(value) {
  return toText(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * CSV 文档：BOM + CRLF 行尾，保证 Excel 直接双击打开不乱码。
 */
export function buildCsvDocument(rows) {
  const body = (rows || []).map((row) => (row || []).map(csvCell).join(',')).join('\r\n')
  return '\ufeff' + body
}

/**
 * Excel(.xls) 使用的 HTML 表格：表头与单元格都经过 HTML 转义与公式中和。
 */
export function buildHtmlTable(head, rows) {
  const headRow = (head || []).map((cell) => `<th>${htmlCell(neutralizeFormula(cell))}</th>`).join('')
  const bodyRows = (rows || [])
    .map((row) => `<tr>${(row || []).map((cell) => `<td>${htmlCell(neutralizeFormula(cell))}</td>`).join('')}</tr>`)
    .join('')
  return `<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="utf-8"></head><body><table><thead><tr>${headRow}</tr></thead><tbody>${bodyRows}</tbody></table></body></html>`
}
