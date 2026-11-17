/**
 * T4 M0 release capacity matrix: both frozen partition layouts at their exact
 * slot boundaries. Two evidence layers, kept explicitly distinct (T4-R1
 * takeover ruling — function-level results must never be written up as
 * "measured over HTTP"):
 *
 *   1. FUNCTION-LEVEL (this file): the live importRelease pipeline
 *      (parser -> staged size/SHA -> ESP image validation -> per-layout slot
 *      check -> DB commit) called directly, via the REAL production entry
 *      apps/monitor-server/src/contracts-api.ts parseManifest (releases.ts:97;
 *      releases.ts:116-133 keeps a defense-in-depth slot gate for the staged
 *      bytes). Status codes here are the pipeline's OtaError envelope values,
 *      not wire responses.
 *   2. HTTP-LEVEL (tests/m0/http-entry.test.ts): the same rules asserted
 *      through the real Fastify routes via app.inject loopback (no port, no
 *      hardware) — that file is where the wire 201/422 evidence lives.
 *
 * Uses synthetic ESP images and a throwaway SQLite DB + temp artifact
 * directory; no server port, no hardware, no real device.
 *
 * Layout facts (frozen; must never be mixed):
 *   legacy-c3-4m-v1 : app slot 0x1f0000 (2,031,616 B)
 *   revc-4m-v1      : app slot 0x180000 (1,572,864 B)
 *
 * Run from the repository root:
 *   node --import tsx --test "tests/m0/*.test.ts"
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { openDatabase } from '../../apps/monitor-server/src/db.ts';
import { importRelease, discardStaged } from '../../apps/monitor-server/src/releases.ts';
import type { StagedFile } from '../../apps/monitor-server/src/artifacts.ts';
import { parseApplicationManifest as sharedParseApplicationManifest } from '@revc/contracts';
import { probeSharedManifest } from './support/layers.ts';
import { validManifest } from './support/layers.ts';

const LEGACY_SLOT = 0x1f0000;
const REVC_SLOT = 0x180000;

/** Synthetic ESP application image (esp-image.ts verified layout). */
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

interface ImportResult {
  status: number;
  code?: string;
  message?: string;
}

function runCapacityCase(releaseId: string, layout: string, size: number, version = '1.0.0'): ImportResult {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't4-m0-cap-'));
  const db = openDatabase(path.join(dir, 'ota.db'));
  try {
    const image = makeImage(size, version);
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
      files: [{ path: 'app.bin', size, sha256, url: `/device/v1/ota/files/${releaseId}/app.bin` }],
    };
    const stagingDir = path.join(dir, '.staging');
    fs.mkdirSync(stagingDir, { recursive: true });
    const stagedPath = path.join(stagingDir, `${releaseId}.bin`);
    fs.writeFileSync(stagedPath, image);
    const staged: StagedFile = { path: stagedPath, size: image.length, sha256 };
    try {
      const res = importRelease(db, dir, JSON.stringify(manifest), staged, 't4-capacity-request');
      return { status: res.statusCode };
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'statusCode' in err) {
        const ota = err as { statusCode: number; code?: string; message?: string };
        return { status: ota.statusCode, code: ota.code, message: (err as Error).message };
      }
      throw err;
    } finally {
      discardStaged(staged);
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const SLOT_CAPACITY_MESSAGE = 'artifact is larger than the application slot capacity of the declared partition layout';

function assertSlotCapacityRejection(result: ImportResult): void {
  assert.equal(result.status, 422);
  assert.equal(result.code, 'IMAGE_INVALID');
  assert.match(result.message ?? '', /application slot capacity/, 'must be rejected for the slot-capacity reason, not another image defect');
}

test('C-P01: legacy-c3-4m-v1 accepts an image exactly filling the 0x1f0000 slot', () => {
  const result = runCapacityCase('rel-cap-legacy-exact', 'legacy-c3-4m-v1', LEGACY_SLOT);
  assert.deepEqual({ status: result.status, code: result.code }, { status: 201, code: undefined });
});

test('C-P02: legacy-c3-4m-v1 rejects slot+1 (0x1f0000 + 1 byte)', () => {
  assertSlotCapacityRejection(runCapacityCase('rel-cap-legacy-plus1', 'legacy-c3-4m-v1', LEGACY_SLOT + 1));
});

test('C-P03: revc-4m-v1 accepts an image exactly filling the 0x180000 slot', () => {
  const result = runCapacityCase('rel-cap-revc-exact', 'revc-4m-v1', REVC_SLOT);
  assert.deepEqual({ status: result.status, code: result.code }, { status: 201, code: undefined });
});

test('C-P04: revc-4m-v1 rejects slot+1 (0x180000 + 1 byte)', () => {
  assertSlotCapacityRejection(runCapacityCase('rel-cap-revc-plus1', 'revc-4m-v1', REVC_SLOT + 1));
});

test('C-P05: legacy-sized image (0x1f0000) is rejected when declared revc-4m-v1 (layouts never interchangeable)', () => {
  // The image is exactly the LEGACY slot size; declared revc it is 0x70000
  // bytes over the revc slot and must be refused — the layouts never mix.
  assertSlotCapacityRejection(runCapacityCase('rel-cap-cross-layout', 'revc-4m-v1', LEGACY_SLOT));
});

test('T4-SRV-04 (fix-regression): unknown partition_layout is rejected fail-closed end-to-end, with no residue', () => {
  // Initial audit (2026-11-16): an image larger than EVERY frozen slot
  // (0x1f0000 + 1) was accepted by the live server when the manifest declared
  // an unknown layout, because the old contracts-impl.ts mirror (lines
  // 233-238 at the time) only pattern-checked partition_layout and
  // releases.ts:119-127 skipped the slot check when PARTITION_SLOT_BYTES had
  // no entry. Audited defect T4-SRV-04 (blocker-class bypass).
  //
  // After T1-R3: releases.ts:97 parses through the shared contract
  // (apps/monitor-server/src/contracts-api.ts parseManifest ->
  // packages/contracts/src/compatibility.ts:93-99), which rejects unknown
  // layouts fail-closed at parse time. ERROR LAYERING (contract-alignment-v2,
  // R1 takeover ruling): the raw ContractError is observable ONLY at the
  // shared parse layer (asserted directly below); the production pipeline
  // (importRelease -> contracts-api.ts:63-82 contractErrorToOtaError) surfaces
  // the server envelope OtaError(422, MANIFEST_INVALID) with the contract
  // code and field preserved in details — ContractError must NOT leak as a
  // 500 or as a bare mirror error. The HTTP-level 422 MANIFEST_INVALID
  // envelope is pinned by tests/m0/http-entry.test.ts (H-04); this
  // function-level test pins the pipeline verdict and the no-residue property
  // (nothing may be imported, so no DB row and no artifact directory may
  // exist afterwards).
  const size = LEGACY_SLOT + 1;
  const bypassManifest = {
    ...validManifest({
      release_id: 'rel-cap-unknown-layout',
      partition_layout: 'future-4m-v2',
    }),
    files: [
      {
        path: 'app.bin',
        size,
        sha256: 'ab'.repeat(32),
        url: '/device/v1/ota/files/rel-cap-unknown-layout/app.bin',
      },
    ],
  };
  assert.equal(probeSharedManifest(bypassManifest).ok, false, 'shared contract must reject an unknown layout');
  // Layer 1 (parse): the shared contract throws its structured ContractError,
  // naming the field. This is the ONLY layer where ContractError is visible.
  try {
    sharedParseApplicationManifest(bypassManifest);
    assert.fail('shared parse must throw on an unknown partition_layout');
  } catch (err) {
    assert.equal((err as Error).name, 'ContractError', 'parse layer throws the structured ContractError');
    assert.equal((err as { code?: string }).code, 'invalid_field');
    assert.equal((err as { field?: string }).field, 'partition_layout');
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't4-m0-srv04-'));
  const db = openDatabase(path.join(dir, 'ota.db'));
  try {
    const image = makeImage(size, '1.0.0');
    const sha256 = createHash('sha256').update(image).digest('hex');
    const manifest = {
      ...bypassManifest,
      files: [{ ...(bypassManifest.files as Record<string, unknown>[])[0], size, sha256 }],
    };
    const stagingDir = path.join(dir, '.staging');
    fs.mkdirSync(stagingDir, { recursive: true });
    const stagedPath = path.join(stagingDir, 'rel-cap-unknown-layout.bin');
    fs.writeFileSync(stagedPath, image);
    const staged: StagedFile = { path: stagedPath, size: image.length, sha256 };
    try {
      // Layer 2 (production pipeline): importRelease surfaces the server
      // OtaError envelope (ContractError already translated by
      // contracts-api.ts:63-82) — 422 MANIFEST_INVALID with the contract
      // details preserved. Asserting raw ContractError here was the R0-era
      // assertion-level bug (fixed in the T4-R1 takeover, 2026-11-16).
      const thrown = captureThrown(() => importRelease(db, dir, JSON.stringify(manifest), staged, 't4-srv04-request'));
      assert.ok(thrown !== undefined, 'importRelease must THROW on an unknown partition_layout (fail-closed), not accept it');
      assert.equal(thrown?.name, 'OtaError', 'production pipeline surfaces the server envelope (OtaError), not a raw ContractError');
      assert.equal(thrown?.statusCode, 422);
      assert.equal(thrown?.code, 'MANIFEST_INVALID');
      assert.equal(thrown?.details?.contract_code, 'invalid_field', 'contract code must be preserved in details');
      assert.equal(thrown?.details?.field, 'partition_layout', 'rejection must name the partition_layout field (T4-SRV-04 must not reopen)');
      const rows = db.prepare('SELECT release_id FROM ota_releases WHERE release_id = ?').all('rel-cap-unknown-layout');
      assert.equal(rows.length, 0, 'no DB row may remain for the refused import (no residue)');
      const artifactDir = path.join(dir, 'artifacts');
      assert.equal(fs.existsSync(artifactDir), false, 'no artifact directory may be created for the refused import (no residue)');
    } finally {
      discardStaged(staged);
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface CapturedError {
  name: string;
  code?: string;
  statusCode?: number;
  details?: Record<string, unknown>;
  field?: string;
}

function captureThrown(fn: () => unknown): CapturedError | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    return err as CapturedError;
  }
}
