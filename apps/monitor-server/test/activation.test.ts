/**
 * Activation authority tests (design §16.3): CAS semantics, activation_id
 * idempotence, conflict handling, and the original-result query.
 */
import { strict as assert } from 'node:assert';
import test from 'node:test';
import {
  buildTestServer,
  importRelease as importViaHttp,
  activateReleaseRequest,
  activationBody,
  makeImage,
  buildManifest,
  serviceHeaders,
} from './helpers.ts';

async function seedTwoReleases(ctx: Awaited<ReturnType<typeof buildTestServer>>): Promise<{ v1Id: string; v2Id: string }> {
  const image1 = makeImage(4096, { version: '0.1.0' });
  const image2 = makeImage(4096, { version: '0.2.0' });
  const m1 = buildManifest(image1, { release_id: 'c3-app-0.1.0', version: '0.1.0' });
  const m2 = buildManifest(image2, { release_id: 'c3-app-0.2.0', version: '0.2.0' });
  assert.equal((await importViaHttp(ctx.app, m1, image1, ctx.serviceToken)).statusCode, 201);
  assert.equal((await importViaHttp(ctx.app, m2, image2, ctx.serviceToken)).statusCode, 201);
  return { v1Id: 'c3-app-0.1.0', v2Id: 'c3-app-0.2.0' };
}

test('activation with expected null on empty target activates the release', async () => {
  const ctx = await buildTestServer();
  try {
    const { v1Id } = await seedTwoReleases(ctx);
    const body = activationBody({ expected_active_version: null });
    const res = await activateReleaseRequest(ctx.app, v1Id, body, ctx.serviceToken);
    assert.equal(res.statusCode, 200);
    const data = res.json() as { data: { status: string; release_id: string; previous_version: string | null; activation_id: string } };
    assert.equal(data.data.status, 'activated');
    assert.equal(data.data.release_id, v1Id);
    assert.equal(data.data.previous_version, null);
  } finally {
    await ctx.close();
  }
});

test('replaying the identical activation returns the original result (200)', async () => {
  const ctx = await buildTestServer();
  try {
    const { v1Id } = await seedTwoReleases(ctx);
    const body = activationBody({ expected_active_version: null });
    const first = await activateReleaseRequest(ctx.app, v1Id, body, ctx.serviceToken);
    assert.equal(first.statusCode, 200);
    const second = await activateReleaseRequest(ctx.app, v1Id, body, ctx.serviceToken);
    assert.equal(second.statusCode, 200);
    assert.deepEqual((second.json() as { data: unknown }).data, (first.json() as { data: unknown }).data);
  } finally {
    await ctx.close();
  }
});

test('same activation_id with different content is a 409 conflict', async () => {
  const ctx = await buildTestServer();
  try {
    const { v1Id, v2Id } = await seedTwoReleases(ctx);
    const id = activationBody({ expected_active_version: null }).activation_id as string;
    assert.equal((await activateReleaseRequest(ctx.app, v1Id, { ...activationBody({ expected_active_version: null }), activation_id: id }, ctx.serviceToken)).statusCode, 200);
    const res = await activateReleaseRequest(ctx.app, v2Id, { ...activationBody({ expected_active_version: null }), activation_id: id }, ctx.serviceToken);
    assert.equal(res.statusCode, 409);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'ACTIVATION_ID_CONFLICT');
  } finally {
    await ctx.close();
  }
});

test('expected null fails with 409 once a version is active (CAS)', async () => {
  const ctx = await buildTestServer();
  try {
    const { v1Id, v2Id } = await seedTwoReleases(ctx);
    await activateReleaseRequest(ctx.app, v1Id, activationBody({ expected_active_version: null }), ctx.serviceToken);
    const res = await activateReleaseRequest(ctx.app, v2Id, activationBody({ expected_active_version: null }), ctx.serviceToken);
    assert.equal(res.statusCode, 409);
    const body = res.json() as { error: { code: string; details: { current_active_version: string } } };
    assert.equal(body.error.code, 'ACTIVATION_VERSION_CONFLICT');
    assert.equal(body.error.details.current_active_version, '0.1.0');
  } finally {
    await ctx.close();
  }
});

test('expected mismatch with the active version fails with 409 (CAS)', async () => {
  const ctx = await buildTestServer();
  try {
    const { v1Id, v2Id } = await seedTwoReleases(ctx);
    await activateReleaseRequest(ctx.app, v1Id, activationBody({ expected_active_version: null }), ctx.serviceToken);
    const res = await activateReleaseRequest(ctx.app, v2Id, activationBody({ expected_active_version: '9.9.9' }), ctx.serviceToken);
    assert.equal(res.statusCode, 409);
    const body = res.json() as { error: { code: string; details: { expected_active_version: string; current_active_version: string } } };
    assert.equal(body.error.code, 'ACTIVATION_VERSION_CONFLICT');
    assert.equal(body.error.details.expected_active_version, '9.9.9');
    assert.equal(body.error.details.current_active_version, '0.1.0');
  } finally {
    await ctx.close();
  }
});

test('matching expected_active_version advances the pointer', async () => {
  const ctx = await buildTestServer();
  try {
    const { v1Id, v2Id } = await seedTwoReleases(ctx);
    await activateReleaseRequest(ctx.app, v1Id, activationBody({ expected_active_version: null }), ctx.serviceToken);
    const res = await activateReleaseRequest(ctx.app, v2Id, activationBody({ expected_active_version: '0.1.0' }), ctx.serviceToken);
    assert.equal(res.statusCode, 200);
    const data = res.json() as { data: { status: string; previous_version: string; release_id: string } };
    assert.equal(data.data.status, 'activated');
    assert.equal(data.data.previous_version, '0.1.0');
    assert.equal(data.data.release_id, v2Id);
  } finally {
    await ctx.close();
  }
});

test('activating the already-active release reports already_active without moving activated_at_ms', async () => {
  const ctx = await buildTestServer();
  try {
    const { v1Id } = await seedTwoReleases(ctx);
    const first = await activateReleaseRequest(ctx.app, v1Id, activationBody({ expected_active_version: null }), ctx.serviceToken);
    const atMs = (first.json() as { data: { activated_at_ms: number } }).data.activated_at_ms;
    const second = await activateReleaseRequest(ctx.app, v1Id, activationBody({ expected_active_version: '0.1.0' }), ctx.serviceToken);
    assert.equal(second.statusCode, 200);
    const data = second.json() as { data: { status: string; activated_at_ms: number; previous_version: string | null } };
    assert.equal(data.data.status, 'already_active');
    assert.equal(data.data.activated_at_ms, atMs);
    assert.equal(data.data.previous_version, '0.1.0');
  } finally {
    await ctx.close();
  }
});

test('activation target mismatch with the release is a 422', async () => {
  const ctx = await buildTestServer();
  try {
    const { v1Id } = await seedTwoReleases(ctx);
    const res = await activateReleaseRequest(
      ctx.app,
      v1Id,
      activationBody({ expected_active_version: null, partition_layout: 'revc-4m-v1' }),
      ctx.serviceToken,
    );
    assert.equal(res.statusCode, 422);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'ACTIVATION_TARGET_MISMATCH');
  } finally {
    await ctx.close();
  }
});

test('activating an unknown release is a 404', async () => {
  const ctx = await buildTestServer();
  try {
    const res = await activateReleaseRequest(ctx.app, 'no-such-release', activationBody({}), ctx.serviceToken);
    assert.equal(res.statusCode, 404);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'RELEASE_NOT_FOUND');
  } finally {
    await ctx.close();
  }
});

test('lost activation responses recover via the activation_id query', async () => {
  const ctx = await buildTestServer();
  try {
    const { v1Id } = await seedTwoReleases(ctx);
    const body = activationBody({ expected_active_version: null });
    const first = await activateReleaseRequest(ctx.app, v1Id, body, ctx.serviceToken);
    const activationId = (first.json() as { data: { activation_id: string } }).data.activation_id;
    const query = await ctx.app.inject({
      method: 'GET',
      url: `/internal/v1/ota/activations/${activationId}`,
      headers: serviceHeaders(ctx.serviceToken),
    });
    assert.equal(query.statusCode, 200);
    assert.deepEqual((query.json() as { data: unknown }).data, (first.json() as { data: unknown }).data);

    const unknown = await ctx.app.inject({
      method: 'GET',
      url: '/internal/v1/ota/activations/00000000-0000-4000-8000-000000000000',
      headers: serviceHeaders(ctx.serviceToken),
    });
    assert.equal(unknown.statusCode, 404);
    assert.equal((unknown.json() as { error: { code: string } }).error.code, 'ACTIVATION_NOT_FOUND');
  } finally {
    await ctx.close();
  }
});

test('active query returns the pointer or 404, rejects profile_bundle explicitly', async () => {
  const ctx = await buildTestServer();
  try {
    const { v1Id } = await seedTwoReleases(ctx);
    const base = '/internal/v1/ota/active?chip=esp32c3&board_id=revc-v1&partition_layout=legacy-c3-4m-v1';
    const before = await ctx.app.inject({ method: 'GET', url: `${base}&artifact_type=application`, headers: serviceHeaders(ctx.serviceToken) });
    assert.equal(before.statusCode, 404);
    assert.equal((before.json() as { error: { code: string } }).error.code, 'ACTIVE_NOT_FOUND');

    await activateReleaseRequest(ctx.app, v1Id, activationBody({ expected_active_version: null }), ctx.serviceToken);

    const after = await ctx.app.inject({ method: 'GET', url: `${base}&artifact_type=application`, headers: serviceHeaders(ctx.serviceToken) });
    assert.equal(after.statusCode, 200);
    const data = after.json() as { data: { release_id: string; version: string; activation_id: string } };
    assert.equal(data.data.release_id, v1Id);
    assert.equal(data.data.version, '0.1.0');

    const profile = await ctx.app.inject({ method: 'GET', url: `${base}&artifact_type=profile_bundle`, headers: serviceHeaders(ctx.serviceToken) });
    assert.equal(profile.statusCode, 422);
    assert.equal((profile.json() as { error: { code: string } }).error.code, 'UNSUPPORTED_ARTIFACT_TYPE');
  } finally {
    await ctx.close();
  }
});
