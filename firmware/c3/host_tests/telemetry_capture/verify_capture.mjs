// verify_capture.mjs - cross-language verification of the W4 capture
// bridge output using the LOCAL SHARED CONTRACT (packages/contracts).
// Parses every record emitted by test_telemetry_capture.exe and asserts
// the §6.3/§9.3 wire semantics: five-endpoint live records share ONE
// global boot sequence interleaved with public allocations, a repeated
// same-value sample is a distinct message (new seq, new capture time),
// a LIVE_FULL handoff and a link-offline handoff reuse the SAME seq and
// capture metadata with replayed=true, a null clock stays null, and a
// post-recovery live record continues the shared sequence without gaps
// or reuse. Live and replayed records of the same capture normalize to
// identical canonical samples.
//
// Usage: node verify_capture.mjs <records.jsonl>
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  canonicalTelemetrySample,
  parseGatewayTelemetry,
} from "../../../../packages/contracts/src/index.ts";

const path = process.argv[2];
assert.ok(path, "records.jsonl path required");
const lines = readFileSync(path, "utf8").split("\n").filter((l) => l.length > 0);
assert.equal(lines.length, 9, "expected 9 records (7 live + 2 replayed)");

const records = lines.map((line) => parseGatewayTelemetry(line));
// Queue FIFO order (live) then cache capture order:
// 0 light-1 (seq1) 1 light-2 (seq3) 2 air (seq4) 3 co2 (seq5) 4 soil (seq6)
// 5 air repeat (seq8) 6 co2 recovery (seq11)  |  7 LIVE_FULL replay (seq9)
// 8 offline replay (seq10, null clock)
const [light1, light2, air, co2, soil, airRepeat, co2Live, airReplay, offReplay] =
  records;

for (const [i, r] of records.entries()) {
  assert.equal(r.schema_version, 1);
  assert.equal(r.message_id, `${r.source_id}:${r.boot_id}:${r.seq}`);
  assert.equal(r.source_id, "gw-001");
  assert.equal(r.boot_id, "8f67b2a0c1d345ee");
  assert.equal(r.profile_version, "1.0.0");
  assert.equal(r.sample_interval_ms, 200);
  assert.equal(typeof r.uptime_ms, "number");
  assert.equal(typeof r.replayed, "boolean", `record ${i}`);
}

// ONE shared global sequence across endpoints, interleaved with the
// PUBLIC allocator (status stand-in): samples took 1,3,4,5,6,8,9,10,11
// and the public path consumed 2,7 — strictly increasing, no reuse, no
// adjacent duplicates from any endpoint.
assert.equal(light1.seq, 1);
assert.equal(light2.seq, 3); // public allocation 2 sits between
assert.equal(air.seq, 4);
assert.equal(co2.seq, 5);
assert.equal(soil.seq, 6);
assert.equal(airRepeat.seq, 8); // public allocation 7 sits between
assert.equal(airReplay.seq, 9); // LIVE_FULL: same seq as its capture
assert.equal(offReplay.seq, 11); // public allocation 10 sat before it
assert.equal(co2Live.seq, 12);

// Tracked clock on the online path: linear map synced at uptime 1000 ->
// UTC 1800000000000; timestamp = 1800000000000 + (uptime - 1000).
for (const r of [light1, light2, air, co2, soil, airRepeat, co2Live]) {
  assert.equal(r.clock_synced, true);
  assert.equal(r.timestamp_ms, 1800000000000 + (r.uptime_ms - 1000));
}
assert.equal(airReplay.clock_synced, true);
assert.equal(airReplay.timestamp_ms, 1800000000000 + (airReplay.uptime_ms - 1000));

// Offline capture with a null clock keeps timestamp null (never the
// current time, §9.3).
assert.equal(offReplay.clock_synced, false);
assert.equal(offReplay.timestamp_ms, null);

// Endpoint identity (A02 separation): J9 addr 1/3 and J11 addr 1/2/4.
assert.deepEqual(
  [light1, light2, air, co2, soil].map((r) => r.device_id),
  [
    "gw-001/modbus/2/9600/1",
    "gw-001/modbus/2/9600/3",
    "gw-001/modbus/3/9600/2",
    "gw-001/modbus/3/9600/1",
    "gw-001/modbus/3/9600/4",
  ],
);
assert.equal(light1.profile_id, "mt_light");
assert.deepEqual(light1.values, { illuminance: 1234 });
assert.deepEqual(light2.values, { illuminance: 12340 });
assert.deepEqual(air.values, { temperature: -10.2, humidity: 55.6 });
assert.deepEqual(air.registers, [556, 65434]);
assert.equal(co2.profile_id, "co2_u16_candidate");
assert.deepEqual(co2.values, { co2: 350 });
assert.equal(soil.profile_id, "mt40_soil_candidate");
assert.deepEqual(soil.values, { soil_temperature: -0.1, soil_moisture: 25.5 });

// Same-value successive reads are DIFFERENT messages: new seq, new
// capture time, identical normalized sample content.
assert.equal(airRepeat.seq > air.seq, true);
assert.equal(airRepeat.uptime_ms > air.uptime_ms, true);
assert.deepEqual(airRepeat.values, air.values);
assert.deepEqual(airRepeat.registers, air.registers);
assert.notEqual(airRepeat.message_id, air.message_id);

// Replay fidelity (§6.3): the LIVE_FULL handoff record reuses the SAME
// seq and capture metadata as its capture would have; only replayed
// differs and the canonical samples match.
assert.equal(airReplay.replayed, true);
assert.equal(airReplay.uptime_ms, 13545);
assert.equal(airReplay.device_id, air.device_id);
assert.deepEqual(airReplay.values, air.values);
assert.deepEqual(airReplay.registers, air.registers);

// The link-offline replay keeps the ORIGINAL capture instant and a
// distinct message identity from every other record.
assert.equal(offReplay.replayed, true);
assert.equal(offReplay.uptime_ms, 13745);
assert.deepEqual(offReplay.values, { temperature: -10.0, humidity: 55.2 });

// Recovery after replay: the live lane continues the shared sequence
// (12 > 11) and is not marked replayed.
assert.equal(co2Live.replayed, false);
assert.equal(co2Live.seq, 12);

// Canonical normalization: replayed is EXCLUDED from the canonical
// sample (toggling it never changes the dedup hash), and the replay
// record keeps byte-equal capture semantics with the air capture
// apart from the seq/timestamp fields the §6.3 hash includes.
assert.equal(
  canonicalTelemetrySample(airReplay),
  canonicalTelemetrySample({ ...airReplay, replayed: false }),
);
assert.equal(canonicalTelemetrySample(offReplay).includes("replayed"), false);

// No duplicate message_id across all nine records.
const ids = new Set(records.map((r) => r.message_id));
assert.equal(ids.size, records.length);

console.log(
  "verify_capture: 9/9 records accepted by the shared contract; global seq, replay fidelity and null-clock invariants hold",
);
