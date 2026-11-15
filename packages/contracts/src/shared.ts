import { ContractError } from "./errors.ts";

/** True for plain JSON-style objects (not null, not arrays). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Human-friendly type name used in error messages. */
export function formatType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** Human-friendly value preview used in error messages (never throws). */
export function formatValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return "object";
  return typeof value;
}

/**
 * Parse a JSON text (as received, for example, in the `manifest` multipart field
 * of POST /internal/v1/ota/releases) into a plain object. Rejects over-long
 * inputs, invalid JSON, and non-object JSON documents. A single leading UTF-8
 * BOM is tolerated.
 */
export function parseJsonText(text: string, maxChars: number, context: string): Record<string, unknown> {
  if (text.length > maxChars) {
    throw new ContractError("invalid_input", `${context}: input is ${text.length} characters, exceeding the ${maxChars}-character limit`);
  }
  const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch (err) {
    throw new ContractError("invalid_json", `${context}: invalid JSON text (${(err as Error).message})`);
  }
  if (!isPlainObject(parsed)) {
    throw new ContractError("invalid_input", `${context}: parsed JSON must be an object, got ${formatType(parsed)}`);
  }
  return parsed;
}

/**
 * Accept either a JSON string or an already-parsed plain object at the top level
 * of a parse function. Anything else is an invalid_input.
 */
export function requireTopLevelObject(input: unknown, context: string, maxJsonChars: number): Record<string, unknown> {
  if (typeof input === "string") {
    return parseJsonText(input, maxJsonChars, context);
  }
  if (!isPlainObject(input)) {
    throw new ContractError("invalid_input", `${context}: input must be a JSON object or a JSON string containing an object, got ${formatType(input)}`);
  }
  return input;
}

/** True when the object carries an own, non-undefined value for `field`. */
export function hasField(obj: Record<string, unknown>, field: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, field) && obj[field] !== undefined;
}

/**
 * Read a required field or throw missing_field. `label` overrides the field
 * name used in the error (e.g. "files[0].path" for a nested entry while the
 * object key stays "path").
 */
export function requireField(obj: Record<string, unknown>, field: string, context: string, label?: string): unknown {
  const shown = label ?? field;
  if (!hasField(obj, field)) {
    throw new ContractError("missing_field", `${context}: missing required field "${shown}"`, shown);
  }
  return obj[field];
}

/** Reject unknown fields in strict objects (manifest, activation request). */
export function checkAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], context: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new ContractError("unknown_field", `${context}: unknown field "${key}" (allowed fields: ${allowed.join(", ")})`, key);
    }
  }
}

/** Require an object value for a field. */
export function expectObject(value: unknown, field: string, context: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new ContractError("invalid_field", `${context}: field "${field}" must be an object, got ${formatType(value)}`, field);
  }
  return value;
}

/** Require a string value for a field. */
export function expectString(value: unknown, field: string, context: string): string {
  if (typeof value !== "string") {
    throw new ContractError("invalid_field", `${context}: field "${field}" must be a string, got ${formatType(value)}`, field);
  }
  return value;
}

/** Require a string matching `pattern`; `what` describes the expected shape. */
export function expectPattern(value: string, pattern: RegExp, field: string, context: string, what: string): string {
  if (!pattern.test(value)) {
    throw new ContractError("invalid_field", `${context}: field "${field}" must be ${what}, got ${formatValue(value)}`, field);
  }
  return value;
}

/**
 * Release identifier rule: 1-127 chars, starts with a lowercase alphanumeric,
 * only [a-z0-9._-] afterwards, and never contains ".." (path traversal guard —
 * release_id is embedded in the /device/v1/ota/files/<release_id>/app.bin URL).
 */
const RELEASE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,126}$/;

export function expectReleaseId(value: unknown, field: string, context: string): string {
  const text = expectString(value, field, context);
  if (!RELEASE_ID_PATTERN.test(text) || text.includes("..")) {
    throw new ContractError(
      "invalid_field",
      `${context}: field "${field}" must be 1-127 characters, start with a lowercase alphanumeric, contain only [a-z0-9._-] and no "..", got ${formatValue(text)}`,
      field,
    );
  }
  return text;
}

/**
 * Lowercase identity rule from design 6.1 (gateway_id/actuator_id shape):
 * /^[a-z0-9][a-z0-9-]{0,47}$/. Used for board_id and the OTA device_id (the C3
 * gateway identity — sensor device_ids with slashes are not OTA devices).
 */
const LOWERCASE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

export function expectLowercaseId(value: unknown, field: string, context: string, example: string): string {
  const text = expectString(value, field, context);
  if (!LOWERCASE_ID_PATTERN.test(text)) {
    throw new ContractError(
      "invalid_field",
      `${context}: field "${field}" must match /^[a-z0-9][a-z0-9-]{0,47}$/ (design 6.1 identity rule, e.g. ${example}), got ${formatValue(text)}`,
      field,
    );
  }
  return text;
}

/** Require a positive safe integer (> 0, integral, within Number range). */
export function expectPositiveSafeInteger(value: unknown, field: string, context: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new ContractError("invalid_field", `${context}: field "${field}" must be a positive safe integer, got ${formatValue(value)}`, field);
  }
  return value;
}

/** Require a safe integer within [min, max] inclusive. */
export function expectSafeIntegerInRange(value: unknown, field: string, context: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ContractError("invalid_field", `${context}: field "${field}" must be an integer between ${min} and ${max} inclusive, got ${formatValue(value)}`, field);
  }
  return value;
}

/** Require null or a safe integer >= min (design "时间或null" style fields). */
export function expectNullableSafeInteger(value: unknown, field: string, context: string, min: number): number | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new ContractError("invalid_field", `${context}: field "${field}" must be null or an integer >= ${min}, got ${formatValue(value)}`, field);
  }
  return value;
}
