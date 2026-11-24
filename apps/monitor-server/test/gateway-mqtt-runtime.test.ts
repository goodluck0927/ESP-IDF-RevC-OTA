/**
 * Production-entry MQTT runtime tests (design §7/§8.1/§11.1; W4 production
 * entry). Everything runs OFFLINE: strict config parsing against temp files,
 * secret-free error surfaces, and a scripted fake MQTT.js factory driving
 * the coordinator-owned transport adapter — no broker, no network, no VM.
 *
 * Covers: the optional mqtt_config_file key on the existing strict server
 * config (legacy configs unchanged); strict local MQTT JSON (broker_url
 * mqtts without credentials, bounded finite gateway registry, per-enrollment
 * scalar shape, exactly one explicit authentication method, absolute
 * paths); credentials never echoed; broker outage retries with bounded
 * backoff then recovers; wire loss reconnects and re-challenges; the full
 * wire chain (CONNACK -> challenge -> status reply -> confirmed boot ->
 * telemetry promotion with manual PUBACK) through the real transport
 * adapter; open-DB-transaction deliveries delay the ack and retire the
 * connection; stop() is idempotent and leaves no background work.
 *
 * Run with the Node v26 local-addon hook (better-sqlite3).
 */
import { strict as assert } from 'node:assert';
import test, { after, before } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { ConfigError, parseProductionConfig } from '../src/config.ts';
import { applySchemaMigrations } from '../src/db.ts';
import { asStorage, type Storage } from '../src/storage.ts';
import { gatewayMqttRoute } from '../src/contracts-api.ts';
import type { MqttJsConnect } from '../src/gateway-mqttjs-transport.ts';
import {
  createGatewayMqttRuntime,
  loadMqttRuntimeConfig,
  parseMqttRuntimeConfig,
  resolveMqttJsConnect,
  DEFAULT_MQTT_RETRY_SCHEDULE_MS,
  MAX_MQTT_GATEWAYS,
  type GatewayMqttRuntime,
} from '../src/gateway-mqtt-runtime.ts';

const ROOT = 'test-fixtures/revc';
const BOOT_A = '8f67b2a0c1d345ee';
const DEVICE = 'gw-001/modbus/3/9600/2';
const WALL = 1_800_000_050_000;
const SECRET_USERNAME = 'svc-secret-name-xyz';
const SECRET_PASSWORD = 'super-secret-password-123';

const ENROLLMENT_JSON = {
  gateway_id: 'gw-001',
  device_id: DEVICE,
  profile_id: 'tastek_th',
  profile_version: '1.0.0',
  accepted_interval_ms: 200,
  status: 'accepted',
};

let tmp = '';
let configCounter = 0;

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'revc-mqtt-rt-'));
  writeFileSync(join(tmp, 'ca.pem'), '-----BEGIN CERTIFICATE-----\nfake-ca\n');
  writeFileSync(join(tmp, 'client.crt'), '-----BEGIN CERTIFICATE-----\nfake-cert\n');
  writeFileSync(join(tmp, 'client.key'), '-----BEGIN PRIVATE KEY-----\nfake-key\n');
  writeFileSync(join(tmp, 'password.txt'), `${SECRET_PASSWORD}\n`);
});

after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function mqttJson(kind: 'user' | 'mtls', overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const json: Record<string, unknown> = {
    broker_url: 'mqtts://broker.example.test:8883',
    client_id: 'revc-monitor-1',
    root: ROOT,
    ca_file: join(tmp, 'ca.pem'),
    ...(kind === 'user'
      ? { username: SECRET_USERNAME, password_file: join(tmp, 'password.txt') }
      : { client_cert_file: join(tmp, 'client.crt'), client_key_file: join(tmp, 'client.key') }),
    gateways: [
      { gateway_id: 'gw-001', enrollments: [ENROLLMENT_JSON] },
      { gateway_id: 'gw-002', enrollments: [] },
    ],
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete json[key];
    } else {
      json[key] = value;
    }
  }
  return json;
}

function configPath(kind: 'user' | 'mtls', overrides: Record<string, unknown> = {}): string {
  const file = join(tmp, `config-${configCounter++}.json`);
  writeFileSync(file, JSON.stringify(mqttJson(kind, overrides)));
  return file;
}

function topicFor(gatewayId: string, channel: 'status' | 'telemetry'): string {
  return gatewayMqttRoute(ROOT, gatewayId, channel).topic;
}

// ---------------------------------------------------------------------------
// scripted offline MQTT.js factory
// ---------------------------------------------------------------------------

class FakeMqttClient {
  readonly subscriptions: { topic: string; qos: 1; rap: true; rh: 0 }[] = [];
  readonly publishes: { topic: string; payload: Buffer; qos: 1; retain: false }[] = [];
  ended = false;
  private onceListeners = new Map<string, (() => void)[]>();
  private onListeners = new Map<string, (() => void)[]>();

  once(event: 'connect' | 'close' | 'error', listener: () => void): unknown {
    const list = this.onceListeners.get(event) ?? [];
    list.push(listener);
    this.onceListeners.set(event, list);
    return this;
  }

  on(event: 'connect' | 'close' | 'error', listener: () => void): unknown {
    const list = this.onListeners.get(event) ?? [];
    list.push(listener);
    this.onListeners.set(event, list);
    return this;
  }

  fire(event: 'connect' | 'close' | 'error'): void {
    for (const listener of this.onceListeners.get(event) ?? []) listener();
    this.onceListeners.delete(event);
    for (const listener of [...(this.onListeners.get(event) ?? [])]) listener();
  }

  handleMessage(_packet: unknown, _done: (error?: Error) => void): void {
    // Replaced by the transport adapter when the connection is established.
  }

  async subscribeAsync(
    topic: string,
    options: { qos: 1; rap: true; rh: 0 },
  ): Promise<readonly { topic: string; qos: number }[]> {
    this.subscriptions.push({ topic, ...options });
    return [{ topic, qos: 1 }];
  }

  async publishAsync(topic: string, payload: Buffer, options: { qos: 1; retain: false }): Promise<unknown> {
    this.publishes.push({ topic, payload: Buffer.from(payload), ...options });
    return undefined;
  }

  end(_force: true): unknown {
    this.ended = true;
    return this;
  }
}

interface ScriptedBroker {
  readonly clients: FakeMqttClient[];
  readonly connect: MqttJsConnect;
  failNextConnects: number;
}

function scriptedBroker(failNextConnects = 0): ScriptedBroker {
  const clients: FakeMqttClient[] = [];
  const broker: ScriptedBroker = {
    clients,
    failNextConnects,
    connect: (_url, _options) => {
      if (broker.failNextConnects > 0) {
        broker.failNextConnects -= 1;
        throw new Error('simulated broker unreachable');
      }
      const client = new FakeMqttClient();
      clients.push(client);
      queueMicrotask(() => client.fire('connect'));
      return client;
    },
  };
  return broker;
}

/** Deliver one wire packet through the adapter-installed handler; the ack box fills on a later tick. */
function deliver(client: FakeMqttClient, topic: string, payload: Uint8Array, retain = false) {
  const box = { completed: false, error: undefined as Error | undefined };
  client.handleMessage({ qos: 1, topic, payload: Buffer.from(payload), retain }, (err) => {
    box.error = err;
    box.completed = true;
  });
  return box;
}

async function tick(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function waitFor(predicate: () => boolean, maxTicks = 500): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) return;
    await tick();
  }
  assert.ok(predicate(), 'waitFor: condition never became true');
}

// ---------------------------------------------------------------------------
// message fixtures
// ---------------------------------------------------------------------------

function statusMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const seq = (overrides.seq as number | undefined) ?? 5;
  const boot = (overrides.boot_id as string | undefined) ?? BOOT_A;
  return {
    schema_version: 1,
    message_id: `gw-001:${boot}:${seq}`,
    source_id: 'gw-001',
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

function wire(seq: number): Record<string, unknown> {
  // The transport adapter stamps the real Date.now(); keep the device clock
  // within the fixed 120 s future bound (§11.1).
  return {
    schema_version: 1,
    message_id: `gw-001:${BOOT_A}:${seq}`,
    source_id: 'gw-001',
    boot_id: BOOT_A,
    seq,
    timestamp_ms: Date.now() - 5_000,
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

// ---------------------------------------------------------------------------
// runtime harness
// ---------------------------------------------------------------------------

interface Harness {
  readonly runtime: GatewayMqttRuntime;
  readonly db: Database.Database;
  readonly broker: ScriptedBroker;
  readonly clock: { value: number };
  readonly delays: number[];
  close(): void;
}

function runtimeHarness(
  overrides: {
    failConnects?: number;
    gateways?: unknown;
    reconnectStabilityMs?: number;
    wrapStorage?: (storage: Storage) => Storage;
  } = {},
): Harness {
  const db = new Database(':memory:');
  applySchemaMigrations(db);
  const parsed = loadMqttRuntimeConfig(
    configPath('user', overrides.gateways === undefined ? {} : { gateways: overrides.gateways }),
  );
  const broker = scriptedBroker(overrides.failConnects ?? 0);
  const clock = { value: 10_000 };
  const delays: number[] = [];
  const runtime = createGatewayMqttRuntime({
    db: overrides.wrapStorage?.(asStorage(db)) ?? db,
    parsed,
    mqttConnect: broker.connect,
    sleep: async (ms: number) => {
      delays.push(ms);
      await tick();
    },
    lossPollMs: 1,
    // Tests observe loss inside the window by default: every wire loss is
    // "immediately after a successful start" unless a case opts otherwise.
    reconnectStabilityMs: overrides.reconnectStabilityMs ?? 60_000,
    monotonicNow: () => clock.value,
    wallNow: () => WALL,
  });
  return { runtime, db, broker, clock, delays, close: () => db.close() };
}

/** Fire a wire loss on the newest connection once the runtime reports running. */
async function loseWireOnce(h: Harness): Promise<void> {
  await waitFor(() => h.runtime.getSnapshot().state === 'running');
  const client = h.broker.clients[h.broker.clients.length - 1] as FakeMqttClient;
  client.fire('close');
}

function firstCommandOf(client: FakeMqttClient, index = 0): { command_id: string } {
  const publish = client.publishes[index];
  assert.ok(publish !== undefined, 'expected a published challenge command');
  return JSON.parse(publish.payload.toString('utf8')) as { command_id: string };
}

// ---------------------------------------------------------------------------
// server config: optional mqtt_config_file
// ---------------------------------------------------------------------------

test('production config: optional mqtt_config_file validated, legacy configs unchanged', () => {
  const legacyRaw: Record<string, unknown> = {
    db_path: join(tmp, 'ota.sqlite3'),
    artifact_dir: join(tmp, 'artifacts'),
    service_token_file: join(tmp, 'service-token'),
    devices_file: join(tmp, 'devices.json'),
    listen_host: '0.0.0.0',
    listen_port: 8443,
    public_url: 'https://ota.example.test/',
  };
  const legacy = parseProductionConfig(legacyRaw, 'config');
  assert.equal(legacy.mqtt_config_file, undefined);
  const withMqtt = parseProductionConfig(
    { ...legacyRaw, mqtt_config_file: join(tmp, 'config-0.json') },
    'config',
  );
  assert.equal(withMqtt.mqtt_config_file, join(tmp, 'config-0.json'));
  assert.throws(
    () => parseProductionConfig({ ...legacyRaw, mqtt_config_file: 'relative/config.json' }, 'config'),
    (err: unknown) => err instanceof ConfigError && err.message.includes('mqtt_config_file" must be an absolute path'),
  );
  assert.throws(
    () => parseProductionConfig({ ...legacyRaw, mqtt_config_file: 42 }, 'config'),
    (err: unknown) => err instanceof ConfigError && err.message.includes('mqtt_config_file" must be a non-empty string'),
  );
});

// ---------------------------------------------------------------------------
// strict MQTT config parsing
// ---------------------------------------------------------------------------

test('mqtt runtime config: strict parsing accepts user-pass and mTLS variants', () => {
  const user = parseMqttRuntimeConfig(mqttJson('user'), 'mqtt config');
  assert.equal(user.broker_url, 'mqtts://broker.example.test:8883');
  assert.equal(user.client_id, 'revc-monitor-1');
  assert.equal(user.root, ROOT);
  assert.equal(user.auth.kind, 'user');
  assert.equal(user.auth.username, SECRET_USERNAME);
  assert.equal(user.gateways.length, 2);
  assert.equal(user.gateways[0]?.gatewayId, 'gw-001');
  assert.deepEqual(user.gateways[0]?.enrollments[0], ENROLLMENT_JSON);
  assert.equal(Object.isFrozen(user.gateways[0]?.enrollments[0]), true);
  const mtls = parseMqttRuntimeConfig(mqttJson('mtls'), 'mqtt config');
  assert.equal(mtls.auth.kind, 'mtls');
  assert.equal(mtls.auth.client_cert_file, join(tmp, 'client.crt'));
});

test('mqtt runtime config: rejects malformed shapes with closed problem classifications', () => {
  const cases: readonly [label: string, kind: 'user' | 'mtls', overrides: Record<string, unknown>, expect: string][] = [
    ['unknown key', 'user', { extra_key: 1 }, 'unknown key "extra_key"'],
    ['plain mqtt', 'user', { broker_url: 'mqtt://broker.example.test:1883' }, 'must use mqtts'],
    ['embedded credentials', 'user', { broker_url: 'mqtts://u:p@broker.example.test:8883' }, 'without credentials'],
    ['url path', 'user', { broker_url: 'mqtts://broker.example.test:8883/path' }, 'must not carry a path'],
    ['bad client id', 'user', { client_id: 'has space!' }, 'client_id" must match'],
    ['wildcard root', 'user', { root: 'revc/#' }, 'valid shared route root'],
    ['relative ca file', 'user', { ca_file: 'ca.pem' }, 'ca_file" must be an absolute path'],
    ['no authentication', 'user', { username: undefined, password_file: undefined }, 'explicit broker authentication is required'],
    ['both authentication methods', 'user', { client_cert_file: join(tmp, 'client.crt'), client_key_file: join(tmp, 'client.key') }, 'exactly one authentication method'],
    ['username without password file', 'user', { password_file: undefined }, 'configured together'],
    ['cert without key', 'mtls', { client_key_file: undefined }, 'configured together'],
    ['gateways not array', 'user', { gateways: 'nope' }, 'gateways" must be an array'],
    ['gateways empty', 'user', { gateways: [] }, 'gateways" must be an array of 1'],
    ['registry too large', 'user', { gateways: Array.from({ length: MAX_MQTT_GATEWAYS + 1 }, (_, i) => ({ gateway_id: `gw-${String(i).padStart(3, '0')}`, enrollments: [] })) }, 'gateways" must be an array of 1'],
    ['duplicate gateway', 'user', { gateways: [{ gateway_id: 'gw-001', enrollments: [] }, { gateway_id: 'gw-001', enrollments: [] }] }, 'duplicate "gateway_id"'],
    ['unknown gateway field', 'user', { gateways: [{ gateway_id: 'gw-001', enrollments: [], extra: 1 }] }, 'unknown field "extra"'],
    ['invalid gateway identity', 'user', { gateways: [{ gateway_id: 'GW/1', enrollments: [] }] }, 'valid route identity'],
    ['enrollment: bad status', 'user', { gateways: [{ gateway_id: 'gw-001', enrollments: [{ ...ENROLLMENT_JSON, status: 'retired' }] }] }, 'status" must be'],
    ['enrollment: bad profile version', 'user', { gateways: [{ gateway_id: 'gw-001', enrollments: [{ ...ENROLLMENT_JSON, profile_version: 'one' }] }] }, 'semantic version'],
    ['enrollment: interval too small', 'user', { gateways: [{ gateway_id: 'gw-001', enrollments: [{ ...ENROLLMENT_JSON, accepted_interval_ms: 50 }] }] }, 'accepted_interval_ms" must be an integer'],
    ['enrollment: interval too large', 'user', { gateways: [{ gateway_id: 'gw-001', enrollments: [{ ...ENROLLMENT_JSON, accepted_interval_ms: 999_999 }] }] }, 'accepted_interval_ms" must be an integer'],
    ['enrollment: foreign device id', 'user', { gateways: [{ gateway_id: 'gw-001', enrollments: [{ ...ENROLLMENT_JSON, device_id: 'gw-009/modbus/3/9600/2' }] }] }, 'under the owning gateway'],
    ['enrollment: unknown field', 'user', { gateways: [{ gateway_id: 'gw-001', enrollments: [{ ...ENROLLMENT_JSON, lease: 1 }] }] }, 'unknown field "lease"'],
    ['enrollment: gateway mismatch', 'user', { gateways: [{ gateway_id: 'gw-001', enrollments: [{ ...ENROLLMENT_JSON, gateway_id: 'gw-002' }] }] }, 'must match the enclosing registry gateway'],
  ];
  for (const [label, kind, overrides, expect] of cases) {
    assert.throws(
      () => parseMqttRuntimeConfig(mqttJson(kind, overrides), 'mqtt config'),
      (err: unknown) => err instanceof ConfigError && err.message.includes(expect),
      `case "${label}" should fail with: ${expect}`,
    );
  }
});

test('mqtt runtime config and loader never echo credentials or file contents', () => {
  // A parse failure must not leak the username value or password bytes.
  const secretPath = configPath('user', {
    gateways: [{ gateway_id: 'gw-001', enrollments: [] }, { gateway_id: 'gw-001', enrollments: [] }],
  });
  try {
    loadMqttRuntimeConfig(secretPath);
    assert.fail('expected ConfigError');
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    assert.ok(!err.message.includes(SECRET_USERNAME), 'username leaked');
    assert.ok(!err.message.includes(SECRET_PASSWORD), 'password leaked');
  }
  // Read failures report the path only, never contents or raw I/O errors.
  assert.throws(
    () => loadMqttRuntimeConfig(configPath('mtls', { client_key_file: join(tmp, 'missing.key') })),
    (err: unknown) => err instanceof ConfigError && err.message.includes('could not be read') && !err.message.includes(SECRET_PASSWORD),
  );
  assert.throws(
    () => loadMqttRuntimeConfig(join(tmp, 'missing-config.json')),
    (err: unknown) => err instanceof ConfigError && err.message.includes('could not be read'),
  );
});

test('loadMqttRuntimeConfig reads bounded auth material into memory', () => {
  const user = loadMqttRuntimeConfig(configPath('user'));
  assert.ok(user.ca.length > 0);
  assert.equal(user.clientTls, null);
  assert.deepEqual(user.auth, { username: SECRET_USERNAME, password: SECRET_PASSWORD });
  const mtls = loadMqttRuntimeConfig(configPath('mtls'));
  assert.equal(mtls.auth, null);
  assert.ok((mtls.clientTls?.cert.length ?? 0) > 0);
  assert.ok((mtls.clientTls?.key.length ?? 0) > 0);
  // Password file: BOM/whitespace trimmed; oversized material rejected.
  const trimmedFile = join(tmp, 'password-trimmed.txt');
  writeFileSync(trimmedFile, `﻿ ${SECRET_PASSWORD} \n`);
  const trimmed = loadMqttRuntimeConfig(configPath('user', { password_file: trimmedFile }));
  assert.equal(trimmed.auth?.password, SECRET_PASSWORD);
  const bigFile = join(tmp, 'password-big.txt');
  writeFileSync(bigFile, 'a'.repeat(257));
  assert.throws(
    () => loadMqttRuntimeConfig(configPath('user', { password_file: bigFile })),
    (err: unknown) => err instanceof ConfigError && err.message.includes('at most'),
  );
  writeFileSync(join(tmp, 'password-empty.txt'), '   \n');
  assert.throws(
    () => loadMqttRuntimeConfig(configPath('user', { password_file: join(tmp, 'password-empty.txt') })),
    (err: unknown) => err instanceof ConfigError && err.message.includes('is empty'),
  );
  // Not valid JSON.
  const badJson = join(tmp, 'config-bad.json');
  writeFileSync(badJson, '{');
  assert.throws(
    () => loadMqttRuntimeConfig(badJson),
    (err: unknown) => err instanceof ConfigError && err.message.includes('not valid JSON'),
  );
});

test('resolveMqttJsConnect fails closed without the externally installed mqtt package', () => {
  // This workspace deliberately has no mqtt dependency; only the deployment
  // installs mqtt@5.16.1 externally. Resolution must fail with a bounded,
  // sanitized error rather than importing something unexpected.
  assert.throws(() => resolveMqttJsConnect(), /mqtt package/);
});

// ---------------------------------------------------------------------------
// runtime lifecycle against the scripted factory
// ---------------------------------------------------------------------------

test('runtime: broker outage retries with bounded backoff, then recovers', async () => {
  const h = runtimeHarness({ failConnects: 2 });
  try {
    await h.runtime.start();
    await waitFor(() => h.runtime.getSnapshot().state === 'running');
    assert.equal(h.broker.clients.length, 1, 'third connect attempt succeeds');
    assert.equal(h.runtime.getSnapshot().startAttempts, 3);
    const firstBackoff = DEFAULT_MQTT_RETRY_SCHEDULE_MS[0] ?? 1_000;
    const secondBackoff = DEFAULT_MQTT_RETRY_SCHEDULE_MS[1] ?? 2_000;
    const backoff = h.delays.filter((d) => d >= firstBackoff);
    assert.deepEqual(backoff, [firstBackoff, secondBackoff]);
    const client = h.broker.clients[0] as FakeMqttClient;
    assert.equal(client.publishes.length, 2, 'one challenge per gateway');
    assert.equal(client.subscriptions.length, 4, 'status+telemetry per gateway');
    assert.deepEqual(
      client.subscriptions.map((s) => s.topic).sort(),
      [topicFor('gw-001', 'status'), topicFor('gw-001', 'telemetry'), topicFor('gw-002', 'status'), topicFor('gw-002', 'telemetry')].sort(),
    );
  } finally {
    await h.runtime.stop();
    h.close();
  }
});

test('runtime: wire loss reconnects and re-challenges every gateway', async () => {
  const h = runtimeHarness();
  try {
    await h.runtime.start();
    await waitFor(() => h.runtime.getSnapshot().state === 'running');
    const first = h.broker.clients[0] as FakeMqttClient;
    first.fire('close');
    await waitFor(() => h.broker.clients.length >= 2);
    await waitFor(() => h.runtime.getSnapshot().state === 'running');
    const second = h.broker.clients[1] as FakeMqttClient;
    assert.equal(first.ended, true, 'old connection force-ended');
    assert.equal(second.publishes.length, 2, 'fresh challenges after reconnect');
    assert.equal(second.subscriptions.length, 4);
    // Loss inside the stability window is backoff-gated, not a fast loop.
    const firstBackoff = DEFAULT_MQTT_RETRY_SCHEDULE_MS[0] ?? 1_000;
    assert.deepEqual(h.delays.filter((d) => d >= firstBackoff), [firstBackoff]);
  } finally {
    await h.runtime.stop();
    h.close();
  }
});

test('runtime: repeated loss right after each start backs off progressively', async () => {
  const h = runtimeHarness();
  try {
    await h.runtime.start();
    // The coordinator stress case: each fresh connection dies immediately
    // after a successful start (e.g. one deferred backlog packet that keeps
    // returning no-ACK). Reconnects must not hot-loop.
    await loseWireOnce(h);
    await waitFor(() => h.broker.clients.length >= 2);
    await loseWireOnce(h);
    // The second reconnect only happens after the 2 s backoff step.
    await waitFor(() => h.broker.clients.length >= 3);
    await waitFor(() => h.runtime.getSnapshot().state === 'running');
    const firstBackoff = DEFAULT_MQTT_RETRY_SCHEDULE_MS[0] ?? 1_000;
    const secondBackoff = DEFAULT_MQTT_RETRY_SCHEDULE_MS[1] ?? 2_000;
    assert.deepEqual(h.delays.filter((d) => d >= firstBackoff), [firstBackoff, secondBackoff]);
  } finally {
    await h.runtime.stop();
    h.close();
  }
});

test('runtime: loss after a stable connection reconnects without backoff', async () => {
  const h = runtimeHarness({ reconnectStabilityMs: 1 });
  try {
    await h.runtime.start();
    await waitFor(() => h.runtime.getSnapshot().state === 'running');
    // Poll ticks accumulate past the 1 ms stability window while healthy.
    for (let i = 0; i < 5; i++) await tick();
    const first = h.broker.clients[0] as FakeMqttClient;
    first.fire('close');
    await waitFor(() => h.broker.clients.length >= 2);
    await waitFor(() => h.runtime.getSnapshot().state === 'running');
    assert.deepEqual(h.delays.filter((d) => d >= 1_000), [], 'stable run forgives the failure budget');
  } finally {
    await h.runtime.stop();
    h.close();
  }
});

test('runtime: full wire chain confirms boot and promotes telemetry via the real adapter', async () => {
  const h = runtimeHarness({ gateways: [{ gateway_id: 'gw-001', enrollments: [ENROLLMENT_JSON] }] });
  try {
    await h.runtime.start();
    await waitFor(() => h.runtime.getSnapshot().state === 'running');
    const client = h.broker.clients[0] as FakeMqttClient;
    // §7: reply to the current challenge on the exact status route.
    const command = firstCommandOf(client);
    const statusBox = deliver(client, topicFor('gw-001', 'status'), Buffer.from(JSON.stringify(statusMessage({ reply_to: command.command_id })), 'utf8'));
    await waitFor(() => statusBox.completed);
    assert.equal(statusBox.error, undefined, 'status reply must be PUBACKed');
    assert.equal(h.runtime.getSnapshot().session.gateways[0]?.authoritativeBootId, BOOT_A);
    // §11.1: enrolled telemetry promotes device_latest.
    const telemetryBox = deliver(client, topicFor('gw-001', 'telemetry'), Buffer.from(JSON.stringify(wire(1)), 'utf8'));
    await waitFor(() => telemetryBox.completed);
    assert.equal(telemetryBox.error, undefined, 'telemetry must be PUBACKed');
    const latest = h.db.prepare('SELECT device_id FROM device_latest').all() as { device_id: string }[];
    assert.deepEqual(latest.map((row) => row.device_id), [DEVICE]);
    assert.equal((h.db.prepare('SELECT count(*) AS n FROM telemetry_messages').get() as { n: number }).n, 1);
  } finally {
    await h.runtime.stop();
    h.close();
  }
});

test('runtime: the wire PUBACK waits until the storage transaction commits', async () => {
  let releaseCommit!: () => void;
  const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve; });
  let readyToCommit = false;
  const h = runtimeHarness({
    gateways: [{ gateway_id: 'gw-001', enrollments: [ENROLLMENT_JSON] }],
    wrapStorage: (storage) => ({
      ...storage,
      write(work) {
        return storage.write(async (tx) => {
          const result = await work(tx);
          readyToCommit = true;
          await commitGate;
          return result;
        });
      },
    }),
  });
  try {
    await h.runtime.start();
    await waitFor(() => h.runtime.getSnapshot().state === 'running');
    const client = h.broker.clients[0] as FakeMqttClient;
    const packet = Buffer.from(JSON.stringify(wire(1)));
    const box = deliver(client, topicFor('gw-001', 'telemetry'), packet);
    await waitFor(() => readyToCommit);
    assert.equal(h.db.inTransaction, true);
    assert.equal(box.completed, false);
    releaseCommit();
    await waitFor(() => box.completed);
    assert.equal(box.error, undefined);
    assert.equal(h.db.inTransaction, false);
    assert.equal((h.db.prepare('SELECT count(*) AS n FROM telemetry_messages').get() as { n: number }).n, 1);
  } finally {
    releaseCommit();
    await h.runtime.stop();
    h.close();
  }
});

test('runtime: late gateway announcement triggers a bounded new challenge', async () => {
  const h = runtimeHarness({ gateways: [{ gateway_id: 'gw-001', enrollments: [ENROLLMENT_JSON] }] });
  try {
    await h.runtime.start();
    await waitFor(() => h.runtime.getSnapshot().state === 'running');
    const client = h.broker.clients[0] as FakeMqttClient;
    const topic = topicFor('gw-001', 'status');
    const announce = Buffer.from(JSON.stringify(statusMessage()));
    const first = firstCommandOf(client);
    h.clock.value += 4_000; // Initial challenge was sent before the gateway subscribed.
    deliver(client, topic, announce, true);
    deliver(client, topic, Buffer.from(JSON.stringify(statusMessage({ online: false }))));
    await tick();
    await tick();
    assert.equal(client.publishes.length, 1);

    deliver(client, topic, announce);
    deliver(client, topic, announce);
    await waitFor(() => client.publishes.length === 2);
    const second = JSON.parse(client.publishes[1]!.payload.toString()) as { command_id: string };
    assert.notEqual(second.command_id, first.command_id);
    assert.equal(h.runtime.getSnapshot().session.gateways[0]?.authoritativeBootId, null);
    deliver(client, topic, Buffer.from(JSON.stringify(statusMessage({ reply_to: first.command_id }))));
    assert.equal(h.runtime.getSnapshot().session.gateways[0]?.authoritativeBootId, null);
    deliver(client, topic, Buffer.from(JSON.stringify(statusMessage({ reply_to: second.command_id }))));
    await waitFor(() => h.runtime.getSnapshot().session.gateways[0]?.authoritativeBootId === BOOT_A);

    deliver(client, topic, announce);
    h.clock.value += 2_999;
    await tick();
    await tick();
    assert.equal(client.publishes.length, 2);
    h.clock.value += 1;
    await waitFor(() => client.publishes.length === 3);
  } finally {
    await h.runtime.stop();
    h.close();
  }
});

test('runtime: open DB transaction delays the ack and retires the connection', async () => {
  const h = runtimeHarness({ gateways: [{ gateway_id: 'gw-001', enrollments: [ENROLLMENT_JSON] }] });
  try {
    await h.runtime.start();
    await waitFor(() => h.runtime.getSnapshot().state === 'running');
    const client = h.broker.clients[0] as FakeMqttClient;
    h.db.exec('BEGIN');
    const box = deliver(client, topicFor('gw-001', 'telemetry'), Buffer.from(JSON.stringify(wire(2)), 'utf8'));
    await tick();
    await tick();
    assert.ok(box.error instanceof Error, 'uncommitted delivery must not PUBACK');
    h.db.exec('ROLLBACK');
    // The transport retires the connection on retry; the runtime reconnects.
    await waitFor(() => h.broker.clients.length >= 2);
    await waitFor(() => h.runtime.getSnapshot().state === 'running');
    const rows = h.db.prepare('SELECT count(*) AS n FROM device_latest').get() as { n: number };
    assert.equal(rows.n, 0, 'uncommitted telemetry must not promote device_latest');
  } finally {
    await h.runtime.stop();
    h.close();
  }
});

test('runtime: stop is idempotent and leaves no background work before DB close', async () => {
  const h = runtimeHarness();
  try {
    await h.runtime.start();
    await waitFor(() => h.runtime.getSnapshot().state === 'running');
    await h.runtime.stop();
    assert.equal(h.runtime.getSnapshot().state, 'stopped');
    await h.runtime.stop();
    assert.equal(h.runtime.getSnapshot().state, 'stopped');
    const clientsAtStop = h.broker.clients.length;
    const last = h.broker.clients[clientsAtStop - 1] as FakeMqttClient;
    last.fire('close');
    await h.runtime.start(); // no restart after stop
    for (let i = 0; i < 20; i++) await tick();
    assert.equal(h.broker.clients.length, clientsAtStop, 'no reconnects after stop');
    assert.equal(h.runtime.getSnapshot().session.state, 'stopped');
  } finally {
    h.close();
  }
});
