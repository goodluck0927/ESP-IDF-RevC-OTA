import { test } from 'node:test'
import assert from 'node:assert/strict'
import { minifyCss } from '../scripts/optimize-css.mjs'

test('压缩 CSS 时保留字符串、转义、URL 和注释边界', () => {
  const source = `
    /*! retained license */
    .label::before { content: "a; } /* not a comment */ \\"b"; }
    .icon { background: url("data:image/svg+xml,%3Csvg%3E { } ;"); }
    .single::after { content: 'it\\'s ; { safe }'; }
    /* discard this comment */
  `
  const compact = minifyCss(source)
  assert.ok(compact.includes('/*! retained license */'))
  assert.ok(compact.includes('"a; } /* not a comment */ \\"b"'))
  assert.ok(compact.includes('url("data:image/svg+xml,%3Csvg%3E { } ;")'))
  assert.ok(compact.includes("'it\\'s ; { safe }'"))
  assert.ok(!compact.includes('discard this comment'))
  assert.equal(minifyCss(compact), compact)
})

test('压缩不会拼接标识符、破坏 calc 运算符或 @media 条件', () => {
  const source = `
    @media (min-width: 390px) and (prefers-reduced-motion: reduce) {
      .a > .b, .c ~ .d { width: calc(100% - 2px); margin: 0 auto; }
    }
    .text { font-family: Noto Sans, sans-serif; content: "  keep  spaces  "; }
  `
  const compact = minifyCss(source)
  assert.ok(compact.includes('@media (min-width:390px) and (prefers-reduced-motion:reduce)'))
  assert.ok(compact.includes('.a>.b,.c~.d{width:calc(100% - 2px);margin:0 auto}'))
  assert.ok(compact.includes('font-family:Noto Sans,sans-serif'))
  assert.ok(compact.includes('content:"  keep  spaces  "'))
})

test('嵌套规则、保留分号与未闭合输入得到明确处理', () => {
  const source = '.parent { display: grid; .child { color: red; } } .last { color: blue; }'
  assert.equal(minifyCss(source), '.parent{display:grid;.child{color:red}}.last{color:blue}')
  assert.equal(minifyCss('.x { color: red; }'), '.x{color:red}')
  assert.throws(() => minifyCss('.x { content: "broken; }'), /字符串未闭合/)
  assert.throws(() => minifyCss('.x { /* broken'), /注释未闭合/)
})
