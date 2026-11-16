/**
 * Spawns the workspace TypeScript compiler against
 * scripts/dts-consumer/consumer.ts, type-checking a minimal consumer of the
 * BUILT package entry (dist/app.d.ts). Fails (non-zero) when the emitted
 * declarations do not resolve — e.g. when they contain unrewritten relative
 * '.ts' specifiers. Intended to run after `npm run build`.
 */
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, '..');
const consumer = path.join(here, 'dts-consumer', 'consumer.ts');
const distEntry = path.join(pkgRoot, 'dist', 'app.d.ts');

const require = createRequire(import.meta.url);
let tscBin;
try {
  const tsMain = require.resolve('typescript');
  tscBin = path.join(path.dirname(path.dirname(tsMain)), 'bin', 'tsc');
} catch {
  console.error('dts-consumer-check: typescript package not resolvable from', pkgRoot);
  process.exit(2);
}

const args = [
  tscBin,
  '--noEmit',
  '--strict',
  '--target', 'es2023',
  '--module', 'nodenext',
  '--moduleResolution', 'nodenext',
  consumer,
];

console.log(`dts-consumer-check: checking consumer against ${path.relative(pkgRoot, distEntry)}`);
const result = spawnSync(process.execPath, args, { stdio: 'inherit', cwd: pkgRoot });
if (result.error) {
  console.error('dts-consumer-check: failed to launch tsc:', result.error.message);
  process.exit(2);
}
if (result.status !== 0) {
  console.error(`dts-consumer-check: FAILED (tsc exit ${result.status})`);
  process.exit(result.status ?? 1);
}
console.log('dts-consumer-check: consumer type-checks against the built declarations');
