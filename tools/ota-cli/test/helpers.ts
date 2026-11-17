/**
 * Synthetic ESP-IDF v6.1 application image builder for tests.
 *
 * Builds bytes that pass the real header/app-descriptor layout checks
 * (magic 0xE9, chip id at 12..13, hash_appended at 23, esp_app_desc_t at 32
 * with magic word 0xABCD5432). SYNTHETIC ONLY: these are test fixtures for
 * the CLI contract, never real firmware and never marked as such.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';

export const APP_DESC_OFFSET = 32;

function writeFixedString(buf: Buffer, offset: number, length: number, text: string): void {
  buf.write(text, offset, length, 'latin1');
}

export interface SyntheticImageOptions {
  readonly chipId: number;
  readonly version: string;
  readonly projectName?: string;
  readonly hashAppended?: boolean;
  readonly withDescriptor?: boolean;
  readonly size?: number;
}

export function buildSyntheticAppImage(options: SyntheticImageOptions): Buffer {
  const {
    chipId,
    version,
    projectName = 'synthetic-test',
    hashAppended = true,
    withDescriptor = true,
    size = 512,
  } = options;

  const image = Buffer.alloc(size, 0x00);
  image.writeUInt8(0xe9, 0); // magic
  image.writeUInt8(0x01, 1); // segment count
  image.writeUInt8(0x01, 2); // spi mode
  image.writeUInt8(0x02, 3); // spi speed/size
  image.writeUInt32LE(0x00000080, 4); // entry_addr
  image.writeUInt8(0xee, 8); // wp_pin
  image.writeUInt8(0x00, 9);
  image.writeUInt8(0x00, 10);
  image.writeUInt8(0x00, 11);
  image.writeUInt16LE(chipId, 12);
  image.writeUInt8(0x01, 14); // min_chip_rev
  image.writeUInt16LE(0x0000, 15);
  image.writeUInt8(0x00, 17);
  image.writeUInt8(0x00, 18);
  image.writeUInt8(0x00, 19);
  image.writeUInt8(0x00, 20);
  image.writeUInt8(0x00, 21);
  image.writeUInt8(0x00, 22);
  image.writeUInt8(hashAppended ? 1 : 0, 23);

  if (withDescriptor) {
    image.writeUInt32LE(0xabcd5432, APP_DESC_OFFSET);
    image.writeUInt32LE(0, APP_DESC_OFFSET + 4); // secure_version
    writeFixedString(image, APP_DESC_OFFSET + 16, 32, version);
    writeFixedString(image, APP_DESC_OFFSET + 48, 32, projectName);
    writeFixedString(image, APP_DESC_OFFSET + 112, 32, 'v6.1-synthetic');
  }

  if (hashAppended) {
    // The appended hash covers the image bytes without the hash itself.
    const body = image.subarray(0, size - 32);
    createHash('sha256').update(body).digest().copy(image, size - 32);
  }
  return image;
}

export const CHIP_ID_ESP32C3 = 0x0005;

/** A valid manifest body mirroring what `revc-ota pack` produces. */
export function syntheticManifestBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const image = buildSyntheticAppImage({ chipId: CHIP_ID_ESP32C3, version: '1.0.0' });
  return {
    schema_version: 1,
    release_id: 'rel-test-1',
    artifact_type: 'application',
    version: '1.0.0',
    chip: 'esp32c3',
    board_id: 'revc-v1',
    partition_layout: 'legacy-c3-4m-v1',
    config_schema_min: 1,
    config_schema_max: 1,
    min_bootstrap_version: '0.0.0',
    files: [
      {
        path: 'app.bin',
        size: image.length,
        sha256: createHash('sha256').update(image).digest('hex'),
        url: '/device/v1/ota/files/rel-test-1/app.bin',
      },
    ],
    ...overrides,
  };
}

/** Write the synthetic image bytes matching syntheticManifestBody defaults. */
export function writeSyntheticImage(dir: string, version = '1.0.0'): string {
  const image = buildSyntheticAppImage({ chipId: CHIP_ID_ESP32C3, version });
  const p = `${dir}/synthetic-app-${version}.bin`;
  fs.writeFileSync(p, image);
  return p;
}
