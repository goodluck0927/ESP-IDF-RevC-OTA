/**
 * Unit tests for URL/token security rules and argument handling (no network).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CliError } from '../src/esp-image.ts';
import { isLoopbackHost, parseBaseUrl, readToken } from '../src/api.ts';
import { runCli } from '../src/cli.ts';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ota-cli-sec-'));
}

test('HTTPS URLs are accepted everywhere', () => {
  const p = parseBaseUrl('https://ota.example.com', false);
  assert.equal(p.protocol, 'https:');
  assert.equal(p.host, 'ota.example.com');
  assert.equal(p.port, '443');
});

test('plain HTTP without --dev is refused', () => {
  assert.throws(() => parseBaseUrl('http://ota.example.com', false), (err: unknown) => err instanceof CliError && err.code === 'URL_INSECURE');
});

test('plain HTTP with --dev is refused for non-loopback hosts', () => {
  assert.throws(() => parseBaseUrl('http://192.168.1.10:8433', true), (err: unknown) => err instanceof CliError && err.code === 'URL_INSECURE');
  assert.throws(() => parseBaseUrl('http://ota.example.com', true), (err: unknown) => err instanceof CliError && err.code === 'URL_INSECURE');
});

test('plain HTTP with --dev is allowed for loopback hosts', () => {
  for (const url of ['http://127.0.0.1:8433', 'http://localhost:8433', 'http://127.9.9.9', 'http://[::1]:8433']) {
    const p = parseBaseUrl(url, true);
    assert.ok(p.protocol === 'http:');
  }
});

test('URL-embedded credentials are rejected in every mode', () => {
  assert.throws(() => parseBaseUrl('https://user:pass@ota.example.com', false), (err: unknown) => err instanceof CliError && err.code === 'URL_CREDENTIALS');
  assert.throws(() => parseBaseUrl('http://token@127.0.0.1:8433', true), (err: unknown) => err instanceof CliError && err.code === 'URL_CREDENTIALS');
});

test('base URL path/query/fragment and unknown schemes are rejected', () => {
  assert.throws(() => parseBaseUrl('https://ota.example.com/api/', false), (err: unknown) => err instanceof CliError && err.code === 'URL_INVALID');
  assert.throws(() => parseBaseUrl('https://ota.example.com/?x=1', false), (err: unknown) => err instanceof CliError && err.code === 'URL_INVALID');
  assert.throws(() => parseBaseUrl('ftp://ota.example.com', false), (err: unknown) => err instanceof CliError && err.code === 'URL_SCHEME_INVALID');
  assert.throws(() => parseBaseUrl('not a url', false), (err: unknown) => err instanceof CliError && err.code === 'URL_INVALID');
});

test('token comes from file (wins) or env; empty/whitespace tokens are refused', () => {  const dir = tmpDir();
  const file = path.join(dir, 'svc.token');
  fs.writeFileSync(file, 'tok-file-123\n');
  assert.equal(readToken({ baseUrl: 'https://x', tokenFile: file, tokenEnv: 'tok-env', dev: false }), 'tok-file-123');
  assert.equal(readToken({ baseUrl: 'https://x', tokenEnv: 'tok-env', dev: false }), 'tok-env');
  assert.throws(() => readToken({ baseUrl: 'https://x', dev: false }), (err: unknown) => err instanceof CliError && err.code === 'TOKEN_MISSING');

  fs.writeFileSync(file, '  padded  \n');
  assert.throws(() => readToken({ baseUrl: 'https://x', tokenFile: file, dev: false }), (err: unknown) => err instanceof CliError && err.code === 'TOKEN_INVALID');
  fs.writeFileSync(file, 'multi\nline\n');
  assert.throws(() => readToken({ baseUrl: 'https://x', tokenFile: file, dev: false }), (err: unknown) => err instanceof CliError && err.code === 'TOKEN_INVALID');
  fs.writeFileSync(file, '\n');
  assert.throws(() => readToken({ baseUrl: 'https://x', tokenFile: file, dev: false }), (err: unknown) => err instanceof CliError && err.code === 'TOKEN_EMPTY');
});

test('--help exits 0 and mentions the phase separation', async () => {
  const r = await runCli(['--help']);
  assert.equal(r.exitCode, 0);
  assert.match(r.stdout, /pack/);
  assert.match(r.stdout, /publish/);
  assert.match(r.stdout, /activate/);
  assert.match(r.stdout, /STORED/i);
});

test('unknown command exits non-zero with usage on stderr', async () => {
  const r = await runCli(['explode']);
  assert.equal(r.exitCode, 2);
  assert.match(r.stderr, /unknown command/);
});

test('pack without required flags exits non-zero', async () => {
  // Missing required flags are usage errors → exit code 2 (same class as
  // unknown flags/commands), not a generic runtime error (1).
  const r = await runCli(['pack', '--image', 'x.bin']);
  assert.equal(r.exitCode, 2);
  assert.match(r.stderr, /ARG_MISSING/);
});

test('invalid activation_id is refused before any network call', async () => {
  const r = await runCli([
    'activate',
    '--release-id', 'rel-1',
    '--activation-id', 'NOT-A-UUID',
    '--chip', 'esp32c3',
    '--board-id', 'revc-v1',
    '--partition-layout', 'legacy-c3-4m-v1',
    '--base-url', 'https://ota.example.com',
  ]);
  assert.equal(r.exitCode, 1);
  assert.match(r.stderr, /UUID_INVALID/);
});

test('non-loopback HTTP base URL is refused even with --dev for network commands', async () => {
  const r = await runCli([
    'publish',
    '--manifest', 'm.json',
    '--image', 'app.bin',
    '--base-url', 'http://10.0.0.5:8433',
    '--dev',
  ]);
  assert.equal(r.exitCode, 1);
  assert.match(r.stderr, /URL_INSECURE/);
});

test('isLoopbackHost is a strict IP-literal/localhost check (127-prefix domains are NOT loopback)', () => {
  // Loopback: the 127.0.0.0/8 range as full IPv4 literals, plain localhost,
  // and the IPv6 loopback literal.
  for (const host of ['127.0.0.1', '127.255.255.254', '127.0.0.0', 'localhost', '::1']) {
    assert.equal(isLoopbackHost(host), true, `${host} must be loopback`);
  }
  // NOT loopback — incl. the exact review reproduction: a hostname that
  // merely starts with "127" resolves publicly and must never count.
  for (const host of ['127.not-loopback.invalid', '127.example', 'localhost.example.com', '127.0.0.256', '127.1.1', '0.0.0.0', '::2', 'fe80::1', '10.0.0.5', '']) {
    assert.equal(isLoopbackHost(host), false, `${host} must NOT be loopback`);
  }
  // The coordinator's exact reproduction, through parseBaseUrl: with --dev,
  // http://127.<domain> must still be URL_INSECURE.
  assert.throws(
    () => parseBaseUrl('http://127.not-loopback.invalid:8433', true),
    (err: unknown) => err instanceof CliError && err.code === 'URL_INSECURE',
  );
});

test('parseBaseUrl strips IPv6 brackets before the loopback check and http.request', () => {
  const p = parseBaseUrl('http://[::1]:8433', true);
  assert.equal(p.host, '::1'); // no brackets: required by http.request options
  assert.equal(p.port, '8433');
  const httpsP = parseBaseUrl('https://[2001:db8::1]', false);
  assert.equal(httpsP.host, '2001:db8::1');
});

test('URL-embedded credentials are rejected and never echoed back', async () => {
  const secret = 'hunter2-super-secret';
  const r = await runCli([
    'status', 'active',
    '--chip', 'esp32c3',
    '--board-id', 'revc-v1',
    '--partition-layout', 'legacy-c3-4m-v1',
    '--base-url', `https://user:${secret}@ota.example.com`,
  ]);
  assert.equal(r.exitCode, 1);
  assert.match(r.stderr, /URL_CREDENTIALS/);
  assert.ok(!r.stderr.includes(secret), 'the credential must not be echoed');
  assert.ok(!r.stdout.includes(secret), 'the credential must not be echoed');
});
