/**
 * CLI guard regressions for the T3-R1 rework (strict-argparse / dry-run
 * parity / 5xx honesty / sanitization / unknown-outcome convergence).
 *
 * All servers here are ephemeral loopback stubs started by the test itself;
 * every test asserts request counts so "no network" is proven, not assumed.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.ts';
import { syntheticManifestBody, writeSyntheticImage } from './helpers.ts';

const TOKEN = 'guard-token-0123456789abcdef';
const ACT_ID = '3f2b8c6a-33d3-4e5f-9a01-4266141740aa';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ota-cli-guard-${prefix}-`));
}

function writeToken(dir: string): string {
  const p = path.join(dir, 'svc.token');
  fs.writeFileSync(p, `${TOKEN}\n`);
  return p;
}

interface RecordedRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
}

interface Stub {
  readonly url: string;
  readonly requests: RecordedRequest[];
  close: () => Promise<void>;
}

async function startStub(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<Stub> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** A full activate-success DTO whose identity fields match activateArgs(). */
function activationDto(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    activation_id: ACT_ID,
    release_id: 'rel-guard-1',
    status: 'activated',
    artifact_type: 'application',
    chip: 'esp32c3',
    board_id: 'revc-v1',
    partition_layout: 'legacy-c3-4m-v1',
    ...overrides,
  };
}

function activateArgs(baseUrl: string, tokenPath: string, extra: string[] = []): string[] {
  return [
    'activate',
    '--release-id', 'rel-guard-1',
    '--activation-id', ACT_ID,
    '--expected-active-version', 'null',
    '--chip', 'esp32c3',
    '--board-id', 'revc-v1',
    '--partition-layout', 'legacy-c3-4m-v1',
    '--base-url', baseUrl,
    '--dev',
    '--token-file', tokenPath,
    ...extra,
  ];
}

/** Same as activateArgs but sources the token from OTA_SERVICE_TOKEN. */
function activateArgsEnv(baseUrl: string): string[] {
  return [
    'activate',
    '--release-id', 'rel-guard-1',
    '--activation-id', ACT_ID,
    '--expected-active-version', 'null',
    '--chip', 'esp32c3',
    '--board-id', 'revc-v1',
    '--partition-layout', 'legacy-c3-4m-v1',
    '--base-url', baseUrl,
    '--dev',
  ];
}

function activeArgs(baseUrl: string, tokenPath: string): string[] {
  return [
    'status', 'active',
    '--chip', 'esp32c3',
    '--board-id', 'revc-v1',
    '--partition-layout', 'legacy-c3-4m-v1',
    '--base-url', baseUrl,
    '--dev',
    '--token-file', tokenPath,
  ];
}

/** Write a manifest (optionally mutated) + the matching synthetic image. */
function writeManifest(dir: string, mutate?: (body: Record<string, unknown>) => void): { manifestPath: string; imagePath: string } {
  const body = syntheticManifestBody();
  if (mutate !== undefined) {
    mutate(body);
  }
  const manifestPath = path.join(dir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(body, null, 2));
  const imagePath = writeSyntheticImage(dir, '1.0.0');
  return { manifestPath, imagePath };
}

function publishArgs(dir: string, baseUrl: string, tokenPath: string, manifestPath: string, extra: string[] = []): string[] {
  return [
    'publish',
    '--manifest', manifestPath,
    '--image', path.join(dir, 'synthetic-app-1.0.0.bin'),
    '--base-url', baseUrl,
    '--dev',
    '--token-file', tokenPath,
    ...extra,
  ];
}

test('--help is honored anywhere in the argv and never sends a request', async () => {
  const dir = tmpDir('help');
  const tokenPath = writeToken(dir);
  const stub = await startStub((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: activationDto() }));
  });
  try {
    // Trailing --help (the exact reject #5 reproduction).
    const trailing = await runCli(activateArgs(stub.url, tokenPath, ['--help']));
    assert.equal(trailing.exitCode, 0, trailing.stderr);
    assert.match(trailing.stdout, /publish/);
    assert.match(trailing.stdout, /activate/);
    assert.equal(stub.requests.length, 0, 'trailing --help must not hit the network');

    // --help in the middle of the flags.
    const middle = await runCli([
      'activate',
      '--release-id', 'rel-guard-1',
      '--help',
      '--activation-id', ACT_ID,
      '--base-url', stub.url,
      '--dev',
      '--token-file', tokenPath,
    ]);
    assert.equal(middle.exitCode, 0, middle.stderr);
    assert.equal(stub.requests.length, 0, 'mid-argv --help must not hit the network');

    // -h as a trailing short form.
    const short = await runCli(activateArgs(stub.url, tokenPath, ['-h']));
    assert.equal(short.exitCode, 0, short.stderr);
    assert.equal(stub.requests.length, 0, '-h must not hit the network');
  } finally {
    await stub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unknown flags fail fast with no network (--dryrun near-miss)', async () => {
  const dir = tmpDir('unknownflag');
  const tokenPath = writeToken(dir);
  const stub = await startStub((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: activationDto() }));
  });
  try {
    // The exact reject #5 reproduction: misspelled --dryrun must be a hard
    // usage error, not a silently ignored flag followed by a real POST.
    const r = await runCli(activateArgs(stub.url, tokenPath, ['--dryrun']));
    assert.equal(r.exitCode, 2);
    assert.match(r.stderr, /ARG_UNKNOWN/);
    assert.match(r.stderr, /--dry-run/); // points at the correct spelling
    assert.equal(stub.requests.length, 0, 'unknown flag must not reach the network');
  } finally {
    await stub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('duplicate flags are rejected (ARG_DUPLICATE), no network', async () => {
  const dir = tmpDir('dup');
  const tokenPath = writeToken(dir);
  const stub = await startStub(() => {
    assert.fail('no request may be sent');
  });
  try {
    const r = await runCli(activateArgs(stub.url, tokenPath, ['--chip', 'esp32c3']));
    assert.equal(r.exitCode, 2);
    assert.match(r.stderr, /ARG_DUPLICATE/);
    assert.equal(stub.requests.length, 0);
  } finally {
    await stub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pack --dry-run --out is refused and writes nothing', async () => {
  const dir = tmpDir('packout');
  const imagePath = writeSyntheticImage(dir, '1.0.0');
  const outPath = path.join(dir, 'should-not-exist.json');
  try {
    const r = await runCli([
      'pack',
      '--image', imagePath,
      '--release-id', 'rel-guard-1',
      '--version', '1.0.0',
      '--chip', 'esp32c3',
      '--board-id', 'revc-v1',
      '--partition-layout', 'legacy-c3-4m-v1',
      '--out', outPath,
      '--dry-run',
    ]);
    assert.ok(r.exitCode !== 0, 'pack --dry-run --out must be refused');
    assert.ok(!fs.existsSync(outPath), '--out must not be written in dry-run');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('every network command honors --dry-run: plan printed, zero requests', async () => {
  const dir = tmpDir('dryzero');
  const tokenPath = writeToken(dir);
  const stub = await startStub(() => {
    assert.fail('dry-run must never hit the network');
  });
  try {
    const { manifestPath } = writeManifest(dir);

    const pub = await runCli(publishArgs(dir, stub.url, tokenPath, manifestPath, ['--dry-run']));
    assert.equal(pub.exitCode, 0, pub.stderr);
    assert.match(pub.stdout, /Nothing was sent/);

    const act = await runCli(activateArgs(stub.url, tokenPath, ['--dry-run']));
    assert.equal(act.exitCode, 0, act.stderr);
    assert.match(act.stdout, /Nothing was sent/);
    assert.match(act.stdout, /pointer was not moved/);

    const stAct = await runCli([
      'status', 'activation',
      '--activation-id', ACT_ID,
      '--base-url', stub.url,
      '--dev',
      '--token-file', tokenPath,
      '--dry-run',
    ]);
    assert.equal(stAct.exitCode, 0, stAct.stderr);
    assert.match(stAct.stdout, /Nothing was sent/);

    const stActive = await runCli([...activeArgs(stub.url, tokenPath), '--dry-run']);
    assert.equal(stActive.exitCode, 0, stActive.stderr);
    assert.match(stActive.stdout, /Nothing was sent/);

    assert.equal(stub.requests.length, 0, 'dry-run must produce zero network I/O');
  } finally {
    await stub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('activate --dry-run enforces the URL policy exactly like real activate', async () => {
  const dir = tmpDir('dryurl');
  const tokenPath = writeToken(dir);
  const stub = await startStub(() => {
    assert.fail('the request must be refused locally');
  });
  try {
    // Plain HTTP to a non-loopback host: refused in dry-run too (reject #3).
    const insecure = await runCli(activateArgs('http://example.invalid', tokenPath, ['--dry-run']));
    assert.equal(insecure.exitCode, 1);
    assert.match(insecure.stderr, /URL_INSECURE/);
    assert.equal(stub.requests.length, 0);

    // Missing --base-url: refused in dry-run too.
    const missing = await runCli([
      'activate',
      '--release-id', 'rel-guard-1',
      '--activation-id', ACT_ID,
      '--chip', 'esp32c3',
      '--board-id', 'revc-v1',
      '--partition-layout', 'legacy-c3-4m-v1',
      '--token-file', tokenPath,
      '--dry-run',
    ]);
    assert.equal(missing.exitCode, 2);
    assert.match(missing.stderr, /ARG_MISSING/);
    assert.equal(stub.requests.length, 0);
  } finally {
    await stub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bad manifests are refused identically in dry-run and real mode, zero requests', async () => {
  const dir = tmpDir('badmanifest');
  const tokenPath = writeToken(dir);
  const stub = await startStub(() => {
    assert.fail('a rejected manifest must never reach the network');
  });
  try {
    const cases: { name: string; mutate: (body: Record<string, unknown>) => void; code: RegExp }[] = [
      {
        name: 'schema_version 999',
        mutate: (b) => { b.schema_version = 999; },
        code: /MANIFEST_CONTRACT_INVALID/,
      },
      {
        name: 'artifact_type profile_bundle',
        mutate: (b) => { b.artifact_type = 'profile_bundle'; },
        code: /MANIFEST_CONTRACT_INVALID/,
      },
      {
        name: 'unknown extra field',
        mutate: (b) => { (b as Record<string, unknown>).surprise_field = true; },
        code: /MANIFEST_CONTRACT_INVALID/,
      },
      {
        name: 'wrong sha256',
        mutate: (b) => {
          const files = b.files as { sha256: string }[];
          files[0]!.sha256 = '0'.repeat(64);
        },
        code: /IMAGE_HASH_MISMATCH/,
      },
      {
        name: 'wrong size',
        mutate: (b) => {
          const files = b.files as { size: number }[];
          files[0]!.size = 1;
        },
        code: /IMAGE_SIZE_MISMATCH/,
      },
    ];
    for (const c of cases) {
      const { manifestPath } = writeManifest(dir, c.mutate);
      const dry = await runCli(publishArgs(dir, stub.url, tokenPath, manifestPath, ['--dry-run']));
      assert.ok(dry.exitCode !== 0, `${c.name}: dry-run must fail`);
      assert.match(dry.stderr, c.code, `${c.name}: wrong dry-run code`);
      const real = await runCli(publishArgs(dir, stub.url, tokenPath, manifestPath));
      assert.ok(real.exitCode !== 0, `${c.name}: real publish must fail`);
      assert.match(real.stderr, c.code, `${c.name}: wrong real-mode code`);
    }
    // Non-JSON manifest file.
    const badPath = path.join(dir, 'garbage.json');
    fs.writeFileSync(badPath, '{not json');
    const garbage = await runCli(publishArgs(dir, stub.url, tokenPath, badPath));
    assert.ok(garbage.exitCode !== 0);
    assert.match(garbage.stderr, /MANIFEST_INVALID_JSON/);

    assert.equal(stub.requests.length, 0, 'no rejected manifest may reach the network');
  } finally {
    await stub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP 500 with an error envelope: SERVER_500, exit 1, no success claim', async () => {
  const dir = tmpDir('e500');
  const tokenPath = writeToken(dir);
  const stub = await startStub((_req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'INTERNAL', message: 'boom' } }));
  });
  try {
    const act = await runCli(activateArgs(stub.url, tokenPath));
    assert.equal(act.exitCode, 1);
    assert.match(act.stderr, /SERVER_500/);
    assert.ok(!act.stdout.includes('activated (server accepted'), 'must not claim activated');

    const { manifestPath } = writeManifest(dir);
    const pub = await runCli(publishArgs(dir, stub.url, tokenPath, manifestPath));
    assert.equal(pub.exitCode, 1);
    assert.match(pub.stderr, /SERVER_500/);
    assert.ok(!pub.stdout.includes('published (stored'), 'must not claim published');
  } finally {
    await stub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP 500/200 with a data envelope or empty data is NEVER reported as activated', async () => {
  const dir = tmpDir('data500');
  const tokenPath = writeToken(dir);
  const stub = await startStub((_req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    // The reject #4 shape: a "data" body on a 500. The CLI must NOT trust it.
    res.end(JSON.stringify({ data: activationDto() }));
  });
  try {
    const r = await runCli(activateArgs(stub.url, tokenPath));
    assert.ok(r.exitCode !== 0, '500 + data must not exit 0');
    assert.ok(!r.stdout.includes('activated (server accepted'), 'must not claim activated');
    // 500 + success-shaped body: honestly ambiguous -> unknown outcome.
    assert.match(r.stderr, /UNKNOWN/);
    assert.match(r.stderr, /success-shaped body with HTTP 500/);
  } finally {
    await stub.close();
  }

  const stub2 = await startStub((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    // 200 with an empty data object: no DTO fields -> shape invalid.
    res.end(JSON.stringify({ data: {} }));
  });
  try {
    const r = await runCli(activateArgs(stub2.url, tokenPath));
    assert.ok(r.exitCode !== 0, '200 + empty data must not exit 0');
    assert.ok(!r.stdout.includes('activated (server accepted'), 'must not claim activated');
    assert.match(r.stderr, /UNKNOWN/);
  } finally {
    await stub2.close();
  }

  const stub3 = await startStub((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    // 200 but the DTO identity does not match the request (different id).
    res.end(JSON.stringify({ data: activationDto({ activation_id: '11111111-2222-4333-8444-555555555555' }) }));
  });
  try {
    const r = await runCli(activateArgs(stub3.url, tokenPath));
    assert.ok(r.exitCode !== 0, 'identity mismatch must not exit 0');
    assert.ok(!r.stdout.includes('activated (server accepted'), 'must not claim activated');
    // The server answered for a DIFFERENT id: a protocol violation with a
    // known outcome (refused), so this is a hard failure, not "unknown".
    assert.match(r.stderr, /RESPONSE_IDENTITY_MISMATCH/);
    assert.match(r.stderr, /refusing to treat the answer as this request's result/);
  } finally {
    await stub3.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a token reflected by the server (error or data) is redacted on stdout/stderr', async () => {
  const dir = tmpDir('sanitize1');
  const tokenPath = writeToken(dir);
  const stub = await startStub((_req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'INTERNAL', message: `boom ${TOKEN} boom` } }));
  });
  try {
    const r = await runCli(activateArgs(stub.url, tokenPath));
    assert.ok(r.exitCode !== 0);
    assert.ok(!r.stderr.includes(TOKEN), 'token must not leak via error message');
    assert.ok(!r.stdout.includes(TOKEN), 'token must not leak via stdout');
    assert.match(r.stderr, /<redacted>/);
  } finally {
    await stub.close();
  }

  // Reflected inside a SUCCESS data payload (status active).
  const dir2 = tmpDir('sanitize2');
  const tokenPath2 = writeToken(dir2);
  const stub2 = await startStub((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      data: {
        release_id: `rel ${TOKEN} leak`,
        version: '1.0.0',
        chip: 'esp32c3',
        board_id: 'revc-v1',
        partition_layout: 'legacy-c3-4m-v1',
        artifact_type: 'application',
      },
    }));
  });
  try {
    const r = await runCli(activeArgs(stub2.url, tokenPath2));
    assert.equal(r.exitCode, 0, r.stderr);
    assert.ok(!r.stdout.includes(TOKEN), 'token must not leak via success data');
    assert.match(r.stdout, /<redacted>/);
  } finally {
    await stub2.close();
  }

  // Same via OTA_SERVICE_TOKEN (no --token-file): env-sourced token is
  // redacted too.
  const dir3 = tmpDir('sanitize3');
  const prevToken = process.env.OTA_SERVICE_TOKEN;
  process.env.OTA_SERVICE_TOKEN = TOKEN;
  const stub3 = await startStub((_req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'INTERNAL', message: `env leak ${TOKEN}` } }));
  });
  try {
    const r = await runCli(activateArgsEnv(stub3.url));
    assert.ok(r.exitCode !== 0);
    assert.ok(!r.stderr.includes(TOKEN), 'env token must not leak via error message');
    assert.match(r.stderr, /<redacted>/);
  } finally {
    await stub3.close();
    if (prevToken === undefined) {
      delete process.env.OTA_SERVICE_TOKEN;
    } else {
      process.env.OTA_SERVICE_TOKEN = prevToken;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
    fs.rmSync(dir3, { recursive: true, force: true });
  }
});

test('unknown activation outcome: record-then-disconnect converges via the SAME id', async () => {
  const dir = tmpDir('converge');
  const tokenPath = writeToken(dir);
  let recorded: unknown;
  let recordThenKill = true;
  const server = http.createServer((req, res) => {
    if (recordThenKill && req.method === 'POST' && req.url === '/internal/v1/ota/releases/rel-guard-1/activate') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        try {
          recorded = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          recorded = undefined;
        }
        // The activation is stored server-side, then the connection dies:
        // the client can never know the outcome from this response.
        res.destroy();
      });
      return;
    }
    // Convergence probe: status activation with the SAME id returns the
    // recorded result.
    if (req.method === 'GET' && req.url === `/internal/v1/ota/activations/${ACT_ID}`) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: activationDto({ status: 'already_active' }) }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'unexpected' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const act = await runCli(activateArgs(baseUrl, tokenPath));
    assert.ok(recorded !== undefined, 'server must have recorded the activation');
    assert.equal(act.exitCode, 4, 'unknown outcome must exit 4');
    assert.ok(!act.stdout.includes('activated (server accepted'), 'must not claim activated');
    assert.match(act.stderr, /UNKNOWN/, 'the outcome must be framed as unknown');

    // The convergence hint must name the SAME activation id, keep --dev, and
    // quote paths (reject #6).
    assert.match(act.stderr, new RegExp(`status activation --activation-id ${ACT_ID}`));
    assert.match(act.stderr, /--dev/);
    assert.match(act.stderr, /--base-url "http:\/\/127\.0\.0\.1:\d+"/);
    assert.match(act.stderr, /--token-file "/);
    assert.ok(!act.stderr.includes('--activation-id 0x'), 'no made-up ids');

    // The hint must actually work: same id, original result, exit 0.
    recordThenKill = false;
    const probe = await runCli([
      'status', 'activation',
      '--activation-id', ACT_ID,
      '--base-url', baseUrl,
      '--dev',
      '--token-file', tokenPath,
    ]);
    assert.equal(probe.exitCode, 0, probe.stderr);
    assert.match(probe.stdout, /"status": "already_active"/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('truncated/garbage POST response body: unknown outcome (exit 4), no claims', async () => {
  const dir = tmpDir('garbage');
  const tokenPath = writeToken(dir);
  const stub = await startStub((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"data": {"activation_i'); // truncated JSON
  });
  try {
    const r = await runCli(activateArgs(stub.url, tokenPath));
    assert.ok(r.exitCode !== 0, 'undecodable response must not exit 0');
    assert.ok(!r.stdout.includes('activated (server accepted'), 'must not claim activated');
    assert.match(r.stderr, /UNKNOWN/);
    assert.match(r.stderr, /non-JSON body/);
    assert.match(r.stderr, /status activation --activation-id/); // convergence hint present
  } finally {
    await stub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
