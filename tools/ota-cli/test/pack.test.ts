/**
 * Unit tests for local pack/validation (no network).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { packRelease } from '../src/pack.ts';
import { CliError, parseEspAppImageHeader, validateAppImageForTarget } from '../src/esp-image.ts';
import { CHIP_ID_ESP32C3, buildSyntheticAppImage } from './helpers.ts';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ota-cli-pack-'));
}

test('packRelease builds a contract-valid manifest from a synthetic app image', () => {
  const dir = tmpDir();
  const imagePath = path.join(dir, 'app.bin');
  const image = buildSyntheticAppImage({ chipId: CHIP_ID_ESP32C3, version: '2.3.4' });
  fs.writeFileSync(imagePath, image);

  const packed = packRelease(imagePath, {
    releaseId: 'rel-unit-1',
    version: '2.3.4',
    chip: 'esp32c3',
    boardId: 'revc-v1',
    partitionLayout: 'legacy-c3-4m-v1',
    configSchemaMin: 1,
    configSchemaMax: 2,
    minBootstrapVersion: '0.0.0',
  });

  assert.equal(packed.manifest.release_id, 'rel-unit-1');
  assert.equal(packed.manifest.version, '2.3.4');
  assert.equal(packed.manifest.files[0]?.size, image.length);
  assert.equal(packed.manifest.files[0]?.sha256, createHash('sha256').update(image).digest('hex'));
  assert.equal(packed.manifest.files[0]?.url, '/device/v1/ota/files/rel-unit-1/app.bin');
  assert.match(packed.manifestJson, /"release_id": "rel-unit-1"/);
});

test('packRelease accepts both layouts with correct slot capacities', () => {
  const dir = tmpDir();
  for (const layout of ['legacy-c3-4m-v1', 'revc-4m-v1']) {
    const imagePath = path.join(dir, `app-${layout}.bin`);
    fs.writeFileSync(imagePath, buildSyntheticAppImage({ chipId: CHIP_ID_ESP32C3, version: '1.0.0' }));
    const packed = packRelease(imagePath, {
      releaseId: `rel-${layout}`,
      version: '1.0.0',
      chip: 'esp32c3',
      boardId: 'revc-v1',
      partitionLayout: layout,
      configSchemaMin: 1,
      configSchemaMax: 1,
      minBootstrapVersion: '0.0.0',
    });
    assert.equal(packed.manifest.partition_layout, layout);
  }
});

test('packRelease rejects an image whose descriptor chip differs from the target', () => {
  const dir = tmpDir();
  const imagePath = path.join(dir, 'wrong-chip.bin');
  fs.writeFileSync(imagePath, buildSyntheticAppImage({ chipId: 0x0009, version: '1.0.0' })); // esp32s3
  assert.throws(
    () =>
      packRelease(imagePath, {
        releaseId: 'rel-x',
        version: '1.0.0',
        chip: 'esp32c3',
        boardId: 'revc-v1',
        partitionLayout: 'legacy-c3-4m-v1',
        configSchemaMin: 1,
        configSchemaMax: 1,
        minBootstrapVersion: '0.0.0',
      }),
    (err: unknown) => err instanceof CliError && err.code === 'IMAGE_CHIP_MISMATCH',
  );
});

test('packRelease rejects a descriptor version mismatch', () => {
  const dir = tmpDir();
  const imagePath = path.join(dir, 'wrong-version.bin');
  fs.writeFileSync(imagePath, buildSyntheticAppImage({ chipId: CHIP_ID_ESP32C3, version: '9.9.9' }));
  assert.throws(
    () =>
      packRelease(imagePath, {
        releaseId: 'rel-x',
        version: '1.0.0',
        chip: 'esp32c3',
        boardId: 'revc-v1',
        partitionLayout: 'legacy-c3-4m-v1',
        configSchemaMin: 1,
        configSchemaMax: 1,
        minBootstrapVersion: '0.0.0',
      }),
    (err: unknown) => err instanceof CliError && err.code === 'IMAGE_VERSION_MISMATCH',
  );
});

test('packRelease rejects a merged/bootloader image without an app descriptor', () => {
  const dir = tmpDir();
  const imagePath = path.join(dir, 'merged.bin');
  fs.writeFileSync(imagePath, buildSyntheticAppImage({ chipId: CHIP_ID_ESP32C3, version: '1.0.0', withDescriptor: false }));
  assert.throws(
    () =>
      packRelease(imagePath, {
        releaseId: 'rel-x',
        version: '1.0.0',
        chip: 'esp32c3',
        boardId: 'revc-v1',
        partitionLayout: 'legacy-c3-4m-v1',
        configSchemaMin: 1,
        configSchemaMax: 1,
        minBootstrapVersion: '0.0.0',
      }),
    (err: unknown) => err instanceof CliError && err.code === 'IMAGE_NOT_APPLICATION',
  );
});

test('packRelease rejects a non-ESP file and an unknown layout via the shared contract', () => {
  const dir = tmpDir();
  const junkPath = path.join(dir, 'junk.bin');
  fs.writeFileSync(junkPath, Buffer.alloc(600, 0x41));
  const target = {
    releaseId: 'rel-x',
    version: '1.0.0',
    chip: 'esp32c3',
    boardId: 'revc-v1',
    partitionLayout: 'legacy-c3-4m-v1',
    configSchemaMin: 1,
    configSchemaMax: 1,
    minBootstrapVersion: '0.0.0',
  };
  assert.throws(
    () => packRelease(junkPath, target),
    (err: unknown) => err instanceof CliError && err.code === 'IMAGE_MAGIC_INVALID',
  );

  const imagePath = path.join(dir, 'app.bin');
  fs.writeFileSync(imagePath, buildSyntheticAppImage({ chipId: CHIP_ID_ESP32C3, version: '1.0.0' }));
  assert.throws(
    () => packRelease(imagePath, { ...target, partitionLayout: 'revc-4m-v2' }),
    (err: unknown) => err instanceof CliError && err.code === 'MANIFEST_CONTRACT_INVALID' && err.message.includes('partition_layout'),
  );
  assert.throws(
    () => packRelease(imagePath, { ...target, releaseId: 'Bad_Id' }),
    (err: unknown) => err instanceof CliError && err.code === 'MANIFEST_CONTRACT_INVALID' && err.message.includes('release_id'),
  );
});

test('image without hash_appended flag is refused', () => {
  const buf = buildSyntheticAppImage({ chipId: CHIP_ID_ESP32C3, version: '1.0.0', hashAppended: false });
  assert.throws(
    () => validateAppImageForTarget(buf, { chip: 'esp32c3', version: '1.0.0' }),
    (err: unknown) => err instanceof CliError && err.code === 'IMAGE_HASH_MISSING',
  );
});

test('parseEspAppImageHeader reports short buffers', () => {
  assert.throws(() => parseEspAppImageHeader(Buffer.alloc(10)), (err: unknown) => err instanceof CliError && err.code === 'IMAGE_TOO_SHORT');
});
