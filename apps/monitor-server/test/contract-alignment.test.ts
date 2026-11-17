/**
 * Contract-alignment HTTP regressions (M0-CONTINUE-20261116-v2, T1-R3).
 * The shared @revc/contracts package is the single semantic source; the
 * server adapts its errors to the HTTP envelope. These tests drive the
 * real HTTP routes with the T4 review corpus (SRV-01..15) so every
 * previously divergent server rule is pinned against the shared
 * semantics: unknown layouts and oversized slots fail closed, firmware
 * "boot_id-seq" attempt ids are accepted, unknown report fields are
 * tolerated, activation ids follow the shared strict UUID shape, and
 * exact slot boundaries of both frozen layouts keep working.
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  buildTestServer,
  importRelease,
  activateReleaseRequest,
  activationBody,
  makeImage,
  buildManifest,
  deviceHeaders,
  reportBody,
  sha256Hex,
  DEVICES,
  type TestContext,
} from './helpers.ts';
import { STAGING_DIR_NAME } from '../src/artifacts.ts';

const LEGACY_SLOT = 0x1f0000;
const REVC_SLOT = 0x180000;

type ErrorBody = { error: { code: string; message: string; details: Record<string, unknown> } };

function device(index: number): NonNullable<typeof DEVICES[0]> {
  return DEVICES[index] as NonNullable<typeof DEVICES[0]>;
}

async function seedActiveRelease(ctx: TestContext, releaseId: string, version: string): Promise<void> {
  const image = makeImage(4096, { version });
  const manifest = buildManifest(image, { release_id: releaseId, version });
  assert.equal((await importRelease(ctx.app, manifest, image, ctx.serviceToken)).statusCode, 201);
  const active = await activateReleaseRequest(
    ctx.app,
    releaseId,
    activationBody({ expected_active_version: null }),
    ctx.serviceToken,
  );
  assert.equal(active.statusCode, 200);
}

async function assertNoResidue(ctx: TestContext, releaseId: string): Promise<void> {
  const row = ctx.app.ota.db.prepare('SELECT * FROM ota_releases WHERE release_id = ?').get(releaseId);
  assert.equal(row, undefined, 'no release row must survive a rejected import');
  assert.equal(fs.existsSync(path.join(ctx.artifactDir, releaseId)), false, 'no artifact directory must survive');
  const staging = path.join(ctx.artifactDir, STAGING_DIR_NAME);
  assert.deepEqual(fs.readdirSync(staging), [], 'staging must be empty after a rejected import');
}

test('SRV-01: import rejects a release_id with a dot-dot segment 422 and leaves no residue', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'a..b' });
    const res = await importRelease(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 422);
    const body = res.json() as ErrorBody;
    assert.equal(body.error.code, 'MANIFEST_INVALID');
    await assertNoResidue(ctx, 'a..b');
  } finally {
    await ctx.close();
  }
});

test('SRV-02: import rejects chip esp32c6 422 and leaves no residue', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-c6', chip: 'esp32c6' });
    const res = await importRelease(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 422);
    assert.equal((res.json() as ErrorBody).error.code, 'MANIFEST_INVALID');
    await assertNoResidue(ctx, 'c3-app-c6');
  } finally {
    await ctx.close();
  }
});

test('SRV-03: import rejects board_id revc_gw.1 422', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-bad-board', board_id: 'revc_gw.1' });
    const res = await importRelease(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 422);
    assert.equal((res.json() as ErrorBody).error.code, 'MANIFEST_INVALID');
  } finally {
    await ctx.close();
  }
});

test('SRV-04: import rejects an unknown partition layout 422 (capacity gate fail-closed) with no residue', async () => {
  const ctx = await buildTestServer();
  try {
    // The T4 divergence corpus: unknown layout 'future-4m-v2' with a size
    // above the legacy slot used to be imported with a 201 (the old server
    // skipped the capacity check for unknown layouts). The shared contract
    // must reject the layout itself, and nothing may be stored.
    const image = makeImage(0x1f0001, { version: '0.1.1' });
    const manifest = buildManifest(image, {
      release_id: 'c3-app-future',
      partition_layout: 'future-4m-v2',
    });
    const res = await importRelease(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 422);
    const body = res.json() as ErrorBody;
    assert.equal(body.error.code, 'MANIFEST_INVALID');
    await assertNoResidue(ctx, 'c3-app-future');
  } finally {
    await ctx.close();
  }
});

test('SRV-06: import rejects config_schema_max beyond the shared range 422', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-schema', config_schema_max: 70000 });
    const res = await importRelease(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 422);
    assert.equal((res.json() as ErrorBody).error.code, 'MANIFEST_INVALID');
  } finally {
    await ctx.close();
  }
});

test('import accepts an artifact at the exact legacy slot boundary and serves identical bytes', async () => {
  const ctx = await buildTestServer();
  try {
    const dev = device(0); // legacy-c3-4m-v1
    const image = makeImage(LEGACY_SLOT, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-legacy-boundary' });
    const res = await importRelease(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 201);
    const dl = await ctx.app.inject({
      method: 'GET',
      url: `/device/v1/ota/files/c3-app-legacy-boundary/app.bin`,
      headers: deviceHeaders(dev.token),
    });
    assert.equal(dl.statusCode, 200);
    assert.equal(dl.rawPayload.length, LEGACY_SLOT);
    assert.equal(dl.headers['x-artifact-sha256'], sha256Hex(dl.rawPayload));
  } finally {
    await ctx.close();
  }
});

test('import accepts an artifact at the exact revc slot boundary and serves identical bytes', async () => {
  const ctx = await buildTestServer();
  try {
    const dev = device(2); // revc-4m-v1
    const image = makeImage(REVC_SLOT, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-revc-boundary', partition_layout: 'revc-4m-v1' });
    const res = await importRelease(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 201);
    const dl = await ctx.app.inject({
      method: 'GET',
      url: `/device/v1/ota/files/c3-app-revc-boundary/app.bin`,
      headers: deviceHeaders(dev.token),
    });
    assert.equal(dl.statusCode, 200);
    assert.equal(dl.rawPayload.length, REVC_SLOT);
    assert.equal(dl.headers['x-artifact-sha256'], sha256Hex(dl.rawPayload));
  } finally {
    await ctx.close();
  }
});

test('SRV manifest: uppercase sha256 and non-canonical url are rejected 422', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const upper = buildManifest(image, { release_id: 'c3-app-upper-sha', sha256: sha256Hex(image).toUpperCase() });
    const upperRes = await importRelease(ctx.app, upper, image, ctx.serviceToken);
    assert.equal(upperRes.statusCode, 422);
    assert.equal((upperRes.json() as ErrorBody).error.code, 'MANIFEST_INVALID');

    const badUrl = buildManifest(image, { release_id: 'c3-app-bad-url', filesUrl: '/device/v1/ota/files/other-release/app.bin' });
    const urlRes = await importRelease(ctx.app, badUrl, image, ctx.serviceToken);
    assert.equal(urlRes.statusCode, 422);
    assert.equal((urlRes.json() as ErrorBody).error.code, 'MANIFEST_INVALID');
  } finally {
    await ctx.close();
  }
});

test('SRV manifest: semver components beyond the shared numeric range are rejected 422', async () => {
  const ctx = await buildTestServer();
  try {
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-bigver', version: '2147483648.0.0' });
    const res = await importRelease(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 422);
    assert.equal((res.json() as ErrorBody).error.code, 'MANIFEST_INVALID');
  } finally {
    await ctx.close();
  }
});

test('SRV-08: firmware-shaped attempt ids (boot_id-seq) store, replay idempotently, and never overwrite terminal', async () => {
  const ctx = await buildTestServer();
  try {
    await seedActiveRelease(ctx, 'c3-app-fw', '0.1.0');
    const dev = device(0);
    const attemptId = '0123456789abcdef-001';
    const post = (status: string): Promise<{ statusCode: number; body: Record<string, unknown> }> =>
      ctx.app.inject({
        method: 'POST',
        url: '/device/v1/ota/reports',
        headers: { ...deviceHeaders(dev.token), 'content-type': 'application/json' },
        payload: JSON.stringify(reportBody(dev, 'c3-app-fw', '0.1.0', { attempt_id: attemptId, status })),
      }).then((r) => ({ statusCode: r.statusCode, body: r.json() as Record<string, unknown> }));

    const downloading = await post('downloading');
    assert.equal(downloading.statusCode, 200);
    assert.equal((downloading.body as { data: { result: string } }).data.result, 'stored');

    const applied = await post('applied');
    assert.equal(applied.statusCode, 200);
    assert.equal((applied.body as { data: { result: string } }).data.result, 'stored');

    // Same firmware attempt id + same status again: duplicate with the
    // original received_at_ms (lost-response recovery, design §16.4).
    const again = await post('applied');
    assert.equal(again.statusCode, 200);
    const dup = again.body as { data: { result: string; received_at_ms: number } };
    assert.equal(dup.data.result, 'duplicate');
    assert.equal(dup.data.received_at_ms, (applied.body as { data: { received_at_ms: number | null } }).data.received_at_ms);

    // Late progress after the terminal result: stored as a new row, flagged.
    const late = await post('pending_verify');
    assert.equal(late.statusCode, 200);
    const lateBody = late.body as { data: { result: string; late_progress: boolean; terminal_status: string } };
    assert.equal(lateBody.data.result, 'stored');
    assert.equal(lateBody.data.late_progress, true);
    assert.equal(lateBody.data.terminal_status, 'applied');

    const rows = ctx.app.ota.db
      .prepare('SELECT status FROM ota_reports WHERE attempt_id = ? ORDER BY received_at_ms, rowid')
      .all(attemptId) as { status: string }[];
    assert.deepEqual(rows.map((r) => r.status), ['downloading', 'applied', 'pending_verify']);
  } finally {
    await ctx.close();
  }
});

test('SRV-07: reports tolerate unknown optional fields (rssi_dbm is ignored)', async () => {
  const ctx = await buildTestServer();
  try {
    await seedActiveRelease(ctx, 'c3-app-rssi', '0.1.0');
    const dev = device(0);
    const payload = {
      ...reportBody(dev, 'c3-app-rssi', '0.1.0', { status: 'downloading' }),
      rssi_dbm: -92,
    };
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/device/v1/ota/reports',
      headers: { ...deviceHeaders(dev.token), 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    });
    assert.equal(res.statusCode, 200);
    assert.equal((res.json() as { data: { result: string } }).data.result, 'stored');
  } finally {
    await ctx.close();
  }
});

test('SRV-09/10: reports enforce the shared slot, boot_id, and code rules over HTTP', async () => {
  const ctx = await buildTestServer();
  try {
    await seedActiveRelease(ctx, 'c3-app-rules', '0.1.0');
    const dev = device(0);
    const post = (body: Record<string, unknown>): Promise<{ statusCode: number; json: ErrorBody | { data: Record<string, unknown> } }> =>
      ctx.app.inject({
        method: 'POST',
        url: '/device/v1/ota/reports',
        headers: { ...deviceHeaders(dev.token), 'content-type': 'application/json' },
        payload: JSON.stringify(body),
      }).then((r) => ({ statusCode: r.statusCode, json: r.json() as ErrorBody | { data: Record<string, unknown> } }));

    // Unknown running_slot value is rejected (SRV-09).
    const badSlot = await post({ ...reportBody(dev, 'c3-app-rules', '0.1.0', { status: 'downloading' }), running_slot: 'foo' });
    assert.equal(badSlot.statusCode, 422);
    assert.equal((badSlot.json as ErrorBody).error.code, 'REPORT_INVALID');

    // boot_id is required (SRV-09).
    const noBoot = { ...reportBody(dev, 'c3-app-rules', '0.1.0', { status: 'downloading' }) };
    delete (noBoot as Record<string, unknown>).boot_id;
    const bootRes = await post(noBoot);
    assert.equal(bootRes.statusCode, 422);
    assert.equal((bootRes.json as ErrorBody).error.code, 'REPORT_INVALID');

    // A 65-character code exceeds the shared SCREAMING_SNAKE range (SRV-10).
    const longCode = await post({
      ...reportBody(dev, 'c3-app-rules', '0.1.0', { status: 'failed', code: 'A'.repeat(65) }),
    });
    assert.equal(longCode.statusCode, 422);
    assert.equal((longCode.json as ErrorBody).error.code, 'REPORT_INVALID');

    // A 64-character code is accepted (boundary).
    const edgeCode = await post({
      ...reportBody(dev, 'c3-app-rules', '0.1.0', { status: 'failed', code: 'A'.repeat(64) }),
    });
    assert.equal(edgeCode.statusCode, 200);
    assert.equal((edgeCode.json as { data: { result: string } }).data.result, 'stored');

    // SRV-11: a 600-character detail is within the shared 1024 limit and
    // must be stored (the old server limit was 512).
    const longDetail = await post({
      ...reportBody(dev, 'c3-app-rules', '0.1.0', { status: 'downloading' }),
      detail: 'x'.repeat(600),
    });
    assert.equal(longDetail.statusCode, 200);
    assert.equal((longDetail.json as { data: { result: string } }).data.result, 'stored');

    // report schema_version must stay 1 when present.
    const badSchema = await post({
      ...reportBody(dev, 'c3-app-rules', '0.1.0', { status: 'downloading' }),
      schema_version: 2,
    });
    assert.equal(badSchema.statusCode, 422);
    assert.equal((badSchema.json as ErrorBody).error.code, 'REPORT_INVALID');
  } finally {
    await ctx.close();
  }
});

test('SRV-13/14: activation enforces the shared activation_id and expected_active_version rules', async () => {
  const ctx = await buildTestServer();
  try {
    await seedActiveRelease(ctx, 'c3-app-act', '0.1.0');

    // Uppercase UUID is rejected (shared activation ids are lowercase only).
    const upper = await activateReleaseRequest(
      ctx.app,
      'c3-app-act',
      activationBody({ activation_id: '3D2F4A5B-1C2D-4E5F-8A1B-2C3D4E5F6A7B' }),
      ctx.serviceToken,
    );
    assert.equal(upper.statusCode, 422);
    assert.equal((upper.json() as ErrorBody).error.code, 'ACTIVATION_INVALID');

    // Variant-0 UUID (third group must start [1-8]) is rejected.
    const variant0 = await activateReleaseRequest(
      ctx.app,
      'c3-app-act',
      activationBody({ activation_id: '3d2f4a5b-1c2d-0e5f-8a1b-2c3d4e5f6a7b' }),
      ctx.serviceToken,
    );
    assert.equal(variant0.statusCode, 422);
    assert.equal((variant0.json() as ErrorBody).error.code, 'ACTIVATION_INVALID');

    // expected_active_version is a required field (SRV-14) — absent, not null.
    const missing = activationBody();
    delete (missing as Record<string, unknown>).expected_active_version;
    const missingRes = await activateReleaseRequest(ctx.app, 'c3-app-act', missing, ctx.serviceToken);
    assert.equal(missingRes.statusCode, 422);
    assert.equal((missingRes.json() as ErrorBody).error.code, 'ACTIVATION_INVALID');

    // Control: a fully valid activation still succeeds (expected null, no
    // active version yet for the revc target).
    const image = makeImage(4096, { version: '0.2.0' });
    const manifest = buildManifest(image, {
      release_id: 'c3-app-act2',
      version: '0.2.0',
      partition_layout: 'revc-4m-v1',
    });
    assert.equal((await importRelease(ctx.app, manifest, image, ctx.serviceToken)).statusCode, 201);
    const ok = await activateReleaseRequest(
      ctx.app,
      'c3-app-act2',
      activationBody({ expected_active_version: null, partition_layout: 'revc-4m-v1' }),
      ctx.serviceToken,
    );
    assert.equal(ok.statusCode, 200);
  } finally {
    await ctx.close();
  }
});
