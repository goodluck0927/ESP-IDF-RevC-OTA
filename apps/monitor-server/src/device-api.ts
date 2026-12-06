/**
 * Device-facing API (design §16.4). Each device token is bound to its
 * registered (chip, board_id, partition_layout) target; cross-target or
 * cross-device access is rejected with 403. Manifest polling returns 204
 * when no newer application is available. Optional config_schema /
 * bootstrap_version parameters give an early, explicit 422 compatibility
 * rejection instead of a pointless download. Reports are append-only and
 * idempotent per (device_id, attempt_id, status) — attempt ids are
 * device-local (firmware boot_id-seq), so uniqueness is scoped per device;
 * a late progress report can never overwrite a terminal result.
 */
import fs from 'node:fs';
import type { FastifyReply } from 'fastify';
import { OtaError } from './errors.ts';
import type { OtaServerDevice } from './auth.ts';
import { nowMs, stableStringify } from './db.ts';
import { isUniqueViolation, type Storage, type StorageReader } from './storage.ts';
import {
  assertSemVer,
  compareSemVer,
  parseManifest,
  parseReport,
  isTerminalReportStatus,
  ATTEMPT_ID_PATTERN,
  type ApplicationManifest,
  type OtaReport,
} from './contracts-api.ts';
import { getReleaseRow, type ReleaseRow } from './releases.ts';
import { getActivePointer } from './activation.ts';
import { resolveArtifactPath } from './artifacts.ts';

export interface DeviceManifestQuery {
  device_id: string;
  artifact_type: string;
  chip: string;
  board_id: string;
  partition_layout: string;
  current?: string | undefined;
  config_schema?: number | undefined;
  bootstrap_version?: string | undefined;
}

function ensureRegisteredTarget(device: OtaServerDevice, query: { device_id: string; chip: string; board_id: string; partition_layout: string }): void {
  if (query.device_id !== device.device_id) {
    throw new OtaError(403, 'DEVICE_MISMATCH', 'device token does not belong to this device_id', {});
  }
  if (
    query.chip !== device.chip ||
    query.board_id !== device.board_id ||
    query.partition_layout !== device.partition_layout
  ) {
    throw new OtaError(403, 'DEVICE_MISMATCH', 'device token is not registered for this compatibility target', {
      registered: { chip: device.chip, board_id: device.board_id, partition_layout: device.partition_layout },
    });
  }
}

function requireArtifactType(raw: unknown): 'application' {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new OtaError(400, 'BAD_REQUEST', 'query parameter "artifact_type" is required', {});
  }
  if (raw === 'profile_bundle') {
    throw new OtaError(
      422,
      'UNSUPPORTED_ARTIFACT_TYPE',
      'artifact_type "profile_bundle" is not supported in M0; devices may only poll "application" updates',
      { artifact_type: raw, supported: ['application'] },
    );
  }
  if (raw !== 'application') {
    throw new OtaError(422, 'ARTIFACT_TYPE_INVALID', 'unsupported artifact_type', {
      artifact_type: raw,
      supported: ['application'],
    });
  }
  return 'application';
}

function requireQueryString(raw: unknown, name: string): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new OtaError(400, 'BAD_REQUEST', `query parameter "${name}" is required`, {});
  }
  return raw;
}

function optionalSemverQuery(raw: unknown, name: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = requireQueryString(raw, name);
  try {
    assertSemVer(value, name);
  } catch {
    throw new OtaError(400, 'BAD_REQUEST', `query parameter "${name}" is not a valid semantic version`, {});
  }
  return value;
}

export interface DeviceManifestOutcome {
  statusCode: number;
  manifest?: ApplicationManifest;
}

export async function getDeviceManifest(
  db: StorageReader,
  device: OtaServerDevice,
  query: DeviceManifestQuery,
): Promise<DeviceManifestOutcome> {
  ensureRegisteredTarget(device, query);
  const artifactType = requireArtifactType(query.artifact_type);
  const current = optionalSemverQuery(query.current, 'current');
  let configSchema: number | undefined;
  if (query.config_schema !== undefined && query.config_schema !== null) {
    const raw = Number(query.config_schema);
    if (!Number.isSafeInteger(raw) || raw < 1 || raw > 1_000_000) {
      throw new OtaError(400, 'BAD_REQUEST', 'query parameter "config_schema" must be an integer between 1 and 1000000', {});
    }
    configSchema = raw;
  }
  const bootstrapVersion = optionalSemverQuery(query.bootstrap_version, 'bootstrap_version');

  const active = await getActivePointer(
    db,
    { chip: device.chip, board_id: device.board_id, partition_layout: device.partition_layout },
    artifactType,
  );
  if (!active) {
    return { statusCode: 204 };
  }
  if (current !== undefined && compareSemVer(active.version, current) <= 0) {
    return { statusCode: 204 };
  }
  const release = await getReleaseRow(db, active.release_id);
  if (!release) {
    throw new OtaError(500, 'ARTIFACT_MISSING', 'active pointer references a release that no longer exists', {
      release_id: active.release_id,
    });
  }
  const manifest = parseManifest(JSON.parse(release.manifest_json));
  if (configSchema !== undefined && (configSchema < manifest.config_schema_min || configSchema > manifest.config_schema_max)) {
    throw new OtaError(422, 'CONFIG_SCHEMA_INCOMPATIBLE', 'device config schema is outside the release range', {
      device_config_schema: configSchema,
      config_schema_min: manifest.config_schema_min,
      config_schema_max: manifest.config_schema_max,
      release_id: manifest.release_id,
    });
  }
  if (bootstrapVersion !== undefined && compareSemVer(bootstrapVersion, manifest.min_bootstrap_version) < 0) {
    throw new OtaError(422, 'BOOTSTRAP_INCOMPATIBLE', 'device bootstrap version is older than the release minimum', {
      device_bootstrap_version: bootstrapVersion,
      min_bootstrap_version: manifest.min_bootstrap_version,
      release_id: manifest.release_id,
    });
  }
  return { statusCode: 200, manifest };
}

export async function serveDeviceArtifact(
  db: StorageReader,
  artifactDir: string,
  device: OtaServerDevice,
  releaseId: string,
  filename: string,
  reply: FastifyReply,
): Promise<void> {
  const release: ReleaseRow | undefined = await getReleaseRow(db, releaseId);
  if (!release) {
    throw new OtaError(404, 'RELEASE_NOT_FOUND', 'no release with this release_id', { release_id: releaseId });
  }
  ensureRegisteredTarget(device, {
    device_id: device.device_id,
    chip: release.chip,
    board_id: release.board_id,
    partition_layout: release.partition_layout,
  });
  const manifest = parseManifest(JSON.parse(release.manifest_json));
  const allowed: string[] = manifest.files.map((f) => f.path);
  if (!allowed.includes(filename)) {
    throw new OtaError(400, 'FILE_NOT_ALLOWED', 'requested file is not part of the release manifest', {
      allowed,
    });
  }
  const absPath = resolveArtifactPath(artifactDir, releaseId, filename);
  reply
    .code(200)
    .header('content-type', 'application/octet-stream')
    // L-S2: firmware artifacts are opaque bytes; forbid any content-type
    // sniffing that could reinterpret them in a browser context.
    .header('x-content-type-options', 'nosniff')
    .header('content-length', release.size)
    .header('x-artifact-sha256', release.sha256)
    .header('cache-control', 'no-store')
    .send(fs.createReadStream(absPath));
}

export interface ReportReply {
  result: 'stored' | 'duplicate';
  attempt_id: string;
  status: string;
  late_progress: boolean;
  terminal_status: string | null;
  received_at_ms: number | null;
}

export async function appendDeviceReport(
  db: Storage,
  device: OtaServerDevice,
  body: unknown,
  requestId: string,
): Promise<ReportReply> {
  const report: OtaReport = parseReport(body);
  if (report.device_id !== device.device_id) {
    throw new OtaError(403, 'DEVICE_MISMATCH', 'report device_id does not match the authenticated device', {});
  }
  const release: ReleaseRow | undefined = await getReleaseRow(db, report.release_id);
  if (!release) {
    throw new OtaError(422, 'REPORT_INVALID', 'report references an unknown release_id', {
      release_id: report.release_id,
    });
  }
  if (
    release.chip !== device.chip ||
    release.board_id !== device.board_id ||
    release.partition_layout !== device.partition_layout ||
    release.artifact_type !== report.artifact_type
  ) {
    throw new OtaError(403, 'DEVICE_MISMATCH', 'device is not registered for this release target', {});
  }
  if (compareSemVer(report.version, release.version) !== 0) {
    throw new OtaError(422, 'REPORT_INVALID', 'report version differs from the release version', {
      release_version: release.version,
      report_version: report.version,
    });
  }

  const insert = async (tx: StorageReader): Promise<ReportReply> => {
    // L-S3: attempt ids are device-local identifiers (firmware boot_id-seq),
    // so every uniqueness/terminal lookup is scoped to the authenticated device.
    const duplicate = await getDuplicateReport(tx, report);
    const terminal = await tx.get<{ status: string }>(
      "SELECT status FROM ota_reports WHERE device_id = ? AND attempt_id = ? AND status IN ('applied', 'failed', 'rolled_back') ORDER BY received_at_ms DESC LIMIT 1",
      report.device_id,
      report.attempt_id,
    );
    if (duplicate) {
      return {
        result: 'duplicate',
        attempt_id: report.attempt_id,
        status: report.status,
        late_progress: !isTerminalReportStatus(report.status) && terminal !== undefined,
        terminal_status: terminal ? terminal.status : null,
        received_at_ms: duplicate.received_at_ms,
      };
    }
    const lateProgress = !isTerminalReportStatus(report.status) && terminal !== undefined;
    const receivedAt = nowMs();
    await tx.run(
      `INSERT INTO ota_reports
        (attempt_id, status, device_id, release_id, artifact_type, version, code, detail,
         running_slot, target_slot, old_version, boot_id, timestamp_ms, received_at_ms, report_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      report.attempt_id,
      report.status,
      report.device_id,
      report.release_id,
      report.artifact_type,
      report.version,
      report.code,
      report.detail,
      report.running_slot,
      report.target_slot,
      report.old_version,
      report.boot_id,
      report.timestamp_ms,
      receivedAt,
      stableStringify(body as Record<string, unknown>),
    );
    return {
      result: 'stored',
      attempt_id: report.attempt_id,
      status: report.status,
      late_progress: lateProgress,
      terminal_status: terminal ? terminal.status : null,
      received_at_ms: receivedAt,
    };
  };

  try {
    return await db.write(insert);
  } catch (err) {
    // A writer outside Storage.write can still win a uniqueness race.
    // Re-read after rollback so PostgreSQL isn't queried in a failed transaction.
    if (isUniqueViolation(err)) {
      const duplicate = await getDuplicateReport(db, report);
      if (duplicate) {
        return {
          result: 'duplicate',
          attempt_id: report.attempt_id,
          status: report.status,
          late_progress: !isTerminalReportStatus(report.status) && (await terminalExists(db, report.device_id, report.attempt_id)),
          terminal_status: null,
          received_at_ms: duplicate.received_at_ms,
        };
      }
    }
    throw err;
  }
}

async function getDuplicateReport(db: StorageReader, report: OtaReport): Promise<{ received_at_ms: number } | undefined> {
  return db.get<{ received_at_ms: number }>(
    'SELECT received_at_ms FROM ota_reports WHERE device_id = ? AND attempt_id = ? AND status = ?',
    report.device_id,
    report.attempt_id,
    report.status,
  );
}

async function terminalExists(db: StorageReader, deviceId: string, attemptId: string): Promise<boolean> {
  const row = await db.get<{ hit: number }>(
    "SELECT 1 AS hit FROM ota_reports WHERE device_id = ? AND attempt_id = ? AND status IN ('applied', 'failed', 'rolled_back') LIMIT 1",
    deviceId,
    attemptId,
  );
  return row !== undefined;
}

export function isValidAttemptId(attemptId: string): boolean {
  return ATTEMPT_ID_PATTERN.test(attemptId);
}
