/**
 * T4 M0 activation CAS + unique-active-pointer matrix at the live activation
 * module level (apps/monitor-server/src/activation.ts, called through the same
 * parse -> release lookup -> target check -> CAS -> idempotency path as HTTP).
 *
 * Focus: the two frozen partition layouts must never share an active pointer
 * (design 16.1: layouts are never interchangeable), plus CAS conflicts,
 * duplicate activation_id handling, and lost-response convergence (design
 * 16.3 / acceptance O06 query-by-activation_id). Uses synthetic releases in a
 * throwaway SQLite DB; no HTTP port, no hardware.
 *
 * Run from the repository root:
 *   node --import tsx --test "tests/m0/*.test.ts"
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { openDatabase } from '../../apps/monitor-server/src/db.ts';
import type { OtaDatabase } from '../../apps/monitor-server/src/db.ts';
import { importRelease, discardStaged } from '../../apps/monitor-server/src/releases.ts';
import type { StagedFile } from '../../apps/monitor-server/src/artifacts.ts';
import { activateRelease, getActivationResult, getActiveView } from '../../apps/monitor-server/src/activation.ts';

const LEGACY_SLOT = 0x1f0000;
const REVC_SLOT = 0x180000;

function makeImage(size: number, version: string): Buffer {
  const buf = Buffer.alloc(size, 0x55);
  buf[0] = 0xe9;
  buf.writeUInt16LE(0x0005, 12); // esp32c3
  buf[23] = 1;
  buf.writeUInt32LE(0xabcd5432, 32);
  buf.fill(0, 40, 72); // NUL-terminate version[32]; readFixedString stops at the first NUL
  buf.write(version, 40, 'latin1');
  return buf;
}

function importSyntheticRelease(
  db: OtaDatabase,
  dir: string,
  releaseId: string,
  layout: 'legacy-c3-4m-v1' | 'revc-4m-v1',
  version: string,
): void {
  const slot = layout === 'legacy-c3-4m-v1' ? LEGACY_SLOT : REVC_SLOT;
  const image = makeImage(slot, version);
  const sha256 = createHash('sha256').update(image).digest('hex');
  const manifest = {
    schema_version: 1,
    release_id: releaseId,
    artifact_type: 'application',
    version,
    chip: 'esp32c3',
    board_id: 'revc-gw-1',
    partition_layout: layout,
    config_schema_min: 1,
    config_schema_max: 1,
    min_bootstrap_version: '0.0.0',
    files: [{ path: 'app.bin', size: image.length, sha256, url: `/device/v1/ota/files/${releaseId}/app.bin` }],
  };
  const stagingDir = path.join(dir, '.staging');
  fs.mkdirSync(stagingDir, { recursive: true });
  const stagedPath = path.join(stagingDir, `${releaseId}.bin`);
  fs.writeFileSync(stagedPath, image);
  const staged: StagedFile = { path: stagedPath, size: image.length, sha256 };
  try {
    const res = importRelease(db, dir, JSON.stringify(manifest), staged, 't4-cas-request');
    assert.equal(res.statusCode, 201, `import of ${releaseId} must succeed`);
  } finally {
    discardStaged(staged);
  }
}

function activationBody(activationId: string, layout: 'legacy-c3-4m-v1' | 'revc-4m-v1', expected: string | null) {
  return {
    activation_id: activationId,
    expected_active_version: expected,
    compatibility_target: { chip: 'esp32c3', board_id: 'revc-gw-1', partition_layout: layout },
    artifact_type: 'application',
  };
}

function expectOtaError(fn: () => unknown): { statusCode: number; code: string } {
  try {
    fn();
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'statusCode' in err && 'code' in err) {
      const ota = err as { statusCode: number; code: string };
      return { statusCode: ota.statusCode, code: ota.code };
    }
    throw err;
  }
  assert.fail('expected an OtaError to be thrown');
}

const UUID_FIRST = 'a1b2c3d4-0001-4a2b-8c3d-000000000001';
const UUID_SECOND = 'a1b2c3d4-0002-4a2b-8c3d-000000000002';
const UUID_CAS = 'a1b2c3d4-0003-4a2b-8c3d-000000000003';
const UUID_REPLAY = 'a1b2c3d4-0004-4a2b-8c3d-000000000004';
// Fresh id: the idempotency check precedes the CAS check, so reusing UUID_CAS
// with different content would hit ACTIVATION_ID_CONFLICT, not already_active.
const UUID_CAS_MATCH = 'a1b2c3d4-0005-4a2b-8c3d-000000000005';

const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 't4-m0-cas-'));
const db = openDatabase(path.join(dbDir, 'ota.db'));

after(() => {
  db.close();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('CAS setup: one release per frozen layout imports cleanly (exact slot fill)', () => {
  importSyntheticRelease(db, dbDir, 'rel-cas-legacy', 'legacy-c3-4m-v1', '1.0.0');
  importSyntheticRelease(db, dbDir, 'rel-cas-revc', 'revc-4m-v1', '2.0.0');
});

test('T4-ACT-1: each frozen layout keeps its own active pointer (layouts never mix)', () => {
  const first = activateRelease(db, 'rel-cas-legacy', activationBody(UUID_FIRST, 'legacy-c3-4m-v1', null), 't4-cas-1');
  assert.equal(first.statusCode, 200);
  assert.equal((first.data as { status: string }).status, 'activated');

  const second = activateRelease(db, 'rel-cas-revc', activationBody(UUID_SECOND, 'revc-4m-v1', null), 't4-cas-2');
  assert.equal(second.statusCode, 200);
  assert.equal((second.data as { status: string }).status, 'activated');

  const legacyView = getActiveView(db, 'esp32c3', 'revc-gw-1', 'legacy-c3-4m-v1', 'application');
  assert.equal(legacyView.release_id, 'rel-cas-legacy');
  assert.equal(legacyView.version, '1.0.0');

  const revcView = getActiveView(db, 'esp32c3', 'revc-gw-1', 'revc-4m-v1', 'application');
  assert.equal(revcView.release_id, 'rel-cas-revc');
  assert.equal(revcView.version, '2.0.0');

  // An empty layout pointer stays empty: activating the legacy release must
  // never satisfy a revc-layout query and vice versa (design 16.1).
  assert.notEqual(legacyView.release_id, revcView.release_id);
});

test('T4-ACT-2: CAS mismatch (expected 0.9.0 vs active 1.0.0) is rejected', () => {
  assert.deepEqual(
    expectOtaError(() => activateRelease(db, 'rel-cas-legacy', activationBody(UUID_CAS, 'legacy-c3-4m-v1', '0.9.0'), 't4-cas-3')),
    { statusCode: 409, code: 'ACTIVATION_VERSION_CONFLICT' },
  );
});

test('T4-ACT-3: CAS match on the active version converges to already_active without moving the pointer time', () => {
  const before = getActiveView(db, 'esp32c3', 'revc-gw-1', 'legacy-c3-4m-v1', 'application');
  const res = activateRelease(db, 'rel-cas-legacy', activationBody(UUID_CAS_MATCH, 'legacy-c3-4m-v1', '1.0.0'), 't4-cas-4');
  assert.equal(res.statusCode, 200);
  const data = res.data as { status: string; activated_at_ms: number };
  assert.equal(data.status, 'already_active');
  assert.equal(data.activated_at_ms, before.activated_at_ms, 'already_active must not refresh activated_at_ms');
});

test('T4-ACT-4: duplicate activation_id with different content is rejected', () => {
  assert.deepEqual(
    expectOtaError(() => activateRelease(db, 'rel-cas-legacy', activationBody(UUID_FIRST, 'legacy-c3-4m-v1', '1.0.0'), 't4-cas-5')),
    { statusCode: 409, code: 'ACTIVATION_ID_CONFLICT' },
  );
  assert.deepEqual(
    expectOtaError(() => activateRelease(db, 'rel-cas-revc', activationBody(UUID_FIRST, 'revc-4m-v1', null), 't4-cas-6')),
    { statusCode: 409, code: 'ACTIVATION_ID_CONFLICT' },
  );
});

test('T4-ACT-5: identical replay of an activation_id returns the original result (idempotent)', () => {
  const replay = activateRelease(db, 'rel-cas-legacy', activationBody(UUID_FIRST, 'legacy-c3-4m-v1', null), 't4-cas-7');
  assert.equal(replay.statusCode, 200);
  const original = getActivationResult(db, UUID_FIRST) as { status: string; release_id: string; version: string };
  assert.deepEqual(replay.data, original);
  assert.equal(original.status, 'activated');
  assert.equal(original.release_id, 'rel-cas-legacy');
});

test('T4-ACT-6: lost activation response converges by activation_id query (O06 software evidence)', () => {
  const first = getActivationResult(db, UUID_FIRST) as { status: string; activation_id: string; version: string };
  assert.equal(first.activation_id, UUID_FIRST);
  assert.equal(first.status, 'activated');
  assert.equal(first.version, '1.0.0');

  const second = getActivationResult(db, UUID_SECOND) as { status: string; activation_id: string; version: string };
  assert.equal(second.activation_id, UUID_SECOND);
  assert.equal(second.status, 'activated');
  assert.equal(second.version, '2.0.0');

  // Conflicting replays must not have overwritten the stored results.
  assert.notEqual((getActivationResult(db, UUID_FIRST) as { version: string }).version, '2.0.0');
});
