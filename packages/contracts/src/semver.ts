import { ContractError } from "./errors.ts";
import { formatType, formatValue } from "./shared.ts";

/**
 * SemVer 2.0.0 (https://semver.org/) with two extra bounds enforced by this
 * contract:
 * - each numeric core component is at most 2^31-1 (2147483647) so firmware can
 *   compare versions with C 32-bit integers without overflow;
 * - the whole string is at most 255 characters.
 */
const SEMVER_PATTERN =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-((?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const NUMERIC_IDENTIFIER = /^[0-9]+$/;
const MAX_NUMERIC_COMPONENT = 2147483647; // 2^31-1
const MAX_TOTAL_LENGTH = 255;

export interface SemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
  readonly build: readonly string[];
}

function semverError(value: unknown, field: string | undefined, reason: string): ContractError {
  const where = field === undefined ? "" : ` field "${field}"`;
  return new ContractError("invalid_semver", `invalid SemVer${where}: ${formatValue(value)} ${reason}`, field);
}

/** Parse and validate a SemVer string. Throws ContractError (invalid_semver). */
export function parseSemVer(value: string, field?: string): SemVer {
  if (typeof value !== "string") {
    throw semverError(value, field, `must be a string, got ${formatType(value)}`);
  }
  if (value.length > MAX_TOTAL_LENGTH) {
    throw semverError(value, field, `is longer than ${MAX_TOTAL_LENGTH} characters`);
  }
  const match = SEMVER_PATTERN.exec(value);
  if (match === null) {
    throw semverError(value, field, "must match MAJOR.MINOR.PATCH with optional -prerelease and +build (SemVer 2.0.0, no leading zeros)");
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (major > MAX_NUMERIC_COMPONENT || minor > MAX_NUMERIC_COMPONENT || patch > MAX_NUMERIC_COMPONENT) {
    throw semverError(value, field, `has a numeric component exceeding ${MAX_NUMERIC_COMPONENT}`);
  }
  const prerelease = match[4] === undefined ? [] : match[4].split(".");
  const build = match[5] === undefined ? [] : match[5].split(".");
  return { major, minor, patch, prerelease, build };
}

/** Validate that a field value is a SemVer string; return it unchanged. */
export function expectSemVer(value: unknown, field: string, context: string): string {
  if (typeof value !== "string") {
    throw new ContractError("invalid_field", `${context}: field "${field}" must be a SemVer string, got ${formatType(value)}`, field);
  }
  parseSemVer(value, field);
  return value;
}

/**
 * Compare two SemVer strings by SemVer 2.0.0 precedence — numerically for the
 * core (never lexically: 1.10.0 > 1.9.0), prerelease-aware (a release outranks
 * its prereleases, numeric identifiers compare numerically and rank below
 * alphanumeric ones), ignoring build metadata. Returns -1, 0, or 1.
 */
export function compareSemVer(a: string, b: string): -1 | 0 | 1 {
  const left = parseSemVer(a);
  const right = parseSemVer(b);
  if (left.major !== right.major) return left.major < right.major ? -1 : 1;
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1;
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1;
  return comparePrerelease(left.prerelease, right.prerelease);
}

function comparePrerelease(a: readonly string[], b: readonly string[]): -1 | 0 | 1 {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1; // release > prerelease
  if (b.length === 0) return -1;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const x: string | undefined = a[i];
    const y: string | undefined = b[i];
    if (x === undefined) return -1; // fewer identifiers (all equal so far) ranks lower
    if (y === undefined) return 1;
    const xNumeric = NUMERIC_IDENTIFIER.test(x);
    const yNumeric = NUMERIC_IDENTIFIER.test(y);
    if (xNumeric && yNumeric) {
      const cmp = compareNumericIdentifiers(x, y);
      if (cmp !== 0) return cmp;
    } else if (xNumeric) {
      return -1; // numeric identifiers always rank below alphanumeric
    } else if (yNumeric) {
      return 1;
    } else if (x !== y) {
      return x < y ? -1 : 1; // ASCII lexical order per SemVer spec
    }
  }
  return 0;
}

/** Numeric identifier compare without float precision loss (no leading zeros per SemVer, so length then lexical equals numeric order). */
function compareNumericIdentifiers(a: string, b: string): -1 | 0 | 1 {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
