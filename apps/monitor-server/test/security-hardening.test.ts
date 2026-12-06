/**
 * Security-hardening regression tests (review round: M-2 rate limiting +
 * failure logs, M-4 retention sweep, L-S1 generic 404, L-S2 nosniff,
 * L-S3 per-device ota_reports uniqueness, schema v3 migration).
 * M-3 is a documented residual (gateway-boot-authority.ts header); its
 * behavioral guarantees are pinned by gateway-boot-authority.test.ts.
 */
import { strict as assert } from 'node:assert';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createOtaServer } from '../src/app.ts';
import { createFailureRateLimiter } from '../src/auth.ts';
import { parseProductionConfig, ConfigError } from '../src/config.ts';
import { runRetentionSweep, SCHEMA_V1, SCHEMA_V2 } from '../src/db.ts';
import {
  DEVICES,
  SERVICE_TOKEN,
  activationBody,
  activateReleaseRequest,
  buildManifest,
  deviceHeaders,
  importRelease as importViaHttp,
  makeImage,
  reportBody,
  serviceHeaders,
} from './helpers.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

function tempRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(root: string): void {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}

function manifestUrl(deviceId: string): string {
  return `/device/v1/ota/manifest?device_id=${deviceId}&artifact_type=application&chip=esp32c3&board_id=revc-v1&partition_layout=legacy-c3-4m-v1`;
}

// ---------------------------------------------------------------------------
// M-2: failure rate limiter
// ---------------------------------------------------------------------------

test('createFailureRateLimiter blocks only after the failure budget is spent, then rolls over', () => {
  let clock = 1_000_000;
  const limiter = createFailureRateLimiter({ windowMs: 60_000, maxFailures: 3, now: () => clock });
  assert.equal(limiter.isBlocked('k'), false);
  limiter.recordFailure('k');
  limiter.recordFailure('k');
  assert.equal(limiter.isBlocked('k'), false); // 2 of 3 spent: still answering
  limiter.recordFailure('k');
  assert.equal(limiter.isBlocked('k'), true); // budget exhausted
  assert.ok(limiter.retryAfterMs('k') > 0 && limiter.retryAfterMs('k') <= 60_000);

  clock += 60_001; // window rolls over
  assert.equal(limiter.isBlocked('k'), false);
  assert.equal(limiter.retryAfterMs('k'), 0);

  // A different key is never affected by another key's failures.
  limiter.recordFailure('other');
  assert.equal(limiter.isBlocked('other'), false);
});

test('createFailureRateLimiter resets a key on success', () => {
  let clock = 5_000_000;
  const limiter = createFailureRateLimiter({ maxFailures: 2, now: () => clock });
  limiter.recordFailure('k');
  limiter.recordFailure('k');
  assert.equal(limiter.isBlocked('k'), true);
  limiter.reset('k');
  assert.equal(limiter.isBlocked('k'), false);
  limiter.recordFailure('k');
  assert.equal(limiter.isBlocked('k'), false); // budget spent on the new window
});

test('device endpoints return 429 RATE_LIMITED after repeated failures for the same claimed device', async () => {
  const root = tempRoot('revc-sec-rl-');
  const app = await createOtaServer({
    dbPath: path.join(root, 'ota.sqlite3'),
    artifactDir: path.join(root, 'artifacts'),
    serviceToken: SERVICE_TOKEN,
    devices: DEVICES,
  });
  try {
    const url = manifestUrl('revc-dev-1');
    // 10 tolerated failures (the default budget) still answer 401.
    for (let i = 0; i < 10; i++) {
      const res = await app.inject({ method: 'GET', url, headers: deviceHeaders('wrong-token-attempt') });
      assert.equal(res.statusCode, 401, `attempt ${i + 1}`);
      assert.equal((res.json() as { error: { code: string } }).error.code, 'DEVICE_TOKEN_INVALID');
    }
    // The 11th is rejected by the limiter before credential checking.
    const blocked = await app.inject({ method: 'GET', url, headers: deviceHeaders('wrong-token-attempt') });
    assert.equal(blocked.statusCode, 429);
    const body = blocked.json() as { error: { code: string; details: { retry_after_ms?: number } } };
    assert.equal(body.error.code, 'RATE_LIMITED');
    assert.ok(typeof body.error.details.retry_after_ms === 'number' && body.error.details.retry_after_ms > 0);

    // A different claimed device id has its own budget: still a plain 401.
    const other = await app.inject({ method: 'GET', url: manifestUrl('revc-dev-2'), headers: deviceHeaders('wrong-token-attempt') });
    assert.equal(other.statusCode, 401);

    // The lockout also covers requests without any device_id claim sharing
    // the source only after their own separate budget is spent; one more
    // failure on the claim-free reports endpoint stays a 401.
    const claimFree = await app.inject({
      method: 'POST',
      url: '/device/v1/ota/reports',
      headers: { ...deviceHeaders('wrong-token-attempt'), 'content-type': 'application/json' },
      payload: '{}',
    });
    assert.equal(claimFree.statusCode, 401);
  } finally {
    await app.close();
    cleanup(root);
  }
});

// ---------------------------------------------------------------------------
// M-4: retention sweep
// ---------------------------------------------------------------------------

test('runRetentionSweep deletes only rows older than the horizon, in batches', async () => {
  const root = tempRoot('revc-sec-ret-');
  const app = await createOtaServer({
    dbPath: path.join(root, 'ota.sqlite3'),
    artifactDir: path.join(root, 'artifacts'),
    serviceToken: SERVICE_TOKEN,
    devices: DEVICES,
  });
  try {
    const now = 2_000_000_000_000;
    const db = app.ota.db;
    const insertReport = (device: string, attempt: string, receivedAt: number) => db.run(
      `INSERT INTO ota_reports (attempt_id, status, device_id, release_id, artifact_type, version, received_at_ms, report_json)
       VALUES (?, 'applied', ?, 'rel-r', 'application', '1.0.0', ?, '{}')`,
      attempt, device, receivedAt,
    );
    const insertTelemetry = (id: string, seq: number, receivedAt: number) => db.run(
      `INSERT INTO telemetry_messages (message_id, source_id, boot_id, seq, device_id, received_at_ms,
         effective_at_ms, time_source, sample_hash, sample_interval_ms, schedule_lag_ms, replayed,
         values_json, quality_json, registers_json)
       VALUES (?, 'gw-1', 'boot-1', ?, 'revc-dev-1', ?, ?, 'received', ?, 1000, 0, 0, '{}', '{}', '{}')`,
      id, seq, receivedAt, receivedAt, id,
    );
    // Three old reports + one old telemetry row (batchSize 2 forces multiple
    // batch transactions) and fresh rows that must survive.
    await insertReport('revc-dev-1', 'old-1', now - 91 * DAY_MS);
    await insertReport('revc-dev-1', 'old-2', now - 100 * DAY_MS);
    await insertReport('revc-dev-2', 'old-3', now - 95 * DAY_MS);
    await insertReport('revc-dev-1', 'fresh-1', now - 1 * DAY_MS);
    await insertTelemetry('tel-old', 1, now - 91 * DAY_MS);
    await insertTelemetry('tel-fresh', 2, now - 1 * DAY_MS);

    const result = await runRetentionSweep(db, { retentionDays: 90, now: () => now, batchSize: 2 });
    assert.equal(result.otaReportsDeleted, 3);
    assert.equal(result.telemetryMessagesDeleted, 1);

    const remaining = await db.all<{ attempt_id: string }>('SELECT attempt_id FROM ota_reports ORDER BY attempt_id');
    assert.deepEqual(remaining.map((row) => row.attempt_id), ['fresh-1']);
    const telemetry = await db.all<{ message_id: string }>('SELECT message_id FROM telemetry_messages');
    assert.deepEqual(telemetry.map((row) => row.message_id), ['tel-fresh']);

    // A second sweep is a no-op.
    const again = await runRetentionSweep(db, { retentionDays: 90, now: () => now });
    assert.equal(again.otaReportsDeleted, 0);
    assert.equal(again.telemetryMessagesDeleted, 0);
  } finally {
    await app.close();
    cleanup(root);
  }
});

test('retention sweep runs at server startup against pre-existing old rows', async () => {
  const root = tempRoot('revc-sec-start-');
  const dbPath = path.join(root, 'ota.sqlite3');
  const options = {
    dbPath,
    artifactDir: path.join(root, 'artifacts'),
    serviceToken: SERVICE_TOKEN,
    devices: DEVICES,
  };
  const first = await createOtaServer(options);
  const oldReceived = Date.now() - 200 * DAY_MS;
  await first.ota.db.run(
    `INSERT INTO ota_reports (attempt_id, status, device_id, release_id, artifact_type, version, received_at_ms, report_json)
     VALUES ('stale-attempt', 'applied', 'revc-dev-1', 'rel-r', 'application', '1.0.0', ?, '{}')`,
    oldReceived,
  );
  await first.close();

  // Reopening the existing file runs the startup sweep and prunes the stale
  // row; poll because the sweep is fire-and-forget relative to resolution.
  const second = await createOtaServer(options);
  try {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const rows = await second.ota.db.all<{ attempt_id: string }>('SELECT attempt_id FROM ota_reports');
      if (rows.length === 0) break;
      if (Date.now() > deadline) {
        assert.fail(`startup sweep did not prune the stale row: ${JSON.stringify(rows)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    await second.close();
  }
  cleanup(root);
});

test('createOtaServer rejects out-of-range retentionDays', async () => {
  const root = tempRoot('revc-sec-inv-');
  try {
    await assert.rejects(
      createOtaServer({
        dbPath: path.join(root, 'ota.sqlite3'),
        artifactDir: path.join(root, 'artifacts'),
        serviceToken: SERVICE_TOKEN,
        devices: DEVICES,
        retentionDays: 0,
      }),
      /retentionDays/,
    );
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------------------
// L-S3 + schema v3: per-device ota_reports uniqueness, backward-compatible migration
// ---------------------------------------------------------------------------

test('an existing v2 SQLite database is migrated in place to the v3 per-device primary key', async () => {
  const root = tempRoot('revc-sec-v3-');
  const dbPath = path.join(root, 'ota.sqlite3');
  const legacy = new Database(dbPath);
  try {
    legacy.exec(SCHEMA_V1 + SCHEMA_V2);
    legacy.pragma('user_version = 2');
    // Recent received_at_ms: the server's M-4 startup sweep (default 90 days)
    // would otherwise legitimately prune this row before the assertion.
    legacy.prepare(
      `INSERT INTO ota_reports (attempt_id, status, device_id, release_id, artifact_type, version, received_at_ms, report_json)
       VALUES ('boot123-001', 'applied', 'revc-dev-1', 'rel-r', 'application', '1.0.0', ?, '{}')`,
    ).run(Date.now());
  } finally {
    legacy.close();
  }

  const app = await createOtaServer({
    dbPath,
    artifactDir: path.join(root, 'artifacts'),
    serviceToken: SERVICE_TOKEN,
    devices: DEVICES,
  });
  try {
    const check = new Database(dbPath, { readonly: true });
    try {
      assert.equal(check.pragma('user_version', { simple: true }), 3);
      // The pre-v3 row survived the rebuild.
      const kept = check.prepare("SELECT device_id FROM ota_reports WHERE attempt_id = 'boot123-001'").get() as { device_id: string };
      assert.equal(kept.device_id, 'revc-dev-1');
    } finally {
      check.close();
    }
    // L-S3: the same (attempt_id, status) is now allowed for a DIFFERENT device.
    await app.ota.db.run(
      `INSERT INTO ota_reports (attempt_id, status, device_id, release_id, artifact_type, version, received_at_ms, report_json)
       VALUES ('boot123-001', 'applied', 'revc-dev-2', 'rel-r', 'application', '1.0.0', ?, '{}')`,
      Date.now(),
    );
    // ... but remains unique per device.
    await assert.rejects(
      app.ota.db.run(
        `INSERT INTO ota_reports (attempt_id, status, device_id, release_id, artifact_type, version, received_at_ms, report_json)
         VALUES ('boot123-001', 'applied', 'revc-dev-1', 'rel-r', 'application', '1.0.0', ?, '{}')`,
        Date.now(),
      ),
    );
  } finally {
    await app.close();
    cleanup(root);
  }
});

test('duplicate device reports are deduplicated per device, not globally', async () => {
  const root = tempRoot('revc-sec-dup-');
  const app = await createOtaServer({
    dbPath: path.join(root, 'ota.sqlite3'),
    artifactDir: path.join(root, 'artifacts'),
    serviceToken: SERVICE_TOKEN,
    devices: DEVICES,
  });
  try {
    const image = makeImage(4096, { version: '0.2.0' });
    assert.equal(
      (await importViaHttp(app, buildManifest(image, { release_id: 'rel-dup', version: '0.2.0' }), image, SERVICE_TOKEN)).statusCode,
      201,
    );
    assert.equal(
      (await activateReleaseRequest(app, 'rel-dup', activationBody({ expected_active_version: null, partition_layout: 'legacy-c3-4m-v1' }), SERVICE_TOKEN)).statusCode,
      200,
    );
    const report = (device: (typeof DEVICES)[number], attemptId: string) => app.inject({
      method: 'POST',
      url: '/device/v1/ota/reports',
      headers: { ...deviceHeaders(device.token), 'content-type': 'application/json' },
      payload: JSON.stringify(reportBody(device, 'rel-dup', '0.2.0', { attempt_id: attemptId })),
    });

    // Firmware attempt ids are device-local: two devices MAY share one id.
    const dev1 = DEVICES[0] as NonNullable<(typeof DEVICES)[0]>;
    const dev2 = DEVICES[1] as NonNullable<(typeof DEVICES)[0]>;
    assert.equal((await report(dev1, 'shared-attempt-1')).statusCode, 200);
    assert.equal((await report(dev2, 'shared-attempt-1')).statusCode, 200);

    // The SAME device repeating its terminal report is an idempotent duplicate.
    const repeat = await report(dev1, 'shared-attempt-1');
    assert.equal(repeat.statusCode, 200);
    assert.equal((repeat.json() as { data: { result: string } }).data.result, 'duplicate');
  } finally {
    await app.close();
    cleanup(root);
  }
});

// ---------------------------------------------------------------------------
// L-S1 / L-S2: response hardening
// ---------------------------------------------------------------------------

test('unknown routes answer a generic 404 message without echoing the URL', async () => {
  const root = tempRoot('revc-sec-404-');
  const app = await createOtaServer({
    dbPath: path.join(root, 'ota.sqlite3'),
    artifactDir: path.join(root, 'artifacts'),
    serviceToken: SERVICE_TOKEN,
    devices: DEVICES,
  });
  try {
    const res = await app.inject({ method: 'GET', url: '/nope/%3Cscript%3E' });
    assert.equal(res.statusCode, 404);
    const body = res.json() as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'NOT_FOUND');
    assert.equal(body.error.message, 'no such route');
    assert.ok(!body.error.message.includes('/nope'));
  } finally {
    await app.close();
    cleanup(root);
  }
});

test('artifact downloads carry x-content-type-options: nosniff', async () => {
  const root = tempRoot('revc-sec-nosniff-');
  const app = await createOtaServer({
    dbPath: path.join(root, 'ota.sqlite3'),
    artifactDir: path.join(root, 'artifacts'),
    serviceToken: SERVICE_TOKEN,
    devices: DEVICES,
  });
  try {
    const device = DEVICES[0] as NonNullable<typeof DEVICES[0]>;
    const image = makeImage(4096, { version: '0.3.0' });
    assert.equal(
      (await importViaHttp(app, buildManifest(image, { release_id: 'rel-nosniff', version: '0.3.0' }), image, SERVICE_TOKEN)).statusCode,
      201,
    );
    assert.equal(
      (await activateReleaseRequest(app, 'rel-nosniff', activationBody({ expected_active_version: null, partition_layout: 'legacy-c3-4m-v1' }), SERVICE_TOKEN)).statusCode,
      200,
    );
    const res = await app.inject({
      method: 'GET',
      url: '/device/v1/ota/files/rel-nosniff/app.bin',
      headers: deviceHeaders(device.token),
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['content-type'], 'application/octet-stream');
  } finally {
    await app.close();
    cleanup(root);
  }
});

// ---------------------------------------------------------------------------
// config: retention_days key
// ---------------------------------------------------------------------------

test('config retention_days is optional, validated, and passed through', () => {
  const base = {
    artifact_dir: 'C:/abs/artifacts',
    service_token_file: 'C:/abs/service.token',
    devices_file: 'C:/abs/devices.json',
    listen_host: '127.0.0.1',
    listen_port: 8443,
    public_url: 'https://ota.example.com/',
    allow_loopback_reverse_proxy: true,
    db_path: 'C:/abs/ota.sqlite3',
  };
  const legacy = parseProductionConfig({ ...base }, 'config');
  assert.equal(legacy.retention_days, undefined);

  const custom = parseProductionConfig({ ...base, retention_days: 30 }, 'config');
  assert.equal(custom.retention_days, 30);

  assert.throws(() => parseProductionConfig({ ...base, retention_days: 0 }, 'config'), (err: unknown) =>
    err instanceof ConfigError && err.message.includes('retention_days'));
  assert.throws(() => parseProductionConfig({ ...base, retention_days: '30' }, 'config'), (err: unknown) =>
    err instanceof ConfigError && err.message.includes('retention_days'));
});

test('release reports endpoint stays service-authenticated and unaffected by the device limiter', async () => {
  const root = tempRoot('revc-sec-mix-');
  const app = await createOtaServer({
    dbPath: path.join(root, 'ota.sqlite3'),
    artifactDir: path.join(root, 'artifacts'),
    serviceToken: SERVICE_TOKEN,
    devices: DEVICES,
  });
  try {
    // Service-auth failures are NOT counted against the device limiter (M-2
    // scopes device authentication); three bad service tokens stay 401.
    for (let i = 0; i < 3; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/internal/v1/ota/releases/rel-x/reports',
        headers: serviceHeaders('not-the-service-token'),
      });
      assert.equal(res.statusCode, 401);
    }
    const ok = await app.inject({
      method: 'GET',
      url: '/internal/v1/ota/releases/rel-x/reports',
      headers: serviceHeaders(SERVICE_TOKEN),
    });
    assert.equal(ok.statusCode, 200);
  } finally {
    await app.close();
    cleanup(root);
  }
});
