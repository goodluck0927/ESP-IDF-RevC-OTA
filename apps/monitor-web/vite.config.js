import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const pkg = JSON.parse(readFileSync(resolve(here, 'package.json'), 'utf8'))
let commit = 'dev'
try {
  commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
} catch {
  commit = 'unknown'
}
const version = `${pkg.version}+${commit}`
// 发布号与后端 REVC_CONSOLE_VERSION 使用同一个 release id，
// 线上排查时可以直接比对「网页版本」与「服务端版本」是否属于同一次发布。
const release = process.env.REVC_RELEASE_ID || ''

function deduplicateInitialCss() {
  const sources = [
    'theme.css', 'themes/variants.css', 'themes/components.css',
    'styles/controls.css', 'console.css',
  ].map(file => readFileSync(resolve(here, 'src', file), 'utf8'))
  const app = readFileSync(resolve(here, 'src/App.vue'), 'utf8')
  sources.push(...[...app.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(match => match[1]))
  const postcss = require('../../node_modules/postcss')
  const declarations = new Set()
  for (const source of sources) {
    postcss.parse(source).walkRules(rule => {
      declarations.add(rule.selector + rule.nodes.map(node => `${node.prop}:${node.value}${node.important ? '!important' : ''}`).join(';'))
    })
  }
  return {
    postcssPlugin: 'revc-deduplicate-initial-css',
    Rule(rule) {
      const file = rule.source?.input?.file || ''
      if (!file.endsWith('.vue')) return
      if (Array.from(readFileSync(file, 'utf8').matchAll(/<style([^>]*)>/g)).some(match => match[1].includes('scoped'))) return
      const key = rule.selector + rule.nodes.map(node => `${node.prop}:${node.value}${node.important ? '!important' : ''}`).join(';')
      if (declarations.has(key)) rule.remove()
    },
  }
}
deduplicateInitialCss.postcss = true

export default defineConfig({
  plugins: [vue()],
  build: { target: 'es2020' },
  css: { postcss: { plugins: [deduplicateInitialCss()] } },
  define: {
    __REVC_VERSION__: JSON.stringify(version),
    __REVC_RELEASE__: JSON.stringify(release),
  },
})
