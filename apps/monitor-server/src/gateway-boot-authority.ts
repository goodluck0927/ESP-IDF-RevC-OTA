/**
 * Trusted C3 boot confirmation authority (design §7 request_status
 * challenge; workplan W4-BOOT): decides the authoritativeBootId that the
 * accepted telemetry ingress (telemetry-ingress.ts) consumes through its
 * GatewayAuthority resolver.
 *
 * MODEL: a trusted caller registers a FINITE set of gateways with their
 * trusted enrollments (built from trusted local configuration or, later,
 * the database — never from public messages). Boot confirmation is started
 * ONLY by an explicit trusted challenge issue (design §7: 首次登记、重连和
 * boot 变化均执行此握手): one request_status challenge per gateway, where
 * a new issue REPLACES the prior challenge, with a 3000 ms confirmation
 * window measured on the caller-supplied MONOTONIC clock. A dedicated
 * handler then confirms the boot only from a status that (in order) matches
 * the exact configured status route for its claimed gateway identity, is
 * non-retained, reports the gateway online, answers the CURRENT pending
 * command UUID via reply_to, and arrives while now() <= deadline; the
 * challenge is consumed exactly once and authoritativeBootId is set to the
 * status boot_id. Incoming telemetry, inventory, ACKs and unsolicited
 * status never (re)assign the current boot; an explicit trusted revoke()
 * is the only way to clear pending/current state (reconnect workflows).
 *
 * TRUST PRECONDITION: the caller's deliveries must come through a
 * broker-enforced ACL that restricts each gateway credential to its own
 * registered topics (design §7: 不能把任意自填 source_id 当作认证身份).
 * This module additionally keys every decision on the exact configured
 * Topic + the parsed status identity, but it does not itself inspect
 * publisher credentials — production wiring must supply the ACL-backed
 * session. Outcomes are sanitized closed classifications (ids and reasons
 * only): no payloads, error text or credentials.
 *
 * TIME MODEL: the confirmation window uses ONLY the monotonic clock given
 * at construction. Issue time, deadline and the acceptance check are all
 * monotonic reads; the device wall clock (status.timestamp_ms) is never
 * consulted, so transport read time and device time are never conflated —
 * a skewed device clock can neither open nor close a challenge. The exact
 * deadline is accepted (now() == deadlineMs) and so is a read exactly at
 * issue time; anything later than the deadline is expired. Clock reads
 * FAIL CLOSED: a delivery-time read that is non-finite, non-integer,
 * negative, outside the safe-integer range, or earlier than the challenge's
 * issue time (a non-monotonic read — a stale pre-issue response) is
 * rejected as 'clock_invalid' with the challenge and boot preserved, never
 * silently treated as in-window. An invalid read on the trusted issue path
 * (including an unrepresentable deadline) is a programming error that
 * throws BEFORE any prior challenge is replaced.
 *
 * PROGRAMMING ERRORS vs RUNTIME RESULTS: invalid construction options
 * (root, clock, duplicate or cross-gateway registrations), malformed
 * delivery arguments, and invalid clock reads on the trusted issue path
 * throw — they are caller bugs. Everything observed at delivery time —
 * topics, statuses, command UUIDs and delivery-time clock reads — is a
 * closed rejection outcome, so a bad delivery can never throw or mutate
 * trusted state. Command ids come from node:crypto randomUUID only (no
 * external injection): fresh, collision-resistant UUIDs, so a stale old
 * response can never match a later challenge's id.
 *
 * SECURITY RESIDUAL (review finding M-3, assessed 2026-12): the server-side
 * hardenings a captured confirmation can be checked against are already in
 * place — (1) the challenge is CONSUMED on first confirm (one-time use), so
 * replaying the same status payload hits no_pending_challenge; (2) command
 * ids are fresh unguessable UUIDs per issue, so a captured confirm never
 * matches any later challenge; (3) retained, offline and wrong-command
 * replies are rejected outright; and (4) the MQTT session layer revokes ALL
 * pending deliveries on every reconnect, wire loss and stop
 * (gateway-mqtt-session.ts generation guard), so no challenge outlives the
 * connection it was issued on. Binding confirms to the publisher's
 * connection/session id was evaluated and REJECTED as a no-op: the service
 * receives every gateway publish through its own single subscription
 * connection, so a connection id cannot distinguish publishers — only the
 * broker ACL (the TRUST PRECONDITION above) can, and it already gates who
 * may publish on the status route. Remaining exposure: WITHIN the 3 s
 * window, a party that can read the ACL-protected commands topic (or
 * capture the genuine reply in flight) can forge a status with an
 * arbitrary boot_id, because the status payload carries no integrity
 * binding to the challenge. Closing that requires a coordinated firmware +
 * protocol change — an HMAC over (command_id || boot_id) keyed with a
 * per-gateway secret distributed at enrollment — and is deliberately NOT
 * attempted here: server-side-only changes cannot authenticate the
 * boot_id, and the firmware flows must not break. The 3 s window bounds
 * the exposure.
 *
 * OUT OF SCOPE (downstream production wiring): publishing the
 * request_status command (the returned {@link BootChallenge} carries the
 * command id and exact commands topic a publisher needs; the command body
 * itself is the command-protocol slice), ACK handling, live MQTT
 * subscriptions, automatic re-challenging or challenge queues, dead-letter
 * and metrics publication, lease revocation, and persistence of confirmed
 * boots across restarts. The A05 store, ingress and M0 OTA surface are
 * untouched read-only dependencies.
 */
import { randomUUID } from 'node:crypto';
import { gatewayMqttRoute } from './contracts-api.ts';
import type { GatewayStatus } from './contracts-api.ts';
import type { GatewayAuthority, GatewayAuthorityResolver } from './telemetry-ingress.ts';
import type { TrustedEnrollment } from './telemetry-store.ts';

/** Design §7 default challenge window: 默认 3 秒内匹配才建立当前 boot。 */
export const BOOT_CONFIRMATION_WINDOW_MS = 3_000;

/** The single command this authority issues (design §8.1 C3 command set). */
export const BOOT_CHALLENGE_COMMAND = 'request_status';

/** One registered gateway: trusted enrollments plus mutable boot state. */
export interface GatewayRegistration {
  readonly gatewayId: string;
  readonly enrollments: readonly TrustedEnrollment[];
}

export interface GatewayBootAuthorityOptions {
  /** Configured MQTT root (validated through the shared contract). */
  readonly root: string;
  /** Finite trusted registry; duplicates and foreign enrollments are config errors. */
  readonly gateways: readonly GatewayRegistration[];
  /** Caller-supplied MONOTONIC clock in ms — the only time source used. */
  readonly now: () => number;
}

/**
 * Everything a trusted publisher needs to issue one request_status
 * challenge: the exact commands topic for the gateway and the command UUID
 * the device must echo back in reply_to of a non-retained status.
 */
export interface BootChallenge {
  readonly gateway_id: string;
  readonly command: typeof BOOT_CHALLENGE_COMMAND;
  readonly command_id: string;
  /** Exact `${root}/v1/gateways/<gateway>/commands` route to publish on. */
  readonly topic: string;
  readonly qos: 1;
  readonly issuedAtMs: number;
  readonly deadlineMs: number;
}

/** Sanitized inspection snapshot of one gateway's boot state. */
export interface GatewayBootState {
  readonly gateway_id: string;
  readonly authoritativeBootId: string | null;
  readonly pendingChallenge: BootChallenge | null;
}

/** One parsed status as delivered by the (ACL-backed) transport. */
export interface GatewayStatusDelivery {
  /** Exact topic the status arrived on. */
  readonly topic: string;
  /** Status already parsed through the shared contract parser. */
  readonly status: GatewayStatus;
  /** Broker RETAIN flag; retained status can never confirm a boot (§7). */
  readonly retained: boolean;
}

export type GatewayBootRejectReason =
  /** Gateway is not part of the trusted registry. */
  | 'unknown_gateway'
  /** Not the exact configured status route for the claimed gateway identity. */
  | 'topic_mismatch'
  /** Retained delivery — restored state, not a fresh confirmation (§7). */
  | 'retained'
  /** Status reports the gateway offline. */
  | 'offline'
  /** Nothing pending: pre-issue, already consumed (replay), replaced or revoked. */
  | 'no_pending_challenge'
  /** reply_to (or its absence) does not answer the CURRENT pending command UUID. */
  | 'wrong_command'
  /** Monotonic now() passed the challenge deadline. */
  | 'expired'
  /** Delivery-time clock read malformed (non-finite/non-integer/negative/unrepresentable) or earlier than issue (non-monotonic). */
  | 'clock_invalid';

export type GatewayBootStatusOutcome =
  | {
    readonly kind: 'confirmed';
    readonly gateway_id: string;
    readonly boot_id: string;
    readonly command_id: string;
    readonly confirmedAtMs: number;
  }
  | {
    readonly kind: 'rejected';
    readonly reason: GatewayBootRejectReason;
    readonly gateway_id: string | null;
  };

export interface GatewayBootAuthority {
  readonly root: string;
  /** Resolver directly compatible with createTelemetryIngress options. */
  readonly resolveGatewayAuthority: GatewayAuthorityResolver;
  /** Trusted: issue (or replace) this gateway's single pending challenge. */
  issueChallenge(gatewayId: string): BootChallenge;
  /** Trusted: clear stale pending AND current state; false for unknown gateways. */
  revoke(gatewayId: string): boolean;
  /** Bounded inspection: null for gateways outside the finite registry. */
  getGatewayState(gatewayId: string): GatewayBootState | null;
  /** Verify and consume one delivered status against the current challenge. */
  handleStatusDelivery(delivery: GatewayStatusDelivery): GatewayBootStatusOutcome;
}

interface GatewayEntry {
  readonly enrollments: readonly TrustedEnrollment[];
  authoritativeBootId: string | null;
  pending: BootChallenge | null;
}

function rejected(reason: GatewayBootRejectReason, gatewayId: string | null): GatewayBootStatusOutcome {
  return { kind: 'rejected', reason, gateway_id: gatewayId };
}

/**
 * Build the authority. The registry is fixed and finite at construction
 * (re-registration is a new authority), so both internal maps stay bounded
 * by the configured gateway set: challenges exist only for registered
 * gateways, at most one each. Invalid construction options (root, clock,
 * duplicate or cross-gateway enrollments) are programming/config errors
 * and throw; everything observed at delivery time is a closed outcome.
 */
export function createGatewayBootAuthority(options: GatewayBootAuthorityOptions): GatewayBootAuthority {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('createGatewayBootAuthority: options object required');
  }
  if (typeof options.now !== 'function') {
    throw new TypeError('createGatewayBootAuthority: now must be a monotonic clock function');
  }
  if (!Array.isArray(options.gateways)) {
    throw new TypeError('createGatewayBootAuthority: gateways must be a finite array of registrations');
  }
  // Root and id validation stay centralized in the shared route contract.
  gatewayMqttRoute(options.root, 'gw-001', 'status');

  const gateways = new Map<string, GatewayEntry>();
  for (const registration of options.gateways) {
    if (registration === null || typeof registration !== 'object' || typeof registration.gatewayId !== 'string') {
      throw new TypeError('createGatewayBootAuthority: each registration needs a string gatewayId');
    }
    gatewayMqttRoute(options.root, registration.gatewayId, 'status'); // id shape via shared contract
    if (gateways.has(registration.gatewayId)) {
      throw new TypeError(`createGatewayBootAuthority: duplicate registration for ${registration.gatewayId}`);
    }
    if (!Array.isArray(registration.enrollments)) {
      throw new TypeError(`createGatewayBootAuthority: enrollments for ${registration.gatewayId} must be an array`);
    }
    for (const enrollment of registration.enrollments) {
      if (enrollment === null || typeof enrollment !== 'object' || enrollment.gateway_id !== registration.gatewayId) {
        throw new TypeError(
          `createGatewayBootAuthority: enrollments for ${registration.gatewayId} must carry that gateway_id`,
        );
      }
    }
    gateways.set(registration.gatewayId, {
      // scalar copy per enrollment, then freeze: later mutations of the
      // caller's objects (or of returned entries) can never alter eligibility
      enrollments: Object.freeze(
        registration.enrollments.map((enrollment: TrustedEnrollment) => Object.freeze({ ...enrollment })),
      ),
      authoritativeBootId: null, // boots are NEVER seeded: confirmation is the only source
      pending: null,
    });
  }

  const { root, now } = options;

  function resolveGatewayAuthority(gatewayId: string): GatewayAuthority | undefined {
    const entry = gateways.get(gatewayId);
    if (entry === undefined) {
      return undefined; // unknown gateway: no binding, no enrollment table
    }
    return Object.freeze({ authoritativeBootId: entry.authoritativeBootId, enrollments: entry.enrollments });
  }

  function issueChallenge(gatewayId: string): BootChallenge {
    const entry = gateways.get(gatewayId);
    if (entry === undefined) {
      throw new Error(`gateway-boot-authority: cannot challenge unregistered gateway ${JSON.stringify(gatewayId)}`);
    }
    // trusted-path clock read: malformed values are programming errors and
    // throw BEFORE the prior challenge is replaced (state is preserved)
    const issuedAtMs = now();
    if (typeof issuedAtMs !== 'number' || !Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0) {
      throw new Error(
        `gateway-boot-authority: issueChallenge clock read must be a non-negative safe integer (monotonic ms), got ${String(issuedAtMs)}`,
      );
    }
    const deadlineMs = issuedAtMs + BOOT_CONFIRMATION_WINDOW_MS;
    if (!Number.isSafeInteger(deadlineMs)) {
      throw new Error(`gateway-boot-authority: issueChallenge deadline is unrepresentable at now()=${issuedAtMs}`);
    }
    const route = gatewayMqttRoute(root, gatewayId, 'commands');
    const challenge: BootChallenge = Object.freeze({
      gateway_id: gatewayId,
      command: BOOT_CHALLENGE_COMMAND,
      command_id: randomUUID(), // fresh crypto UUID: a stale response cannot match a later challenge
      topic: route.topic,
      qos: route.qos,
      issuedAtMs,
      deadlineMs,
    });
    entry.pending = challenge; // a new issue REPLACES the prior challenge
    return challenge;
  }

  function revoke(gatewayId: string): boolean {
    const entry = gateways.get(gatewayId);
    if (entry === undefined) {
      return false;
    }
    entry.pending = null;
    entry.authoritativeBootId = null; // trusted reconnect: stale current state goes too
    return true;
  }

  function getGatewayState(gatewayId: string): GatewayBootState | null {
    const entry = gateways.get(gatewayId);
    if (entry === undefined) {
      return null;
    }
    return Object.freeze({
      gateway_id: gatewayId,
      authoritativeBootId: entry.authoritativeBootId,
      pendingChallenge: entry.pending,
    });
  }

  function handleStatusDelivery(delivery: GatewayStatusDelivery): GatewayBootStatusOutcome {
    if (
      delivery === null ||
      typeof delivery !== 'object' ||
      typeof delivery.topic !== 'string' ||
      typeof delivery.retained !== 'boolean' ||
      delivery.status === null ||
      typeof delivery.status !== 'object' ||
      typeof delivery.status.source_id !== 'string' ||
      typeof delivery.status.boot_id !== 'string' ||
      typeof delivery.status.online !== 'boolean'
    ) {
      throw new TypeError('gateway status delivery: topic, retained and a parsed status (source_id/boot_id/online) are required');
    }
    const status = delivery.status;
    const observedAtMs = now(); // single monotonic read decides the window
    // the read itself must be usable; malformed reads FAIL CLOSED (never
    // silently in-window) — applied once the pending challenge is known
    const clockUsable = typeof observedAtMs === 'number' && Number.isSafeInteger(observedAtMs) && observedAtMs >= 0;

    // 1. exact configured status route for the claimed identity (other
    //    roots, other gateways and topic/payload identity splits fail here)
    if (delivery.topic !== gatewayMqttRoute(root, status.source_id, 'status').topic) {
      return rejected('topic_mismatch', status.source_id);
    }
    // 2. retained status is restored state, never a fresh confirmation (§7)
    if (delivery.retained) {
      return rejected('retained', status.source_id);
    }
    // 3. an offline gateway cannot confirm its boot
    if (!status.online) {
      return rejected('offline', status.source_id);
    }
    // 4. the gateway must be part of the trusted registry
    const entry = gateways.get(status.source_id);
    if (entry === undefined) {
      return rejected('unknown_gateway', status.source_id);
    }
    // 5-7. current pending challenge, exact command UUID, monotonic deadline
    const pending = entry.pending;
    if (pending === null) {
      return rejected('no_pending_challenge', status.source_id);
    }
    if (!clockUsable || observedAtMs < pending.issuedAtMs) {
      // malformed or non-monotonic (pre-issue) read: a stale response can
      // never ride a broken clock; state is preserved, never consumed
      return rejected('clock_invalid', status.source_id);
    }
    if (status.reply_to !== pending.command_id) {
      return rejected('wrong_command', status.source_id);
    }
    if (observedAtMs > pending.deadlineMs) {
      return rejected('expired', status.source_id); // exact deadline accepted, later rejected
    }

    // consume exactly once, then (re)assign the authoritative boot
    entry.pending = null;
    entry.authoritativeBootId = status.boot_id;
    return Object.freeze({
      kind: 'confirmed',
      gateway_id: status.source_id,
      boot_id: status.boot_id,
      command_id: pending.command_id,
      confirmedAtMs: observedAtMs,
    });
  }

  return Object.freeze({ root, resolveGatewayAuthority, issueChallenge, revoke, getGatewayState, handleStatusDelivery });
}
