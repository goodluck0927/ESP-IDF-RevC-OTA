import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const postcss = require('postcss')

export function pruneUnusedCss(source, markup) {
  const root = postcss.parse(source)
  root.walkRules(rule => {
    const classNames = [...rule.selector.matchAll(/\.([a-zA-Z][\w-]*)/g)].map(match => match[1])
    if (classNames.length && classNames.some(name => !markup.includes(name))) rule.remove()
  })
  root.walkAtRules(atRule => {
    if (atRule.nodes && !atRule.nodes.length) atRule.remove()
  })
  return root.toString()
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const src = join(root, 'src')
  const markup = []
  function collect(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) collect(path)
      else if (/\.(vue|js)$/.test(entry.name)) {
        markup.push(readFileSync(path, 'utf8').replace(/<style[^>]*>[\s\S]*?<\/style>/g, ''))
      }
    }
  }
  collect(src)
  const text = markup.join('\n')
  for (const filename of readdirSync(join(root, 'dist', 'assets'))) {
    if (!filename.endsWith('.css')) continue
    const path = join(root, 'dist', 'assets', filename)
    const pruned = pruneUnusedCss(readFileSync(path, 'utf8'), text)
    writeFileSync(path, pruned)
    process.stdout.write(`${filename}: ${pruned.length}\n`)
  }
}
