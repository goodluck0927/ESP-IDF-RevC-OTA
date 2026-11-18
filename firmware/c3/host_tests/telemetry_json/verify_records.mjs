// verify_records.mjs - cross-language verification of the C encoder output
// using the LOCAL SHARED CONTRACT (packages/contracts/src/telemetry.ts).
// Parses every record emitted by test_telemetry_json.exe and asserts the
// W1 wire semantics: five endpoint records covering J9/J11 same-address
// separation, first-gap null, candidate provenance, negative fixed-tenth
// values (incl. -0.1), repeated same values on successive global seqs, and
// a replayed record whose capture metadata is immutable (§6.3).
//
// Usage: node verify_records.mjs <records.jsonl>
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  canonicalTelemetrySample,
  parseGatewayTelemetry,
} from "../../../../packages/contracts/src/index.ts";

const path = process.argv[2];
assert.ok(path, "records.jsonl path required");
const lines = readFileSync(path, "utf8").split("\n").filter((l) => l.length > 0);
assert.equal(lines.length, 7, "expected 7 records (5 endpoints + repeat + replay)");

const records = lines.map((line) => parseGatewayTelemetry(line));
const [light1, light2, air, co2, soil, airRepeat, airReplay] = records;

// Every record: canonical envelope identity and the shared parser's
// deep validation (schema, message_id, values/quality/register rules).
for (const [i, r] of records.entries()) {
  assert.equal(r.schema_version, 1);
  assert.equal(r.message_id, `${r.source_id}:${r.boot_id}:${r.seq}`);
  assert.equal(r.source_id, "gw-001");
  assert.equal(r.boot_id, "8f67b2a0c1d345ee");
  assert.equal(r.clock_synced, true);
  assert.equal(r.timestamp_ms, 1800000000000);
  assert.equal(typeof r.uptime_ms, "number");
  assert.equal(r.profile_version, "1.0.0");
  assert.equal(r.sample_interval_ms, 200);
  assert.equal(r.schedule_lag_ms >= 0, true);
  assert.equal(Object.hasOwn(r, "filtered_values"), false);
  assert.equal(typeof r.replayed, "boolean", `record ${i}`);
}

// Record 1: light-1 on J9 addr 1 — first gap is null.
assert.equal(light1.device_id, "gw-001/modbus/2/9600/1");
assert.equal(light1.bus.port, 2);
assert.equal(light1.bus.connector, "J9");
assert.equal(light1.bus.address, 1);
assert.equal(light1.profile_id, "mt_light");
assert.equal(light1.actual_interval_ms, null);
assert.deepEqual(light1.values, { illuminance: 1234 });
assert.deepEqual(light1.quality, { illuminance: "good" });
assert.deepEqual(light1.registers, [1234]);
assert.equal(light1.replayed, false);

// Record 2: light-2 on J9 addr 3, raw*10 decoding (1234 -> 12340 lx).
assert.equal(light2.device_id, "gw-001/modbus/2/9600/3");
assert.equal(light2.profile_id, "mt_light");
assert.deepEqual(light2.values, { illuminance: 12340 });

// Record 3: air-th on J11 addr 2 — negative temperature, fixed-tenth.
assert.equal(air.device_id, "gw-001/modbus/3/9600/2");
assert.equal(air.bus.connector, "J11");
assert.equal(air.profile_id, "tastek_th");
assert.deepEqual(air.values, { temperature: -10.2, humidity: 55.6 });
assert.deepEqual(air.quality, { temperature: "good", humidity: "good" });
assert.deepEqual(air.registers, [556, 65434]);

// Record 4: co2-1 on J11 addr 1 — SAME station address as light-1 but a
// different channel: identities must stay distinct (workplan A02).
assert.equal(co2.device_id, "gw-001/modbus/3/9600/1");
assert.notEqual(co2.device_id, light1.device_id);
assert.equal(co2.bus.port, 3);
assert.equal(co2.bus.address, 1);
assert.equal(co2.profile_id, "co2_u16_candidate"); // never promoted
assert.deepEqual(co2.values, { co2: 350 });

// Record 5: soil-th on J11 addr 4 — -0.1 preserved exactly, candidate.
assert.equal(soil.device_id, "gw-001/modbus/3/9600/4");
assert.equal(soil.profile_id, "mt40_soil_candidate"); // never promoted
assert.deepEqual(soil.values, { soil_temperature: -0.1, soil_moisture: 25.5 });
assert.deepEqual(soil.registers, [255, 65535]);

// Record 6: identical repeated values on a NEW global seq (the unchanged-
// value successive-read case; seq is global, not the per-endpoint one).
assert.equal(airRepeat.seq, 30);
assert.equal(airRepeat.message_id, `gw-001:8f67b2a0c1d345ee:30`);
assert.deepEqual(airRepeat.values, air.values);
assert.deepEqual(airRepeat.registers, air.registers);
assert.notEqual(airRepeat.seq, air.seq);
assert.equal(airRepeat.uptime_ms, 13345);

// Record 7: replay of record 3 — immutable capture metadata; only the
// delivery flag differs (canonicalTelemetrySample excludes replayed).
assert.equal(airReplay.replayed, true);
assert.equal(air.replayed, false);
assert.equal(airReplay.message_id, air.message_id);
assert.equal(airReplay.seq, air.seq);
assert.equal(airReplay.timestamp_ms, air.timestamp_ms);
assert.equal(airReplay.uptime_ms, air.uptime_ms);
assert.deepEqual(airReplay.values, air.values);
assert.deepEqual(airReplay.registers, air.registers);
assert.equal(canonicalTelemetrySample(airReplay), canonicalTelemetrySample(air));

console.log("verify_records: 7/7 records accepted by the shared contract, all invariants hold");