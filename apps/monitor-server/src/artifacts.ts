/**
 * Symlink-safe artifact storage. Uploads are first written (hashed) into
 * artifactDir/.staging/, fsynced, then atomically renamed to
 * artifactDir/<release_id>/<file>. Import moves the file BEFORE committing
 * the DB row, so a crash between move and commit heals on retry, and an
 * orphan with different content is rejected as a release conflict.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { OtaError } from './errors.ts';
import { RELEASE_ID_PATTERN } from './contracts-api.ts';

export const STAGING_DIR_NAME = '.staging';

export function ensureArtifactRoot(artifactDir: string): string {
  const root = path.resolve(artifactDir);
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.join(root, STAGING_DIR_NAME), { recursive: true });
  const stat = fs.statSync(root);
  if (!stat.isDirectory()) {
    throw new Error(`artifact directory is not a directory: ${root}`);
  }
  return root;
}

/** Startup recovery: remove everything left in the staging area by crashed imports. */
export function cleanStaging(artifactDir: string): void {
  const staging = path.join(artifactDir, STAGING_DIR_NAME);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(staging, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const p = path.join(staging, entry.name);
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch (err) {
      console.error('[artifacts] failed to clean staging entry', {
        entry: entry.name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

export function newStagingPath(artifactDir: string): string {
  return path.join(artifactDir, STAGING_DIR_NAME, `${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e9)}.part`);
}

function fsyncFile(p: string): void {
  const fd = fs.openSync(p, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export interface StagedFile {
  path: string;
  size: number;
  sha256: string;
}

/** Stream an upload to the staging file while hashing every byte. */
export async function saveStagedFileFromStream(stream: Readable, stagingPath: string): Promise<StagedFile> {
  const hash = createHash('sha256');
  let size = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc: BufferEncoding, cb: (err: Error | null, data?: Buffer) => void): void {
      hash.update(chunk);
      size += chunk.length;
      cb(null, chunk);
    },
  });
  const out = fs.createWriteStream(stagingPath, { flags: 'wx' });
  // Track whether the write stream has fully closed ('close' fires after the
  // underlying fd is released). destroy() only schedules that; unlinking a
  // file whose fd is still open fails on Windows (EPERM/EBUSY) and would
  // leak the staged temp until the next boot.
  let outClosed = false;
  out.once('close', () => {
    outClosed = true;
  });
  try {
    await pipeline(stream, counter, out);
    // The fsync is part of the same staging guarantee: if it fails (e.g. EIO)
    // the caller never receives a StagedFile, so this function owns the .part
    // cleanup and must not leave it behind. Rethrow the original error.
    fsyncFile(stagingPath);
  } catch (err) {
    try {
      out.destroy();
    } catch {
      /* ignore */
    }
    if (!outClosed) {
      await new Promise<void>((resolve) => {
        out.once('close', () => resolve());
      });
    }
    try {
      fs.rmSync(stagingPath, { force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
  return { path: stagingPath, size, sha256: hash.digest('hex') };
}

export function sha256FileSync(p: string): string {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function assertSafePathSegment(segment: string, kind: string): void {
  if (
    segment.length === 0 ||
    segment.includes('/') ||
    segment.includes('\\') ||
    segment.includes('..') ||
    segment.startsWith('.')
  ) {
    throw new OtaError(500, 'INTERNAL', `unsafe ${kind} path segment`, {});
  }
}

/** Verify no component of the directory chain under root is a symlink. */
function assertNoSymlinkInDirChain(root: string, relativeDir: string): void {
  const rootReal = fs.realpathSync(root);
  let current = rootReal;
  const parts = relativeDir.split(path.sep).filter((p) => p.length > 0);
  for (const part of parts) {
    current = path.join(current, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        // Fresh release: the directory does not exist yet, so nothing in the
        // chain can be a symlink. moveStagedFile creates it right after this
        // and re-verifies the created directory.
        continue;
      }
      throw new OtaError(500, 'INTERNAL', 'artifact directory disappeared during operation', {});
    }
    if (stat.isSymbolicLink()) {
      throw new OtaError(500, 'INTERNAL', 'symlink detected inside artifact storage; refusing to follow', {});
    }
  }
}

export interface MoveResult {
  destPath: string;
  moved: boolean;
  existedWithSameContent: boolean;
}

/**
 * Move a staged file into artifactDir/<release_id>/<filename>.
 * If the destination already exists with identical content the staged file
 * is discarded (idempotent); with different content this is a 409 conflict
 * (release_id identity violation, including crash-orphan recovery).
 */
export function moveStagedFile(
  artifactDir: string,
  stagingPath: string,
  releaseId: string,
  filename: string,
): MoveResult {
  if (!RELEASE_ID_PATTERN.test(releaseId)) {
    throw new OtaError(500, 'INTERNAL', 'unsafe release_id segment', {});
  }
  assertSafePathSegment(filename, 'file name');
  assertNoSymlinkInDirChain(artifactDir, releaseId);
  const destDir = path.join(artifactDir, releaseId);
  fs.mkdirSync(destDir, { recursive: true });
  const destDirStat = fs.lstatSync(destDir);
  if (!destDirStat.isDirectory() || destDirStat.isSymbolicLink()) {
    throw new OtaError(500, 'INTERNAL', 'artifact destination is not a real directory', {});
  }
  const destPath = path.join(destDir, filename);
  if (fs.existsSync(destPath)) {
    const existingSha = sha256FileSync(destPath);
    const stagedSha = sha256FileSync(stagingPath);
    if (existingSha === stagedSha) {
      fs.rmSync(stagingPath, { force: true });
      return { destPath, moved: false, existedWithSameContent: true };
    }
    throw new OtaError(
      409,
      'RELEASE_CONFLICT',
      'an artifact with different content already exists for this release_id',
      { release_id: releaseId, filename },
    );
  }
  fs.renameSync(stagingPath, destPath);
  const destStat = fs.lstatSync(destPath);
  if (!destStat.isFile() || destStat.isSymbolicLink()) {
    throw new OtaError(500, 'INTERNAL', 'moved artifact is not a regular file', {});
  }
  try {
    const dirFd = fs.openSync(destDir, 'r');
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    /* directory fsync is best-effort (not supported on some platforms) */
  }
  return { destPath, moved: true, existedWithSameContent: false };
}

/** Resolve a served artifact path with containment and symlink checks. */
export function resolveArtifactPath(artifactDir: string, releaseId: string, filename: string): string {
  if (!RELEASE_ID_PATTERN.test(releaseId)) {
    throw new OtaError(400, 'FILE_NOT_ALLOWED', 'invalid release_id path segment', {});
  }
  assertSafePathSegment(filename, 'file name');
  const root = path.resolve(artifactDir);
  const resolved = path.resolve(root, releaseId, filename);
  const prefix = root + path.sep;
  if (resolved !== root && !resolved.startsWith(prefix)) {
    throw new OtaError(400, 'FILE_NOT_ALLOWED', 'artifact path escapes the artifact directory', {});
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    throw new OtaError(500, 'ARTIFACT_MISSING', 'artifact file is missing from storage', {});
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new OtaError(500, 'ARTIFACT_MISSING', 'artifact path does not resolve to a regular file', {});
  }
  // The string-prefix containment above cannot see reparse points: a
  // junction (creatable without admin rights on Windows) or symlinked
  // release *directory* keeps the lexical path inside root while the real
  // file lives outside. Compare real (fully resolved) paths instead, so the
  // whole directory chain is verified to stay inside the real artifact root.
  let realResolved: string;
  let realRoot: string;
  try {
    realResolved = fs.realpathSync(resolved);
    realRoot = fs.realpathSync(root);
  } catch {
    throw new OtaError(500, 'ARTIFACT_MISSING', 'artifact file is missing from storage', {});
  }
  const realPrefix = realRoot + path.sep;
  if (realResolved !== realRoot && !realResolved.startsWith(realPrefix)) {
    throw new OtaError(400, 'FILE_NOT_ALLOWED', 'artifact path resolves outside the artifact directory', {});
  }
  // Real-path containment alone still accepts a junction whose target lies
  // *inside* the root: release A re-pointed at sibling release B serves B's
  // bytes while the DB integrity headers still describe A. Mirror the write
  // path (assertNoSymlinkInDirChain) and refuse any link in the release
  // directory chain, wherever the target resolves. Runs after the real-path
  // containment on purpose, so a root-escaping link keeps its existing
  // "resolves outside" 400 result.
  let chain = realRoot;
  for (const part of releaseId.split(path.sep).filter((p) => p.length > 0)) {
    chain = path.join(chain, part);
    let chainStat: fs.Stats;
    try {
      chainStat = fs.lstatSync(chain);
    } catch {
      throw new OtaError(500, 'ARTIFACT_MISSING', 'artifact file is missing from storage', {});
    }
    if (chainStat.isSymbolicLink()) {
      throw new OtaError(
        400,
        'FILE_NOT_ALLOWED',
        'artifact release directory chain contains a link; refusing to follow',
        {},
      );
    }
  }
  return resolved;
}

/** Remove a release directory only when the release is not in the database (import cleanup). */
export function removeOrphanArtifactDir(artifactDir: string, releaseId: string): void {
  if (!RELEASE_ID_PATTERN.test(releaseId)) return;
  try {
    fs.rmSync(path.join(artifactDir, releaseId), { recursive: true, force: true });
  } catch {
    /* best effort cleanup */
  }
}
