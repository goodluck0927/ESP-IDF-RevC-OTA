/**
 * Built-dist smoke test: boots the compiled dist/app.js through plain Node
 * (no tsx) and exercises the health probe plus a multipart release import,
 * and type-checks a declaration consumer. Spawns scripts/dist-smoke.mjs and
 * asserts a zero exit. This makes `npm test` cover the shipped build artifact
 * rather than only the TypeScript sources.
 */
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const orchestrator = path.join(here, '..', 'scripts', 'dist-smoke.mjs');

test('built dist boots over plain Node and serves health + multipart import', () => {
  const result = spawnSync(process.execPath, [orchestrator], {
    stdio: 'inherit',
    cwd: path.join(here, '..'),
  });
  assert.equal(
    result.status,
    0,
    result.error ? `dist smoke failed to launch: ${result.error.message}` : `dist smoke exited ${result.status}`,
  );
});
