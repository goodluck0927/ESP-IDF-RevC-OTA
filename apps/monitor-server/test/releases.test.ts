/**
 * Release import pipeline tests: validation, idempotence, conflicts,
 * slot capacity, multipart error handling. Fixtures are synthetic images
 * built from a real captured C3 header (not genuine firmware).
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  buildTestServer,
  importRelease as importViaHttp,
  makeImage,
  buildManifest,
  serviceHeaders,
  buildMultipartBody,
  releaseParts,
  sha256Hex,
} from './helpers.ts';
import { PARTITION_SLOT_BYTES, MAX_MANIFEST_BYTES } from '../src/releases.ts';

test('import stores an immutable release and returns 201', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1' });
    const res = await importViaHttp(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 201);
    const body = res.json() as { data: { release_id: string; stored: boolean; state: string; sha256: string; size: number } };
    assert.equal(body.data.release_id, 'c3-app-0.1.1');
    assert.equal(body.data.stored, true);
    assert.equal(body.data.state, 'ready');
    assert.equal(body.data.sha256, sha256Hex(image));
    assert.equal(body.data.size, image.length);
    const stored = fs.readFileSync(path.join(ctx.artifactDir, 'c3-app-0.1.1', 'app.bin'));
    assert.ok(stored.equals(image));
  } finally {
    await ctx.close();
  }
});

test('re-importing identical content is idempotent (200, stored=false)', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1' });
    const first = await importViaHttp(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(first.statusCode, 201);
    const second = await importViaHttp(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(second.statusCode, 200);
    const body = second.json() as { data: { stored: boolean; release_id: string } };
    assert.equal(body.data.stored, false);
    assert.equal(body.data.release_id, 'c3-app-0.1.1');
  } finally {
    await ctx.close();
  }
});

test('same release_id with different content is a 409 conflict', async () => {
  const ctx = await buildTestServer();
  try {
    const image1 = makeImage(4096, { version: '0.1.1' });
    const image2 = makeImage(8192, { version: '0.1.1' });
    const manifest1 = buildManifest(image1, { release_id: 'c3-app-0.1.1' });
    const manifest2 = buildManifest(image2, { release_id: 'c3-app-0.1.1' });
    assert.equal((await importViaHttp(ctx.app, manifest1, image1, ctx.serviceToken)).statusCode, 201);
    const res = await importViaHttp(ctx.app, manifest2, image2, ctx.serviceToken);
    assert.equal(res.statusCode, 409);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'RELEASE_CONFLICT');
  } finally {
    await ctx.close();
  }
});

test('another release already owning the target+type+version tuple is a 409', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const first = buildManifest(image, { release_id: 'c3-app-0.1.1' });
    assert.equal((await importViaHttp(ctx.app, first, image, ctx.serviceToken)).statusCode, 201);
    const second = buildManifest(image, { release_id: 'c3-app-0.1.1-copy' });
    const res = await importViaHttp(ctx.app, second, image, ctx.serviceToken);
    assert.equal(res.statusCode, 409);
    const body = res.json() as { error: { code: string; details: { conflicting_release_id: string } } };
    assert.equal(body.error.code, 'RELEASE_CONFLICT');
    assert.equal(body.error.details.conflicting_release_id, 'c3-app-0.1.1');
  } finally {
    await ctx.close();
  }
});

test('sha256 mismatch between manifest and bytes is rejected 422', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const wrong = makeImage(4097, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1', sha256: sha256Hex(wrong) });
    const res = await importViaHttp(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 422);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'IMAGE_INVALID');
  } finally {
    await ctx.close();
  }
});

test('size mismatch between manifest and bytes is rejected 422', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1', size: image.length + 1 });
    const res = await importViaHttp(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 422);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'IMAGE_INVALID');
  } finally {
    await ctx.close();
  }
});

test('image whose descriptor version differs from manifest version is rejected 422', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '9.9.9' });
    const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1', version: '0.1.1' });
    const res = await importViaHttp(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 422);
    const body = res.json() as {
      error: { code: string; details: { app_descriptor_version?: string; manifest_version?: string } };
    };
    assert.equal(body.error.code, 'IMAGE_INVALID');
    assert.equal(body.error.details.manifest_version, '0.1.1');
    assert.equal(body.error.details.app_descriptor_version, '9.9.9');
  } finally {
    await ctx.close();
  }
});

test('image built for a different chip than the manifest is rejected 422', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1', chipId: 0x0009 }); // esp32s3 bytes
    const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1' }); // claims esp32c3
    const res = await importViaHttp(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 422);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'IMAGE_INVALID');
  } finally {
    await ctx.close();
  }
});

test('artifact larger than the partition slot capacity is rejected 422', async () => {
  const ctx = await buildTestServer();
  try {
    const slot = PARTITION_SLOT_BYTES['legacy-c3-4m-v1'] as number;
    const size = Math.min(slot + 1024, 3 * 1024 * 1024 - 1024);
    assert.ok(size > slot, 'test requires MAX_ARTIFACT_BYTES above the slot size');
    const image = makeImage(size, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-big' });
    const res = await importViaHttp(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 422);
    const body = res.json() as { error: { code: string; details: { partition_layout: string; slot_bytes: number } } };
    assert.equal(body.error.code, 'IMAGE_INVALID');
    assert.equal(body.error.details.partition_layout, 'legacy-c3-4m-v1');
    assert.equal(body.error.details.slot_bytes, slot);
  } finally {
    await ctx.close();
  }
});

test('failed import leaves no release row and no artifact', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-fail', sha256: 'a'.repeat(64) });
    const res = await importViaHttp(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 422);
    const releaseRow = ctx.app.ota.db
      .prepare('SELECT * FROM ota_releases WHERE release_id = ?')
      .get('c3-app-fail');
    assert.equal(releaseRow, undefined);
    assert.equal(fs.existsSync(path.join(ctx.artifactDir, 'c3-app-fail')), false);
  } finally {
    await ctx.close();
  }
});

test('profile_bundle manifests are explicitly rejected 422', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-profile-0.1.1' });
    (manifest as Record<string, unknown>)['artifact_type'] = 'profile_bundle';
    const res = await importViaHttp(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 422);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'UNSUPPORTED_ARTIFACT_TYPE');
  } finally {
    await ctx.close();
  }
});

test('manifest with an unknown field is rejected 422', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1', extra: { surprise: true } });
    const res = await importViaHttp(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 422);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'MANIFEST_INVALID');
  } finally {
    await ctx.close();
  }
});

test('manifest files url must be the canonical same-origin url', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, {
      release_id: 'c3-app-0.1.1',
      filesUrl: 'https://evil.example.com/app.bin',
    });
    const res = await importViaHttp(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 422);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'MANIFEST_INVALID');
  } finally {
    await ctx.close();
  }
});

test('non-multipart and incomplete multipart bodies are rejected 400', async () => {
  const ctx = await buildTestServer();
  try {
    const jsonRes = await ctx.app.inject({
      method: 'POST',
      url: '/internal/v1/ota/releases',
      headers: { ...serviceHeaders(ctx.serviceToken), 'content-type': 'application/json' },
      payload: '{}',
    });
    assert.equal(jsonRes.statusCode, 400);
    assert.equal((jsonRes.json() as { error: { code: string } }).error.code, 'MULTIPART_INVALID');

    const { payload, headers } = buildMultipartBody([
      { name: 'manifest', value: '{}' },
    ]);
    const missingFile = await ctx.app.inject({
      method: 'POST',
      url: '/internal/v1/ota/releases',
      headers: { ...serviceHeaders(ctx.serviceToken), ...headers, 'content-length': String(payload.length) },
      payload,
    });
    assert.equal(missingFile.statusCode, 400);
    assert.equal((missingFile.json() as { error: { code: string } }).error.code, 'MULTIPART_INVALID');
  } finally {
    await ctx.close();
  }
});

test('unexpected multipart fields are rejected 400', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1' });
    const { payload, headers } = buildMultipartBody([
      ...releaseParts(manifest, image),
      { name: 'extra', value: 'nope' },
    ]);
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/internal/v1/ota/releases',
      headers: { ...serviceHeaders(ctx.serviceToken), ...headers, 'content-length': String(payload.length) },
      payload,
    });
    assert.equal(res.statusCode, 400);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'MULTIPART_INVALID');
  } finally {
    await ctx.close();
  }
});

test('oversized uploads are rejected 413', async () => {
  const ctx = await buildTestServer();
  try {
    const size = 3 * 1024 * 1024 + 1024;
    const image = makeImage(size, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-huge' });
    const res = await importViaHttp(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 413);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'PAYLOAD_TOO_LARGE');
  } finally {
    await ctx.close();
  }
});

test('oversized manifest field is rejected 413 with the manifest limit', async () => {
  const ctx = await buildTestServer();
  try {
    const oversized = JSON.stringify({ pad: 'x'.repeat(MAX_MANIFEST_BYTES + 1024) });
    const { payload, headers } = buildMultipartBody([{ name: 'manifest', value: oversized }]);
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/internal/v1/ota/releases',
      headers: { ...serviceHeaders(ctx.serviceToken), ...headers, 'content-length': String(payload.length) },
      payload,
    });
    assert.equal(res.statusCode, 413);
    const body = res.json() as { error: { code: string; details: { manifest_limit_bytes: number } } };
    assert.equal(body.error.code, 'PAYLOAD_TOO_LARGE');
    assert.equal(body.error.details.manifest_limit_bytes, MAX_MANIFEST_BYTES);
  } finally {
    await ctx.close();
  }
});

test('non-text manifest field is rejected 400', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1' });
    const { payload, headers } = buildMultipartBody([
      { name: 'manifest', value: JSON.stringify(manifest), contentType: 'application/json' },
    ]);
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/internal/v1/ota/releases',
      headers: { ...serviceHeaders(ctx.serviceToken), ...headers, 'content-length': String(payload.length) },
      payload,
    });
    assert.equal(res.statusCode, 400);
    const body = res.json() as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'MULTIPART_INVALID');
    assert.match(body.error.message, /must be text/);
  } finally {
    await ctx.close();
  }
});

test('artifact storage keeps releases immutable: directory listing stays exact', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1' });
    assert.equal((await importViaHttp(ctx.app, manifest, image, ctx.serviceToken)).statusCode, 201);
    const entries = fs.readdirSync(path.join(ctx.artifactDir, 'c3-app-0.1.1'));
    assert.deepEqual(entries.sort(), ['app.bin']);
    // staging area stays empty after successful imports
    const staging = fs.readdirSync(path.join(ctx.artifactDir, '.staging'));
    assert.equal(staging.length, 0);
  } finally {
    await ctx.close();
  }
});
