import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ContractError, gatewayMqttRoute, parseGatewayInventory, parseGatewayInventoryAtTopic,
  parseGatewayStatus, parseGatewayStatusAtTopic,
} from "../src/index.ts";

const envelope = {
  schema_version: 1, source_id: "gw-001", boot_id: "8f67b2a0c1d345ee", seq: 7,
  message_id: "gw-001:8f67b2a0c1d345ee:7", timestamp_ms: null, clock_synced: false, uptime_ms: 1500,
};
const j9 = { device_id: "gw-001/modbus/2/9600/1", bus: { port: 2, connector: "J9", baudrate: 9600, address: 1 } };
const j11 = { device_id: "gw-001/modbus/3/9600/1", bus: { port: 3, connector: "J11", baudrate: 9600, address: 1 } };
const light = { ...j9, profile_id: "mt_light", profile_status: "feature_match", fields: ["illuminance"],
  sample_interval_ms: 200, accepted_interval_ms: 250 };
const co2 = { ...j11, profile_id: "co2_u16_candidate", profile_status: "candidate", fields: ["co2"],
  sample_interval_ms: 200, accepted_interval_ms: 250 };
const inventory = { ...envelope, inventory_revision: 3, complete: true, devices: [light, co2] };
const health = { ...j11, sensor_ok: false, last_success_age_ms: null, last_error: "ERR_TIMEOUT",
  sample_interval_ms: 200, accepted_interval_ms: 250, actual_interval_ms: null, schedule_lag_ms: 30,
  rate_limit_reason: "bus_capacity" };
const status = { ...envelope, online: true, wifi_rssi: -65, free_heap: 102400,
  firmware_version: "0.1.2", profile_version: "1.0.0", read_failures: 3, cache_depth: 9,
  dropped_samples: 2, reset_reason: "POWERON", queue_depth: 8, queue_oldest_age_ms: 42, devices: [health] };
const root = "fixture/revc";
const route = (channel: "inventory" | "status", source = envelope.source_id) => gatewayMqttRoute(root, source, channel).topic;
const errorAt = (field: string) => (error: unknown) => error instanceof ContractError && error.field === field;

test("M1 inventory keeps same-address stations distinct by port and freezes descriptors", () => {
  const parsed = parseGatewayInventoryAtTopic(root, route("inventory"), JSON.stringify({ ...inventory, extra: true }));
  assert.deepEqual(parsed, inventory);
  assert.notEqual(parsed.devices[0]?.bus, j9.bus);
  for (const item of [parsed, parsed.devices, parsed.devices[0], parsed.devices[0]?.fields, parsed.devices[0]?.bus]) {
    assert.ok(item && Object.isFrozen(item));
  }
  assert.deepEqual(parseGatewayInventory({ ...inventory, devices: [] }).devices, []);
});

test("M1 inventory rejects partial snapshots, duplicates, wrong identities and unregistered fields", () => {
  assert.throws(() => parseGatewayInventory({ ...inventory, complete: false }), errorAt("complete"));
  assert.throws(() => parseGatewayInventory({ ...inventory, inventory_revision: -1 }), errorAt("inventory_revision"));
  assert.throws(() => parseGatewayInventory({ ...inventory, devices: Array(33).fill(light) }), errorAt("devices"));
  assert.throws(() => parseGatewayInventory({ ...inventory, devices: [light, { ...light,
    device_id: "gw-001/modbus/2/19200/1", bus: { ...light.bus, baudrate: 19200 } }] }), errorAt("devices[1].device_id"));
  assert.throws(() => parseGatewayInventory({ ...inventory, devices: [{ ...light, device_id: co2.device_id }] }), errorAt("devices[0].device_id"));
  for (const fields of [["lux"], ["illuminance", "illuminance"]]) {
    assert.throws(() => parseGatewayInventory({ ...inventory, devices: [{ ...light, fields }] }), errorAt("devices[0].fields"));
  }
  assert.throws(() => parseGatewayInventoryAtTopic(root, route("inventory", "gw-002"), inventory), errorAt("topic"));
});

test("M1 inventory permits presence-only unknown devices without qualifying a sampling profile", () => {
  const unknown = { ...j11, profile_id: null, profile_status: "unknown", fields: [],
    sample_interval_ms: null, accepted_interval_ms: null };
  assert.deepEqual(parseGatewayInventory({ ...inventory, devices: [unknown] }).devices, [unknown]);
  assert.throws(() => parseGatewayInventory({ ...inventory, devices: [{ ...unknown, fields: ["co2"] }] }), errorAt("devices[0].profile_status"));
  assert.throws(() => parseGatewayInventory({ ...inventory, devices: [{ ...co2, accepted_interval_ms: 100 }] }), errorAt("devices[0].accepted_interval_ms"));
});

test("M1 status preserves separate schedule, actual and admitted intervals and nullable health fields", () => {
  assert.deepEqual(parseGatewayStatusAtTopic(root, route("status"), status), status);
  const parsed = parseGatewayStatus({ ...status, wifi_rssi: null, devices: [{ ...health, actual_interval_ms: 210 }] });
  assert.equal(parsed.wifi_rssi, null);
  assert.equal(parsed.devices[0]?.actual_interval_ms, 210);
  assert.equal(parsed.devices[0]?.accepted_interval_ms, 250);
  assert.ok(Object.isFrozen(parsed.devices[0]));
});

test("M1 status rejects invalid counters, timestamps, routes and endpoint health", () => {
  assert.throws(() => parseGatewayStatus({ ...status, queue_depth: -1 }), errorAt("queue_depth"));
  assert.throws(() => parseGatewayStatus({ ...status, timestamp_ms: 1 }), errorAt("timestamp_ms"));
  assert.throws(() => parseGatewayStatus({ ...status, devices: [{ ...health, last_success_age_ms: -1 }] }), errorAt("devices[0].last_success_age_ms"));
  assert.throws(() => parseGatewayStatus({ ...status, devices: [{ ...health, accepted_interval_ms: 100 }] }), errorAt("devices[0].accepted_interval_ms"));
  assert.throws(() => parseGatewayStatusAtTopic(root, route("inventory"), status), errorAt("topic"));
});

const COMMAND = "123e4567-e89b-42d3-a456-426614174000"; // canonical v4, variant a

test("M1 status carries the optional request_status reply_to and omits it when absent", () => {
  // absent: legacy shape preserved — no reply_to key appears in the parsed output
  const plain = parseGatewayStatusAtTopic(root, route("status"), status);
  assert.ok(!("reply_to" in plain));
  assert.deepEqual(plain, status);

  // present and canonical: round-trips through the strict parser and route check
  const challenged = parseGatewayStatusAtTopic(root, route("status"), { ...status, reply_to: COMMAND });
  assert.equal(challenged.reply_to, COMMAND);
  assert.deepEqual(challenged, { ...status, reply_to: COMMAND });
  assert.ok(Object.isFrozen(challenged));
  // an explicitly undefined value is treated as omitted, not as invalid
  assert.ok(!("reply_to" in parseGatewayStatusAtTopic(root, route("status"), { ...status, reply_to: undefined })));
});

test("M1 heartbeat is a periodic online status, exclusive of challenge replies", () => {
  assert.deepEqual(parseGatewayStatus({ ...status, heartbeat: true }), { ...status, heartbeat: true });
  for (const overrides of [{ heartbeat: false }, { heartbeat: "true" }, { heartbeat: null },
    { heartbeat: true, online: false }, { heartbeat: true, reply_to: COMMAND }]) {
    assert.throws(() => parseGatewayStatus({ ...status, ...overrides }), errorAt("heartbeat"));
  }
});

test("M1 status rejects any present but malformed reply_to", () => {
  for (const reply_to of [
    "not-a-uuid", "", 123, null, true, {},
    "123e4567-e89b-42d3-a456-42661417400", // 35 chars
    "123E4567-E89B-42D3-A456-426614174000", // uppercase
    "123e4567-e89b-02d3-a456-426614174000", // version 0
    "123e4567-e89b-42d3-c456-426614174000", // variant 1100
  ]) {
    assert.throws(() => parseGatewayStatus({ ...status, reply_to }), errorAt("reply_to"), JSON.stringify(reply_to));
  }
});
