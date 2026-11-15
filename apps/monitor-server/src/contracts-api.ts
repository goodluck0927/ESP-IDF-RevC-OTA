/**
 * Single integration point with the shared @revc/contracts package
 * (design §16.2-16.4). The server never keeps a second copy of the
 * contract rules: parsing and validation are delegated to the shared
 * package, and its structured {@link ContractError} is translated into
 * the server's HTTP error envelope (design §13.1).
 */
import {
  ContractError,
  compareSemVer,
  compatibilityKey,
  parseActivationRequest as parseActivationContract,
  parseApplicationManifest as parseManifestContract,
  parseCompatibilityTarget,
  parseOtaReport as parseReportContract,
  parseSemVer,
  type ActivationRequest,
  type ApplicationManifest,
  type CompatibilityTarget,
  type CompatibilityTargetSource,
  type OtaReport,
} from '@revc/contracts';
import { OtaError } from './errors.ts';

export * from '@revc/contracts';

export type ContractContext = 'manifest' | 'activation' | 'report';

const DEFAULT_CODE_BY_CONTEXT: Record<ContractContext, string> = {
  manifest: 'MANIFEST_INVALID',
  activation: 'ACTIVATION_INVALID',
  report: 'REPORT_INVALID',
};

/**
 * Translate a shared-contract violation into the server error envelope.
 * `profile_bundle` keeps its explicit M0 rejection code; every other
 * violation is reported with the context-specific code plus the contract
 * code and offending field in `details`.
 */
export function contractErrorToOtaError(error: unknown, context: ContractContext): OtaError {
  if (error instanceof ContractError) {
    const code =
      error.code === 'unsupported_artifact_type'
        ? 'UNSUPPORTED_ARTIFACT_TYPE'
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

/**
 * Canonical registry key of one active pointer, e.g.
 * "application:esp32c3:revc-v1:legacy-c3-4m-v1" (shared contract).
 */
export function targetKey(target: CompatibilityTargetSource, artifactType: 'application'): string {
  try {
    return compatibilityKey(target, artifactType);
  } catch {
    return `${artifactType}:${target.chip}:${target.board_id}:${target.partition_layout}`;
  }
}

export { compareSemVer, parseSemVer };
