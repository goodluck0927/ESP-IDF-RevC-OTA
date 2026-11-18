/**
 * MQTT telemetry delivery adapter (design §6.3, §11.1; workplan W4):
 * the production-facing transport boundary invoked with ONE delivered QoS1
 * telemetry packet. It owns everything that must happen BEFORE the accepted
 * A05 store (telemetry-store.ts) touches the database, and it owns the
 * acknowledgment decision for the broker.
 *
 * Pipeline (all before any storage; ordering is part of the contract):
 *   1. validate the concrete Topic route through the shared contracts
 *      (exact `${root}/v1/gateways/<gateway>/telemetry`; no wildcards, no
 *      other channel) and extract the route gateway;
 *   2. reject retained deliveries (§11.1) before any parsing;
 *   3. resolve trusted authority for the ROUTE gateway through the
 *      caller-supplied resolver (broker/ACL-backed ingress); deliveries
 *      without a trusted route binding are permanently rejected, and the
 *      resolver's RESULT SHAPE is validated inside the same guarded path
 *      so a malformed result is classified (retry), never thrown;
 *   4. bound the payload in bytes BEFORE any UTF-8/JSON decoding;
 *   5. decode UTF-8 strictly — invalid UTF-8 is its own rejection class,
 *      distinct from invalid JSON/contract violations, which stay
 *      centralized in the shared parser used by the store;
 *   6. refuse to ingest while the caller holds an outer transaction
 *      (db.inTransaction): better-sqlite3 would nest the store's immediate
 *      transaction as a savepoint inside the caller's, so a 'committed'
 *      result would NOT be durable — an outer ROLLBACK could discard data
 *      this adapter had already ACKed. Otherwise hand the decoded text
 *      plus the resolver-supplied authoritative boot and enrollments and
 *      the transport receive time to ingestGatewayTelemetry, and map its
 *      outcome to an ACK decision.
 *
 * AUTHORITY MODEL: authority is keyed ONLY by the exact Topic route and
 * comes ONLY from the resolver; payload fields (boot_id, source_id,
 * sample_interval_ms, ...) can never confer authority, binding or
 * admission — the payload's source_id is still checked against the route
 * by the shared contract inside the store. This module does not simulate
 * direct publisher identity from generic MQTT receive flags and does not
 * claim broker ACL evidence: the caller's resolver REPRESENTS the
 * ACL-backed ingress decision, and this adapter only consumes it. A
 * resolver result with the wrong shape is treated exactly like a
 * transient authority failure: classified authority_unavailable, no ACK,
 * no write.
 *
 * ACK CONTRACT (QoS1): 'committed' and 'duplicate' acknowledge delivery
 * (a redelivery is idempotent by the store's message-id semantics);
 * permanent semantic rejections (retained, invalid route, no trusted
 * binding, oversized, invalid UTF-8, contract violation, future clock,
 * not enrolled, content conflict) acknowledge-and-drop — redelivery
 * cannot change the outcome; transient failures — a resolver that throws
 * or returns malformed output, an open outer transaction on the db, or a
 * store error (e.g. SQLITE_BUSY) — return retry WITHOUT ack so the broker
 * redelivers later. Outcomes are sanitized to CLOSED classifications: they
 * carry classification, route gateway, byte count and the store outcome
 * only — never decoded packet contents and never exception class names or
 * messages — and nothing is logged here, so no plaintext payload or
 * internal error text can leak through this layer on failure paths.
 *
 * PROGRAMMING ERRORS remain thrown TypeErrors, not classifications:
 * invalid construction options (non-function resolver, invalid root) and
 * malformed delivery arguments (topic/payload/retained/receivedAtMs) are
 * caller bugs; everything derived from runtime data — packets, resolver
 * results, database state — is one of the closed kinds above.
 *
 * OUT OF SCOPE (downstream/production wiring): the real MQTT client and
 * broker session, broker TLS and ACL configuration/evidence, setting boot
 * authority, executing control actions, dead-letter/metrics publication,
 * and A05 end-to-end verification — those still require deployment
 * evidence. The store API and the M0 OTA surface are untouched.
 */
import {
  DEVICE_ID_PATTERN,
  gatewayMqttRoute,
} from './contracts-api.ts';
import type { OtaDatabase } from './db.ts';
import {
  ingestGatewayTelemetry,
  type TelemetryIngestOutcome,
  type TrustedEnrollment,
} from './telemetry-store.ts';

/**
 * Transport-level payload bound, checked in BYTES before decoding. Aligned
 * with the shared contract's 16_384-character JSON limit: valid UTF-8 of at
 * most this many bytes can never decode to more characters than that, so
 * the contract limit cannot be bypassed through this adapter.
 */
export const MAX_TELEMETRY_PAYLOAD_BYTES = 16_384;

/** mirrors shared telemetry.ts boot_id rule — resolver output guard only. */
const BOOT_ID_PATTERN = /^[0-9a-f]{16}$/;

/** Trusted authority for one route gateway, supplied by the ACL-backed ingress. */
export interface GatewayAuthority {
  /** Current authoritative boot of the gateway, or null while unknown. */
  readonly authoritativeBootId: string | null;
  /** Trusted enrollment table for this gateway's endpoints. */
  readonly enrollments: readonly TrustedEnrollment[];
}

/**
 * Resolver keyed by the exact Topic route gateway. Returning undefined/null
 * means "no trusted route binding" (permanent rejection). Throwing models a
 * transient authority outage (retry without ack).
 */
export type GatewayAuthorityResolver = (gatewayId: string) => GatewayAuthority | undefined;

/** One delivered QoS1 telemetry packet as observed by the transport. */
export interface TelemetryDelivery {
  /** Exact topic the packet arrived on. */
  readonly topic: string;
  /** Raw payload bytes exactly as delivered (may be a view into a buffer). */
  readonly payload: Uint8Array;
  /** Broker RETAIN flag; retained telemetry is rejected (§11.1). */
  readonly retained: boolean;
  /** Broker/ingress receive time in epoch milliseconds. */
  readonly receivedAtMs: number;
}

export type TelemetryIngressResultKind =
  /** Store committed a new row (may or may not have promoted latest). */
  | 'committed'
  /** Idempotent redelivery of an already-stored message. */
  | 'duplicate'
  /** Same message id with different immutable content (permanent). */
  | 'conflict'
  /** Retained delivery (§11.1, permanent). */
  | 'retained'
  /** Topic is not the exact telemetry route (permanent). */
  | 'invalid_route'
  /** No trusted route binding for the route gateway (permanent). */
  | 'no_trusted_route_binding'
  /** Payload exceeded the byte bound before decoding (permanent). */
  | 'payload_too_large'
  /** Payload is not valid UTF-8 (permanent; distinct from invalid JSON). */
  | 'invalid_utf8'
  /** Shared-contract violation incl. invalid JSON (permanent). */
  | 'invalid_message'
  /** Device clock beyond the fixed 120 s future bound (permanent). */
  | 'clock_future'
  /** No accepted enrollment match (permanent). */
  | 'not_enrolled'
  /** Authority resolver threw or returned malformed output — retry, no ack. */
  | 'authority_unavailable'
  /** Store unavailable: open outer transaction or store error — retry, no ack. */
  | 'store_unavailable';

export interface TelemetryIngressResult {
  readonly kind: TelemetryIngressResultKind;
  /** True: acknowledge the delivery to the broker (QoS1 fulfilled/dropped). */
  readonly ack: boolean;
  /** True: no redelivery can change this outcome (false only for retry). */
  readonly terminal: boolean;
  /** Gateway extracted from the validated route, when known. */
  readonly gatewayId: string | null;
  /** Payload size in bytes as delivered. */
  readonly payloadBytes: number;
  /** Store outcome when the store was reached (ids/hashes only, sanitized). */
  readonly store?: TelemetryIngestOutcome;
}

export interface TelemetryIngressOptions {
  readonly db: OtaDatabase;
  /** Configured MQTT root (validated through the shared contract). */
  readonly root: string;
  readonly resolveAuthority: GatewayAuthorityResolver;
}

export type TelemetryIngressHandler = (delivery: TelemetryDelivery) => TelemetryIngressResult;

const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true });

/**
 * Extract the gateway from an exact telemetry route, using the shared
 * contract as the single source of route truth: the topic must equal
 * gatewayMqttRoute(root, gateway, 'telemetry').topic. Anything else
 * (other channel, wildcard root, extra/missing levels, bad id shape)
 * yields null — no alternate route format is ever accepted.
 */
function extractRouteGateway(root: string, topic: string): string | null {
  const prefix = `${root}/v1/gateways/`;
  if (!topic.startsWith(prefix)) {
    return null;
  }
  const rest = topic.slice(prefix.length);
  const slash = rest.lastIndexOf('/');
  if (slash === -1 || rest.slice(slash + 1) !== 'telemetry') {
    return null;
  }
  const gatewayId = rest.slice(0, slash);
  // DEVICE_ID_PATTERN mirrors the shared expectLowercaseId rule; the exact
  // equality check below re-uses the shared contract itself.
  if (!DEVICE_ID_PATTERN.test(gatewayId)) {
    return null;
  }
  return gatewayMqttRoute(root, gatewayId, 'telemetry').topic === topic ? gatewayId : null;
}

/**
 * Shape guard on RESOLVER OUTPUT (never a payload check). Called inside the
 * guarded authority path, which classifies its TypeError as
 * authority_unavailable; construction/argument misuse stays thrown.
 */
function assertAuthorityShape(gatewayId: string, authority: GatewayAuthority): void {
  const boot = authority.authoritativeBootId;
  if (boot !== null && (typeof boot !== 'string' || !BOOT_ID_PATTERN.test(boot))) {
    throw new TypeError(
      `resolveAuthority(${gatewayId}): authoritativeBootId must be 16 lowercase hex characters or null`,
    );
  }
  if (!Array.isArray(authority.enrollments)) {
    throw new TypeError(`resolveAuthority(${gatewayId}): enrollments must be an array`);
  }
}

/**
 * Build the delivery handler. The root is validated once through the
 * shared contract (wildcards/empty levels rejected); db and resolver are
 * captured, never replaced. The returned handler is synchronous: when it
 * returns an ack-able result, the committed data is already durably
 * visible in the store (better-sqlite3 transactions), so handing the ack
 * to the broker afterwards can never acknowledge un-persisted data.
 */
export function createTelemetryIngress(options: TelemetryIngressOptions): TelemetryIngressHandler {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('createTelemetryIngress: options object required');
  }
  if (typeof options.resolveAuthority !== 'function') {
    throw new TypeError('createTelemetryIngress: resolveAuthority must be a function');
  }
  // Root validation stays centralized in the shared contract; an invalid
  // configured root is a deployment error and must fail at construction.
  gatewayMqttRoute(options.root, 'gw-001', 'telemetry');

  const { db, root, resolveAuthority } = options;

  return function handleDelivery(delivery: TelemetryDelivery): TelemetryIngressResult {
    if (
      delivery === null ||
      typeof delivery !== 'object' ||
      typeof delivery.topic !== 'string' ||
      !(delivery.payload instanceof Uint8Array) ||
      typeof delivery.retained !== 'boolean' ||
      !Number.isSafeInteger(delivery.receivedAtMs)
    ) {
      throw new TypeError('telemetry delivery: topic, payload (Uint8Array), retained and safe-integer receivedAtMs are required');
    }
    const payloadBytes = delivery.payload.byteLength;

    // 1. concrete route (shared contract; nothing is decoded yet)
    const gatewayId = extractRouteGateway(root, delivery.topic);
    if (gatewayId === null) {
      return { kind: 'invalid_route', ack: true, terminal: true, gatewayId: null, payloadBytes };
    }

    // 2. retained deliveries are rejected before any parsing or lookup
    if (delivery.retained) {
      return { kind: 'retained', ack: true, terminal: true, gatewayId, payloadBytes };
    }

    // 3. trusted route binding for the ROUTE gateway (authority never
    //    comes from the payload). Resolver failure is transient: retry.
    let resolved: GatewayAuthority | undefined;
    try {
      resolved = resolveAuthority(gatewayId);
      if (resolved !== undefined && resolved !== null) {
        // validated INSIDE the guarded path: a malformed result is a
        // classified retry, never a thrown error and never ACK-able
        assertAuthorityShape(gatewayId, resolved);
      }
    } catch {
      return { kind: 'authority_unavailable', ack: false, terminal: false, gatewayId, payloadBytes };
    }
    if (resolved === undefined || resolved === null) {
      return { kind: 'no_trusted_route_binding', ack: true, terminal: true, gatewayId, payloadBytes };
    }

    // 4. bound payload bytes BEFORE any decoding
    if (payloadBytes > MAX_TELEMETRY_PAYLOAD_BYTES) {
      return { kind: 'payload_too_large', ack: true, terminal: true, gatewayId, payloadBytes };
    }

    // 5. strict UTF-8: invalid bytes are their own rejection class,
    //    distinct from JSON/contract violations handled by the store
    let text: string;
    try {
      text = UTF8_STRICT.decode(delivery.payload);
    } catch {
      return { kind: 'invalid_utf8', ack: true, terminal: true, gatewayId, payloadBytes };
    }

    // 6. store (contract validation stays centralized there). An open outer
    //    transaction is refused BEFORE any write: better-sqlite3 would nest
    //    the store's immediate transaction as a savepoint inside the
    //    caller's, so 'committed' would not be durable and an ACK could
    //    acknowledge data the caller's ROLLBACK then discards. A store
    //    exception (busy/locked/I-O) is likewise transient: retry, no ack.
    if (db.inTransaction) {
      return { kind: 'store_unavailable', ack: false, terminal: false, gatewayId, payloadBytes };
    }
    let store: TelemetryIngestOutcome;
    try {
      store = ingestGatewayTelemetry(
        db,
        {
          root,
          topic: delivery.topic,
          retained: false, // retained deliveries never reach the store
          receivedAtMs: delivery.receivedAtMs,
          authoritativeBootId: resolved.authoritativeBootId,
          enrollments: resolved.enrollments,
        },
        text,
      );
    } catch {
      return { kind: 'store_unavailable', ack: false, terminal: false, gatewayId, payloadBytes };
    }

    switch (store.kind) {
      case 'stored':
        return { kind: 'committed', ack: true, terminal: true, gatewayId, payloadBytes, store };
      case 'duplicate':
        return { kind: 'duplicate', ack: true, terminal: true, gatewayId, payloadBytes, store };
      case 'conflict':
        return { kind: 'conflict', ack: true, terminal: true, gatewayId, payloadBytes, store };
      case 'rejected':
        // store reasons: invalid_message | clock_future | not_enrolled
        // (retained is impossible here — pre-checked above)
        return {
          kind: store.reason,
          ack: true,
          terminal: true,
          gatewayId,
          payloadBytes,
          store,
        };
    }
  };
}
