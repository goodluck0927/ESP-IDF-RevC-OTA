/**
 * SQLite persistence layer (design §12): WAL journal, foreign keys,
 * busy timeout, additive versioned schema. All writes go through
 * better-sqlite3 synchronous transactions (BEGIN IMMEDIATE) so the OTA
 * authority serializes cleanly within one process. v1 = M0 OTA tables;
 * v2 adds the M1 telemetry tables additively; v3 rebuilds ota_reports
 * with a per-device primary key and a receive-time index (see
 * applySchemaMigrations).
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import type { Storage, StorageReader, StorageValue } from './storage.ts';

export type OtaDatabase = Database.Database;

export const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS ota_releases (
  release_id TEXT PRIMARY KEY,
  chip TEXT NOT NULL,
  board_id TEXT NOT NULL,
  partition_layout TEXT NOT NULL,
  artifact_type TEXT NOT NULL,
  version TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  artifact_dir TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'ready',
  created_at_ms INTEGER NOT NULL,
  UNIQUE (chip, board_id, partition_layout, artifact_type, version)
);

CREATE TABLE IF NOT EXISTS ota_active (
  chip TEXT NOT NULL,
  board_id TEXT NOT NULL,
  partition_layout TEXT NOT NULL,
  artifact_type TEXT NOT NULL,
  release_id TEXT NOT NULL REFERENCES ota_releases(release_id),
  version TEXT NOT NULL,
  activation_id TEXT NOT NULL,
  activated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (chip, board_id, partition_layout, artifact_type)
);

CREATE TABLE IF NOT EXISTS ota_activations (
  activation_id TEXT PRIMARY KEY,
  release_id TEXT NOT NULL REFERENCES ota_releases(release_id),
  chip TEXT NOT NULL,
  board_id TEXT NOT NULL,
  partition_layout TEXT NOT NULL,
  artifact_type TEXT NOT NULL,
  version TEXT NOT NULL,
  expected_active_version TEXT,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ota_reports (
  attempt_id TEXT NOT NULL,
  status TEXT NOT NULL,
  device_id TEXT NOT NULL,
  release_id TEXT NOT NULL,
  artifact_type TEXT NOT NULL,
  version TEXT NOT NULL,
  code TEXT,
  detail TEXT,
  running_slot TEXT,
  target_slot TEXT,
  old_version TEXT,
  boot_id TEXT,
  timestamp_ms INTEGER,
  received_at_ms INTEGER NOT NULL,
  report_json TEXT NOT NULL,
  PRIMARY KEY (attempt_id, status)
);

CREATE INDEX IF NOT EXISTS idx_ota_reports_attempt ON ota_reports (attempt_id, received_at_ms);

CREATE TABLE IF NOT EXISTS audits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  result TEXT NOT NULL,
  request_id TEXT,
  created_at_ms INTEGER NOT NULL,
  detail_json TEXT NOT NULL
);
`;

/**
 * Schema v2 (M1 telemetry, design §12): additive tables only — the v1 OTA
 * schema above is untouched. telemetry_messages keeps one immutable row per
 * message_id (canonical sample hash for A05 duplicate/conflict decisions);
 * device_latest is the single latest-sample boundary per endpoint. boot_id,
 * seq, effective_at_ms and time_source go beyond the §12 minimum column
 * list but are required by the A05 ordering boundary (effective time and
 * same-boot seq, §6.2 time source).
 */
export const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS telemetry_messages (
  message_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  boot_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  sampled_at_ms INTEGER,
  received_at_ms INTEGER NOT NULL,
  effective_at_ms INTEGER NOT NULL,
  time_source TEXT NOT NULL,
  sample_hash TEXT NOT NULL,
  sample_interval_ms INTEGER NOT NULL,
  actual_interval_ms INTEGER,
  schedule_lag_ms INTEGER NOT NULL,
  replayed INTEGER NOT NULL,
  values_json TEXT NOT NULL,
  filtered_values_json TEXT,
  quality_json TEXT NOT NULL,
  registers_json TEXT NOT NULL,
  UNIQUE (source_id, boot_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_telemetry_messages_device_time
  ON telemetry_messages (device_id, effective_at_ms);
CREATE INDEX IF NOT EXISTS idx_telemetry_messages_received
  ON telemetry_messages (received_at_ms);

CREATE TABLE IF NOT EXISTS device_latest (
  device_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  boot_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  timestamp_ms INTEGER,
  received_at_ms INTEGER NOT NULL,
  effective_at_ms INTEGER NOT NULL,
  time_source TEXT NOT NULL,
  accepted_interval_ms INTEGER NOT NULL,
  values_json TEXT NOT NULL,
  filtered_values_json TEXT,
  quality_json TEXT NOT NULL,
  online INTEGER NOT NULL,
  sensor_ok INTEGER NOT NULL,
  stale INTEGER NOT NULL
);
`;

export const SCHEMA_VERSION = 3;

/**
 * Schema v3 (security review L-S3 + M-4): ota_reports is rebuilt with the
 * primary key scoped per device — attempt ids are device-local firmware
 * identifiers (boot_id-seq, see contracts-api.ts), so a globally unique
 * (attempt_id, status) key wrongly couples unrelated devices and forces
 * every report lookup to be device-scoped at the query level anyway. The
 * rebuild keeps the column set and column ORDER identical to v1 (the
 * PostgreSQL importer derives canonical row order from this DDL), only the
 * primary key changes to (device_id, attempt_id, status). A received-time
 * index is added for the retention sweep (M-4). The old rows are copied
 * through: v1/v2 uniqueness was strictly stronger, so the copy can never
 * violate the new key. Applied inside one transaction so a crash rolls the
 * rebuild back instead of leaving a half-migrated database.
 */
export const SCHEMA_V3 = `
CREATE TABLE ota_reports_v3 (
  attempt_id TEXT NOT NULL,
  status TEXT NOT NULL,
  device_id TEXT NOT NULL,
  release_id TEXT NOT NULL,
  artifact_type TEXT NOT NULL,
  version TEXT NOT NULL,
  code TEXT,
  detail TEXT,
  running_slot TEXT,
  target_slot TEXT,
  old_version TEXT,
  boot_id TEXT,
  timestamp_ms INTEGER,
  received_at_ms INTEGER NOT NULL,
  report_json TEXT NOT NULL,
  PRIMARY KEY (device_id, attempt_id, status)
);

INSERT INTO ota_reports_v3 (
  attempt_id, status, device_id, release_id, artifact_type, version, code, detail,
  running_slot, target_slot, old_version, boot_id, timestamp_ms, received_at_ms, report_json
)
SELECT
  attempt_id, status, device_id, release_id, artifact_type, version, code, detail,
  running_slot, target_slot, old_version, boot_id, timestamp_ms, received_at_ms, report_json
FROM ota_reports;

DROP TABLE ota_reports;
ALTER TABLE ota_reports_v3 RENAME TO ota_reports;

CREATE INDEX IF NOT EXISTS idx_ota_reports_attempt ON ota_reports (attempt_id, received_at_ms);
CREATE INDEX IF NOT EXISTS idx_ota_reports_received ON ota_reports (received_at_ms);
`;

export const AUDIT_ACTIONS = {
  releaseImport: 'ota.release.import',
  releaseActivate: 'ota.release.activate',
} as const;

export function nowMs(): number {
  return Date.now();
}

/**
 * Apply additive schema migrations up to {@link SCHEMA_VERSION}. Safe to
 * call repeatedly (v2 is a no-op). Version 0 databases receive v1 + v2 + v3;
 * version 1 OTA databases are upgraded in place with v2 then v3; version 2
 * databases are upgraded with the v3 ota_reports rebuild (one transaction);
 * anything newer than the supported version is rejected, never guessed.
 */
export function applySchemaMigrations(db: OtaDatabase): void {
  let userVersion = db.pragma('user_version', { simple: true }) as number;
  if (userVersion === 0) {
    db.exec(SCHEMA_V1);
    db.pragma('user_version = 1');
    userVersion = 1;
  }
  if (userVersion === 1) {
    db.exec(SCHEMA_V2);
    db.pragma('user_version = 2');
    userVersion = 2;
  }
  if (userVersion === 2) {
    // The v3 rebuild is NOT idempotent on its own (CREATE TABLE without IF
    // NOT EXISTS, DROP TABLE): run it inside one transaction so a crash
    // mid-migration rolls back completely. user_version writes participate
    // in the transaction, so a rolled-back attempt retries cleanly.
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(SCHEMA_V3);
      db.pragma('user_version = 3');
      db.exec('COMMIT');
      userVersion = 3;
    } catch (err) {
      if (db.inTransaction) db.exec('ROLLBACK');
      throw err;
    }
  }
  if (userVersion !== SCHEMA_VERSION) {
    throw new Error(`unsupported OTA database schema version: ${userVersion}`);
  }
}

export function openDatabase(dbPath: string): OtaDatabase {
  const dir = path.dirname(path.resolve(dbPath));
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(dbPath);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    applySchemaMigrations(db);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

export interface AuditEntry {
  actor: string;
  action: string;
  target: string;
  result: 'ok' | 'idempotent' | 'conflict' | 'rejected';
  requestId: string | null;
  detail: Record<string, unknown>;
}

export async function writeAudit(db: StorageReader, entry: AuditEntry): Promise<void> {
  await db.run(
    `INSERT INTO audits (actor, action, target, result, request_id, created_at_ms, detail_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    entry.actor,
    entry.action,
    entry.target,
    entry.result,
    entry.requestId,
    nowMs(),
    stableStringify(entry.detail),
  );
}

/** Best-effort audit for rejected requests; failures are logged, never thrown. */
export async function writeAuditBestEffort(db: StorageReader, entry: AuditEntry): Promise<void> {
  try {
    await writeAudit(db, entry);
  } catch (err) {
    console.error('[audit] failed to record audit entry', {
      action: entry.action,
      result: entry.result,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ---------------------------------------------------------------------------
// M-4: retention sweep for the append-only tables (ota_reports,
// telemetry_messages). device_latest is bounded (one row per device) and
// audits are the operator's compliance record, so neither is pruned here.
// ---------------------------------------------------------------------------

/** Default history horizon: 90 days of device reports and telemetry. */
export const DEFAULT_RETENTION_DAYS = 90;
/** Upper bound accepted for a configured retention (100 years). */
export const MAX_RETENTION_DAYS = 36_500;
/** How often the scheduler in app.ts re-runs the sweep. */
export const RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const RETENTION_BATCH_ROWS = 500;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function isValidRetentionDays(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_RETENTION_DAYS;
}

export interface RetentionSweepOptions {
  /** Rows with received_at_ms older than this many days are deleted. */
  readonly retentionDays: number;
  /** Injectable clock for tests. */
  readonly now?: (() => number) | undefined;
  /** Rows deleted per transaction batch (default 500). */
  readonly batchSize?: number | undefined;
}

export interface RetentionSweepResult {
  readonly otaReportsDeleted: number;
  readonly telemetryMessagesDeleted: number;
}

/**
 * Delete report/telemetry history older than the retention horizon, in
 * bounded batches (SELECT the oldest N primary keys, DELETE them by primary
 * key, repeat) so a huge backlog cannot produce one unbounded transaction.
 * Uses only portable SQL: no DELETE ... LIMIT (unsupported by better-sqlite3
 * builds), works identically over the SQLite and PostgreSQL Storage paths.
 */
export async function runRetentionSweep(db: Storage, options: RetentionSweepOptions): Promise<RetentionSweepResult> {
  if (!isValidRetentionDays(options.retentionDays)) {
    throw new Error(`retentionDays must be an integer between 1 and ${MAX_RETENTION_DAYS}`);
  }
  const batchSize = options.batchSize ?? RETENTION_BATCH_ROWS;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 10_000) {
    throw new Error('retention batchSize must be an integer between 1 and 10000');
  }
  const now = options.now ?? nowMs;
  const cutoff = now() - options.retentionDays * MS_PER_DAY;
  const otaReportsDeleted = await sweepByReceiveTime(db, 'ota_reports', ['device_id', 'attempt_id', 'status'], cutoff, batchSize);
  const telemetryMessagesDeleted = await sweepByReceiveTime(db, 'telemetry_messages', ['message_id'], cutoff, batchSize);
  return { otaReportsDeleted, telemetryMessagesDeleted };
}

/** Table and column names are compile-time constants from this module, never user input. */
async function sweepByReceiveTime(
  db: Storage,
  table: 'ota_reports' | 'telemetry_messages',
  keyColumns: readonly string[],
  cutoff: number,
  batchSize: number,
): Promise<number> {
  const keyList = keyColumns.join(', ');
  const deleteWhere = keyColumns.map((column) => `${column} = ?`).join(' AND ');
  let deleted = 0;
  for (;;) {
    // One batch per transaction: rows re-inserted between batches can only
    // be NEW rows (received_at_ms is server-assigned at insert time), so
    // re-selecting after each commit is safe.
    const count = await db.write(async (tx: StorageReader) => {
      const rows = await tx.all<Record<string, StorageValue>>(
        `SELECT ${keyList} FROM ${table} WHERE received_at_ms < ? ORDER BY received_at_ms LIMIT ?`,
        cutoff,
        batchSize,
      );
      for (const row of rows) {
        await tx.run(`DELETE FROM ${table} WHERE ${deleteWhere}`, ...keyColumns.map((column) => row[column] as StorageValue));
      }
      return rows.length;
    });
    deleted += count;
    if (count < batchSize) break;
  }
  return deleted;
}

/** Canonical JSON with sorted object keys; used for hashes and stored JSON. */
export function stableStringify(value: unknown): string {
  return serialize(value);
}

function serialize(value: unknown): string {
  if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => serialize(v)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${serialize((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(String(value));
}
