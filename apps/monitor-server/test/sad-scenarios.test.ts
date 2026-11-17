/**
 * T1-R8: S-A..S-D dynamic scenarios promoted from the T1-R7 manual loopback
 * script (evidence/T1/sad-scenarios.ts) into the permanent suite.
 *
 * Frozen semantics pinned here (final-acceptance-plan.md §1-M2; measured in
 * T1-R7, evidence/T1/sad-scenarios-run.log):
 *
 * - S-A  config_schema beyond the release range is fail-closed rejected with
 *        422 CONFIG_SCHEMA_INCOMPATIBLE after the 1..1e6 input guard
 *        (device-api getDeviceManifest range comparison).
 * - S-B1 an invalid bootstrap_version answers 400 BAD_REQUEST: the shared
 *        assertSemVer 422 branch is intentionally unreachable from HTTP
 *        (T1-R5 observation #1, now behavior-pinned). PARAMETER NAME
 *        CORRECTION: R5-§7B and earlier acceptance-plan revisions misnamed
 *        this parameter "since_version"; the manifest route has no such
 *        parameter — the real one is bootstrap_version. Later documents
 *        must use bootstrap_version.
 * - S-B2 unknown query parameters (e.g. the non-existent since_version) are
 *        IGNORED under the current frozen surface: the manifest route reads
 *        only device_id, artifact_type, chip, board_id, partition_layout,
 *        current, config_schema and bootstrap_version.
 * - S-C  concurrent duplicate reports for one attempt_id both answer 200
 *        with an IDENTICAL received_at_ms (idempotency core guarantee); the
 *        duplicate response honestly echoes the stored terminal_status
 *        ("applied") rather than null — recorded as intended frozen
 *        behavior (T1-R5 observation #3, measured in T1-R7).
 * - S-D  GET /internal/v1/ota/activations/:id returns the activation POST
 *        response field-by-field (idempotent-replay view consistency;
 *        per-request request_id excluded).
 *
 * These tests observe existing routes via app.inject only — no business
 * behavior was introduced or changed for this file.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import {
  buildTestServer,
  DEVICES,
  makeImage,
  buildManifest,
  importRelease,
  activateReleaseRequest,
  activationBody,
  manifestQuery,
  reportBody,
  deviceHeaders,
  serviceHeaders,
} from './helpers.ts';

const RELEASE_ID = 'c3-app-sad-0.1.1';
const VERSION = '0.1.1';

interface ActiveCtx {
  ctx: Awaited<ReturnType<typeof buildTestServer>>;
  activationId: string;
}

async function setupWithActivePointer(): Promise<ActiveCtx> {
  const ctx = await buildTestServer();
  const image = makeImage(4096, { version: VERSION });
  const manifest = buildManifest(image, { release_id: RELEASE_ID, version: VERSION });
  const imp = await importRelease(ctx.app, manifest, image, ctx.serviceToken);
  assert.equal(imp.statusCode, 201, 'setup import must be 201');
  const activationId = randomUUID();
  const act = await activateReleaseRequest(
    ctx.app,
    RELEASE_ID,
    activationBody({ activation_id: activationId, expected_active_version: null }),
    ctx.serviceToken,
  );
  assert.equal(act.statusCode, 200, 'setup activate must be 200');
  return { ctx, activationId };
}

test('S-A: manifest config_schema beyond the release range is rejected 422 CONFIG_SCHEMA_INCOMPATIBLE (frozen fail-closed)', async () => {
  const { ctx } = await setupWithActivePointer();
  try {
    const dev = DEVICES[0]!;
    const res = await ctx.app.inject({
      method: 'GET',
      url: manifestQuery(dev, { config_schema: '70000' }),
      headers: deviceHeaders(dev.token),
    });
    // The 1..1e6 guard passes 70000 by design; the release range comparison
    // must still reject it fail-closed (never serve an incompatible manifest).
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error?.code, 'CONFIG_SCHEMA_INCOMPATIBLE');
  } finally {
    await ctx.close();
  }
});

test('S-B1: manifest bootstrap_version=notasemver answers 400 BAD_REQUEST (R5-§7B name correction: bootstrap_version, not since_version)', async () => {
  const { ctx } = await setupWithActivePointer();
  try {
    const dev = DEVICES[0]!;
    const res = await ctx.app.inject({
      method: 'GET',
      url: manifestQuery(dev, { bootstrap_version: 'notasemver' }),
      headers: deviceHeaders(dev.token),
    });
    // assertSemVer's own 422 is intentionally unreachable from HTTP: the
    // query wrapper normalizes it to 400 BAD_REQUEST (T1-R5 observation #1).
    // Frozen as 400; changing this requires a contract-level decision.
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error?.code, 'BAD_REQUEST');
  } finally {
    await ctx.close();
  }
});

test('S-B2: manifest ignores unknown query parameters (since_version) and serves the active manifest (current frozen surface)', async () => {
  const { ctx } = await setupWithActivePointer();
  try {
    const dev = DEVICES[0]!;
    const res = await ctx.app.inject({
      method: 'GET',
      url: manifestQuery(dev, { since_version: 'notasemver' }),
      headers: deviceHeaders(dev.token),
    });
    // The route reads only device_id/artifact_type/chip/board_id/
    // partition_layout/current/config_schema/bootstrap_version. An unknown
    // parameter like since_version (a documented misnomer for
    // bootstrap_version in R5-§7B) is ignored — behavior pinned so a future
    // strict-query change is a conscious contract decision, not an accident.
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().data?.release_id, RELEASE_ID);
  } finally {
    await ctx.close();
  }
});

test('S-C: concurrent duplicate reports store once, answer identical received_at_ms, and the duplicate honestly echoes terminal_status applied (frozen idempotency)', async () => {
  const { ctx } = await setupWithActivePointer();
  try {
    const dev = DEVICES[0]!;
    const attemptId = randomUUID();
    const body = reportBody(dev, RELEASE_ID, VERSION, { attempt_id: attemptId, status: 'applied' });
    const [r1, r2] = await Promise.all([
      ctx.app.inject({ method: 'POST', url: '/device/v1/ota/reports', headers: deviceHeaders(dev.token), payload: body }),
      ctx.app.inject({ method: 'POST', url: '/device/v1/ota/reports', headers: deviceHeaders(dev.token), payload: body }),
    ]);
    assert.equal(r1.statusCode, 200);
    assert.equal(r2.statusCode, 200);
    const d1 = r1.json().data;
    const d2 = r2.json().data;
    // Core idempotency guarantee: one stored_at timestamp, identical across
    // concurrent duplicates.
    assert.equal(d1?.result, 'stored');
    assert.equal(d2?.result, 'duplicate');
    assert.equal(d1?.received_at_ms, d2?.received_at_ms, 'received_at_ms must be identical across concurrent duplicates');
    // Honest echo (frozen semantics, T1-R5 observation #3): the duplicate
    // path reports the already-stored terminal status instead of null. This
    // is intentional behavior, not a race defect — pinning it so any change
    // to the duplicate-response shape is a conscious decision.
    assert.equal(d1?.terminal_status, null);
    assert.equal(d2?.terminal_status, 'applied');
  } finally {
    await ctx.close();
  }
});

test('S-D: activation lookup returns the activation response field-by-field (idempotent-replay view consistency)', async () => {
  const { ctx, activationId } = await setupWithActivePointer();
  try {
    const act = await activateReleaseRequest(
      ctx.app,
      RELEASE_ID,
      activationBody({ activation_id: activationId, expected_active_version: null }),
      ctx.serviceToken,
    );
    assert.equal(act.statusCode, 200, 'idempotent activation replay must be 200');
    const lookup = await ctx.app.inject({
      method: 'GET',
      url: `/internal/v1/ota/activations/${activationId}`,
      headers: serviceHeaders(ctx.serviceToken),
    });
    assert.equal(lookup.statusCode, 200);
    // View consistency: the lookup returns the same activation result the
    // POST returned, field-by-field (per-request request_id excluded).
    const stripRequestId = (body: unknown): unknown => {
      assert.ok(body && typeof body === 'object', 'response envelope must be an object');
      const copy = { ...(body as Record<string, unknown>) };
      delete copy.request_id;
      return copy;
    };
    assert.deepStrictEqual(stripRequestId(lookup.json()), stripRequestId(act.json()));
  } finally {
    await ctx.close();
  }
});
