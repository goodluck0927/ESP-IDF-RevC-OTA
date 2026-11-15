import assert from "node:assert/strict";
import { test } from "node:test";
import { parseApplicationManifest, PARTITION_LAYOUTS } from "../src/index.ts";
import { VALID_SHA256, assertThrowsCode } from "./helpers.ts";

/**
 * Fixture modeled on design 16.2, with a SYNTHETIC sha256 (not a hash of real
 * firmware). Default layout is legacy-c3-4m-v1 with a small app image.
 */
function manifestFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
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
  };
  return { ...base, ...overrides };
}

function fileEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    path: "app.bin",
    size: 1048576,
    sha256: VALID_SHA256,
    url: "/device/v1/ota/files/c3-app-0.1.1/app.bin",
  };
  return { ...base, ...overrides };
}

function withFiles(files: unknown): Record<string, unknown> {
  return manifestFixture({ files });
}

test("the design 16.2 example manifest parses with all fields intact", () => {
  const manifest = parseApplicationManifest(manifestFixture());
  assert.equal(manifest.schema_version, 1);
  assert.equal(manifest.release_id, "c3-app-0.1.1");
  assert.equal(manifest.artifact_type, "application");
  assert.equal(manifest.version, "0.1.1");
  assert.equal(manifest.chip, "esp32c3");
  assert.equal(manifest.board_id, "revc-v1");
  assert.equal(manifest.partition_layout, "legacy-c3-4m-v1");
  assert.equal(manifest.config_schema_min, 1);
  assert.equal(manifest.config_schema_max, 1);
  assert.equal(manifest.min_bootstrap_version, "0.1.0");
  const file = manifest.files[0] as { path: string; size: number; sha256: string; url: string };
  assert.equal(file.path, "app.bin");
  assert.equal(file.size, 1048576);
  assert.equal(file.sha256, VALID_SHA256);
  assert.equal(file.url, "/device/v1/ota/files/c3-app-0.1.1/app.bin");
});

test("the revc-4m-v1 design layout is a valid, distinct target", () => {
  const manifest = parseApplicationManifest(manifestFixture({ partition_layout: "revc-4m-v1" }));
  assert.equal(manifest.partition_layout, "revc-4m-v1");
  assert.notEqual(manifest.partition_layout, "legacy-c3-4m-v1");
});

test("a JSON string body (multipart manifest field) parses; BOM tolerated", () => {
  const json = JSON.stringify(manifestFixture());
  const manifest = parseApplicationManifest(json);
  assert.equal(manifest.release_id, "c3-app-0.1.1");
  const withBom = `\ufeff${json}`;
  assert.equal(parseApplicationManifest(withBom).release_id, "c3-app-0.1.1");
});

test("invalid JSON text is rejected with invalid_json", () => {
  assertThrowsCode(() => parseApplicationManifest("{not json"), "invalid_json");
  assertThrowsCode(() => parseApplicationManifest('"a string"'), "invalid_input");
  assertThrowsCode(() => parseApplicationManifest("[1,2,3]"), "invalid_input");
});

test("non-object inputs are rejected with invalid_input", () => {
  for (const input of [null, 42, true, [], undefined]) {
    assertThrowsCode(() => parseApplicationManifest(input), "invalid_input");
  }
});

test("oversized JSON text is rejected (65536-char cap)", () => {
  const oversized = " ".repeat(65530) + JSON.stringify(manifestFixture());
  assert.ok(oversized.length > 65536);
  assertThrowsCode(() => parseApplicationManifest(oversized), "invalid_input");
});

test("schema_version must be exactly the integer 1", () => {
  assertThrowsCode(() => parseApplicationManifest(manifestFixture({ schema_version: 2 })), "unsupported_schema_version", "schema_version");
  assertThrowsCode(() => parseApplicationManifest(manifestFixture({ schema_version: 0 })), "unsupported_schema_version", "schema_version");
  assertThrowsCode(() => parseApplicationManifest(manifestFixture({ schema_version: "1" })), "invalid_field", "schema_version");
  assertThrowsCode(() => parseApplicationManifest(manifestFixture({ schema_version: 1.5 })), "invalid_field", "schema_version");
  const { schema_version: _omitted, ...withoutSchema } = manifestFixture();
  assertThrowsCode(() => parseApplicationManifest(withoutSchema), "missing_field", "schema_version");
});

test("release_id identity rules: charset, length, and traversal guard", () => {
  const valid = ["c3-app-0.1.1", "a", "a".repeat(127), "app.v2.2026-11-15", "0"];
  for (const releaseId of valid) {
    const url = `/device/v1/ota/files/${releaseId}/app.bin`;
    const manifest = parseApplicationManifest(
      manifestFixture({ release_id: releaseId, files: [fileEntry({ url })] }),
    );
    assert.equal(manifest.release_id, releaseId);
  }
  const invalid = ["c3-app..1", "a".repeat(128), "C3-APP", "-app", ".app", "c3/app", "c3 app", "", 42];
  for (const releaseId of invalid) {
    assertThrowsCode(() => parseApplicationManifest(manifestFixture({ release_id: releaseId })), "invalid_field", "release_id");
  }
  const { release_id: _missing, ...withoutRelease } = manifestFixture();
  assertThrowsCode(() => parseApplicationManifest(withoutRelease), "missing_field", "release_id");
});

test("artifact_type application only; profile_bundle rejected explicitly", () => {
  const err = assertThrowsCode(
    () => parseApplicationManifest(manifestFixture({ artifact_type: "profile_bundle" })),
    "unsupported_artifact_type",
    "artifact_type",
  );
  assert.ok(err.message.includes("profile_bundle"), err.message);
  assert.ok(err.message.includes("M0"), err.message);
  assertThrowsCode(() => parseApplicationManifest(manifestFixture({ artifact_type: "firmware" })), "unsupported_artifact_type", "artifact_type");
  assertThrowsCode(() => parseApplicationManifest(manifestFixture({ artifact_type: 42 })), "invalid_field", "artifact_type");
});

test("version fields must be valid SemVer strings", () => {
  assertThrowsCode(() => parseApplicationManifest(manifestFixture({ version: "1.0" })), "invalid_semver", "version");
  assertThrowsCode(() => parseApplicationManifest(manifestFixture({ version: 1.0 })), "invalid_field", "version");
  assertThrowsCode(() => parseApplicationManifest(manifestFixture({ min_bootstrap_version: "0.1" })), "invalid_semver", "min_bootstrap_version");
  assertThrowsCode(() => parseApplicationManifest(manifestFixture({ min_bootstrap_version: null })), "invalid_field", "min_bootstrap_version");
  // Pre-release versions are valid SemVer.
  assert.doesNotThrow(() => parseApplicationManifest(manifestFixture({ version: "0.2.0-rc.1" })));
});

test("chip allowlist: esp32c3 only", () => {
  for (const chip of ["ESP32C3", "esp32s3", "esp32", "", 42]) {
    assertThrowsCode(() => parseApplicationManifest(manifestFixture({ chip })), "invalid_field", "chip");
  }
});

test("board_id follows the design 6.1 identity pattern", () => {
  for (const board of ["RevC-V1", "revc_v1", "-revc", "b".repeat(49), ""]) {
    assertThrowsCode(() => parseApplicationManifest(manifestFixture({ board_id: board })), "invalid_field", "board_id");
  }
  assert.doesNotThrow(() => parseApplicationManifest(manifestFixture({ board_id: "b".repeat(48) })));
});

test("partition_layout must name one of the two frozen layouts", () => {
  for (const layout of ["c3-4m-v1", "Legacy-C3-4M-V1", "legacy-c3-4m", "storage-v1", 42]) {
    assertThrowsCode(() => parseApplicationManifest(manifestFixture({ partition_layout: layout })), "invalid_field", "partition_layout");
  }
});

test("config_schema_min/max must be integers in [1, 65535] with min <= max", () => {
  assert.doesNotThrow(() => parseApplicationManifest(manifestFixture({ config_schema_min: 65535, config_schema_max: 65535 })));
  for (const bad of [0, -1, 65536, 1.5, "1", null]) {
    assertThrowsCode(() => parseApplicationManifest(manifestFixture({ config_schema_min: bad })), "invalid_field", "config_schema_min");
    assertThrowsCode(() => parseApplicationManifest(manifestFixture({ config_schema_max: bad })), "invalid_field", "config_schema_max");
  }
  assertThrowsCode(
    () => parseApplicationManifest(manifestFixture({ config_schema_min: 2, config_schema_max: 1 })),
    "invalid_field",
    "config_schema_min",
  );
});

test("files must be an array with exactly one app.bin entry", () => {
  assertThrowsCode(() => parseApplicationManifest(manifestFixture({ files: "app.bin" })), "invalid_field", "files");
  assertThrowsCode(() => parseApplicationManifest(withFiles([])), "invalid_field", "files");
  assertThrowsCode(() => parseApplicationManifest(withFiles([fileEntry(), fileEntry()])), "invalid_field", "files");
  assertThrowsCode(() => parseApplicationManifest(withFiles([42])), "invalid_field", "files[0]");
  assertThrowsCode(() => parseApplicationManifest(withFiles([{ size: 1, sha256: VALID_SHA256, url: "/device/v1/ota/files/c3-app-0.1.1/app.bin" }])), "missing_field", "files[0].path");
  const { files: _missing, ...withoutFiles } = manifestFixture();
  assertThrowsCode(() => parseApplicationManifest(withoutFiles), "missing_field", "files");
});

test("file entry unknown fields are rejected (strict object)", () => {
  assertThrowsCode(
    () => parseApplicationManifest(withFiles([fileEntry({ compression: "none" })])),
    "unknown_field",
    "compression",
  );
});

test("files[0].path must be exactly app.bin — no other artifacts", () => {
  for (const path of ["bootloader.bin", "partition-table.bin", "merged.bin", "config.bin", "./app.bin", "APP.BIN", "dir/app.bin", "app.bin ", ""]) {
    assertThrowsCode(() => parseApplicationManifest(withFiles([fileEntry({ path })])), "invalid_field", "files[0].path");
  }
});

test("files[0].size must be a positive safe integer", () => {
  for (const size of [0, -1, 1.5, "1048576", null]) {
    assertThrowsCode(() => parseApplicationManifest(withFiles([fileEntry({ size })])), "invalid_field", "files[0].size");
  }
  const { size: _missing, ...withoutSize } = fileEntry();
  assertThrowsCode(() => parseApplicationManifest(withFiles([withoutSize])), "missing_field", "files[0].size");
});

test("files[0].size boundary: the exact application slot capacity is the bound", () => {
  const legacyMax = PARTITION_LAYOUTS["legacy-c3-4m-v1"].maxAppImageSize;
  const revcMax = PARTITION_LAYOUTS["revc-4m-v1"].maxAppImageSize;
  // legacy-c3-4m-v1: exactly 0x1f0000 = 2031616 bytes fills the slot and is
  // valid; one more byte does not fit.
  assert.equal(legacyMax, 0x1f0000);
  assert.doesNotThrow(() => parseApplicationManifest(withFiles([fileEntry({ size: legacyMax })])));
  assertThrowsCode(() => parseApplicationManifest(withFiles([fileEntry({ size: legacyMax + 1 })])), "file_too_large", "files[0].size");
  // revc-4m-v1: exactly 0x180000 = 1572864 bytes fills the slot and is valid.
  assert.equal(revcMax, 0x180000);
  assert.doesNotThrow(() => parseApplicationManifest(manifestFixture({ partition_layout: "revc-4m-v1", files: [fileEntry({ size: revcMax })] })));
  assertThrowsCode(
    () => parseApplicationManifest(manifestFixture({ partition_layout: "revc-4m-v1", files: [fileEntry({ size: revcMax + 1 })] })),
    "file_too_large",
    "files[0].size",
  );
  // A 1.6MB image fits legacy but is too large for the revc slot: the layouts
  // are distinct targets and images do not cross between them.
  assert.doesNotThrow(() => parseApplicationManifest(withFiles([fileEntry({ size: 1600000 })])));
  assertThrowsCode(
    () => parseApplicationManifest(manifestFixture({ partition_layout: "revc-4m-v1", files: [fileEntry({ size: 1600000 })] })),
    "file_too_large",
    "files[0].size",
  );
  // The raw slot size itself is accepted: the ESP-IDF loader only requires
  // "full image length <= partition length" (esp_image_format.c:1032-1035).
  assert.doesNotThrow(() => parseApplicationManifest(withFiles([fileEntry({ size: 0x1f0000 })])));
  assert.doesNotThrow(() => parseApplicationManifest(manifestFixture({ partition_layout: "revc-4m-v1", files: [fileEntry({ size: 0x180000 })] })));
});

test("files[0].sha256 must be exactly 64 lowercase hex characters", () => {
  for (const sha256 of [
    "ab".repeat(31),
    "ab".repeat(32) + "c",
    "AB".repeat(32),
    "g".repeat(64),
    "0".repeat(63) + "G",
    "",
    42,
  ]) {
    assertThrowsCode(() => parseApplicationManifest(withFiles([fileEntry({ sha256 })])), "invalid_field", "files[0].sha256");
  }
  assert.doesNotThrow(() => parseApplicationManifest(withFiles([fileEntry({ sha256: "0".repeat(64) })])));
});

test("files[0].url must be the exact same-origin release URL", () => {
  const invalid = [
    "https://cdn.example.com/device/v1/ota/files/c3-app-0.1.1/app.bin",
    "//cdn.example.com/device/v1/ota/files/c3-app-0.1.1/app.bin",
    "device/v1/ota/files/c3-app-0.1.1/app.bin",
    "/device/v1/ota/files/../c3-app-0.1.1/app.bin",
    "/device/v1/ota/files/c3-app-0.1.1/../c3-app-0.1.1/app.bin",
    "/device/v1/ota/files/%2e%2e/c3-app-0.1.1/app.bin",
    "/device/v1/ota/files/c3-app-%2e%2e/app.bin",
    "/device/v1/ota/files/c3-app-0.1.1/app.bin?x=1",
    "/device/v1/ota/files/c3-app-0.1.1/app.bin#frag",
    "/device/v1/ota/files/c3-app-0.1.1/app.bin\\",
    "/device/v1/ota/files/c3-app-0.1.1/bootloader.bin",
    "/device/v1/ota/files/c3-app-0.1.2/app.bin",
    "/device/v2/ota/files/c3-app-0.1.1/app.bin",
    "/internal/v1/ota/files/c3-app-0.1.1/app.bin",
    "",
  ];
  for (const url of invalid) {
    assertThrowsCode(() => parseApplicationManifest(withFiles([fileEntry({ url })])), "invalid_file_url", "files[0].url");
  }
  assertThrowsCode(() => parseApplicationManifest(withFiles([fileEntry({ url: 42 })])), "invalid_field", "files[0].url");
  const { url: _missing, ...withoutUrl } = fileEntry();
  assertThrowsCode(() => parseApplicationManifest(withFiles([withoutUrl])), "missing_field", "files[0].url");
});

test("unknown top-level fields are rejected, including __proto__", () => {
  assertThrowsCode(() => parseApplicationManifest(manifestFixture({ extra: true })), "unknown_field", "extra");
  const viaJson = JSON.parse(`{"schema_version":1,"__proto__":1}`);
  assertThrowsCode(() => parseApplicationManifest(viaJson), "unknown_field", "__proto__");
  const viaDefineProperty = manifestFixture();
  Object.defineProperty(viaDefineProperty, "__proto__", { value: 1, enumerable: true, configurable: true, writable: true });
  assertThrowsCode(() => parseApplicationManifest(viaDefineProperty), "unknown_field", "__proto__");
});

test("parse result is deeply frozen; strict-mode mutation throws", () => {
  const manifest = parseApplicationManifest(manifestFixture());
  assert.ok(Object.isFrozen(manifest));
  assert.ok(Object.isFrozen(manifest.files));
  const file = manifest.files[0] as object;
  assert.ok(Object.isFrozen(file));
  assert.throws(() => {
    (manifest as unknown as { version: string }).version = "9.9.9";
  }, TypeError);
  assert.throws(() => {
    (manifest.files[0] as unknown as { size: number }).size = 1;
  }, TypeError);
});

test("parsing never mutates the input object", () => {
  const input = manifestFixture();
  const before = JSON.stringify(input);
  parseApplicationManifest(input);
  assert.equal(JSON.stringify(input), before);
});
