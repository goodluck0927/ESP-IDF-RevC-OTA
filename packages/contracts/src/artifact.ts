import { ContractError } from "./errors.ts";
import { expectString, formatValue } from "./shared.ts";

/**
 * Artifact types the M0 contract supports: application OTA only. profile_bundle
 * is deliberately excluded — it arrives after the M0 collection framework
 * (design 16.5) and must be rejected explicitly, never silently accepted.
 */
export type ArtifactType = "application";

export const SUPPORTED_ARTIFACT_TYPES: readonly ArtifactType[] = ["application"];

/** Validate an artifact_type value; "profile_bundle" gets an explicit M0 rejection. */
export function expectArtifactType(value: unknown, field: string, context: string): ArtifactType {
  const text = expectString(value, field, context);
  if (text === "application") {
    return "application";
  }
  if (text === "profile_bundle") {
    throw new ContractError(
      "unsupported_artifact_type",
      `${context}: field "${field}" value "profile_bundle" is explicitly unsupported in M0 (application OTA only; profile_bundle is delivered after the collection framework per design 16.5)`,
      field,
    );
  }
  throw new ContractError(
    "unsupported_artifact_type",
    `${context}: field "${field}" must be "application" in M0, got ${formatValue(text)}`,
    field,
  );
}
