/**
 * MQTT telemetry ingress adapter tests (design §6.3, §11.1; workplan W4).
 *
 * Covers the REVC-M1-W4-INGRESS scope: QoS1 redelivery/ack semantics and
 * transport metadata (retained flag, receive time flowing into the store),
 * payload byte-bound and UTF-8 boundaries (distinct from JSON violations),
 * authority resolution keyed by the exact route with payload fields unable
 * to confer binding or promotion and no DB writes on rejection, replayed/
 * duplicate/older-boot context, committed-data visibility at ack time, and
 * transient authority/store failures returning retry without ack and with
 * sanitized CLOSED-classification outcomes (no packet contents, no
 * exception class names or messages), malformed resolver results
 * classified as authority_unavailable (never thrown), and an open
 * better-sqlite3 outer transaction refused before any write so an ACK can
 * never cover data an outer ROLLBACK discards.
 *
 * Modeled broker assumptions (no real broker in these tests): each call is
 * one QoS1 delivery observed by an ACL-backed ingress; the resolver stands
 * in for the broker/ACL trust decision; ack:true means the caller would
 * PUBACK the delivery. Run with the Node v26 local-addon hook per the spec.
 */
import { strict as assert } from 'node:assert';
import test from 'node:test';
import Database from 'better-sqlite3';
import { applySchemaMigrations } from '../src/db.ts';
import { asStorage } from '../src/storage.ts';
import { getDeviceLatestRow, getTelemetryMessageRow, type TelemetryIngestOutcome } from '../src/telemetry-store.ts';
import {
  createTelemetryIngress,
  MAX_TELEMETRY_PAYLOAD_BYTES,
  type GatewayAuthority,
  type GatewayAuthorityResolver,
  type TelemetryIngressHandler,
  type TelemetryIngressResult,
} from '../src/telemetry-ingress.ts';

const BOOT_A = '8f67b2a0c1d345ee';
const BOOT_B = '9a78c3b1d2e456ff';
const ROOT = 'test-fixtures/revc';
const DEVICE = 'gw-001/modbus/3/9600/2';
const T0 = 1_800_000_000_000;
const RECEIVED_AT = T0 + 100_000;

const AUTHORITY: Record<string, GatewayAuthority> = {
  'gw-001': {
    authoritativeBootId: BOOT_A,
    enrollments: [
      {
        gateway_id: 'gw-001',
        device_id: DEVICE,
        profile_id: 'tastek_th',
        profile_version: '1.0.0',
        accepted_interval_ms: 200,
        status: 'accepted',
      },
    ],
  },
};

const RESOLVE: GatewayAuthorityResolver = (gatewayId) => AUTHORITY[gatewayId];

function wire(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const seq = (overrides.seq as number | undefined) ?? 27;
  const boot = (overrides.boot_id as string | undefined) ?? BOOT_A;
  return {
    schema_version: 1,
    message_id: `gw-001:${boot}:${seq}`,
    source_id: 'gw-001',
    boot_id: boot,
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

function packet(message: Record<string, unknown>): Uint8Array {
  return Buffer.from(JSON.stringify(message), 'utf8');
}

interface Harness {
  db: Database.Database;
  handle: TelemetryIngressHandler;
  resolveCalls: string[];
  close: () => void;
}

function harness(resolve: GatewayAuthorityResolver = RESOLVE): Harness {
  const db = new Database(':memory:');
  applySchemaMigrations(db);
  const resolveCalls: string[] = [];
  const handle = createTelemetryIngress({
    db,
    root: ROOT,
    resolveAuthority: (gatewayId) => {
      resolveCalls.push(gatewayId);
      return resolve(gatewayId);
    },
  });
  return { db, handle, resolveCalls, close: () => db.close() };
}

function deliver(
  handle: TelemetryIngressHandler,
  message: Record<string, unknown> | Uint8Array,
  overrides: { topic?: string; retained?: boolean; receivedAtMs?: number } = {},
): Promise<TelemetryIngressResult> {
  return handle({
    topic: overrides.topic ?? `${ROOT}/v1/gateways/gw-001/telemetry`,
    payload: message instanceof Uint8Array ? message : packet(message),
    retained: overrides.retained ?? false,
    receivedAtMs: overrides.receivedAtMs ?? RECEIVED_AT,
  });
}

function rows(db: Database.Database, table: 'telemetry_messages' | 'device_latest'): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

/** Narrow an ingress result's store outcome to its 'stored' member. */
function storedOf(result: TelemetryIngressResult): Extract<TelemetryIngestOutcome, { kind: 'stored' }> {
  assert.equal(result.store?.kind, 'stored');
  return result.store as Extract<TelemetryIngestOutcome, { kind: 'stored' }>;
}

// ---------------------------------------------------------------------------
// committed delivery + visibility before ACK + QoS1 redelivery
// ---------------------------------------------------------------------------

test('committed delivery acknowledges only data already visible in the store', async () => {
  const h = harness();
  try {
    const result = await deliver(h.handle, wire());
    assert.equal(result.kind, 'committed');
    assert.equal(result.ack, true);
    assert.equal(result.terminal, true);
    assert.equal(result.gatewayId, 'gw-001');
    assert.equal(result.payloadBytes, packet(wire()).byteLength);
    assert.equal(result.store?.kind, 'stored');

    // the awaited handler returns only after the transaction committed:
    // both rows are already durable when the caller would PUBACK
    assert.notEqual(getTelemetryMessageRow(h.db, `gw-001:${BOOT_A}:27`), undefined);
    assert.notEqual(getDeviceLatestRow(h.db, DEVICE), undefined);
    assert.equal(getDeviceLatestRow(h.db, DEVICE)?.accepted_interval_ms, 200); // resolver-supplied
  } finally {
    h.close();
  }
});

test('QoS1 redelivery of the same packet is an acknowledged idempotent duplicate', async () => {
  const h = harness();
  try {
    assert.equal((await deliver(h.handle, wire())).kind, 'committed');
    const redelivery = await deliver(h.handle, wire()); // broker redelivered (dup)
    assert.equal(redelivery.kind, 'duplicate');
    assert.equal(redelivery.ack, true);
    assert.equal(redelivery.terminal, true);
    assert.equal(rows(h.db, 'telemetry_messages'), 1);
  } finally {
    h.close();
  }
});

test('transport metadata flows into the store: unsynced effective time is the receive time', async () => {
  const h = harness();
  try {
    const result = await deliver(
      h.handle,
      wire({ clock_synced: false, timestamp_ms: null }),
      { receivedAtMs: RECEIVED_AT + 1234 },
    );
    assert.equal(result.kind, 'committed');
    const row = getTelemetryMessageRow(h.db, `gw-001:${BOOT_A}:27`);
    assert.equal(row?.time_source, 'received');
    assert.equal(row?.effective_at_ms, RECEIVED_AT + 1234);
    assert.equal(row?.received_at_ms, RECEIVED_AT + 1234);
  } finally {
    h.close();
  }
});

// ---------------------------------------------------------------------------
// retained / route / binding rejections with no writes
// ---------------------------------------------------------------------------

test('retained deliveries are rejected before resolver or storage; route validation comes first', async () => {
  const h = harness();
  try {
    // route validation precedes the retained check (spec ordering)
    const badTopic = await deliver(h.handle, wire(), { retained: true, topic: 'not-even-a-route' });
    assert.equal(badTopic.kind, 'invalid_route');

    // a retained delivery on a perfectly valid route is still rejected
    const result = await deliver(h.handle, wire(), { retained: true });
    assert.equal(result.kind, 'retained');
    assert.equal(result.ack, true);
    assert.equal(result.terminal, true);
    assert.equal(result.gatewayId, 'gw-001');
    assert.deepEqual(h.resolveCalls, []); // resolver never consulted
    assert.equal(rows(h.db, 'telemetry_messages'), 0);
  } finally {
    h.close();
  }
});

test('non-telemetry or malformed topics are permanent invalid_route rejections', async () => {
  const h = harness();
  try {
    for (const topic of [
      `${ROOT}/v1/gateways/gw-001/status`, // wrong channel
      `${ROOT}/v1/gateways/GW-001/telemetry`, // bad id shape
      `${ROOT}/v1/gateways//telemetry`, // empty level
      `${ROOT}/v1/gateways/gw-001/telemetry/extra`, // extra level
      `${ROOT}/v2/gateways/gw-001/telemetry`, // wrong version level
      `other-root/v1/gateways/gw-001/telemetry`, // wrong root
    ]) {
      const result = await deliver(h.handle, wire(), { topic });
      assert.equal(result.kind, 'invalid_route', topic);
      assert.equal(result.ack, true);
      assert.equal(result.terminal, true);
      assert.deepEqual(h.resolveCalls, []);
    }
    assert.equal(rows(h.db, 'telemetry_messages'), 0);
  } finally {
    h.close();
  }
});

test('authority is keyed by the exact route only; the payload cannot conjure a binding', async () => {
  // resolver only knows gw-002; the delivery is on gw-001's route and
  // merely CLAIMS gw-002 in the payload — binding is keyed by the topic
  const h = harness((gatewayId) => (gatewayId === 'gw-002' ? AUTHORITY['gw-002'] : undefined));
  try {
    const result = await deliver(h.handle, wire({ source_id: 'gw-002', message_id: `gw-002:${BOOT_A}:27` }));
    assert.equal(result.kind, 'no_trusted_route_binding');
    assert.equal(result.ack, true);
    assert.equal(result.terminal, true);
    assert.equal(result.gatewayId, 'gw-001');
    assert.deepEqual(h.resolveCalls, ['gw-001']);
    assert.equal(rows(h.db, 'telemetry_messages'), 0);
    assert.equal(rows(h.db, 'device_latest'), 0);
  } finally {
    h.close();
  }
});

test('payload source_id must match the route; payload boot cannot promote latest', async () => {
  const h = harness();
  try {
    // valid route + binding, but the envelope claims another gateway: the
    // shared contract rejects the topic/source mismatch with no writes
    const mismatch = await deliver(h.handle, wire({ source_id: 'gw-002', message_id: `gw-002:${BOOT_A}:27` }), {});
    assert.equal(mismatch.kind, 'invalid_message');
    assert.equal(mismatch.store?.kind, 'rejected');
    assert.equal(rows(h.db, 'telemetry_messages'), 0);

    // a payload boot that is not the authoritative boot is stored as
    // history only — boot authority comes from the resolver, not the packet
    const oldBoot = await deliver(h.handle, wire({ boot_id: BOOT_B, seq: 40 }));
    assert.equal(oldBoot.kind, 'committed');
    assert.equal(oldBoot.store?.kind, 'stored');
    assert.equal(storedOf(oldBoot).historyOnly, true);
    assert.equal(getDeviceLatestRow(h.db, DEVICE), undefined);

    // enrollment (profile/version/status) comes from the trusted table too
    const notEnrolled = await deliver(h.handle, wire({ seq: 41, profile_id: 'mt_light' }));
    assert.equal(notEnrolled.kind, 'not_enrolled');
    assert.equal(rows(h.db, 'telemetry_messages'), 1); // only the history row
  } finally {
    h.close();
  }
});

// ---------------------------------------------------------------------------
// byte-size and UTF-8 boundaries
// ---------------------------------------------------------------------------

test('payload byte bound: exactly the limit passes, one byte over is rejected pre-decode', async () => {
  const h = harness();
  try {
    // pad with trailing JSON whitespace to exactly the byte limit
    const base = JSON.stringify(wire());
    const padded = base + ' '.repeat(MAX_TELEMETRY_PAYLOAD_BYTES - Buffer.byteLength(base, 'utf8'));
    assert.equal(Buffer.byteLength(padded, 'utf8'), MAX_TELEMETRY_PAYLOAD_BYTES);
    assert.equal((await deliver(h.handle, Buffer.from(padded, 'utf8'))).kind, 'committed');

    const over = await deliver(h.handle, Buffer.concat([Buffer.from(padded, 'utf8'), Buffer.from(' ')]));
    assert.equal(over.kind, 'payload_too_large');
    assert.equal(over.ack, true);
    assert.equal(over.terminal, true);
    assert.equal(over.payloadBytes, MAX_TELEMETRY_PAYLOAD_BYTES + 1);
    assert.equal(rows(h.db, 'telemetry_messages'), 1); // unchanged
  } finally {
    h.close();
  }
});

test('invalid UTF-8 is its own rejection class, distinct from invalid JSON', async () => {
  const h = harness();
  try {
    const invalidUtf8 = await deliver(h.handle, Buffer.from([0x7b, 0x22, 0x61, 0xff, 0x7d])); // {"a\xff}
    assert.equal(invalidUtf8.kind, 'invalid_utf8');
    assert.equal(invalidUtf8.ack, true);
    assert.equal(invalidUtf8.terminal, true);

    const invalidJson = await deliver(h.handle, Buffer.from('{"schema_version": 1, ', 'utf8'));
    assert.equal(invalidJson.kind, 'invalid_message');
    assert.equal(invalidJson.store?.kind, 'rejected');

    const nonObject = await deliver(h.handle, Buffer.from('[1, 2, 3]', 'utf8'));
    assert.equal(nonObject.kind, 'invalid_message');

    assert.equal(rows(h.db, 'telemetry_messages'), 0);
  } finally {
    h.close();
  }
});

test('payload byte views are decoded exactly, ignoring surrounding buffer bytes', async () => {
  const h = harness();
  try {
    const real = packet(wire());
    const carrier = Buffer.concat([Buffer.alloc(5, 0x00), real, Buffer.alloc(7, 0xff)]);
    const view = carrier.subarray(5, 5 + real.byteLength); // 0xff tail stays out
    assert.equal((await deliver(h.handle, view)).kind, 'committed');
    assert.notEqual(getTelemetryMessageRow(h.db, `gw-001:${BOOT_A}:27`), undefined);
  } finally {
    h.close();
  }
});

// ---------------------------------------------------------------------------
// replayed / duplicate / older-boot context
// ---------------------------------------------------------------------------

test('replayed first arrival commits to history without promotion; live redelivery duplicates', async () => {
  const h = harness();
  try {
    const replay = await deliver(h.handle, wire({ replayed: true }));
    assert.equal(replay.kind, 'committed');
    assert.equal(storedOf(replay).historyOnly, true);
    assert.equal(getDeviceLatestRow(h.db, DEVICE), undefined);

    const live = await deliver(h.handle, wire({ replayed: false }));
    assert.equal(live.kind, 'duplicate');
    assert.equal(live.ack, true);
    assert.equal(getDeviceLatestRow(h.db, DEVICE), undefined); // still never promoted

    const next = await deliver(h.handle, wire({ seq: 28, timestamp_ms: T0 + 200 }));
    assert.equal(next.kind, 'committed');
    assert.equal(storedOf(next).promotedLatest, true);
    assert.equal(getDeviceLatestRow(h.db, DEVICE)?.seq, 28);
  } finally {
    h.close();
  }
});

test('older boot after an authority change commits to history only', async () => {
  const h = harness();
  try {
    assert.equal(storedOf(await deliver(h.handle, wire({ seq: 30 }))).promotedLatest, true);
    const gw1 = AUTHORITY['gw-001'];
    assert.notEqual(gw1, undefined);
    AUTHORITY['gw-001'] = { authoritativeBootId: BOOT_B, enrollments: gw1?.enrollments ?? [] };
    try {
      const fromNewBoot = await deliver(h.handle, wire({ boot_id: BOOT_B, seq: 1 }));
      assert.equal(fromNewBoot.kind, 'committed');
      assert.equal(storedOf(fromNewBoot).promotedLatest, true);
      const lateOld = await deliver(h.handle, wire({ seq: 31, timestamp_ms: T0 + 500 }));
      assert.equal(lateOld.kind, 'committed');
      assert.equal(storedOf(lateOld).historyOnly, true);
      assert.equal(getDeviceLatestRow(h.db, DEVICE)?.boot_id, BOOT_B);
    } finally {
      AUTHORITY['gw-001'] = { authoritativeBootId: BOOT_A, enrollments: gw1?.enrollments ?? [] };
    }
  } finally {
    h.close();
  }
});

// ---------------------------------------------------------------------------
// transient failures: retry without ack, sanitized outcomes
// ---------------------------------------------------------------------------

test('a boot change during the latest write rolls back before allowing redelivery', async () => {
  const db = new Database(':memory:');
  applySchemaMigrations(db);
  const storage = asStorage(db);
  let currentBootId = BOOT_A;
  let reportLatestWrite!: () => void;
  const latestWrite = new Promise<void>((resolve) => { reportLatestWrite = resolve; });
  let releaseLatestWrite!: () => void;
  const writeGate = new Promise<void>((resolve) => { releaseLatestWrite = resolve; });
  const handle = createTelemetryIngress({
    db: {
      ...storage,
      write(work) {
        return storage.write((tx) => work({
          ...tx,
          async run(sql, ...params) {
            await tx.run(sql, ...params);
            if (sql.startsWith('INSERT INTO device_latest')) {
              reportLatestWrite();
              await writeGate;
            }
          },
        }));
      },
    },
    root: ROOT,
    resolveAuthority: (gatewayId) => {
      const registered = RESOLVE(gatewayId);
      if (registered === undefined) return undefined;
      return { ...registered, authoritativeBootId: currentBootId };
    },
  });
  const pending = deliver(handle, wire());
  try {
    await Promise.race([
      latestWrite,
      pending.then(() => assert.fail('delivery completed before reaching the latest write')),
    ]);
    currentBootId = BOOT_B;
    releaseLatestWrite();
    const failed = await pending;
    assert.equal(failed.kind, 'store_unavailable');
    assert.equal(failed.ack, false);
    assert.equal(rows(db, 'telemetry_messages'), 0);
    assert.equal(rows(db, 'device_latest'), 0);

    const retried = await deliver(handle, wire());
    assert.equal(retried.ack, true);
    assert.equal(storedOf(retried).historyOnly, true);
    assert.equal(rows(db, 'telemetry_messages'), 1);
    assert.equal(rows(db, 'device_latest'), 0);
  } finally {
    releaseLatestWrite();
    await pending;
    db.close();
  }
});

test('authority resolver failures retry without ack and leak no resolver error text', async () => {
  const h = harness(() => {
    throw new Error('resolver exploded with secret-token-xyz');
  });
  try {
    const result = await deliver(h.handle, wire());
    assert.equal(result.kind, 'authority_unavailable');
    assert.equal(result.ack, false);
    assert.equal(result.terminal, false);
    assert.equal('errorName' in result, false); // no exception class names
    assert.deepEqual(Object.keys(result).sort(), ['ack', 'gatewayId', 'kind', 'payloadBytes', 'terminal']);
    assert.equal(JSON.stringify(result).includes('secret-token-xyz'), false);
    assert.equal(rows(h.db, 'telemetry_messages'), 0);
  } finally {
    h.close();
  }
});

test('store failures retry without ack and outcomes carry no packet contents', async () => {
  const db = new Database(':memory:');
  applySchemaMigrations(db);
  const failing = new Proxy(db, {
    get(target, prop) {
      if (prop === 'exec') {
        throw new Error('SQLITE_BUSY modeled store outage');
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Database.Database;
  const handle = createTelemetryIngress({ db: failing, root: ROOT, resolveAuthority: RESOLVE });
  try {
    const result = await deliver(handle, wire());
    assert.equal(result.kind, 'store_unavailable');
    assert.equal(result.ack, false);
    assert.equal(result.terminal, false);
    assert.equal(result.store, undefined); // store was never reached
    assert.equal('errorName' in result, false); // closed classifications only
    assert.deepEqual(Object.keys(result).sort(), ['ack', 'gatewayId', 'kind', 'payloadBytes', 'terminal']);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes('SQLITE_BUSY'), false);
    assert.equal(serialized.includes('23.4'), false); // no sample values
    assert.equal(serialized.includes('telemetry'), false); // no topic echo either
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// review r2 regressions: outer transaction, malformed resolver, closed
// sanitized classifications
// ---------------------------------------------------------------------------

test('an open outer transaction fails store_unavailable before any write (probe regression)', async () => {
  const h = harness();
  try {
    h.db.exec('BEGIN');
    assert.equal(h.db.inTransaction, true);
    const result = await deliver(h.handle, wire());
    assert.equal(result.kind, 'store_unavailable');
    assert.equal(result.ack, false); // never ACK data an outer ROLLBACK could discard
    assert.equal(result.terminal, false);
    assert.equal(result.gatewayId, 'gw-001');
    assert.equal(result.store, undefined);
    assert.equal(rows(h.db, 'telemetry_messages'), 0); // nothing joined the caller's transaction
    assert.equal(rows(h.db, 'device_latest'), 0);
    h.db.exec('ROLLBACK');
    assert.equal(getTelemetryMessageRow(h.db, `gw-001:${BOOT_A}:27`), undefined);

    // broker redelivery after the caller's transaction ended commits + acks
    const retry = await deliver(h.handle, wire());
    assert.equal(retry.kind, 'committed');
    assert.equal(retry.ack, true);
    assert.notEqual(getTelemetryMessageRow(h.db, `gw-001:${BOOT_A}:27`), undefined);
  } finally {
    if (h.db.inTransaction) {
      h.db.exec('ROLLBACK');
    }
    h.close();
  }
});

test('malformed resolver results are classified authority_unavailable, never thrown', async () => {
  // structurally valid TypeScript but semantically invalid boot id (probe case)
  const badBoot = harness(() => ({ authoritativeBootId: 'NOTHEX', enrollments: [] }));
  try {
    const result = await deliver(badBoot.handle, wire());
    assert.equal(result.kind, 'authority_unavailable');
    assert.equal(result.ack, false);
    assert.equal(result.terminal, false);
    assert.equal(result.gatewayId, 'gw-001');
    assert.equal(JSON.stringify(result).includes('NOTHEX'), false); // no echoed details
    assert.equal(rows(badBoot.db, 'telemetry_messages'), 0);
  } finally {
    badBoot.close();
  }

  // enrollments not an array (cast bypasses the type on purpose)
  const badEnrollments = harness(
    () => ({ authoritativeBootId: BOOT_A, enrollments: 'nope' }) as unknown as GatewayAuthority,
  );
  try {
    assert.equal((await deliver(badEnrollments.handle, wire())).kind, 'authority_unavailable');
    assert.equal((await deliver(badEnrollments.handle, wire())).ack, false);
    assert.equal(rows(badEnrollments.db, 'telemetry_messages'), 0);
  } finally {
    badEnrollments.close();
  }
});

test('retry outcomes stay closed classifications: arbitrary exception names never appear', async () => {
  class VerySpecificResolverOutage extends Error {
    constructor() {
      super('resolver connection pool exhausted for tenant-42');
      this.name = 'VerySpecificResolverOutage';
    }
  }
  const h = harness(() => {
    throw new VerySpecificResolverOutage();
  });
  try {
    const result = await deliver(h.handle, wire());
    assert.equal(result.kind, 'authority_unavailable');
    assert.equal(result.ack, false);
    assert.equal(result.terminal, false);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes('VerySpecificResolverOutage'), false);
    assert.equal(serialized.includes('connection pool exhausted'), false);
    assert.equal(serialized.includes('tenant-42'), false);
    assert.deepEqual(Object.keys(result).sort(), ['ack', 'gatewayId', 'kind', 'payloadBytes', 'terminal']);
  } finally {
    h.close();
  }
});

// ---------------------------------------------------------------------------
// construction misuse
// ---------------------------------------------------------------------------

test('invalid configured roots and non-function resolvers fail at construction', async () => {
  const db = new Database(':memory:');
  applySchemaMigrations(db);
  try {
    assert.throws(() => createTelemetryIngress({ db, root: 'foo/+', resolveAuthority: RESOLVE }));
    assert.throws(() => createTelemetryIngress({ db, root: '', resolveAuthority: RESOLVE }));
    // @ts-expect-error programmed misuse: resolver is not a function
    assert.throws(() => createTelemetryIngress({ db, root: ROOT, resolveAuthority: 'nope' }));
    // delivery ARGUMENTS stay programming errors (thrown TypeError), while
    // runtime data (packets, resolver results, db state) is classified
    const handle = createTelemetryIngress({ db, root: ROOT, resolveAuthority: RESOLVE });
    await assert.rejects(() =>
      handle({
        topic: `${ROOT}/v1/gateways/gw-001/telemetry`,
        payload: packet(wire()),
        retained: 'no' as unknown as boolean,
        receivedAtMs: RECEIVED_AT,
      }),
    );
    assert.equal(rows(db, 'telemetry_messages'), 0);
  } finally {
    db.close();
  }
});
