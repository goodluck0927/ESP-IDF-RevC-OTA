/**
 * T4 M0 HTTP-entry capacity/refusal matrix (T4-R1 takeover addition,
 * 2026-11-16). T4-R1 ruled that function-level results (tests/m0/
 * release-capacity.test.ts calls importRelease directly) must never be
 * written up as "measured over HTTP". This file provides the real HTTP-layer
 * evidence: the same capacity and fail-closed rules asserted through the
 * actual Fastify routes of apps/monitor-server/src/app.ts via app.inject
 * loopback — real routing, real auth preHandlers, real multipart parsing,
 * real error envelopes ({error:{code,message,details}, request_id}) — with
 * NO listening port and NO hardware.
 *
 * Covered here (wire-visible facts only):
 *   H-01  legacy exact-slot import -> 201 + byte-exact loopback download
 *   H-02  legacy slot+1            -> 422 IMAGE_INVALID (slot capacity), no residue
 *   H-03  revc exact fill / slot+1 / cross-layout oversized -> 201 / 422 / 422
 *   H-04  T4-SRV-04: unknown partition_layout -> 422 MANIFEST_INVALID
 *         (details.contract_code invalid_field, details.field
 *         partition_layout), no residue (T4-SRV-04 must not reopen)
 *   H-05  T4-SRV-05: oversized manifest rejected by the shared parse gate
 *         -> 422 IMAGE_INVALID with details.contract_code file_too_large
 *         (parse-time verdict surfaced through the server envelope;
 *         distinguishable from the import-time slot message, which carries
 *         no contract_code)
 *
 * Layout facts (frozen; must never be mixed):
 *   legacy-c3-4m-v1 : app slot 0x1f0000 (2,031,616 B)
 *   revc-4m-v1      : app slot 0x180000 (1,572,864 B)
 *
 * Run from the repository root:
 *   node --import tsx --test tests/m0/http-entry.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { createOtaServer } from '../../apps/monitor-server/src/app.ts';
import { probeSharedManifest } from './support/layers.ts';

const LEGACY_SLOT = 0x1f0000;
const REVC_SLOT = 0x180000;
const SERVICE_TOKEN = 'test-service-token-t4-http-entry-0a4f82c1';

interface T4Device {
  device_id: string;
  token: string;
  chip: string;
  board_id: string;
  partition_layout: string;
}

const REVC_DEVICE: T4Device = {
  device_id: 't4-revc-dev-1',
  token: 'test-device-token-t4-revc-3b91d2e7',
  chip: 'esp32c3',
  board_id: 'revc-gw-1',
  partition_layout: 'revc-4m-v1',
};

const LEGACY_DEVICE: T4Device = {
  device_id: 't4-legacy-dev-1',
  token: 'test-device-token-t4-legacy-c85e40a2',
  chip: 'esp32c3',
  board_id: 'revc-gw-1',
  partition_layout: 'legacy-c3-4m-v1',
};

let app: FastifyInstance | undefined;
let rootDir = '';

before(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 't4-m0-http-'));
  app = await createOtaServer({
    dbPath: path.join(rootDir, 'ota.db'),
    artifactDir: path.join(rootDir, 'artifacts'),
    serviceToken: SERVICE_TOKEN,
    devices: [REVC_DEVICE, LEGACY_DEVICE],
    serverOptions: { logger: false },
  });
});

after(async () => {
  if (app !== undefined) {
    await app.close();
    app = undefined;
  }
  if (rootDir.length > 0) {
    fs.rmSync(rootDir, { recursive: true, force: true });
    rootDir = '';
  }
});

/** Synthetic ESP application image (same verified layout as release-capacity). */
function makeImage(size: number, version: string, chipId = 0x0005): Buffer {
  const buf = Buffer.alloc(size, 0x55);
  assert.ok(size >= 288, 'image must hold the 24-byte header + 256-byte app descriptor');
  buf[0] = 0xe9;
  buf.writeUInt16LE(chipId, 12);
  buf[23] = 1; // hash_appended
  buf.writeUInt32LE(0xabcd5432, 32); // esp_app_desc_t magic_word
  buf.fill(0, 40, 72); // NUL-terminate version[32]; readFixedString stops at the first NUL
  buf.write(version, 40, 'latin1');
  return buf;
}

interface HttpManifest {
  schema_version: number;
  release_id: string;
  artifact_type: string;
  version: string;
  chip: string;
  board_id: string;
  partition_layout: string;
  config_schema_min: number;
  config_schema_max: number;
  min_bootstrap_version: string;
  files: { path: string; size: number; sha256: string; url: string }[];
}

function httpManifest(releaseId: string, layout: string, file: { size: number; sha256: string }): HttpManifest {
  return {
    schema_version: 1,
    release_id: releaseId,
    artifact_type: 'application',
    version: '1.0.0',
    chip: 'esp32c3',
    board_id: 'revc-gw-1',
    partition_layout: layout,
    config_schema_min: 1,
    config_schema_max: 1,
    min_bootstrap_version: '0.0.0',
    files: [{ path: 'app.bin', size: file.size, sha256: file.sha256, url: `/device/v1/ota/files/${releaseId}/app.bin` }],
  };
}

function buildMultipart(manifestText: string, fileBytes: Buffer): { payload: Buffer; boundary: string } {
  const boundary = 't4-http-entry-boundary-5f2c8d9a1b3e';
  // The manifest part must NOT carry a JSON content-type: @fastify/multipart
  // (node_modules/@fastify/multipart/index.js:310-318) JSON-parses fields
  // whose content-type starts with application/json, which would hand the
  // route an object where readReleaseMultipart (releases.ts:316-318) demands
  // the raw manifest TEXT. Same wire shape as T1's buildMultipartBody.
  const head = Buffer.from(
    `--${boundary}\r\n` +
      'Content-Disposition: form-data; name="manifest"\r\n' +
      '\r\n' +
      `${manifestText}\r\n` +
      `--${boundary}\r\n` +
      'Content-Disposition: form-data; name="file"; filename="app.bin"\r\n' +
      'Content-Type: application/octet-stream\r\n' +
      '\r\n',
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return { payload: Buffer.concat([head, fileBytes, tail]), boundary };
}

interface PublishResult {
  statusCode: number;
  body: {
    data?: Record<string, unknown>;
    error?: { code: string; message: string; details: Record<string, unknown> };
    request_id?: string;
  };
}

async function publish(manifest: HttpManifest, image: Buffer): Promise<PublishResult> {
  assert.ok(app !== undefined, 'server must be started in before()');
  const { payload, boundary } = buildMultipart(JSON.stringify(manifest), image);
  const res = await app.inject({
    method: 'POST',
    url: '/internal/v1/ota/releases',
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'x-service-token': SERVICE_TOKEN,
      'content-length': String(payload.length),
    },
    payload,
  });
  return { statusCode: res.statusCode, body: res.json() };
}

async function downloadArtifact(releaseId: string, device: T4Device): Promise<{ statusCode: number; body: Buffer }> {
  assert.ok(app !== undefined, 'server must be started in before()');
  const res = await app.inject({
    method: 'GET',
    url: `/device/v1/ota/files/${releaseId}/app.bin`,
    headers: { 'x-device-token': device.token },
  });
  // rawPayload is the raw byte Buffer; res.body would be UTF-8-decoded text,
  // which mangles binary artifact bytes (0xE9 header byte etc.).
  return { statusCode: res.statusCode, body: res.rawPayload };
}

/** Any stored artifact file whose path mentions the release (residue probe). */
function findArtifactPathsContaining(releaseId: string): string[] {
  assert.ok(app !== undefined, 'server must be started in before()');
  const hits: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (full.includes(releaseId)) {
        hits.push(full);
      }
    }
  };
  walk(app.ota.artifactDir);
  return hits;
}

test('H-01 (HTTP): legacy exact-slot import returns 201 and the device download loops back byte-exact', async () => {
  const releaseId = 'rel-http-legacy-exact';
  const image = makeImage(LEGACY_SLOT, '1.0.0');
  const manifest = httpManifest(releaseId, 'legacy-c3-4m-v1', {
    size: image.length,
    sha256: createHash('sha256').update(image).digest('hex'),
  });
  const published = await publish(manifest, image);
  assert.equal(published.statusCode, 201, `exact legacy-slot import must be 201 over HTTP, got ${published.statusCode}: ${JSON.stringify(published.body)}`);
  assert.equal(published.body.request_id !== undefined, true, 'success envelope carries request_id');
  assert.equal((published.body.data as Record<string, unknown> | undefined)?.release_id, releaseId);

  const served = await downloadArtifact(releaseId, LEGACY_DEVICE);
  assert.equal(served.statusCode, 200, `device artifact download must be 200 over HTTP, got ${served.statusCode}`);
  assert.equal(served.body.length, LEGACY_SLOT, 'downloaded artifact must be byte-count exact');
  assert.equal(served.body.equals(image), true, 'downloaded artifact must be byte-exact (full publish->serve loop)');
});

test('H-02 (HTTP): legacy slot+1 is refused 422 IMAGE_INVALID over the wire, with no residue', async () => {
  const releaseId = 'rel-http-legacy-overflow';
  const size = LEGACY_SLOT + 1;
  const image = makeImage(size, '1.0.0');
  const manifest = httpManifest(releaseId, 'legacy-c3-4m-v1', {
    size,
    sha256: createHash('sha256').update(image).digest('hex'),
  });
  const published = await publish(manifest, image);
  assert.equal(published.statusCode, 422, 'slot+1 must be 422 over HTTP (T4-CAP-02 wire)');
  assert.equal(published.body.error?.code, 'IMAGE_INVALID');
  assert.match(published.body.error?.message ?? '', /slot capacity/, 'refusal must name the slot capacity rule');
  assert.equal(findArtifactPathsContaining(releaseId).length, 0, 'no artifact file may remain for the refused import');
  const served = await downloadArtifact(releaseId, LEGACY_DEVICE);
  assert.equal(served.statusCode, 404, 'refused release must not be downloadable');
});

test('H-03 (HTTP): revc exact fill 201, slot+1 422, cross-layout oversized image 422', async () => {
  const exactId = 'rel-http-revc-exact';
  const exactImage = makeImage(REVC_SLOT, '1.0.0');
  const exact = await publish(
    httpManifest(exactId, 'revc-4m-v1', {
      size: exactImage.length,
      sha256: createHash('sha256').update(exactImage).digest('hex'),
    }),
    exactImage,
  );
  assert.equal(exact.statusCode, 201, `revc exact-slot import must be 201, got ${exact.statusCode}: ${JSON.stringify(exact.body)}`);

  const overflowId = 'rel-http-revc-overflow';
  const overflowImage = makeImage(REVC_SLOT + 1, '1.0.0');
  const overflow = await publish(
    httpManifest(overflowId, 'revc-4m-v1', {
      size: overflowImage.length,
      sha256: createHash('sha256').update(overflowImage).digest('hex'),
    }),
    overflowImage,
  );
  assert.equal(overflow.statusCode, 422, 'revc slot+1 must be 422 (T4-CAP-04 wire)');
  assert.equal(overflow.body.error?.code, 'IMAGE_INVALID');
  assert.match(overflow.body.error?.message ?? '', /slot capacity/);

  // Cross-layout: bytes that exactly fill the LARGER legacy slot must not be
  // admitted under the SMALLER revc layout (T4-LAYOUT-01 wire mirror).
  const crossId = 'rel-http-cross-layout';
  const legacySizedImage = makeImage(LEGACY_SLOT, '1.0.0');
  const cross = await publish(
    httpManifest(crossId, 'revc-4m-v1', {
      size: legacySizedImage.length,
      sha256: createHash('sha256').update(legacySizedImage).digest('hex'),
    }),
    legacySizedImage,
  );
  assert.equal(cross.statusCode, 422, 'legacy-sized image under revc layout must be 422');
  assert.equal(cross.body.error?.code, 'IMAGE_INVALID');
  assert.match(cross.body.error?.message ?? '', /slot capacity/, 'cross-layout refusal must be the slot capacity rule');
});

test('H-04 (HTTP, T4-SRV-04 fix): unknown partition_layout is 422 MANIFEST_INVALID fail-closed, no residue', async () => {
  const releaseId = 'rel-http-unknown-layout';
  const size = LEGACY_SLOT + 1; // larger than every frozen slot: the R0-era bypass shape
  const image = makeImage(size, '1.0.0');
  const manifest = httpManifest(releaseId, 'future-4m-v2', {
    size,
    sha256: createHash('sha256').update(image).digest('hex'),
  });
  assert.equal(probeSharedManifest(manifest).ok, false, 'shared contract layer must reject the unknown layout');

  const published = await publish(manifest, image);
  assert.equal(published.statusCode, 422, 'unknown layout must be refused 422 over HTTP (T4-SRV-04 must not reopen)');
  assert.equal(published.body.error?.code, 'MANIFEST_INVALID', 'parse-time rejection surfaces as MANIFEST_INVALID, not IMAGE_INVALID');
  assert.equal(published.body.error?.details?.contract_code, 'invalid_field', 'contract code preserved through the server envelope');
  assert.equal(published.body.error?.details?.field, 'partition_layout', 'rejection must name the partition_layout field');
  assert.equal(findArtifactPathsContaining(releaseId).length, 0, 'no artifact file may remain for the refused import');
  const served = await downloadArtifact(releaseId, LEGACY_DEVICE);
  assert.equal(served.statusCode, 404, 'refused release must not be downloadable');
});

test('H-05 (HTTP, T4-SRV-05 fix): oversized manifest is rejected by the shared parse gate (file_too_large) before import', async () => {
  // The R0-era defect: contracts-impl.ts capped size at MAX_ARTIFACT_BYTES
  // (10 MiB) instead of the largest frozen slot, so a manifest over every
  // slot but under 10 MiB passed parsing and only the (layout-skippable)
  // import-time slot check could stop it. After T1-R3 the shared contract
  // caps size at the largest frozen slot at parse time; the envelope must
  // carry the parse-time verdict file_too_large — distinguishable from the
  // import-time slot message (which carries no contract_code).
  const releaseId = 'rel-http-parse-oversize';
  const size = 0x200000; // 2 MiB: under MAX_ARTIFACT_BYTES (10 MiB), over the 0x1f0000 slot
  const image = makeImage(size, '1.0.0');
  const manifest = httpManifest(releaseId, 'legacy-c3-4m-v1', {
    size,
    sha256: createHash('sha256').update(image).digest('hex'),
  });
  const published = await publish(manifest, image);
  assert.equal(published.statusCode, 422, 'oversized manifest must be 422 over HTTP (T4-SRV-05 must not reopen)');
  assert.equal(published.body.error?.code, 'IMAGE_INVALID');
  assert.equal(
    published.body.error?.details?.contract_code,
    'file_too_large',
    'parse-time shared verdict must surface through the envelope (not the import-time slot message)',
  );
  assert.equal(findArtifactPathsContaining(releaseId).length, 0, 'no artifact file may remain for the refused import');
});
