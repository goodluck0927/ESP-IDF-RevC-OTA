import assert from "node:assert/strict";
import { test } from "node:test";
import { parseActivationRequest } from "../src/index.ts";
import { assertThrowsCode } from "./helpers.ts";

/** Design 16.3 activation body: first activation of a compatibility target. */
function activationFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    activation_id: "123e4567-e89b-42d3-a456-426614174000",
    expected_active_version: null,
    compatibility_target: {
      chip: "esp32c3",
      board_id: "revc-v1",
      partition_layout: "legacy-c3-4m-v1",
    },
    artifact_type: "application",
  };
  return { ...base, ...overrides };
}

test("a first activation (expected_active_version null) parses", () => {
  const request = parseActivationRequest(activationFixture());
  assert.equal(request.activation_id, "123e4567-e89b-42d3-a456-426614174000");
  assert.equal(request.expected_active_version, null);
  assert.equal(request.compatibility_target.chip, "esp32c3");
  assert.equal(request.compatibility_target.board_id, "revc-v1");
  assert.equal(request.compatibility_target.partition_layout, "legacy-c3-4m-v1");
  assert.equal(request.artifact_type, "application");
});

test("a follow-up activation carries the expected active version", () => {
  const request = parseActivationRequest(activationFixture({ expected_active_version: "0.1.0" }));
  assert.equal(request.expected_active_version, "0.1.0");
  assert.doesNotThrow(() => parseActivationRequest(activationFixture({ expected_active_version: "2.0.0-rc.1" })));
});

test("a JSON string body parses; invalid or oversized JSON is rejected", () => {
  const request = parseActivationRequest(JSON.stringify(activationFixture()));
  assert.equal(request.artifact_type, "application");
  assertThrowsCode(() => parseActivationRequest("{not json"), "invalid_json");
  assertThrowsCode(() => parseActivationRequest(null), "invalid_input");
  assertThrowsCode(() => parseActivationRequest([]), "invalid_input");
  assertThrowsCode(() => parseActivationRequest(42), "invalid_input");
  const oversized = " ".repeat(8190) + JSON.stringify(activationFixture());
  assert.ok(oversized.length > 8192);
  assertThrowsCode(() => parseActivationRequest(oversized), "invalid_input");
});

test("activation_id accepts canonical UUIDs of versions 1, 4, 7, and 8", () => {
  const valid = [
    "123e4567-e89b-12d3-a456-426614174000", // v1, variant a
    "0b6b3f2a-9c1d-4e2f-8a3b-7c9d0e1f2a3b", // v4, variant 8
    "018917ae-6b4f-7a3b-9c2d-1e2f3a4b5c6d", // v7, variant 9
    "123e4567-e89b-88d3-a456-426614174000", // v8, variant a
  ];
  for (const activationId of valid) {
    const request = parseActivationRequest(activationFixture({ activation_id: activationId }));
    assert.equal(request.activation_id, activationId);
  }
});

test("activation_id rejects malformed UUIDs with invalid_uuid", () => {
  const invalid = [
    "123E4567-E89B-42D3-A456-426614174000", // uppercase
    "00000000-0000-0000-0000-000000000000", // nil (version 0)
    "123e4567-e89b-02d3-a456-426614174000", // version 0
    "123e4567-e89b-92d3-a456-426614174000", // version 9
    "123e4567-e89b-42d3-c456-426614174000", // variant c
    "123e4567-e89b-42d3-e456-426614174000", // variant e
    "123e4567e89b42d3a456426614174000", // no hyphens
    "123e4567-e89b-42d3-a456-42661417400", // 31 hex digits
    "123e4567-e89b-42d3-a456-4266141740000", // 33 hex digits
    "123e4567-e89b-42d3-a45-426614174000", // wrong group split
    "not-a-uuid",
    "",
    42,
    null,
  ];
  for (const activationId of invalid) {
    assertThrowsCode(() => parseActivationRequest(activationFixture({ activation_id: activationId })), "invalid_uuid", "activation_id");
  }
});

test("expected_active_version must be null or a valid SemVer string", () => {
  assertThrowsCode(() => parseActivationRequest(activationFixture({ expected_active_version: "1.0" })), "invalid_semver", "expected_active_version");
  assertThrowsCode(() => parseActivationRequest(activationFixture({ expected_active_version: "v1.0.0" })), "invalid_semver", "expected_active_version");
  assertThrowsCode(() => parseActivationRequest(activationFixture({ expected_active_version: 42 })), "invalid_field", "expected_active_version");
  assertThrowsCode(() => parseActivationRequest(activationFixture({ expected_active_version: "" })), "invalid_semver", "expected_active_version");
  const { expected_active_version: _missing, ...withoutExpected } = activationFixture();
  assertThrowsCode(() => parseActivationRequest(withoutExpected), "missing_field", "expected_active_version");
});

test("compatibility_target is validated as the structured design 16.3 tuple", () => {
  assertThrowsCode(
    () => parseActivationRequest(activationFixture({ compatibility_target: { board_id: "revc-v1", partition_layout: "legacy-c3-4m-v1" } })),
    "missing_field",
    "chip",
  );
  assertThrowsCode(
    () => parseActivationRequest(activationFixture({ compatibility_target: { chip: "esp32s3", board_id: "revc-v1", partition_layout: "legacy-c3-4m-v1" } })),
    "invalid_field",
    "chip",
  );
  assertThrowsCode(
    () => parseActivationRequest(activationFixture({ compatibility_target: { chip: "esp32c3", board_id: "revc-v1", partition_layout: "storage-v1" } })),
    "invalid_field",
    "partition_layout",
  );
  assertThrowsCode(
    () => parseActivationRequest(activationFixture({ compatibility_target: { chip: "esp32c3", board_id: "revc-v1", partition_layout: "legacy-c3-4m-v1", extra: 1 } })),
    "unknown_field",
    "extra",
  );
  assertThrowsCode(() => parseActivationRequest(activationFixture({ compatibility_target: null })), "invalid_field", "compatibility_target");
  assertThrowsCode(() => parseActivationRequest(activationFixture({ compatibility_target: "esp32c3" })), "invalid_field", "compatibility_target");
});

test("artifact_type application only; profile_bundle rejected explicitly", () => {
  const err = assertThrowsCode(
    () => parseActivationRequest(activationFixture({ artifact_type: "profile_bundle" })),
    "unsupported_artifact_type",
    "artifact_type",
  );
  assert.ok(err.message.includes("profile_bundle"), err.message);
  assertThrowsCode(() => parseActivationRequest(activationFixture({ artifact_type: 42 })), "invalid_field", "artifact_type");
});

test("the activation request is a strict object: unknown fields rejected", () => {
  assertThrowsCode(() => parseActivationRequest(activationFixture({ release_id: "c3-app-0.1.1" })), "unknown_field", "release_id");
  assertThrowsCode(() => parseActivationRequest(activationFixture({ chip: "esp32c3" })), "unknown_field", "chip");
  const viaJson = JSON.parse(`{"activation_id":"123e4567-e89b-42d3-a456-426614174000","__proto__":1}`);
  assertThrowsCode(() => parseActivationRequest(viaJson), "unknown_field", "__proto__");
});

test("parse result is deeply frozen; strict-mode mutation throws", () => {
  const request = parseActivationRequest(activationFixture());
  assert.ok(Object.isFrozen(request));
  assert.ok(Object.isFrozen(request.compatibility_target));
  assert.throws(() => {
    (request as unknown as { activation_id: string }).activation_id = "x";
  }, TypeError);
});

test("parsing never mutates the input object", () => {
  const input = activationFixture();
  const before = JSON.stringify(input);
  parseActivationRequest(input);
  assert.equal(JSON.stringify(input), before);
});
