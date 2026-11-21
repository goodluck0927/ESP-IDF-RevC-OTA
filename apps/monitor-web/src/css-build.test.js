import test from 'node:test'
import assert from 'node:assert/strict'
import { minifyCss } from '../scripts/optimize-css.mjs'
import { pruneUnusedCss } from '../scripts/prune-unused-css.mjs'

test('a shared rule survives when any selector is used', () => {
  const css = '.unused,.ops-form,.field-form{display:flex}'
  assert.equal(pruneUnusedCss(css, 'class="field-form"'), '.field-form{display:flex}')
})

test('functional pseudo-class alternatives and descendant spacing survive production CSS processing', () => {
  const css = ':where(.unused, .field-input) :is(input, select) { width: 100%; }'
  assert.equal(pruneUnusedCss(minifyCss(css), 'class="field-input"'),
    ':where(.unused,.field-input) :is(input,select){width:100%}')
})
