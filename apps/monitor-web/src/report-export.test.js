import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildCsvDocument,
  buildHtmlTable,
  csvCell,
  htmlCell,
  neutralizeFormula,
} from './report-export.js'

test('CSV 单元格原样输出中文与数字', () => {
  assert.equal(csvCell('温度'), '温度')
  assert.equal(csvCell('最近 10 分钟'), '最近 10 分钟')
  assert.equal(csvCell(26.2), '26.2')
  assert.equal(csvCell(0), '0')
  assert.equal(csvCell(''), '')
  assert.equal(csvCell(null), '')
  assert.equal(csvCell(undefined), '')
})

test('CSV 单元格按规则引用逗号、引号与换行', () => {
  assert.equal(csvCell('a,b'), '"a,b"')
  assert.equal(csvCell('说"你好"'), '"说""你好"""')
  assert.equal(csvCell('第一行\n第二行'), '"第一行\n第二行"')
  assert.equal(csvCell('a\rb'), '"a\rb"')
  assert.equal(csvCell('普通文本'), '普通文本')
})

test('以公式前缀开头的单元格被中和且原值可见', () => {
  const payloads = [
    '=SUM(A1:A2)',
    '+1+1',
    '-2+3',
    '@SUM(A1)',
    '=HYPERLINK("http://example.com","点击")',
  ]
  for (const payload of payloads) {
    const neutral = neutralizeFormula(payload)
    assert.equal(neutral, `'${payload}`, '应前置单引号中和公式')
    assert.ok(neutral.endsWith(payload), '原值应仍然可见')
    const cell = csvCell(payload)
    assert.ok(!/^[=+\-@]/.test(cell), `单元格不应以公式前缀开头：${cell}`)
    assert.ok(cell.includes(payload.slice(0, 4)), `CSV 单元格应保留原值片段：${cell}`)
  }
})

test('以制表符或回车开头的单元格同样被中和', () => {
  const payloads = ['\t=SUM(A1)', '\r=SUM(A1)', '\n=SUM(A1)', ' \t=SUM(A1)', '  =SUM(A1)']
  for (const payload of payloads) {
    const cell = csvCell(payload)
    assert.ok(!/^[\t\r\n]/.test(cell), `单元格不应以控制字符开头：${JSON.stringify(cell)}`)
    assert.ok(!/^[=+\-@]/.test(cell), `单元格不应以公式前缀开头：${JSON.stringify(cell)}`)
    assert.ok(cell.includes('=SUM(A1)'), `原值应仍然可见：${JSON.stringify(cell)}`)
  }
})

test('htmlCell 转义 HTML 特殊字符', () => {
  assert.equal(htmlCell('a & b'), 'a &amp; b')
  assert.equal(htmlCell('<b>粗体</b>'), '&lt;b&gt;粗体&lt;/b&gt;')
  assert.equal(htmlCell('"引号"'), '&quot;引号&quot;')
  assert.equal(htmlCell("it's"), 'it&#39;s')
  assert.equal(htmlCell(null), '')
  assert.equal(htmlCell(undefined), '')
})

test('htmlCell 不会把注入内容还原成标签', () => {
  const cell = htmlCell('<img src=x onerror=alert(1)>')
  assert.equal(cell, '&lt;img src=x onerror=alert(1)&gt;')
  assert.ok(!cell.includes('<img'), '不应残留标签起始符')
  assert.ok(!cell.includes('>'), '不应残留标签结束符')
})

test('CSV 与 HTML 转义职责分离，互不混用', () => {
  assert.equal(csvCell('a<b>c'), 'a<b>c', 'CSV 不做 HTML 转义')
  assert.equal(htmlCell('a,b'), 'a,b', 'HTML 不做 CSV 引用')
  assert.equal(htmlCell('a"b'), 'a&quot;b')
})

test('buildCsvDocument 保留 BOM 与 CRLF 行尾', () => {
  const doc = buildCsvDocument([['设备', '数值'], ['客厅', 21.5], []])
  assert.ok(doc.startsWith('\ufeff'), '应带 BOM')
  assert.equal(doc, '\ufeff设备,数值\r\n客厅,21.5\r\n')
  assert.ok(!doc.includes('\n\n'), '不应出现裸换行')
})

test('buildCsvDocument 对公式前缀内容做中和', () => {
  const doc = buildCsvDocument([['设备'], ['=HYPERLINK("http://example.com","点击")']])
  assert.ok(doc.includes('\'=HYPERLINK'), '公式载荷应被中和')
  assert.ok(!/^=HYPERLINK/m.test(doc.replace(/^\ufeff/, '')), '不应出现以公式前缀开头的单元格')
})

test('buildHtmlTable 不产生未经转义的标签节点', () => {
  const table = buildHtmlTable(
    ['设备', '数值'],
    [['<script>alert("x")</script>', '=1+1'], ['<img src=x onerror=alert(1)>', 26.2]],
  )
  assert.ok(table.includes('<th>设备</th>'), '表头应保留')
  assert.ok(table.includes('<td>26.2</td>'), '普通数值应保留')
  assert.ok(!table.includes('<script'), '不应出现脚本标签')
  assert.ok(!table.includes('<img'), '不应出现注入标签')
  assert.ok(table.includes('&lt;script&gt;'), '注入内容应被转义')
  // 去掉表格自身结构标签后，不应残留任何尖括号。
  const rest = table.replace(/<\/?(?:html|head|meta|body|table|thead|tbody|tr|th|td)\b[^>]*>/g, '')
  assert.ok(!rest.includes('<'), `不应残留未转义的 <: ${rest}`)
  assert.ok(!rest.includes('>'), `不应残留未转义的 >: ${rest}`)
})

test('buildHtmlTable 对公式前缀内容做中和', () => {
  const table = buildHtmlTable(['设备'], [['=1+1']])
  assert.ok(!/<td>=1\+1<\/td>/.test(table), '不应保留公式原文')
  assert.ok(table.includes('=1+1'), '原值应仍然可见')
})

test('纯数字字面量豁免公式中和，数值列保持数值形态', () => {
  const numbers = [-3.5, 26.2, 0, '1e-3', '+2', '-3.5', '-0']
  for (const value of numbers) {
    const cell = csvCell(value)
    assert.ok(!cell.startsWith("'"), `数值不应被加单引号：${JSON.stringify(cell)}`)
    assert.equal(cell, String(value), `数值应保持原样：${JSON.stringify(cell)}`)
  }
})

test('数字豁免不放过含运算或非数字的公式载荷', () => {
  const payloads = ['-2+3', '=1+1', '@x', '\t=1', '-1+cmd', '=SUM(A1)', '+1+1']
  for (const payload of payloads) {
    const cell = csvCell(payload)
    assert.ok(cell.startsWith("'"), `公式载荷应被中和：${JSON.stringify(cell)}`)
    assert.ok(cell.endsWith(payload), `原值应仍然可见：${JSON.stringify(cell)}`)
    assert.ok(!/^[=+\-@]/.test(cell), `单元格不应以公式前缀开头：${JSON.stringify(cell)}`)
  }
})

test('首尾空白包裹的数字不被误判为公式', () => {
  const cell = csvCell('  -3.5  ')
  assert.equal(cell, '  -3.5  ', '空白处理规则应保持确定结果')
  assert.ok(!cell.startsWith("'"), '空白包裹的数字不应被加单引号')
  assert.match(cell.trim(), /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/, '去掉首尾空白后仍是合法数字，不应按公式处理')
})

test('buildHtmlTable 中数值单元格保持数值形态，公式单元格仍被中和', () => {
  const table = buildHtmlTable(
    ['指标', '数值'],
    [['温度', -3.5], ['湿度', 26.2], ['异常', '=1+1']],
  )
  assert.ok(table.includes('<td>-3.5</td>'), '负数应保持数值形态')
  assert.ok(table.includes('<td>26.2</td>'), '数值应保持数值形态')
  assert.ok(!table.includes('&#39;-3.5'), '数值单元格不应出现被中和的单引号')
  assert.ok(!table.includes('&#39;26.2'), '数值单元格不应出现被中和的单引号')
  assert.ok(!table.includes('<td>=1+1</td>'), '公式单元格应被中和')
  assert.ok(table.includes('=1+1'), '原值应仍然可见')
})
