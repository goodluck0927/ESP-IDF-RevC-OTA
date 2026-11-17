/**
 * Device API tests (design 搂16.4): manifest polling, per-target token
 * restriction, compatibility gates, artifact download, and the report
 * lifecycle with idempotent append and terminal-result protection.
 */
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  buildTestServer,
  importRelease as importViaHttp,
  activateReleaseRequest,
  activationBody,
  makeImage,
  buildManifest,
  deviceHeaders,
  manifestQuery,
  reportBody,
  sha256Hex,
  type TestContext,
} from './helpers.ts';
import { DEVICES } from './helpers.ts';

const V1 = { id: 'c3-app-0.1.0', version: '0.1.0' };
const V2 = { id: 'c3-app-0.2.0', version: '0.2.0' };

async function seedActiveRelease(ctx: TestContext, version: 'v1' | 'v2'): Promise<void> {
  const spec = version === 'v1' ? V1 : V2;
  const image = makeImage(4096, { version: spec.version });
  const manifest = buildManifest(image, { release_id: spec.id, version: spec.version });
  assert.equal((await importViaHttp(ctx.app, manifest, image, ctx.serviceToken)).statusCode, 201);
  if (version === 'v2') {
    // v2 requires v1 to already be active for the CAS precondition to pass.
    const v1Activation = await activateReleaseRequest(
      ctx.app,
      V1.id,
      activationBody({ expected_active_version: null, partition_layout: 'legacy-c3-4m-v1' }),
      ctx.serviceToken,
    );
    assert.equal(v1Activation.statusCode, 200);
  }
  const active = await activateReleaseRequest(
    ctx.app,
    spec.id,
    activationBody({ expected_active_version: version === 'v1' ? null : V1.version, partition_layout: 'legacy-c3-4m-v1' }),
    ctx.serviceToken,
  );
  assert.equal(active.statusCode, 200);
}

test('manifest returns 204 when no release is active', async () => {
  const ctx = await buildTestServer();
  try {
    const res = await ctx.app.inject({
      method: 'GET',
      url: manifestQuery(DEVICES[0] as NonNullable<typeof DEVICES[0]>),
      headers: deviceHeaders((DEVICES[0] as NonNullable<typeof DEVICES[0]>).token),
    });
    assert.equal(res.statusCode, 204);
    assert.equal(res.body, '');
  } finally {
    await ctx.close();
  }
});

test('manifest returns 204 when the device is already current', async () => {
  const ctx = await buildTestServer();
  try {
    await seedActiveRelease(ctx, 'v1');
    const res = await ctx.app.inject({
      method: 'GET',
      url: manifestQuery(DEVICES[0] as NonNullable<typeof DEVICES[0]>, { current: '0.1.0' }),
      headers: deviceHeaders((DEVICES[0] as NonNullable<typeof DEVICES[0]>).token),
    });
    assert.equal(res.statusCode, 204);
  } finally {
    await ctx.close();
  }
});

test('manifest returns the newer release manifest when an update exists', async () => {
  const ctx = await buildTestServer();
  try {
    await seedActiveRelease(ctx, 'v1');
    const res = await ctx.app.inject({
      method: 'GET',
      url: manifestQuery(DEVICES[0] as NonNullable<typeof DEVICES[0]>, { current: '0.0.9' }),
      headers: deviceHeaders((DEVICES[0] as NonNullable<typeof DEVICES[0]>).token),
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { data: { release_id: string; version: string; files: { path: string; url: string }[] } };
    assert.equal(body.data.release_id, V1.id);
    assert.equal(body.data.version, V1.version);
    assert.equal(body.data.files[0]?.url, `/device/v1/ota/files/${V1.id}/app.bin`);
  } finally {
    await ctx.close();
  }
});

test('device tokens are bound to their registered target (403 cross-target)', async () => {
  const ctx = await buildTestServer();
  try {
    // dev-3 is registered on revc-4m-v1; asking for the legacy layout is a mismatch
    const res = await ctx.app.inject({
      method: 'GET',
      url: manifestQuery(DEVICES[2] as NonNullable<typeof DEVICES[0]>, { partition_layout: 'legacy-c3-4m-v1' }),
      headers: deviceHeaders((DEVICES[2] as NonNullable<typeof DEVICES[0]>).token),
    });
    assert.equal(res.statusCode, 403);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'DEVICE_MISMATCH');
  } finally {
    await ctx.close();
  }
});

test('a device may not query another device_id (403)', async () => {
  const ctx = await buildTestServer();
  try {
    const res = await ctx.app.inject({
      method: 'GET',
      url: manifestQuery(DEVICES[1] as NonNullable<typeof DEVICES[0]>),
      headers: deviceHeaders((DEVICES[0] as NonNullable<typeof DEVICES[0]>).token),
    });
    assert.equal(res.statusCode, 403);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'DEVICE_MISMATCH');
  } finally {
    await ctx.close();
  }
});

test('profile_bundle polling is explicitly rejected 422', async () => {
  const ctx = await buildTestServer();
  try {
    const device = DEVICES[0] as NonNullable<typeof DEVICES[0]>;
    const url = manifestQuery(device, { artifact_type: 'profile_bundle' } as Record<string, string | undefined>);
    const res = await ctx.app.inject({ method: 'GET', url, headers: deviceHeaders(device.token) });
    assert.equal(res.statusCode, 422);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'UNSUPPORTED_ARTIFACT_TYPE');
  } finally {
    await ctx.close();
  }
});

test('config_schema outside the release range is rejected 422 before download', async () => {
  const ctx = await buildTestServer();
  try {
    await seedActiveRelease(ctx, 'v1');
    const device = DEVICES[0] as NonNullable<typeof DEVICES[0]>;
    const res = await ctx.app.inject({
      method: 'GET',
      url: manifestQuery(device, { config_schema: '5' }),
      headers: deviceHeaders(device.token),
    });
    assert.equal(res.statusCode, 422);
    const body = res.json() as { error: { code: string; details: { config_schema_min: number; config_schema_max: number } } };
    assert.equal(body.error.code, 'CONFIG_SCHEMA_INCOMPATIBLE');
    assert.equal(body.error.details.config_schema_min, 1);
    assert.equal(body.error.details.config_schema_max, 1);
  } finally {
    await ctx.close();
  }
});

test('bootstrap_version below the release minimum is rejected 422 before download', async () => {
  const ctx = await buildTestServer();
  try {
    await seedActiveRelease(ctx, 'v1');
    const device = DEVICES[0] as NonNullable<typeof DEVICES[0]>;
    const res = await ctx.app.inject({
      method: 'GET',
      url: manifestQuery(device, { bootstrap_version: '0.0.1' }),
      headers: deviceHeaders(device.token),
    });
    assert.equal(res.statusCode, 422);
    const body = res.json() as { error: { code: string; details: { min_bootstrap_version: string } } };
    assert.equal(body.error.code, 'BOOTSTRAP_INCOMPATIBLE');
    assert.equal(body.error.details.min_bootstrap_version, '0.1.0');
  } finally {
    await ctx.close();
  }
});

test('device downloads the artifact with integrity headers', async () => {
  const ctx = await buildTestServer();
  try {
    await seedActiveRelease(ctx, 'v1');
    const device = DEVICES[0] as NonNullable<typeof DEVICES[0]>;
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/device/v1/ota/files/${V1.id}/app.bin`,
      headers: deviceHeaders(device.token),
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'application/octet-stream');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-artifact-sha256'], sha256Hex(res.rawPayload));
    assert.equal(res.rawPayload.length, 4096);
  } finally {
    await ctx.close();
  }
});

test('device cannot download files of another target or unknown names', async () => {
  const ctx = await buildTestServer();
  try {
    await seedActiveRelease(ctx, 'v1');
    // revc-4m-v1 device fetching a legacy-layout release
    const other = DEVICES[2] as NonNullable<typeof DEVICES[0]>;
    const cross = await ctx.app.inject({
      method: 'GET',
      url: `/device/v1/ota/files/${V1.id}/app.bin`,
      headers: deviceHeaders(other.token),
    });
    assert.equal(cross.statusCode, 403);
    assert.equal((cross.json() as { error: { code: string } }).error.code, 'DEVICE_MISMATCH');

    const device = DEVICES[0] as NonNullable<typeof DEVICES[0]>;
    const unknown = await ctx.app.inject({
      method: 'GET',
      url: `/device/v1/ota/files/${V1.id}/not-in-manifest.bin`,
      headers: deviceHeaders(device.token),
    });
    assert.equal(unknown.statusCode, 400);
    assert.equal((unknown.json() as { error: { code: string } }).error.code, 'FILE_NOT_ALLOWED');

    const missing = await ctx.app.inject({
      method: 'GET',
      url: '/device/v1/ota/files/no-such/app.bin',
      headers: deviceHeaders(device.token),
    });
    assert.equal(missing.statusCode, 404);
    assert.equal((missing.json() as { error: { code: string } }).error.code, 'RELEASE_NOT_FOUND');
  } finally {
    await ctx.close();
  }
});

test('reports append idempotently and late progress never overwrites terminal', async () => {
  const ctx = await buildTestServer();
  try {
    await seedActiveRelease(ctx, 'v1');
    const device = DEVICES[0] as NonNullable<typeof DEVICES[0]>;
    const attemptId = randomUUID();
    const base = { attempt_id: attemptId };

    const downloading = await ctx.app.inject({
      method: 'POST',
      url: '/device/v1/ota/reports',
      headers: { ...deviceHeaders(device.token), 'content-type': 'application/json' },
      payload: JSON.stringify(reportBody(device, V1.id, V1.version, { ...base, status: 'downloading' })),
    });
    assert.equal(downloading.statusCode, 200);
    assert.equal((downloading.json() as { data: { result: string } }).data.result, 'stored');

    const applied = await ctx.app.inject({
      method: 'POST',
      url: '/device/v1/ota/reports',
      headers: { ...deviceHeaders(device.token), 'content-type': 'application/json' },
      payload: JSON.stringify(reportBody(device, V1.id, V1.version, { ...base, status: 'applied' })),
    });
    assert.equal(applied.statusCode, 200);
    assert.equal((applied.json() as { data: { result: string } }).data.result, 'stored');

    // Duplicate terminal: same (attempt_id, status) again -> duplicate, not stored.
    const appliedAgain = await ctx.app.inject({
      method: 'POST',
      url: '/device/v1/ota/reports',
      headers: { ...deviceHeaders(device.token), 'content-type': 'application/json' },
      payload: JSON.stringify(reportBody(device, V1.id, V1.version, { ...base, status: 'applied' })),
    });
    assert.equal(appliedAgain.statusCode, 200);
    const dup = appliedAgain.json() as { data: { result: string; received_at_ms: number } };
    assert.equal(dup.data.result, 'duplicate');
    assert.equal(dup.data.received_at_ms, (applied.json() as { data: { received_at_ms: number | null } }).data.received_at_ms);

    // Late progress after terminal: stored as a new row but flagged late_progress.
    const late = await ctx.app.inject({
      method: 'POST',
      url: '/device/v1/ota/reports',
      headers: { ...deviceHeaders(device.token), 'content-type': 'application/json' },
      payload: JSON.stringify(reportBody(device, V1.id, V1.version, { ...base, status: 'pending_verify' })),
    });
    assert.equal(late.statusCode, 200);
    const lateBody = late.json() as { data: { result: string; late_progress: boolean; terminal_status: string } };
    assert.equal(lateBody.data.result, 'stored');
    assert.equal(lateBody.data.late_progress, true);
    assert.equal(lateBody.data.terminal_status, 'applied');

    // The terminal result stays queryable and unchanged.
    const rows = ctx.app.ota.db
      .prepare('SELECT status FROM ota_reports WHERE attempt_id = ? ORDER BY received_at_ms, rowid')
      .all(attemptId) as { status: string }[];
    assert.deepEqual(
      rows.map((r) => r.status),
      ['downloading', 'applied', 'pending_verify'],
    );
  } finally {
    await ctx.close();
  }
});

test('report from another device or unknown release is rejected', async () => {
  const ctx = await buildTestServer();
  try {
    await seedActiveRelease(ctx, 'v1');
    const device = DEVICES[0] as NonNullable<typeof DEVICES[0]>;
    const wrongDevice = await ctx.app.inject({
      method: 'POST',
      url: '/device/v1/ota/reports',
      headers: { ...deviceHeaders(device.token), 'content-type': 'application/json' },
      payload: JSON.stringify({ ...reportBody(DEVICES[1] as NonNullable<typeof DEVICES[0]>, V1.id, V1.version) }),
    });
    assert.equal(wrongDevice.statusCode, 403);

    const unknownRelease = await ctx.app.inject({
      method: 'POST',
      url: '/device/v1/ota/reports',
      headers: { ...deviceHeaders(device.token), 'content-type': 'application/json' },
      payload: JSON.stringify(reportBody(device, 'no-such-release', V1.version)),
    });
    assert.equal(unknownRelease.statusCode, 422);
    assert.equal((unknownRelease.json() as { error: { code: string } }).error.code, 'REPORT_INVALID');
  } finally {
    await ctx.close();
  }
});

test('failed reports follow the shared contract: code is optional and stored as null (v2 alignment)', async () => {
  const ctx = await buildTestServer();
  try {
    await seedActiveRelease(ctx, 'v1');
    const device = DEVICES[0] as NonNullable<typeof DEVICES[0]>;
    // The shared report contract allows a failed report without a code
    // (code defaults to null); the server no longer imposes the stricter
    // legacy rule (T4 SRV-12).
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/device/v1/ota/reports',
      headers: { ...deviceHeaders(device.token), 'content-type': 'application/json' },
      payload: JSON.stringify(reportBody(device, V1.id, V1.version, { status: 'failed', code: null })),
    });
    assert.equal(res.statusCode, 200);
    const stored = res.json() as { data: { result: string; attempt_id: string; status: string } };
    assert.equal(stored.data.result, 'stored');
    const row = ctx.app.ota.db
      .prepare('SELECT code FROM ota_reports WHERE attempt_id = ? AND status = ?')
      .get(stored.data.attempt_id, 'failed') as { code: string | null };
    assert.equal(row.code, null);

    const ok = await ctx.app.inject({
      method: 'POST',
      url: '/device/v1/ota/reports',
      headers: { ...deviceHeaders(device.token), 'content-type': 'application/json' },
      payload: JSON.stringify(reportBody(device, V1.id, V1.version, { status: 'failed', code: 'OTA_WRITE_ERROR' })),
    });
    assert.equal(ok.statusCode, 200);
  } finally {
    await ctx.close();
  }
});
