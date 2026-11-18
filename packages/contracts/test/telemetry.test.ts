import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ContractError, SENSOR_UNITS, canonicalTelemetrySample, gatewayMqttRoute,
  parseGatewayEnvelope, parseGatewayTelemetry, parseGatewayTelemetryAtTopic,
} from "../src/index.ts";

const boot = "8f67b2a0c1d345ee";
const root = "test-fixtures/revc";
const topic = `${root}/v1/gateways/gw-001/telemetry`;

function wire(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 1, message_id: `gw-001:${boot}:27`, source_id: "gw-001", boot_id: boot,
    seq: 27, timestamp_ms: 1_800_000_000_000, uptime_ms: 27000, clock_synced: true,
    device_id: "gw-001/modbus/3/9600/2", bus: { port: 3, connector: "J11", baudrate: 9600, address: 2 },
    profile_id: "tastek_th", profile_version: "1.0.0", sample_interval_ms: 200, actual_interval_ms: 205,
    schedule_lag_ms: 5, values: { temperature: 23.4, humidity: 55.6 },
    quality: { temperature: "good", humidity: "good" }, registers: [556, 234], replayed: false,
    ...overrides,
  };
}

const errorAt = (field: string) => (error: unknown): boolean => error instanceof ContractError && error.field === field;

test("M1 telemetry accepts the design vector as JSON, ignores optional extensions and freezes copies", () => {
  const input = wire();
  const sample = parseGatewayTelemetryAtTopic(root, topic, JSON.stringify({ ...input, ignored_extension: true }));
  assert.deepEqual(sample, input);
  const parsedObject = parseGatewayTelemetry(input);
  assert.notEqual(parsedObject.bus, input.bus);
  assert.notEqual(parsedObject.values, input.values);
  for (const part of [sample, sample.bus, sample.values, sample.quality, sample.registers]) {
    assert.equal(Object.isFrozen(part), true);
  }
});

test("M1 envelope requires canonical message identity and consistent time validity", () => {
  const unsynced = parseGatewayEnvelope(wire({ seq: 0, message_id: `gw-001:${boot}:0`, clock_synced: false, timestamp_ms: null }));
  assert.equal(unsynced.timestamp_ms, null);
  assert.equal(unsynced.seq, 0);
  assert.equal(Object.hasOwn(unsynced, "device_id"), false);
  assert.throws(() => parseGatewayEnvelope(wire({ schema_version: 2 })), { code: "unsupported_schema_version" });
  for (const [field, value] of Object.entries({ source_id: "GW-001", boot_id: boot.toUpperCase(),
    seq: 2 ** 53, message_id: `gw-001:${boot}:027`, uptime_ms: -1, timestamp_ms: null })) {
    assert.throws(() => parseGatewayEnvelope(wire({ [field]: value })), errorAt(field));
  }
  assert.throws(() => parseGatewayTelemetry(wire({ clock_synced: false })), errorAt("timestamp_ms"));
  assert.throws(() => parseGatewayTelemetry(wire({ clock_synced: "false" })), errorAt("clock_synced"));
});

test("J9 and J11 keep distinct identities at the same Modbus address; wrong topic and bus are rejected", () => {
  const j9 = wire({ device_id: "gw-001/modbus/2/9600/1", bus: { port: 2, connector: "J9", baudrate: 9600, address: 1 } });
  const j11 = wire({ device_id: "gw-001/modbus/3/9600/1", bus: { port: 3, connector: "J11", baudrate: 9600, address: 1 },
    seq: 28, message_id: `gw-001:${boot}:28` });
  assert.notEqual(parseGatewayTelemetryAtTopic(root, topic, j9).device_id, parseGatewayTelemetryAtTopic(root, topic, j11).device_id);
  assert.throws(() => parseGatewayTelemetry({ ...j9, device_id: j11.device_id }), errorAt("device_id"));
  assert.throws(() => parseGatewayTelemetry({ ...j9, bus: { ...j9.bus, connector: "J11" } }), errorAt("bus.connector"));
  assert.throws(() => parseGatewayTelemetry({ ...j9, bus: { ...j9.bus, address: 248 } }), errorAt("bus.address"));
  assert.throws(() => parseGatewayTelemetryAtTopic(root, topic.replace("gw-001", "gw-002"), j9), errorAt("topic"));
  assert.throws(() => parseGatewayTelemetryAtTopic(root, `${topic}/extra`, j9), errorAt("topic"));
});

test("gateway topic policy exposes exact topics, QoS 1 and the correct retain flags", () => {
  const retention = { telemetry: false, status: true, online: true, inventory: true, commands: false, acks: false } as const;
  for (const channel of Object.keys(retention) as (keyof typeof retention)[]) {
    assert.deepEqual(gatewayMqttRoute(root, "gw-001", channel), {
      topic: `${root}/v1/gateways/gw-001/${channel}`, qos: 1, retain: retention[channel],
    });
  }
  for (const invalidRoot of ["", "/extra", "foo//bar", "foo/", "foo/+", "foo#bar", "foo\u0000bar"]) {
    assert.throws(() => gatewayMqttRoute(invalidRoot, "gw-001", "telemetry"), errorAt("root"));
  }
});

test("field quality and numeric ranges on the wire reject stale values and invalid registers", () => {
  assert.deepEqual(Object.keys(SENSOR_UNITS).sort(), ["co2", "humidity", "illuminance", "soil_moisture", "soil_temperature", "temperature"]);
  const valid = parseGatewayTelemetry(wire({ values: { humidity: null }, quality: { humidity: "out_of_range", temperature: "unknown" }, actual_interval_ms: null }));
  assert.deepEqual(valid.values, { humidity: null });
  assert.equal(valid.actual_interval_ms, null);
  assert.throws(() => parseGatewayTelemetry(wire({ values: { temperature: NaN } })), errorAt("values.temperature"));
  assert.throws(() => parseGatewayTelemetry(wire({ quality: { temperature: "invalid", humidity: "good" } })), errorAt("values.temperature"));
  assert.throws(() => parseGatewayTelemetry(wire({ values: { temperature: null } })), errorAt("values.temperature"));
  assert.throws(() => parseGatewayTelemetry(wire({ values: { temperature: 22, mystery: 7 } })), errorAt("values.mystery"));
  assert.throws(() => parseGatewayTelemetry(wire({ filtered_values: { co2: 432 } })), errorAt("filtered_values.co2"));
  assert.throws(() => parseGatewayTelemetry(wire({ registers: [65_536] })), errorAt("registers[0]"));
  assert.throws(() => parseGatewayTelemetry(wire({ sample_interval_ms: 99 })), errorAt("sample_interval_ms"));
  assert.throws(() => parseGatewayTelemetry(wire({ replayed: "false" })), errorAt("replayed"));
});

test("A05 sample comparison input is stable across key order, retransmission and replay metadata", () => {
  const input = wire({ filtered_values: { humidity: 55.5 } });
  const canonical = canonicalTelemetrySample(parseGatewayTelemetry(input));
  const golden = '{"actual_interval_ms":205,"boot_id":"8f67b2a0c1d345ee","bus":{"address":2,"baudrate":9600,"connector":"J11","port":3},"clock_synced":true,"device_id":"gw-001/modbus/3/9600/2","filtered_values":{"humidity":55.5},"message_id":"gw-001:8f67b2a0c1d345ee:27","profile_id":"tastek_th","profile_version":"1.0.0","quality":{"humidity":"good","temperature":"good"},"registers":[556,234],"sample_interval_ms":200,"schedule_lag_ms":5,"schema_version":1,"seq":27,"source_id":"gw-001","timestamp_ms":1800000000000,"uptime_ms":27000,"values":{"humidity":55.6,"temperature":23.4}}';
  assert.equal(canonical, golden);
  const retransmission = { ...input, values: { humidity: 55.6, temperature: 23.4 }, quality: { humidity: "good", temperature: "good" } };
  const replay = { ...retransmission, replayed: true, received_at_ms: 1_800_000_000_123 };
  for (const copy of [retransmission, replay]) {
    assert.equal(canonicalTelemetrySample(parseGatewayTelemetry(copy)), canonical);
  }
  for (const change of [{ timestamp_ms: 1_800_000_000_001 }, { schedule_lag_ms: 6 }, { registers: [234, 556] },
    { filtered_values: { humidity: 55.0 } }, { values: { temperature: 23.5, humidity: 55.6 } }]) {
    assert.notEqual(canonicalTelemetrySample(parseGatewayTelemetry({ ...replay, ...change })), canonical);
  }
});
