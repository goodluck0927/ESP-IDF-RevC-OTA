import assert from "node:assert/strict";
import { test } from "node:test";
import { OTA_REPORT_STATUSES, parseOtaReport } from "../src/index.ts";
import { assertThrowsCode } from "./helpers.ts";

/** Design 16.4 device report body: successful apply transition. */
function reportFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    attempt_id: "gw-001-ota-0001",
    device_id: "gw-001",
    release_id: "c3-app-0.1.1",
    artifact_type: "application",
    version: "0.1.1",
    status: "applied",
    running_slot: "ota_0",
    target_slot: "ota_1",
    old_version: "0.1.0",
    boot_id: "0123456789abcdef",
    timestamp_ms: 1731600000000,
    code: null,
    detail: null,
  };
  return { ...base, ...overrides };
}

test("all five design 16.4 statuses parse", () => {
  const expected = ["downloading", "pending_verify", "applied", "failed", "rolled_back"];
  assert.deepEqual([...OTA_REPORT_STATUSES], expected);
  for (const status of expected) {
    const report = parseOtaReport(reportFixture({ status }));
    assert.equal(report.status, status);
  }
});

test("a full report parses with every field intact", () => {
  const report = parseOtaReport(reportFixture());
  assert.equal(report.attempt_id, "gw-001-ota-0001");
  assert.equal(report.device_id, "gw-001");
  assert.equal(report.release_id, "c3-app-0.1.1");
  assert.equal(report.artifact_type, "application");
  assert.equal(report.version, "0.1.1");
  assert.equal(report.status, "applied");
  assert.equal(report.running_slot, "ota_0");
  assert.equal(report.target_slot, "ota_1");
  assert.equal(report.old_version, "0.1.0");
  assert.equal(report.boot_id, "0123456789abcdef");
  assert.equal(report.timestamp_ms, 1731600000000);
  assert.equal(report.code, null);
  assert.equal(report.detail, null);
});

test("code and detail are optional and null-coerced", () => {
  const { code: _c, detail: _d, ...withoutOptional } = reportFixture();
  const report = parseOtaReport(withoutOptional);
  assert.equal(report.code, null);
  assert.equal(report.detail, null);
  const withCode = parseOtaReport(reportFixture({ code: "FLASH_WRITE_FAIL", detail: "spi flash write timeout" }));
  assert.equal(withCode.code, "FLASH_WRITE_FAIL");
  assert.equal(withCode.detail, "spi flash write timeout");
  assert.doesNotThrow(() => parseOtaReport(reportFixture({ code: "A" })));
  assert.doesNotThrow(() => parseOtaReport(reportFixture({ code: "A".repeat(64) })));
});

test("code must be SCREAMING_SNAKE, at most 64 characters", () => {
  for (const code of ["lower_case", "2FA", "-FAIL", "OK!", "A".repeat(65), 42]) {
    assertThrowsCode(() => parseOtaReport(reportFixture({ code })), "invalid_field", "code");
  }
});

test("detail is bounded to 1024 characters without control characters", () => {
  assert.doesNotThrow(() => parseOtaReport(reportFixture({ detail: "x".repeat(1024) })));
  assert.doesNotThrow(() => parseOtaReport(reportFixture({ detail: "line1\nline2\ttabbed" })));
  assertThrowsCode(() => parseOtaReport(reportFixture({ detail: "x".repeat(1025) })), "invalid_field", "detail");
  for (const detail of ["bad\u0001control", "bell\u0007", "del\u007f", "nul\u0000", 42]) {
    assertThrowsCode(() => parseOtaReport(reportFixture({ detail })), "invalid_field", "detail");
  }
});

test("status must be one of the five known statuses", () => {
  for (const status of ["DONE", "done", "applying", "", 42, null, "applied "]) {
    assertThrowsCode(() => parseOtaReport(reportFixture({ status })), "invalid_field", "status");
  }
});

test("slots must be ota_0 or ota_1", () => {
  for (const slot of ["ota_2", "factory", "OTA_0", "", 42, null]) {
    assertThrowsCode(() => parseOtaReport(reportFixture({ running_slot: slot })), "invalid_field", "running_slot");
    assertThrowsCode(() => parseOtaReport(reportFixture({ target_slot: slot })), "invalid_field", "target_slot");
  }
  assert.doesNotThrow(() => parseOtaReport(reportFixture({ running_slot: "ota_1", target_slot: "ota_0" })));
});

test("attempt_id is 1-64 chars of [A-Za-z0-9._:-] with no leading separator", () => {
  assert.doesNotThrow(() => parseOtaReport(reportFixture({ attempt_id: "A".repeat(64) })));
  assert.doesNotThrow(() => parseOtaReport(reportFixture({ attempt_id: "0" })));
  for (const attemptId of ["A".repeat(65), ".lead", "-lead", "_lead", ":lead", "a/b", "a b", "", 42]) {
    assertThrowsCode(() => parseOtaReport(reportFixture({ attempt_id: attemptId })), "invalid_field", "attempt_id");
  }
});

test("device_id follows the design 6.1 gateway identity pattern (no slashes)", () => {
  for (const deviceId of ["GW-001", "gw_1", "b".repeat(49), "gw-001/modbus/1", "", 42]) {
    assertThrowsCode(() => parseOtaReport(reportFixture({ device_id: deviceId })), "invalid_field", "device_id");
  }
  assert.doesNotThrow(() => parseOtaReport(reportFixture({ device_id: "b".repeat(48) })));
});

test("release_id keeps its traversal-guarded identity rule", () => {
  assertThrowsCode(() => parseOtaReport(reportFixture({ release_id: "c3-app..1" })), "invalid_field", "release_id");
  assertThrowsCode(() => parseOtaReport(reportFixture({ release_id: "C3-APP" })), "invalid_field", "release_id");
});

test("version must be valid SemVer", () => {
  assertThrowsCode(() => parseOtaReport(reportFixture({ version: "1.0" })), "invalid_semver", "version");
  assertThrowsCode(() => parseOtaReport(reportFixture({ version: 1 })), "invalid_field", "version");
  assert.doesNotThrow(() => parseOtaReport(reportFixture({ version: "0.2.0-rc.1" })));
});

test("old_version must be null or a valid SemVer string", () => {
  assert.doesNotThrow(() => parseOtaReport(reportFixture({ old_version: null })));
  assertThrowsCode(() => parseOtaReport(reportFixture({ old_version: "1.2" })), "invalid_semver", "old_version");
  assertThrowsCode(() => parseOtaReport(reportFixture({ old_version: 42 })), "invalid_field", "old_version");
  const { old_version: _missing, ...withoutOld } = reportFixture();
  assertThrowsCode(() => parseOtaReport(withoutOld), "missing_field", "old_version");
});

test("boot_id is exactly 16 lowercase hex characters (design 6.1)", () => {
  for (const bootId of ["0123456789abcde", "0123456789abcdef0", "0123456789ABCDEF", "g".repeat(16), "", 42]) {
    assertThrowsCode(() => parseOtaReport(reportFixture({ boot_id: bootId })), "invalid_field", "boot_id");
  }
  assert.doesNotThrow(() => parseOtaReport(reportFixture({ boot_id: "ffffffffffffffff" })));
});

test("timestamp_ms is null or a non-negative safe integer", () => {
  assert.doesNotThrow(() => parseOtaReport(reportFixture({ timestamp_ms: 0 })));
  assert.doesNotThrow(() => parseOtaReport(reportFixture({ timestamp_ms: null })));
  assert.doesNotThrow(() => parseOtaReport(reportFixture({ timestamp_ms: Number.MAX_SAFE_INTEGER })));
  for (const timestampMs of [-1, 1.5, 2 ** 53, "123", Infinity]) {
    assertThrowsCode(() => parseOtaReport(reportFixture({ timestamp_ms: timestampMs })), "invalid_field", "timestamp_ms");
  }
  const { timestamp_ms: _missing, ...withoutTimestamp } = reportFixture();
  assertThrowsCode(() => parseOtaReport(withoutTimestamp), "missing_field", "timestamp_ms");
});

test("artifact_type application only; profile_bundle rejected explicitly", () => {
  const err = assertThrowsCode(
    () => parseOtaReport(reportFixture({ artifact_type: "profile_bundle" })),
    "unsupported_artifact_type",
    "artifact_type",
  );
  assert.ok(err.message.includes("profile_bundle"), err.message);
});

test("unknown fields are ignored per design 6.2 (device-originated messages)", () => {
  const report = parseOtaReport(reportFixture({ note: "extra", future_field: { nested: true } }));
  assert.equal(report.status, "applied");
  const viaJson = JSON.parse(`{"attempt_id":"a","__proto__":1}`);
  assertThrowsCode(() => parseOtaReport(viaJson), "missing_field", "device_id"); // __proto__ ignored, real fields still required
  assert.doesNotThrow(() => parseOtaReport(reportFixture({ battery_mv: 3300 })));
});

test("optional schema_version must be the integer 1 when present", () => {
  assert.doesNotThrow(() => parseOtaReport(reportFixture({ schema_version: 1 })));
  assertThrowsCode(() => parseOtaReport(reportFixture({ schema_version: 2 })), "unsupported_schema_version", "schema_version");
  assertThrowsCode(() => parseOtaReport(reportFixture({ schema_version: "1" })), "invalid_field", "schema_version");
});

test("a JSON string body parses; invalid or oversized JSON is rejected", () => {
  const report = parseOtaReport(JSON.stringify(reportFixture()));
  assert.equal(report.device_id, "gw-001");
  assertThrowsCode(() => parseOtaReport("{not json"), "invalid_json");
  assertThrowsCode(() => parseOtaReport(null), "invalid_input");
  assertThrowsCode(() => parseOtaReport([]), "invalid_input");
  assertThrowsCode(() => parseOtaReport(42), "invalid_input");
  const oversized = " ".repeat(16380) + JSON.stringify(reportFixture());
  assert.ok(oversized.length > 16384);
  assertThrowsCode(() => parseOtaReport(oversized), "invalid_input");
});

test("required fields are enforced", () => {
  for (const field of ["attempt_id", "device_id", "release_id", "artifact_type", "version", "status", "running_slot", "target_slot", "old_version", "boot_id", "timestamp_ms"]) {
    const fixture = reportFixture();
    delete fixture[field];
    assertThrowsCode(() => parseOtaReport(fixture), "missing_field", field);
  }
});

test("parse result is frozen; strict-mode mutation throws", () => {
  const report = parseOtaReport(reportFixture());
  assert.ok(Object.isFrozen(report));
  assert.throws(() => {
    (report as unknown as { status: string }).status = "failed";
  }, TypeError);
});

test("parsing never mutates the input object", () => {
  const input = reportFixture();
  const before = JSON.stringify(input);
  parseOtaReport(input);
  assert.equal(JSON.stringify(input), before);
});
