/**
 * Single integration point with the shared @revc/contracts package
 * (design §16.2-16.4). The server never keeps a second copy of the
 * contract rules: parsing and validation are delegated to the shared
 * package, and its structured {@link ContractError} is translated into
 * the server's HTTP error envelope (design §13.1).
 *
 * The pattern constants below are NOT a second copy of contract rules.
 * The shared package validates its own inputs through typed functions and
 * does not export regexes; these mirrors exist only for server-internal
 * mechanisms (device registry validation, active-pointer query guards,
 * artifact path safety, DB lookup keys) that must stay lexically aligned
 * with the shared semantics without re-implementing contract rules. Each
 * constant names the shared source it mirrors.
 */
import {
  ContractError,
  compareSemVer,
  parseActivationRequest as parseActivationContract,
  parseApplicationManifest as parseManifestContract,
  parseCompatibilityTarget,
  parseOtaReport as parseReportContract,
  parseSemVer,
  type ActivationRequest,
  type ApplicationManifest,
  type CompatibilityTarget,
  type OtaReport,
  type OtaReportStatus,
} from '@revc/contracts';
import { OtaError } from './errors.ts';

export * from '@revc/contracts';

export type ContractContext = 'manifest' | 'activation' | 'report';

/**
 * Server-side target tuple with widened fields. The shared
 * {@link CompatibilityTarget} uses literal unions (accepted inputs); server
 * rows, registries, and query params carry validated strings, and every
 * server function must accept them without narrowing gymnastics.
 */
export interface ServerTarget {
  readonly chip: string;
  readonly board_id: string;
  readonly partition_layout: string;
}

const DEFAULT_CODE_BY_CONTEXT: Record<ContractContext, string> = {
  manifest: 'MANIFEST_INVALID',
  activation: 'ACTIVATION_INVALID',
  report: 'REPORT_INVALID',
};

/**
 * Translate a shared-contract violation into the server error envelope.
 * `profile_bundle` keeps its explicit M0 rejection code; an artifact that
 * exceeds the partition slot capacity keeps its 422 IMAGE_INVALID class
 * (v2 alignment ruling: oversized slots are an image problem, not a
 * manifest syntax problem, and must not leak as generic manifest errors);
 * every other violation is reported with the context-specific code plus
 * the contract code and offending field in `details`.
 */
export function contractErrorToOtaError(error: unknown, context: ContractContext): OtaError {
  if (error instanceof ContractError) {
    const code =
      error.code === 'unsupported_artifact_type'
        ? 'UNSUPPORTED_ARTIFACT_TYPE'
        : error.code === 'file_too_large' && context === 'manifest'
          ? 'IMAGE_INVALID'
          : DEFAULT_CODE_BY_CONTEXT[context];
    return new OtaError(422, code, error.message, {
      contract_code: error.code,
      ...(error.field === undefined ? {} : { field: error.field }),
    });
  }
  return new OtaError(
    422,
    DEFAULT_CODE_BY_CONTEXT[context],
    error instanceof Error ? error.message : String(error),
    {},
  );
}

/** Validate an application manifest (design §16.2). */
export function parseManifest(input: unknown): ApplicationManifest {
  try {
    return parseManifestContract(input);
  } catch (error) {
    throw contractErrorToOtaError(error, 'manifest');
  }
}

/** Validate an activation request (design §16.3). */
export function parseActivation(input: unknown): ActivationRequest {
  try {
    return parseActivationContract(input);
  } catch (error) {
    throw contractErrorToOtaError(error, 'activation');
  }
}

/** Validate a device OTA report (design §16.4). */
export function parseReport(input: unknown): OtaReport {
  try {
    return parseReportContract(input);
  } catch (error) {
    throw contractErrorToOtaError(error, 'report');
  }
}

/** Validate a compatibility target tuple (chip / board_id / partition_layout). */
export function parseTarget(input: unknown): CompatibilityTarget {
  try {
    return parseCompatibilityTarget(input);
  } catch (error) {
    throw contractErrorToOtaError(error, 'manifest');
  }
}

export { compareSemVer, parseSemVer };

/**
 * Server-internal semantic-version guard (OtaError envelope), used for
 * query-parameter validation where the shared contract's ContractError
 * must surface as the server's 400/422 classes, not as an internal 500.
 */
export function assertSemVer(value: string, field: string): string {
  try {
    parseSemVer(value);
  } catch {
    throw new OtaError(422, 'SEMVER_INVALID', `field "${field}" is not a valid semantic version`, { field });
  }
  return value;
}

/**
 * Report state-machine classification (design §16.4): terminal results are
 * immutable and late progress after a terminal result is flagged but
 * never overwrites it. This is state classification, not contract
 * validation — the shared package owns the accepted status set.
 */
const TERMINAL_REPORT_STATUSES: readonly OtaReportStatus[] = ['applied', 'failed', 'rolled_back'];

export function isTerminalReportStatus(status: OtaReportStatus): boolean {
  return (TERMINAL_REPORT_STATUSES as readonly string[]).includes(status);
}

// ---------------------------------------------------------------------------
// Server-internal pattern mirrors (each names the shared source it mirrors).
// The shared package validates through functions and exports no regexes;
// these exist for registry/lookup/path mechanisms only.
// ---------------------------------------------------------------------------

/** mirrors shared expectLowercaseId(device_id) semantics — device registry + report/query guards. */
export const DEVICE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** mirrors shared expectChip semantics — internal active-pointer query guard. */
export const CHIP_PATTERN = /^[a-z0-9][a-z0-9-]{0,15}$/;

/** mirrors shared expectBoardId semantics — device registry + active-pointer query guard. */
export const BOARD_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * mirrors shared expectReleaseId semantics — artifact path safety
 * (release directories under the artifact root). The shared package
 * rejects manifest release_ids itself during parsing; this mirror keeps
 * the filesystem layer defensive against non-contract callers.
 */
export const RELEASE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;

/** mirrors shared activation.ts UUID_PATTERN — activation_id lookup guard (lowercase RFC 9562 v1-8, variant [89ab]). */
export const ACTIVATION_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** mirrors shared report.ts attempt_id semantics — firmware "boot_id-seq" identifiers are valid attempt ids. */
export const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
