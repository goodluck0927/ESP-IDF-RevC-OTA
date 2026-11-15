import { expectArtifactType } from "./artifact.ts";
import type { ArtifactType } from "./artifact.ts";
import { ContractError } from "./errors.ts";
import {
  checkAllowedKeys,
  expectObject,
  expectPattern,
  expectPositiveSafeInteger,
  expectReleaseId,
  expectSafeIntegerInRange,
  expectString,
  formatValue,
  requireField,
  requireTopLevelObject,
} from "./shared.ts";
import { PARTITION_LAYOUTS } from "./compatibility.ts";
import type { Chip, PartitionLayout } from "./compatibility.ts";
import { parseCompatibilityTarget } from "./compatibility.ts";
import { expectSemVer } from "./semver.ts";

const MANIFEST_CONTEXT = "application manifest";
const MANIFEST_MAX_JSON_CHARS = 65536;
const CONFIG_SCHEMA_MIN = 1;
const CONFIG_SCHEMA_MAX = 65535; // u16-style bound for the NVS config schema range
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const APP_FILE_PATH = "app.bin";
const DEVICE_FILES_URL_PREFIX = "/device/v1/ota/files/";

const MANIFEST_FIELDS = [
  "schema_version",
  "release_id",
  "artifact_type",
  "version",
  "chip",
  "board_id",
  "partition_layout",
  "config_schema_min",
  "config_schema_max",
  "min_bootstrap_version",
  "files",
] as const;

const FILE_ENTRY_FIELDS = ["path", "size", "sha256", "url"] as const;

/** The single app.bin file entry of an M0 application manifest (design 16.2). */
export interface ApplicationManifestFile {
  readonly path: "app.bin";
  readonly size: number;
  readonly sha256: string;
  readonly url: string;
}

/** M0 application release manifest (design 16.2, schema_version 1). */
export interface ApplicationManifest {
  readonly schema_version: 1;
  readonly release_id: string;
  readonly artifact_type: ArtifactType;
  readonly version: string;
  readonly chip: Chip;
  readonly board_id: string;
  readonly partition_layout: PartitionLayout;
  readonly config_schema_min: number;
  readonly config_schema_max: number;
  readonly min_bootstrap_version: string;
  readonly files: readonly ApplicationManifestFile[];
}

/**
 * Parse and validate an application manifest. Accepts the JSON string posted in
 * the `manifest` multipart field of POST /internal/v1/ota/releases or an
 * already-parsed object. Returns a frozen, normalized copy. Throws
 * {@link ContractError} on every violation, including:
 * - artifact_type "profile_bundle" (explicitly unsupported in M0);
 * - file sizes beyond the application slot capacity of the declared
 *   partition_layout;
 * - file URLs that are not the exact same-origin
 *   /device/v1/ota/files/<release_id>/app.bin path (traversal, encoded
 *   traversal, absolute, protocol-relative, query, fragment all rejected);
 * - non-SemVer versions, bad identity fields, out-of-range config schema
 *   versions, and unknown fields (strict object).
 */
export function parseApplicationManifest(input: unknown): ApplicationManifest {
  const context = MANIFEST_CONTEXT;
  const obj = requireTopLevelObject(input, context, MANIFEST_MAX_JSON_CHARS);
  checkAllowedKeys(obj, MANIFEST_FIELDS, context);

  const schemaVersion = requireField(obj, "schema_version", context);
  if (typeof schemaVersion !== "number" || !Number.isSafeInteger(schemaVersion)) {
    throw new ContractError(
      "invalid_field",
      `${context}: field "schema_version" must be the integer 1, got ${formatValue(schemaVersion)}`,
      "schema_version",
    );
  }
  if (schemaVersion !== 1) {
    throw new ContractError(
      "unsupported_schema_version",
      `${context}: schema_version ${schemaVersion} is not supported; this contract implements schema_version 1 only (design 16.2)`,
      "schema_version",
    );
  }

  const releaseId = expectReleaseId(requireField(obj, "release_id", context), "release_id", context);
  const artifactType = expectArtifactType(requireField(obj, "artifact_type", context), "artifact_type", context);
  const version = expectSemVer(requireField(obj, "version", context), "version", context);

  requireField(obj, "chip", context);
  requireField(obj, "board_id", context);
  requireField(obj, "partition_layout", context);
  const target = parseCompatibilityTarget({
    chip: obj["chip"],
    board_id: obj["board_id"],
    partition_layout: obj["partition_layout"],
  });

  const configSchemaMin = expectSafeIntegerInRange(
    requireField(obj, "config_schema_min", context),
    "config_schema_min",
    context,
    CONFIG_SCHEMA_MIN,
    CONFIG_SCHEMA_MAX,
  );
  const configSchemaMax = expectSafeIntegerInRange(
    requireField(obj, "config_schema_max", context),
    "config_schema_max",
    context,
    CONFIG_SCHEMA_MIN,
    CONFIG_SCHEMA_MAX,
  );
  if (configSchemaMin > configSchemaMax) {
    throw new ContractError(
      "invalid_field",
      `${context}: field "config_schema_min" (${configSchemaMin}) must not exceed "config_schema_max" (${configSchemaMax})`,
      "config_schema_min",
    );
  }

  const minBootstrapVersion = expectSemVer(requireField(obj, "min_bootstrap_version", context), "min_bootstrap_version", context);

  const files = requireField(obj, "files", context);
  if (!Array.isArray(files) || files.length !== 1) {
    throw new ContractError(
      "invalid_field",
      `${context}: field "files" must be an array with exactly one entry (the app.bin application image); M0 application releases publish a single app image, never bootloader/partition-table/merged images`,
      "files",
    );
  }
  const file = parseManifestFileEntry(files[0], releaseId, target.partition_layout);

  const manifest: ApplicationManifest = Object.freeze({
    schema_version: 1,
    release_id: releaseId,
    artifact_type: artifactType,
    version,
    chip: target.chip,
    board_id: target.board_id,
    partition_layout: target.partition_layout,
    config_schema_min: configSchemaMin,
    config_schema_max: configSchemaMax,
    min_bootstrap_version: minBootstrapVersion,
    files: Object.freeze([file]),
  });
  return manifest;
}

function parseManifestFileEntry(entry: unknown, releaseId: string, layout: PartitionLayout): ApplicationManifestFile {
  const context = MANIFEST_CONTEXT;
  const obj = expectObject(entry, "files[0]", context);
  checkAllowedKeys(obj, FILE_ENTRY_FIELDS, context);

  const path = expectString(requireField(obj, "path", context, "files[0].path"), "files[0].path", context);
  if (path !== APP_FILE_PATH) {
    throw new ContractError(
      "invalid_field",
      `${context}: field "files[0].path" must be "app.bin"; M0 application releases publish only the app image (no bootloader, partition table, or merged flash images), got ${formatValue(path)}`,
      "files[0].path",
    );
  }

  const size = expectPositiveSafeInteger(requireField(obj, "size", context, "files[0].size"), "files[0].size", context);
  const layoutInfo = PARTITION_LAYOUTS[layout];
  // The app.bin size is the total length of the uploaded image (signature and
  // padding included, if any). The ESP-IDF v6.1 loader accepts an image whose
  // full length is <= the partition length
  // (components/bootloader_support/src/esp_image_format.c:1032-1035), so the
  // exact slot capacity is the bound — no extra sector is deducted.
  if (size > layoutInfo.maxAppImageSize) {
    throw new ContractError(
      "file_too_large",
      `${context}: field "files[0].size" is ${size} bytes, exceeding the application slot capacity ${layoutInfo.maxAppImageSize} bytes for partition_layout "${layout}" (ota slot size ${layoutInfo.appSlotSize} bytes); a larger image requires a reviewed layout migration, never a truncated write`,
      "files[0].size",
    );
  }

  const sha256 = expectPattern(
    expectString(requireField(obj, "sha256", context, "files[0].sha256"), "files[0].sha256", context),
    SHA256_PATTERN,
    "files[0].sha256",
    context,
    "exactly 64 lowercase hexadecimal characters ([0-9a-f]{64}) — the SHA-256 over ALL uploaded app.bin bytes",
  );

  const url = expectFileUrl(requireField(obj, "url", context, "files[0].url"), releaseId);

  const file: ApplicationManifestFile = Object.freeze({ path: APP_FILE_PATH, size, sha256, url });
  return file;
}

/**
 * The file URL must be the exact same-origin relative path
 * /device/v1/ota/files/<release_id>/app.bin (design 16.2/16.4). Traversal,
 * percent-encoded traversal, absolute or protocol-relative URLs, queries, and
 * fragments are all rejected with specific messages.
 */
function expectFileUrl(value: unknown, releaseId: string): string {
  const field = "files[0].url";
  const url = expectString(value, field, MANIFEST_CONTEXT);
  const expected = `${DEVICE_FILES_URL_PREFIX}${releaseId}/${APP_FILE_PATH}`;
  const fail = (reason: string): ContractError =>
    new ContractError(
      "invalid_file_url",
      `${MANIFEST_CONTEXT}: field "${field}" ${reason} (expected the same-origin relative URL "${expected}")`,
      field,
    );
  if (!url.startsWith("/")) {
    throw fail(`must be a same-origin relative URL starting with "/", got ${formatValue(url)}`);
  }
  if (url.startsWith("//")) {
    throw fail("must not be a protocol-relative URL");
  }
  if (url.includes("..")) {
    throw fail('must not contain ".." (path traversal)');
  }
  if (url.includes("%")) {
    throw fail("must not contain percent-encoding (encoded traversal)");
  }
  if (url.includes("\\")) {
    throw fail("must not contain a backslash");
  }
  if (url.includes("?") || url.includes("#")) {
    throw fail("must not contain a query string or fragment");
  }
  if (url !== expected) {
    throw fail(`must match release_id and file entry: expected "${expected}", got ${formatValue(url)}`);
  }
  return url;
}
