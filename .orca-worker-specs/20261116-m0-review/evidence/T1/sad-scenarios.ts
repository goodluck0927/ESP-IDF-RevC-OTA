/**
 * T1-R7: S-A..S-D dynamic scenarios from final-acceptance-plan.md §1-M2,
 * executed via app.inject (no listening socket, no persistent service).
 * Evidence-only script lives under evidence/T1/; it imports the existing
 * test helpers read-only and modifies no business code.
 *
 * Exit 0 = all scenarios matched expected behavior; exit 1 = mismatch.
 */
import assert from 'node:assert/strict';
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
} from '../../../../apps/monitor-server/test/helpers.ts';

const results: Array<Record<string, unknown>> = [];

function record(id: string, data: Record<string, unknown>): void {
  results.push({ scenario: id, ...data });
  console.log(`[S] ${id}: ${JSON.stringify(data)}`);
}

const ctx = await buildTestServer();
try {
  // Setup: import + activate one legacy-layout release (dev-1 target).
  const image = makeImage(4096, { version: '0.1.1' });
  const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1', version: '0.1.1' });
  const imp = await importRelease(ctx.app, manifest, image, ctx.serviceToken);
  assert.equal(imp.statusCode, 201, 'setup import must be 201');
  const activationId = randomUUID();
  const act = await activateReleaseRequest(
    ctx.app,
    'c3-app-0.1.1',
    activationBody({ activation_id: activationId, expected_active_version: null }),
    ctx.serviceToken,
  );
  assert.equal(act.statusCode, 200, 'setup activate must be 200');
  const activationResponseJson = act.json();
  const dev = DEVICES[0]!;

  // S-A: config_schema=70000 (passes 1..1e6 guard, fails release range) -> 422 CONFIG_SCHEMA_INCOMPATIBLE
  {
    const res = await ctx.app.inject({
      method: 'GET',
      url: manifestQuery(dev, { config_schema: '70000' }),
      headers: deviceHeaders(dev.token),
    });
    const body = res.json();
    const ok = res.statusCode === 422 && body?.error?.code === 'CONFIG_SCHEMA_INCOMPATIBLE';
    record('S-A config_schema=70000', {
      status: res.statusCode,
      error_code: body?.error?.code ?? null,
      expected: '422 CONFIG_SCHEMA_INCOMPATIBLE',
      verdict: ok ? 'PASS' : 'FAIL',
    });
    assert.ok(ok, 'S-A must be 422 CONFIG_SCHEMA_INCOMPATIBLE');
  }

  // S-B1: bootstrap_version=notasemver -> 400 BAD_REQUEST (assertSemVer 422 caught -> 400)
  {
    const res = await ctx.app.inject({
      method: 'GET',
      url: manifestQuery(dev, { bootstrap_version: 'notasemver' }),
      headers: deviceHeaders(dev.token),
    });
    const body = res.json();
    const ok = res.statusCode === 400 && body?.error?.code === 'BAD_REQUEST';
    record('S-B1 bootstrap_version=notasemver', {
      status: res.statusCode,
      error_code: body?.error?.code ?? null,
      expected: '400 BAD_REQUEST',
      verdict: ok ? 'PASS' : 'FAIL',
    });
    assert.ok(ok, 'S-B1 must be 400 BAD_REQUEST');
  }

  // S-B2: since_version=notasemver (parameter name as written in the plan) ->
  // the server defines no such query parameter; record actual behavior.
  {
    const res = await ctx.app.inject({
      method: 'GET',
      url: manifestQuery(dev, { since_version: 'notasemver' }),
      headers: deviceHeaders(dev.token),
    });
    // Active pointer exists and no current= given -> documented behavior is 200 manifest.
    record('S-B2 since_version=notasemver (plan parameter name)', {
      status: res.statusCode,
      error_code: res.json()?.error?.code ?? null,
      note: 'server has no since_version query parameter; R5-§7B name is a misnomer for bootstrap_version',
      expected: '200 (parameter ignored, active pointer exists)',
      verdict: res.statusCode === 200 ? 'PASS (as documented)' : 'UNEXPECTED',
    });
    assert.equal(res.statusCode, 200, 'S-B2 ignored-parameter query must return 200 manifest');
  }

  // S-C: two concurrent POST /device/v1/ota/reports, same attempt_id+status -> both 200, same received_at_ms
  {
    const attemptId = randomUUID();
    const body = reportBody(dev, 'c3-app-0.1.1', '0.1.1', { attempt_id: attemptId, status: 'applied' });
    const [r1, r2] = await Promise.all([
      ctx.app.inject({ method: 'POST', url: '/device/v1/ota/reports', headers: deviceHeaders(dev.token), payload: body }),
      ctx.app.inject({ method: 'POST', url: '/device/v1/ota/reports', headers: deviceHeaders(dev.token), payload: body }),
    ]);
    const b1 = r1.json();
    const b2 = r2.json();
    const data1 = b1?.data ?? b1;
    const data2 = b2?.data ?? b2;
    const sameReceived = data1?.received_at_ms === data2?.received_at_ms;
    record('S-C concurrent duplicate reports', {
      status_1: r1.statusCode,
      status_2: r2.statusCode,
      received_at_ms_1: data1?.received_at_ms ?? null,
      received_at_ms_2: data2?.received_at_ms ?? null,
      duplicate_flags: [data1?.duplicate ?? data1?.idempotent ?? null, data2?.duplicate ?? data2?.idempotent ?? null],
      terminal_status_1: data1?.terminal_status ?? null,
      terminal_status_2: data2?.terminal_status ?? null,
      attempt_id: attemptId,
      verdict: r1.statusCode === 200 && r2.statusCode === 200 && sameReceived ? 'PASS' : 'FAIL',
    });
    assert.equal(r1.statusCode, 200, 'S-C first report must be 200');
    assert.equal(r2.statusCode, 200, 'S-C concurrent duplicate must be 200');
    assert.equal(data1?.received_at_ms, data2?.received_at_ms, 'S-C received_at_ms must be identical');
    // Keep raw payloads for the evidence log (terminal_status race observation #3).
    console.log(`[S] S-C raw payloads: ${JSON.stringify({ first: b1, second: b2 })}`);
  }

  // S-D: GET /internal/v1/ota/activations/:id vs activation POST response, field-by-field
  {
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/internal/v1/ota/activations/${activationId}`,
      headers: serviceHeaders(ctx.serviceToken),
    });
    const getJson = res.json();
    assert.equal(res.statusCode, 200, 'S-D activation lookup must be 200');
    const stripPerRequest = (obj: unknown): unknown => {
      if (obj === null || typeof obj !== 'object') return obj;
      const copy = { ...(obj as Record<string, unknown>) };
      delete copy['request_id'];
      delete copy['requestId'];
      return copy;
    };
    const actStripped = stripPerRequest(activationResponseJson);
    const getStripped = stripPerRequest(getJson);
    let fieldComparison = 'identical (deepStrictEqual after stripping per-request ids)';
    let verdict = 'PASS';
    try {
      assert.deepStrictEqual(getStripped, actStripped);
    } catch {
      verdict = 'MISMATCH';
      const a = actStripped as Record<string, unknown>;
      const g = getStripped as Record<string, unknown>;
      const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(g ?? {})]);
      const diffs: Record<string, unknown> = {};
      for (const k of keys) {
        if (JSON.stringify(a?.[k]) !== JSON.stringify(g?.[k])) diffs[k] = { activation: a?.[k], lookup: g?.[k] };
      }
      fieldComparison = { structure_diff: diffs, activation_keys: Object.keys(a ?? {}), lookup_keys: Object.keys(g ?? {}) } as unknown as string;
    }
    record('S-D activation lookup vs activation response', {
      status: res.statusCode,
      activation_id: activationId,
      comparison: fieldComparison,
      verdict,
    });
    console.log(`[S] S-D raw: activation=${JSON.stringify(actStripped)} lookup=${JSON.stringify(getStripped)}`);
    assert.equal(verdict, 'PASS', 'S-D lookup must match activation response field-by-field');
  }

  console.log(`[SUMMARY] ${JSON.stringify({ scenarios: results.length, all_pass: results.every((r) => r.verdict === 'PASS' || r.verdict === 'PASS (as documented)') })}`);
} finally {
  await ctx.close();
}
