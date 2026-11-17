/**
 * Network robustness: timeouts, malformed responses, non-JSON bodies, and
 * the second partition layout end-to-end (revc-4m-v1). All servers here are
 * ephemeral loopback stubs started by the test itself.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createOtaApiClient } from '../src/api.ts';
import { runCli } from '../src/cli.ts';
import { writeSyntheticImage } from './helpers.ts';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ota-cli-net-'));
}

interface Stub {
  readonly url: string;
  close: () => Promise<void>;
}

async function startStub(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<Stub> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function writeToken(dir: string): string {
  const p = path.join(dir, 'svc.token');
  fs.writeFileSync(p, 'stub-token-value\n');
  return p;
}

test('network timeout is reported as TIMEOUT and exits non-zero', async () => {
  const dir = tmpDir();
  const stub = await startStub(() => {
    /* never respond -> the client must time out */
  });
  try {
    const client = createOtaApiClient({
      baseUrl: stub.url,
      tokenFile: writeToken(dir),
      dev: true,
      timeoutMs: 300,
    });
    await assert.rejects(
      () => client.getActive({ chip: 'esp32c3', boardId: 'revc-v1', partitionLayout: 'legacy-c3-4m-v1' }),
      (err: unknown) => err instanceof Error && /TIMEOUT/.test((err as { code?: string }).code ?? ''),
    );

    const cli = await runCli([
      'status', 'active',
      '--chip', 'esp32c3',
      '--board-id', 'revc-v1',
      '--partition-layout', 'legacy-c3-4m-v1',
      '--base-url', stub.url,
      '--dev',
      '--token-file', writeToken(dir),
      '--timeout-ms', '300',
    ]);
    assert.equal(cli.exitCode, 1);
    assert.match(cli.stderr, /TIMEOUT/);
  } finally {
    await stub.close();
  }
});

test('non-JSON response body is refused (RESPONSE_NOT_JSON)', async () => {
  const dir = tmpDir();
  const stub = await startStub((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html>not json</html>');
  });
  try {
    const client = createOtaApiClient({ baseUrl: stub.url, tokenFile: writeToken(dir), dev: true });
    await assert.rejects(
      () => client.getActivation('3f2b8c6a-11d2-4e5f-9a01-4266141740aa'),
      (err: unknown) => err instanceof Error && /RESPONSE_NOT_JSON/.test((err as { code?: string }).code ?? ''),
    );
  } finally {
    await stub.close();
  }
});

test('JSON body with an unexpected envelope is refused (RESPONSE_SHAPE_INVALID)', async () => {
  const dir = tmpDir();
  const stub = await startStub((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ unexpected: true, result: 'maybe' }));
  });
  try {
    const client = createOtaApiClient({ baseUrl: stub.url, tokenFile: writeToken(dir), dev: true });
    await assert.rejects(
      () => client.getActivation('3f2b8c6a-11d2-4e5f-9a01-4266141740aa'),
      (err: unknown) => err instanceof Error && /RESPONSE_SHAPE_INVALID/.test((err as { code?: string }).code ?? ''),
    );
  } finally {
    await stub.close();
  }
});

test('the X-Service-Token header carries the token; the URL never does', async () => {
  const dir = tmpDir();
  const tokenPath = writeToken(dir);
  let seenHeader: string | string[] | undefined;
  let seenUrl: string | undefined;
  const stub = await startStub((req, res) => {
    seenHeader = req.headers['x-service-token'];
    seenUrl = req.url;
    res.writeHead(200, { 'content-type': 'application/json' });
    // Full identity DTO: getActive cross-checks every field against the query.
    res.end(JSON.stringify({
      data: {
        release_id: 'rel-1',
        version: '1.0.0',
        chip: 'esp32c3',
        board_id: 'revc-v1',
        partition_layout: 'legacy-c3-4m-v1',
        artifact_type: 'application',
      },
    }));
  });
  try {
    const client = createOtaApiClient({ baseUrl: stub.url, tokenFile: tokenPath, dev: true });
    await client.getActive({ chip: 'esp32c3', boardId: 'revc-v1', partitionLayout: 'legacy-c3-4m-v1' });
    assert.equal(seenHeader, 'stub-token-value');
    assert.ok(seenUrl !== undefined && !seenUrl.includes('stub-token-value'));
    assert.ok(seenUrl?.startsWith('/internal/v1/ota/active?'), `unexpected path ${seenUrl}`);
  } finally {
    await stub.close();
  }
});

test('the revc-4m-v1 layout is a separate target with its own active pointer', async () => {
  const dir = tmpDir();
  // Use the real server for the second layout to prove the two layouts never
  // share an active pointer.
  const { createOtaServer } = await import('../../../apps/monitor-server/src/app.ts');
  const app = await createOtaServer({
    dbPath: path.join(dir, 'it2.sqlite3'),
    artifactDir: path.join(dir, 'artifacts'),
    serviceToken: 'srv_layouttesttoken_0123456789',
    devices: [
      {
        device_id: 'revc-it-2',
        token: 'dev_layouttesttoken_0123456789ab',
        chip: 'esp32c3',
        board_id: 'revc-v1',
        partition_layout: 'revc-4m-v1',
      },
    ],
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  assert.ok(address !== null && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const tokenPath = path.join(dir, 'svc.token');
  fs.writeFileSync(tokenPath, 'srv_layouttesttoken_0123456789\n');

  try {
    const imagePath = writeSyntheticImage(dir, '2.0.0');
    const pack = await runCli([
      'pack',
      '--image', imagePath,
      '--release-id', 'rel-layout-2',
      '--version', '2.0.0',
      '--chip', 'esp32c3',
      '--board-id', 'revc-v1',
      '--partition-layout', 'revc-4m-v1',
      '--out', path.join(dir, 'rel-layout-2.json'),
    ]);
    assert.equal(pack.exitCode, 0, pack.stderr);

    const publish = await runCli([
      'publish',
      '--manifest', path.join(dir, 'rel-layout-2.json'),
      '--image', imagePath,
      '--base-url', baseUrl,
      '--dev',
      '--token-file', tokenPath,
    ]);
    assert.equal(publish.exitCode, 0, publish.stderr);

    const activate = await runCli([
      'activate',
      '--release-id', 'rel-layout-2',
      '--activation-id', '3f2b8c6a-22d3-4e5f-9a01-4266141740aa',
      '--expected-active-version', 'null',
      '--chip', 'esp32c3',
      '--board-id', 'revc-v1',
      '--partition-layout', 'revc-4m-v1',
      '--base-url', baseUrl,
      '--dev',
      '--token-file', tokenPath,
    ]);
    assert.equal(activate.exitCode, 0, activate.stderr);

    const activeRevc = await runCli([
      'status', 'active',
      '--chip', 'esp32c3',
      '--board-id', 'revc-v1',
      '--partition-layout', 'revc-4m-v1',
      '--base-url', baseUrl,
      '--dev',
      '--token-file', tokenPath,
    ]);
    assert.equal(activeRevc.exitCode, 0, activeRevc.stderr);
    assert.match(activeRevc.stdout, /"release_id": "rel-layout-2"/);

    // The legacy layout must still have NO active pointer: the layouts are
    // distinct compatibility targets and never share one.
    const activeLegacy = await runCli([
      'status', 'active',
      '--chip', 'esp32c3',
      '--board-id', 'revc-v1',
      '--partition-layout', 'legacy-c3-4m-v1',
      '--base-url', baseUrl,
      '--dev',
      '--token-file', tokenPath,
    ]);
    assert.equal(activeLegacy.exitCode, 1);
    assert.match(activeLegacy.stderr, /ACTIVE_NOT_FOUND|SERVER_404/);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('IPv6 loopback [::1] is allowed with --dev and reaches the server', async (t) => {
  const dir = tmpDir();
  const tokenPath = writeToken(dir);
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      data: {
        release_id: 'rel-v6',
        version: '1.0.0',
        chip: 'esp32c3',
        board_id: 'revc-v1',
        partition_layout: 'legacy-c3-4m-v1',
        artifact_type: 'application',
      },
    }));
  });
  // Bind may be unavailable on stripped-down hosts; skip cleanly in that case.
  let bound = true;
  await new Promise<void>((resolve) => {
    server.once('error', () => {
      bound = false;
      resolve();
    });
    server.listen(0, '::1', () => resolve());
  });
  if (!bound) {
    server.close();
    t.skip('IPv6 loopback unavailable on this host');
    return;
  }
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  try {
    // Brackets in the URL are required by WHATWG URL parsing; the client must
    // strip them before http.request and treat ::1 as loopback for --dev.
    const r = await runCli([
      'status', 'active',
      '--chip', 'esp32c3',
      '--board-id', 'revc-v1',
      '--partition-layout', 'legacy-c3-4m-v1',
      '--base-url', `http://[::1]:${address.port}`,
      '--dev',
      '--token-file', tokenPath,
    ]);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stdout, /"release_id": "rel-v6"/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
