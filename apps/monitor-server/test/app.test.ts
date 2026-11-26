/**
 * Server bootstrap, health, auth boundary and error envelope tests.
 * Fixtures are synthetic: a real captured C3 image header with
 * deterministic filler, never genuine firmware.
 */
import { strict as assert } from 'node:assert';
import test from 'node:test';
import { buildTestServer, serviceHeaders, deviceHeaders, DEVICES, importRelease, makeImage, buildManifest } from './helpers.ts';

test('healthz responds ok without auth', async () => {
  const ctx = await buildTestServer();
  try {
    const res = await ctx.app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { data: { status: string }; request_id: string };
    assert.equal(body.data.status, 'ok');
    assert.ok(typeof body.request_id === 'string' && body.request_id.length > 0);
  } finally {
    await ctx.close();
  }
});

test('closing the server releases the sqlite database', async () => {
  const ctx = await buildTestServer();
  await ctx.app.close();
  assert.equal(ctx.app.ota.db.open, false);
});

test('createOtaServer rejects placeholder secrets and duplicate devices', async () => {
  const { createOtaServer } = await import('../src/app.ts');
  await assert.rejects(
    createOtaServer({
      dbPath: 'unused.sqlite3',
      artifactDir: 'unused-artifacts',
      serviceToken: 'change-me',
      devices: DEVICES,
    }),
    /placeholder/,
  );
  await assert.rejects(
    createOtaServer({
      dbPath: 'unused.sqlite3',
      artifactDir: 'unused-artifacts',
      serviceToken: 'valid-service-token-0123456789abcdef',
      devices: [DEVICES[0] as (typeof DEVICES)[0], DEVICES[0] as (typeof DEVICES)[0]],
    }),
    /duplicate device_id/,
  );
});

test('service endpoints reject missing, invalid, and device tokens', async () => {
  const ctx = await buildTestServer();
  try {
    const missing = await ctx.app.inject({ method: 'GET', url: '/internal/v1/ota/active?chip=esp32c3&board_id=revc-v1&partition_layout=legacy-c3-4m-v1&artifact_type=application' });
    assert.equal(missing.statusCode, 401);
    assert.equal((missing.json() as { error: { code: string } }).error.code, 'SERVICE_TOKEN_INVALID');

    const wrong = await ctx.app.inject({
      method: 'GET',
      url: '/internal/v1/ota/active?chip=esp32c3&board_id=revc-v1&partition_layout=legacy-c3-4m-v1&artifact_type=application',
      headers: serviceHeaders('not-the-token'),
    });
    assert.equal(wrong.statusCode, 401);
    assert.equal((wrong.json() as { error: { code: string } }).error.code, 'SERVICE_TOKEN_INVALID');

    // A device token must not act as a service credential (distinct credentials).
    const crossUse = await ctx.app.inject({
      method: 'GET',
      url: '/internal/v1/ota/active?chip=esp32c3&board_id=revc-v1&partition_layout=legacy-c3-4m-v1&artifact_type=application',
      headers: deviceHeaders(DEVICES[0]?.token as string),
    });
    assert.equal(crossUse.statusCode, 401);
    assert.equal((crossUse.json() as { error: { code: string } }).error.code, 'SERVICE_TOKEN_INVALID');
  } finally {
    await ctx.close();
  }
});

test('device endpoints reject missing, invalid, and service tokens', async () => {
  const ctx = await buildTestServer();
  try {
    const url = '/device/v1/ota/manifest?device_id=revc-dev-1&artifact_type=application&chip=esp32c3&board_id=revc-v1&partition_layout=legacy-c3-4m-v1';
    const missing = await ctx.app.inject({ method: 'GET', url });
    assert.equal(missing.statusCode, 401);
    assert.equal((missing.json() as { error: { code: string } }).error.code, 'DEVICE_TOKEN_INVALID');

    const crossUse = await ctx.app.inject({ method: 'GET', url, headers: serviceHeaders(ctx.serviceToken) });
    assert.equal(crossUse.statusCode, 401);
    assert.equal((crossUse.json() as { error: { code: string } }).error.code, 'DEVICE_TOKEN_INVALID');
  } finally {
    await ctx.close();
  }
});

test('unknown routes return the structured error envelope', async () => {
  const ctx = await buildTestServer();
  try {
    const res = await ctx.app.inject({ method: 'GET', url: '/nope' });
    assert.equal(res.statusCode, 404);
    const body = res.json() as { error: { code: string; message: string; details: Record<string, unknown> }; request_id: string };
    assert.equal(body.error.code, 'NOT_FOUND');
    assert.ok(typeof body.error.message === 'string');
    assert.ok(typeof body.request_id === 'string');
  } finally {
    await ctx.close();
  }
});

test('error envelope includes request_id and details for validation failures', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(2048, { version: '0.1.1' });
    const manifest = buildManifest(image, { sha256: '0'.repeat(64) });
    const res = await importRelease(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 422);
    const body = res.json() as { error: { code: string; details: { expected: string } }; request_id: string };
    assert.equal(body.error.code, 'IMAGE_INVALID');
    assert.equal(body.error.details.expected, '0'.repeat(64));
    assert.ok(typeof body.request_id === 'string');
  } finally {
    await ctx.close();
  }
});

test('release reports require service auth and validate release and device ids', async () => {
  const ctx = await buildTestServer();
  try {
    const missingAuth = await ctx.app.inject({ method: 'GET', url: '/internal/v1/ota/releases/rel-test/reports' });
    assert.equal(missingAuth.statusCode, 401);
    const invalid = await ctx.app.inject({
      method: 'GET',
      url: '/internal/v1/ota/releases/bad..id/reports',
      headers: serviceHeaders(ctx.serviceToken),
    });
    assert.equal(invalid.statusCode, 400);
    const empty = await ctx.app.inject({
      method: 'GET',
      url: '/internal/v1/ota/releases/rel-test/reports',
      headers: serviceHeaders(ctx.serviceToken),
    });
    assert.equal(empty.statusCode, 200);
    assert.deepEqual((empty.json() as { data: unknown }).data, { release_id: 'rel-test', reports: [] });
    const reportsPath = '/internal/v1/ota/releases/rel-test/reports';
    const headers = serviceHeaders(ctx.serviceToken);
    for (const query of ['device_id=bad.id', 'device_id=', 'device_id=dev-1&device_id=dev-2']) {
      const response = await ctx.app.inject({ method: 'GET', url: `${reportsPath}?${query}`, headers });
      assert.equal(response.statusCode, 400);
    }

    for (const [device, attempt] of [['dev-1', 'attempt-one'], ['dev-2', 'attempt-two']] as const) {
      await ctx.app.ota.db.run(
        `INSERT INTO ota_reports (attempt_id, status, device_id, release_id, artifact_type, version, received_at_ms, report_json)
         VALUES (?, 'applied', ?, 'rel-test', 'application', '1.2.3', 1000, '{}')`,
        attempt, device,
      );
    }
    const response = await ctx.app.inject({ method: 'GET', url: `${reportsPath}?device_id=dev-1`, headers });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().data.reports.map((row: { device_id: string }) => row.device_id), ['dev-1']);
  } finally {
    await ctx.close();
  }
});
