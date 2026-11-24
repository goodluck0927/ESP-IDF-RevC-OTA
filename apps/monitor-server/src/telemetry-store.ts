/**
 * M1 telemetry ingestion and storage core (design §6.2-6.3 envelopes and
 * samples, §11.1 ingestion flow, §12 telemetry_messages/device_latest).
 *
 * SCOPE: a transaction-based, callable-by-the-future-MQTT-handler store API.
 * It validates unknown wire input through the shared contract parser
 * (parseGatewayTelemetryAtTopic), checks it against CALLER-SUPPLIED trusted
 * context, and persists idempotently into the telemetry tables.
 * It is deliberately NOT an MQTT client, HTTP route, rule engine or status
 * reporter: message delivery, control dispatch, stale/online reporting,
 * inventory reconciliation, candidate diagnostics and A05 end-to-end
 * (broker + QoS + redelivery behavior) are downstream.
 *
 * AUTHORITY BOUNDARY: this module never learns authority from the payload.
 * The current authoritative boot, the trusted enrollment set (exact
 * gateway/endpoint/profile/version, accepted status) and the accepted
 * interval all arrive as typed caller context
 * ({@link TelemetryIngestContext}); a payload can only ever be matched
 * against that context, never promote itself.
 *
 * Idempotence and ordering rules implemented here (design §6.3/§12):
 *  - one row per message_id; the canonical sample hash
 *    (SHA-256 of canonicalTelemetrySample) decides duplicate vs conflict;
 *  - same id + same hash => duplicate: the single row is kept (first
 *    received_at_ms preserved), the replayed flag is a sticky logical OR
 *    and a duplicate is never promoted or reprocessed;
 *  - same id + different hash => conflict: fails without changing either
 *    table;
 *  - first arrival with replayed=true, an older (non-authoritative) boot
 *    or non-all-good quality is history only;
 *  - only a NEW, all-good, live (not replayed), current-authoritative-boot
 *    sample can promote device_latest, and only if it wins the latest
 *    boundary. For the SAME boot that requires a strictly increasing seq
 *    AND nondecreasing effective time: a late lower seq stays in history
 *    even when its (skewed or newer) effective time is higher, and a
 *    higher seq with a regressed effective time does not demote latest
 *    either. For a DIFFERENT, newer authoritative boot the effective time
 *    must still be nondecreasing, and the authenticated new boot wins
 *    equal-time ties (the stored row can only be from an older authority).
 *    Out-of-order samples are stored but dropped at the boundary;
 *  - effective time is the trusted device sample time when clock_synced,
 *    otherwise the server receive time, with time_source recorded
 *    (design §6.2); original quality JSON is stored verbatim.
 */
import { createHash } from 'node:crypto';
import {
  canonicalTelemetrySample,
  ContractError,
  parseGatewayTelemetryAtTopic,
  type GatewayTelemetry,
} from './contracts-api.ts';
import { stableStringify, type OtaDatabase } from './db.ts';
import { asStorage, type Storage, type StorageReader } from './storage.ts';

/** Design §11.1: device time more than 2 minutes ahead of the server is rejected. */
export const MAX_FUTURE_CLOCK_MS = 120_000;

// ---------------------------------------------------------------------------
// caller context (typed authority boundary)
// ---------------------------------------------------------------------------

/** Trusted enrollment record supplied by the caller (device registry). */
export interface TrustedEnrollment {
  readonly gateway_id: string;
  readonly device_id: string;
  readonly profile_id: string;
  readonly profile_version: string;
  readonly accepted_interval_ms: number;
  /** Only 'accepted' (confirmed) enrollment admits samples; candidates are rejected. */
  readonly status: 'accepted' | 'candidate';
}

/** Per-message caller context: everything the store must not learn from the payload. */
export interface TelemetryIngestContext {
  /** Configured MQTT root (literal topic levels; shared contract validates it). */
  readonly root: string;
  /** Exact topic the message arrived on. */
  readonly topic: string;
  /** Caller-observed MQTT RETAIN flag; retained telemetry is rejected (§11.1). */
  readonly retained: boolean;
  /** Server receive time in epoch milliseconds (monotonic per caller clock). */
  readonly receivedAtMs: number;
  /** Current authoritative boot of the gateway, or null while unknown. */
  readonly authoritativeBootId: string | null;
  /** Revalidate the captured boot after asynchronous database operations. */
  readonly isAuthoritativeBootCurrent?: () => boolean;
  /** Trusted enrollment table for this deployment. */
  readonly enrollments: readonly TrustedEnrollment[];
}

// ---------------------------------------------------------------------------
// outcomes
// ---------------------------------------------------------------------------

export type TelemetryRejectReason =
  /** Retained MQTT telemetry (§11.1: retained must not trigger processing). */
  | 'retained'
  /** Shared-contract violation (topic, envelope, identity, profile or fields). */
  | 'invalid_message'
  /** Device time beyond receivedAtMs + the fixed 120 s bound (§11.1 clock anomaly). */
  | 'clock_future'
  /** No accepted enrollment matches gateway/endpoint/profile/version exactly. */
  | 'not_enrolled';

export interface TelemetryStoredOutcome {
  readonly kind: 'stored';
  readonly message_id: string;
  readonly device_id: string;
  readonly effective_at_ms: number;
  readonly time_source: 'sampled' | 'received';
  /** True when this sample won the device_latest boundary. */
  readonly promotedLatest: boolean;
  /** True when the sample class can never promote (replayed, old boot, not all-good). */
  readonly historyOnly: boolean;
}

export interface TelemetryDuplicateOutcome {
  readonly kind: 'duplicate';
  readonly message_id: string;
  /** Sticky replayed flag AFTER the logical OR. */
  readonly replayed: boolean;
  /** True when this duplicate flipped the stored row's replayed flag 0 -> 1. */
  readonly stickyReplayApplied: boolean;
  readonly promotedLatest: false;
}

export interface TelemetryConflictOutcome {
  readonly kind: 'conflict';
  readonly message_id: string;
  readonly stored_sample_hash: string;
  readonly received_sample_hash: string;
}

export interface TelemetryRejectedOutcome {
  readonly kind: 'rejected';
  readonly reason: TelemetryRejectReason;
  readonly message_id: string | null;
  /** For invalid_message: the shared contract code and offending field. */
  readonly contract_code?: string;
  readonly field?: string;
}

export type TelemetryIngestOutcome =
  | TelemetryStoredOutcome
  | TelemetryDuplicateOutcome
  | TelemetryConflictOutcome
  | TelemetryRejectedOutcome;

// ---------------------------------------------------------------------------
// row types and read helpers (no public routes; store-internal queries)
// ---------------------------------------------------------------------------

export interface TelemetryMessageRow {
  readonly message_id: string;
  readonly source_id: string;
  readonly boot_id: string;
  readonly seq: number;
  readonly device_id: string;
  readonly sampled_at_ms: number | null;
  readonly received_at_ms: number;
  readonly effective_at_ms: number;
  readonly time_source: 'sampled' | 'received';
  readonly sample_hash: string;
  readonly sample_interval_ms: number;
  readonly actual_interval_ms: number | null;
  readonly schedule_lag_ms: number;
  readonly replayed: number;
  readonly values_json: string;
  readonly filtered_values_json: string | null;
  readonly quality_json: string;
  readonly registers_json: string;
}

export interface DeviceLatestRow {
  readonly device_id: string;
  readonly message_id: string;
  readonly boot_id: string;
  readonly seq: number;
  readonly timestamp_ms: number | null;
  readonly received_at_ms: number;
  readonly effective_at_ms: number;
  readonly time_source: 'sampled' | 'received';
  readonly accepted_interval_ms: number;
  readonly values_json: string;
  readonly filtered_values_json: string | null;
  readonly quality_json: string;
  readonly online: number;
  readonly sensor_ok: number;
  readonly stale: number;
}

const TELEMETRY_MESSAGE_QUERY = 'SELECT * FROM telemetry_messages WHERE message_id = ?';
const DEVICE_LATEST_QUERY = 'SELECT * FROM device_latest WHERE device_id = ?';

export function getTelemetryMessageRow(db: OtaDatabase, messageId: string): TelemetryMessageRow | undefined;
export function getTelemetryMessageRow(db: StorageReader, messageId: string): Promise<TelemetryMessageRow | undefined>;
export function getTelemetryMessageRow(db: OtaDatabase | StorageReader, messageId: string) {
  if ('prepare' in db) return db.prepare(TELEMETRY_MESSAGE_QUERY).get(messageId) as TelemetryMessageRow | undefined;
  return db.get<TelemetryMessageRow>(TELEMETRY_MESSAGE_QUERY, messageId);
}

export function getDeviceLatestRow(db: OtaDatabase, deviceId: string): DeviceLatestRow | undefined;
export function getDeviceLatestRow(db: StorageReader, deviceId: string): Promise<DeviceLatestRow | undefined>;
export function getDeviceLatestRow(db: OtaDatabase | StorageReader, deviceId: string) {
  if ('prepare' in db) return db.prepare(DEVICE_LATEST_QUERY).get(deviceId) as DeviceLatestRow | undefined;
  return db.get<DeviceLatestRow>(DEVICE_LATEST_QUERY, deviceId);
}

// ---------------------------------------------------------------------------
// ingestion
// ---------------------------------------------------------------------------

function isAllGood(sample: GatewayTelemetry): boolean {
  const qualities = Object.values(sample.quality);
  return qualities.length > 0 && qualities.every((quality) => quality === 'good');
}

/** Latest-boundary ordering. SAME boot: strictly increasing seq AND
 * nondecreasing effective time (a late lower seq never promotes, even with
 * a newer effective time). DIFFERENT boot (the incoming sample is by
 * eligibility from the current authority, so any stored row is from an
 * older authority): nondecreasing effective time, with the authenticated
 * new boot winning equal-time ties. */
function winsLatestBoundary(
  latest: DeviceLatestRow | undefined,
  sample: GatewayTelemetry,
  effectiveAtMs: number,
): boolean {
  if (latest === undefined) {
    return true;
  }
  if (latest.boot_id === sample.boot_id) {
    return sample.seq > latest.seq && effectiveAtMs >= latest.effective_at_ms;
  }
  return effectiveAtMs >= latest.effective_at_ms;
}

/**
 * Validate and persist one gateway telemetry message. Contract violations
 * are returned as rejected outcomes (not thrown) so the future MQTT
 * handler can log and dead-letter them uniformly; unexpected errors still
 * propagate. All reads and writes happen inside one serialized write transaction, so
 * a duplicate/conflict leaves both tables unchanged except the documented
 * sticky replayed flag.
 */
export async function ingestGatewayTelemetry(
  db: Storage | OtaDatabase,
  ctx: TelemetryIngestContext,
  payload: unknown,
): Promise<TelemetryIngestOutcome> {
  // Retained telemetry is rejected before any parsing or DB work (§11.1).
  if (ctx.retained) {
    return { kind: 'rejected', reason: 'retained', message_id: null };
  }

  let sample: GatewayTelemetry;
  try {
    sample = parseGatewayTelemetryAtTopic(ctx.root, ctx.topic, payload);
  } catch (error) {
    if (error instanceof ContractError) {
      return {
        kind: 'rejected',
        reason: 'invalid_message',
        message_id: null,
        contract_code: error.code,
        ...(error.field === undefined ? {} : { field: error.field }),
      };
    }
    throw error;
  }

  // Clock sanity (§11.1): device time more than the fixed 120 s design
  // bound ahead of the server is rejected. The bound is not per-call
  // configurable, so no caller can weaken it.
  if (
    sample.clock_synced &&
    sample.timestamp_ms !== null &&
    sample.timestamp_ms > ctx.receivedAtMs + MAX_FUTURE_CLOCK_MS
  ) {
    return { kind: 'rejected', reason: 'clock_future', message_id: sample.message_id };
  }

  // Enrollment match against the CALLER's trusted table: exact gateway,
  // endpoint, profile and version, accepted status only (§6.3).
  const enrollment = ctx.enrollments.find(
    (entry) =>
      entry.status === 'accepted' &&
      entry.gateway_id === sample.source_id &&
      entry.device_id === sample.device_id &&
      entry.profile_id === sample.profile_id &&
      entry.profile_version === sample.profile_version,
  );
  if (enrollment === undefined) {
    return { kind: 'rejected', reason: 'not_enrolled', message_id: sample.message_id };
  }

  const timeSource: 'sampled' | 'received' = sample.clock_synced ? 'sampled' : 'received';
  const effectiveAtMs = sample.clock_synced ? (sample.timestamp_ms as number) : ctx.receivedAtMs;
  const sampleHash = createHash('sha256')
    .update(canonicalTelemetrySample(sample))
    .digest('hex');

  return asStorage(db).write(async (tx): Promise<TelemetryIngestOutcome> => {
    const existing = await tx.get<{ sample_hash: string; replayed: number }>(
      'SELECT sample_hash, replayed FROM telemetry_messages WHERE message_id = ?',
      sample.message_id,
    );

    if (existing !== undefined) {
      if (existing.sample_hash !== sampleHash) {
        // Same id, different immutable content: fail, change nothing.
        return {
          kind: 'conflict',
          message_id: sample.message_id,
          stored_sample_hash: existing.sample_hash,
          received_sample_hash: sampleHash,
        };
      }
      // Idempotent repeat: single row, first received_at_ms kept, sticky
      // replayed flag, never promoted or reprocessed.
      const stickyReplayed = existing.replayed === 1 || sample.replayed;
      const stickyReplayApplied = existing.replayed === 0 && sample.replayed;
      if (stickyReplayApplied) {
        await tx.run('UPDATE telemetry_messages SET replayed = 1 WHERE message_id = ?', sample.message_id);
      }
      return {
        kind: 'duplicate',
        message_id: sample.message_id,
        replayed: stickyReplayed,
        stickyReplayApplied,
        promotedLatest: false,
      };
    }

    await tx.run(
      `INSERT INTO telemetry_messages (
         message_id, source_id, boot_id, seq, device_id, sampled_at_ms,
         received_at_ms, effective_at_ms, time_source, sample_hash,
         sample_interval_ms, actual_interval_ms, schedule_lag_ms, replayed,
         values_json, filtered_values_json, quality_json, registers_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sample.message_id,
      sample.source_id,
      sample.boot_id,
      sample.seq,
      sample.device_id,
      sample.timestamp_ms,
      ctx.receivedAtMs,
      effectiveAtMs,
      timeSource,
      sampleHash,
      sample.sample_interval_ms,
      sample.actual_interval_ms,
      sample.schedule_lag_ms,
      sample.replayed ? 1 : 0,
      stableStringify(sample.values),
      sample.filtered_values === undefined ? null : stableStringify(sample.filtered_values),
      stableStringify(sample.quality),
      stableStringify(sample.registers),
    );

    // Latest eligibility: live, current authoritative boot, all-good quality.
    let eligible =
      !sample.replayed &&
      ctx.authoritativeBootId !== null &&
      sample.boot_id === ctx.authoritativeBootId &&
      isAllGood(sample);
    let promotedLatest = false;
    if (eligible) {
      const latest = await getDeviceLatestRow(tx, sample.device_id);
      // Authority may have changed while acquiring the transaction or reading
      // from it. Check again immediately before the only authority-sensitive write.
      eligible = ctx.isAuthoritativeBootCurrent?.() ?? true;
      if (eligible && winsLatestBoundary(latest, sample, effectiveAtMs)) {
        await tx.run(
          `INSERT INTO device_latest (
             device_id, message_id, boot_id, seq, timestamp_ms, received_at_ms,
             effective_at_ms, time_source, accepted_interval_ms, values_json,
             filtered_values_json, quality_json, online, sensor_ok, stale
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 0)
           ON CONFLICT (device_id) DO UPDATE SET
             message_id = excluded.message_id,
             boot_id = excluded.boot_id,
             seq = excluded.seq,
             timestamp_ms = excluded.timestamp_ms,
             received_at_ms = excluded.received_at_ms,
             effective_at_ms = excluded.effective_at_ms,
             time_source = excluded.time_source,
             accepted_interval_ms = excluded.accepted_interval_ms,
             values_json = excluded.values_json,
             filtered_values_json = excluded.filtered_values_json,
             quality_json = excluded.quality_json,
             online = 1, sensor_ok = 1, stale = 0`,
          sample.device_id,
          sample.message_id,
          sample.boot_id,
          sample.seq,
          sample.timestamp_ms,
          ctx.receivedAtMs,
          effectiveAtMs,
          timeSource,
          enrollment.accepted_interval_ms,
          stableStringify(sample.values),
          sample.filtered_values === undefined ? null : stableStringify(sample.filtered_values),
          stableStringify(sample.quality),
        );
        // A boot transition during the write must roll back the provisional
        // promotion. Ingress leaves the delivery unacknowledged for redelivery.
        if (ctx.isAuthoritativeBootCurrent?.() === false) {
          throw new Error('Telemetry authority changed during latest write');
        }
        promotedLatest = true;
      }
    }

    return {
      kind: 'stored',
      message_id: sample.message_id,
      device_id: sample.device_id,
      effective_at_ms: effectiveAtMs,
      time_source: timeSource,
      promotedLatest,
      historyOnly: !eligible,
    };
  });
}
