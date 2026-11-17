/**
 * Public surface of @revc/ota-cli for tests and programmatic use.
 */
export { CliError } from './esp-image.ts';
export { parseEspAppImageHeader, validateAppImageForTarget, sha256Hex, CHIP_NAME_TO_ID } from './esp-image.ts';
export { packRelease, type PackTarget, type PackedRelease } from './pack.ts';
export {
  createOtaApiClient,
  parseBaseUrl,
  readToken,
  isLoopbackHost,
  REQUEST_TIMEOUT_MS_DEFAULT,
  type ClientOptions,
  type OtaApiClient,
  type PublishResponse,
  type ActivationBody,
  type ActiveQuery,
} from './api.ts';
export { runCli, type CliResult } from './cli.ts';
