/**
 * Symlink-guard branch tests. The artifact storage refuses to follow a
 * symlink planted in place of a release directory. Windows without Developer
 * Mode / administrator privilege cannot create symlinks (SeCreateSymbolicLink
 * privilege), so the tests self-probe and skip with the exact platform
 * blocker instead of forcing a brittle test.
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildTestServer, importRelease as importViaHttp, makeImage, buildManifest, makeTempDir } from './helpers.ts';
import { moveStagedFile } from '../src/artifacts.ts';
import { OtaError } from '../src/errors.ts';

function probeSymlinkSupport(): { skip: false } | { skip: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'revc-symlink-probe-'));
  try {
    const target = path.join(root, 'target');
    fs.mkdirSync(target);
    const link = path.join(root, 'link');
    fs.symlinkSync(target, link, 'dir');
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    return { skip: false };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    const code = e.code ?? 'UNKNOWN';
    return {
      skip: `symlink creation unavailable on this Windows host (code ${code}: ${e.message}); requires SeCreateSymbolicLinkPrivilege (admin or Developer Mode)`,
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const probe = probeSymlinkSupport();

function plantSymlink(releaseDir: string): void {
  const target = makeTempDir('revc-symlink-target-');
  fs.symlinkSync(target, releaseDir, 'dir');
}

test('symlink guard rejects a planted release directory (direct moveStagedFile)', { skip: probe.skip }, () => {
  const root = makeTempDir('revc-symlink-direct-');
  try {
    const artifactDir = path.join(root, 'artifacts');
    fs.mkdirSync(artifactDir, { recursive: true });
    const staging = path.join(root, 'staged.part');
    fs.writeFileSync(staging, 'x');
    plantSymlink(path.join(artifactDir, 'c3-app-0.1.1'));
    assert.throws(
      () => moveStagedFile(artifactDir, staging, 'c3-app-0.1.1', 'app.bin'),
      (err: unknown) => err instanceof OtaError && err.code === 'INTERNAL' && /symlink detected/.test(err.message),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('symlink guard rejects a planted release directory over HTTP', { skip: probe.skip }, async () => {
  const ctx = await buildTestServer();
  try {
    plantSymlink(path.join(ctx.artifactDir, 'c3-app-0.1.1'));
    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1' });
    const res = await importViaHttp(ctx.app, manifest, image, ctx.serviceToken);
    assert.equal(res.statusCode, 500);
    const body = res.json() as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'INTERNAL');
    assert.match(body.error.message, /symlink detected/);
  } finally {
    await ctx.close();
  }
});
