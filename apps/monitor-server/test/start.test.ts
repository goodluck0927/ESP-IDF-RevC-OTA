/**
 * CLI entry smoke test: development mode boots a real listener on loopback
 * with synthetic in-memory credentials (no token is asserted or logged),
 * and the service answers the health probe. Production mode is exercised
 * through the config loader tests in config.test.ts.
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { generateSyntheticToken, runDev } from '../src/start.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('development mode starts on loopback and answers the health probe', async () => {
  const devRoot = path.resolve(__dirname, '../../.dev');
  const existedBefore = fs.existsSync(devRoot);
  const running = await runDev({ port: 0 });
  try {
    const address = running.app.server.address();
    assert.ok(address && typeof address === 'object', 'server should be listening on a TCP port');
    assert.equal(address.address, '127.0.0.1');
    const res = await running.app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { data: { status: string }; request_id: string };
    assert.equal(body.data.status, 'ok');
    assert.equal(typeof body.request_id, 'string');
  } finally {
    await running.close();
    if (!existedBefore) {
      fs.rmSync(devRoot, { recursive: true, force: true });
    }
  }
});

test('synthetic tokens are random, prefixed, and never empty', () => {
  const a = generateSyntheticToken('srv_', 16);
  const b = generateSyntheticToken('srv_', 16);
  assert.match(a, /^srv_[0-9a-f]{32}$/);
  assert.notEqual(a, b);
  assert.equal(os.tmpdir().length > 0, true);
});
