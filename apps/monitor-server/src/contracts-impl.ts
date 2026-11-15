/**
 * Internal implementation mirroring the @revc/contracts export surface
 * (design §16.2–16.4). The public import point is src/contracts-api.ts;
 * when the real packages/contracts workspace lands, that file becomes a
 * re-export of '@revc/contracts' and this module is retired.
 */
import { OtaError } from './errors.ts';

export interface CompatibilityTarget {
  readonly chip: string;
  readonly board_id: string;
  readonly partition_layout: string;
}

export interface ManifestFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly url: string;
}

export interface ApplicationManifest {
  readonly schema_version: 1;
  readonly release_id: string;
  readonly artifact_type: 'application';
  readonly version: string;
  readonly chip: string;
  readonly board_id: string;
  readonly partition_layout: string;
  readonly config_schema_min: number;
  readonly config_schema_max: number;
  readonly min_bootstrap_version: string;
  readonly files: readonly ManifestFile[];
}

export interface ActivationRequest {
  readonly activation_id: string;
  readonly expected_active_version: string | null;
  readonly compatibility_target: CompatibilityTarget;
  readonly artifact_type: 'application';
}

export type OtaReportStatus = 'downloading' | 'pending_verify' | 'applied' | 'failed' | 'rolled_back';

export interface OtaReport {
  readonly attempt_id: string;
  readonly device_id: string;
  readonly release_id: string;
  readonly artifact_type: 'application';
  readonly version: string;
  readonly status: OtaReportStatus;
  readonly code: string | null;
  readonly detail: string | null;
  readonly running_slot: string | null;
  readonly target_slot: string | null;
  readonly old_version: string | null;
  readonly boot_id: string | null;
  readonly timestamp_ms: number | null;
}

export const DEVICE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const RELEASE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
export const CHIP_PATTERN = /^[a-z0-9][a-z0-9-]{0,15}$/;
export const BOARD_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const BOOT_ID_PATTERN = /^[0-9a-f]{16}$/;
export const SLOT_NAME_PATTERN = /^[a-z0-9_]{1,16}$/;
export const CANONICAL_FILE_NAME = 'app.bin';
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_CONFIG_SCHEMA = 1_000_000;

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[] | null;
  build: string | null;
}

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

export function parseSemVer(input: string): SemVer | null {
  if (typeof input !== 'string') return null;
  const m = SEMVER_PATTERN.exec(input);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] === undefined ? null : m[4].split('.'),
    build: m[5] === undefined ? null : m[5],
  };
}

export function assertSemVer(value: string, field: string): string {
  if (parseSemVer(value) === null) {
    throw new OtaError(422, 'SEMVER_INVALID', `field "${field}" is not a valid semantic version`, { field });
  }
  return value;
}

/** SemVer 2.0.0 comparison: negative when a < b, positive when a > b, 0 when equal. Build metadata is ignored. */
export function compareSemVer(a: string, b: string): number {
  const va = parseSemVer(a);
  const vb = parseSemVer(b);
  if (va === null || vb === null) {
    throw new OtaError(422, 'SEMVER_INVALID', 'semantic version comparison requires valid versions', {
      a_valid: va !== null,
      b_valid: vb !== null,
    });
  }
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (va[key] !== vb[key]) return va[key] < vb[key] ? -1 : 1;
  }
  const pa = va.prerelease;
  const pb = vb.prerelease;
  if (pa === null && pb === null) return 0;
  if (pa === null) return 1; // release > prerelease
  if (pb === null) return -1;
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const sa = pa[i] as string;
    const sb = pb[i] as string;
    const na = /^\d+$/.test(sa);
    const nb = /^\d+$/.test(sb);
    if (na && nb) {
      const ia = Number(sa);
      const ib = Number(sb);
      if (ia !== ib) return ia < ib ? -1 : 1;
    } else if (na !== nb) {
      return na ? -1 : 1; // numeric identifiers sort lower than alphanumeric
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1;
    }
  }
  if (pa.length !== pb.length) return pa.length < pb.length ? -1 : 1;
  return 0;
}

export function compatibilityKey(target: CompatibilityTarget, artifactType: string): string {
  return `${target.chip}|${target.board_id}|${target.partition_layout}|${artifactType}`;
}

function isPlainObject(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function requireString(value: unknown, obj: Record<string, unknown>, field: string, code: string): string {
  if (typeof value !== 'string') {
    throw new OtaError(422, code, `field "${field}" must be a string`, { field });
  }
  return value;
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], code: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new OtaError(422, code, `unknown field "${key}" is not allowed`, { field: key });
    }
  }
}

function requireInt(value: unknown, field: string, code: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new OtaError(422, code, `field "${field}" must be an integer between ${min} and ${max}`, { field });
  }
  return value;
}

function canonicalFileUrl(releaseId: string, filePath: string): string {
  return `/device/v1/ota/files/${releaseId}/${filePath}`;
}

export function parseApplicationManifest(input: unknown): ApplicationManifest {
  const code = 'MANIFEST_INVALID';
  if (!isPlainObject(input)) {
    throw new OtaError(422, code, 'manifest must be a JSON object', {});
  }
  const allowed = [
    'schema_version',
    'release_id',
    'artifact_type',
    'version',
    'chip',
    'board_id',
    'partition_layout',
    'config_schema_min',
    'config_schema_max',
    'min_bootstrap_version',
    'files',
  ] as const;
  rejectUnknownKeys(input, allowed, code);

  const schemaVersion = input['schema_version'];
  if (schemaVersion !== 1) {
    throw new OtaError(422, code, 'field "schema_version" must be 1', {
      field: 'schema_version',
      supported: [1],
    });
  }

  const releaseId = requireString(input['release_id'], input, 'release_id', code);
  if (!RELEASE_ID_PATTERN.test(releaseId)) {
    throw new OtaError(422, code, 'field "release_id" must match [a-z0-9][a-z0-9._-]{0,127}', { field: 'release_id' });
  }

  const artifactType = requireString(input['artifact_type'], input, 'artifact_type', code);
  if (artifactType === 'profile_bundle') {
    throw new OtaError(
      422,
      'UNSUPPORTED_ARTIFACT_TYPE',
      'artifact_type "profile_bundle" is not supported in M0; only "application" releases are accepted',
      { artifact_type: artifactType, supported: ['application'] },
    );
  }
  if (artifactType !== 'application') {
    throw new OtaError(422, code, 'field "artifact_type" must be "application"', { field: 'artifact_type' });
  }

  const version = requireString(input['version'], input, 'version', code);
  assertSemVer(version, 'version');

  const chip = requireString(input['chip'], input, 'chip', code);
  if (!CHIP_PATTERN.test(chip)) {
    throw new OtaError(422, code, 'field "chip" must match [a-z0-9][a-z0-9-]{0,15}', { field: 'chip' });
  }
  const boardId = requireString(input['board_id'], input, 'board_id', code);
  if (!BOARD_ID_PATTERN.test(boardId)) {
    throw new OtaError(422, code, 'field "board_id" must match [a-z0-9][a-z0-9._-]{0,63}', { field: 'board_id' });
  }
  const partitionLayout = requireString(input['partition_layout'], input, 'partition_layout', code);
  if (!BOARD_ID_PATTERN.test(partitionLayout)) {
    throw new OtaError(422, code, 'field "partition_layout" must match [a-z0-9][a-z0-9._-]{0,63}', {
      field: 'partition_layout',
    });
  }

  const configSchemaMin = requireInt(input['config_schema_min'], 'config_schema_min', code, 1, MAX_CONFIG_SCHEMA);
  const configSchemaMax = requireInt(input['config_schema_max'], 'config_schema_max', code, 1, MAX_CONFIG_SCHEMA);
  if (configSchemaMin > configSchemaMax) {
    throw new OtaError(422, code, 'field "config_schema_min" must be <= "config_schema_max"', {
      field: 'config_schema_min',
    });
  }

  const minBootstrapVersion = requireString(input['min_bootstrap_version'], input, 'min_bootstrap_version', code);
  assertSemVer(minBootstrapVersion, 'min_bootstrap_version');

  const rawFiles = input['files'];
  if (!Array.isArray(rawFiles) || rawFiles.length !== 1) {
    throw new OtaError(422, code, 'field "files" must contain exactly one entry for an application release', {
      field: 'files',
    });
  }
  const files = rawFiles.map((raw): ManifestFile => {
    if (!isPlainObject(raw)) {
      throw new OtaError(422, code, 'each entry of "files" must be an object', { field: 'files' });
    }
    rejectUnknownKeys(raw, ['path', 'size', 'sha256', 'url'], code);
    const filePath = requireString(raw['path'], raw, 'files[].path', code);
    if (filePath !== CANONICAL_FILE_NAME) {
      throw new OtaError(422, code, `field "files[].path" must be "${CANONICAL_FILE_NAME}"`, {
        field: 'files[].path',
        allowed: [CANONICAL_FILE_NAME],
      });
    }
    const size = requireInt(raw['size'], 'files[].size', code, 1, MAX_FILE_BYTES);
    const sha256 = requireString(raw['sha256'], raw, 'files[].sha256', code);
    if (!SHA256_HEX_PATTERN.test(sha256)) {
      throw new OtaError(422, code, 'field "files[].sha256" must be 64 lowercase hex characters', {
        field: 'files[].sha256',
      });
    }
    const url = requireString(raw['url'], raw, 'files[].url', code);
    if (url !== canonicalFileUrl(releaseId, filePath)) {
      throw new OtaError(
        422,
        code,
        'field "files[].url" must be the same-origin canonical file URL of this release',
        { field: 'files[].url', expected: canonicalFileUrl(releaseId, filePath) },
      );
    }
    return Object.freeze({ path: filePath, size, sha256, url });
  });

  return Object.freeze({
    schema_version: 1,
    release_id: releaseId,
    artifact_type: 'application',
    version,
    chip,
    board_id: boardId,
    partition_layout: partitionLayout,
    config_schema_min: configSchemaMin,
    config_schema_max: configSchemaMax,
    min_bootstrap_version: minBootstrapVersion,
    files: Object.freeze(files),
  });
}

function parseCompatibilityTarget(input: unknown, code: string): CompatibilityTarget {
  if (!isPlainObject(input)) {
    throw new OtaError(422, code, 'field "compatibility_target" must be an object', {
      field: 'compatibility_target',
    });
  }
  rejectUnknownKeys(input, ['chip', 'board_id', 'partition_layout'], code);
  const chip = requireString(input['chip'], input, 'compatibility_target.chip', code);
  const boardId = requireString(input['board_id'], input, 'compatibility_target.board_id', code);
  const partitionLayout = requireString(input['partition_layout'], input, 'compatibility_target.partition_layout', code);
  if (!CHIP_PATTERN.test(chip) || !BOARD_ID_PATTERN.test(boardId) || !BOARD_ID_PATTERN.test(partitionLayout)) {
    throw new OtaError(422, code, 'field "compatibility_target" contains an invalid chip/board_id/partition_layout', {
      field: 'compatibility_target',
    });
  }
  return Object.freeze({ chip, board_id: boardId, partition_layout: partitionLayout });
}

export function parseActivationRequest(input: unknown): ActivationRequest {
  const code = 'ACTIVATION_INVALID';
  if (!isPlainObject(input)) {
    throw new OtaError(422, code, 'activation request must be a JSON object', {});
  }
  rejectUnknownKeys(
    input,
    ['activation_id', 'expected_active_version', 'compatibility_target', 'artifact_type'],
    code,
  );

  const activationId = requireString(input['activation_id'], input, 'activation_id', code);
  if (!UUID_PATTERN.test(activationId)) {
    throw new OtaError(422, code, 'field "activation_id" must be a UUID', { field: 'activation_id' });
  }

  const rawExpected = input['expected_active_version'];
  let expected: string | null = null;
  if (rawExpected !== null && rawExpected !== undefined) {
    expected = requireString(rawExpected, input, 'expected_active_version', code);
    assertSemVer(expected, 'expected_active_version');
  }

  const target = parseCompatibilityTarget(input['compatibility_target'], code);

  const artifactType = requireString(input['artifact_type'], input, 'artifact_type', code);
  if (artifactType === 'profile_bundle') {
    throw new OtaError(
      422,
      'UNSUPPORTED_ARTIFACT_TYPE',
      'artifact_type "profile_bundle" is not supported in M0; only "application" releases can be activated',
      { artifact_type: artifactType, supported: ['application'] },
    );
  }
  if (artifactType !== 'application') {
    throw new OtaError(422, code, 'field "artifact_type" must be "application"', { field: 'artifact_type' });
  }

  return Object.freeze({
    activation_id: activationId,
    expected_active_version: expected,
    compatibility_target: target,
    artifact_type: 'application',
  });
}

export const OTA_REPORT_STATUSES: readonly OtaReportStatus[] = [
  'downloading',
  'pending_verify',
  'applied',
  'failed',
  'rolled_back',
];
export const TERMINAL_REPORT_STATUSES: readonly OtaReportStatus[] = ['applied', 'failed', 'rolled_back'];

export function isTerminalReportStatus(status: OtaReportStatus): boolean {
  return (TERMINAL_REPORT_STATUSES as readonly string[]).includes(status);
}

function optionalNullableString(
  value: unknown,
  field: string,
  code: string,
  maxLength: number,
  pattern?: RegExp,
): string | null {
  if (value === null || value === undefined) return null;
  const s = requireString(value, {}, field, code);
  if (s.length < 1 || s.length > maxLength) {
    throw new OtaError(422, code, `field "${field}" must be 1..${maxLength} characters when present`, { field });
  }
  if (pattern && !pattern.test(s)) {
    throw new OtaError(422, code, `field "${field}" has an invalid format`, { field });
  }
  return s;
}

export function parseOtaReport(input: unknown): OtaReport {
  const code = 'REPORT_INVALID';
  if (!isPlainObject(input)) {
    throw new OtaError(422, code, 'OTA report must be a JSON object', {});
  }
  const allowed = [
    'schema_version',
    'attempt_id',
    'device_id',
    'release_id',
    'artifact_type',
    'version',
    'status',
    'code',
    'detail',
    'running_slot',
    'target_slot',
    'old_version',
    'boot_id',
    'timestamp_ms',
  ] as const;
  rejectUnknownKeys(input, allowed, code);

  if (input['schema_version'] !== undefined && input['schema_version'] !== 1) {
    throw new OtaError(422, code, 'field "schema_version" must be 1 when present', {
      field: 'schema_version',
      supported: [1],
    });
  }

  const attemptId = requireString(input['attempt_id'], input, 'attempt_id', code);
  if (!UUID_PATTERN.test(attemptId)) {
    throw new OtaError(422, code, 'field "attempt_id" must be a UUID', { field: 'attempt_id' });
  }
  const deviceId = requireString(input['device_id'], input, 'device_id', code);
  if (!DEVICE_ID_PATTERN.test(deviceId)) {
    throw new OtaError(422, code, 'field "device_id" must match [a-z0-9][a-z0-9-]{0,47}', { field: 'device_id' });
  }
  const releaseId = requireString(input['release_id'], input, 'release_id', code);
  if (!RELEASE_ID_PATTERN.test(releaseId)) {
    throw new OtaError(422, code, 'field "release_id" must match [a-z0-9][a-z0-9._-]{0,127}', {
      field: 'release_id',
    });
  }

  const artifactType = requireString(input['artifact_type'], input, 'artifact_type', code);
  if (artifactType === 'profile_bundle') {
    throw new OtaError(
      422,
      'UNSUPPORTED_ARTIFACT_TYPE',
      'artifact_type "profile_bundle" is not supported in M0; devices may only report on "application" updates',
      { artifact_type: artifactType, supported: ['application'] },
    );
  }
  if (artifactType !== 'application') {
    throw new OtaError(422, code, 'field "artifact_type" must be "application"', { field: 'artifact_type' });
  }

  const version = requireString(input['version'], input, 'version', code);
  assertSemVer(version, 'version');

  const status = requireString(input['status'], input, 'status', code);
  if (!(OTA_REPORT_STATUSES as readonly string[]).includes(status)) {
    throw new OtaError(422, code, 'field "status" must be one of downloading/pending_verify/applied/failed/rolled_back', {
      field: 'status',
      allowed: OTA_REPORT_STATUSES,
    });
  }

  const detailCode = optionalNullableString(input['code'], 'code', code, 128);
  const detail = optionalNullableString(input['detail'], 'detail', code, 512);
  if (status === 'failed' && detailCode === null) {
    throw new OtaError(422, code, 'field "code" is required when status is "failed"', {
      field: 'code',
      status,
    });
  }

  const runningSlot = optionalNullableString(input['running_slot'], 'running_slot', code, 16, SLOT_NAME_PATTERN);
  const targetSlot = optionalNullableString(input['target_slot'], 'target_slot', code, 16, SLOT_NAME_PATTERN);

  const rawOldVersion = input['old_version'];
  let oldVersion: string | null = null;
  if (rawOldVersion !== null && rawOldVersion !== undefined) {
    oldVersion = requireString(rawOldVersion, input, 'old_version', code);
    assertSemVer(oldVersion, 'old_version');
  }

  const bootId = optionalNullableString(input['boot_id'], 'boot_id', code, 16, BOOT_ID_PATTERN);

  const rawTimestamp = input['timestamp_ms'];
  let timestampMs: number | null = null;
  if (rawTimestamp !== null && rawTimestamp !== undefined) {
    timestampMs = requireInt(rawTimestamp, 'timestamp_ms', code, 0, Number.MAX_SAFE_INTEGER);
  }

  return Object.freeze({
    attempt_id: attemptId,
    device_id: deviceId,
    release_id: releaseId,
    artifact_type: 'application',
    version,
    status: status as OtaReportStatus,
    code: detailCode,
    detail,
    running_slot: runningSlot,
    target_slot: targetSlot,
    old_version: oldVersion,
    boot_id: bootId,
    timestamp_ms: timestampMs,
  });
}
