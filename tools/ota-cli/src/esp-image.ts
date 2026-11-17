/**
 * ESP-IDF application image inspection for the publisher CLI.
 *
 * Read-only reimplementation of the on-disk layout check used by the
 * monitor server (apps/monitor-server/src/esp-image.ts): image magic 0xE9,
 * chip id at [12..13] (u16 LE), hash_appended flag at [23], and the
 * esp_app_desc_t (256 bytes) at offset 32 with magic word 0xABCD5432,
 * version[32] at +16 and project_name[32] at +48.
 *
 * The CLI uses this to refuse artifacts that are not application images
 * (merged flash images, bootloader binaries, partition tables) BEFORE any
 * network call, and to cross-check the descriptor chip/version against the
 * explicitly provided compatibility information.
 *
 * ESP-IDF v6.1 basis: components/bootloader_support/src/esp_image_format.h
 * (esp_image_header_t) and components/app_update/esp_app_format.h
 * (esp_app_desc_t). Same layout as the server implementation.
 */
import { createHash } from 'node:crypto';

export const ESP_IMAGE_HEADER_SIZE = 24;
export const ESP_APP_DESC_OFFSET = 32;
export const ESP_APP_DESC_SIZE = 256;
export const ESP_IMAGE_MAGIC = 0xe9;
export const ESP_APP_DESC_MAGIC_WORD = 0xabcd5432;

/** Chip name -> ESP chip id mapping (esp_image_header_t chip_id, ESP-IDF v6.1). */
export const CHIP_NAME_TO_ID: Readonly<Record<string, number>> = {
  esp32: 0x0000,
  esp32s2: 0x0002,
  esp32c3: 0x0005,
  esp32s3: 0x0009,
  esp32c2: 0x000c,
  esp32c6: 0x000d,
  esp32h2: 0x0010,
  esp32p4: 0x0012,
  esp32c5: 0x0017,
  esp32c61: 0x0014,
  esp32h21: 0x0019,
  esp32h4: 0x001c,
  esp32s31: 0x0020,
};

/** Failure of any local pack/validation step. Always exits non-zero. */
export class CliError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'CliError';
    this.code = code;
  }
}

export interface EspAppDescriptor {
  readonly version: string;
  readonly projectName: string;
  readonly idfVersion: string;
}

export interface AppImageInfo {
  readonly magicOk: boolean;
  readonly chipId: number;
  readonly hashAppended: boolean;
  readonly appDescriptor: EspAppDescriptor | null;
}

function readFixedString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length);
  const stop = slice.indexOf(0);
  const text = (stop === -1 ? slice : slice.subarray(0, stop)).toString('latin1');
  return text.replace(/[\r\n\0]+$/g, '').trim();
}

/** Parse the ESP image header + app descriptor. Throws CliError when too short. */
export function parseEspAppImageHeader(buf: Buffer): AppImageInfo {
  if (buf.length < ESP_IMAGE_HEADER_SIZE) {
    throw new CliError(
      'IMAGE_TOO_SHORT',
      `artifact is ${buf.length} bytes, shorter than an ESP image header (${ESP_IMAGE_HEADER_SIZE} bytes); not an app.bin application image`,
    );
  }
  const magicOk = buf.readUInt8(0) === ESP_IMAGE_MAGIC;
  const chipId = buf.readUInt16LE(12);
  const hashAppended = buf.readUInt8(23) === 1;

  let appDescriptor: EspAppDescriptor | null = null;
  const descEnd = ESP_APP_DESC_OFFSET + ESP_APP_DESC_SIZE;
  if (buf.length >= descEnd) {
    if (buf.readUInt32LE(ESP_APP_DESC_OFFSET) === ESP_APP_DESC_MAGIC_WORD) {
      appDescriptor = {
        version: readFixedString(buf, ESP_APP_DESC_OFFSET + 16, 32),
        projectName: readFixedString(buf, ESP_APP_DESC_OFFSET + 48, 32),
        idfVersion: readFixedString(buf, ESP_APP_DESC_OFFSET + 112, 32),
      };
    }
  }
  return { magicOk, chipId, hashAppended, appDescriptor };
}

/**
 * Local acceptance check before packaging: the artifact must be an
 * application image for the declared chip with an app descriptor whose
 * version matches the declared release version. Merged images / bootloaders
 * (no descriptor) are rejected here, never uploaded.
 */
export function validateAppImageForTarget(
  buf: Buffer,
  target: { chip: string; version: string },
): AppImageInfo {
  const info = parseEspAppImageHeader(buf);
  if (!info.magicOk) {
    throw new CliError(
      'IMAGE_MAGIC_INVALID',
      'artifact does not start with the ESP image magic byte 0xE9; refusing to package a non-ESP-image file',
    );
  }
  const expectedChipId = CHIP_NAME_TO_ID[target.chip];
  if (expectedChipId === undefined) {
    throw new CliError('CHIP_UNKNOWN', `unknown chip "${target.chip}"; cannot map to an ESP chip id`);
  }
  if (info.chipId !== expectedChipId) {
    throw new CliError(
      'IMAGE_CHIP_MISMATCH',
      `image header chip id 0x${info.chipId.toString(16).padStart(4, '0')} does not match target chip "${target.chip}" (0x${expectedChipId.toString(16).padStart(4, '0')})`,
    );
  }
  if (!info.hashAppended) {
    throw new CliError(
      'IMAGE_HASH_MISSING',
      'image does not declare an appended SHA-256 (header byte 23 != 1); ESP-IDF app OTA requires hash_appended images',
    );
  }
  if (info.appDescriptor === null) {
    throw new CliError(
      'IMAGE_NOT_APPLICATION',
      'no valid application descriptor at offset 32; merged flash images / bootloaders / partition tables are not app OTA artifacts',
    );
  }
  if (info.appDescriptor.version.length === 0) {
    throw new CliError('IMAGE_VERSION_EMPTY', 'application descriptor has an empty version string');
  }
  if (info.appDescriptor.version !== target.version) {
    throw new CliError(
      'IMAGE_VERSION_MISMATCH',
      `application descriptor version "${info.appDescriptor.version}" differs from the declared release version "${target.version}"`,
    );
  }
  return info;
}

/** Lowercase hex SHA-256 over the full buffer. */
export function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}
