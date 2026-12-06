/**
 * M1 telemetry store tests (design §6.2-6.3, §11.1, §12; workplan W4/A05).
 *
 * Covers the REVC-M1-W4-A05 scope: new/live x3 promotion, replay-first and
 * live-first idempotence with the sticky replayed OR, canonical key-order
 * hashing, changed-content conflicts leaving both tables untouched, newer
 * vs older timestamps at the latest boundary, same-boot non-monotonic seq
 * with the deterministic tie handling, old boot after a new authoritative
 * boot, rejected topic/retained/invalid-profile/clock, the unsynced
 * received-time source, enrollment mismatch (gateway/endpoint/profile/
 * version/candidate), and the additive migration on top of the M0 schema.
 * Review r2 adds: same-boot strictly-increasing seq enforced even when the
 * effective time is newer (synced skew and unsynced later receipt, plus a
 * regressed-time higher seq), and the fixed, non-weakenable 120 s clock
 * bound with exact-boundary coverage.
 *
 * All databases are in-memory and closed in finally (Windows cleanup).
 * This is the store layer only: no broker, no QoS, no end-to-end A05 claim.
 */
import { strict as assert } from 'node:assert';
import test from 'node:test';
import Database from 'better-sqlite3';
import { applySchemaMigrations, openDatabase, SCHEMA_V1, SCHEMA_VERSION } from '../src/db.ts';
import {
  getDeviceLatestRow,
  getTelemetryMessageRow,
  ingestGatewayTelemetry,
  MAX_FUTURE_CLOCK_MS,
  type TelemetryIngestContext,
  type TelemetryIngestOutcome,
  type TrustedEnrollment,
} from '../src/telemetry-store.ts';

const BOOT_A = '8f67b2a0c1d345ee';
const BOOT_B = '9a78c3b1d2e456ff';
const ROOT = 'test-fixtures/revc';
const TOPIC = `${ROOT}/v1/gateways/gw-001/telemetry`;
const DEVICE = 'gw-001/modbus/3/9600/2';
const T0 = 1_800_000_000_000;
const RECEIVED_AT = T0 + 100_000; // samples below arrive 100 s in the past

const ENROLLMENTS: readonly TrustedEnrollment[] = [
  {
    gateway_id: 'gw-001',
    device_id: DEVICE,
    profile_id: 'tastek_th',
    profile_version: '1.0.0',
    accepted_interval_ms: 200,
    status: 'accepted',
  },
];

function ctx(overrides: Partial<TelemetryIngestContext> = {}): TelemetryIngestContext {
  return {
    root: ROOT,
    topic: TOPIC,
    retained: false,
    receivedAtMs: RECEIVED_AT,
    authoritativeBootId: BOOT_A,
    enrollments: ENROLLMENTS,
    ...overrides,
  };
}

/** Design §6.3 vector; seq/message_id kept consistent automatically. */
function wire(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const seq = (overrides.seq as number | undefined) ?? 27;
  return {
    schema_version: 1,
    message_id: `gw-001:${(overrides.boot_id as string | undefined) ?? BOOT_A}:${seq}`,
    source_id: 'gw-001',
    boot_id: BOOT_A,
    seq,
    timestamp_ms: T0,
    uptime_ms: seq * 1000,
    clock_synced: true,
    device_id: DEVICE,
    bus: { port: 3, connector: 'J11', baudrate: 9600, address: 2 },
    profile_id: 'tastek_th',
    profile_version: '1.0.0',
    sample_interval_ms: 200,
    actual_interval_ms: 205,
    schedule_lag_ms: 5,
    values: { temperature: 23.4, humidity: 55.6 },
    quality: { temperature: 'good', humidity: 'good' },
    registers: [556, 234],
    replayed: false,
    ...overrides,
  };
}

function openStore(): Database.Database {
  const db = new Database(':memory:');
  applySchemaMigrations(db);
  return db;
}

function ingest(
  db: Database.Database,
  message: Record<string, unknown>,
  context: TelemetryIngestContext = ctx(),
): Promise<TelemetryIngestOutcome> {
  return ingestGatewayTelemetry(db, context, message);
}

function countRows(db: Database.Database, table: 'telemetry_messages' | 'device_latest'): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function tableNames(db: Database.Database): Set<string> {
  return new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
      (row) => row.name,
    ),
  );
}

// ---------------------------------------------------------------------------
// additive migration / M0 schema preservation
// ---------------------------------------------------------------------------

test('additive migration: fresh database gets M0 OTA tables plus M1 telemetry tables', () => {
  const db = openDatabase(':memory:');
  try {
    assert.equal(db.pragma('user_version', { simple: true }), SCHEMA_VERSION);
    const tables = tableNames(db);
    for (const otaTable of ['ota_releases', 'ota_active', 'ota_activations', 'ota_reports', 'audits']) {
      assert.equal(tables.has(otaTable), true, `missing M0 table ${otaTable}`);
    }
    for (const m1Table of ['telemetry_messages', 'device_latest']) {
      assert.equal(tables.has(m1Table), true, `missing M1 table ${m1Table}`);
    }
    applySchemaMigrations(db); // idempotent
    assert.equal(db.pragma('user_version', { simple: true }), SCHEMA_VERSION);
  } finally {
    db.close();
  }
});

test('additive migration: v1 OTA database upgrades in place; newer versions are rejected', () => {
  const db = new Database(':memory:');
  try {
    db.exec(SCHEMA_V1); // a real v1 database carries the M0 OTA tables
    db.pragma('user_version = 1'); // simulated pre-M1 database
    applySchemaMigrations(db);
    assert.equal(db.pragma('user_version', { simple: true }), SCHEMA_VERSION);
    assert.equal(tableNames(db).has('telemetry_messages'), true);
    assert.equal(tableNames(db).has('device_latest'), true);
    db.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    assert.throws(() => applySchemaMigrations(db), /unsupported OTA database schema version/);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// live promotion
// ---------------------------------------------------------------------------

test('three new live current-boot samples are stored and promote latest in order', async () => {
  const db = openStore();
  try {
    for (let seq = 27; seq <= 29; seq++) {
      const outcome = await ingest(db, wire({ seq, timestamp_ms: T0 + (seq - 27) * 200 }));
      assert.equal(outcome.kind, 'stored');
      assert.equal(outcome.promotedLatest, true);
      assert.equal(outcome.historyOnly, false);
      assert.equal(outcome.time_source, 'sampled');
    }
    assert.equal(countRows(db, 'telemetry_messages'), 3);
    const latest = getDeviceLatestRow(db, DEVICE);
    assert.notEqual(latest, undefined);
    assert.equal(latest?.message_id, `gw-001:${BOOT_A}:29`);
    assert.equal(latest?.seq, 29);
    assert.equal(latest?.effective_at_ms, T0 + 400);
    assert.equal(latest?.timestamp_ms, T0 + 400);
    assert.equal(latest?.accepted_interval_ms, 200);
    assert.equal(latest?.online, 1);
    const row = getTelemetryMessageRow(db, `gw-001:${BOOT_A}:27`);
    assert.equal(row?.received_at_ms, RECEIVED_AT);
    assert.equal(row?.sampled_at_ms, T0);
    assert.equal(row?.effective_at_ms, T0);
    assert.equal(row?.time_source, 'sampled');
    assert.deepEqual(JSON.parse(row?.values_json ?? '{}'), { humidity: 55.6, temperature: 23.4 });
    assert.deepEqual(JSON.parse(row?.quality_json ?? '{}'), { humidity: 'good', temperature: 'good' });
    assert.deepEqual(JSON.parse(row?.registers_json ?? '[]'), [556, 234]);
    assert.equal(row?.sample_hash.length, 64);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// idempotence: replay first / live later, live first / replay later
// ---------------------------------------------------------------------------

test('replayed first arrival is history only; the later live duplicate never promotes', async () => {
  const db = openStore();
  try {
    const first = await ingest(db, wire({ replayed: true }));
    assert.equal(first.kind, 'stored');
    assert.equal(first.promotedLatest, false);
    assert.equal(first.historyOnly, true);
    assert.equal(getDeviceLatestRow(db, DEVICE), undefined);

    // the original live transmission of the same message arrives afterwards
    const second = await ingest(db, wire({ replayed: false }));
    assert.equal(second.kind, 'duplicate');
    assert.equal(second.replayed, true); // sticky: replay stays observed
    assert.equal(second.stickyReplayApplied, false); // row was already replayed
    assert.equal(getDeviceLatestRow(db, DEVICE), undefined); // never promoted
    assert.equal(countRows(db, 'telemetry_messages'), 1);

    // only a genuinely new live sample promotes
    const next = await ingest(db, wire({ seq: 28, timestamp_ms: T0 + 200 }));
    assert.equal(next.kind, 'stored');
    assert.equal(next.promotedLatest, true);
    assert.equal(getDeviceLatestRow(db, DEVICE)?.message_id, `gw-001:${BOOT_A}:28`);
  } finally {
    db.close();
  }
});

test('live first promotes; later replay of the same id is a sticky duplicate', async () => {
  const db = openStore();
  try {
    const first = await ingest(db, wire());
    assert.equal(first.kind, 'stored');
    assert.equal(first.promotedLatest, true);
    const promotedAt = getDeviceLatestRow(db, DEVICE)?.received_at_ms;

    const replay = await ingest(db, wire({ replayed: true }));
    assert.equal(replay.kind, 'duplicate');
    assert.equal(replay.replayed, true);
    assert.equal(replay.stickyReplayApplied, true); // 0 -> 1 flip
    assert.equal(getTelemetryMessageRow(db, `gw-001:${BOOT_A}:27`)?.replayed, 1);
    assert.equal(getTelemetryMessageRow(db, `gw-001:${BOOT_A}:27`)?.received_at_ms, RECEIVED_AT);

    // a duplicate is never reprocessed: the latest row is untouched
    const latest = getDeviceLatestRow(db, DEVICE);
    assert.equal(latest?.message_id, `gw-001:${BOOT_A}:27`);
    assert.equal(latest?.received_at_ms, promotedAt);
    assert.equal(countRows(db, 'telemetry_messages'), 1);
  } finally {
    db.close();
  }
});

test('canonical ordering: shuffled wire keys hash to the same duplicate', async () => {
  const db = openStore();
  try {
    assert.equal((await ingest(db, wire())).kind, 'stored');
    const shuffled = {
      registers: [556, 234],
      quality: { humidity: 'good', temperature: 'good' },
      values: { humidity: 55.6, temperature: 23.4 },
      schedule_lag_ms: 5,
      actual_interval_ms: 205,
      sample_interval_ms: 200,
      profile_version: '1.0.0',
      profile_id: 'tastek_th',
      bus: { address: 2, baudrate: 9600, connector: 'J11', port: 3 },
      device_id: DEVICE,
      clock_synced: true,
      uptime_ms: 27_000,
      timestamp_ms: T0,
      seq: 27,
      boot_id: BOOT_A,
      source_id: 'gw-001',
      message_id: `gw-001:${BOOT_A}:27`,
      schema_version: 1,
      replayed: false,
    };
    const outcome = await ingest(db, shuffled);
    assert.equal(outcome.kind, 'duplicate');
    assert.equal(countRows(db, 'telemetry_messages'), 1);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// conflicts
// ---------------------------------------------------------------------------

test('same id with changed content conflicts and changes neither table', async () => {
  const db = openStore();
  try {
    assert.equal((await ingest(db, wire())).kind, 'stored');
    const latestBefore = getDeviceLatestRow(db, DEVICE);
    const rowBefore = getTelemetryMessageRow(db, `gw-001:${BOOT_A}:27`);

    const conflict = await ingest(db, wire({ values: { temperature: 99.9, humidity: 55.6 } }));
    assert.equal(conflict.kind, 'conflict');
    assert.notEqual(conflict.received_sample_hash, conflict.stored_sample_hash);

    assert.deepEqual(getTelemetryMessageRow(db, `gw-001:${BOOT_A}:27`), rowBefore);
    assert.deepEqual(getDeviceLatestRow(db, DEVICE), latestBefore);
    assert.equal(countRows(db, 'telemetry_messages'), 1);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// latest boundary ordering
// ---------------------------------------------------------------------------

test('older effective time arriving later is stored but never demotes latest', async () => {
  const db = openStore();
  try {
    const newer = await ingest(db, wire({ seq: 30, timestamp_ms: T0 + 1000 }));
    assert.equal(newer.kind, 'stored');
    assert.equal(newer.promotedLatest, true);
    const outcome = await ingest(db, wire({ seq: 31, timestamp_ms: T0 }));
    assert.equal(outcome.kind, 'stored');
    assert.equal(outcome.promotedLatest, false);
    assert.equal(outcome.historyOnly, false); // eligible, just out of order
    const latest = getDeviceLatestRow(db, DEVICE);
    assert.equal(latest?.seq, 30);
    assert.equal(latest?.effective_at_ms, T0 + 1000);
    assert.equal(countRows(db, 'telemetry_messages'), 2);
  } finally {
    db.close();
  }
});

test('same boot at equal time: higher seq promotes, lower seq drops deterministically', async () => {
  const db = openStore();
  try {
    const seq50 = await ingest(db, wire({ seq: 50, timestamp_ms: T0 }));
    assert.equal(seq50.kind, 'stored');
    assert.equal(seq50.promotedLatest, true);
    const seq52 = await ingest(db, wire({ seq: 52, timestamp_ms: T0 }));
    assert.equal(seq52.kind, 'stored');
    assert.equal(seq52.promotedLatest, true);
    assert.equal(getDeviceLatestRow(db, DEVICE)?.seq, 52);
    // lower seq at the same effective time is out of order: stored, not promoted
    const lower = await ingest(db, wire({ seq: 49, timestamp_ms: T0 }));
    assert.equal(lower.kind, 'stored');
    assert.equal(lower.promotedLatest, false);
    // equal seq at equal time is a duplicate (or a conflict if content differs)
    const equalSeq = await ingest(db, wire({ seq: 52, timestamp_ms: T0 }));
    assert.equal(equalSeq.kind, 'duplicate');
    assert.equal(getDeviceLatestRow(db, DEVICE)?.seq, 52);
  } finally {
    db.close();
  }
});

test('review r2: same-boot lower seq never promotes even with a newer synced timestamp', async () => {
  const db = openStore();
  try {
    const seq20 = await ingest(db, wire({ seq: 20, timestamp_ms: T0 }));
    assert.equal(seq20.kind, 'stored');
    assert.equal(seq20.promotedLatest, true);

    // coordinator probe scenario: same current boot, live, valid, strictly
    // NEWER device time, but a LOWER seq — stored in history, boundary loss
    const seq19 = await ingest(db, wire({ seq: 19, timestamp_ms: T0 + 1000 }));
    assert.equal(seq19.kind, 'stored');
    assert.equal(seq19.promotedLatest, false);
    assert.equal(seq19.historyOnly, false); // eligible, just out of order
    assert.equal(getDeviceLatestRow(db, DEVICE)?.seq, 20);
    assert.equal(getDeviceLatestRow(db, DEVICE)?.effective_at_ms, T0);
    assert.notEqual(getTelemetryMessageRow(db, `gw-001:${BOOT_A}:19`), undefined);

    // strictly increasing seq with newer time still promotes
    const seq21 = await ingest(db, wire({ seq: 21, timestamp_ms: T0 + 1000 }));
    assert.equal(seq21.kind, 'stored');
    assert.equal(seq21.promotedLatest, true);

    // higher seq with a REGRESSED effective time (backwards device clock)
    // does not demote latest either: effective time must be nondecreasing
    const seq22 = await ingest(db, wire({ seq: 22, timestamp_ms: T0 - 500 }));
    assert.equal(seq22.kind, 'stored');
    assert.equal(seq22.promotedLatest, false);
    assert.equal(getDeviceLatestRow(db, DEVICE)?.seq, 21);
    assert.equal(getDeviceLatestRow(db, DEVICE)?.effective_at_ms, T0 + 1000);
  } finally {
    db.close();
  }
});

test('review r2: unsynced later receipt cannot promote a same-boot lower seq', async () => {
  const db = openStore();
  try {
    const r1 = RECEIVED_AT;
    const r2 = RECEIVED_AT + 500;
    const r3 = RECEIVED_AT + 900;
    const unsynced = (seq: number) => wire({ seq, clock_synced: false, timestamp_ms: null });

    const first = await ingest(db, unsynced(20), ctx({ receivedAtMs: r1 }));
    assert.equal(first.kind, 'stored');
    assert.equal(first.promotedLatest, true);
    assert.equal(first.time_source, 'received');

    // same boot, later receipt (newer effective time), lower seq: history
    const lower = await ingest(db, unsynced(19), ctx({ receivedAtMs: r2 }));
    assert.equal(lower.kind, 'stored');
    assert.equal(lower.promotedLatest, false);
    assert.equal(getDeviceLatestRow(db, DEVICE)?.seq, 20);
    assert.equal(getDeviceLatestRow(db, DEVICE)?.effective_at_ms, r1);

    // strictly increasing seq with later receipt promotes again
    const higher = await ingest(db, unsynced(21), ctx({ receivedAtMs: r3 }));
    assert.equal(higher.kind, 'stored');
    assert.equal(higher.promotedLatest, true);
    assert.equal(getDeviceLatestRow(db, DEVICE)?.seq, 21);
    assert.equal(getDeviceLatestRow(db, DEVICE)?.effective_at_ms, r3);
  } finally {
    db.close();
  }
});

test('old boot after a new authoritative boot stays history; new boot wins at equal time', async () => {
  const db = openStore();
  try {
    const bootA = await ingest(db, wire({ seq: 60, timestamp_ms: T0 }));
    assert.equal(bootA.kind, 'stored');
    assert.equal(bootA.promotedLatest, true);

    // gateway reboots: BOOT_B becomes authoritative (caller-tracked)
    const rebooted = await ingest(
      db,
      wire({ boot_id: BOOT_B, seq: 1, timestamp_ms: T0 }),
      ctx({ authoritativeBootId: BOOT_B }),
    );
    assert.equal(rebooted.kind, 'stored');
    assert.equal(rebooted.promotedLatest, true); // authenticated new boot at equal time
    assert.equal(getDeviceLatestRow(db, DEVICE)?.boot_id, BOOT_B);

    // a late sample from the OLD boot is kept as history only
    const late = await ingest(
      db,
      wire({ seq: 61, timestamp_ms: T0 + 500 }),
      ctx({ authoritativeBootId: BOOT_B }),
    );
    assert.equal(late.kind, 'stored');
    assert.equal(late.promotedLatest, false);
    assert.equal(late.historyOnly, true);
    const latest = getDeviceLatestRow(db, DEVICE);
    assert.equal(latest?.boot_id, BOOT_B);
    assert.equal(latest?.message_id, `gw-001:${BOOT_B}:1`);
    assert.notEqual(getTelemetryMessageRow(db, `gw-001:${BOOT_A}:61`), undefined);

    // while no boot is authoritative, nothing promotes at all
    const noAuthority = await ingest(
      db,
      wire({ boot_id: BOOT_B, seq: 2, timestamp_ms: T0 + 1000 }),
      ctx({ authoritativeBootId: null }),
    );
    assert.equal(noAuthority.kind, 'stored');
    assert.equal(noAuthority.historyOnly, true);
    assert.equal(getDeviceLatestRow(db, DEVICE)?.seq, 1);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// rejections before any DB write
// ---------------------------------------------------------------------------

test('retained telemetry is rejected before parsing or storage', async () => {
  const db = openStore();
  try {
    const outcome = await ingest(db, wire(), ctx({ retained: true }));
    assert.deepEqual(outcome, { kind: 'rejected', reason: 'retained', message_id: null });
    assert.equal(countRows(db, 'telemetry_messages'), 0);
    assert.equal(countRows(db, 'device_latest'), 0);
  } finally {
    db.close();
  }
});

test('wrong topic is rejected by the shared contract without writes', async () => {
  const db = openStore();
  try {
    const outcome = await ingest(db, wire(), ctx({ topic: `${ROOT}/v1/gateways/gw-002/telemetry` }));
    assert.equal(outcome.kind, 'rejected');
    assert.equal(outcome.reason, 'invalid_message');
    assert.equal(outcome.field, 'topic');
    assert.equal(countRows(db, 'telemetry_messages'), 0);
  } finally {
    db.close();
  }
});

test('invalid profile and malformed fields are rejected with the contract code', async () => {
  const db = openStore();
  try {
    const profile = await ingest(db, wire({ profile_id: 'Tastek TH!' }));
    assert.equal(profile.kind, 'rejected');
    assert.equal(profile.reason, 'invalid_message');
    const version = await ingest(db, wire({ profile_version: '1.0' }));
    assert.equal(version.kind, 'rejected');
    assert.equal(version.reason, 'invalid_message');
    const badValue = await ingest(db, wire({ values: { temperature: Number.NaN, humidity: 55.6 } }));
    assert.equal(badValue.kind, 'rejected');
    assert.equal(badValue.reason, 'invalid_message');
    assert.equal(countRows(db, 'telemetry_messages'), 0);
  } finally {
    db.close();
  }
});

test('device clock beyond the 120 s future window is rejected; the boundary itself passes', async () => {
  const db = openStore();
  try {
    const future = await ingest(db, wire({ timestamp_ms: RECEIVED_AT + MAX_FUTURE_CLOCK_MS + 1 }));
    assert.equal(future.kind, 'rejected');
    assert.equal(future.reason, 'clock_future');
    assert.equal(countRows(db, 'telemetry_messages'), 0);
    // exactly at the allowed skew is still accepted
    const boundary = await ingest(db, wire({ timestamp_ms: RECEIVED_AT + MAX_FUTURE_CLOCK_MS }));
    assert.equal(boundary.kind, 'stored');
  } finally {
    db.close();
  }
});

test('messages without a matching accepted enrollment are rejected', async () => {
  const db = openStore();
  try {
    const otherProfile = await ingest(db, wire({ profile_id: 'mt_light' }));
    assert.equal(otherProfile.kind, 'rejected');
    assert.equal(otherProfile.reason, 'not_enrolled');
    const otherVersion = await ingest(db, wire({ profile_version: '1.0.1' }));
    assert.equal(otherVersion.kind, 'rejected');
    assert.equal(otherVersion.reason, 'not_enrolled');
    const otherDevice = await ingest(
      db,
      wire({ device_id: 'gw-001/modbus/3/9600/4', bus: { port: 3, connector: 'J11', baudrate: 9600, address: 4 } }),
    );
    assert.equal(otherDevice.kind, 'rejected');
    assert.equal(otherDevice.reason, 'not_enrolled');
    const candidate = await ingest(
      db,
      wire(),
      ctx({
        enrollments: [
          {
            gateway_id: 'gw-001',
            device_id: DEVICE,
            profile_id: 'tastek_th',
            profile_version: '1.0.0',
            accepted_interval_ms: 200,
            status: 'candidate',
          },
        ],
      }),
    );
    assert.equal(candidate.kind, 'rejected');
    assert.equal(candidate.reason, 'not_enrolled');
    assert.equal(countRows(db, 'telemetry_messages'), 0);
    assert.equal(countRows(db, 'device_latest'), 0);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// unsynced time source
// ---------------------------------------------------------------------------

test('unsynced clock stores the receive time as effective time with its source', async () => {
  const db = openStore();
  try {
    const outcome = await ingest(db, wire({ clock_synced: false, timestamp_ms: null }));
    assert.equal(outcome.kind, 'stored');
    assert.equal(outcome.promotedLatest, true); // valid live current-boot sample
    assert.equal(outcome.time_source, 'received');
    assert.equal(outcome.effective_at_ms, RECEIVED_AT);
    const row = getTelemetryMessageRow(db, `gw-001:${BOOT_A}:27`);
    assert.equal(row?.sampled_at_ms, null);
    assert.equal(row?.effective_at_ms, RECEIVED_AT);
    assert.equal(row?.time_source, 'received');
    const latest = getDeviceLatestRow(db, DEVICE);
    assert.equal(latest?.timestamp_ms, null);
    assert.equal(latest?.time_source, 'received');
    assert.equal(latest?.effective_at_ms, RECEIVED_AT);
  } finally {
    db.close();
  }
});

test('partially invalid quality is preserved verbatim and never promotes latest', async () => {
  const db = openStore();
  try {
    const outcome = await ingest(
      db,
      wire({ values: { temperature: 23.4, humidity: null }, quality: { temperature: 'good', humidity: 'out_of_range' } }),
    );
    assert.equal(outcome.kind, 'stored');
    assert.equal(outcome.promotedLatest, false);
    assert.equal(outcome.historyOnly, true);
    assert.deepEqual(JSON.parse(getTelemetryMessageRow(db, `gw-001:${BOOT_A}:27`)?.quality_json ?? '{}'), {
      humidity: 'out_of_range',
      temperature: 'good',
    });
    assert.equal(getDeviceLatestRow(db, DEVICE), undefined);
  } finally {
    db.close();
  }
});
