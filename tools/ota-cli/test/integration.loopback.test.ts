/**
 * Loopback integration tests: the full pack -> publish -> activate -> query
 * pipeline against a REAL monitor-server instance on 127.0.0.1 (ephemeral
 * port, temp SQLite DB, synthetic tokens/images).
 *
 * Scope guard: this file only talks to its own in-process server; it never
 * touches a deployed service, a real device, or any serial port. All images
 * are synthetic and marked as such in the helper.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { createOtaServer, type OtaServerDevice } from '../../../apps/monitor-server/src/app.ts';
import type { FastifyInstance } from 'fastify';
import { runCli } from '../src/cli.ts';
import { CHIP_ID_ESP32C3, buildSyntheticAppImage, writeSyntheticImage } from './helpers.ts';

const SERVICE_TOKEN = `srv_${'a1b2c3d4e5f6a1b2c3d4e5f6'.slice(0, 24)}testonly`;
const DEVICE_TOKEN = 'dev_integration_fixture_token_01';
const DEVICE: OtaServerDevice = {
  device_id: 'revc-it-1',
  token: DEVICE_TOKEN,
  chip: 'esp32c3',
  board_id: 'revc-v1',
  partition_layout: 'legacy-c3-4m-v1',
};

let app: FastifyInstance;
let baseUrl: string;
let workDir: string;
let manifestPath: string;
let imagePath: string;
const ACTIVATION_ID = '3f2b8c6a-11d2-4e5f-9a01-4266141740aa';

before(async () => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ota-cli-it-'));
  const dbDir = path.join(workDir, 'state');
  fs.mkdirSync(dbDir);
  app = await createOtaServer({
    dbPath: path.join(dbDir, 'it.sqlite3'),
    artifactDir: path.join(workDir, 'artifacts'),
    serviceToken: SERVICE_TOKEN,
    devices: [DEVICE],
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  assert.ok(address !== null && typeof address === 'object');
  baseUrl = `http://127.0.0.1:${address.port}`;

  imagePath = writeSyntheticImage(workDir, '1.0.0');
  const packResult = await runCli([
    'pack',
    '--image', imagePath,
    '--release-id', 'rel-it-1',
    '--version', '1.0.0',
    '--chip', 'esp32c3',
    '--board-id', 'revc-v1',
    '--partition-layout', 'legacy-c3-4m-v1',
    '--out', path.join(workDir, 'rel-it-1.json'),
  ]);
  assert.equal(packResult.exitCode, 0, `pack failed: ${packResult.stderr}`);
  manifestPath = path.join(workDir, 'rel-it-1.json');
});

after(async () => {
  await app.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

function clientArgs(): string[] {
  return ['--base-url', baseUrl, '--dev', '--token-file', writeTokenFile()];
}

let tokenFileWritten = false;
function writeTokenFile(): string {
  const p = path.join(workDir, 'svc.token');
  if (!tokenFileWritten) {
    fs.writeFileSync(p, `${SERVICE_TOKEN}\n`);
    tokenFileWritten = true;
  }
  return p;
}

test('full pipeline: publish -> activate -> status activation -> status active', async () => {
  const publish = await runCli(['publish', '--manifest', manifestPath, '--image', imagePath, ...clientArgs()]);
  assert.equal(publish.exitCode, 0, `publish failed: ${publish.stderr}`);
  assert.match(publish.stdout, /release_id=rel-it-1/);
  assert.match(publish.stdout, /stored, not activated/);

  const activate = await runCli([
    'activate',
    '--release-id', 'rel-it-1',
    '--activation-id', ACTIVATION_ID,
    '--expected-active-version', 'null',
    '--chip', 'esp32c3',
    '--board-id', 'revc-v1',
    '--partition-layout', 'legacy-c3-4m-v1',
    ...clientArgs(),
  ]);
  assert.equal(activate.exitCode, 0, `activate failed: ${activate.stderr}`);
  assert.match(activate.stdout, /"status": "activated"/);
  assert.match(activate.stdout, /"previous_version": null/);

  const status = await runCli(['status', 'activation', '--activation-id', ACTIVATION_ID, ...clientArgs()]);
  assert.equal(status.exitCode, 0, `status activation failed: ${status.stderr}`);
  assert.match(status.stdout, /"activation_id": "/);

  const active = await runCli([
    'status', 'active',
    '--chip', 'esp32c3',
    '--board-id', 'revc-v1',
    '--partition-layout', 'legacy-c3-4m-v1',
    ...clientArgs(),
  ]);
  assert.equal(active.exitCode, 0, `status active failed: ${active.stderr}`);
  assert.match(active.stdout, /"release_id": "rel-it-1"/);
  assert.match(active.stdout, /"version": "1.0.0"/);
});

test('same activation_id replay returns the original result (idempotent)', async () => {
  const replay = await runCli([
    'activate',
    '--release-id', 'rel-it-1',
    '--activation-id', ACTIVATION_ID,
    '--expected-active-version', 'null',
    '--chip', 'esp32c3',
    '--board-id', 'revc-v1',
    '--partition-layout', 'legacy-c3-4m-v1',
    ...clientArgs(),
  ]);
  // The server returns the recorded result for identical replay. With
  // expected=null while a version IS active, the CAS check runs only for a
  // NEW activation id; identical replays return the original 'activated'
  // result without re-evaluating the CAS.
  assert.equal(replay.exitCode, 0, `replay failed: ${replay.stderr}`);
  assert.match(replay.stdout, /"status": "activated"/);
});

test('CAS conflict: wrong expected_active_version exits 3 with convergence hint', async () => {
  const conflict = await runCli([
    'activate',
    '--release-id', 'rel-it-1',
    '--activation-id', '3f2b8c6a-11d2-4e5f-9a01-4266141740bb',
    '--expected-active-version', '9.9.9',
    '--chip', 'esp32c3',
    '--board-id', 'revc-v1',
    '--partition-layout', 'legacy-c3-4m-v1',
    ...clientArgs(),
  ]);
  assert.equal(conflict.exitCode, 3);
  assert.match(conflict.stderr, /ACTIVATION_VERSION_CONFLICT|409/);
  assert.match(conflict.stderr, /Never retry with a new activation_id/);

  // The suggested convergence query works.
  const status = await runCli(['status', 'activation', '--activation-id', ACTIVATION_ID, ...clientArgs()]);
  assert.equal(status.exitCode, 0);
});

test('republishing the same release is idempotent at the server', async () => {
  const republish = await runCli(['publish', '--manifest', manifestPath, '--image', imagePath, ...clientArgs()]);
  assert.equal(republish.exitCode, 0, `republish failed: ${republish.stderr}`);
});

test('bad image hash is refused locally before any upload (pre-flight check)', async () => {
  // Tamper with the manifest sha256 after packing. The CLI must catch the
  // manifest/image mismatch BEFORE the network call (reject #2: local
  // validation first, identical policy in dry-run and real mode) — mismatched
  // bytes must never leave the machine, so no SERVER_422 can happen here.
  const tamperedManifest = path.join(workDir, 'tampered-hash.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.files[0].sha256 = '0'.repeat(64);
  fs.writeFileSync(tamperedManifest, JSON.stringify(manifest, null, 2));

  const publish = await runCli(['publish', '--manifest', tamperedManifest, '--image', imagePath, ...clientArgs()]);
  assert.equal(publish.exitCode, 1);
  assert.match(publish.stderr, /IMAGE_HASH_MISMATCH/);
  assert.match(publish.stderr, /refusing to upload mismatched bytes/);
  // And the same in dry-run mode: same local policy, no network.
  const dry = await runCli(['publish', '--manifest', tamperedManifest, '--image', imagePath, ...clientArgs(), '--dry-run']);
  assert.equal(dry.exitCode, 1);
  assert.match(dry.stderr, /IMAGE_HASH_MISMATCH/);
});

test('oversize image beyond the revc-4m-v1 slot is refused locally by pack', async () => {
  // revc-4m-v1 slot = 0x180000 = 1572864. A slightly bigger image must be
  // rejected by the shared contract before any network call.
  const bigSize = 0x180000 + 1;
  const bigImage = Buffer.alloc(bigSize);
  bigImage.writeUInt8(0xe9, 0);
  bigImage.writeUInt16LE(CHIP_ID_ESP32C3, 12);
  bigImage.writeUInt8(1, 23);
  bigImage.writeUInt32LE(0xabcd5432, 32);
  bigImage.write('1.0.0', 48, 'latin1');
  const bigPath = path.join(workDir, 'big.bin');
  fs.writeFileSync(bigPath, bigImage);

  const pack = await runCli([
    'pack',
    '--image', bigPath,
    '--release-id', 'rel-big',
    '--version', '1.0.0',
    '--chip', 'esp32c3',
    '--board-id', 'revc-v1',
    '--partition-layout', 'revc-4m-v1',
  ]);
  assert.equal(pack.exitCode, 1);
  assert.match(pack.stderr, /file_too_large|FILE_TOO_LARGE|slot capacity/);
});

test('dry-run performs NO network I/O against a dead port and exits 0', async () => {
  // Port 1 on loopback is closed; any network attempt would fail.
  const deadUrl = 'http://127.0.0.1:1';
  const publish = await runCli([
    'publish',
    '--manifest', manifestPath,
    '--image', imagePath,
    '--base-url', deadUrl,
    '--dev',
    '--dry-run',
  ]);
  assert.equal(publish.exitCode, 0, `dry-run publish failed: ${publish.stderr}`);
  assert.match(publish.stdout, /dry-run/);
  assert.match(publish.stdout, /Nothing was sent/);

  const activate = await runCli([
    'activate',
    '--release-id', 'rel-it-1',
    '--activation-id', ACTIVATION_ID,
    '--chip', 'esp32c3',
    '--board-id', 'revc-v1',
    '--partition-layout', 'legacy-c3-4m-v1',
    '--base-url', deadUrl,
    '--dev',
    '--dry-run',
  ]);
  assert.equal(activate.exitCode, 0);
  assert.match(activate.stdout, /pointer was not moved/);
});

test('wrong service token is rejected by the server; token never appears in CLI output', async () => {
  const badTokenFile = path.join(workDir, 'bad.token');
  fs.writeFileSync(badTokenFile, 'srv_wrongtoken_wrongtoken_wrong00\n');
  const publish = await runCli([
    'publish',
    '--manifest', manifestPath,
    '--image', imagePath,
    '--base-url', baseUrl,
    '--dev',
    '--token-file', badTokenFile,
  ]);
  assert.equal(publish.exitCode, 1);
  assert.match(publish.stderr, /SERVER_401|UNAUTHORIZED/);
  assert.ok(!publish.stdout.includes('srv_wrongtoken'), 'token leaked to stdout');
  assert.ok(!publish.stderr.includes('srv_wrongtoken'), 'token leaked to stderr');
});

test('missing token fails locally with TOKEN_MISSING (no request sent)', async () => {
  const envSave = process.env['OTA_SERVICE_TOKEN'];
  delete process.env['OTA_SERVICE_TOKEN'];
  try {
    const publish = await runCli([
      'publish',
      '--manifest', manifestPath,
      '--image', imagePath,
      '--base-url', baseUrl,
      '--dev',
    ]);
    assert.equal(publish.exitCode, 1);
    assert.match(publish.stderr, /TOKEN_MISSING/);
  } finally {
    if (envSave !== undefined) {
      process.env['OTA_SERVICE_TOKEN'] = envSave;
    }
  }
});

test('unknown activation id returns a structured 404 (no retry-with-new-id)', async () => {
  const status = await runCli([
    'status', 'activation',
    '--activation-id', '3f2b8c6a-11d2-4e5f-9a01-4266141740cc',
    ...clientArgs(),
  ]);
  assert.equal(status.exitCode, 1);
  assert.match(status.stderr, /SERVER_404/);
  assert.match(status.stderr, /ACTIVATION_NOT_FOUND/);
});
