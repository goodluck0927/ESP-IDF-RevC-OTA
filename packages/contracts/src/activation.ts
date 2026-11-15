import { expectArtifactType } from "./artifact.ts";
import type { ArtifactType } from "./artifact.ts";
import { ContractError } from "./errors.ts";
import { parseCompatibilityTarget } from "./compatibility.ts";
import type { CompatibilityTarget } from "./compatibility.ts";
import { formatType, formatValue, requireField, requireTopLevelObject, checkAllowedKeys } from "./shared.ts";
import { parseSemVer } from "./semver.ts";

const ACTIVATION_CONTEXT = "activation request";
const ACTIVATION_MAX_JSON_CHARS = 8192;

/**
 * Canonical lowercase UUID (RFC 9562) with version 1-8 and variant bit 10x:
 * 8-4-4-4-12 hex groups, e.g. "123e4567-e89b-12d3-a456-426614174000".
 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const ACTIVATION_FIELDS = ["activation_id", "expected_active_version", "compatibility_target", "artifact_type"] as const;

/**
 * Activation request body for POST /internal/v1/ota/releases/{release_id}/activate
 * (design 16.3). `expected_active_version` is null for the first activation of
 * a compatibility target and the currently active version afterwards.
 */
export interface ActivationRequest {
  readonly activation_id: string;
  readonly expected_active_version: string | null;
  readonly compatibility_target: CompatibilityTarget;
  readonly artifact_type: ArtifactType;
}

function expectUuid(value: unknown, field: string, context: string): string {
  if (typeof value !== "string") {
    throw new ContractError(
      "invalid_uuid",
      `${context}: field "${field}" must be a canonical lowercase UUID string, got ${formatType(value)}`,
      field,
    );
  }
  if (!UUID_PATTERN.test(value)) {
    throw new ContractError(
      "invalid_uuid",
      `${context}: field "${field}" must be a canonical lowercase UUID (RFC 9562, 8-4-4-4-12 hex groups, version 1-8, variant 8/9/a/b), got ${formatValue(value)}`,
      field,
    );
  }
  return value;
}

/**
 * Parse and validate an activation request. Accepts the raw JSON string body or
 * an already-parsed object. Strict: unknown fields are rejected. Returns a
 * frozen copy. Throws {@link ContractError} (invalid_uuid, invalid_semver,
 * invalid_field, missing_field, unknown_field, unsupported_artifact_type).
 */
export function parseActivationRequest(input: unknown): ActivationRequest {
  const context = ACTIVATION_CONTEXT;
  const obj = requireTopLevelObject(input, context, ACTIVATION_MAX_JSON_CHARS);
  checkAllowedKeys(obj, ACTIVATION_FIELDS, context);

  const activationId = expectUuid(requireField(obj, "activation_id", context), "activation_id", context);

  const expectedRaw = requireField(obj, "expected_active_version", context);
  let expectedActiveVersion: string | null;
  if (expectedRaw === null) {
    expectedActiveVersion = null;
  } else if (typeof expectedRaw === "string") {
    parseSemVer(expectedRaw, "expected_active_version");
    expectedActiveVersion = expectedRaw;
  } else {
    throw new ContractError(
      "invalid_field",
      `${context}: field "expected_active_version" must be a SemVer string or null (null for the first activation), got ${formatType(expectedRaw)}`,
      "expected_active_version",
    );
  }

  const target = parseCompatibilityTarget(requireField(obj, "compatibility_target", context), "compatibility_target", context);
  const artifactType = expectArtifactType(requireField(obj, "artifact_type", context), "artifact_type", context);

  const request: ActivationRequest = Object.freeze({
    activation_id: activationId,
    expected_active_version: expectedActiveVersion,
    compatibility_target: target,
    artifact_type: artifactType,
  });
  return request;
}
