/**
 * ESP-IDF application image header parsing and validation, based on the
 * verified on-disk layout of esp_image_header_t / esp_app_desc_t
 * (ESP-IDF v6.1, esp_app_format.h):
 *   image[0]  magic 0xE9, image[12..13] chip_id (u16 LE), image[23] hash_appended
 *   esp_app_desc_t (256 bytes) at image offset 32:
 *     +0 magic_word 0xABCD5432, +4 secure_version, +16 version[32],
 *     +48 project_name[32], +112 idf_ver[32]
 */
import { OtaError } from './errors.ts';

export const ESP_IMAGE_HEADER_SIZE = 24;
export const ESP_APP_DESC_OFFSET = 32;
export const ESP_APP_DESC_SIZE = 256;
export const ESP_IMAGE_MAGIC = 0xe9;
export const ESP_APP_DESC_MAGIC_WORD = 0xabcd5432;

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

export interface EspAppDescriptor {
  magicWordOk: boolean;
  secureVersion: number;
  version: string;
  projectName: string;
  idfVersion: string;
}

export interface EspAppImageInfo {
  magicOk: boolean;
  chipId: number;
  hashAppended: boolean;
  appDescriptor: EspAppDescriptor | null;
}

function readFixedString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length);
  const stop = slice.indexOf(0);
  const text = (stop === -1 ? slice : slice.subarray(0, stop)).toString('latin1');
  return text.replace(/[\r\n\0]+$/g, '').trim();
}

export function parseEspAppImageHeader(buf: Buffer): EspAppImageInfo {
  if (buf.length < ESP_IMAGE_HEADER_SIZE) {
    throw new OtaError(422, 'IMAGE_INVALID', 'artifact is shorter than an ESP image header (24 bytes)', {
      expected_min_bytes: ESP_IMAGE_HEADER_SIZE,
      actual_bytes: buf.length,
    });
  }
  const magicOk = buf.readUInt8(0) === ESP_IMAGE_MAGIC;
  const chipId = buf.readUInt16LE(12);
  const hashAppended = buf.readUInt8(23) === 1;

  let appDescriptor: EspAppDescriptor | null = null;
  const descEnd = ESP_APP_DESC_OFFSET + ESP_APP_DESC_SIZE;
  if (buf.length >= descEnd) {
    const magicWordOk = buf.readUInt32LE(ESP_APP_DESC_OFFSET) === ESP_APP_DESC_MAGIC_WORD;
    if (magicWordOk) {
      appDescriptor = {
        magicWordOk: true,
        secureVersion: buf.readUInt32LE(ESP_APP_DESC_OFFSET + 4),
        version: readFixedString(buf, ESP_APP_DESC_OFFSET + 16, 32),
        projectName: readFixedString(buf, ESP_APP_DESC_OFFSET + 48, 32),
        idfVersion: readFixedString(buf, ESP_APP_DESC_OFFSET + 112, 32),
      };
    }
  }

  return { magicOk, chipId, hashAppended, appDescriptor };
}

export interface ImageTarget {
  chip: string;
  version: string;
}

export function validateApplicationImage(buf: Buffer, target: ImageTarget): EspAppImageInfo {
  const info = parseEspAppImageHeader(buf);
  if (!info.magicOk) {
    throw new OtaError(422, 'IMAGE_INVALID', 'artifact does not start with the ESP image magic byte 0xE9', {
      expected_magic: '0xE9',
    });
  }
  const expectedChipId = CHIP_NAME_TO_ID[target.chip];
  if (expectedChipId === undefined) {
    throw new OtaError(422, 'IMAGE_INVALID', 'unknown chip in release target; cannot map to an ESP chip id', {
      chip: target.chip,
      known_chips: Object.keys(CHIP_NAME_TO_ID),
    });
  }
  if (info.chipId !== expectedChipId) {
    throw new OtaError(422, 'IMAGE_INVALID', 'artifact chip id does not match the release target chip', {
      expected_chip: target.chip,
      expected_chip_id: expectedChipId,
      actual_chip_id: info.chipId,
    });
  }
  if (!info.hashAppended) {
    throw new OtaError(422, 'IMAGE_INVALID', 'artifact does not have the SHA-256 hash appended after the image segments', {
      expected: 1,
    });
  }
  if (info.appDescriptor === null) {
    throw new OtaError(
      422,
      'IMAGE_INVALID',
      'artifact has no valid application descriptor at offset 32; merged/bootloader images are not app OTA artifacts',
      {},
    );
  }
  const descVersion = info.appDescriptor.version;
  if (descVersion.length === 0) {
    throw new OtaError(422, 'IMAGE_INVALID', 'application descriptor has an empty version string', {});
  }
  if (descVersion !== target.version) {
    throw new OtaError(422, 'IMAGE_INVALID', 'application descriptor version differs from the manifest version', {
      app_descriptor_version: descVersion,
      manifest_version: target.version,
    });
  }
  return info;
}
