/**
 * Built-dist smoke orchestrator. Ensures dist/app.js exists (building first if
 * necessary), verifies the emitted declarations are consumable, then spawns
 * the plain-Node worker that boots dist/app.js and drives health + multipart
 * import. Exits with the worker's exit code.
 */
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, '..');
const distEntry = path.join(pkgRoot, 'dist', 'app.js');

function run(label, cmd, args, { shell = false } = {}) {
  console.log(`dist-smoke: ${label}`);
  const result = spawnSync(cmd, args, { stdio: 'inherit', cwd: pkgRoot, shell });
  if (result.error) {
    console.error(`dist-smoke: ${label} failed to launch:`, result.error.message);
    process.exit(2);
  }
  return result.status ?? 1;
}

if (!fs.existsSync(distEntry)) {
  const status = run('building (dist/app.js missing)', process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], { shell: true });
  if (status !== 0) {
    console.error('dist-smoke: build failed');
    process.exit(status);
  }
}

const dtsStatus = run('checking declaration consumer', process.execPath, [path.join(here, 'dts-consumer-check.mjs')]);
if (dtsStatus !== 0) {
  console.error('dist-smoke: declaration consumer check failed');
  process.exit(dtsStatus);
}

const workerStatus = run('booting dist/app.js (health + multipart import)', process.execPath, [path.join(here, 'dist-smoke-worker.mjs')]);
process.exit(workerStatus);
