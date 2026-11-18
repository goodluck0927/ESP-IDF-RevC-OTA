/**
 * Plain-JS fixture builders for the built-dist smoke test. The smoke worker
 * runs under plain Node against dist/*.js, so it cannot import the TypeScript
 * helpers in test/helpers.ts; these builders mirror them (see test/helpers.ts
 * for the canonical definitions). The image is a synthetic ESP32-C3 header
 * captured from the reference build, not a genuine firmware image.
 */
import { createHash } from 'node:crypto';

export const SERVICE_TOKEN = 'test-service-token-0123456789abcdef';

export const DEVICES = [
  {
    device_id: 'revc-dev-1',
    token: 'test-device-token-0123456789abcdef',
    chip: 'esp32c3',
    board_id: 'revc-v1',
    partition_layout: 'legacy-c3-4m-v1',
  },
];

/** Real first 256 bytes of the reference esp32c3_ota.bin build (header + app descriptor). */
const REAL_C3_HEADER_B64 =
  '6QYCL+4FOEDuAAAABQADAwDHAAAAAAABIAAMPBgFAgAyVM2rAAAAAAAAAAAAAAAAMS4wLjAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABlc3AzMmMzX290YQAAAAAAAAAAAAAAAAAAAAAAAAAAADExOjE2OjEwAAAAAAAAAABOb3YgMTUgMjAyNgAAAAAAdjYuMQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAdV3WMp5IiyW2fOYNrtcRjH9Z1gLCVFel1Ea/evGPJdgAAxwAQAwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==';

const REAL_C3_HEADER = Buffer.from(REAL_C3_HEADER_B64, 'base64');
if (REAL_C3_HEADER.length !== 256) {
  throw new Error(`real C3 header fixture must be 256 bytes, got ${REAL_C3_HEADER.length}`);
}

export function makeImage(size, overrides = {}) {
  if (size < 256) throw new Error('image must be at least 256 bytes');
  const image = Buffer.alloc(size);
  REAL_C3_HEADER.copy(image, 0);
  if (overrides.version !== undefined) {
    image.fill(0, 48, 80);
    image.write(overrides.version, 48, 'latin1');
  }
  for (let i = 256; i < size; i++) {
    image[i] = (i * 7 + 11) & 0xff;
  }
  return image;
}

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function buildManifest(image, overrides = {}) {
  const releaseId = overrides.release_id ?? 'c3-app-0.1.1';
  const filePath = overrides.filePath ?? 'app.bin';
  return {
    schema_version: 1,
    release_id: releaseId,
    artifact_type: 'application',
    version: overrides.version ?? '0.1.1',
    chip: overrides.chip ?? 'esp32c3',
    board_id: overrides.board_id ?? 'revc-v1',
    partition_layout: overrides.partition_layout ?? 'legacy-c3-4m-v1',
    config_schema_min: 1,
    config_schema_max: 1,
    min_bootstrap_version: '0.1.0',
    files: [
      {
        path: filePath,
        size: overrides.size ?? image.length,
        sha256: overrides.sha256 ?? sha256Hex(image),
        url: `/device/v1/ota/files/${releaseId}/${filePath}`,
      },
    ],
  };
}

export function buildMultipartBody(parts, boundary = '----revcotatest') {
  const chunks = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if (part.filename !== undefined) {
      const contentType = part.contentType ?? 'application/octet-stream';
      chunks.push(
        Buffer.from(
          `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
        ),
      );
    } else {
      const contentTypeLine = part.contentType !== undefined ? `Content-Type: ${part.contentType}\r\n` : '';
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${part.name}"\r\n${contentTypeLine}\r\n`));
    }
    chunks.push(typeof part.value === 'string' ? Buffer.from(part.value, 'utf8') : part.value);
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

export function releaseParts(manifest, image) {
  return [
    { name: 'manifest', value: JSON.stringify(manifest) },
    { name: 'file', value: image, filename: 'app.bin' },
  ];
}
