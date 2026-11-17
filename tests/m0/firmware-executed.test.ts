/**
 * T4 executed-firmware vs model cross-check (v2 correct-contract semantics).
 *
 * tests/m0/support/firmware-executed.txt is the captured output of an ACTUAL
 * execution of tests/m0/support/firmware_probe.c — the REAL firmware C
 * (manifest.c/semver.c/mini_json.c/rpc_frame.c) compiled on this host with
 * portable Zig cc 0.17.1 on 2026-11-16 (compile output written to the OS temp
 * dir, never into the repo). This test replays every probe case through the
 * TypeScript firmware model (support/layers.ts) and requires the model to
 * agree with the executed C verdict for every case, so the model cannot drift
 * from the C behavior.
 *
 * HASH GATE (T4-EXEC-0): the fixture carries the SHA-256 of every compiled
 * source in its header. If the firmware C changes, the fixture is STALE and
 * this test fails with an explicit "stale fixture" message instead of
 * silently comparing against old verdicts. Regenerate with:
 *   powershell -File tests/m0/support/run-firmware-probe.ps1
 * (plain PowerShell — no ExecutionPolicy bypass; CC discovery: -Zig, then
 * $env:HOST_CC, then PATH zig->gcc->clang->cc).
 *
 * CORRECT-CONTRACT EXPECTATIONS (contract-alignment-v2): T4-EXEC-3/T4-EXEC-4
 * assert the device behavior the frozen shared contract requires. They are
 * intentionally RED while the audited firmware defects (T4-FW-01..06,
 * T4-RPC-01) are still in the tree — a red assertion names the open audit id
 * and must never be weakened to make the suite green.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  firmwareManifestVerdict,
  fwCompareSemVer,
  fwParseSemVerCore,
  LEGACY_DEVICE,
  REVC_DEVICE,
  validManifest,
  type FirmwareDeviceInfo,
} from './support/layers.ts';

interface ExecutedLine {
  id: string;
  parse: string;
  validate: string | null;
  newer: number | null;
  storedVersion: string | null;
}

const FIXTURE_URL = new URL('./support/firmware-executed.txt', import.meta.url);
const FIXTURE_PATH = fileURLToPath(FIXTURE_URL);

/** Sources compiled into the probe; the fixture header must list every one. */
const SOURCE_FILES: Array<{ name: string; url: URL }> = [
  { name: 'firmware_probe.c', url: new URL('./support/firmware_probe.c', import.meta.url) },
  ...['manifest.c', 'manifest.h', 'semver.c', 'semver.h', 'mini_json.c', 'mini_json.h', 'rpc_frame.c', 'rpc_frame.h', 'crc32.c', 'crc32.h'].map(
    (name) => ({ name, url: new URL(`../../firmware/c3/main/${name}`, import.meta.url) }),
  ),
];

function sha256Of(url: URL): string {
  return crypto.createHash('sha256').update(fs.readFileSync(fileURLToPath(url))).digest('hex');
}

/** Parse the fixture header (hashes + toolchain metadata). */
function loadHeader(text: string): { hashes: Map<string, string>; meta: Map<string, string> } {
  const hashes = new Map<string, string>();
  const meta = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('# ')) continue;
    const body = line.slice(2);
    const sep = body.indexOf(': ');
    if (sep === -1) continue;
    const key = body.slice(0, sep);
    const value = body.slice(sep + 2);
    if (key === 'source_sha256') {
      const eq = value.indexOf('=');
      if (eq === -1) continue;
      hashes.set(value.slice(0, eq).trim(), value.slice(eq + 1).trim().toLowerCase());
    } else {
      meta.set(key, value.trim());
    }
  }
  return { hashes, meta };
}

function loadExecuted(): Map<string, ExecutedLine> {
  const text = fs.readFileSync(FIXTURE_PATH, 'utf8');
  const map = new Map<string, ExecutedLine>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('CASE ')) continue;
    if (!line.includes('parse=')) continue; // the RPC probe line is asserted separately (T4-EXEC-4)
    const id = /^CASE (\S+)/.exec(line)![1];
    const parse = /parse=(\S+)/.exec(line)?.[1] ?? null;
    const validate = / validate=(\S+)/.exec(line)?.[1] ?? null;
    const newerRaw = / newer=(\d)/.exec(line)?.[1];
    const storedVersion = / stored_version=(\S+)/.exec(line)?.[1] ?? null;
    if (parse === null) throw new Error(`unparseable fixture line: ${line}`);
    map.set(id, { id, parse, validate, newer: newerRaw === undefined ? null : Number(newerRaw), storedVersion });
  }
  assert.equal(map.get('FW-RPC-NULL-PAYLOAD'), undefined, 'RPC line handled separately below');
  return map;
}

interface ReplayCase {
  id: string;
  device: FirmwareDeviceInfo;
  manifest: Record<string, unknown>;
  running: string | null;
}

const UPPER_SHA = 'AB'.repeat(32);
const SHA_65 = 'a'.repeat(65);
const LOWER_SHA = 'ab'.repeat(32);

function manifest(overrides: Record<string, unknown>, fileOverrides: Record<string, unknown> = {}): Record<string, unknown> {
  const releaseId = 'rel-a-1-0-0';
  return validManifest({
    release_id: releaseId,
    version: '1.1.0',
    config_schema_min: 1,
    config_schema_max: 1,
    files: [
      {
        path: 'app.bin',
        size: 1024,
        sha256: LOWER_SHA,
        url: `/device/v1/ota/files/${releaseId}/app.bin`,
        ...fileOverrides,
      },
    ],
    ...overrides,
  });
}

/** Same manifest WITHOUT the optional min_bootstrap_version key (manifest.c:149-158). */
function manifestWithoutBootstrap(): Record<string, unknown> {
  const m = manifest({});
  delete m['min_bootstrap_version'];
  return m;
}

const REPLAY: ReplayCase[] = [
  { id: 'FW-BASE-REVC', device: REVC_DEVICE, manifest: manifest({}), running: '1.0.0' },
  { id: 'FW-BASE-LEGACY', device: LEGACY_DEVICE, manifest: manifest({}), running: '1.0.0' },
  { id: 'FW-SLOT-EXACT-REVC', device: REVC_DEVICE, manifest: manifest({}, { size: 0x180000 }), running: '1.0.0' },
  { id: 'FW-SLOT-PLUS-ONE-REVC', device: REVC_DEVICE, manifest: manifest({}, { size: 0x180001 }), running: '1.0.0' },
  { id: 'FW-SLOT-PLUS-ONE-ON-LEGACY', device: LEGACY_DEVICE, manifest: manifest({}, { size: 0x180001 }), running: '1.0.0' },
  {
    id: 'FW-SLOT-EXACT-LEGACY',
    device: LEGACY_DEVICE,
    manifest: manifest({ partition_layout: 'legacy-c3-4m-v1' }, { size: 0x1f0000 }),
    running: '1.0.0',
  },
  {
    id: 'FW-SLOT-PLUS-ONE-LEGACY',
    device: LEGACY_DEVICE,
    manifest: manifest({ partition_layout: 'legacy-c3-4m-v1' }, { size: 0x1f0001 }),
    running: '1.0.0',
  },
  { id: 'FW-CHIP-ESP32C6', device: REVC_DEVICE, manifest: manifest({ chip: 'esp32c6' }), running: '1.0.0' },
  { id: 'FW-BOARD-DOT', device: REVC_DEVICE, manifest: manifest({ board_id: 'revc_gw.1' }), running: '1.0.0' },
  { id: 'FW-LAYOUT-UNKNOWN-FUTURE', device: REVC_DEVICE, manifest: manifest({ partition_layout: 'future-4m-v2' }), running: '1.0.0' },
  { id: 'FW-SEMVER-WRAP-2P32', device: REVC_DEVICE, manifest: manifest({ version: '4294967296.0.0' }), running: '1.0.0' },
  { id: 'FW-SEMVER-WRAP-VS-ZERO', device: REVC_DEVICE, manifest: manifest({ version: '4294967296.0.0' }), running: '0.0.0' },
  { id: 'FW-SEMVER-2P31', device: REVC_DEVICE, manifest: manifest({ version: '2147483648.0.0' }), running: '1.0.0' },
  {
    id: 'FW-VERSION-27CHARS',
    device: REVC_DEVICE,
    manifest: manifest({ version: '1.1.0-abcdefghijklmnopqrstuv' }),
    running: '1.0.0',
  },
  { id: 'FW-SHA-UPPERCASE', device: REVC_DEVICE, manifest: manifest({}, { sha256: UPPER_SHA }), running: '1.0.0' },
  { id: 'FW-SHA-65CHARS', device: REVC_DEVICE, manifest: manifest({}, { sha256: SHA_65 }), running: '1.0.0' },
  { id: 'FW-CONFIG-MIN-0', device: REVC_DEVICE, manifest: manifest({ config_schema_min: 0 }), running: '1.0.0' },
  { id: 'FW-CONFIG-MAX-2000', device: REVC_DEVICE, manifest: manifest({ config_schema_max: 2000 }), running: '1.0.0' },
  { id: 'FW-CONFIG-GAP', device: REVC_DEVICE, manifest: manifest({ config_schema_min: 2, config_schema_max: 2 }), running: '1.0.0' },
  {
    id: 'FW-URL-NON-CANONICAL',
    device: REVC_DEVICE,
    manifest: manifest({}, { url: '/some/other/path/app.bin' }),
    running: '1.0.0',
  },
  { id: 'FW-PROFILE-BUNDLE', device: REVC_DEVICE, manifest: manifest({ artifact_type: 'profile_bundle' }), running: null },
  {
    id: 'FW-TWO-FILES',
    device: REVC_DEVICE,
    manifest: manifest({
      files: [
        { path: 'app.bin', size: 1024, sha256: LOWER_SHA, url: '/device/v1/ota/files/rel-a-1-0-0/app.bin' },
        { path: 'x.bin', size: 16, sha256: LOWER_SHA, url: '/device/v1/ota/files/rel-a-1-0-0/x.bin' },
      ],
    }),
    running: null,
  },
  { id: 'FW-PATH-NOT-APP-BIN', device: REVC_DEVICE, manifest: manifest({}, { path: 'other.bin' }), running: null },
  {
    id: 'FW-BOOTSTRAP-OK',
    device: { ...REVC_DEVICE, bootstrap_version: '0.0.1' },
    manifest: manifest({}),
    running: '1.0.0',
  },
  { id: 'FW-SCHEMA-0', device: REVC_DEVICE, manifest: manifest({ schema_version: 0 }), running: '1.0.0' },
  { id: 'FW-SCHEMA-2', device: REVC_DEVICE, manifest: manifest({ schema_version: 2 }), running: '1.0.0' },
  {
    id: 'FW-BOOTSTRAP-ABSENT',
    device: REVC_DEVICE,
    manifest: manifestWithoutBootstrap(),
    running: '1.0.0',
  },
  { id: 'FW-SEMVER-MAX-INT', device: REVC_DEVICE, manifest: manifest({ version: '2147483647.0.0' }), running: '1.0.0' },
  {
    id: 'FW-CONFIG-MAX-65535',
    device: REVC_DEVICE,
    manifest: manifest({ config_schema_min: 1, config_schema_max: 65535 }),
    running: '1.0.0',
  },
  {
    id: 'FW-CONFIG-MAX-65536',
    device: REVC_DEVICE,
    manifest: manifest({ config_schema_min: 1, config_schema_max: 65536 }),
    running: '1.0.0',
  },
  {
    id: 'FW-VERSION-255CHARS',
    device: REVC_DEVICE,
    manifest: manifest({ version: `1.0.0-${'a'.repeat(249)}` }),
    running: '1.0.0',
  },
  {
    id: 'FW-VERSION-256CHARS',
    device: REVC_DEVICE,
    manifest: manifest({ version: `1.0.0-${'a'.repeat(250)}` }),
    running: '1.0.0',
  },
];

test('T4-EXEC-0 (hash gate): the executed fixture matches the current firmware sources', () => {
  const text = fs.readFileSync(FIXTURE_PATH, 'utf8');
  const { hashes, meta } = loadHeader(text);
  assert.equal(
    hashes.size,
    SOURCE_FILES.length,
    'fixture header must pin one SHA-256 per compiled source (regenerate: powershell -File tests/m0/support/run-firmware-probe.ps1)',
  );
  for (const src of SOURCE_FILES) {
    const recorded = hashes.get(src.name);
    assert.ok(
      recorded !== undefined,
      `fixture header has no hash for ${src.name} — stale fixture, re-run tests/m0/support/run-firmware-probe.ps1`,
    );
    const current = sha256Of(src.url);
    assert.equal(
      recorded,
      current,
      `stale fixture: ${src.name} changed on disk (fixture ${recorded} vs current ${current}) — re-run tests/m0/support/run-firmware-probe.ps1`,
    );
  }
  assert.equal(meta.get('compile_exit'), '0', 'fixture must record a successful compile');
  assert.equal(meta.get('run_exit'), '0', 'fixture must record a successful probe run');
  assert.ok(meta.get('generated_utc'), 'fixture must record its generation timestamp');
  assert.ok(meta.get('cc_version'), 'fixture must record the host compiler version');
});

test('T4-EXEC-1: the executed-C fixture and the replay table cover exactly the same cases', () => {
  const executed = loadExecuted();
  const executedIds = [...executed.keys()].sort();
  const replayIds = REPLAY.map((c) => c.id).sort();
  assert.deepEqual(replayIds, executedIds, 'every executed case must be replayed and vice versa');
});

test('T4-EXEC-2: the TypeScript firmware model agrees with executed C on every case', () => {
  const executed = loadExecuted();
  for (const replay of REPLAY) {
    const expected = executed.get(replay.id);
    assert.ok(expected !== undefined, `${replay.id} present in fixture`);
    const model = firmwareManifestVerdict(replay.manifest, replay.device);
    // The executed fixture distinguishes parse vs validate errors; the model
    // returns the single terminal error name. Both must agree.
    const executedFinal = expected.parse !== 'ok' ? expected.parse : expected.validate;
    assert.equal(
      model.code,
      executedFinal,
      `${replay.id}: model "${model.code}" must equal executed C "${executedFinal}"`,
    );
    if (expected.newer !== null) {
      assert.equal(model.ok, true, `${replay.id}: model must accept where C accepted`);
      // manifest_is_newer model: strictly newer than running. Post-T2-R2 the
      // C stores the version EXACTLY (strict mj_str, 255-char cap), so the
      // comparison uses the full version — the old 23-char truncation is gone.
      const version = typeof replay.manifest['version'] === 'string' ? replay.manifest['version'] : '';
      const newer = replay.running === null || replay.running === '' ? 1 : fwCompareSemVer(version, replay.running) > 0 ? 1 : 0;
      assert.equal(newer, expected.newer, `${replay.id}: model newer=${newer} must equal executed newer=${expected.newer}`);
    }
  }
});

test('T4-EXEC-3 fix gate (correct-contract): executed C keeps strict shared field limits and preserves legal values', () => {
  const executed = loadExecuted();
  // Correct contract (contract-alignment-v2): the device must fail loud, never
  // silently truncate. The shared contract allows a 255-char version and a
  // 64-char lowercase sha256 only. Post-T2-R2 (re-probe 2026-11-16) the strict
  // C stores legal over-23-char versions EXACTLY and rejects over-cap inputs.
  const v27 = executed.get('FW-VERSION-27CHARS')!;
  assert.equal(
    v27.parse,
    'ok',
    'a 27-char version is legal under the shared <=255 cap and must be accepted (T4-FW-05 fixed by T2-R2)',
  );
  assert.ok(
    typeof v27.storedVersion === 'string' &&
      v27.storedVersion.length > 23 &&
      v27.storedVersion.startsWith('1.1.0-'),
    `the over-23-char version must be stored EXACTLY, never truncated to 23 chars (got ${JSON.stringify(v27.storedVersion)}) — T4-FW-05`,
  );
  const v255 = executed.get('FW-VERSION-255CHARS')!;
  assert.equal(
    v255.parse,
    'ok',
    'a 255-char version is the shared maximum and must be accepted',
  );
  assert.ok(
    typeof v255.storedVersion === 'string' &&
      v255.storedVersion.length === 255 &&
      v255.storedVersion.startsWith('1.0.0-'),
    `the 255-char version must be stored EXACTLY, all 255 chars (got ${v255.storedVersion?.length ?? 'null'})`,
  );
  assert.equal(v255.newer, 0, '1.0.0-pre… (prerelease) must not be newer than running 1.0.0');
  const v256 = executed.get('FW-VERSION-256CHARS')!;
  assert.equal(
    v256.parse,
    'manifest_field',
    'a 256-char version exceeds the strict mj_str cap and must be REJECTED (T4-FW-05), not truncated',
  );
  assert.equal(
    v256.storedVersion,
    null,
    'no version may be stored for a rejected manifest (T4-FW-05)',
  );
  const sha65 = executed.get('FW-SHA-65CHARS')!;
  assert.equal(
    sha65.parse,
    'sha256_format',
    'a 65-char sha256 must be REJECTED at parse time (strict length), never truncated — T4-FW-06 must not reopen',
  );
  assert.equal(
    executed.get('FW-SHA-UPPERCASE')!.parse,
    'sha256_format',
    'an uppercase sha256 must be REJECTED (shared contract requires lowercase hex) — T4-FW-02 must not reopen',
  );
  // 2^32 must not wrap to 0.0.0 either (shared caps each component at 2^31-1).
  assert.equal(
    executed.get('FW-SEMVER-WRAP-2P32')!.parse,
    'manifest_version',
    'a 2^32 semver component must be REJECTED (strict 2^31-1 cap), not wrapped modulo 2^32 — T4-FW-01 must not reopen',
  );
  // The boundary that must STAY accepted: 2^31-1.
  assert.equal(
    executed.get('FW-SEMVER-MAX-INT')!.parse,
    'ok',
    '2147483647.0.0 is the largest accepted component (shared MAX_NUMERIC_COMPONENT) and must stay accepted',
  );
  // And the model must follow the same rule.
  assert.equal(
    fwParseSemVerCore('4294967296.0.0'),
    null,
    'the firmware model must REJECT 2^32 components (T4-FW-01 model gate; re-transcribed from the fixed T2-R2 C)',
  );
});

test('T4-EXEC-4 fix gate (correct-contract): executed C must fail the rpc_frame NULL-payload encode', () => {
  const text = fs.readFileSync(FIXTURE_PATH, 'utf8');
  const line = text.split(/\r?\n/).find((l) => l.startsWith('CASE FW-RPC-NULL-PAYLOAD'));
  assert.ok(line !== undefined, 'fixture must contain the RPC probe line');
  // rpc_frame.c:54 skips the memcpy when payload==NULL, yet :59 CRCs
  // 1+1+4+payload_len bytes, so the emitted frame carries stale buffer bytes
  // with a self-consistent CRC and returns success. The correct behavior is an
  // explicit encode error.
  const rc = /rc=(-?\d+)/.exec(line)?.[1];
  assert.ok(rc !== undefined, `RPC probe line must report an rc: ${line}`);
  assert.notEqual(
    rc,
    '0',
    'rpc_frame_encode(payload=NULL, payload_len>0) must return an explicit error, not succeed — audited defect T4-RPC-01 is still open',
  );
});
