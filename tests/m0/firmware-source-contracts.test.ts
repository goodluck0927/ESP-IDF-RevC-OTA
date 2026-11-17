/**
 * T4 firmware source-contract checks (v2 correct-contract semantics).
 *
 * The firmware C was ACTUALLY COMPILED AND EXECUTED on this host (portable
 * Zig cc 0.17.1, output to the OS temp dir only) on 2026-11-16; executed
 * verdicts are pinned in tests/m0/support/firmware-executed.txt and asserted
 * by tests/m0/firmware-executed.test.ts. This file adds three layers:
 *
 *   1. Partition-table cross-checks against the frozen contract constants
 *      (green now; layout facts are frozen).
 *   2. CORRECT-CONTRACT source anchors for the audited firmware defects
 *      (T4-FW-01..06, T4-RPC-01): each asserts the fix T2-R2 landed IS
 *      present in the C sources. While the defects were still in the tree
 *      these anchors were RED with the open audit id in the message; since
 *      T2-R2 settled they are GREEN and are the must-not-reopen set — a red
 *      anchor here means a firmware regression, never weaken the assertion.
 *   3. CORRECT-CONTRACT model gates: the firmware model in
 *      tests/m0/support/layers.ts CONVERGES to the shared verdict for
 *      every audited firmware divergence. GREEN since T2-R2 settled
 *      (dispatch ctx_4446bba91232): the model was re-transcribed from the
 *      fixed C and the executed fixture regenerated in the same snapshot
 *      (R2 re-probe, 2026-11-16).
 *
 * The TypeScript production entry (apps/monitor-server/src/contracts-api.ts,
 * delivered by T1-R3) already routes through the shared contract, so the
 * spot-checks of the TS layers here are expected GREEN: every gate in this
 * file is now part of the must-not-reopen regression net.
 *
 * Run from the repository root:
 *   node --import tsx --test "tests/m0/*.test.ts"
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseSemVer as sharedParseSemVer } from '@revc/contracts';
import { parseSemVer as liveParseSemVer } from '../../apps/monitor-server/src/contracts-api.ts';
import { PARTITION_SLOT_BYTES } from '../../apps/monitor-server/src/releases.ts';
import { PARTITION_LAYOUTS } from '@revc/contracts';
import {
  firmwareManifestVerdict, fwParseSemVerCore,
  LEGACY_DEVICE, REVC_DEVICE, validManifest,
} from './support/layers.ts';

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');
}

/* ---------------- partition tables vs frozen contract ---------------- */

interface PartitionRow {
  name: string;
  type: string;
  offset: number;
  size: number;
}

function parsePartitionCsv(relativePath: string): PartitionRow[] {
  return readRepoFile(relativePath)
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0 && !line.trim().startsWith('#'))
    .map((line) => line.split(',').map((cell) => cell.trim()))
    .filter((cells) => cells.length >= 5 && cells[0].length > 0)
    .map((cells) => ({
      name: cells[0],
      type: cells[1],
      offset: Number.parseInt(cells[3], 16),
      size: Number.parseInt(cells[4], 16),
    }));
}

function appPartitions(rows: PartitionRow[]): PartitionRow[] {
  return rows.filter((row) => row.type === 'app');
}

test('T4-LAYOUT-1: firmware/c3/partitions.csv matches the frozen legacy-c3-4m-v1 slot sizes', () => {
  const rows = parsePartitionCsv('../../firmware/c3/partitions.csv');
  const apps = appPartitions(rows);
  assert.deepEqual(
    apps.map((row) => ({ name: row.name, offset: row.offset, size: row.size })),
    [
      { name: 'ota_0', offset: 0x20000, size: 0x1f0000 },
      { name: 'ota_1', offset: 0x210000, size: 0x1f0000 },
    ],
  );
  const frozen = PARTITION_LAYOUTS['legacy-c3-4m-v1'];
  assert.equal(frozen.appSlotSize, 0x1f0000);
  for (const row of apps) {
    assert.equal(row.size, frozen.appSlotSize, 'every legacy app slot must equal the frozen contract size');
  }
  assert.equal(PARTITION_SLOT_BYTES['legacy-c3-4m-v1'], 0x1f0000, 'server slot table agrees with the CSV');
  assert.equal(rows.some((row) => row.name === 'storage'), false, 'legacy layout has NO storage partition');
});

test('T4-LAYOUT-2: firmware/c3/partitions-revc.csv matches the frozen revc-4m-v1 slot sizes', () => {
  const rows = parsePartitionCsv('../../firmware/c3/partitions-revc.csv');
  const apps = appPartitions(rows);
  assert.deepEqual(
    apps.map((row) => ({ name: row.name, offset: row.offset, size: row.size })),
    [
      { name: 'ota_0', offset: 0x20000, size: 0x180000 },
      { name: 'ota_1', offset: 0x1a0000, size: 0x180000 },
    ],
  );
  const frozen = PARTITION_LAYOUTS['revc-4m-v1'];
  assert.equal(frozen.appSlotSize, 0x180000);
  for (const row of apps) {
    assert.equal(row.size, frozen.appSlotSize, 'every revc app slot must equal the frozen contract size');
  }
  assert.equal(PARTITION_SLOT_BYTES['revc-4m-v1'], 0x180000, 'server slot table agrees with the CSV');
  const storage = rows.find((row) => row.name === 'storage');
  assert.ok(storage, 'revc layout carries the storage partition');
  assert.equal(storage.offset, 0x320000);
  assert.equal(storage.size, 0xe0000);
  assert.equal(storage.offset + storage.size, 0x400000, 'storage ends exactly at the 4 MiB flash end');
});

test('T4-LAYOUT-3: app slots do not overlap and both layouts stay inside the 4 MiB flash', () => {
  for (const csv of ['../../firmware/c3/partitions.csv', '../../firmware/c3/partitions-revc.csv']) {
    const apps = appPartitions(parsePartitionCsv(csv)).sort((a, b) => a.offset - b.offset);
    for (let i = 1; i < apps.length; i++) {
      assert.ok(apps[i - 1].offset + apps[i - 1].size <= apps[i].offset, `${csv}: app slots must not overlap`);
    }
    const last = apps[apps.length - 1];
    assert.ok(last.offset + last.size <= 0x400000, `${csv}: app slots must stay inside 4 MiB`);
  }
});

test('T4-LAYOUT-4: layout_detect.c still recognizes exactly the two frozen layout names', () => {
  const source = readRepoFile('../../firmware/c3/main/layout_detect.c');
  assert.match(source, /#define LEGACY_NAME "legacy-c3-4m-v1"/);
  assert.match(source, /#define REVC_NAME   "revc-4m-v1"/);
});

/* ------------- correct-contract anchors for audited firmware defects ------------- */
/* RED while the defect is still in the tree. Each failure names the open T4 */
/* audit id — never weaken these to make the suite green.                    */

test('T4-FW-01 fix gate (correct-contract): semver.c caps each component at 2^31-1', () => {
  const source = readRepoFile('../../firmware/c3/main/semver.c');
  // Audited defect: `v = v * 10u + (unsigned long)(s[i] - '0')` accumulates
  // with NO cap, so components >= 2^32 wrap modulo 2^32 (executed C:
  // FW-SEMVER-WRAP-2P32 parsed 4294967296.0.0 as 0.0.0). The shared contract
  // caps every component at 2^31-1 (semver.ts:14 MAX_NUMERIC_COMPONENT).
  // T2-R2 must land the same cap in C.
  assert.match(
    source,
    /2147483647|0x7[fF]{8}/,
    'semver.c must reject components above 2^31-1 (shared contract MAX_NUMERIC_COMPONENT); audited defect T4-FW-01 is still open',
  );
});

test('T4-FW-02 fix gate (correct-contract): manifest.c is_hex64 accepts only lowercase hex', () => {
  const source = readRepoFile('../../firmware/c3/main/manifest.c');
  // Audited defect: isxdigit() accepts A-F, so an uppercase digest passes the
  // device while the shared contract and server require lowercase (executed C:
  // FW-SHA-UPPERCASE parse=ok). The fix must be a strict [0-9a-f] check.
  assert.doesNotMatch(
    source,
    /isxdigit\s*\(/,
    'is_hex64 must not CALL isxdigit (accepts uppercase); strict lowercase [0-9a-f] required — T4-FW-02 must not reopen',
  );
  assert.match(source, /[0-9a-f]/, 'a lowercase hex charset must exist in manifest.c');
});

test('T4-FW-03 fix gate (correct-contract): manifest.c config_schema cap is 65535 (shared), not 1000', () => {
  const source = readRepoFile('../../firmware/c3/main/manifest.c');
  // Audited defect: `max > 1000` rejects config_schema_max in (1000, 65535]
  // which the shared contract accepts; a publisher following server rules
  // ships a manifest the device always refuses (executed C: FW-CONFIG-MAX-2000
  // rejected). The fix must adopt the shared cap 65535.
  assert.doesNotMatch(
    source,
    /max > 1000/,
    'the legacy 1000 cap must be gone — shared contract caps config_schema_max at 65535; audited defect T4-FW-03 is still open',
  );
  assert.match(
    source,
    /65535|0[xX][fF]{4}/,
    'manifest.c must enforce the shared 65535 cap for config_schema_max',
  );
});

test('T4-FW-03b anchor: manifest.c uses the legacy 0x1F0000 constant at parse time', () => {
  const source = readRepoFile('../../firmware/c3/main/manifest.c');
  assert.match(source, /0x1F0000/, 'parse-time per-file size constant (manifest.c:188-190)');
});

test('T4-FW-04 fix gate (correct-contract): firmware enforces the canonical artifact URL', () => {
  const source = readRepoFile('../../firmware/c3/main/manifest.c');
  // Audited defect: is_ascii_url_path only checks charset/path-shape, so the
  // device downloads from ANY safe-looking path while the shared contract pins
  // the exact same-origin /device/v1/ota/files/<release_id>/app.bin (executed
  // C: FW-URL-NON-CANONICAL accepted). The fix must pin the canonical prefix.
  assert.match(
    source,
    /device\/v1\/ota\/files/,
    'manifest.c must validate the canonical /device/v1/ota/files/<release_id>/app.bin URL — audited defect T4-FW-04 is still open',
  );
});

test('T4-FW-05/T4-FW-06 fix gate (correct-contract): mj_str rejects over-long strings instead of truncating', () => {
  const header = readRepoFile('../../firmware/c3/main/manifest.h');
  // T2-R2 resolution: the version buffer was EXPANDED to the shared contract
  // (MANIFEST_VERSION_MAX 256 = 255 content chars + NUL) and mj_str is strict.
  assert.match(header, /MANIFEST_VERSION_MAX\s+256/);
  const json = readRepoFile('../../firmware/c3/main/mini_json.c');
  // Audited defect (fixed by T2-R2): `if (n > cap - 1) { n = cap - 1; ...
  // out[n] = '\0'; return true; }` silently TRUNCATED over-long strings and
  // reported success — the executed-C root cause of T4-FW-05 (27-char version
  // stored as 23 chars) and T4-FW-06 (65-char sha256 stored as 64 chars).
  // The strict form must stay in place: fail on over-length, never mutate.
  assert.doesNotMatch(
    json,
    /if \(n > cap - 1\) \{\s*n = cap - 1;/,
    'mj_str must reject over-long strings (propagate the failure), not clamp to cap-1 — T4-FW-05/T4-FW-06 must not reopen',
  );
  assert.match(
    json,
    /s_len\s*>\s*cap\s*-\s*1[\s\S]{0,200}return\s+false/,
    'strict mj_str over-length rejection anchor (s_len > cap - 1 -> return false) missing',
  );
});

test('T4-SRV-08 firmware anchor: ota_state.c generates attempt_id as "%.16s-%03u" (not a UUID)', () => {
  const source = readRepoFile('../../firmware/c3/main/ota_state.c');
  assert.match(source, /%\.16s-%03u/, 'ota_state.c:125 attempt_id format');
});

test('T4-RPC-01 fix gate (correct-contract): rpc_frame_encode fails explicitly on NULL payload with payload_len > 0', () => {
  const source = readRepoFile('../../firmware/c3/main/rpc_frame.c');
  // Audited defect: `if (payload_len > 0 && payload != NULL)` skips the
  // memcpy but the CRC still covers 1+1+4+payload_len bytes, so encoding a
  // NULL payload with payload_len>0 SUCCEEDS with a CRC over uninitialized
  // bytes (executed C: FW-RPC-NULL-PAYLOAD rc=0). The fix must return an
  // explicit error instead of succeeding.
  assert.doesNotMatch(
    source,
    /if \(payload_len > 0 && payload != NULL\) \{/,
    'the memcpy-only guard must be gone; NULL payload with payload_len > 0 must be an explicit encode error — audited defect T4-RPC-01 is still open',
  );
  assert.match(
    source,
    /payload == NULL/,
    'the fix must explicitly test payload == NULL before encoding payload_len bytes',
  );
});

/* ------------- firmware model vs TypeScript layers (correct-contract gates) ------------- */
/* GREEN since T2-R2 settled; the model + executed fixture were re-derived    */
/* from the fixed C in the same snapshot (must-not-reopen set).               */

test('T4-FW-01 model gate: the firmware model rejects components above 2^31-1, converging with shared', () => {
  // Shared contract (semver.ts:14) caps every component at 2^31-1.
  assert.throws(() => sharedParseSemVer('4294967296.0.0'), /2\^31|2147483647|component/i);
  assert.throws(() => liveParseSemVer('4294967296.0.0'), 'production entry (contracts-api.ts parseSemVer = shared) must reject too');
  const parsed = fwParseSemVerCore('4294967296.0.0');
  assert.equal(
    parsed,
    null,
    'firmware model must REJECT 2^32 components after T2-R2 (current model still wraps them to 0 — T4-FW-01 open; update tests/m0/support/layers.ts once the C fix lands)',
  );
  assert.ok(fwParseSemVerCore('2147483647.0.0') !== null, 'boundary 2147483647.0.0 stays accepted on every layer');
});

test('T4-FW-05 model gate: version <=255 chars is accepted and stored exactly; 256 chars is rejected', () => {
  // Resolution recorded with T2-R2 (dispatch ctx_4446bba91232): the device
  // buffer was EXPANDED to the shared contract (MANIFEST_VERSION_MAX 256 =
  // 255 content chars + NUL) instead of keeping a 24-byte capacity limit, and
  // mj_str is strict — legal values are stored EXACTLY, over-cap values fail
  // the parse (manifest_field). The old silent 23-char truncation (T4-FW-05)
  // must not reopen in either direction: no truncation, no over-acceptance.
  const legal = validManifest({ version: '1.0.0-' + 'a'.repeat(20) }); // 26 chars
  const accepted = firmwareManifestVerdict(legal, REVC_DEVICE);
  assert.equal(accepted.ok, true, 'a 26-char version is legal under the shared <=255 cap and must be accepted');
  const v255 = validManifest({ version: `1.0.0-${'a'.repeat(249)}` }); // exactly 255
  assert.equal(
    firmwareManifestVerdict(v255, REVC_DEVICE).ok,
    true,
    'a 255-char version is the shared maximum and must be accepted',
  );
  const v256 = validManifest({ version: `1.0.0-${'a'.repeat(250)}` }); // 256 > cap
  const rejected = firmwareManifestVerdict(v256, REVC_DEVICE);
  assert.equal(rejected.ok, false, 'a 256-char version exceeds the strict cap and must be rejected');
  assert.equal(rejected.code, 'manifest_field', 'over-cap version must fail at the strict mj_str parse, not later');
});

test('T4-FW-06 model gate: a 65-char sha256 is REJECTED by the device, converging with shared', () => {
  const manifest = validManifest();
  manifest.files = [{ ...(manifest.files as Record<string, unknown>[])[0], sha256: 'a'.repeat(65) }];
  assert.equal(
    firmwareManifestVerdict(manifest, REVC_DEVICE).ok,
    false,
    'device model must REJECT a 65-char sha256 after T2-R2 (current model truncates to 64 and accepts — T4-FW-06 open); shared rejects it too',
  );
});

test('T4-FW-02 model gate: an uppercase sha256 is REJECTED by the device, converging with shared', () => {
  const manifest = validManifest();
  manifest.files = [{ ...(manifest.files as Record<string, unknown>[])[0], sha256: 'CD'.repeat(32) }];
  assert.equal(
    firmwareManifestVerdict(manifest, REVC_DEVICE).ok,
    false,
    'device model must REJECT uppercase hex after T2-R2 (current model accepts — T4-FW-02 open); shared rejects it too',
  );
});

test('T4-FW-03 model gate: config_schema bounds converge with the shared 1..65535 rule', () => {
  // min 0: shared requires min >= 1 (corpus M-P12) — device must reject too.
  assert.equal(
    firmwareManifestVerdict(validManifest({ config_schema_min: 0 }), REVC_DEVICE).ok,
    false,
    'device model must REJECT config_schema_min 0 after T2-R2 (current model accepts — T4-FW-03 open); shared rejects it (corpus M-P12)',
  );
  // max 2000: shared ACCEPTS (its cap is 65535); the legacy device cap 1000
  // wrongly refused it. Device must converge.
  assert.equal(
    firmwareManifestVerdict(validManifest({ config_schema_min: 1, config_schema_max: 2000 }), REVC_DEVICE).ok,
    true,
    'device model must ACCEPT config_schema_max 2000 after T2-R2 (current model rejects — T4-FW-03 open); shared accepts (cap 65535)',
  );
  // Boundary: 65535 accepted, 65536 rejected on every layer.
  assert.equal(
    firmwareManifestVerdict(validManifest({ config_schema_min: 1, config_schema_max: 65535 }), REVC_DEVICE).ok,
    true,
    'device model must ACCEPT the 65535 boundary after T2-R2',
  );
  assert.equal(
    firmwareManifestVerdict(validManifest({ config_schema_min: 1, config_schema_max: 65536 }), REVC_DEVICE).ok,
    false,
    'device model must REJECT 65536 (above the shared cap) after T2-R2',
  );
});

test('T4-FW-04 model gate: a non-canonical but well-formed URL is REJECTED by the device, converging with shared', () => {
  const manifest = validManifest();
  manifest.files = [{ ...(manifest.files as Record<string, unknown>[])[0], url: '/firmware/internal/app.bin' }];
  assert.equal(
    firmwareManifestVerdict(manifest, REVC_DEVICE).ok,
    false,
    'device model must REJECT non-canonical URLs after T2-R2 (current model accepts any ASCII path — T4-FW-04 open); shared pins /device/v1/ota/files/<release_id>/app.bin',
  );
});

/* ------------- sanity gates that hold on BOTH sides of the T2-R2 fix ------------- */

test('T4-FW-MODEL sanity: the canonical valid manifest is accepted by the firmware model for its own device', () => {
  assert.equal(firmwareManifestVerdict(validManifest(), REVC_DEVICE).ok, true);
  assert.equal(firmwareManifestVerdict(validManifest({ partition_layout: 'legacy-c3-4m-v1' }), LEGACY_DEVICE).ok, true);
});

test('T4-LAYOUT model: a legacy-sized image passes the legacy device but is refused by the revc device model', () => {
  const manifest = validManifest({ partition_layout: 'legacy-c3-4m-v1' });
  manifest.files = [{ ...(manifest.files as Record<string, unknown>[])[0], size: 0x1f0000 }];
  assert.equal(firmwareManifestVerdict(manifest, LEGACY_DEVICE).ok, true, 'exact legacy slot fill is accepted');
  const revcManifest = validManifest(); // revc layout, oversized below
  revcManifest.files = [{ ...(revcManifest.files as Record<string, unknown>[])[0], size: 0x1f0000 }];
  const verdict = firmwareManifestVerdict(revcManifest, REVC_DEVICE);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'size_exceeds_slot', 'per-layout slot size is enforced on the device (manifest.c:241-243)');
});

test('T4-TS convergence spot-check: the production entry already agrees with shared on the firmware-gap inputs', () => {
  // These inputs are NOT in the corpus; they guard the TS layers against
  // reopening the server/device gaps while T2-R2 is pending. GREEN now by
  // T1-R3 construction (contracts-api.ts routes through the shared contract).
  const live = liveManifestModule();
  // 26-char version: shared allows up to 255 chars -> production accepts.
  live.parseManifest(validManifest({ version: '1.0.0-' + 'a'.repeat(20) }));
  // config_schema_max 2000: shared cap is 65535 -> production accepts.
  live.parseManifest(validManifest({ config_schema_min: 1, config_schema_max: 2000 }));
  // non-canonical URL: shared pins the canonical URL -> production rejects.
  const badUrl = validManifest();
  badUrl.files = [{ ...(badUrl.files as Record<string, unknown>[])[0], url: '/firmware/internal/app.bin' }];
  assert.throws(() => live.parseManifest(badUrl), (err: unknown) => {
    assert.ok(err instanceof Error);
    const ota = err as { statusCode?: number; code?: string };
    assert.equal(ota.statusCode, 422);
    assert.equal(ota.code, 'MANIFEST_INVALID');
    return true;
  }, 'production entry must keep rejecting non-canonical URLs');
});

import * as liveImpl from '../../apps/monitor-server/src/contracts-api.ts';
function liveManifestModule(): typeof liveImpl {
  return liveImpl;
}
