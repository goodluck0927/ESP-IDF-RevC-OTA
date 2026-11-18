// verify_status.mjs - cross-language verification for the W4
// request_status wire contract using the LOCAL SHARED CONTRACT and the
// REAL backend command builder.
//
// 1. requests.jsonl line 1 must byte-match the envelope the production
//    buildRequestStatusCommand (apps/monitor-server/src/
//    gateway-mqtt-session.ts) emits for the same challenge and clock.
// 2. statuses.jsonl records must be accepted by the shared parser
//    parseGatewayStatus (packages/contracts gateway-snapshots.ts) with
//    the exact §9.3 status semantics: synced/unsynced timestamp pair,
//    reply_to correlation, unknown-RSSI null, exact JS-max integers,
//    devices=[].
//
// Usage: node verify_status.mjs <requests.jsonl> <statuses.jsonl>
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseGatewayStatus } from "../../../../packages/contracts/src/index.ts";
import { buildRequestStatusCommand } from "../../../../apps/monitor-server/src/gateway-mqtt-session.ts";

const [reqPath, stPath] = process.argv.slice(2);
assert.ok(reqPath && stPath, "requests.jsonl and statuses.jsonl paths required");

// ---- 1. request matches the real backend shape ----
const reqLines = readFileSync(reqPath, "utf8").split("\n").filter((l) => l.length > 0);
assert.equal(reqLines.length, 1, "expected exactly 1 request fixture");
const issued = 1760000000000;
const backendPayload = buildRequestStatusCommand(
  {
    gateway_id: "gw-001",
    command_id: "550e8400-e29b-41d4-a716-446655440000",
  },
  issued,
);
assert.equal(
  reqLines[0],
  backendPayload,
  "C fixture must byte-match the real backend buildRequestStatusCommand output",
);

// ---- 2. statuses accepted by the shared contract parser ----
const stLines = readFileSync(stPath, "utf8").split("\n").filter((l) => l.length > 0);
assert.equal(stLines.length, 5, "expected 5 status fixtures");
const [syncedReply, unsynced, unknownRssi, jsMax, heartbeat] = stLines.map((l) =>
  parseGatewayStatus(l),
);

for (const [i, r] of [syncedReply, unsynced, unknownRssi, jsMax, heartbeat].entries()) {
  assert.equal(r.schema_version, 1);
  assert.equal(r.message_id, `${r.source_id}:${r.boot_id}:${r.seq}`);
  assert.equal(r.source_id, "gw-001");
  assert.equal(r.boot_id, "8f67b2a0c1d345ee");
  assert.equal(r.online, true);
  assert.equal(r.firmware_version, "0.1.14");
  assert.equal(r.profile_version, "1.0.0");
  assert.equal(r.reset_reason, "power_on");
  assert.equal(r.devices.length, 0); // gateway-level snapshot
  assert.equal(typeof r.uptime_ms, "number", `record ${i}`);
}

assert.equal(syncedReply.seq, 27);
assert.equal(syncedReply.clock_synced, true);
assert.equal(syncedReply.timestamp_ms, 1800000000000);
assert.equal(syncedReply.reply_to, "550e8400-e29b-41d4-a716-446655440000");
assert.equal(syncedReply.wifi_rssi, -52);

assert.equal(unsynced.clock_synced, false);
assert.equal(unsynced.timestamp_ms, null);
assert.equal("reply_to" in unsynced, false);

assert.equal(unknownRssi.wifi_rssi, null);
assert.equal(unknownRssi.clock_synced, true);

assert.equal(heartbeat.heartbeat, true);
assert.equal("reply_to" in heartbeat, false);

// Exact JS safe-integer boundary survives round-trip.
assert.equal(jsMax.seq, Number.MAX_SAFE_INTEGER);
assert.equal(jsMax.uptime_ms, Number.MAX_SAFE_INTEGER);
assert.equal(jsMax.timestamp_ms, Number.MAX_SAFE_INTEGER);
assert.equal(jsMax.free_heap, Number.MAX_SAFE_INTEGER);

console.log(
  "verify_status: backend request byte-match + 5/5 statuses accepted by the shared contract",
);
