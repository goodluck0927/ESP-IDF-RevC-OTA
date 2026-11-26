/**
 * Broker-to-ingress session coordinator (design §7 handshake, §8.1 command
 * envelope, §11.1 ingestion; workplan W4-MQTT-SESSION): composes the
 * accepted building blocks — gateway-boot-authority (challenge/confirm
 * state machine), telemetry-ingress (store + manual-ack decision) and the
 * shared route/parse contracts — behind a SMALL TYPED TRANSPORT BOUNDARY
 * that a concrete MQTT 5 client adapter can implement without its built-in
 * auto-ACK racing the commit.
 *
 * TRANSPORT BOUNDARY (GatewayMqttTransport): the caller owns TLS, ACLs,
 * the wire client, reconnect policy and the STABLE client id of the
 * persistent session. connect() resolves only on a verified CONNACK;
 * subscribe() only on SUBACK granting EXACTLY QoS1; publish() only on
 * PUBACK; onDelivery installs the single delivery handler whose packets
 * carry the exact publisher RETAIN flag (MQTT 5 Retain As Published = 1)
 * plus a transport-receive UTC timestamp and a MANUAL ack() — adapters
 * MUST NOT auto-ack. subscribe/publish are bounded (adapters reject when
 * their in-flight window is full); this module additionally keeps AT MOST
 * ONE in-flight publish and never queues challenges, so session-side
 * backpressure is structurally bounded.
 *
 * SESSION LIFECYCLE (generations): every start(), stop() and wire-loss
 * notification bumps a generation counter. A start cycle checkpoints the
 * generation after EVERY awaited transport step — connect and subscribe,
 * in success AND in failure, before any state change, revoke, teardown
 * disconnect, challenge issue or publish effect — and aborts as
 * 'superseded' with NO effects once a newer cycle owns the session, so a
 * late CONNACK/SUBACK/PUBACK resolution (success or rejection) from an old
 * cycle can never revoke a replacement's confirmed boot, disconnect its
 * transport or clear its publish ownership. The transport callbacks are
 * generation-guarded closures: a captured stale delivery handler neither
 * processes nor acks, and a captured stale disconnect listener is ignored.
 * start() (re)establishes in order: connect -> revoke ALL gateway
 * authority -> 'subscribing' (deliveries already process, see TRANSPORT
 * ORDERING) -> subscribe ONLY the exact registered status and telemetry
 * routes at QoS1 (a failure of the CURRENT cycle fails closed: disconnect,
 * revoke, no command published) -> 'connected' -> one request_status
 * challenge per registered gateway, published SERIALLY, each awaited to
 * PUBACK; a failed issue/build records the gateway in issueFailures, a
 * failed publish revokes that gateway's challenge (fail closed) into
 * publishFailures, and the loop continues. wire loss and stop() revoke all
 * authority, clear the transport callbacks and reset challenge publish
 * ownership.
 *
 * TRANSPORT ORDERING CONTRACT: connect() resolving MEANS CONNACK has been
 * verified, and from that moment the adapter may deliver packets on the
 * persistent session's re-established subscriptions (the queued QoS1
 * backlog drains immediately, before the SUBACKs of the new subscribe
 * round-trip). The session therefore processes deliveries from the
 * 'subscribing' state: telemetry is ingested as no-authority
 * history (the authority was just revoked) and acks — no queueing, no
 * waiting on SUBACK — while status replies find no pending challenge yet
 * and terminal-drop. SUBACK QoS1 verification gates ONLY command
 * publication. Transport rejections model timeouts/nacks and take the
 * fail-closed paths above; a promise that never settles simply leaves the
 * cycle at its checkpoint, and the generation guard makes the stale
 * resolution inert whenever it lands.
 *
 * CLOCK GUARDS: the monotonic clock is validated by the boot authority at
 * issue and the UTC wall clock is validated here and in
 * buildRequestStatusCommand (non-negative safe integer with a
 * representable expiry), so a malformed wall read can never serialize
 * null or unrepresentable issued_at_ms/expires_at_ms into a command
 * envelope. Issue/build/publish errors are reported as bounded sanitized
 * outcomes (issueFailures / issue_failed / publish_failed) — start() and
 * rechallenge() never reject on clock failures.
 *
 * PACKET PROCESSING (handleDelivery) waits for required storage commits. It
 * routes by the exact configured topic (unrouted topics are terminal
 * drops), then (a) telemetry -> the accepted ingress with this session's
 * trusted authority resolver, returning the ingress ack decision verbatim
 * (ack after committed or terminal outcomes, never on retry kinds like an
 * open DB transaction or store/authority outage); (b) status -> strict
 * byte bound, strict UTF-8 and the shared parser (which also enforces the
 * topic/source identity match), then the boot authority, which is the
 * ONLY writer of authoritativeBootId — ACKs, telemetry, inventory and
 * unsolicited or retained status never set a boot. Retained status frames
 * are terminal drops. The single non-terminal status rejection is
 * clock_invalid (the authority deliberately preserved the challenge), so
 * those deliveries are NOT acked and the broker redelivers once the
 * monotonic clock is usable again. Transport/clock/DB failures that
 * cannot be classified fail closed as session_error with NO ack and no
 * state change. Outcomes are bounded, sanitized classifications plus the
 * already-sanitized ingress/boot results — never raw packet contents.
 *
 * TIME MODEL: the challenge window stays on the caller's MONOTONIC clock
 * inside the boot authority (transport read time is never device wall
 * time). UTC (wallNow) is populated ONLY in the request_status command
 * envelope (issued_at_ms/expires_at_ms rendering for the device) and in
 * the transport receive timestamps handed to the telemetry ingress.
 *
 * PRODUCTION SCOPE: command publication is limited to request_status on
 * each gateway's exact commands route — no actuation, no ACK handling, no
 * device-side command state tracking (§8.2 downstream). The envelope is
 * assembled here per the §8.1 standard shape (target_boot_id null:
 * request_status is valid for an unknown boot; config_version/lease_id
 * null: no configuration or lease expectation; source 'service'); no
 * shared command contract parser exists yet, so this builder is the
 * single authority for the shape and must stay aligned with §8.1.
 */
import { gatewayMqttRoute, parseGatewayStatusAtTopic, ContractError } from './contracts-api.ts';
import type { GatewayStatus } from './contracts-api.ts';
import type { OtaDatabase } from './db.ts';
import type { Storage } from './storage.ts';
import {
  BOOT_CHALLENGE_COMMAND,
  BOOT_CONFIRMATION_WINDOW_MS,
  createGatewayBootAuthority,
  type BootChallenge,
  type GatewayBootState,
  type GatewayBootStatusOutcome,
  type GatewayRegistration,
} from './gateway-boot-authority.ts';
import {
  createTelemetryIngress,
  type TelemetryIngressResult,
} from './telemetry-ingress.ts';

/** Transport-level status bound, checked in BYTES before decoding (mirrors the contract JSON limit). */
export const MAX_STATUS_PAYLOAD_BYTES = 16_384;

/** Command source label for backend-issued challenges (§13.2: 后端生成source). */
export const SESSION_COMMAND_SOURCE = 'service';

// ---------------------------------------------------------------------------
// transport boundary
// ---------------------------------------------------------------------------

/** One received QoS1 packet as observed by the transport (manual ack, exact RETAIN, UTC receive time). */
export interface MqttTransportPacket {
  readonly topic: string;
  readonly payload: Uint8Array;
  /** Exact RETAIN flag as published (MQTT 5 Retain As Published = 1 on our subscriptions). */
  readonly retained: boolean;
  /** Transport receive time in UTC epoch milliseconds (never device wall time). */
  readonly receivedAtMs: number;
  /** Manual QoS1 acknowledgment; adapters MUST NOT auto-ack before this is called. */
  ack(): void;
}

export interface MqttTransportSubscribeOptions {
  readonly topic: string;
  readonly qos: 1;
}

export interface MqttTransportPublishOptions {
  readonly topic: string;
  readonly payload: Uint8Array;
  readonly qos: 1;
  readonly retain: false;
}

/**
 * Minimal transport surface for a Node MQTT 5 client with a persistent
 * session. The caller owns TLS/ACL, the wire client, reconnect policy and
 * the stable client id. Bounded in-flight subscribe/publish (reject, do
 * not queue) is an adapter obligation; this session never exceeds one
 * in-flight publish itself.
 */
export interface GatewayMqttTransport {
  /** Stable client id of the persistent session (composed by the caller). */
  readonly clientId: string;
  /**
   * Install the ONE delivery handler; registering a new handler replaces
   * (revokes) the previous one, and null clears it. Adapters must invoke
   * it only for packets on this session's subscriptions and await completion
   * before interpreting a missing ACK as a request for redelivery.
   */
  onDelivery(handler: ((packet: MqttTransportPacket) => void | Promise<void>) | null): void;
  /** Optional wire-loss notification; the session invalidates authority when fired. */
  onTransportDisconnected?(listener: (() => void) | null): void;
  /** Resolve only on verified CONNACK; reject on any connection failure. */
  connect(): Promise<void>;
  /** Best-effort wire disconnect. */
  disconnect(): Promise<void>;
  /** Resolve only on SUBACK granting exactly QoS1 for the topic; reject otherwise. */
  subscribe(options: MqttTransportSubscribeOptions): Promise<void>;
  /** Resolve only on the matching PUBACK; reject on timeout/nack. */
  publish(options: MqttTransportPublishOptions): Promise<void>;
}

// ---------------------------------------------------------------------------
// session types
// ---------------------------------------------------------------------------

export interface GatewayMqttSessionOptions {
  /** Configured MQTT root (validated through the shared contract). */
  readonly root: string;
  /** Finite trusted gateway registry (validated by the boot authority). */
  readonly gateways: readonly GatewayRegistration[];
  /** Existing storage handed to the telemetry ingress. */
  readonly db: Storage | OtaDatabase;
  readonly transport: GatewayMqttTransport;
  /** MONOTONIC clock (ms) for the challenge window — the authority's only time source. */
  readonly monotonicNow: () => number;
  /** UTC wall clock (ms) for the command envelope rendering ONLY. */
  readonly wallNow: () => number;
  /** Schedule a later boot challenge on a trusted online announcement. */
  readonly onStatusAnnouncement?: (gatewayId: string) => void;
}

/** Pure-data delivery handed to {@link GatewayMqttSession.handleDelivery} (transport packets satisfy it structurally). */
export interface SessionDeliveryInput {
  readonly topic: string;
  readonly payload: Uint8Array;
  readonly retained: boolean;
  readonly receivedAtMs: number;
}

export type SessionDeliveryChannel = 'status' | 'telemetry' | 'unrouted';

export type SessionDeliveryReason =
  /** Routed and handled by the ingress or the boot authority. */
  | 'processed'
  /** Not one of this session's exact subscribed routes: terminal drop. */
  | 'unknown_route'
  /** Session not connected: retry (redelivery after reconnect), no ack. */
  | 'not_connected'
  /** Status payload exceeded the byte bound before decoding: terminal drop. */
  | 'status_payload_too_large'
  /** Status bytes are not strict UTF-8: terminal drop. */
  | 'status_invalid_utf8'
  /** Status violated the shared contract (topic/source/envelope/fields): terminal drop. */
  | 'status_invalid_message'
  /** Unclassifiable clock/DB/internal failure: fail closed, retry without ack. */
  | 'session_error';

export interface SessionDeliveryOutcome {
  readonly channel: SessionDeliveryChannel;
  /** True: the wiring manual-ACKs the delivery; false: retry via broker redelivery. */
  readonly ack: boolean;
  readonly reason: SessionDeliveryReason;
  /** Telemetry ingress result (sanitized) when the packet reached the ingress. */
  readonly telemetry?: TelemetryIngressResult;
  /** Boot authority outcome (sanitized) when the packet reached the authority. */
  readonly boot?: GatewayBootStatusOutcome;
  readonly statusAnnouncementGatewayId?: string;
}

export type GatewayMqttSessionState =
  | 'idle' | 'connecting' | 'subscribing' | 'connected' | 'disconnected' | 'stopped' | 'failed';

export interface GatewayMqttSessionSnapshot {
  readonly state: GatewayMqttSessionState;
  readonly generation: number;
  readonly subscriptions: readonly MqttTransportSubscribeOptions[];
  readonly gateways: readonly GatewayBootState[];
}

export type GatewayMqttSessionStartResult =
  | { readonly kind: 'started'; readonly generation: number; readonly challenged: readonly string[]; readonly publishFailures: readonly string[]; readonly issueFailures: readonly string[] }
  | { readonly kind: 'connect_failed'; readonly generation: number }
  | { readonly kind: 'subscribe_failed'; readonly generation: number; readonly topic: string }
  | { readonly kind: 'superseded'; readonly generation: number };

export type GatewayMqttRechallengeResult =
  | { readonly kind: 'issued'; readonly generation: number; readonly command_id: string; readonly topic: string }
  | { readonly kind: 'busy'; readonly generation: number }
  | { readonly kind: 'not_connected'; readonly generation: number }
  | { readonly kind: 'unknown_gateway'; readonly generation: number }
  | { readonly kind: 'issue_failed'; readonly generation: number }
  | { readonly kind: 'publish_failed'; readonly generation: number }
  | { readonly kind: 'superseded'; readonly generation: number };

export interface GatewayMqttSession {
  readonly root: string;
  /** Process a delivery and await any required commit before deciding its ACK. */
  handleDelivery(packet: SessionDeliveryInput): Promise<SessionDeliveryOutcome>;
  /** (Re)establish the session: connect, revoke, subscribe exactly, challenge every gateway. */
  start(): Promise<GatewayMqttSessionStartResult>;
  /** Trusted explicit re-challenge of ONE gateway (replaces its pending challenge). */
  rechallenge(gatewayId: string): Promise<GatewayMqttRechallengeResult>;
  /** Shutdown: supersede, revoke authority, revoke transport callbacks, disconnect. */
  stop(): Promise<void>;
  /** Sanitized inspection snapshot. */
  getSnapshot(): GatewayMqttSessionSnapshot;
}

const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true });

/**
 * Build the §8.1 standard request_status command envelope for one
 * challenge. The device-side wall rendering (issued_at_ms/expires_at_ms)
 * comes from the UTC clock; server-side acceptance of the reply stays on
 * the authority's MONOTONIC deadline, which is authoritative.
 */
export function buildRequestStatusCommand(challenge: BootChallenge, wallNowMs: number): string {
  if (typeof wallNowMs !== 'number' || !Number.isSafeInteger(wallNowMs) || wallNowMs < 0) {
    throw new TypeError('buildRequestStatusCommand: wallNowMs must be a non-negative safe integer (UTC ms)');
  }
  const expiresAtMs = wallNowMs + BOOT_CONFIRMATION_WINDOW_MS;
  if (!Number.isSafeInteger(expiresAtMs)) {
    throw new TypeError('buildRequestStatusCommand: expiry is unrepresentable at the given wall clock');
  }
  return JSON.stringify({
    schema_version: 1,
    command_id: challenge.command_id,
    target_id: challenge.gateway_id,
    target_boot_id: null, // request_status is valid for an unknown boot (§7)
    command: BOOT_CHALLENGE_COMMAND,
    params: {},
    issued_at_ms: wallNowMs,
    expires_at_ms: expiresAtMs,
    config_version: null, // no configuration expectation for a status read
    lease_id: null,
    source: SESSION_COMMAND_SOURCE,
  });
}

/**
 * Create the session coordinator. The boot authority and the telemetry
 * ingress are constructed immediately from the trusted registry (their
 * constructors perform the deep registry validation); no transport call
 * happens until start().
 */
export function createGatewayMqttSession(options: GatewayMqttSessionOptions): GatewayMqttSession {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('createGatewayMqttSession: options object required');
  }
  if (options.transport === null || typeof options.transport !== 'object') {
    throw new TypeError('createGatewayMqttSession: transport object required');
  }
  if (typeof options.transport.connect !== 'function' ||
      typeof options.transport.disconnect !== 'function' ||
      typeof options.transport.subscribe !== 'function' ||
      typeof options.transport.publish !== 'function' ||
      typeof options.transport.onDelivery !== 'function') {
    throw new TypeError('createGatewayMqttSession: transport must implement connect/disconnect/subscribe/publish/onDelivery');
  }
  if (typeof options.monotonicNow !== 'function' || typeof options.wallNow !== 'function') {
    throw new TypeError('createGatewayMqttSession: monotonicNow and wallNow must be functions');
  }
  // Root validation stays centralized in the shared route contract.
  gatewayMqttRoute(options.root, 'gw-001', 'status');

  const { root, transport, monotonicNow, wallNow } = options;
  const authority = createGatewayBootAuthority({ root, gateways: options.gateways, now: monotonicNow });
  const gatewayIds = options.gateways.map((registration) => registration.gatewayId);

  // exact route table: only these topics are ever routed or subscribed
  const routes = new Map<string, { gatewayId: string; channel: 'status' | 'telemetry' }>();
  const subscriptions: MqttTransportSubscribeOptions[] = [];
  for (const gatewayId of gatewayIds) {
    for (const channel of ['status', 'telemetry'] as const) {
      const topic = gatewayMqttRoute(root, gatewayId, channel).topic;
      routes.set(topic, { gatewayId, channel });
      subscriptions.push({ topic, qos: 1 });
    }
  }

  let generation = 0;
  let state: GatewayMqttSessionState = 'idle';
  let publishOwnerGeneration: number | null = null; // generation-scoped in-flight challenge ownership

  const activeDeliveries = new Set<Promise<void>>();
  const bootRevisions = new Map<string, number>();
  function advanceBootRevision(gatewayId: string): void {
    bootRevisions.set(gatewayId, (bootRevisions.get(gatewayId) ?? 0) + 1);
  }
  function revokeGateway(gatewayId: string): void {
    authority.revoke(gatewayId);
    advanceBootRevision(gatewayId);
  }
  function revokeAll(): void {
    for (const gatewayId of gatewayIds) revokeGateway(gatewayId);
  }

  const ingressHandle = createTelemetryIngress({
    db: options.db,
    root,
    resolveAuthority(gatewayId) {
      const resolved = authority.resolveGatewayAuthority(gatewayId);
      if (resolved === undefined) return undefined;
      const capturedGeneration = generation;
      const capturedRevision = bootRevisions.get(gatewayId);
      return {
        ...resolved,
        isCurrent: () => generation === capturedGeneration && bootRevisions.get(gatewayId) === capturedRevision,
      };
    },
  });

  function snapshot(): GatewayMqttSessionSnapshot {
    return Object.freeze({
      state,
      generation,
      subscriptions: Object.freeze([...subscriptions]),
      // ids come from the same registrations the authority was built from,
      // so every lookup resolves (the null case is unreachable here)
      gateways: Object.freeze(
        gatewayIds.map((gatewayId) => authority.getGatewayState(gatewayId) as GatewayBootState),
      ),
    });
  }

  /**
   * Issue and serialize one challenge, or null on a guarded clock failure
   * (broken monotonic issue read or malformed/unrepresentable wall UTC):
   * callers report a sanitized bounded failure instead of throwing.
   */
  function buildChallenge(gatewayId: string): { challenge: BootChallenge; payload: Uint8Array } | null {
    try {
      const challenge = authority.issueChallenge(gatewayId); // fresh crypto UUID
      const payload = Buffer.from(buildRequestStatusCommand(challenge, wallNow()), 'utf8');
      return { challenge, payload };
    } catch {
      return null;
    }
  }

  /** Publish with GENERATION-SCOPED ownership of the single in-flight slot. */
  async function publishPayload(topic: string, payload: Uint8Array, myGeneration: number): Promise<void> {
    publishOwnerGeneration = myGeneration; // the current cycle owns the slot
    try {
      await transport.publish({ topic, payload, qos: 1, retain: false });
    } finally {
      // a newer lifecycle change already reset or re-owns the slot: leave it
      if (publishOwnerGeneration === myGeneration) {
        publishOwnerGeneration = null;
      }
    }
  }

  async function start(): Promise<GatewayMqttSessionStartResult> {
    const myGeneration = ++generation;
    state = 'connecting';
    publishOwnerGeneration = null; // lifecycle change: stale publishes lose ownership
    // generation-guarded callbacks: a captured stale delivery handler
    // neither processes nor acks, and a stale wire-loss listener is ignored
    transport.onDelivery(async (packet) => {
      if (generation !== myGeneration) {
        return; // stale wiring: never process or ack into a replacement
      }
      const delivery = handleDelivery(packet).then((outcome) => {
        if (generation !== myGeneration || !outcome.ack) return;
        packet.ack(); // manual QoS1 ack only after committed/terminal outcomes
        if (generation === myGeneration && outcome.statusAnnouncementGatewayId !== undefined) {
          options.onStatusAnnouncement?.(outcome.statusAnnouncementGatewayId);
        }
      });
      activeDeliveries.add(delivery);
      try {
        await delivery;
      } finally {
        activeDeliveries.delete(delivery);
      }
    });
    transport.onTransportDisconnected?.(() => {
      if (generation !== myGeneration) {
        return; // stale wire-loss notification: the replacement owns the session
      }
      generation += 1;
      state = 'disconnected';
      publishOwnerGeneration = null;
      revokeAll();
    });
    try {
      await transport.connect();
    } catch {
      if (generation !== myGeneration) {
        return { kind: 'superseded', generation: myGeneration }; // no revoke, no state, no teardown
      }
      state = 'failed';
      revokeAll();
      return { kind: 'connect_failed', generation: myGeneration };
    }
    if (generation !== myGeneration) {
      return { kind: 'superseded', generation: myGeneration };
    }
    // reestablishing: no boot from a previous connection may survive
    revokeAll();
    state = 'subscribing'; // CONNACK verified: backlog deliveries process from here
    for (const spec of subscriptions) {
      try {
        await transport.subscribe(spec); // QoS1 grant is a transport precondition
      } catch {
        if (generation !== myGeneration) {
          return { kind: 'superseded', generation: myGeneration }; // no revoke, no teardown
        }
        state = 'failed';
        revokeAll();
        try {
          await transport.disconnect();
        } catch {
          // best-effort teardown; the failed start is already reported
        }
        return { kind: 'subscribe_failed', generation: myGeneration, topic: spec.topic };
      }
      if (generation !== myGeneration) {
        return { kind: 'superseded', generation: myGeneration };
      }
    }
    state = 'connected';
    const challenged: string[] = [];
    const publishFailures: string[] = [];
    const issueFailures: string[] = [];
    for (const gatewayId of gatewayIds) {
      if (generation !== myGeneration) {
        return { kind: 'superseded', generation: myGeneration };
      }
      const built = buildChallenge(gatewayId);
      if (built === null) {
        revokeGateway(gatewayId); // fail closed: never serialized, never published
        issueFailures.push(gatewayId);
        continue;
      }
      try {
        await publishPayload(built.challenge.topic, built.payload, myGeneration); // serial, bounded
      } catch {
        if (generation !== myGeneration) {
          return { kind: 'superseded', generation: myGeneration }; // never revoke a replacement's boot
        }
        revokeGateway(gatewayId); // fail closed: the challenge never reached the wire
        publishFailures.push(gatewayId);
        continue;
      }
      if (generation !== myGeneration) {
        return { kind: 'superseded', generation: myGeneration };
      }
      challenged.push(gatewayId);
    }
    return {
      kind: 'started',
      generation: myGeneration,
      challenged: Object.freeze(challenged),
      publishFailures: Object.freeze(publishFailures),
      issueFailures: Object.freeze(issueFailures),
    };
  }

  async function rechallenge(gatewayId: string): Promise<GatewayMqttRechallengeResult> {
    if (!routes.has(gatewayMqttRoute(root, gatewayId, 'status').topic)) {
      return { kind: 'unknown_gateway', generation };
    }
    if (state !== 'connected') {
      return { kind: 'not_connected', generation };
    }
    if (publishOwnerGeneration !== null) {
      return { kind: 'busy', generation }; // bounded: reject rather than queue
    }
    const myGeneration = generation;
    const built = buildChallenge(gatewayId); // replaces the prior challenge
    if (built === null) {
      revokeGateway(gatewayId); // fail closed: never serialized, never published
      return { kind: 'issue_failed', generation: myGeneration };
    }
    try {
      await publishPayload(built.challenge.topic, built.payload, myGeneration);
    } catch {
      if (generation !== myGeneration) {
        return { kind: 'superseded', generation: myGeneration }; // never revoke a replacement's boot
      }
      revokeGateway(gatewayId); // fail closed
      return { kind: 'publish_failed', generation: myGeneration };
    }
    if (generation !== myGeneration) {
      return { kind: 'superseded', generation: myGeneration };
    }
    return { kind: 'issued', generation: myGeneration, command_id: built.challenge.command_id, topic: built.challenge.topic };
  }

  async function stop(): Promise<void> {
    generation += 1;
    state = 'stopped';
    publishOwnerGeneration = null; // lifecycle change: stale publishes lose ownership
    revokeAll();
    transport.onDelivery(null); // revoke our callbacks on shutdown
    transport.onTransportDisconnected?.(null);
    try {
      await transport.disconnect();
    } catch {
      // best-effort teardown; the session is already inert
    }
    await Promise.allSettled(activeDeliveries);
  }

  async function handleDelivery(packet: SessionDeliveryInput): Promise<SessionDeliveryOutcome> {
    if (
      packet === null ||
      typeof packet !== 'object' ||
      typeof packet.topic !== 'string' ||
      !(packet.payload instanceof Uint8Array) ||
      typeof packet.retained !== 'boolean' ||
      !Number.isSafeInteger(packet.receivedAtMs) ||
      packet.receivedAtMs < 0
    ) {
      throw new TypeError('session delivery: topic, payload (Uint8Array), retained and non-negative safe-integer receivedAtMs are required');
    }
    const route = routes.get(packet.topic);
    if (route === undefined) {
      return { channel: 'unrouted', ack: true, reason: 'unknown_route' };
    }
    if (state !== 'subscribing' && state !== 'connected') {
      // from verified CONNACK ('subscribing') onward deliveries process —
      // telemetry commits as no-authority history during the SUBACK wait;
      // before that (or after loss/stop) they wait for redelivery
      return { channel: route.channel, ack: false, reason: 'not_connected' };
    }
    if (route.channel === 'telemetry') {
      const deliveryGeneration = generation;
      try {
        const telemetry = await ingressHandle({
          topic: packet.topic,
          payload: packet.payload,
          retained: packet.retained,
          receivedAtMs: packet.receivedAtMs,
        });
        if (deliveryGeneration !== generation) {
          return { channel: 'telemetry', ack: false, reason: 'not_connected' };
        }
        return { channel: 'telemetry', ack: telemetry.ack, reason: 'processed', telemetry };
      } catch {
        return { channel: 'telemetry', ack: false, reason: 'session_error' };
      }
    }
    try {
      if (packet.payload.byteLength > MAX_STATUS_PAYLOAD_BYTES) {
        return { channel: 'status', ack: true, reason: 'status_payload_too_large' };
      }
      let text: string;
      try {
        text = UTF8_STRICT.decode(packet.payload);
      } catch {
        return { channel: 'status', ack: true, reason: 'status_invalid_utf8' };
      }
      let status: GatewayStatus;
      try {
        status = parseGatewayStatusAtTopic(root, packet.topic, text); // enforces topic/source identity
      } catch (error) {
        if (error instanceof ContractError) {
          return { channel: 'status', ack: true, reason: 'status_invalid_message' }; // permanent
        }
        throw error; // unclassifiable: outer catch fails closed
      }
      const previousBoot = authority.resolveGatewayAuthority(route.gatewayId)?.authoritativeBootId;
      const boot = authority.handleStatusDelivery({ topic: packet.topic, status, retained: packet.retained });
      if (boot.kind === 'confirmed' && boot.boot_id !== previousBoot) advanceBootRevision(route.gatewayId);
      // every status outcome is terminal EXCEPT clock_invalid: the authority
      // deliberately preserved the challenge, so let the broker redeliver
      const ack = !(boot.kind === 'rejected' && boot.reason === 'clock_invalid');
      // A periodic snapshot for the current boot needs no new challenge.
      // An announcement can also be a reconnect by the same boot, which needs
      // a new challenge before it can resume telemetry.
      if (ack && !packet.retained && status.online && status.reply_to === undefined &&
          (status.heartbeat !== true ||
           authority.resolveGatewayAuthority(status.source_id)?.authoritativeBootId !== status.boot_id)) {
        return { channel: 'status', ack, reason: 'processed', boot, statusAnnouncementGatewayId: status.source_id };
      }
      return { channel: 'status', ack, reason: 'processed', boot };
    } catch {
      return { channel: 'status', ack: false, reason: 'session_error' };
    }
  }

  return Object.freeze({
    root,
    handleDelivery,
    start,
    rechallenge,
    stop,
    getSnapshot: snapshot,
  });
}
