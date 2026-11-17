/**
 * Shared test helpers. Fixtures are synthetic images: a real ESP32-C3 app
 * image header captured from the reference build (magic/chip_id/app
 * descriptor/idf version) with a modified version field and deterministic
 * filler bytes. They are NOT genuine ESP-IDF firmware images and the tests
 * document them accordingly.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOtaServer } from '../src/app.ts';
import type { CreateOtaServerOptions } from '../src/app.ts';
import type { OtaServerDevice } from '../src/auth.ts';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

export const SERVICE_TOKEN = 'test-service-token-0123456789abcdef';

export const DEVICES: OtaServerDevice[] = [
  {
    device_id: 'revc-dev-1',
    token: 'test-device-token-0123456789abcdef',
    chip: 'esp32c3',
    board_id: 'revc-v1',
    partition_layout: 'legacy-c3-4m-v1',
  },
  {
    device_id: 'revc-dev-2',
    token: 'test-device-token-2-0123456789abcdef',
    chip: 'esp32c3',
    board_id: 'revc-v1',
    partition_layout: 'legacy-c3-4m-v1',
  },
  {
    device_id: 'revc-dev-3',
    token: 'test-device-token-3-0123456789abcdef',
    chip: 'esp32c3',
    board_id: 'revc-v1',
    partition_layout: 'revc-4m-v1',
  },
];

export interface TestContext {
  app: FastifyInstance;
  dbPath: string;
  artifactDir: string;
  serviceToken: string;
  close: () => Promise<void>;
}

export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function buildTestServer(overrides?: {
  devices?: OtaServerDevice[];
  serviceToken?: string;
  serverOptions?: CreateOtaServerOptions['serverOptions'];
}): Promise<TestContext> {
  const root = makeTempDir('revc-ota-test-');
  const dbPath = path.join(root, 'ota.sqlite3');
  const artifactDir = path.join(root, 'artifacts');
  const serviceToken = overrides?.serviceToken ?? SERVICE_TOKEN;
  const devices = overrides?.devices ?? DEVICES;
  const app = await createOtaServer({ dbPath, artifactDir, serviceToken, devices, serverOptions: overrides?.serverOptions });
  return {
    app,
    dbPath,
    artifactDir,
    serviceToken,
    close: async () => {
      await app.close();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

export function serviceHeaders(token: string): Record<string, string> {
  return { 'x-service-token': token };
}

export function deviceHeaders(token: string): Record<string, string> {
  return { 'x-device-token': token };
}

/** Real first 256 bytes of the reference esp32c3_ota.bin build (header + app descriptor). */
const REAL_C3_HEADER_B64 =
  '6QYCL+4FOEDuAAAABQADAwDHAAAAAAABIAAMPBgFAgAyVM2rAAAAAAAAAAAAAAAAMS4wLjAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABlc3AzMmMzX290YQAAAAAAAAAAAAAAAAAAAAAAAAAAADExOjE2OjEwAAAAAAAAAABOb3YgMTUgMjAyNgAAAAAAdjYuMQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAdV3WMp5IiyW2fOYNrtcRjH9Z1gLCVFel1Ea/evGPJdgAAxwAQAwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==';

const REAL_C3_HEADER = Buffer.from(REAL_C3_HEADER_B64, 'base64');
if (REAL_C3_HEADER.length !== 256) {
  throw new Error(`real C3 header fixture must be 256 bytes, got ${REAL_C3_HEADER.length}`);
}

export interface ImageOverrides {
  version?: string;
  chipId?: number;
}

/**
 * Build a synthetic application image: real captured C3 header with an
 * optionally patched version field (app descriptor offset 48..79) and
 * deterministic filler. Not a bootable ESP-IDF image.
 */
export function makeImage(size: number, overrides: ImageOverrides = {}): Buffer {
  if (size < 256) {
    throw new Error('image must be at least 256 bytes');
  }
  const image = Buffer.alloc(size);
  REAL_C3_HEADER.copy(image, 0);
  if (overrides.version !== undefined) {
    image.fill(0, 48, 80);
    image.write(overrides.version, 48, 'latin1');
  }
  if (overrides.chipId !== undefined) {
    image.writeUInt16LE(overrides.chipId, 12);
  }
  for (let i = 256; i < size; i++) {
    image[i] = (i * 7 + 11) & 0xff;
  }
  return image;
}

export function sha256Hex(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

export interface ManifestOverrides {
  release_id?: string;
  version?: string;
  chip?: string;
  board_id?: string;
  partition_layout?: string;
  config_schema_min?: number;
  config_schema_max?: number;
  min_bootstrap_version?: string;
  size?: number;
  sha256?: string;
  extra?: Record<string, unknown>;
  filesUrl?: string;
  filePath?: string;
}

export function buildManifest(image: Buffer, overrides: ManifestOverrides = {}): Record<string, unknown> {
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
    config_schema_min: overrides.config_schema_min ?? 1,
    config_schema_max: overrides.config_schema_max ?? 1,
    min_bootstrap_version: overrides.min_bootstrap_version ?? '0.1.0',
    files: [
      {
        path: filePath,
        size: overrides.size ?? image.length,
        sha256: overrides.sha256 ?? sha256Hex(image),
        url: overrides.filesUrl ?? `/device/v1/ota/files/${releaseId}/${filePath}`,
      },
    ],
    ...(overrides.extra ?? {}),
  };
}

export interface MultipartPart {
  name: string;
  value: Buffer | string;
  filename?: string;
  contentType?: string;
}

export function buildMultipartBody(parts: MultipartPart[], boundary = '----revcotatest'): {
  payload: Buffer;
  headers: Record<string, string>;
} {
  const chunks: Buffer[] = [];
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
  const payload = Buffer.concat(chunks);
  return {
    payload,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

export function releaseParts(manifest: Record<string, unknown>, image: Buffer, overrides: Partial<{
  manifestFieldName: string;
  fileFieldName: string;
}> = {}): MultipartPart[] {
  return [
    { name: overrides.manifestFieldName ?? 'manifest', value: JSON.stringify(manifest) },
    { name: overrides.fileFieldName ?? 'file', value: image, filename: 'app.bin' },
  ];
}

export function importRelease(
  app: FastifyInstance,
  manifest: Record<string, unknown>,
  image: Buffer,
  token: string,
): Promise<LightMyRequestResponse> {
  const { payload, headers } = buildMultipartBody(releaseParts(manifest, image));
  return app.inject({
    method: 'POST',
    url: '/internal/v1/ota/releases',
    headers: { ...serviceHeaders(token), ...headers, 'content-length': String(payload.length) },
    payload,
  });
}

export function activateReleaseRequest(
  app: FastifyInstance,
  releaseId: string,
  body: Record<string, unknown>,
  token: string,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url: `/internal/v1/ota/releases/${releaseId}/activate`,
    headers: { ...serviceHeaders(token), 'content-type': 'application/json' },
    payload: JSON.stringify(body),
  });
}

export function activationBody(overrides: {
  activation_id?: string;
  expected_active_version?: string | null;
  chip?: string;
  board_id?: string;
  partition_layout?: string;
} = {}): Record<string, unknown> {
  return {
    activation_id: overrides.activation_id ?? randomUUID(),
    expected_active_version: overrides.expected_active_version ?? null,
    compatibility_target: {
      chip: overrides.chip ?? 'esp32c3',
      board_id: overrides.board_id ?? 'revc-v1',
      partition_layout: overrides.partition_layout ?? 'legacy-c3-4m-v1',
    },
    artifact_type: 'application',
  };
}

export function manifestQuery(
  device: OtaServerDevice,
  overrides: Record<string, string | undefined> = {},
): string {
  const params = new URLSearchParams();
  params.set('device_id', device.device_id);
  params.set('artifact_type', 'application');
  params.set('chip', device.chip);
  params.set('board_id', device.board_id);
  params.set('partition_layout', device.partition_layout);
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    params.set(key, value);
  }
  return `/device/v1/ota/manifest?${params.toString()}`;
}

export function reportBody(device: OtaServerDevice, releaseId: string, version: string, overrides: {
  attempt_id?: string;
  status?: string;
  code?: string | null;
} = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    attempt_id: overrides.attempt_id ?? randomUUID(),
    device_id: device.device_id,
    release_id: releaseId,
    artifact_type: 'application',
    version,
    status: overrides.status ?? 'applied',
    code: overrides.code ?? null,
    detail: null,
    running_slot: 'ota_0',
    target_slot: 'ota_1',
    old_version: '0.1.0',
    boot_id: '0123456789abcdef',
    timestamp_ms: Date.now(),
  };
}
