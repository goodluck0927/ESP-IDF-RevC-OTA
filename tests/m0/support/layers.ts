/**
 * T4 M0 cross-layer audit harness (task task_8a2a41cf9fca, requirement M0-CONTINUE-20261116-v1).
 *
 * Three audited layers (updated 2026-11-16 after T1-R3 delivery):
 *   1. `shared`   — @revc/contracts (packages/contracts), the frozen design-reference validators
 *                   and the single semantic source of truth: every other layer must converge to
 *                   the shared verdict (contract-alignment-v2 §5).
 *   2. `live`     — apps/monitor-server/src/contracts-api.ts, the REAL production validation
 *                   entry imported by the server routes (T1-R3; audit finding T4-INT-01 is
 *                   resolved at the wiring level and the old contracts-impl.ts mirror was
 *                   DELETED by the owner — never restore it). Imported here READ-ONLY.
 *   3. `firmware` — a source-derived MODEL of firmware/c3/main/manifest.c +
 *                   semver.c + mini_json.c rules.
 *
 * FIRMWARE EVIDENCE STATUS (updated 2026-11-16, R2 re-probe): the firmware
 * layer below was cross-validated against the REAL firmware C, compiled and
 * executed on this host with portable Zig cc 0.17.1 (T2's pinned toolchain,
 * output written to the OS temp dir — never into the repo). After T2-R2
 * settled (dispatch ctx_4446bba91232) the C implements the strict shared
 * semantics: mj_str rejects over-long strings (no truncation), is_hex64 is
 * lowercase-only, semver components cap at 2^31-1 with a 255-char total
 * limit, config_schema is 1..65535, and the artifact URL must be exactly
 * canonical. The model below is re-transcribed from that fixed C and the
 * fixture was regenerated in the same snapshot. Executed-C verdicts for every
 * firmware corpus case are recorded in tests/m0/support/firmware-executed.txt
 * and asserted by tests/m0/firmware-executed.test.ts, so the model
 * cannot drift from the C behavior without a failing test. The model exists so
 * `node --import tsx --test "tests/m0/*.test.ts"` stays toolchain-independent;
 * it is backed by executed C, but the suite itself does not invoke a compiler.
 */
import {
  parseApplicationManifest as sharedParseManifest,
  parseActivationRequest as sharedParseActivation,
  parseOtaReport as sharedParseReport,
} from '@revc/contracts';
import {
  parseManifest as liveParseManifest,
  parseActivation as liveParseActivation,
  parseReport as liveParseReport,
} from '../../../apps/monitor-server/src/contracts-api.ts';

export type Layer = 'shared' | 'live' | 'firmware';
export type Verdict = 'accept' | 'reject';

export interface CaseExpectation {
  shared: Verdict;
  live: Verdict;
}

export interface CorpusCase extends CaseExpectation {
  /** Stable audit id; divergence ids are cited verbatim in the T4 evidence report. */
  id: string;
  layer: 'manifest' | 'activation' | 'report';
  label: string;
  input: () => unknown;
}

export interface ProbeResult {
  ok: boolean;
  code: string;
}

function errorCode(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return err instanceof Error ? err.name : 'unknown';
}

export function probeSharedManifest(input: unknown): ProbeResult {
  try {
    sharedParseManifest(input);
    return { ok: true, code: 'ok' };
  } catch (err) {
    return { ok: false, code: errorCode(err) };
  }
}

export function probeLiveManifest(input: unknown): ProbeResult {
  try {
    liveParseManifest(input);
    return { ok: true, code: 'ok' };
  } catch (err) {
    return { ok: false, code: errorCode(err) };
  }
}

export function probeSharedActivation(input: unknown): ProbeResult {
  try {
    sharedParseActivation(input);
    return { ok: true, code: 'ok' };
  } catch (err) {
    return { ok: false, code: errorCode(err) };
  }
}

export function probeLiveActivation(input: unknown): ProbeResult {
  try {
    liveParseActivation(input);
    return { ok: true, code: 'ok' };
  } catch (err) {
    return { ok: false, code: errorCode(err) };
  }
}

export function probeSharedReport(input: unknown): ProbeResult {
  try {
    sharedParseReport(input);
    return { ok: true, code: 'ok' };
  } catch (err) {
    return { ok: false, code: errorCode(err) };
  }
}

export function probeLiveReport(input: unknown): ProbeResult {
  try {
    liveParseReport(input);
    return { ok: true, code: 'ok' };
  } catch (err) {
    return { ok: false, code: errorCode(err) };
  }
}

/* ------------------------------------------------------------------ */
/* Synthetic inputs                                                    */
/* ------------------------------------------------------------------ */

export const VALID_SHA256 = 'ab'.repeat(32);

export function validManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const releaseId = 'rel-a-1-0-0';
  return {
    schema_version: 1,
    release_id: releaseId,
    artifact_type: 'application',
    version: '1.0.0',
    chip: 'esp32c3',
    board_id: 'revc-gw-1',
    partition_layout: 'revc-4m-v1',
    config_schema_min: 1,
    config_schema_max: 1,
    min_bootstrap_version: '0.0.0',
    files: [
      {
        path: 'app.bin',
        size: 1024,
        sha256: VALID_SHA256,
        url: `/device/v1/ota/files/${releaseId}/app.bin`,
      },
    ],
    ...overrides,
  };
}

export const VALID_ACTIVATION_UUID = '3f2b8c64-9a41-4c5e-8d2f-7b6a1e0c9d33';

export function validActivation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    activation_id: VALID_ACTIVATION_UUID,
    expected_active_version: null,
    compatibility_target: {
      chip: 'esp32c3',
      board_id: 'revc-gw-1',
      partition_layout: 'revc-4m-v1',
    },
    artifact_type: 'application',
    ...overrides,
  };
}

export function validReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    attempt_id: VALID_ACTIVATION_UUID,
    device_id: 'revc-gw-1',
    release_id: 'rel-a-1-0-0',
    artifact_type: 'application',
    version: '1.0.0',
    status: 'applied',
    code: null,
    detail: null,
    running_slot: 'ota_0',
    target_slot: 'ota_1',
    old_version: null,
    boot_id: '0123456789abcdef',
    timestamp_ms: 1_700_000_000_000,
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* SOURCE-DERIVED FIRMWARE MODEL — firmware/c3/main/{semver,manifest,
 * mini_json}.c. Validated against the executed C host suite (Zig cc
 * 0.17.1, 2026-11-16); see tests/m0/support/firmware-executed.json.    */
/* ------------------------------------------------------------------ */

/**
 * Firmware limits, transcribed from firmware/c3/main/manifest.h after T2-R2.
 * R2 SEMANTICS (executed C 2026-11-16 re-probe): mj_str (mini_json.c:577-584)
 * is STRICT — a string longer than cap-1 fails the parse and the value is
 * never mutated (audit ids T4-FW-05/T4-FW-06 are FIXED). The version buffer is
 * 256 bytes (255 content chars = the shared semver max), sha256 must be
 * exactly 64 lowercase hex chars, config_schema follows the shared 1..65535
 * rule, and each semver component caps at 2^31-1 with a 255-char total limit.
 */
export const FW_LIMITS = {
  maxFiles: 2,
  pathMax: 48,
  urlMax: 160,
  sha256HexLen: 64,
  /** manifest.h:30 buffer bytes; content limit = shared semver max 255. STRICT. */
  versionMax: 256,
  versionContentMax: 255,
  releaseMax: 48,
  idMax: 32,
  artifactTypeMax: 24,
  /** parse-time constant used by manifest.c:188-190 (legacy slot, hard-coded). */
  parseTimeMaxFileBytes: 0x1f0000,
  /** shared rule 1..65535 (old cap 1000 removed by T2-R2). */
  configSchemaMin: 1,
  configSchemaMax: 65535,
  /** semver.c caps each component at 2^31-1 and the total length at 255 (T2-R2). */
  semverMaxComponent: 2147483647,
  semverMaxTotalLen: 255,
} as const;

export interface FirmwareDeviceInfo {
  chip: string;
  board_id: string;
  partition_layout: string;
  slot_size: number;
  config_schema: number;
  bootstrap_version: string;
}

export const LEGACY_DEVICE: FirmwareDeviceInfo = {
  chip: 'esp32c3',
  board_id: 'revc-gw-1',
  partition_layout: 'legacy-c3-4m-v1',
  slot_size: 0x1f0000,
  config_schema: 1,
  bootstrap_version: '0.0.0',
};

export const REVC_DEVICE: FirmwareDeviceInfo = {
  chip: 'esp32c3',
  board_id: 'revc-gw-1',
  partition_layout: 'revc-4m-v1',
  slot_size: 0x180000,
  config_schema: 1,
  bootstrap_version: '0.0.0',
};

/**
 * Model of fw_semver_parse (firmware/c3/main/semver.c after T2-R2).
 * parse_uint still allows 1..10 digits with no leading zeros, but each
 * component is now CAPPED at 2^31-1 (shared MAX_NUMERIC_COMPONENT) — values
 * above the cap are REJECTED, not wrapped (the old 32-bit wraparound is gone).
 * The total version length is capped at 255 chars (shared semver max).
 * Prerelease identifiers follow SemVer 2.0.0 (non-empty [0-9A-Za-z-], numeric
 * ones without leading zeros); build metadata is validated but ignored.
 */
export interface FwSemVer {
  major: number;
  minor: number;
  patch: number;
  pre: string | null;
}

export function fwParseSemVerCore(s: string): FwSemVer | null {
  if (s.length === 0 || s.length > FW_LIMITS.semverMaxTotalLen) return null;
  const m = /^(\d{1,10})\.(\d{1,10})\.(\d{1,10})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z.-]+))?$/.exec(s);
  if (!m) return null;
  const parse = (digits: string): number => {
    if (digits.length > 1 && digits[0] === '0') return NaN; // no leading zeros
    let v = 0;
    for (const ch of digits) v = v * 10 + (ch.charCodeAt(0) - 48); // <=10 digits: exact in doubles
    return v > FW_LIMITS.semverMaxComponent ? NaN : v; // strict 2^31-1 cap (T2-R2), no wrap
  };
  const major = parse(m[1]);
  const minor = parse(m[2]);
  const patch = parse(m[3]);
  if (Number.isNaN(major) || Number.isNaN(minor) || Number.isNaN(patch)) return null;
  // Numeric prerelease identifiers must not have leading zeros (semver.c:47-49).
  if (m[4] !== undefined) {
    for (const ident of m[4].split('.')) {
      if (/^\d+$/.test(ident) && ident.length > 1 && ident[0] === '0') return null;
    }
  }
  return { major, minor, patch, pre: m[4] ?? null };
}

/** Model of fw_semver_compare (semver.c:177-227): -1|0|1, and 2.0.0 semantics. */
export function fwCompareSemVer(a: string, b: string): number {
  const va = fwParseSemVerCore(a);
  const vb = fwParseSemVerCore(b);
  if (va === null || vb === null) return -2;
  if (va.major !== vb.major) return va.major < vb.major ? -1 : 1;
  if (va.minor !== vb.minor) return va.minor < vb.minor ? -1 : 1;
  if (va.patch !== vb.patch) return va.patch < vb.patch ? -1 : 1;
  if (va.pre === null && vb.pre === null) return 0;
  if (va.pre === null) return 1; // release > prerelease
  if (vb.pre === null) return -1;
  const ia = va.pre.split('.');
  const ib = vb.pre.split('.');
  for (let i = 0; i < Math.min(ia.length, ib.length); i++) {
    const na = /^\d+$/.test(ia[i]);
    const nb = /^\d+$/.test(ib[i]);
    if (na && nb) {
      if (ia[i].length !== ib[i].length) return ia[i].length < ib[i].length ? -1 : 1;
      const c = ia[i] < ib[i] ? -1 : ia[i] > ib[i] ? 1 : 0;
      if (c !== 0) return c;
    } else if (na) return -1; // numeric < alphanumeric
    else if (nb) return 1;
    else {
      const c = ia[i] < ib[i] ? -1 : ia[i] > ib[i] ? 1 : 0;
      if (c !== 0) return c;
    }
  }
  return ia.length < ib.length ? -1 : ia.length > ib.length ? 1 : 0;
}

/** Model of is_hex64 (firmware/c3/main/manifest.c after T2-R2): lowercase only. */
function fwIsHex64(s: string): boolean {
  return s.length === FW_LIMITS.sha256HexLen && /^[0-9a-f]{64}$/.test(s);
}

/**
 * Model of the canonical URL rule (firmware/c3/main/manifest.c url_is_canonical,
 * T2-R2): the URL must equal /device/v1/ota/files/<release_id>/app.bin exactly,
 * same as the shared contract (v2 §2); the old charset-only check is gone.
 */
function fwIsCanonicalUrl(url: string, releaseId: string): boolean {
  return url === `/device/v1/ota/files/${releaseId}/app.bin`;
}

/**
 * Model of manifest_parse (manifest.c) followed by manifest_validate
 * (manifest.c) against a device info, with the STRICT post-T2-R2 mj_str
 * semantics (mini_json.c:577-584): over-long or missing/wrong-typed strings
 * fail the parse and the value is never mutated. Error codes are the real
 * manifest_err_name() strings. Re-validated against the executed C fixture
 * regenerated 2026-11-16 in the same source snapshot.
 */
export function firmwareManifestVerdict(input: unknown, dev: FirmwareDeviceInfo): ProbeResult {
  const reject = (code: string): ProbeResult => ({ ok: false, code });
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return reject('manifest_field');
  const m = input as Record<string, unknown>;
  if (m['schema_version'] !== 1) return reject('schema_version');

  // Strict mj_str (T2-R2): over-long/missing/mistyped => parse failure.
  const strictStr = (key: string, cap: number): string | null => {
    const v = m[key];
    if (typeof v !== 'string') return null;
    if (v.length > cap - 1) return null; // buffer cap includes NUL; STRICT, no truncation
    return v;
  };

  const releaseId = strictStr('release_id', FW_LIMITS.releaseMax);
  if (releaseId === null || releaseId.length === 0) return reject('manifest_field');

  const artifactType = strictStr('artifact_type', FW_LIMITS.artifactTypeMax);
  if (artifactType === null) return reject('manifest_field');
  if (artifactType === 'profile_bundle') return reject('profile_bundle_unsupported');
  if (artifactType !== 'application') return reject('artifact_type');

  const version = strictStr('version', FW_LIMITS.versionMax);
  if (version === null) return reject('manifest_field'); // over 255 chars: strict mj failure
  if (fwParseSemVerCore(version) === null) return reject('manifest_version');

  const chip = strictStr('chip', FW_LIMITS.idMax);
  const boardId = strictStr('board_id', FW_LIMITS.idMax);
  const layout = strictStr('partition_layout', FW_LIMITS.idMax);
  if (chip === null || boardId === null || layout === null) return reject('manifest_field');
  if (chip.length === 0 || boardId.length === 0 || layout.length === 0) return reject('manifest_field');

  const min = m['config_schema_min'];
  const max = m['config_schema_max'];
  if (
    typeof min !== 'number' ||
    typeof max !== 'number' ||
    !Number.isInteger(min) ||
    !Number.isInteger(max) ||
    min < FW_LIMITS.configSchemaMin || // shared rule min >= 1 (executed C: min 0 => manifest_range)
    max < min ||
    max > FW_LIMITS.configSchemaMax
  ) {
    return reject('manifest_range');
  }

  // min_bootstrap_version is REQUIRED post-T2-R2 (executed C: absent => manifest_field).
  const bootstrap = m['min_bootstrap_version'];
  if (typeof bootstrap !== 'string' || bootstrap.length === 0) return reject('manifest_field');
  if (bootstrap.length > FW_LIMITS.versionMax - 1) return reject('manifest_field');
  const bootstrapVersion: string = bootstrap;

  const files = m['files'];
  if (!Array.isArray(files) || files.length < 1 || files.length > FW_LIMITS.maxFiles) return reject('manifest_file');

  const parsedFiles: Array<{ path: string; url: string; size: number; sha256: string }> = [];
  for (const entry of files) {
    if (typeof entry !== 'object' || entry === null) return reject('manifest_file');
    const f = entry as Record<string, unknown>;
    const path = strictFileStr(f, 'path', FW_LIMITS.pathMax);
    if (path === null || path.length === 0) return reject('manifest_file');
    const url = strictFileStr(f, 'url', FW_LIMITS.urlMax);
    if (url === null) return reject('manifest_file');
    const size = f['size'];
    if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0 || size > FW_LIMITS.parseTimeMaxFileBytes) {
      return reject('size_exceeds_slot'); // manifest.c:186-191 parse-time legacy constant
    }
    const sha256 = f['sha256'];
    if (typeof sha256 !== 'string' || !fwIsHex64(sha256)) return reject('sha256_format'); // strict: 65 chars rejected
    parsedFiles.push({ path, url, size, sha256 });
  }

  // manifest_validate, in the executed-C order:
  // artifact_type -> chip -> board -> layout(unknown) -> layout equality ->
  // config schema gap -> bootstrap -> file_count -> path -> url -> slot size.
  if (chip !== dev.chip) return reject('chip_mismatch');
  if (boardId !== dev.board_id) return reject('board_mismatch');
  if (dev.partition_layout === null || dev.partition_layout === '' || dev.partition_layout === 'unknown') {
    return reject('partition_layout_mismatch');
  }
  if (layout !== dev.partition_layout) return reject('partition_layout_mismatch');
  if (typeof dev.config_schema !== 'number' || dev.config_schema < min || dev.config_schema > max) {
    return reject('config_schema_gap');
  }
  if (dev.bootstrap_version && dev.bootstrap_version !== '') {
    if (fwCompareSemVer(dev.bootstrap_version, bootstrapVersion) < 0) return reject('bootstrap_too_old');
  }
  if (parsedFiles.length !== 1) return reject('manifest_file');
  const f0 = parsedFiles[0];
  if (f0.path !== 'app.bin') return reject('manifest_file');
  if (!fwIsCanonicalUrl(f0.url, releaseId)) return reject('url_unsafe'); // exact canonical URL (T2-R2)
  if (f0.size === 0 || f0.size > dev.slot_size) return reject('size_exceeds_slot');
  return { ok: true, code: 'ok' };
}

/** Strict read for file entries (same post-T2-R2 mj_str semantics). */
function strictFileStr(f: Record<string, unknown>, key: string, cap: number): string | null {
  const v = f[key];
  if (typeof v !== 'string') return null;
  if (v.length > cap - 1) return null; // STRICT, no truncation
  return v;
}

/** Model of ota_state.c:118-146 attempt_id generation: "%.16s-%03u" of boot_id + seq. */
export function fwAttemptId(bootId: string, seq: number): string {
  return `${bootId.slice(0, 16)}-${String(seq % 1000).padStart(3, '0')}`;
}
