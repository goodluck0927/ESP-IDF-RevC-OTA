/**
 * 首轮业务影响测试补缺（2026-12-01 测试活动）。
 *
 * Gap 1：服务端此前没有任何测试收到过 `rolled_back` 终态上报——固件会发送
 *   （ota_state.c / main.c），device-api.ts 也把它按终态处理，但只有
 *   tests/m0/device-report.test.ts 固定了共享词表，服务端行为未验证。
 * Gap 2：没有测试在「备份副本」上重新拉起服务，验证激活记录与镜像字节
 *   在文件级备份恢复后仍可读（SQLite + 不可变 artifacts 目录即部署文档
 *   描述的 monitor-server 备份对象）。
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createOtaServer } from '../src/app.ts';
import {
  DEVICES,
  SERVICE_TOKEN,
  activateReleaseRequest,
  activationBody,
  buildManifest,
  deviceHeaders,
  importRelease as importViaHttp,
  makeImage,
  reportBody,
  serviceHeaders,
  sha256Hex,
} from './helpers.ts';
import type { FastifyInstance } from 'fastify';
import type { TestContext } from './helpers.ts';

const V1 = { id: 'c3-app-0.1.0', version: '0.1.0' };
const V2 = { id: 'c3-app-0.2.0', version: '0.2.0' };

/** v1 先激活（expected null），再以 v1 为前置激活 v2，模拟一次真实升级意图。 */
async function seedActiveV2(ctx: TestContext): Promise<string> {
  const image1 = makeImage(4096, { version: V1.version });
  assert.equal((await importViaHttp(ctx.app, buildManifest(image1, { release_id: V1.id, version: V1.version }), image1, ctx.serviceToken)).statusCode, 201);
  const first = await activateReleaseRequest(ctx.app, V1.id, activationBody({ expected_active_version: null, partition_layout: 'legacy-c3-4m-v1' }), ctx.serviceToken);
  assert.equal(first.statusCode, 200);
  const image2 = makeImage(4096, { version: V2.version });
  assert.equal((await importViaHttp(ctx.app, buildManifest(image2, { release_id: V2.id, version: V2.version }), image2, ctx.serviceToken)).statusCode, 201);
  const second = await activateReleaseRequest(ctx.app, V2.id, activationBody({ expected_active_version: V1.version, partition_layout: 'legacy-c3-4m-v1' }), ctx.serviceToken);
  assert.equal(second.statusCode, 200);
  return (second.json() as { data: { activation_id: string } }).data.activation_id;
}

test('rolled_back terminal report is stored, deduplicated and visible in release reports', async () => {
  const ctx = await (await import('./helpers.ts')).buildTestServer();
  try {
    const activationId = await seedActiveV2(ctx);
    const device = DEVICES[0] as NonNullable<typeof DEVICES[0]>;
    const attemptId = randomUUID();
    const base = { attempt_id: attemptId };

    const downloading = await ctx.app.inject({
      method: 'POST', url: '/device/v1/ota/reports',
      headers: { ...deviceHeaders(device.token), 'content-type': 'application/json' },
      payload: JSON.stringify(reportBody(device, V2.id, V2.version, { ...base, status: 'downloading' })),
    });
    assert.equal(downloading.statusCode, 200);
    assert.equal((downloading.json() as { data: { result: string } }).data.result, 'stored');

    // 升级失败后设备回滚到旧槽位，上报 rolled_back 终态。
    const rolled = await ctx.app.inject({
      method: 'POST', url: '/device/v1/ota/reports',
      headers: { ...deviceHeaders(device.token), 'content-type': 'application/json' },
      payload: JSON.stringify(reportBody(device, V2.id, V2.version, { ...base, status: 'rolled_back', code: 'ROLLBACK_BOOT_OLD_SLOT' })),
    });
    assert.equal(rolled.statusCode, 200);
    assert.equal((rolled.json() as { data: { result: string } }).data.result, 'stored');

    // 相同终态重复上报：幂等去重，且能查到已存在的终态。
    const rolledAgain = await ctx.app.inject({
      method: 'POST', url: '/device/v1/ota/reports',
      headers: { ...deviceHeaders(device.token), 'content-type': 'application/json' },
      payload: JSON.stringify(reportBody(device, V2.id, V2.version, { ...base, status: 'rolled_back', code: 'ROLLBACK_BOOT_OLD_SLOT' })),
    });
    assert.equal(rolledAgain.statusCode, 200);
    const dup = rolledAgain.json() as { data: { result: string; terminal_status: string } };
    assert.equal(dup.data.result, 'duplicate');
    assert.equal(dup.data.terminal_status, 'rolled_back');

    // 终态之后的迟到进度：入库但标记 late_progress，不覆盖 rolled_back。
    const late = await ctx.app.inject({
      method: 'POST', url: '/device/v1/ota/reports',
      headers: { ...deviceHeaders(device.token), 'content-type': 'application/json' },
      payload: JSON.stringify(reportBody(device, V2.id, V2.version, { ...base, status: 'pending_verify' })),
    });
    assert.equal(late.statusCode, 200);
    const lateBody = late.json() as { data: { result: string; late_progress: boolean; terminal_status: string } };
    assert.equal(lateBody.data.result, 'stored');
    assert.equal(lateBody.data.late_progress, true);
    assert.equal(lateBody.data.terminal_status, 'rolled_back');

    // 控制台读取的 release 报表里能看到 rolled_back 终态（设备实际版本的观测来源）。
    const reports = await ctx.app.inject({
      method: 'GET', url: `/internal/v1/ota/releases/${V2.id}/reports?device_id=${device.device_id}`,
      headers: serviceHeaders(ctx.serviceToken),
    });
    assert.equal(reports.statusCode, 200);
    const rows = (reports.json() as { data: { reports: { status: string }[] } }).data.reports;
    // API 契约：报表按接收时间倒序（最新在前），rolled_back 终态必须在列。
    assert.deepEqual(rows.map((r) => r.status), ['pending_verify', 'rolled_back', 'downloading']);

    // 服务端语义记录：激活指针与激活结果保持「升级意图」（v2 / activated），
    // 设备实际运行版本由 rolled_back 终态上报表达。若未来改为自动回退激活
    // 指针，这两条断言会提醒语义变更需要同步运维流程。
    const activation = await ctx.app.inject({
      method: 'GET', url: `/internal/v1/ota/activations/${activationId}`,
      headers: serviceHeaders(ctx.serviceToken),
    });
    assert.equal(activation.statusCode, 200);
    const activationData = (activation.json() as { data: { status: string; release_id: string } }).data;
    assert.equal(activationData.status, 'activated');
    assert.equal(activationData.release_id, V2.id);
    const manifest = await ctx.app.inject({
      method: 'GET',
      url: `/device/v1/ota/manifest?device_id=${device.device_id}&artifact_type=application&chip=${device.chip}&board_id=${device.board_id}&partition_layout=${device.partition_layout}`,
      headers: deviceHeaders(device.token),
    });
    assert.equal(manifest.statusCode, 200);
    assert.equal((manifest.json() as { data: { version: string } }).data.version, V2.version);
  } finally {
    await ctx.close();
  }
});

test('server reopened on a restored copy keeps activation records and artifact bytes readable', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'revc-ota-restore-a-'));
  const restoredRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'revc-ota-restore-b-'));
  let firstApp: FastifyInstance | undefined;
  let secondApp: FastifyInstance | undefined;
  try {
    const optionsFor = (dir: string) => ({
      dbPath: path.join(dir, 'ota.sqlite3'),
      artifactDir: path.join(dir, 'artifacts'),
      serviceToken: SERVICE_TOKEN,
      devices: DEVICES,
    });
    firstApp = await createOtaServer(optionsFor(root));
    const image = makeImage(4096, { version: V1.version });
    assert.equal((await importViaHttp(firstApp, buildManifest(image, { release_id: V1.id, version: V1.version }), image, SERVICE_TOKEN)).statusCode, 201);
    const activated = await activateReleaseRequest(firstApp, V1.id, activationBody({ expected_active_version: null, partition_layout: 'legacy-c3-4m-v1' }), SERVICE_TOKEN);
    assert.equal(activated.statusCode, 200);
    const activationId = (activated.json() as { data: { activation_id: string } }).data.activation_id;
    const device = DEVICES[0] as NonNullable<typeof DEVICES[0]>;
    const applied = await firstApp.inject({
      method: 'POST', url: '/device/v1/ota/reports',
      headers: { ...deviceHeaders(device.token), 'content-type': 'application/json' },
      payload: JSON.stringify(reportBody(device, V1.id, V1.version, { status: 'applied' })),
    });
    assert.equal(applied.statusCode, 200);
    await firstApp.close();
    firstApp = undefined;

    // 文件级备份恢复：整个状态目录（SQLite + 不可变镜像）复制到隔离副本。
    fs.cpSync(root, restoredRoot, { recursive: true });
    secondApp = await createOtaServer(optionsFor(restoredRoot));

    const activation = await secondApp.inject({
      method: 'GET', url: `/internal/v1/ota/activations/${activationId}`,
      headers: serviceHeaders(SERVICE_TOKEN),
    });
    assert.equal(activation.statusCode, 200);
    const activationData = (activation.json() as { data: { status: string; release_id: string; previous_version: string | null } }).data;
    assert.equal(activationData.status, 'activated');
    assert.equal(activationData.release_id, V1.id);

    const artifact = await secondApp.inject({
      method: 'GET', url: `/device/v1/ota/files/${V1.id}/app.bin`,
      headers: deviceHeaders(device.token),
    });
    assert.equal(artifact.statusCode, 200);
    assert.equal(artifact.headers['x-artifact-sha256'], sha256Hex(image));
    assert.deepEqual(Buffer.from(artifact.rawPayload), image);

    const reports = await secondApp.inject({
      method: 'GET', url: `/internal/v1/ota/releases/${V1.id}/reports?device_id=${device.device_id}`,
      headers: serviceHeaders(SERVICE_TOKEN),
    });
    assert.equal(reports.statusCode, 200);
    const rows = (reports.json() as { data: { reports: { status: string }[] } }).data.reports;
    assert.deepEqual(rows.map((r) => r.status), ['applied']);
  } finally {
    if (firstApp) await firstApp.close();
    if (secondApp) await secondApp.close();
    for (const dir of [root, restoredRoot]) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
});
