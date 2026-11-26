/**
 * Trusted C3 boot confirmation authority tests (design §7 request_status
 * challenge; workplan W4-BOOT).
 *
 * Covers the regression matrix: an accepted enrolled correct-route
 * in-window non-retained challenged status confirms the boot exactly once;
 * other roots/gateways, split payload/topic identities and wrong command
 * UUIDs are rejected without state change; retained or offline statuses
 * never confirm; the exact monotonic deadline is accepted and anything
 * later is expired (device wall time is irrelevant to the window);
 * malformed or non-monotonic delivery clock reads fail closed as
 * clock_invalid with challenge/boot preserved, while invalid issue-path
 * clock reads are programming errors that never replace a prior challenge;
 * challenges are replaced per issue (fresh crypto UUIDs, no injection),
 * confirmed statuses cannot replay, and explicit revocation clears pending
 * AND current state; malformed reply_to is rejected by the shared contract
 * before the authority sees it; unregistered gateways cannot allocate
 * state; trusted enrollments are copied and frozen so caller or returned
 * mutations cannot alter eligibility; and the resolver distinguishes
 * unknown/pending/confirmed gateways, preventing device_latest promotion
 * through the accepted ingress until authority is confirmed.
 *
 * Modeled broker assumptions (no real broker here): every status delivery
 * arrives through a broker-enforced ACL restricting credentials to their
 * registered topics; the parsed status and its delivery metadata are what
 * such a session would hand this service. Run with the Node v26
 * local-addon hook (better-sqlite3 is exercised by the ingress fixture).
 */
import { strict as assert } from 'node:assert';
import test from 'node:test';
import Database from 'better-sqlite3';
import {
  BOOT_CHALLENGE_COMMAND,
  BOOT_CONFIRMATION_WINDOW_MS,
  createGatewayBootAuthority,
  type GatewayBootAuthority,
  type GatewayBootRejectReason,
  type GatewayRegistration,
  type GatewayBootStatusOutcome,
} from '../src/gateway-boot-authority.ts';
import {
  ContractError,
  gatewayMqttRoute,
  parseGatewayStatusAtTopic,
  type GatewayStatus,
} from '../src/contracts-api.ts';
import { applySchemaMigrations } from '../src/db.ts';
import {
  createTelemetryIngress,
  type TelemetryIngressHandler,
  type TelemetryIngressResult,
} from '../src/telemetry-ingress.ts';
import {
  getDeviceLatestRow,
  type TelemetryIngestOutcome,
  type TrustedEnrollment,
} from '../src/telemetry-store.ts';

const ROOT = 'test-fixtures/revc';
const BOOT_A = '8f67b2a0c1d345ee';
const UNRELATED = '33333333-3333-4333-8333-333333333333'; // valid UUID, never issued by us
const DEVICE = 'gw-001/modbus/3/9600/2';
const T0 = 1_800_000_000_000;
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

interface Clock {
  value: number;
}

function authority(overrides: { gateways?: readonly GatewayRegistration[] } = {}): { auth: GatewayBootAuthority; clock: Clock } {
  const clock = { value: 10_000 };
  const auth = createGatewayBootAuthority({
    root: ROOT,
    gateways: overrides.gateways ?? GATEWAYS,
    now: () => clock.value,
  });
  return { auth, clock };
}

function statusRoute(gatewayId: string): string {
  return gatewayMqttRoute(ROOT, gatewayId, 'status').topic;
}

function gwStatus(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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

/** Parse on the message's own correct route, then deliver (by default there). */
function deliverStatus(
  auth: GatewayBootAuthority,
  message: Record<string, unknown>,
  overrides: { topic?: string; retained?: boolean } = {},
): GatewayBootStatusOutcome {
  const source = message.source_id as string;
  const status: GatewayStatus = parseGatewayStatusAtTopic(ROOT, statusRoute(source), JSON.stringify(message));
  return auth.handleStatusDelivery({
    topic: overrides.topic ?? statusRoute(source),
    status,
    retained: overrides.retained ?? false,
  });
}

function expectRejected(result: GatewayBootStatusOutcome, reason: GatewayBootRejectReason, gatewayId: string | null): void {
  assert.deepEqual(result, { kind: 'rejected', reason, gateway_id: gatewayId });
}

function wire(seq: number, gateway = 'gw-001'): Record<string, unknown> {
  return {
    schema_version: 1,
    message_id: `${gateway}:${BOOT_A}:${seq}`,
    source_id: gateway,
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

function deliverTelemetry(handle: TelemetryIngressHandler, message: Record<string, unknown>): Promise<TelemetryIngressResult> {
  const gateway = message.source_id as string;
  return handle({
    topic: `${ROOT}/v1/gateways/${gateway}/telemetry`,
    payload: Buffer.from(JSON.stringify(message), 'utf8'),
    retained: false,
    receivedAtMs: T0 + 100_000,
  });
}

function storedOf(result: TelemetryIngressResult): Extract<TelemetryIngestOutcome, { kind: 'stored' }> {
  assert.equal(result.store?.kind, 'stored');
  return result.store as Extract<TelemetryIngestOutcome, { kind: 'stored' }>;
}

// ---------------------------------------------------------------------------
// accepted challenge confirmation
// ---------------------------------------------------------------------------

test('a correct-route, in-window, non-retained, online status answering the challenge confirms the boot', () => {
  const { auth, clock } = authority();
  // enrolled but not yet confirmed: enrollments are served with a null boot
  assert.deepEqual(auth.resolveGatewayAuthority('gw-001'), { authoritativeBootId: null, enrollments: [ENROLLMENT] });

  const challenge = auth.issueChallenge('gw-001');
  assert.equal(challenge.gateway_id, 'gw-001');
  assert.equal(challenge.command, BOOT_CHALLENGE_COMMAND);
  assert.match(challenge.command_id, UUID_SHAPE); // fresh crypto UUID, not caller-injected
  assert.equal(challenge.topic, `${ROOT}/v1/gateways/gw-001/commands`);
  assert.equal(challenge.qos, 1);
  assert.equal(challenge.issuedAtMs, 10_000);
  assert.equal(challenge.deadlineMs, 10_000 + BOOT_CONFIRMATION_WINDOW_MS);

  clock.value = 12_000;
  assert.deepEqual(deliverStatus(auth, gwStatus({ reply_to: challenge.command_id })), {
    kind: 'confirmed', gateway_id: 'gw-001', boot_id: BOOT_A, command_id: challenge.command_id, confirmedAtMs: 12_000,
  });
  assert.deepEqual(auth.resolveGatewayAuthority('gw-001'), { authoritativeBootId: BOOT_A, enrollments: [ENROLLMENT] });
  assert.equal(auth.getGatewayState('gw-001')?.pendingChallenge, null);
});

// ---------------------------------------------------------------------------
// route / identity / command mismatches
// ---------------------------------------------------------------------------

test('other roots, other gateway routes, split identities and wrong command UUIDs are rejected without state change', () => {
  const { auth } = authority();
  const { command_id } = auth.issueChallenge('gw-001');

  expectRejected(
    deliverStatus(auth, gwStatus({ reply_to: command_id }), { topic: 'other-root/v1/gateways/gw-001/status' }),
    'topic_mismatch', 'gw-001',
  );
  // payload identity parsed on its own route, delivered on another gateway's route
  expectRejected(
    deliverStatus(auth, gwStatus({ reply_to: command_id }), { topic: statusRoute('gw-002') }),
    'topic_mismatch', 'gw-001',
  );
  // a well-formed status from another registered gateway: never challenged there
  expectRejected(deliverStatus(auth, gwStatus({ source_id: 'gw-002', reply_to: command_id })), 'no_pending_challenge', 'gw-002');
  // answers an unrelated command UUID
  expectRejected(deliverStatus(auth, gwStatus({ reply_to: UNRELATED })), 'wrong_command', 'gw-001');
  // no reply_to at all: unsolicited status cannot answer the challenge
  expectRejected(deliverStatus(auth, gwStatus()), 'wrong_command', 'gw-001');

  assert.equal(auth.getGatewayState('gw-001')?.pendingChallenge?.command_id, command_id);
  assert.equal(auth.resolveGatewayAuthority('gw-001')?.authoritativeBootId, null);
});

// ---------------------------------------------------------------------------
// retained / offline
// ---------------------------------------------------------------------------

test('retained deliveries and offline statuses never confirm a boot', () => {
  const { auth } = authority();
  const { command_id } = auth.issueChallenge('gw-001');
  expectRejected(deliverStatus(auth, gwStatus({ reply_to: command_id }), { retained: true }), 'retained', 'gw-001');
  expectRejected(deliverStatus(auth, gwStatus({ reply_to: command_id, online: false })), 'offline', 'gw-001');
  assert.equal(auth.getGatewayState('gw-001')?.pendingChallenge?.command_id, command_id);
  assert.equal(auth.resolveGatewayAuthority('gw-001')?.authoritativeBootId, null);
});

// ---------------------------------------------------------------------------
// deadline boundary and clock independence
// ---------------------------------------------------------------------------

test('the exact monotonic deadline is accepted, anything later is expired, and the status is consumed once', () => {
  const { auth, clock } = authority();
  const challenge = auth.issueChallenge('gw-001'); // issued 10_000, deadline 13_000

  clock.value = 13_000; // exactly the deadline
  assert.deepEqual(deliverStatus(auth, gwStatus({ reply_to: challenge.command_id })), {
    kind: 'confirmed', gateway_id: 'gw-001', boot_id: BOOT_A, command_id: challenge.command_id, confirmedAtMs: 13_000,
  });
  // consumed exactly once: the identical replay is no longer confirmable
  expectRejected(deliverStatus(auth, gwStatus({ reply_to: challenge.command_id })), 'no_pending_challenge', 'gw-001');

  const late = authority();
  const lateChallenge = late.auth.issueChallenge('gw-001');
  late.clock.value = 13_001; // one tick past the deadline
  expectRejected(deliverStatus(late.auth, gwStatus({ reply_to: lateChallenge.command_id })), 'expired', 'gw-001');
  // rejection consumed nothing and confirmed nothing
  assert.equal(late.auth.getGatewayState('gw-001')?.pendingChallenge?.command_id, lateChallenge.command_id);
  assert.equal(late.auth.resolveGatewayAuthority('gw-001')?.authoritativeBootId, null);
});

test('pre-issue statuses are rejected and device wall time never opens or closes the window', () => {
  const { auth, clock } = authority();
  expectRejected(deliverStatus(auth, gwStatus({ reply_to: UNRELATED })), 'no_pending_challenge', 'gw-001');

  const past = auth.issueChallenge('gw-001');
  clock.value = 11_000;
  // synced device clock far in the past: still confirms on the monotonic window
  assert.deepEqual(deliverStatus(auth, gwStatus({ reply_to: past.command_id, clock_synced: true, timestamp_ms: 0 })), {
    kind: 'confirmed', gateway_id: 'gw-001', boot_id: BOOT_A, command_id: past.command_id, confirmedAtMs: 11_000,
  });

  const future = auth.issueChallenge('gw-001');
  clock.value = 12_000;
  // synced device clock far in the future: also confirms; the window is not device time
  assert.deepEqual(
    deliverStatus(auth, gwStatus({ seq: 6, reply_to: future.command_id, clock_synced: true, timestamp_ms: 4_102_444_800_000 })),
    { kind: 'confirmed', gateway_id: 'gw-001', boot_id: BOOT_A, command_id: future.command_id, confirmedAtMs: 12_000 },
  );

  // an expired window cannot be rescued by an old device timestamp either
  const stale = authority();
  const staleChallenge = stale.auth.issueChallenge('gw-001');
  stale.clock.value = 13_001;
  expectRejected(
    deliverStatus(stale.auth, gwStatus({ reply_to: staleChallenge.command_id, clock_synced: true, timestamp_ms: 0 })),
    'expired', 'gw-001',
  );
});

// ---------------------------------------------------------------------------
// clock fail-closed regressions (probe scenarios)
// ---------------------------------------------------------------------------

test('malformed or non-monotonic delivery clock reads fail closed and preserve the challenge and boot', () => {
  const { auth, clock } = authority();
  const challenge = auth.issueChallenge('gw-001'); // issued at 10_000
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 9.5, -1, Number.MAX_SAFE_INTEGER * 2]) {
    clock.value = bad;
    expectRejected(deliverStatus(auth, gwStatus({ reply_to: challenge.command_id })), 'clock_invalid', 'gw-001');
  }
  // non-monotonic read: earlier than the issue time, even by one tick (probe scenario)
  clock.value = 9_999;
  expectRejected(deliverStatus(auth, gwStatus({ reply_to: challenge.command_id })), 'clock_invalid', 'gw-001');
  // nothing was consumed or confirmed: the SAME challenge still confirms,
  // including at a read exactly equal to the issue time
  assert.equal(auth.resolveGatewayAuthority('gw-001')?.authoritativeBootId, null);
  clock.value = 10_000;
  assert.deepEqual(deliverStatus(auth, gwStatus({ reply_to: challenge.command_id })), {
    kind: 'confirmed', gateway_id: 'gw-001', boot_id: BOOT_A, command_id: challenge.command_id, confirmedAtMs: 10_000,
  });
});

test('an invalid clock on the trusted issue path is a programming error that preserves the prior challenge', () => {
  const { auth, clock } = authority();
  const challenge = auth.issueChallenge('gw-001');
  for (const bad of [Number.NaN, -1, 9.5]) {
    clock.value = bad;
    assert.throws(() => auth.issueChallenge('gw-001'), /clock read/);
  }
  clock.value = Number.MAX_SAFE_INTEGER; // read itself valid; deadline unrepresentable
  assert.throws(() => auth.issueChallenge('gw-001'), /unrepresentable/);
  // every failed issue preserved the original challenge untouched
  assert.equal(auth.getGatewayState('gw-001')?.pendingChallenge?.command_id, challenge.command_id);
  clock.value = 11_000;
  assert.equal(deliverStatus(auth, gwStatus({ reply_to: challenge.command_id })).kind, 'confirmed');
});

// ---------------------------------------------------------------------------
// replacement, replay and explicit revocation
// ---------------------------------------------------------------------------

test('a new issue replaces the prior challenge; replays stay dead; revocation clears pending and current state', () => {
  const { auth, clock } = authority();
  const first = auth.issueChallenge('gw-001'); // @ 10_000
  clock.value = 10_500;
  const second = auth.issueChallenge('gw-001'); // replaces
  assert.notEqual(second.command_id, first.command_id); // fresh crypto UUIDs
  assert.equal(auth.getGatewayState('gw-001')?.pendingChallenge?.command_id, second.command_id);
  expectRejected(deliverStatus(auth, gwStatus({ reply_to: first.command_id })), 'wrong_command', 'gw-001'); // stale command

  clock.value = 11_000;
  assert.deepEqual(deliverStatus(auth, gwStatus({ reply_to: second.command_id })), {
    kind: 'confirmed', gateway_id: 'gw-001', boot_id: BOOT_A, command_id: second.command_id, confirmedAtMs: 11_000,
  });
  // exact replay of the confirmed status: consumed exactly once
  expectRejected(deliverStatus(auth, gwStatus({ reply_to: second.command_id })), 'no_pending_challenge', 'gw-001');
  assert.equal(auth.resolveGatewayAuthority('gw-001')?.authoritativeBootId, BOOT_A);

  // explicit trusted revocation clears BOTH the current boot and pending state
  auth.issueChallenge('gw-001');
  assert.equal(auth.revoke('gw-001'), true);
  assert.deepEqual(auth.getGatewayState('gw-001'), { gateway_id: 'gw-001', authoritativeBootId: null, pendingChallenge: null });
  assert.deepEqual(auth.resolveGatewayAuthority('gw-001'), { authoritativeBootId: null, enrollments: [ENROLLMENT] });
  expectRejected(deliverStatus(auth, gwStatus({ reply_to: second.command_id })), 'no_pending_challenge', 'gw-001');
  assert.equal(auth.revoke('gw-999'), false);
});

// ---------------------------------------------------------------------------
// malformed reply_to never reaches the authority
// ---------------------------------------------------------------------------

test('malformed reply_to is rejected by the shared contract before the authority sees it', () => {
  const { auth } = authority();
  const { command_id } = auth.issueChallenge('gw-001');
  for (const reply_to of ['not-a-uuid', '', 123, null, true, '123E4567-E89B-42D3-A456-426614174000']) {
    assert.throws(
      () => parseGatewayStatusAtTopic(ROOT, statusRoute('gw-001'), JSON.stringify(gwStatus({ reply_to }))),
      (error: unknown) => error instanceof ContractError && error.field === 'reply_to',
      JSON.stringify(reply_to),
    );
  }
  // nothing was consumed or confirmed
  assert.equal(auth.getGatewayState('gw-001')?.pendingChallenge?.command_id, command_id);
  assert.equal(auth.resolveGatewayAuthority('gw-001')?.authoritativeBootId, null);
});

// ---------------------------------------------------------------------------
// unregistered gateways cannot allocate state
// ---------------------------------------------------------------------------

test('unregistered gateways cannot allocate state', () => {
  const { auth } = authority();
  assert.throws(() => auth.issueChallenge('gw-999'), /unregistered gateway/);
  assert.equal(auth.getGatewayState('gw-999'), null);
  assert.equal(auth.resolveGatewayAuthority('gw-999'), undefined);
  expectRejected(deliverStatus(auth, gwStatus({ source_id: 'gw-999', reply_to: UNRELATED })), 'unknown_gateway', 'gw-999');
  // no challenge leaked into the registered set either
  assert.equal(auth.getGatewayState('gw-001')?.pendingChallenge, null);
});

// ---------------------------------------------------------------------------
// trusted enrollment isolation (probe scenario)
// ---------------------------------------------------------------------------

test('trusted enrollments are copied and frozen: mutating caller originals or returned entries cannot alter eligibility', () => {
  const original: TrustedEnrollment = { ...ENROLLMENT, status: 'candidate' };
  const { auth } = authority({ gateways: [{ gatewayId: 'gw-001', enrollments: [original] }] });
  assert.deepEqual(auth.resolveGatewayAuthority('gw-001'), {
    authoritativeBootId: null,
    enrollments: [{ ...ENROLLMENT, status: 'candidate' }],
  });
  // mutate the caller's original after construction: the registry copy is unaffected
  Object.assign(original as unknown as Record<string, unknown>, { status: 'accepted', accepted_interval_ms: 1 });
  assert.equal(auth.resolveGatewayAuthority('gw-001')?.enrollments[0]?.status, 'candidate');
  assert.equal(auth.resolveGatewayAuthority('gw-001')?.enrollments[0]?.accepted_interval_ms, 200);
  // returned entries are frozen objects: mutation attempts throw (strict mode)
  const returned = auth.resolveGatewayAuthority('gw-001')?.enrollments[0];
  assert.ok(returned !== undefined && Object.isFrozen(returned));
  assert.throws(() => Object.assign(returned, { status: 'accepted' }), TypeError);
});

// ---------------------------------------------------------------------------
// resolver + accepted ingress integration
// ---------------------------------------------------------------------------

test('the resolver prevents latest promotion until the boot is confirmed, then admits promotion', async () => {
  const db = new Database(':memory:');
  applySchemaMigrations(db);
  const { auth, clock } = authority();
  const handle = createTelemetryIngress({ db, root: ROOT, resolveAuthority: auth.resolveGatewayAuthority });
  try {
    // enrolled but unconfirmed (authoritativeBootId null): history only
    const unconfirmed = await deliverTelemetry(handle, wire(1));
    assert.equal(unconfirmed.kind, 'committed');
    assert.equal(storedOf(unconfirmed).historyOnly, true);
    assert.equal(getDeviceLatestRow(db, DEVICE), undefined);

    // confirm the boot through the challenge handshake
    const challenge = auth.issueChallenge('gw-001');
    clock.value = 11_000;
    assert.equal(deliverStatus(auth, gwStatus({ reply_to: challenge.command_id })).kind, 'confirmed');

    // a same-boot live sample now promotes device_latest
    const live = await deliverTelemetry(handle, wire(2));
    assert.equal(live.kind, 'committed');
    assert.equal(storedOf(live).promotedLatest, true);
    assert.equal(getDeviceLatestRow(db, DEVICE)?.boot_id, BOOT_A);

    // unknown gateway: the resolver yields no trusted binding at all
    assert.equal((await deliverTelemetry(handle, wire(3, 'gw-999'))).kind, 'no_trusted_route_binding');
    const stored = db.prepare('SELECT COUNT(*) AS n FROM telemetry_messages').get() as { n: number };
    assert.equal(stored.n, 2);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// construction misuse stays a programming error
// ---------------------------------------------------------------------------

test('invalid construction options and malformed delivery arguments are programming errors', () => {
  const gateways: readonly GatewayRegistration[] = [{ gatewayId: 'gw-001', enrollments: [ENROLLMENT] }];
  assert.throws(() => createGatewayBootAuthority({ root: 'foo/+', gateways, now: () => 0 }), ContractError);
  // @ts-expect-error programmed misuse: now is not a function
  assert.throws(() => createGatewayBootAuthority({ root: ROOT, gateways, now: 'nope' }), TypeError);
  assert.throws(
    () => createGatewayBootAuthority({ root: ROOT, gateways: [...gateways, { gatewayId: 'gw-001', enrollments: [] }], now: () => 0 }),
    /duplicate/,
  );
  assert.throws(
    () => createGatewayBootAuthority({
      root: ROOT,
      gateways: [{ gatewayId: 'gw-001', enrollments: [{ ...ENROLLMENT, gateway_id: 'gw-002' }] }],
      now: () => 0,
    }),
    /gateway_id/,
  );
  // malformed delivery arguments throw at delivery time (caller bug)
  const auth = createGatewayBootAuthority({ root: ROOT, gateways, now: () => 0 });
  assert.throws(
    () => auth.handleStatusDelivery({ topic: statusRoute('gw-001'), status: {} as GatewayStatus, retained: false }),
    TypeError,
  );
});
