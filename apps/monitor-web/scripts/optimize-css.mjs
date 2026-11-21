import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const NO_SPACE_BEFORE = new Set(['{', '}', ':', ';', ',', '>', '~', ')'])
const NO_SPACE_AFTER = new Set(['{', '}', ':', ';', ',', '>', '~', '('])

export function minifyCss(source) {
  let result = ''
  let cursor = 0
  let pendingSpace = false

  const append = (text) => {
    const first = text[0]
    const last = result.at(-1)
    if (pendingSpace && result && !NO_SPACE_BEFORE.has(first) && !NO_SPACE_AFTER.has(last)) result += ' '
    result += text
    pendingSpace = false
  }

  while (cursor < source.length) {
    const character = source[cursor]
    if (/\s/.test(character)) {
      pendingSpace = true
      cursor += 1
      continue
    }
    if (character === '/' && source[cursor + 1] === '*') {
      const end = source.indexOf('*/', cursor + 2)
      if (end < 0) throw new Error('CSS 注释未闭合')
      if (source[cursor + 2] === '!') append(source.slice(cursor, end + 2))
      cursor = end + 2
      continue
    }
    if (character === '"' || character === "'") {
      let end = cursor + 1
      while (end < source.length) {
        if (source[end] === '\\') end += 2
        else if (source[end++] === character) break
      }
      if (source[end - 1] !== character) throw new Error('CSS 字符串未闭合')
      append(source.slice(cursor, end))
      cursor = end
      continue
    }
    if (character === ';' && result.at(-1) !== '{' && source.slice(cursor + 1).match(/^\s*}/)) {
      cursor += 1
      continue
    }
    append(character)
    cursor += 1
  }
  return result.trim()
}

export function optimizeCssAssets(directory) {
  const written = []
  for (const filename of readdirSync(directory)) {
    if (!filename.endsWith('.css') || !statSync(join(directory, filename)).isFile()) continue
    const path = join(directory, filename)
    const compact = minifyCss(readFileSync(path, 'utf8'))
    writeFileSync(path, `${compact}\n`)
    written.push(path)
  }
  return written
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const assets = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'assets')
  for (const path of optimizeCssAssets(assets)) console.log(`CSS 已压缩：${path}`)
}
