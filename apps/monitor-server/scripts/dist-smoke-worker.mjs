/**
 * Built-dist smoke worker (plain Node, no tsx). Boots dist/app.js — the
 * compiled package entry — and drives a real HTTP listener: the health probe
 * and a multipart release import. Exits non-zero on any failure. Spawned by
 * scripts/dist-smoke.mjs so its stdio/exit code is propagated.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOtaServer } from '../dist/app.js';
import { buildManifest, buildMultipartBody, makeImage, releaseParts, SERVICE_TOKEN, DEVICES } from './smoke-fixtures.mjs';

function assert(cond, message) {
  if (!cond) throw new Error(`smoke-worker assertion failed: ${message}`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'revc-dist-smoke-'));
const dbPath = path.join(root, 'ota.sqlite3');
const artifactDir = path.join(root, 'artifacts');

try {
  const app = await createOtaServer({ dbPath, artifactDir, serviceToken: SERVICE_TOKEN, devices: DEVICES });
  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    assert(addr && typeof addr.port === 'number' && addr.port > 0, 'listener bound to an ephemeral port');
    const base = `http://127.0.0.1:${addr.port}`;

    // Health probe.
    const healthRes = await fetch(`${base}/healthz`);
    assert(healthRes.status === 200, `healthz status ${healthRes.status}`);
    const health = await healthRes.json();
    assert(health.data?.status === 'ok', 'healthz data.status === ok');

    // Multipart release import.
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1' });
    const { payload, headers } = buildMultipartBody(releaseParts(manifest, image));
    const importRes = await fetch(`${base}/internal/v1/ota/releases`, {
      method: 'POST',
      headers: { 'x-service-token': SERVICE_TOKEN, ...headers, 'content-length': String(payload.length) },
      body: payload,
    });
    assert(importRes.status === 201, `release import status ${importRes.status}`);
    const imported = await importRes.json();
    assert(imported.data?.release_id === 'c3-app-0.1.1', 'imported release_id');
    assert(imported.data?.stored === true, 'imported release stored');
    assert(fs.existsSync(path.join(artifactDir, 'c3-app-0.1.1', 'app.bin')), 'artifact file on disk');

    console.log('dist-smoke-worker: OK (healthz 200 + multipart import 201 against dist/app.js)');
  } finally {
    await app.close();
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
