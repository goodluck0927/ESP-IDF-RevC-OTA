/**
 * Release import pipeline tests: validation, idempotence, conflicts,
 * slot capacity, multipart error handling. Fixtures are synthetic images
 * built from a real captured C3 header (not genuine firmware).
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { Readable } from 'node:stream';
import {
  buildTestServer,
  importRelease as importViaHttp,
  activateReleaseRequest,
  activationBody,
  makeImage,
  buildManifest,
  makeTempDir,
  serviceHeaders,
  deviceHeaders,
  DEVICES,
  buildMultipartBody,
  releaseParts,
  sha256Hex,
} from './helpers.ts';
import { PARTITION_SLOT_BYTES, MAX_MANIFEST_BYTES } from '../src/releases.ts';
import { STAGING_DIR_NAME, resolveArtifactPath, saveStagedFileFromStream } from '../src/artifacts.ts';
import { OtaError } from '../src/errors.ts';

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
    // Shared contract rejects the oversized files[0].size at parse time
    // (file_too_large); the server keeps the 422 IMAGE_INVALID class per
    // the v2 alignment ruling, now with the contract error envelope.
    const body = res.json() as { error: { code: string; message: string; details: { contract_code: string; field: string } } };
    assert.equal(body.error.code, 'IMAGE_INVALID');
    assert.equal(body.error.details.contract_code, 'file_too_large');
    assert.equal(body.error.details.field, 'files[0].size');
    assert.match(body.error.message, /exceeding the application slot capacity/);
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
    // The file part streamed fully before the extra field failed: no staged temp may remain.
    assert.equal(fs.readdirSync(path.join(ctx.artifactDir, STAGING_DIR_NAME)).length, 0);
  } finally {
    await ctx.close();
  }
});

test('upload failure after the file part streamed leaves no staged temp file', async () => {
  // Regression: the file part streams fully into staging before the
  // malformed field is parsed; the failure must clean the staging file.
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const { payload, headers } = buildMultipartBody([
      { name: 'file', value: image, filename: 'app.bin' },
      { name: 'wrong', value: 'nope' },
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
    assert.match(body.error.message, /unexpected multipart field "wrong"/);
    assert.equal(fs.readdirSync(path.join(ctx.artifactDir, STAGING_DIR_NAME)).length, 0);
  } finally {
    await ctx.close();
  }
});

test('invalid manifest after upload streams leaves no staged temp file', async () => {
  // Regression: the import rejects the manifest after the upload fully
  // staged; the route-level cleanup must drop the temp file without
  // masking the 422.
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const { payload, headers } = buildMultipartBody([
      { name: 'file', value: image, filename: 'app.bin' },
      { name: 'manifest', value: 'not-json{' },
    ]);
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/internal/v1/ota/releases',
      headers: { ...serviceHeaders(ctx.serviceToken), ...headers, 'content-length': String(payload.length) },
      payload,
    });
    assert.equal(res.statusCode, 422);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'MANIFEST_INVALID');
    assert.equal(fs.readdirSync(path.join(ctx.artifactDir, STAGING_DIR_NAME)).length, 0);
    assert.equal(fs.existsSync(path.join(ctx.artifactDir, 'c3-app-0.1.1')), false);
  } finally {
    await ctx.close();
  }
});

test('release_id conflict drops the staged temp and keeps the stored release', async () => {
  // Regression: the content conflict is detected at the move step, after
  // the upload fully staged; the staged temp must be dropped while the
  // already-stored artifact stays untouched.
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1' });
    assert.equal((await importViaHttp(ctx.app, manifest, image, ctx.serviceToken)).statusCode, 201);

    const other = makeImage(4608, { version: '0.1.1' });
    const conflictManifest = buildManifest(other, { release_id: 'c3-app-0.1.1' });
    const res = await importViaHttp(ctx.app, conflictManifest, other, ctx.serviceToken);
    assert.equal(res.statusCode, 409);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'RELEASE_CONFLICT');
    assert.equal(fs.readdirSync(path.join(ctx.artifactDir, STAGING_DIR_NAME)).length, 0);
    const stored = fs.readFileSync(path.join(ctx.artifactDir, 'c3-app-0.1.1', 'app.bin'));
    assert.ok(stored.equals(image));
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

test('conflicting re-import of a release whose stored artifact was lost plants no foreign bytes', async () => {
  // Regression: when the stored artifact file disappears externally and a
  // conflicting payload is re-imported under the same release_id, the move
  // succeeds (destination is missing) before the DB rejects with 409; the
  // catch-block cleanup must undo that move so the surviving release row
  // never ends up serving conflicting bytes under its own sha256 header.
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1' });
    assert.equal((await importViaHttp(ctx.app, manifest, image, ctx.serviceToken)).statusCode, 201);

    // Simulate external loss of the stored artifact (backup-restore gap).
    fs.rmSync(path.join(ctx.artifactDir, 'c3-app-0.1.1', 'app.bin'), { force: true });

    const other = makeImage(4608, { version: '0.1.1' });
    const conflictManifest = buildManifest(other, { release_id: 'c3-app-0.1.1' });
    const res = await importViaHttp(ctx.app, conflictManifest, other, ctx.serviceToken);
    assert.equal(res.statusCode, 409);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'RELEASE_CONFLICT');

    // No foreign bytes may remain under the release id; staging stays clean.
    assert.deepEqual(fs.readdirSync(path.join(ctx.artifactDir, 'c3-app-0.1.1')), []);
    assert.equal(fs.readdirSync(path.join(ctx.artifactDir, STAGING_DIR_NAME)).length, 0);

    // The surviving row still holds the original content identity...
    const row = ctx.app.ota.db
      .prepare('SELECT sha256, size FROM ota_releases WHERE release_id = ?')
      .get('c3-app-0.1.1') as { sha256: string; size: number };
    assert.equal(row.sha256, sha256Hex(image));
    assert.equal(row.size, image.length);

    // ...and a download surfaces the loss honestly instead of serving the
    // conflicting bytes under the row's integrity headers.
    const act = await activateReleaseRequest(ctx.app, 'c3-app-0.1.1', activationBody({ expected_active_version: null }), ctx.serviceToken);
    assert.equal(act.statusCode, 200);
    const device = DEVICES[0] as NonNullable<typeof DEVICES[0]>;
    const dl = await ctx.app.inject({
      method: 'GET',
      url: '/device/v1/ota/files/c3-app-0.1.1/app.bin',
      headers: deviceHeaders(device.token),
    });
    assert.equal(dl.statusCode, 500);
    assert.equal((dl.json() as { error: { code: string } }).error.code, 'ARTIFACT_MISSING');
  } finally {
    await ctx.close();
  }
});

test('client TCP disconnect mid-upload leaves no staging leak, no release, and the server keeps serving', { timeout: 30000 }, async (t) => {
  // Regression: a client that dies mid-body aborts the streaming staging
  // write. The staged temp must be reclaimed (fd fully closed before the
  // unlink on Windows), no release directory or DB row may appear, and the
  // server must keep completing normal requests afterwards. The test is
  // fully bounded: listen timeout, abort deadline, and reclaim deadline all
  // have hard limits, and resources are released via t.after.
  const ctx = await buildTestServer();
  t.after(() => ctx.close());

  // inject() cannot simulate a raw TCP abort, so listen on a real loopback
  // socket and cut the connection mid-body like a crashed client would.
  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = ctx.app.server.address();
  assert.ok(addr !== null && typeof addr === 'object');
  const port = addr.port;

  const image = makeImage(64 * 1024, { version: '0.1.1' });
  const manifest = buildManifest(image, { release_id: 'c3-app-abort' });
  const full = buildMultipartBody(releaseParts(manifest, image));
  const truncated = full.payload.subarray(0, Math.floor(full.payload.length / 3));

  // Write the body prefix, then wait (bounded) until the server provably
  // staged those bytes into a .part file, so the abort hits a mid-streaming
  // write instead of dying before staging began. The socket lives in a
  // container so the finally below can always release it.
  const conn: { socket: net.Socket | null } = { socket: null };
  // Once the prefix write has resolved the connect promise, fail()'s
  // rejection is inert (the promise is settled), so any socket error that
  // arrives later must be *recorded* and asserted after the abort/cleanup
  // sequence instead of being silently swallowed here.
  const unexpectedSocketErrors: Error[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1');
      conn.socket = socket;
      const fail = (err: Error) => {
        socket.destroy();
        reject(err);
      };
      let prefixOut = false;
      socket.setTimeout(10_000);
      socket.on('timeout', () => fail(new Error('timed out writing the truncated upload')));
      socket.on('error', (err) => {
        // The reset our own destroy() triggers is expected once the prefix is
        // out; any other socket error is recorded. Before the prefix resolves
        // the promise it also fails the test immediately; after resolve() the
        // recorded error is asserted at the end of the abort scenario.
        const code = (err as NodeJS.ErrnoException).code;
        if (prefixOut && (code === 'ECONNRESET' || code === 'EPIPE')) return;
        unexpectedSocketErrors.push(err);
        if (!prefixOut) fail(err);
      });
      socket.on('connect', () => {
        const head = [
          'POST /internal/v1/ota/releases HTTP/1.1',
          `host: 127.0.0.1:${port}`,
          `x-service-token: ${ctx.serviceToken}`,
          ...Object.entries(full.headers).map(([key, value]) => `${key}: ${value}`),
          `content-length: ${full.payload.length}`,
          'connection: close',
        ];
        socket.write(head.join('\r\n') + '\r\n\r\n');
        socket.write(truncated, () => {
          prefixOut = true;
          resolve();
        });
      });
    });

    // Bounded wait until a staging .part file exists with actual bytes in it.
    const stagingDir = path.join(ctx.artifactDir, STAGING_DIR_NAME);
    const stagedDeadline = Date.now() + 10_000;
    let stagedBytes = 0;
    while (Date.now() < stagedDeadline) {
      const entries = fs.existsSync(stagingDir) ? fs.readdirSync(stagingDir) : [];
      const part = entries.find((entry) => entry.endsWith('.part'));
      if (part !== undefined) {
        try {
          stagedBytes = fs.statSync(path.join(stagingDir, part)).size;
        } catch {
          stagedBytes = 0; // reclaimed mid-probe; keep waiting for a live one
        }
        if (stagedBytes > 0) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(
      stagedBytes > 0,
      'the truncated prefix never reached a staging .part file; the abort would not prove mid-write cleanup',
    );
  } finally {
    // Cut the connection the way a crashed uploader would; always released.
    conn.socket?.destroy();
  }

  // The staged temp must be reclaimed within a bounded deadline.
  const stagingDir = path.join(ctx.artifactDir, STAGING_DIR_NAME);
  const deadline = Date.now() + 15_000;
  let leftovers: string[] = [];
  while (Date.now() < deadline) {
    leftovers = fs.existsSync(stagingDir) ? fs.readdirSync(stagingDir) : [];
    if (leftovers.length === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(leftovers, [], `staging leaked after the client abort: ${leftovers.join(', ')}`);

  // Any socket error other than the expected post-destroy ECONNRESET/EPIPE
  // must fail the test here (the error handler can no longer reject the
  // already-resolved connect promise).
  assert.deepEqual(
    unexpectedSocketErrors.map((err) => `${(err as NodeJS.ErrnoException).code ?? 'NO_CODE'}: ${err.message}`),
    [],
    `unexpected socket errors during the abort scenario: ${unexpectedSocketErrors.map((err) => err.message).join('; ')}`,
  );

  // No release directory and no DB row may exist for the aborted upload.
  assert.equal(fs.existsSync(path.join(ctx.artifactDir, 'c3-app-abort')), false);
  const row = ctx.app.ota.db.prepare('SELECT release_id FROM ota_releases WHERE release_id = ?').get('c3-app-abort');
  assert.equal(row, undefined);

  // The server must still complete a normal import after the abort.
  const next = makeImage(4096, { version: '0.1.2' });
  const nextManifest = buildManifest(next, { release_id: 'c3-app-0.1.2', version: '0.1.2' });
  const res = await importViaHttp(ctx.app, nextManifest, next, ctx.serviceToken);
  assert.equal(res.statusCode, 201);
});

/** Junctions need no privileges on Windows; directory symlinks may (EPERM). */
function probeDirSymlinkSupport(): { skip: false } | { skip: string } {
  const dir = makeTempDir('revc-symlink-probe-');
  const target = makeTempDir('revc-symlink-probe-target-');
  const link = path.join(dir, 'link');
  try {
    fs.symlinkSync(target, link, 'dir');
    return { skip: false };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES') {
      return { skip: `directory symlink creation requires elevated privileges (${code}); junction coverage still runs` };
    }
    throw err;
  } finally {
    fs.rmSync(link, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(target, { recursive: true, force: true });
  }
}
const dirSymlinkProbe = probeDirSymlinkSupport();

test('a failed staging fsync cleans the .part file and preserves the original error', async (t) => {
  // Regression (review finding A): the staging fsync ran outside the
  // try/catch, so an EIO rejected the upload while leaving a .part behind
  // that no caller (which never sees a StagedFile) could clean up.
  const dir = makeTempDir('revc-fsync-fail-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const stagingPath = path.join(dir, 'upload.part');
  const eio = Object.assign(new Error('EIO: injected fsync failure'), { code: 'EIO' });
  t.mock.method(fs, 'fsyncSync', () => {
    throw eio;
  });
  const payload = Buffer.from('0123456789abcdef');
  await assert.rejects(
    saveStagedFileFromStream(Readable.from([payload]), stagingPath),
    (err: NodeJS.ErrnoException) => err.code === 'EIO' && /injected fsync failure/.test(err.message),
  );
  assert.equal(fs.existsSync(stagingPath), false, 'a failed fsync must not leak the staged .part file');
});

test('an fsync failure during upload answers 500 and leaves no staging file, directory, or row', async (t) => {
  const ctx = await buildTestServer();
  t.after(() => ctx.close());
  const eio = Object.assign(new Error('EIO: injected fsync failure'), { code: 'EIO' });
  let fsyncCalls = 0;
  const realFsyncSync = fs.fsyncSync.bind(fs);
  t.mock.method(fs, 'fsyncSync', (...args: Parameters<typeof fs.fsyncSync>) => {
    fsyncCalls += 1;
    if (fsyncCalls === 1) throw eio;
    return realFsyncSync(...args);
  });
  const image = makeImage(4096, { version: '0.1.1' });
  const manifest = buildManifest(image, { release_id: 'c3-app-fsync' });
  const res = await importViaHttp(ctx.app, manifest, image, ctx.serviceToken);
  assert.ok(fsyncCalls >= 1, 'the import path never reached the injected staging fsync');
  assert.equal(res.statusCode, 500);
  assert.equal((res.json() as { error: { code: string } }).error.code, 'INTERNAL');
  const stagingDir = path.join(ctx.artifactDir, STAGING_DIR_NAME);
  const leftovers = fs.existsSync(stagingDir) ? fs.readdirSync(stagingDir) : [];
  assert.deepEqual(leftovers, [], `fsync failure leaked staging: ${leftovers.join(', ')}`);
  assert.equal(fs.existsSync(path.join(ctx.artifactDir, 'c3-app-fsync')), false);
  const row = ctx.app.ota.db.prepare('SELECT release_id FROM ota_releases WHERE release_id = ?').get('c3-app-fsync');
  assert.equal(row, undefined);
});

/** Shared body for the link matrix: junction (never skipped) + dir symlink (when permitted). */
async function assertDownloadRejectsLinkedReleaseDir(linkType: 'junction' | 'dir'): Promise<void> {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1' });
    assert.equal((await importViaHttp(ctx.app, manifest, image, ctx.serviceToken)).statusCode, 201);

    // Replace the release directory with a link to a directory outside the
    // artifact root: the lexical path stays inside while the real file lives
    // outside, which only a real-path containment check can see.
    const releaseDir = path.join(ctx.artifactDir, 'c3-app-0.1.1');
    const outsideDir = makeTempDir(`revc-link-target-${linkType}-`);
    try {
      fs.copyFileSync(path.join(releaseDir, 'app.bin'), path.join(outsideDir, 'app.bin'));
      fs.rmSync(releaseDir, { recursive: true, force: true });
      fs.symlinkSync(outsideDir, releaseDir, linkType);
      try {
        // Unit level: the resolver must refuse the linked release directory.
        assert.throws(
          () => resolveArtifactPath(ctx.artifactDir, 'c3-app-0.1.1', 'app.bin'),
          (err: unknown) => err instanceof OtaError && err.statusCode === 400 && err.code === 'FILE_NOT_ALLOWED',
        );
        // HTTP level: the device download must fail closed the same way.
        const device = DEVICES[0] as NonNullable<typeof DEVICES[0]>;
        const dl = await ctx.app.inject({
          method: 'GET',
          url: '/device/v1/ota/files/c3-app-0.1.1/app.bin',
          headers: deviceHeaders(device.token),
        });
        assert.equal(dl.statusCode, 400);
        assert.equal((dl.json() as { error: { code: string } }).error.code, 'FILE_NOT_ALLOWED');
      } finally {
        // Remove the link itself (rmSync unlinks links, never the target).
        fs.rmSync(releaseDir, { recursive: true, force: true, maxRetries: 5 });
      }
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5 });
    }
  } finally {
    await ctx.close();
  }
}

test('download rejects a release directory that is a junction pointing outside storage', async () => {
  // Junction creation needs no privileges on Windows, so this never skips;
  // on POSIX the 'junction' type is ignored and the plain symlink is covered.
  await assertDownloadRejectsLinkedReleaseDir('junction');
});

test('download rejects a release directory junction pointing at a sibling release inside storage', async () => {
  // Regression (review finding: sibling.accepted=true / readForeignBytes=true).
  // A junction whose target lies *inside* the root passes real-path
  // containment, so release A re-pointed at sibling release B would serve
  // B's bytes while the DB integrity headers still describe A. Only a
  // per-segment link refusal on the release directory chain closes this.
  const ctx = await buildTestServer();
  try {
    const wanted = makeImage(4096, { version: '0.1.1' });
    const wantedManifest = buildManifest(wanted, { release_id: 'c3-app-wanted' });
    assert.equal((await importViaHttp(ctx.app, wantedManifest, wanted, ctx.serviceToken)).statusCode, 201);
    const sibling = makeImage(8192, { version: '0.1.2' });
    const siblingManifest = buildManifest(sibling, { release_id: 'c3-app-sibling', version: '0.1.2' });
    assert.equal((await importViaHttp(ctx.app, siblingManifest, sibling, ctx.serviceToken)).statusCode, 201);

    const releaseDir = path.join(ctx.artifactDir, 'c3-app-wanted');
    fs.rmSync(releaseDir, { recursive: true, force: true });
    fs.symlinkSync(path.join(ctx.artifactDir, 'c3-app-sibling'), releaseDir, 'junction');
    try {
      // Unit level: the resolver must refuse the sibling junction even though
      // it resolves inside the root.
      assert.throws(
        () => resolveArtifactPath(ctx.artifactDir, 'c3-app-wanted', 'app.bin'),
        (err: unknown) => err instanceof OtaError && err.statusCode === 400 && err.code === 'FILE_NOT_ALLOWED',
      );
      // HTTP level: the device download must fail closed, never leak bytes
      // that belong to the sibling release.
      const device = DEVICES[0] as NonNullable<typeof DEVICES[0]>;
      const dl = await ctx.app.inject({
        method: 'GET',
        url: '/device/v1/ota/files/c3-app-wanted/app.bin',
        headers: deviceHeaders(device.token),
      });
      assert.equal(dl.statusCode, 400);
      assert.equal((dl.json() as { error: { code: string } }).error.code, 'FILE_NOT_ALLOWED');
    } finally {
      // Remove the junction itself (rmSync unlinks links, never the target).
      fs.rmSync(releaseDir, { recursive: true, force: true, maxRetries: 5 });
    }
  } finally {
    await ctx.close();
  }
});

test('download rejects a release directory that is a directory symlink pointing outside storage', { skip: dirSymlinkProbe.skip }, async () => {
  await assertDownloadRejectsLinkedReleaseDir('dir');
});
