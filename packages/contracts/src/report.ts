import { expectArtifactType } from "./artifact.ts";
import type { ArtifactType } from "./artifact.ts";
import { ContractError } from "./errors.ts";
import {
  expectNullableSafeInteger,
  expectReleaseId,
  expectString,
  formatType,
  formatValue,
  hasField,
  requireField,
  requireTopLevelObject,
  expectLowercaseId,
} from "./shared.ts";
import { expectSemVer } from "./semver.ts";

const REPORT_CONTEXT = "ota report";
const REPORT_MAX_JSON_CHARS = 16384;

/** Device report statuses from design 16.4 (device-side OTA state machine). */
export const OTA_REPORT_STATUSES = ["downloading", "pending_verify", "applied", "failed", "rolled_back"] as const;

export type OtaReportStatus = (typeof OTA_REPORT_STATUSES)[number];

/** ESP-IDF OTA data partition slot identifiers. */
export type OtaSlot = "ota_0" | "ota_1";

const SLOT_VALUES: readonly string[] = ["ota_0", "ota_1"];
const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const BOOT_ID_PATTERN = /^[0-9a-f]{16}$/;
const CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const DETAIL_MAX_CHARS = 1024;
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/**
 * Device OTA status report posted to POST /device/v1/ota/reports (design 16.4).
 * `code` and `detail` carry the machine-readable failure cause and human text
 * (null when not a failure); `timestamp_ms` is the device time or null; report
 * transition appends are idempotent per attempt_id + status.
 */
export interface OtaReport {
  readonly attempt_id: string;
  readonly device_id: string;
  readonly release_id: string;
  readonly artifact_type: ArtifactType;
  readonly version: string;
  readonly status: OtaReportStatus;
  readonly running_slot: OtaSlot;
  readonly target_slot: OtaSlot;
  readonly old_version: string | null;
  readonly boot_id: string;
  readonly timestamp_ms: number | null;
  readonly code: string | null;
  readonly detail: string | null;
}

/**
 * Parse and validate a device OTA report. Accepts the raw JSON string body or
 * an already-parsed object. Unknown fields are IGNORED (design 6.2: device-
 * originated messages may carry extra optional fields that newer firmware
 * adds; a newer server must tolerate them). Optional `schema_version` must be
 * 1 when present. Returns a frozen copy with absent code/detail → null.
 */
export function parseOtaReport(input: unknown): OtaReport {
  const context = REPORT_CONTEXT;
  const obj = requireTopLevelObject(input, context, REPORT_MAX_JSON_CHARS);

  if (hasField(obj, "schema_version")) {
    const schemaVersion = obj["schema_version"];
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
        `${context}: schema_version ${schemaVersion} is not supported; this contract implements schema_version 1 only (design 16.4)`,
        "schema_version",
      );
    }
  }

  const attemptId = expectAttemptId(requireField(obj, "attempt_id", context), context);
  const deviceId = expectLowercaseId(requireField(obj, "device_id", context), "device_id", context, "gw-001");
  const releaseId = expectReleaseId(requireField(obj, "release_id", context), "release_id", context);
  const artifactType = expectArtifactType(requireField(obj, "artifact_type", context), "artifact_type", context);
  const version = expectSemVer(requireField(obj, "version", context), "version", context);

  const status = requireField(obj, "status", context);
  if (typeof status !== "string" || !(OTA_REPORT_STATUSES as readonly string[]).includes(status)) {
    throw new ContractError(
      "invalid_field",
      `${context}: field "status" must be one of [${OTA_REPORT_STATUSES.map((s) => JSON.stringify(s)).join(", ")}], got ${formatValue(status)}`,
      "status",
    );
  }

  const runningSlot = expectSlot(requireField(obj, "running_slot", context), "running_slot", context);
  const targetSlot = expectSlot(requireField(obj, "target_slot", context), "target_slot", context);

  const oldVersionRaw = requireField(obj, "old_version", context);
  let oldVersion: string | null;
  if (oldVersionRaw === null) {
    oldVersion = null;
  } else if (typeof oldVersionRaw === "string") {
    oldVersion = expectSemVer(oldVersionRaw, "old_version", context);
  } else {
    throw new ContractError(
      "invalid_field",
      `${context}: field "old_version" must be a SemVer string or null (null when no previously active application version exists), got ${formatType(oldVersionRaw)}`,
      "old_version",
    );
  }

  const bootIdRaw = requireField(obj, "boot_id", context);
  const bootId = expectString(bootIdRaw, "boot_id", context);
  if (!BOOT_ID_PATTERN.test(bootId)) {
    throw new ContractError(
      "invalid_field",
      `${context}: field "boot_id" must be exactly 16 lowercase hexadecimal characters (design 6.1 per-boot identifier), got ${formatValue(bootId)}`,
      "boot_id",
    );
  }

  const timestampMs = expectNullableSafeInteger(requireField(obj, "timestamp_ms", context), "timestamp_ms", context, 0);

  const code = readOptionalCode(obj, context);
  const detail = readOptionalDetail(obj, context);

  const report: OtaReport = Object.freeze({
    attempt_id: attemptId,
    device_id: deviceId,
    release_id: releaseId,
    artifact_type: artifactType,
    version: version,
    status: status as OtaReportStatus,
    running_slot: runningSlot,
    target_slot: targetSlot,
    old_version: oldVersion,
    boot_id: bootId,
    timestamp_ms: timestampMs,
    code: code,
    detail: detail,
  });
  return report;
}

function expectAttemptId(value: unknown, context: string): string {
  const text = expectString(value, "attempt_id", context);
  if (!ATTEMPT_ID_PATTERN.test(text)) {
    throw new ContractError(
      "invalid_field",
      `${context}: field "attempt_id" must be 1-64 characters matching /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/ (no leading separator, no path traversal), got ${formatValue(text)}`,
      "attempt_id",
    );
  }
  return text;
}

function expectSlot(value: unknown, field: string, context: string): OtaSlot {
  const text = expectString(value, field, context);
  if (!SLOT_VALUES.includes(text)) {
    throw new ContractError(
      "invalid_field",
      `${context}: field "${field}" must be "ota_0" or "ota_1", got ${formatValue(text)}`,
      field,
    );
  }
  return text as OtaSlot;
}

/** Optional report.code: SCREAMING_SNAKE machine-readable failure code, absent/null → null. */
function readOptionalCode(obj: Record<string, unknown>, context: string): string | null {
  if (!hasField(obj, "code") || obj["code"] === null) {
    return null;
  }
  const text = expectString(obj["code"], "code", context);
  if (!CODE_PATTERN.test(text)) {
    throw new ContractError(
      "invalid_field",
      `${context}: field "code" must match /^[A-Z][A-Z0-9_]{0,63}$/ (SCREAMING_SNAKE failure code), got ${formatValue(text)}`,
      "code",
    );
  }
  return text;
}

/** Optional report.detail: human-readable text ≤1024 chars, control chars (except \t\n\r) rejected. */
function readOptionalDetail(obj: Record<string, unknown>, context: string): string | null {
  if (!hasField(obj, "detail") || obj["detail"] === null) {
    return null;
  }
  const text = expectString(obj["detail"], "detail", context);
  if (text.length > DETAIL_MAX_CHARS) {
    throw new ContractError(
      "invalid_field",
      `${context}: field "detail" is ${text.length} characters, exceeding the ${DETAIL_MAX_CHARS}-character limit`,
      "detail",
    );
  }
  if (CONTROL_CHAR_PATTERN.test(text)) {
    throw new ContractError(
      "invalid_field",
      `${context}: field "detail" must not contain control characters (tab, LF, CR are allowed)`,
      "detail",
    );
  }
  return text;
}
