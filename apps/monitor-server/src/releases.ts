/**
 * Release import pipeline (design §16.2, §12): validate the multipart
 * upload (manifest JSON string + app.bin), verify the staged bytes
 * end-to-end (size, full-content SHA-256, ESP chip/app-descriptor checks,
 * partition slot capacity), then move-first / commit-second so imports are
 * idempotent and crash-safe. Global release_id identity plus
 * (target, artifact_type, version) uniqueness are enforced in the DB.
 */
import fs from 'node:fs';
import type { FastifyRequest } from 'fastify';
import { OtaError } from './errors.ts';
import { validateApplicationImage } from './esp-image.ts';
import { cleanStaging, ensureArtifactRoot, moveStagedFile, newStagingPath, removeOrphanArtifactDir, saveStagedFileFromStream, type StagedFile } from './artifacts.ts';
import { AUDIT_ACTIONS, nowMs, stableStringify, writeAudit, writeAuditBestEffort, type OtaDatabase } from './db.ts';
import { parseApplicationManifest, type ApplicationManifest } from './contracts-impl.ts';

export const MAX_ARTIFACT_BYTES = 3 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 64 * 1024;

/** Application slot capacity per known partition layout (bytes). */
export const PARTITION_SLOT_BYTES: Readonly<Record<string, number>> = {
  'legacy-c3-4m-v1': 0x1f0000,
  'revc-4m-v1': 0x180000,
};

export interface ReleaseRow {
  release_id: string;
  chip: string;
  board_id: string;
  partition_layout: string;
  artifact_type: string;
  version: string;
  manifest_json: string;
  artifact_dir: string;
  sha256: string;
  size: number;
  state: string;
  created_at_ms: number;
}

export interface ImportedReleaseView {
  release_id: string;
  artifact_type: 'application';
  version: string;
  chip: string;
  board_id: string;
  partition_layout: string;
  sha256: string;
  size: number;
  state: string;
  created_at_ms: number;
  stored: boolean;
}

const SELECT_RELEASE_BY_ID = 'SELECT * FROM ota_releases WHERE release_id = ?';
const SELECT_RELEASE_BY_TUPLE =
  'SELECT * FROM ota_releases WHERE chip = ? AND board_id = ? AND partition_layout = ? AND artifact_type = ? AND version = ?';
const INSERT_RELEASE = `INSERT INTO ota_releases
  (release_id, chip, board_id, partition_layout, artifact_type, version, manifest_json, artifact_dir, sha256, size, state, created_at_ms)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?)`;

export function getReleaseRow(db: OtaDatabase, releaseId: string): ReleaseRow | undefined {
  return db.prepare(SELECT_RELEASE_BY_ID).get(releaseId) as ReleaseRow | undefined;
}

function toView(row: ReleaseRow, stored: boolean): ImportedReleaseView {
  return {
    release_id: row.release_id,
    artifact_type: 'application',
    version: row.version,
    chip: row.chip,
    board_id: row.board_id,
    partition_layout: row.partition_layout,
    sha256: row.sha256,
    size: row.size,
    state: row.state,
    created_at_ms: row.created_at_ms,
    stored,
  };
}

/**
 * Core import once the upload is fully staged and hashed.
 * Order: validate image bytes -> move file into artifact storage -> commit DB
 * row (idempotent replay re-attaches an existing identical file).
 */
export function importRelease(
  db: OtaDatabase,
  artifactDir: string,
  manifestText: string,
  staged: StagedFile,
  requestId: string,
): { statusCode: number; data: ImportedReleaseView } {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(manifestText);
  } catch {
    throw new OtaError(422, 'MANIFEST_INVALID', 'manifest field is not valid JSON', {});
  }
  const manifest: ApplicationManifest = parseApplicationManifest(parsedJson);
  const file = manifest.files[0];
  if (file === undefined) {
    throw new OtaError(422, 'MANIFEST_INVALID', 'manifest files array is empty', {});
  }
  if (staged.size !== file.size) {
    throw new OtaError(422, 'IMAGE_INVALID', 'uploaded artifact size differs from the manifest files[].size', {
      expected: file.size,
      actual: staged.size,
    });
  }
  if (staged.sha256 !== file.sha256) {
    throw new OtaError(422, 'IMAGE_INVALID', 'uploaded artifact SHA-256 differs from the manifest files[].sha256', {
      expected: file.sha256,
      actual: staged.sha256,
    });
  }
  const imageBytes = fs.readFileSync(staged.path);
  validateApplicationImage(imageBytes, { chip: manifest.chip, version: manifest.version });
  const slotBytes = PARTITION_SLOT_BYTES[manifest.partition_layout];
  if (slotBytes !== undefined && staged.size > slotBytes) {
    throw new OtaError(
      422,
      'IMAGE_INVALID',
      'artifact is larger than the application slot capacity of the declared partition layout',
      { partition_layout: manifest.partition_layout, slot_bytes: slotBytes, artifact_bytes: staged.size },
    );
  }

  const manifestJson = stableStringify(manifest);
  const target = `${manifest.chip}|${manifest.board_id}|${manifest.partition_layout}|${manifest.artifact_type}`;

  // Move first: a crash after rename and before commit heals on retry.
  const move = moveStagedFile(artifactDir, staged.path, manifest.release_id, file.path);

  const insert = db.transaction((): { statusCode: number; data: ImportedReleaseView } => {
    const existing = getReleaseRow(db, manifest.release_id);
    if (existing) {
      if (
        existing.sha256 === staged.sha256 &&
        existing.size === staged.size &&
        existing.manifest_json === manifestJson &&
        existing.chip === manifest.chip &&
        existing.board_id === manifest.board_id &&
        existing.partition_layout === manifest.partition_layout &&
        existing.artifact_type === manifest.artifact_type &&
        existing.version === manifest.version
      ) {
        // Idempotent replay: re-attach the artifact if it is missing (crash heal).
        if (!fs.existsSync(move.destPath)) {
          throw new OtaError(500, 'ARTIFACT_MISSING', 'release row exists but its artifact file was lost', {
            release_id: manifest.release_id,
          });
        }
        writeAudit(db, {
          actor: 'service',
          action: AUDIT_ACTIONS.releaseImport,
          target,
          result: 'idempotent',
          requestId,
          detail: { release_id: manifest.release_id, version: manifest.version, sha256: staged.sha256, size: staged.size },
        });
        return { statusCode: 200, data: toView(existing, false) };
      }
      throw new OtaError(409, 'RELEASE_CONFLICT', 'release_id already exists with different content', {
        release_id: manifest.release_id,
      });
    }
    const tupleOwner = db.prepare(SELECT_RELEASE_BY_TUPLE).get(
      manifest.chip,
      manifest.board_id,
      manifest.partition_layout,
      manifest.artifact_type,
      manifest.version,
    ) as ReleaseRow | undefined;
    if (tupleOwner) {
      throw new OtaError(409, 'RELEASE_CONFLICT', 'another release already owns this target+artifact_type+version', {
        conflicting_release_id: tupleOwner.release_id,
        chip: manifest.chip,
        board_id: manifest.board_id,
        partition_layout: manifest.partition_layout,
        artifact_type: manifest.artifact_type,
        version: manifest.version,
      });
    }
    const createdAt = nowMs();
    db.prepare(INSERT_RELEASE).run(
      manifest.release_id,
      manifest.chip,
      manifest.board_id,
      manifest.partition_layout,
      manifest.artifact_type,
      manifest.version,
      manifestJson,
      move.destPath,
      staged.sha256,
      staged.size,
      createdAt,
    );
    writeAudit(db, {
      actor: 'service',
      action: AUDIT_ACTIONS.releaseImport,
      target,
      result: 'ok',
      requestId,
      detail: { release_id: manifest.release_id, version: manifest.version, sha256: staged.sha256, size: staged.size },
    });
    return {
      statusCode: 201,
      data: {
        release_id: manifest.release_id,
        artifact_type: 'application',
        version: manifest.version,
        chip: manifest.chip,
        board_id: manifest.board_id,
        partition_layout: manifest.partition_layout,
        sha256: staged.sha256,
        size: staged.size,
        state: 'ready',
        created_at_ms: createdAt,
        stored: true,
      },
    };
  });

  try {
    return insert.immediate();
  } catch (err) {
    // The DB rejected the import; drop the file we moved unless another
    // process/import owns this release directory content.
    if (move.moved && getReleaseRow(db, manifest.release_id) === undefined) {
      removeOrphanArtifactDir(artifactDir, manifest.release_id);
    }
    if (isConflictErrorForAudit(err)) {
      writeAuditBestEffort(db, {
        actor: 'service',
        action: AUDIT_ACTIONS.releaseImport,
        target,
        result: 'conflict',
        requestId,
        detail: { release_id: manifest.release_id, version: manifest.version },
      });
    }
    throw err;
  }
}

function isConflictErrorForAudit(err: unknown): boolean {
  return err instanceof OtaError && err.statusCode === 409;
}

export interface MultipartUpload {
  manifestText: string;
  staged: StagedFile;
}

/**
 * Read the release multipart body: exactly one `manifest` text field and one
 * `file` binary part. The file streams into a staging path while being
 * hashed; oversized uploads map to 413.
 */
export async function readReleaseMultipart(request: FastifyRequest, artifactDir: string): Promise<MultipartUpload> {
  if (typeof request.isMultipart !== 'function' || !request.isMultipart()) {
    throw new OtaError(400, 'MULTIPART_INVALID', 'content-type must be multipart/form-data', {});
  }
  let manifestText: string | null = null;
  let staged: StagedFile | null = null;
  try {
    const parts = request.parts();
    for await (const part of parts) {
      if (part.type === 'field') {
        if (part.fieldname !== 'manifest') {
          throw new OtaError(400, 'MULTIPART_INVALID', `unexpected multipart field "${part.fieldname}"`, {
            allowed_fields: ['manifest', 'file'],
          });
        }
        if (manifestText !== null) {
          throw new OtaError(400, 'MULTIPART_INVALID', 'multipart field "manifest" must appear exactly once', {});
        }
        if (part.valueTruncated) {
          throw new OtaError(413, 'PAYLOAD_TOO_LARGE', 'manifest field exceeds the size limit', {
            manifest_limit_bytes: MAX_MANIFEST_BYTES,
          });
        }
        if (typeof part.value !== 'string') {
          throw new OtaError(400, 'MULTIPART_INVALID', 'multipart field "manifest" must be text', {});
        }
        manifestText = part.value;
      } else {
        if (part.fieldname !== 'file') {
          throw new OtaError(400, 'MULTIPART_INVALID', `unexpected multipart file part "${part.fieldname}"`, {
            allowed_fields: ['manifest', 'file'],
          });
        }
        if (staged !== null) {
          throw new OtaError(400, 'MULTIPART_INVALID', 'multipart file part must appear exactly once', {});
        }
        const stagingPath = newStagingPath(artifactDir);
        staged = await saveStagedFileFromStream(part.file, stagingPath);
        if (staged.size > MAX_ARTIFACT_BYTES) {
          throw new OtaError(413, 'PAYLOAD_TOO_LARGE', 'uploaded artifact exceeds the size limit', {
            limit_bytes: MAX_ARTIFACT_BYTES,
          });
        }
      }
    }
  } catch (err) {
    const fileTooLargeError = request.server.multipartErrors.RequestFileTooLargeError;
    if (err instanceof fileTooLargeError) {
      throw new OtaError(413, 'PAYLOAD_TOO_LARGE', 'uploaded artifact exceeds the size limit', {
        limit_bytes: MAX_ARTIFACT_BYTES,
      });
    }
    throw err;
  }
  if (manifestText === null || staged === null) {
    throw new OtaError(400, 'MULTIPART_INVALID', 'multipart body must contain a "manifest" field and a "file" part', {
      required_fields: ['manifest', 'file'],
    });
  }
  return { manifestText, staged };
}

export function discardStaged(staged: StagedFile | null): void {
  if (staged === null) return;
  try {
    fs.rmSync(staged.path, { force: true });
  } catch {
    /* best effort */
  }
}

/** Startup hygiene used by app creation. */
export function initializeArtifactStorage(artifactDir: string): string {
  const root = ensureArtifactRoot(artifactDir);
  cleanStaging(root);
  return root;
}
