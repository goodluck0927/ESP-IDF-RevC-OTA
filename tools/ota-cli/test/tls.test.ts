/**
 * TLS trust tests: a self-hosted HTTPS endpoint with a certificate signed by
 * a THROWAWAY test CA (generated locally with openssl, never a real CA) must
 * be REJECTED by default, and accepted only when NODE_EXTRA_CA_CERTS
 * explicitly trusts that CA in a fresh child process. TLS verification is
 * never disabled anywhere.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli.ts';
import { generateEphemeralTls } from './ephemeral-tls.ts';

const TOKEN = 'tls-token-0123456789abcdef';
const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDir = path.join(pkgDir, 'test', 'fixtures', 'tls');

function writeToken(dir: string): string {
  const p = path.join(dir, 'svc.token');
  fs.writeFileSync(p, `${TOKEN}\n`);
  return p;
}

function activeDtoJson(): string {
  return JSON.stringify({
    data: {
      release_id: 'rel-tls-1',
      version: '1.0.0',
      chip: 'esp32c3',
      board_id: 'revc-v1',
      partition_layout: 'legacy-c3-4m-v1',
      artifact_type: 'application',
    },
  });
}

interface TlsStub {
  readonly url: string;
  close: () => Promise<void>;
}

async function startTlsStub(material: { cert: Buffer; key: Buffer }): Promise<TlsStub> {
  const server = https.createServer(
    { cert: material.cert, key: material.key },
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(activeDtoJson());
    },
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    url: `https://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('TLS material is generated without committed fixtures and generation failures fail closed', () => {
  for (const fixtureName of [
    'ca.key',
    'ca.pem',
    'ca.srl',
    'server-ext.cnf',
    'server.csr',
    'server.key',
    'server.pem',
  ]) {
    assert.equal(fs.existsSync(path.join(fixtureDir, fixtureName)), false, `${fixtureName} must not be committed`);
  }
  const failurePrefix = `revc-ota-tls-fail-${process.pid}-`;
  assert.throws(
    () => generateEphemeralTls({
      temporaryDirectoryPrefix: failurePrefix,
      commandRunner: () => {
        throw new Error('simulated OpenSSL failure');
      },
    }),
    /simulated OpenSSL failure/,
  );
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((entry) => entry.startsWith(failurePrefix)), []);
});

function activeArgs(baseUrl: string, tokenPath: string): string[] {
  return [
    'status', 'active',
    '--chip', 'esp32c3',
    '--board-id', 'revc-v1',
    '--partition-layout', 'legacy-c3-4m-v1',
    '--base-url', baseUrl,
    '--token-file', tokenPath,
  ];
}

test('the CLI source never disables TLS verification', () => {
  // Strip comments first: the source legitimately *documents* that it never
  // sets these options, and that prose must not trip the check.
  const strip = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  for (const src of ['src/api.ts', 'src/cli.ts']) {
    const text = strip(fs.readFileSync(path.join(pkgDir, src), 'utf8'));
    assert.ok(!/rejectUnauthorized\s*:\s*false/.test(text), `${src} must not set rejectUnauthorized:false`);
    assert.ok(!/NODE_TLS_REJECT_UNAUTHORIZED/.test(text), `${src} must not touch NODE_TLS_REJECT_UNAUTHORIZED`);
    assert.ok(!/\bca\s*:/.test(text), `${src} must not pass a custom ca option`);
    assert.ok(!/https\.request\(/.test(text) || !/rejectUnauthorized/.test(text), `${src} must not pass rejectUnauthorized at all`);
  }
});

test('an untrusted TLS certificate is rejected by default (no success, structured failure)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ota-cli-tls-a-'));
  const material = generateEphemeralTls();
  try {
    const tokenPath = writeToken(dir);
    const stub = await startTlsStub(material);
    try {
      const r = await runCli(activeArgs(stub.url, tokenPath));
      assert.ok(r.exitCode !== 0, 'untrusted cert must not lead to success');
      assert.ok(!r.stdout.includes('"release_id"'), 'no data may be shown from an untrusted endpoint');
      assert.match(r.stderr, /CERT|TLS|certificate/i);
    } finally {
      await stub.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    material.cleanup();
  }
});

test('NODE_EXTRA_CA_CERTS trusts the throwaway CA in a fresh child process (real HTTPS round-trip)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ota-cli-tls-b-'));
  const material = generateEphemeralTls();
  try {
    const tokenPath = writeToken(dir);
    const stub = await startTlsStub(material);
    try {
      const child = spawn(
        process.execPath,
        [
          '--import', 'tsx', 'src/bin.ts',
          ...activeArgs(stub.url, tokenPath),
        ],
        {
          cwd: pkgDir,
          env: { ...process.env, NODE_EXTRA_CA_CERTS: material.caPath },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
        child.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
        child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
      });
      assert.equal(result.code, 0, `child failed: ${result.stderr}`);
      assert.ok(!result.stdout.includes(TOKEN), 'token must not leak');
      assert.match(result.stdout, /"release_id": "rel-tls-1"/);
    } finally {
      await stub.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    material.cleanup();
  }
});
