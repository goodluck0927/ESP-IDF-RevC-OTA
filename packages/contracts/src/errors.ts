/**
 * Structured validation errors for @revc/contracts.
 *
 * Every parse/validate function in this package throws a {@link ContractError}
 * on invalid input. `code` is stable and machine-readable so the OTA server can
 * map it to HTTP error bodies; `field` names the offending input field when the
 * error is field-scoped (nested fields use dotted paths such as `files[0].url`).
 */
export type ContractErrorCode =
  | "invalid_input"
  | "invalid_json"
  | "missing_field"
  | "unknown_field"
  | "invalid_field"
  | "invalid_semver"
  | "invalid_uuid"
  | "unsupported_artifact_type"
  | "unsupported_schema_version"
  | "file_too_large"
  | "invalid_file_url";

export class ContractError extends Error {
  readonly code: ContractErrorCode;
  readonly field: string | undefined;

  constructor(code: ContractErrorCode, message: string, field?: string) {
    super(message);
    this.name = "ContractError";
    this.code = code;
    this.field = field;
  }
}
