import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compatibilityKey,
  ContractError,
  PARTITION_LAYOUTS,
  PARTITION_LAYOUT_APP_SLOT_MARGIN_BYTES,
  parseApplicationManifest,
  parseCompatibilityTarget,
  SUPPORTED_CHIPS,
} from "../src/index.ts";
import { assertThrowsCode, VALID_SHA256 } from "./helpers.ts";

const LEGACY_TARGET = { chip: "esp32c3", board_id: "revc-v1", partition_layout: "legacy-c3-4m-v1" } as const;
const REVC_TARGET = { chip: "esp32c3", board_id: "revc-v1", partition_layout: "revc-4m-v1" } as const;

test("compatibilityKey produces the canonical active-pointer key", () => {
  assert.equal(
    compatibilityKey({ chip: "esp32c3", board_id: "revc-v1", partition_layout: "legacy-c3-4m-v1" }, "application"),
    "application:esp32c3:revc-v1:legacy-c3-4m-v1",
  );
});

test("the two partition layouts are distinct, never interchangeable compatibility targets", () => {
  const legacyKey = compatibilityKey(LEGACY_TARGET, "application");
  const revcKey = compatibilityKey(REVC_TARGET, "application");
  assert.notEqual(legacyKey, revcKey);
  assert.equal(legacyKey, "application:esp32c3:revc-v1:legacy-c3-4m-v1");
  assert.equal(revcKey, "application:esp32c3:revc-v1:revc-4m-v1");
});

test("PARTITION_LAYOUTS exposes the exact scope-gate slot geometry", () => {
  // The margin is 0: the ESP-IDF v6.1 loader limit is "full image length <=
  // partition length" (components/bootloader_support/src/esp_image_format.c:1032-1035),
  // so an image that exactly fills the slot is valid.
  assert.equal(PARTITION_LAYOUT_APP_SLOT_MARGIN_BYTES, 0);
  const legacy = PARTITION_LAYOUTS["legacy-c3-4m-v1"];
  const revc = PARTITION_LAYOUTS["revc-4m-v1"];
  // legacy-c3-4m-v1: ota_0 0x20000/0x1f0000, ota_1 0x210000/0x1f0000, no storage.
  assert.equal(legacy.appSlotSize, 0x1f0000);
  assert.equal(legacy.appSlotSize, 2031616);
  assert.equal(legacy.maxAppImageSize, 0x1f0000);
  assert.equal(legacy.maxAppImageSize, 2031616);
  // revc-4m-v1 (design 16.1): ota slots 0x180000 each, storage 0x320000/0xe0000.
  assert.equal(revc.appSlotSize, 0x180000);
  assert.equal(revc.appSlotSize, 1572864);
  assert.equal(revc.maxAppImageSize, 0x180000);
  assert.equal(revc.maxAppImageSize, 1572864);
  assert.deepEqual(Object.keys(PARTITION_LAYOUTS).sort(), ["legacy-c3-4m-v1", "revc-4m-v1"]);
});

test("a 1.6MB app image fits a legacy slot but never a revc slot", () => {
  const size = 1600000;
  assert.ok(size <= PARTITION_LAYOUTS["legacy-c3-4m-v1"].maxAppImageSize);
  assert.ok(size > PARTITION_LAYOUTS["revc-4m-v1"].maxAppImageSize);
});

test("SUPPORTED_CHIPS contains exactly esp32c3 in M0", () => {
  assert.deepEqual(SUPPORTED_CHIPS, ["esp32c3"]);
});

test("parseCompatibilityTarget accepts a valid target and freezes the result", () => {
  const target = parseCompatibilityTarget({ chip: "esp32c3", board_id: "revc-v1", partition_layout: "legacy-c3-4m-v1" });
  assert.equal(target.chip, "esp32c3");
  assert.equal(target.board_id, "revc-v1");
  assert.equal(target.partition_layout, "legacy-c3-4m-v1");
  assert.ok(Object.isFrozen(target));
  // A 48-character board_id (1 + 47) is the longest valid identity.
  const longBoard = parseCompatibilityTarget({
    chip: "esp32c3",
    board_id: "b" + "0".repeat(47),
    partition_layout: "revc-4m-v1",
  });
  assert.equal(longBoard.board_id.length, 48);
});

test("invalid chips are rejected (allowlist: esp32c3)", () => {
  for (const chip of ["esp32s3", "ESP32C3", "esp32", "c3", "", 42, null]) {
    assertThrowsCode(
      () => parseCompatibilityTarget({ chip, board_id: "revc-v1", partition_layout: "revc-4m-v1" }),
      "invalid_field",
      "chip",
    );
  }
});

test("invalid board_id values are rejected (design 6.1 identity pattern)", () => {
  for (const boardId of ["RevC-V1", "revc_v1", "-revc", "b".repeat(49), "", 42]) {
    assertThrowsCode(
      () => parseCompatibilityTarget({ chip: "esp32c3", board_id: boardId, partition_layout: "revc-4m-v1" }),
      "invalid_field",
      "board_id",
    );
  }
});

test("unknown and near-miss partition layouts are rejected", () => {
  for (const layout of ["c3-4m-v1", "Legacy-C3-4M-V1", "legacy-c3-4m", "storage-v1", "", 42]) {
    assertThrowsCode(
      () => parseCompatibilityTarget({ chip: "esp32c3", board_id: "revc-v1", partition_layout: layout }),
      "invalid_field",
      "partition_layout",
    );
  }
});

test("missing fields throw missing_field with the field name", () => {
  assertThrowsCode(() => parseCompatibilityTarget({ board_id: "revc-v1", partition_layout: "revc-4m-v1" }), "missing_field", "chip");
  assertThrowsCode(() => parseCompatibilityTarget({ chip: "esp32c3", partition_layout: "revc-4m-v1" }), "missing_field", "board_id");
  assertThrowsCode(() => parseCompatibilityTarget({ chip: "esp32c3", board_id: "revc-v1" }), "missing_field", "partition_layout");
});

test("unknown fields are rejected (strict object)", () => {
  assertThrowsCode(
    () => parseCompatibilityTarget({ ...LEGACY_TARGET, extra: true }),
    "unknown_field",
    "extra",
  );
  assertThrowsCode(
    () => parseCompatibilityTarget({ ...LEGACY_TARGET, artifact_type: "application" }),
    "unknown_field",
    "artifact_type",
  );
});

test("non-object compatibility targets are rejected", () => {
  assertThrowsCode(() => parseCompatibilityTarget(null), "invalid_field", "compatibility_target");
  assertThrowsCode(() => parseCompatibilityTarget([]), "invalid_field", "compatibility_target");
  assertThrowsCode(() => parseCompatibilityTarget("esp32c3"), "invalid_field", "compatibility_target");
});

test("profile_bundle is explicitly unsupported in compatibilityKey", () => {
  const err = assertThrowsCode(
    () => compatibilityKey(LEGACY_TARGET, "profile_bundle" as never),
    "unsupported_artifact_type",
    "artifact_type",
  );
  assert.ok(err.message.includes("profile_bundle"), `message should name profile_bundle: ${err.message}`);
  assert.ok(err instanceof ContractError);
});

test("compatibilityKey works with a full parsed manifest (regression: extra fields must not break keying)", () => {
  const manifest = parseApplicationManifest({
    schema_version: 1,
    release_id: "c3-app-0.1.1",
    artifact_type: "application",
    version: "0.1.1",
    chip: "esp32c3",
    board_id: "revc-v1",
    partition_layout: "legacy-c3-4m-v1",
    config_schema_min: 1,
    config_schema_max: 1,
    min_bootstrap_version: "0.1.0",
    files: [
      {
        path: "app.bin",
        size: 1048576,
        sha256: VALID_SHA256,
        url: "/device/v1/ota/files/c3-app-0.1.1/app.bin",
      },
    ],
  });
  assert.equal(compatibilityKey(manifest, manifest.artifact_type), "application:esp32c3:revc-v1:legacy-c3-4m-v1");
  // The same key results from a plain tuple, so both call styles agree.
  assert.equal(compatibilityKey(manifest, "application"), compatibilityKey(LEGACY_TARGET, "application"));
});

test("compatibilityKey ignores unrelated extra properties but still validates the tuple", () => {
  assert.equal(
    compatibilityKey({ ...LEGACY_TARGET, artifact_type: "application", schema_version: 1, files: [] } as never, "application"),
    "application:esp32c3:revc-v1:legacy-c3-4m-v1",
  );
  assertThrowsCode(
    () => compatibilityKey({ ...LEGACY_TARGET, chip: "esp32s3" } as never, "application"),
    "invalid_field",
    "chip",
  );
  assertThrowsCode(
    () => compatibilityKey({ ...LEGACY_TARGET, partition_layout: "storage-v1" } as never, "application"),
    "invalid_field",
    "partition_layout",
  );
});

test("parseCompatibilityTarget stays strict about unknown fields", () => {
  assertThrowsCode(
    () => parseCompatibilityTarget({ ...LEGACY_TARGET, artifact_type: "application" }),
    "unknown_field",
    "artifact_type",
  );
});

test("compatibilityKey revalidates its inputs at runtime", () => {
  assertThrowsCode(
    () => compatibilityKey({ chip: "esp32s3" as never, board_id: "revc-v1", partition_layout: "revc-4m-v1" }, "application"),
    "invalid_field",
    "chip",
  );
  assertThrowsCode(
    () => compatibilityKey({ chip: "esp32c3", board_id: "revc-v1", partition_layout: "storage-v1" as never }, "application"),
    "invalid_field",
    "partition_layout",
  );
});
