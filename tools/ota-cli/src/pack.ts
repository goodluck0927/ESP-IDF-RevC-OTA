/**
 * Manifest construction and local validation for `revc-ota pack`.
 *
 * The manifest is built from the caller's explicit compatibility
 * information (chip / board_id / partition_layout / version) plus the real
 * app.bin bytes (size + SHA-256). The finished JSON is re-validated through
 * the shared @revc/contracts `parseApplicationManifest` — the exact same
 * validator the server runs — so a manifest that passes here cannot be
 * rejected server-side for contract reasons.
 */
import fs from 'node:fs';
import {
  ContractError,
  PARTITION_LAYOUTS,
  parseApplicationManifest,
  type ApplicationManifest,
} from '@revc/contracts';
import { CliError, sha256Hex, validateAppImageForTarget } from './esp-image.ts';

export interface PackTarget {
  readonly releaseId: string;
  readonly version: string;
  readonly chip: string;
  readonly boardId: string;
  readonly partitionLayout: string;
  readonly configSchemaMin: number;
  readonly configSchemaMax: number;
  readonly minBootstrapVersion: string;
}

export interface PackedRelease {
  readonly manifest: ApplicationManifest;
  readonly manifestJson: string;
  readonly imagePath: string;
  readonly imageBytes: number;
  readonly sha256: string;
}

/**
 * Build and validate the release package from a real app.bin.
 * Rejects non-application images (merged/bootloader), chip/version
 * mismatches, and any contract violation (size over slot capacity,
 * layout mismatch, bad identities) with non-zero CliError codes.
 */
export function packRelease(imagePath: string, target: PackTarget): PackedRelease {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(imagePath);
  } catch (err) {
    throw new CliError(
      'IMAGE_UNREADABLE',
      `cannot read app image at ${imagePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (buf.length === 0) {
    throw new CliError('IMAGE_EMPTY', `app image at ${imagePath} is empty`);
  }

  validateAppImageForTarget(buf, { chip: target.chip, version: target.version });

  const sha256 = sha256Hex(buf);
  const manifestObject = {
    schema_version: 1,
    release_id: target.releaseId,
    artifact_type: 'application',
    version: target.version,
    chip: target.chip,
    board_id: target.boardId,
    partition_layout: target.partitionLayout,
    config_schema_min: target.configSchemaMin,
    config_schema_max: target.configSchemaMax,
    min_bootstrap_version: target.minBootstrapVersion,
    files: [
      {
        path: 'app.bin',
        size: buf.length,
        sha256,
        url: `/device/v1/ota/files/${target.releaseId}/app.bin`,
      },
    ],
  };

  let manifest: ApplicationManifest;
  try {
    manifest = parseApplicationManifest(manifestObject);
  } catch (err) {
    if (err instanceof ContractError) {
      throw new CliError(
        'MANIFEST_CONTRACT_INVALID',
        `manifest violates the shared contract: [${err.code}]${err.field === undefined ? '' : ` field ${err.field}`} — ${err.message}`,
      );
    }
    throw err;
  }
  if (!(target.partitionLayout in PARTITION_LAYOUTS)) {
    // Unreachable via parseApplicationManifest (it validates the layout);
    // kept as a hard stop so future contract changes cannot silently pass.
    throw new CliError('LAYOUT_UNKNOWN', `unknown partition layout "${target.partitionLayout}"`);
  }

  return {
    manifest,
    manifestJson: JSON.stringify(manifestObject, null, 2),
    imagePath,
    imageBytes: buf.length,
    sha256,
  };
}
