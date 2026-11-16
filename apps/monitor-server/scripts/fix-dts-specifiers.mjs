/**
 * Post-build declaration fixup for @revc/monitor-server.
 *
 * TypeScript's rewriteRelativeImportExtensions rewrites relative .ts/.mts/.cts
 * specifiers in emitted .js files but NOT in emitted .d.ts files, so a
 * declaration may reference e.g. './auth.ts' while dist ships only
 * auth.js/auth.d.ts. This script rewrites those specifiers in
 * dist/ * / *.d.ts to their JavaScript equivalents (.ts->.js, .mts->.mjs,
 * .cts->.cjs), then verifies that every relative specifier in every emitted
 * declaration resolves to a real file in dist (declaration-resolution form:
 * ./x.js -> x.js or x.d.ts). Exits 1 with a listing if anything is missing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const distDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');

const EXT_MAP = new Map([
  ['.ts', '.js'],
  ['.mts', '.mjs'],
  ['.cts', '.cjs'],
]);

/** Collect emitted declaration files under dist. */
function collectDts(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectDts(p, out);
    } else if (/\.d\.(m|c)?ts$/.test(entry.name)) {
      out.push(p);
    }
  }
  return out;
}

/** All relative module specifiers in a declaration file, as raw strings. */
function relativeSpecifiers(text) {
  const found = new Set();
  const re = /(?:from\s*|import\s*\(\s*|import\s+|module\s+)\s*(['"])(\.\.?\/[^'"]+)\1/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    found.add(m[2]);
  }
  return found;
}

/** True when a specifier can be resolved to a file that exists under dist. */
function resolves(existingDir, specifier) {
  const target = path.resolve(existingDir, specifier);
  const candidates = [target];
  for (const [tsExt, jsExt] of EXT_MAP) {
    if (specifier.endsWith(tsExt)) {
      candidates.push(target.slice(0, -tsExt.length) + jsExt);
    }
    if (specifier.endsWith(jsExt)) {
      candidates.push(target.slice(0, -jsExt.length) + '.d' + tsExt);
    }
  }
  if (!path.extname(specifier)) {
    for (const ext of ['.js', '.mjs', '.cjs', '.d.ts', '.d.mts', '.d.cts']) {
      candidates.push(target + ext);
    }
  }
  return candidates.some((c) => fs.existsSync(c) && fs.statSync(c).isFile());
}

if (!fs.existsSync(distDir)) {
  console.error(`fix-dts-specifiers: dist not found at ${distDir}; run tsc -p tsconfig.build.json first`);
  process.exit(1);
}

const files = collectDts(distDir);
let rewritten = 0;
for (const file of files) {
  const original = fs.readFileSync(file, 'utf8');
  const fixed = original.replace(
    /(from\s*|import\s*\(\s*|import\s+|module\s+)(['"])(\.\.?\/[^'"]+?)\.(m|c)?ts(\2)/g,
    (full, head, quote, base, kind, endQuote) => {
      rewritten += 1;
      return `${head}${quote}${base}${EXT_MAP.get(`.${kind ?? ''}ts`)}${endQuote}`;
    },
  );
  if (fixed !== original) {
    fs.writeFileSync(file, fixed);
  }
}

const missing = [];
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  for (const spec of relativeSpecifiers(text)) {
    if (!resolves(path.dirname(file), spec)) {
      missing.push(`${path.relative(distDir, file)} -> ${spec}`);
    }
  }
}

console.log(`fix-dts-specifiers: ${files.length} declaration file(s), ${rewritten} specifier(s) rewritten`);
if (missing.length > 0) {
  console.error('fix-dts-specifiers: unresolved relative specifier(s) remain:');
  for (const line of missing) {
    console.error(`  ${line}`);
  }
  process.exit(1);
}
console.log('fix-dts-specifiers: every relative declaration specifier resolves inside dist');
