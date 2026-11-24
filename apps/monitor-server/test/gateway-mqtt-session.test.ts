/**
 * Broker-to-ingress session coordinator tests (design §7/§8.1/§11.1;
 * workplan W4-MQTT-SESSION). All tests run fully OFFLINE against a
 * scripted fake transport; the coordinator's real loopback broker belongs
 * to the subsequent wire-adapter composition.
 *
 * Covers: exact route/QoS1 subscription requirements with commands only
 * after SUBACK-level success; connect -> challenge -> status reply ->
 * confirmed boot -> telemetry promotion through the accepted ingress;
 * malformed/oversize/cross-gateway/replayed/retained status handling and
 * the clock_invalid retry exception; retry without manual ack on an open
 * DB transaction or connection loss; publish failure revocation and the
 * bounded (busy, never queued) rechallenge; superseded generations
 * (wire loss, restart, stop during pending start); and callback revocation
 * on shutdown with the wiring acking only ack-able outcomes. Review r2
 * adds: stale captured callbacks cannot process/ack or disconnect a
 * replacement; late SUBACK/PUBACK rejections from superseded cycles have
 * no effects; invalid monotonic/wall clocks never reject start/rechallenge
 * (sanitized issueFailures/issue_failed, revoked pending challenges); and
 * QoS1 backlog delivered between verified CONNACK and SUBACK commits as
 * no-authority history with a manual ack after commit.
 *
 * Modeled transport assumptions: connect resolves only on verified
 * CONNACK, subscribe only on a QoS1 SUBACK grant, publish only on PUBACK,
 * deliveries carry the exact publisher RETAIN flag (MQTT 5 RAP=1) plus a
 * transport UTC receive time and a manual ack, and the adapter never
 * auto-acks. Run with the Node v26 local-addon hook (better-sqlite3).
 */
import { strict as assert } from 'node:assert';
import test from 'node:test';
import Database from 'better-sqlite3';
import {
  createGatewayMqttSession,
  MAX_STATUS_PAYLOAD_BYTES,
  type GatewayMqttTransport,
  type MqttTransportPacket,
  type MqttTransportPublishOptions,
  type MqttTransportSubscribeOptions,
  type SessionDeliveryInput,
  type SessionDeliveryOutcome,
} from '../src/gateway-mqtt-session.ts';
import { gatewayMqttRoute, type GatewayChannel } from '../src/contracts-api.ts';
import { applySchemaMigrations } from '../src/db.ts';
import { asStorage, type Storage, type StorageValue } from '../src/storage.ts';
import {
  getDeviceLatestRow,
  type TelemetryIngestOutcome,
  type TrustedEnrollment,
} from '../src/telemetry-store.ts';
import type { GatewayRegistration } from '../src/gateway-boot-authority.ts';

const ROOT = 'test-fixtures/revc';
const BOOT_A = '8f67b2a0c1d345ee';
const DEVICE = 'gw-001/modbus/3/9600/2';
const T0 = 1_800_000_000_000;
const RECEIVED_AT = T0 + 100_000;
const WALL = T0 + 50_000;
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const ENROLLMENT: TrustedEnrollment = {
  gateway_id: 'gw-001',
  device_id: DEVICE,
  profile_id: 'tastek_th',
  profile_version: '1.0.0',
  accepted_interval_ms: 200,
  status: 'accepted',
};

const GATEWAYS: readonly GatewayRegistration[] = [
  { gatewayId: 'gw-001', enrollments: [ENROLLMENT] },
  { gatewayId: 'gw-002', enrollments: [] },
];

function topicFor(gatewayId: string, channel: GatewayChannel): string {
  return gatewayMqttRoute(ROOT, gatewayId, channel).topic;
}

/** Scripted offline transport: recorded calls, deferred gates, scripted failures. */
class FakeTransport implements GatewayMqttTransport {
  readonly clientId = 'fake-session-client';
  connected = false;
  deliveryHandler: Parameters<GatewayMqttTransport['onDelivery']>[0] = null;
  disconnectListener: (() => void) | null = null;
  readonly subscriptions: MqttTransportSubscribeOptions[] = [];
  readonly publishes: MqttTransportPublishOptions[] = [];
  readonly events: string[] = [];
  connectShouldFail = false;
  readonly failSubscribeTopics = new Set<string>();
  failNextPublishes = 0;
  holdConnect = false;
  holdPublish = false;
  private heldConnects: Array<() => void> = [];
  private heldPublishes: Array<() => void> = [];

  onDelivery(handler: Parameters<GatewayMqttTransport['onDelivery']>[0]): void {
    this.deliveryHandler = handler;
  }

  onTransportDisconnected(listener: (() => void) | null): void {
    this.disconnectListener = listener;
  }

  async connect(): Promise<void> {
    this.events.push('connect');
    if (this.holdConnect) {
      await new Promise<void>((resolve) => this.heldConnects.push(resolve));
    }
    if (this.connectShouldFail) {
      throw new Error('CONNACK refused');
    }
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.events.push('disconnect');
    this.connected = false;
  }

  async subscribe(options: MqttTransportSubscribeOptions): Promise<void> {
    if (options.qos !== 1) {
      throw new Error('SUBACK granted qos 0');
    }
    if (this.failSubscribeTopics.has(options.topic)) {
      throw new Error(`SUBACK failure for ${options.topic}`);
    }
    this.subscriptions.push({ ...options });
    this.events.push(`subscribe:${options.topic}`);
  }

  async publish(options: MqttTransportPublishOptions): Promise<void> {
    this.events.push(`publish:${options.topic}`);
    if (this.failNextPublishes > 0) {
      this.failNextPublishes -= 1;
      throw new Error('PUBACK timeout');
    }
    this.publishes.push({ ...options });
    if (this.holdPublish) {
      await new Promise<void>((resolve) => this.heldPublishes.push(resolve));
    }
  }

  releaseConnects(): void {
    for (const resolve of this.heldConnects.splice(0)) resolve();
  }

  releaseHeldPublishes(): void {
    for (const resolve of this.heldPublishes.splice(0)) resolve();
  }

  /** Deliver one packet through the installed wiring; returns whether it was manual-acked. */
  async push(topic: string, payload: Uint8Array, opts: { retained?: boolean } = {}): Promise<boolean> {
    if (this.deliveryHandler === null) {
      throw new Error('no delivery handler installed');
    }
    let acked = false;
    await this.deliveryHandler({
      topic,
      payload,
      retained: opts.retained ?? false,
      receivedAtMs: RECEIVED_AT,
      ack: () => {
        acked = true;
      },
    });
    return acked;
  }
}

interface Harness {
  ses: ReturnType<typeof createGatewayMqttSession>;
  db: Database.Database;
  transport: FakeTransport;
  clock: { value: number };
  wall: { value: number };
  close(): void;
}

interface SessionOverrides {
  transport?: FakeTransport;
  wrapStorage?: (storage: Storage) => Storage;
}

function session(overrides: SessionOverrides = {}): Harness {
  const db = new Database(':memory:');
  applySchemaMigrations(db);
  const transport = overrides.transport ?? new FakeTransport();
  const clock = { value: 10_000 };
  const wall = { value: WALL };
  const ses = createGatewayMqttSession({
    root: ROOT,
    gateways: GATEWAYS,
    db: overrides.wrapStorage?.(asStorage(db)) ?? db,
    transport,
    monotonicNow: () => clock.value,
    wallNow: () => wall.value,
  });
  return { ses, db, transport, clock, wall, close: () => db.close() };
}

async function started(overrides: SessionOverrides = {}): Promise<Harness> {
  const h = session(overrides);
  const result = await h.ses.start();
  assert.equal(result.kind, 'started');
  return h;
}

function statusMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const seq = (overrides.seq as number | undefined) ?? 5;
  const boot = (overrides.boot_id as string | undefined) ?? BOOT_A;
  const gatewayId = (overrides.source_id as string | undefined) ?? 'gw-001';
  return {
    schema_version: 1,
    message_id: `${gatewayId}:${boot}:${seq}`,
    source_id: gatewayId,
    boot_id: boot,
    seq,
    timestamp_ms: null,
    clock_synced: false,
    uptime_ms: seq * 1000,
    online: true,
    wifi_rssi: -60,
    free_heap: 102400,
    firmware_version: '0.1.2',
    profile_version: '1.0.0',
    read_failures: 0,
    cache_depth: 0,
    dropped_samples: 0,
    reset_reason: 'POWERON',
    queue_depth: 0,
    queue_oldest_age_ms: 0,
    devices: [],
    ...overrides,
  };
}

function statusPacket(overrides: Record<string, unknown> = {}, opts: { retained?: boolean } = {}): SessionDeliveryInput {
  return {
    topic: topicFor('gw-001', 'status'),
    payload: Buffer.from(JSON.stringify(statusMessage(overrides)), 'utf8'),
    retained: opts.retained ?? false,
    receivedAtMs: RECEIVED_AT,
  };
}

function wire(seq: number): Record<string, unknown> {
  return {
    schema_version: 1,
    message_id: `gw-001:${BOOT_A}:${seq}`,
    source_id: 'gw-001',
    boot_id: BOOT_A,
    seq,
    timestamp_ms: T0 + seq * 200,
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
  };
}

function telemetryPacket(seq: number): SessionDeliveryInput {
  return {
    topic: topicFor('gw-001', 'telemetry'),
    payload: Buffer.from(JSON.stringify(wire(seq)), 'utf8'),
    retained: false,
    receivedAtMs: RECEIVED_AT,
  };
}

function firstCommandOf(h: Harness, index = 0): { command_id: string; [field: string]: unknown } {
  const publish = h.transport.publishes[index];
  assert.ok(publish !== undefined, 'expected a published command');
  return JSON.parse(Buffer.from(publish.payload).toString('utf8')) as { command_id: string; [field: string]: unknown };
}

function storedOf(outcome: SessionDeliveryOutcome): Extract<TelemetryIngestOutcome, { kind: 'stored' }> {
  assert.equal(outcome.telemetry?.store?.kind, 'stored');
  return outcome.telemetry?.store as Extract<TelemetryIngestOutcome, { kind: 'stored' }>;
}

async function confirmGw001(h: Harness): Promise<void> {
  const command = firstCommandOf(h);
  h.clock.value = 11_000;
  const outcome = await h.ses.handleDelivery(statusPacket({ reply_to: command.command_id }));
  assert.equal(outcome.boot?.kind, 'confirmed');
}

// ---------------------------------------------------------------------------
// subscription requirements and lifecycle order
// ---------------------------------------------------------------------------

test('start subscribes exactly the registered status/telemetry routes at QoS1 before any command', async () => {
  const h = await started();
  try {
    assert.deepEqual(
      h.transport.subscriptions.map((spec) => `${spec.topic}|${spec.qos}`).sort(),
      [
        `${topicFor('gw-001', 'status')}|1`,
        `${topicFor('gw-001', 'telemetry')}|1`,
        `${topicFor('gw-002', 'status')}|1`,
        `${topicFor('gw-002', 'telemetry')}|1`,
      ].sort(),
    );
    for (const spec of h.transport.subscriptions) {
      assert.ok(!/[+#]/.test(spec.topic), 'no wildcard subscriptions');
      assert.match(spec.topic, /\/(status|telemetry)$/); // never commands/acks/inventory/online
    }
    // commands were published only after every subscription completed
    const lastSubscribe = h.transport.events.map((e) => e.startsWith('subscribe:')).lastIndexOf(true);
    const firstPublish = h.transport.events.findIndex((e) => e.startsWith('publish:'));
    assert.ok(lastSubscribe >= 0 && firstPublish > lastSubscribe);
    assert.equal(h.transport.publishes.length, 2); // one request_status per registered gateway
  } finally {
    h.close();
  }
});

test('connect or subscribe failure fails closed: disconnect, revoked authority, no command published', async () => {
  const connectFailed = session();
  connectFailed.transport.connectShouldFail = true;
  try {
    const result = await connectFailed.ses.start();
    assert.equal(result.kind, 'connect_failed');
    assert.equal(connectFailed.transport.publishes.length, 0);
    assert.equal(connectFailed.ses.getSnapshot().state, 'failed');
  } finally {
    connectFailed.close();
  }

  const subscribeFailed = session();
  subscribeFailed.transport.failSubscribeTopics.add(topicFor('gw-002', 'telemetry'));
  try {
    const result = await subscribeFailed.ses.start();
    assert.equal(result.kind, 'subscribe_failed');
    if (result.kind === 'subscribe_failed') {
      assert.equal(result.topic, topicFor('gw-002', 'telemetry'));
    }
    assert.equal(subscribeFailed.transport.publishes.length, 0); // QoS1 success gates every command
    assert.equal(subscribeFailed.transport.connected, false); // best-effort disconnect ran
    const snap = subscribeFailed.ses.getSnapshot();
    for (const gateway of snap.gateways) {
      assert.equal(gateway.pendingChallenge, null);
      assert.equal(gateway.authoritativeBootId, null);
    }
  } finally {
    subscribeFailed.close();
  }
});

// ---------------------------------------------------------------------------
// connect -> issue -> response -> latest
// ---------------------------------------------------------------------------

test('connect -> challenge envelope -> status reply -> confirmed boot -> telemetry promotes latest', async () => {
  const h = await started();
  try {
    const command = firstCommandOf(h);
    assert.equal(command.schema_version, 1);
    assert.equal(command.command, 'request_status');
    assert.equal(command.target_id, 'gw-001');
    assert.equal(command.target_boot_id, null); // request_status tolerates an unknown boot
    assert.deepEqual(command.params, {});
    assert.equal(command.issued_at_ms, WALL); // UTC only in the envelope
    assert.equal(command.expires_at_ms, WALL + 3_000);
    assert.equal(command.config_version, null);
    assert.equal(command.lease_id, null);
    assert.equal(command.source, 'service');
    assert.match(command.command_id, UUID_SHAPE); // fresh crypto UUID
    const publish = h.transport.publishes[0];
    assert.ok(publish !== undefined);
    assert.equal(publish.topic, topicFor('gw-001', 'commands'));
    assert.equal(publish.qos, 1);
    assert.equal(publish.retain, false);

    // telemetry before confirmation: history only, acked
    const pre = await h.ses.handleDelivery(telemetryPacket(1));
    assert.equal(pre.channel, 'telemetry');
    assert.equal(pre.telemetry?.kind, 'committed');
    assert.equal(storedOf(pre).historyOnly, true);
    assert.equal(pre.ack, true);
    assert.equal(getDeviceLatestRow(h.db, DEVICE), undefined);

    // status reply confirms the boot on the monotonic window (wall clock unused)
    h.clock.value = 11_000;
    const reply = await h.ses.handleDelivery(statusPacket({ reply_to: command.command_id }));
    assert.equal(reply.boot?.kind, 'confirmed');
    assert.equal(reply.ack, true);

    const heartbeat = await h.ses.handleDelivery(statusPacket({ boot_id: BOOT_A, heartbeat: true }));
    assert.equal(heartbeat.ack, true);
    assert.equal(heartbeat.statusAnnouncementGatewayId, undefined);
    const reconnect = await h.ses.handleDelivery(statusPacket({ boot_id: BOOT_A }));
    assert.equal(reconnect.statusAnnouncementGatewayId, 'gw-001');
    const reboot = await h.ses.handleDelivery(statusPacket({ boot_id: 'f123456789abcdef', heartbeat: true }));
    assert.equal(reboot.ack, true);
    assert.equal(reboot.statusAnnouncementGatewayId, 'gw-001');

    const post = await h.ses.handleDelivery(telemetryPacket(2));
    assert.equal(post.telemetry?.kind, 'committed');
    assert.equal(storedOf(post).promotedLatest, true);
    assert.equal(getDeviceLatestRow(h.db, DEVICE)?.boot_id, BOOT_A);
  } finally {
    h.close();
  }
});

// ---------------------------------------------------------------------------
// malformed / cross-gateway / replayed / retained / clock-invalid status
// ---------------------------------------------------------------------------

test('malformed status frames are terminal drops; cross-gateway identities never parse', async () => {
  const h = await started();
  try {
    const oversize = await h.ses.handleDelivery({
      topic: topicFor('gw-001', 'status'),
      payload: Buffer.alloc(MAX_STATUS_PAYLOAD_BYTES + 1, 0x20),
      retained: false,
      receivedAtMs: RECEIVED_AT,
    });
    assert.equal(oversize.reason, 'status_payload_too_large');
    assert.equal(oversize.ack, true);

    const invalidUtf8 = await h.ses.handleDelivery({
      topic: topicFor('gw-001', 'status'),
      payload: Buffer.from([0x7b, 0x22, 0x61, 0xff, 0x7d]),
      retained: false,
      receivedAtMs: RECEIVED_AT,
    });
    assert.equal(invalidUtf8.reason, 'status_invalid_utf8');
    assert.equal(invalidUtf8.ack, true);

    const invalidJson = await h.ses.handleDelivery({
      topic: topicFor('gw-001', 'status'),
      payload: Buffer.from('{"schema_version": 1, ', 'utf8'),
      retained: false,
      receivedAtMs: RECEIVED_AT,
    });
    assert.equal(invalidJson.reason, 'status_invalid_message');
    assert.equal(invalidJson.ack, true);

    // payload claims gw-002 while riding gw-001's exact status route
    const crossGateway = await h.ses.handleDelivery(
      statusPacket({ source_id: 'gw-002', message_id: `gw-002:${BOOT_A}:5`, reply_to: firstCommandOf(h).command_id }),
    );
    assert.equal(crossGateway.reason, 'status_invalid_message');
    assert.equal(crossGateway.ack, true);

    // unrouted topics are terminal drops
    const unrouted = await h.ses.handleDelivery({
      topic: topicFor('gw-001', 'acks'),
      payload: Buffer.from('{}', 'utf8'),
      retained: false,
      receivedAtMs: RECEIVED_AT,
    });
    assert.equal(unrouted.channel, 'unrouted');
    assert.equal(unrouted.reason, 'unknown_route');
    assert.equal(unrouted.ack, true);

    // nothing above consumed the challenge or confirmed a boot
    const snap = h.ses.getSnapshot();
    assert.notEqual(snap.gateways[0]?.pendingChallenge, null);
    assert.equal(snap.gateways[0]?.authoritativeBootId, null);
  } finally {
    h.close();
  }
});

test('retained frames cannot promote; replays are dead; clock_invalid is the only status retry', async () => {
  const h = await started();
  try {
    const command = firstCommandOf(h);
    // retained delivery of an otherwise perfect reply: terminal, challenge preserved
    const retained = await h.ses.handleDelivery(statusPacket({ reply_to: command.command_id }, { retained: true }));
    assert.equal(retained.boot?.kind, 'rejected');
    assert.equal(retained.boot?.reason, 'retained');
    assert.equal(retained.ack, true);
    assert.notEqual(h.ses.getSnapshot().gateways[0]?.pendingChallenge, null);

    // a broken monotonic clock fails closed WITHOUT ack (challenge preserved for redelivery)
    h.clock.value = Number.NaN;
    const broken = await h.ses.handleDelivery(statusPacket({ reply_to: command.command_id }));
    assert.equal(broken.boot?.kind, 'rejected');
    assert.equal(broken.boot?.reason, 'clock_invalid');
    assert.equal(broken.ack, false);

    // clock recovered: the redelivered same frame confirms
    h.clock.value = 12_000;
    const recovered = await h.ses.handleDelivery(statusPacket({ reply_to: command.command_id }));
    assert.equal(recovered.boot?.kind, 'confirmed');
    assert.equal(recovered.ack, true);

    // replay of the confirmed frame: consumed exactly once, terminal drop
    const replay = await h.ses.handleDelivery(statusPacket({ reply_to: command.command_id }));
    assert.equal(replay.boot?.kind, 'rejected');
    assert.equal(replay.boot?.reason, 'no_pending_challenge');
    assert.equal(replay.ack, true);
  } finally {
    h.close();
  }
});

// ---------------------------------------------------------------------------
// retry without ack: open DB transaction, connection loss
// ---------------------------------------------------------------------------

test('telemetry retries without ack on an open DB transaction; connection loss stops acking', async () => {
  const h = await started();
  try {
    await confirmGw001(h);

    h.db.exec('BEGIN');
    const busy = await h.ses.handleDelivery(telemetryPacket(5));
    assert.equal(busy.channel, 'telemetry');
    assert.equal(busy.telemetry?.kind, 'store_unavailable');
    assert.equal(busy.ack, false); // never ack a retryable outcome
    h.db.exec('ROLLBACK');

    const committed = await h.ses.handleDelivery(telemetryPacket(5));
    assert.equal(committed.telemetry?.kind, 'committed');
    assert.equal(committed.ack, true);

    // wire loss: authority invalidated, deliveries held for reconnect
    h.transport.disconnectListener?.();
    assert.equal(h.ses.getSnapshot().state, 'disconnected');
    const dropped = await h.ses.handleDelivery(telemetryPacket(6));
    assert.equal(dropped.reason, 'not_connected');
    assert.equal(dropped.ack, false);
    assert.equal(h.ses.getSnapshot().gateways[0]?.authoritativeBootId, null);
  } finally {
    h.close();
  }
});

// ---------------------------------------------------------------------------
// publish failure / revocation / bounded rechallenge
// ---------------------------------------------------------------------------

test('publish failures revoke their challenge; rechallenge is bounded, single-flight and revoking on failure', async () => {
  const h = session();
  h.transport.failNextPublishes = 1;
  try {
    const result = await h.ses.start();
    assert.equal(result.kind, 'started');
    if (result.kind === 'started') {
      assert.deepEqual(result.publishFailures, ['gw-001']); // fail closed, reported
      assert.deepEqual(result.challenged, ['gw-002']); // the loop continues bounded
    }
    let snap = h.ses.getSnapshot();
    assert.equal(snap.gateways[0]?.pendingChallenge, null); // never reached the wire
    assert.notEqual(snap.gateways[1]?.pendingChallenge, null);

    // explicit trusted rechallenge of the failed gateway
    const issued = await h.ses.rechallenge('gw-001');
    assert.equal(issued.kind, 'issued');
    if (issued.kind === 'issued') {
      assert.match(issued.command_id, UUID_SHAPE);
      assert.equal(issued.topic, topicFor('gw-001', 'commands'));
    }

    // bounded: a second rechallenge while one publish is in flight is rejected, never queued
    h.transport.holdPublish = true;
    const first = h.ses.rechallenge('gw-001');
    const busy = await h.ses.rechallenge('gw-001');
    assert.equal(busy.kind, 'busy');
    h.transport.releaseHeldPublishes();
    assert.equal((await first).kind, 'issued');
    assert.equal(h.transport.publishes.length, 3); // 1 (start, gw-002) + issued + held: no queue growth

    // a failing rechallenge revokes its challenge
    h.transport.failNextPublishes = 1;
    const failed = await h.ses.rechallenge('gw-001');
    assert.equal(failed.kind, 'publish_failed');
    snap = h.ses.getSnapshot();
    assert.equal(snap.gateways[0]?.pendingChallenge, null);
    assert.equal(snap.gateways[0]?.authoritativeBootId, null);

    // trusted misuse stays classified: unknown gateway / not connected
    assert.equal((await h.ses.rechallenge('gw-999')).kind, 'unknown_gateway');
    await h.ses.stop();
    assert.equal((await h.ses.rechallenge('gw-001')).kind, 'not_connected');
  } finally {
    h.close();
  }
});

// ---------------------------------------------------------------------------
// generations: wire loss, restart, stop
// ---------------------------------------------------------------------------

test('restart invalidates stale authority; old-generation replies die on the fresh command UUID', async () => {
  const h = await started();
  try {
    const oldCommand = firstCommandOf(h);
    h.transport.disconnectListener?.(); // wire loss
    assert.equal(h.ses.getSnapshot().state, 'disconnected');
    assert.equal(h.ses.getSnapshot().gateways[0]?.authoritativeBootId, null);

    const restarted = await h.ses.start(); // reestablishing
    assert.equal(restarted.kind, 'started');
    assert.equal(h.ses.getSnapshot().state, 'connected');
    const newCommand = firstCommandOf(h, 2); // gw-001's challenge of the second cycle
    assert.notEqual(newCommand.command_id, oldCommand.command_id); // fresh ids per generation
    assert.equal(h.transport.subscriptions.length, 8); // exact set re-subscribed

    // a stale reply from the old generation is a terminal wrong_command drop
    h.clock.value = 11_000;
    const stale = await h.ses.handleDelivery(statusPacket({ reply_to: oldCommand.command_id }));
    assert.equal(stale.boot?.kind, 'rejected');
    assert.equal(stale.boot?.reason, 'wrong_command');
    assert.equal(stale.ack, true);
    assert.equal(h.ses.getSnapshot().gateways[0]?.authoritativeBootId, null);

    // the current generation's reply confirms
    const fresh = await h.ses.handleDelivery(statusPacket({ reply_to: newCommand.command_id }));
    assert.equal(fresh.boot?.kind, 'confirmed');
  } finally {
    h.close();
  }
});

test('stop supersedes and revokes callbacks; a pending start aborts superseded without effects', async () => {
  const h = await started();
  try {
    assert.notEqual(h.transport.deliveryHandler, null);
    assert.notEqual(h.transport.disconnectListener, null);
    await h.ses.stop();
    assert.equal(h.transport.deliveryHandler, null); // callbacks revoked on shutdown
    assert.equal(h.transport.disconnectListener, null);
    assert.equal(h.transport.connected, false);
    assert.equal(h.ses.getSnapshot().state, 'stopped');
    const after = await h.ses.handleDelivery(telemetryPacket(7));
    assert.equal(after.reason, 'not_connected');
    assert.equal(after.ack, false);
  } finally {
    h.close();
  }

  const pending = session();
  pending.transport.holdConnect = true;
  try {
    const starting = pending.ses.start();
    await pending.ses.stop(); // supersedes the pending cycle
    pending.transport.releaseConnects();
    assert.equal((await starting).kind, 'superseded');
    assert.equal(pending.ses.getSnapshot().state, 'stopped'); // not overwritten by the aborted cycle
    assert.equal(pending.transport.publishes.length, 0); // no challenges escaped
    assert.equal(pending.transport.subscriptions.length, 0);
  } finally {
    pending.close();
  }
});

// ---------------------------------------------------------------------------
// wiring: manual ack only for ack-able outcomes
// ---------------------------------------------------------------------------

test('the transport wiring manual-acks committed and terminal outcomes only', async () => {
  const h = await started();
  try {
    await confirmGw001(h);
    assert.equal(await h.transport.push(topicFor('gw-001', 'telemetry'), Buffer.from(JSON.stringify(wire(3)), 'utf8')), true);

    h.db.exec('BEGIN');
    assert.equal(await h.transport.push(topicFor('gw-001', 'telemetry'), Buffer.from(JSON.stringify(wire(4)), 'utf8')), false);
    h.db.exec('ROLLBACK');
    assert.equal(await h.transport.push(topicFor('gw-001', 'telemetry'), Buffer.from(JSON.stringify(wire(4)), 'utf8')), true);

    // terminal status drop acks; unrouted topic acks; retained status acks
    assert.equal(await h.transport.push(topicFor('gw-001', 'status'), Buffer.from([0x7b, 0xff])), true);
    assert.equal(await h.transport.push(topicFor('gw-001', 'acks'), Buffer.from('{}', 'utf8')), true);
    assert.equal(
      await h.transport.push(topicFor('gw-001', 'status'), Buffer.from(JSON.stringify(statusMessage({ reply_to: firstCommandOf(h, 1).command_id })), 'utf8'), { retained: true }),
      true,
    );
    assert.equal(h.ses.getSnapshot().gateways[0]?.pendingChallenge, null); // consumed by nothing above
  } finally {
    h.close();
  }
});

// ---------------------------------------------------------------------------
// review r2 regressions: stale callbacks, late rejections, clock guards,
// backlog during the SUBACK wait
// ---------------------------------------------------------------------------

test('stale transport callbacks cannot process packets or disconnect the replacement', async () => {
  const h = await started();
  try {
    assert.ok(h.transport.deliveryHandler !== null);
    assert.ok(h.transport.disconnectListener !== null);
    const oldDelivery = h.transport.deliveryHandler;
    const oldDisconnect = h.transport.disconnectListener;
    await h.ses.start(); // replacement generation owns the session now
    const rowsBefore = (h.db.prepare('SELECT COUNT(*) AS n FROM telemetry_messages').get() as { n: number }).n;
    let acked = false;
    await oldDelivery({ ...telemetryPacket(901), ack: () => { acked = true; } });
    oldDisconnect();
    assert.equal(acked, false); // stale wiring neither processes nor acks
    const rowsAfter = (h.db.prepare('SELECT COUNT(*) AS n FROM telemetry_messages').get() as { n: number }).n;
    assert.equal(rowsAfter, rowsBefore); // nothing was committed through the stale handler
    assert.equal(h.ses.getSnapshot().state, 'connected'); // stale wire-loss ignored
  } finally {
    h.close();
  }
});

test('a late SUBACK rejection from an old start cannot touch the replacement', async () => {
  const h = session();
  try {
    let rejectOld: (() => void) | undefined;
    const original = h.transport.subscribe.bind(h.transport);
    h.transport.subscribe = (options) => {
      if (rejectOld) return original(options);
      return new Promise<void>((_, reject) => { rejectOld = () => reject(new Error('old SUBACK')); });
    };
    const old = h.ses.start();
    await Promise.resolve();
    const replacement = await h.ses.start();
    assert.equal(replacement.kind, 'started');
    const command = firstCommandOf(h);
    h.clock.value = 11_000;
    assert.equal((await h.ses.handleDelivery(statusPacket({ reply_to: command.command_id }))).boot?.kind, 'confirmed');
    rejectOld?.(); // the old cycle's subscribe finally rejects
    const result = await old;
    assert.equal(result.kind, 'superseded');
    assert.equal(h.transport.connected, true); // no teardown of the replacement
    assert.equal(h.ses.getSnapshot().gateways[0]?.authoritativeBootId, BOOT_A); // no revoke
  } finally {
    h.close();
  }
});

test('a late publish rejection cannot revoke a newer confirmed challenge', async () => {
  const h = await started();
  try {
    let rejectOld: (() => void) | undefined;
    const original = h.transport.publish.bind(h.transport);
    h.transport.publish = (options) => {
      if (rejectOld) return original(options);
      return new Promise<void>((_, reject) => { rejectOld = () => reject(new Error('old PUBACK')); });
    };
    const old = h.ses.rechallenge('gw-001');
    assert.equal((await h.ses.start()).kind, 'started'); // replacement generation
    const command = firstCommandOf(h, 2);
    h.clock.value = 11_000;
    assert.equal((await h.ses.handleDelivery(statusPacket({ reply_to: command.command_id }))).boot?.kind, 'confirmed');
    rejectOld?.(); // the old rechallenge's publish finally rejects
    const result = await old;
    assert.equal(result.kind, 'superseded');
    assert.equal(h.ses.getSnapshot().gateways[0]?.authoritativeBootId, BOOT_A); // never revoked by the stale cycle
  } finally {
    h.close();
  }
});

test('invalid challenge clocks never reject start/rechallenge and are reported sanitized', async () => {
  const h = session();
  try {
    h.clock.value = Number.NaN; // broken monotonic issue clock
    const result = await h.ses.start();
    assert.equal(result.kind, 'started');
    if (result.kind === 'started') {
      assert.deepEqual(result.issueFailures, ['gw-001', 'gw-002']); // bounded, sanitized
      assert.deepEqual(result.challenged, []);
      assert.deepEqual(result.publishFailures, []);
    }
    assert.equal(h.transport.publishes.length, 0); // nothing reached the wire

    h.clock.value = 10_000;
    await h.ses.start(); // healthy reestablishment
    h.wall.value = Number.NaN; // malformed wall UTC must not serialize null timestamps
    assert.equal((await h.ses.rechallenge('gw-001')).kind, 'issue_failed');
    h.wall.value = Number.MAX_SAFE_INTEGER; // expiry unrepresentable
    assert.equal((await h.ses.rechallenge('gw-001')).kind, 'issue_failed');
    assert.equal(h.ses.getSnapshot().gateways[0]?.pendingChallenge, null); // fail closed: never published
    h.wall.value = WALL;
    const issued = await h.ses.rechallenge('gw-001');
    assert.equal(issued.kind, 'issued');
    if (issued.kind === 'issued') {
      assert.match(issued.command_id, UUID_SHAPE);
    }
  } finally {
    h.close();
  }
});

test('pending QoS1 telemetry delivered during the SUBACK wait commits as history and acks', async () => {
  const h = session();
  try {
    const original = h.transport.subscribe.bind(h.transport);
    let observedAck: boolean | undefined;
    h.transport.subscribe = async (options) => {
      if (observedAck === undefined) {
        const packet = telemetryPacket(902); // backlog drains right after verified CONNACK
        observedAck = await h.transport.push(packet.topic, packet.payload);
      }
      return original(options);
    };
    assert.equal((await h.ses.start()).kind, 'started');
    assert.equal(observedAck, true); // committed and acked without queueing or waiting on SUBACK
    const rows = h.db.prepare('SELECT COUNT(*) AS n FROM telemetry_messages').get() as { n: number };
    const latest = h.db.prepare('SELECT COUNT(*) AS n FROM device_latest').get() as { n: number };
    assert.deepEqual({ rows: rows.n, latest: latest.n }, { rows: 1, latest: 0 }); // history only, no boot authority
  } finally {
    h.close();
  }
});


test('a boot change during the latest read fences promotion even if the boot ID returns', async () => {
  let reportLatestRead!: () => void;
  const latestRead = new Promise<void>((resolve) => { reportLatestRead = resolve; });
  let releaseLatestRead!: () => void;
  const readGate = new Promise<void>((resolve) => { releaseLatestRead = resolve; });
  const h = await started({
    wrapStorage: (storage) => ({
      ...storage,
      write(work) {
        return storage.write((tx) => work({
          ...tx,
          async get<T>(sql: string, ...params: StorageValue[]) {
            const row = await tx.get<T>(sql, ...params);
            if (sql.startsWith('SELECT * FROM device_latest')) {
              reportLatestRead();
              await readGate;
            }
            return row;
          },
        }));
      },
    }),
  });
  try {
    await confirmGw001(h);
    const delivery = h.ses.handleDelivery(telemetryPacket(3));
    await Promise.race([
      latestRead,
      delivery.then(() => assert.fail('delivery completed before reaching the latest read')),
    ]);
    for (const bootId of ['f123456789abcdef', BOOT_A]) {
      const challenge = await h.ses.rechallenge('gw-001');
      assert.equal(challenge.kind, 'issued');
      const status = statusPacket({ boot_id: bootId, reply_to: challenge.command_id });
      assert.equal((await h.ses.handleDelivery(status)).boot?.kind, 'confirmed');
    }
    releaseLatestRead();
    const result = await delivery;
    assert.equal(result.ack, true);
    assert.equal(storedOf(result).historyOnly, true);
    assert.equal(storedOf(result).promotedLatest, false);
    assert.equal(getDeviceLatestRow(h.db, DEVICE), undefined);
    assert.equal(storedOf(await h.ses.handleDelivery(telemetryPacket(4))).promotedLatest, true);
  } finally {
    releaseLatestRead();
    await asStorage(h.db).get('SELECT 1'); // drain an in-flight direct delivery on assertion failure
    await h.ses.stop();
    h.close();
  }
});
