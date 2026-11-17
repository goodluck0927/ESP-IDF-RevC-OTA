/**
 * End-to-end demonstration script (evidence only): starts the real
 * monitor-server on a loopback port, then drives the CLI binary exactly the
 * way an operator would (pack -> publish -> activate -> status), and records
 * every command, exit code and (redacted) output.
 *
 * This script NEVER touches a deployed service, a real device or a serial
 * port. All images are synthetic.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createOtaServer } from '../../../apps/monitor-server/src/app.ts';
import { buildSyntheticAppImage, CHIP_ID_ESP32C3 } from '../test/helpers.ts';

// The repo root is two levels above this file (tools/ota-cli/scripts/...), so
// the demo works no matter which directory npm starts it from.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SERVICE_TOKEN = 'srv_e2e_demo_token_0123456789abcdef';
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ota-cli-e2e-'));
const lines: string[] = [];

function log(line: string): void {
  lines.push(line);
  process.stdout.write(`${line}\n`);
}

function runCli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', path.join(REPO_ROOT, 'tools/ota-cli/src/bin.ts'), ...args],
      { cwd: REPO_ROOT, env: { ...process.env } },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      err += d.toString();
    });
    child.on('close', (code) => resolve({ code: code ?? -1, out, err }));
  });
}

const app = await createOtaServer({
  dbPath: path.join(workDir, 'e2e.sqlite3'),
  artifactDir: path.join(workDir, 'artifacts'),
  serviceToken: SERVICE_TOKEN,
  devices: [
    {
      device_id: 'revc-e2e-1',
      token: 'dev_e2e_demo_token_0123456789abcdef',
      chip: 'esp32c3',
      board_id: 'revc-v1',
      partition_layout: 'legacy-c3-4m-v1',
    },
  ],
});
await app.listen({ port: 0, host: '127.0.0.1' });
const address = app.server.address();
if (address === null || typeof address === 'object' === false) {
  throw new Error('server did not bind');
}
const baseUrl = `http://127.0.0.1:${address.port}`;
log(`# e2e demo: synthetic images only, loopback server on ${baseUrl}`);

const tokenFile = path.join(workDir, 'svc.token');
fs.writeFileSync(tokenFile, `${SERVICE_TOKEN}\n`);
const imagePath = path.join(workDir, 'app.bin');
fs.writeFileSync(imagePath, buildSyntheticAppImage({ chipId: CHIP_ID_ESP32C3, version: '1.0.0' }));
const manifestPath = path.join(workDir, 'rel-e2e-1.json');
const common = ['--base-url', baseUrl, '--dev', '--token-file', tokenFile];

const steps: Array<{ name: string; args: string[] }> = [
  { name: 'pack', args: ['pack', '--image', imagePath, '--release-id', 'rel-e2e-1', '--version', '1.0.0', '--chip', 'esp32c3', '--board-id', 'revc-v1', '--partition-layout', 'legacy-c3-4m-v1', '--out', manifestPath] },
  { name: 'pack --dry-run', args: ['pack', '--image', imagePath, '--release-id', 'rel-e2e-1', '--version', '1.0.0', '--chip', 'esp32c3', '--board-id', 'revc-v1', '--partition-layout', 'legacy-c3-4m-v1', '--dry-run'] },
  { name: 'publish --dry-run', args: ['publish', '--manifest', manifestPath, '--image', imagePath, ...common, '--dry-run'] },
  { name: 'publish', args: ['publish', '--manifest', manifestPath, '--image', imagePath, ...common] },
  { name: 'activate', args: ['activate', '--release-id', 'rel-e2e-1', '--activation-id', '3f2b8c6a-11d2-4e5f-9a01-4266141740aa', '--expected-active-version', 'null', '--chip', 'esp32c3', '--board-id', 'revc-v1', '--partition-layout', 'legacy-c3-4m-v1', ...common] },
  { name: 'activate (replay, same id)', args: ['activate', '--release-id', 'rel-e2e-1', '--activation-id', '3f2b8c6a-11d2-4e5f-9a01-4266141740aa', '--expected-active-version', 'null', '--chip', 'esp32c3', '--board-id', 'revc-v1', '--partition-layout', 'legacy-c3-4m-v1', ...common] },
  { name: 'activate (CAS conflict)', args: ['activate', '--release-id', 'rel-e2e-1', '--activation-id', '3f2b8c6a-11d2-4e5f-9a01-4266141740bb', '--expected-active-version', '9.9.9', '--chip', 'esp32c3', '--board-id', 'revc-v1', '--partition-layout', 'legacy-c3-4m-v1', ...common] },
  { name: 'status activation', args: ['status', 'activation', '--activation-id', '3f2b8c6a-11d2-4e5f-9a01-4266141740aa', ...common] },
  { name: 'status active', args: ['status', 'active', '--chip', 'esp32c3', '--board-id', 'revc-v1', '--partition-layout', 'legacy-c3-4m-v1', ...common] },
];

const summary: string[] = [];
for (const step of steps) {
  const r = await runCli(step.args);
  log('');
  log(`$ revc-ota ${step.args.filter((a) => !a.includes(tokenFile) && a !== tokenFile).join(' ')}`);
  log(`# exit code: ${r.code}`);
  const body = (r.out + r.err).replaceAll(tokenFile, '<token-file>');
  log(body.trim());
  summary.push(`${step.name}: exit=${r.code}`);
}
log('');
log('## summary');
for (const s of summary) {
  log(s);
}

await app.close();
fs.rmSync(workDir, { recursive: true, force: true });
