/**
 * T4 M0 cross-layer contract corpus (v2 semantics, contract-alignment-v2 §5).
 *
 * `shared` records the CORRECT verdict — @revc/contracts is the single
 * semantic source of truth and every other layer must converge to it.
 * `live` records the HISTORICAL verdict observed at the initial T4 audit
 * (2026-11-16, contracts-impl.ts mirror era, BEFORE T1-R3). It is kept as
 * evidence only: test files must NOT assert tc.live. After T1-R3 the server
 * validates through the real production entry (apps/monitor-server/src/
 * contracts-api.ts), so:
 *
 * - contract-parity.test.ts asserts BOTH layers now produce the shared verdict
 *   for the agreement cases — a live mismatch is a NEW divergence.
 * - fix-regression.test.ts (formerly known-divergence.test.ts) asserts the
 *   production entry now produces the shared verdict for every case that used
 *   to diverge — a failure means the audited defect (T4 audit id in the case
 *   id) is still open. The historical live value stays in this ledger so the
 *   pre-fix behavior is never overwritten or lost.
 */
import type { CorpusCase } from './layers.ts';
import { validManifest, validActivation, validReport, VALID_ACTIVATION_UUID } from './layers.ts';

const uuidWithVariant0 = '11111111-2222-4333-0444-555555555555'; // variant nibble '0' (RFC 9562 variant is 8/9/a/b)
const uppercaseUuid = VALID_ACTIVATION_UUID.toUpperCase();

function manifestWithFile(overrides: Record<string, unknown> = {}): () => unknown {
  return () => {
    const base = validManifest();
    return { ...base, files: [{ ...(base.files as Record<string, unknown>[])[0], ...overrides }] };
  };
}

/* ---------------- manifest corpus ---------------- */
const manifestAgree: CorpusCase[] = [
  { id: 'M-P01', layer: 'manifest', label: 'valid application manifest (revc-4m-v1)', input: () => validManifest(), shared: 'accept', live: 'accept' },
  { id: 'M-P02', layer: 'manifest', label: 'valid application manifest (legacy-c3-4m-v1)', input: () => validManifest({ partition_layout: 'legacy-c3-4m-v1' }), shared: 'accept', live: 'accept' },
  { id: 'M-P03', layer: 'manifest', label: 'unknown top-level field is rejected by both layers', input: () => validManifest({ note: 'x' }), shared: 'reject', live: 'reject' },
  { id: 'M-P04', layer: 'manifest', label: 'schema_version 2 is rejected by both layers', input: () => validManifest({ schema_version: 2 }), shared: 'reject', live: 'reject' },
  { id: 'M-P05', layer: 'manifest', label: 'artifact_type profile_bundle is rejected by both layers', input: () => validManifest({ artifact_type: 'profile_bundle' }), shared: 'reject', live: 'reject' },
  { id: 'M-P06', layer: 'manifest', label: 'non-SemVer version "1.2" is rejected by both layers', input: () => validManifest({ version: '1.2' }), shared: 'reject', live: 'reject' },
  { id: 'M-P07', layer: 'manifest', label: 'uppercase sha256 is rejected by both layers', input: manifestWithFile({ sha256: 'AB'.repeat(32) }), shared: 'reject', live: 'reject' },
  { id: 'M-P08', layer: 'manifest', label: 'absolute file url is rejected by both layers', input: manifestWithFile({ url: 'https://ota.example.internal/device/v1/ota/files/rel-a-1-0-0/app.bin' }), shared: 'reject', live: 'reject' },
  { id: 'M-P09', layer: 'manifest', label: 'file url of another release is rejected by both layers', input: manifestWithFile({ url: '/device/v1/ota/files/other-rel/app.bin' }), shared: 'reject', live: 'reject' },
  { id: 'M-P10', layer: 'manifest', label: 'two file entries are rejected by both layers', input: () => { const b = validManifest(); const f = (b.files as Record<string, unknown>[])[0]; return { ...b, files: [f, { ...f, path: 'main.bin' }] }; }, shared: 'reject', live: 'reject' },
  { id: 'M-P11', layer: 'manifest', label: 'non-canonical file path is rejected by both layers', input: manifestWithFile({ path: 'main.bin' }), shared: 'reject', live: 'reject' },
  { id: 'M-P12', layer: 'manifest', label: 'config_schema_min 0 is rejected by both layers', input: () => validManifest({ config_schema_min: 0 }), shared: 'reject', live: 'reject' },
  { id: 'M-P13', layer: 'manifest', label: 'file url with query string is rejected by both layers', input: manifestWithFile({ url: '/device/v1/ota/files/rel-a-1-0-0/app.bin?x=1' }), shared: 'reject', live: 'reject' },
  { id: 'M-P14', layer: 'manifest', label: 'uppercase release_id is rejected by both layers', input: () => validManifest({ release_id: 'REL-A' }), shared: 'reject', live: 'reject' },
  { id: 'M-P15', layer: 'manifest', label: 'file size 0 is rejected by both layers', input: manifestWithFile({ size: 0 }), shared: 'reject', live: 'reject' },
];

const manifestDiverge: CorpusCase[] = [
  {
    id: 'M-D01 T4-SRV-01', layer: 'manifest', label: 'release_id "a..b" (design/shared: reject ".."; live mirror accepts)',
    input: () => {
      const m = validManifest({ release_id: 'a..b' });
      return {
        ...m,
        files: [{ ...(m.files as Record<string, unknown>[])[0], url: '/device/v1/ota/files/a..b/app.bin' }],
      };
    },
    shared: 'reject', live: 'accept',
  },
  {
    id: 'M-D02 T4-SRV-02', layer: 'manifest', label: 'chip "esp32c6" (design: M0 chip allowlist is esp32c3 only; live mirror pattern-checks any chip)',
    input: () => validManifest({ chip: 'esp32c6' }), shared: 'reject', live: 'accept',
  },
  {
    id: 'M-D03 T4-SRV-03', layer: 'manifest', label: 'board_id "revc_gw.1" (design/shared: lowercase id without dot/underscore; live mirror allows . _ and 64 chars)',
    input: () => validManifest({ board_id: 'revc_gw.1' }), shared: 'reject', live: 'accept',
  },
  {
    id: 'M-D04 T4-SRV-04', layer: 'manifest', label: 'partition_layout "future-4m-v2" (design: the two frozen layouts are never interchangeable; live mirror accepts any board-id-shaped layout)',
    input: () => validManifest({ partition_layout: 'future-4m-v2' }), shared: 'reject', live: 'accept',
  },
  {
    id: 'M-D05 T4-SRV-05', layer: 'manifest', label: 'revc layout with size 0x200000 > revc slot 0x180000 (shared rejects file_too_large at parse time; live parser accepts, importRelease checks later)',
    input: manifestWithFile({ size: 0x200000 }), shared: 'reject', live: 'accept',
  },
  {
    id: 'M-D06 T4-SRV-06', layer: 'manifest', label: 'config_schema_max 70000 (shared: 1..65535; live: 1..1000000)',
    input: () => validManifest({ config_schema_min: 1, config_schema_max: 70000 }), shared: 'reject', live: 'accept',
  },
];

/* ---------------- activation corpus ---------------- */
const activationAgree: CorpusCase[] = [
  { id: 'A-P01', layer: 'activation', label: 'valid activation (expected_active_version null)', input: () => validActivation(), shared: 'accept', live: 'accept' },
  { id: 'A-P02', layer: 'activation', label: 'valid activation with expected version', input: () => validActivation({ expected_active_version: '0.9.0' }), shared: 'accept', live: 'accept' },
  { id: 'A-P03', layer: 'activation', label: 'non-UUID activation_id is rejected by both layers', input: () => validActivation({ activation_id: 'not-a-uuid' }), shared: 'reject', live: 'reject' },
  { id: 'A-P04', layer: 'activation', label: 'artifact_type profile_bundle is rejected by both layers', input: () => validActivation({ artifact_type: 'profile_bundle' }), shared: 'reject', live: 'reject' },
  { id: 'A-P05', layer: 'activation', label: 'unknown field is rejected by both layers', input: () => validActivation({ actor: 'ci' }), shared: 'reject', live: 'reject' },
  { id: 'A-P06', layer: 'activation', label: 'non-SemVer expected_active_version is rejected by both layers', input: () => validActivation({ expected_active_version: 'banana' }), shared: 'reject', live: 'reject' },
];

const activationDiverge: CorpusCase[] = [
  {
    id: 'A-D01 T4-SRV-13', layer: 'activation', label: 'UPPERCASE activation_id (design/shared: canonical lowercase RFC 9562; live mirror is case-insensitive)',
    input: () => validActivation({ activation_id: uppercaseUuid }), shared: 'reject', live: 'accept',
  },
  {
    id: 'A-D02 T4-SRV-13', layer: 'activation', label: 'activation_id with RFC variant nibble 0 (shared requires variant 8/9/a/b; live mirror skips variant check)',
    input: () => validActivation({ activation_id: uuidWithVariant0 }), shared: 'reject', live: 'accept',
  },
  {
    id: 'A-D03 T4-SRV-14', layer: 'activation', label: 'missing expected_active_version (shared: required field, missing_field; live mirror treats absent as null)',
    input: () => { const a = validActivation(); delete a['expected_active_version']; return a; }, shared: 'reject', live: 'accept',
  },
  {
    id: 'A-D04 T4-SRV-04', layer: 'activation', label: 'compatibility_target partition_layout "future-4m-v2" (shared: frozen two-layout allowlist; live target parse is pattern-only)',
    input: () => validActivation({ compatibility_target: { chip: 'esp32c3', board_id: 'revc-gw-1', partition_layout: 'future-4m-v2' } }), shared: 'reject', live: 'accept',
  },
];

/* ---------------- report corpus ---------------- */
const reportAgree: CorpusCase[] = [
  { id: 'R-P01', layer: 'report', label: 'valid applied report', input: () => validReport(), shared: 'accept', live: 'accept' },
  { id: 'R-P02', layer: 'report', label: 'unknown status "rebooting" is rejected by both layers', input: () => validReport({ status: 'rebooting' }), shared: 'reject', live: 'reject' },
  { id: 'R-P03', layer: 'report', label: 'schema_version 2 is rejected by both layers', input: () => validReport({ schema_version: 2 }), shared: 'reject', live: 'reject' },
  { id: 'R-P04', layer: 'report', label: 'device_id with underscore is rejected by both layers', input: () => validReport({ device_id: 'revc_gw' }), shared: 'reject', live: 'reject' },
  { id: 'R-P05', layer: 'report', label: 'empty attempt_id is rejected by both layers', input: () => validReport({ attempt_id: '' }), shared: 'reject', live: 'reject' },
  { id: 'R-P06', layer: 'report', label: 'negative timestamp_ms is rejected by both layers', input: () => validReport({ timestamp_ms: -1 }), shared: 'reject', live: 'reject' },
  { id: 'R-P07', layer: 'report', label: 'unknown layout in device target strings is irrelevant here; control-chars in detail rejected by shared, live length-only', input: () => validReport({ detail: 'line1\nline2' }), shared: 'accept', live: 'accept' },
];

const reportDiverge: CorpusCase[] = [
  {
    id: 'R-D01 T4-SRV-07', layer: 'report', label: 'unknown report field "rssi_dbm" (design 6.2: unknown OPTIONAL fields are ignored; live mirror rejects -> breaks forward compatibility)',
    input: () => validReport({ rssi_dbm: -70 }), shared: 'accept', live: 'reject',
  },
  {
    id: 'R-D02 T4-SRV-08', layer: 'report', label: 'firmware-generated attempt_id "0123456789abcdef-001" (ota_state.c:125 "%.16s-%03u"; shared accepts, live mirror demands a UUID -> firmware cannot report)',
    input: () => validReport({ attempt_id: '0123456789abcdef-001' }), shared: 'accept', live: 'reject',
  },
  {
    id: 'R-D03 T4-SRV-09', layer: 'report', label: 'running_slot "foo" (shared: must be ota_0|ota_1; live: any [a-z0-9_]{1,16})',
    input: () => validReport({ running_slot: 'foo' }), shared: 'reject', live: 'accept',
  },
  {
    id: 'R-D04 T4-SRV-09', layer: 'report', label: 'missing boot_id (shared: required 16 lowercase hex; live: optional/nullable)',
    input: () => { const r = validReport(); delete r['boot_id']; return r; }, shared: 'reject', live: 'accept',
  },
  {
    id: 'R-D05 T4-SRV-10', layer: 'report', label: 'code "A"*65 (shared: SCREAMING_SNAKE <= 64; live: <=128, no charset rule)',
    input: () => validReport({ code: 'A'.repeat(65) }), shared: 'reject', live: 'accept',
  },
  {
    id: 'R-D06 T4-SRV-11', layer: 'report', label: 'detail of 600 chars (shared: <=1024; live: <=512)',
    input: () => validReport({ detail: 'x'.repeat(600) }), shared: 'accept', live: 'reject',
  },
  {
    id: 'R-D07 T4-SRV-12', layer: 'report', label: 'status failed without code (live adds a required-code rule absent from the shared contract)',
    input: () => validReport({ status: 'failed', code: null }), shared: 'accept', live: 'reject',
  },
];

export const AGREEMENT_CASES: CorpusCase[] = [...manifestAgree, ...activationAgree, ...reportAgree];
export const DIVERGENCE_CASES: CorpusCase[] = [...manifestDiverge, ...activationDiverge, ...reportDiverge];
export const ALL_CASES: CorpusCase[] = [...AGREEMENT_CASES, ...DIVERGENCE_CASES];
