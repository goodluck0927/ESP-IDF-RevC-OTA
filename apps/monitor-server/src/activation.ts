/**
 * Activation authority (design §16.3): transactions that move the unique
 * per-(target, artifact_type) active pointer. activation_id is globally
 * idempotent — replaying the identical request returns the original
 * recorded result; a different content with the same activation_id is a
 * 409, as is an expected_active_version CAS mismatch. Lost HTTP responses
 * are recovered by querying the activation_id (original result), never by
 * inventing a new one.
 */
import { sha256Hex } from './auth.ts';
import { OtaError } from './errors.ts';
import { AUDIT_ACTIONS, nowMs, stableStringify, writeAudit, writeAuditBestEffort } from './db.ts';
import type { Storage, StorageReader } from './storage.ts';
import {
  compareSemVer,
  parseActivation,
  ACTIVATION_UUID_PATTERN,
  type ActivationRequest,
  type ServerTarget,
} from './contracts-api.ts';
import { getReleaseRow, type ReleaseRow } from './releases.ts';

export interface ActivePointerRow {
  chip: string;
  board_id: string;
  partition_layout: string;
  artifact_type: string;
  release_id: string;
  version: string;
  activation_id: string;
  activated_at_ms: number;
}

const SELECT_ACTIVE =
  'SELECT * FROM ota_active WHERE chip = ? AND board_id = ? AND partition_layout = ? AND artifact_type = ?';
const SELECT_ACTIVATION = 'SELECT * FROM ota_activations WHERE activation_id = ?';
const UPSERT_ACTIVE = `INSERT INTO ota_active
  (chip, board_id, partition_layout, artifact_type, release_id, version, activation_id, activated_at_ms)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (chip, board_id, partition_layout, artifact_type) DO UPDATE SET
    release_id = excluded.release_id,
    version = excluded.version,
    activation_id = excluded.activation_id,
    activated_at_ms = excluded.activated_at_ms`;
const INSERT_ACTIVATION = `INSERT INTO ota_activations
  (activation_id, release_id, chip, board_id, partition_layout, artifact_type, version, expected_active_version, request_hash, status, result_json, created_at_ms)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export async function getActivePointer(
  db: StorageReader,
  target: ServerTarget,
  artifactType: string,
): Promise<ActivePointerRow | undefined> {
  return db.get<ActivePointerRow>(SELECT_ACTIVE, target.chip, target.board_id, target.partition_layout, artifactType);
}

function activationRequestHash(req: ActivationRequest, releaseId: string): string {
  return sha256Hex(
    stableStringify({
      activation_id: req.activation_id,
      release_id: releaseId,
      expected_active_version: req.expected_active_version,
      compatibility_target: req.compatibility_target,
      artifact_type: req.artifact_type,
    }),
  );
}

interface ActivationResult {
  status: 'activated' | 'already_active';
  activation_id: string;
  release_id: string;
  artifact_type: 'application';
  version: string;
  chip: string;
  board_id: string;
  partition_layout: string;
  previous_version: string | null;
  activated_at_ms: number;
}

export async function activateRelease(
  db: Storage,
  releaseId: string,
  body: unknown,
  requestId: string,
): Promise<{ statusCode: number; data: ActivationResult }> {
  const req = parseActivation(body);
  const release: ReleaseRow | undefined = await getReleaseRow(db, releaseId);
  if (!release) {
    throw new OtaError(404, 'RELEASE_NOT_FOUND', 'no release with this release_id', { release_id: releaseId });
  }
  if (
    release.artifact_type !== req.artifact_type ||
    release.chip !== req.compatibility_target.chip ||
    release.board_id !== req.compatibility_target.board_id ||
    release.partition_layout !== req.compatibility_target.partition_layout
  ) {
    throw new OtaError(422, 'ACTIVATION_TARGET_MISMATCH', 'release target differs from the activation compatibility_target', {
      release: {
        chip: release.chip,
        board_id: release.board_id,
        partition_layout: release.partition_layout,
        artifact_type: release.artifact_type,
      },
      request: req.compatibility_target,
    });
  }
  const requestHash = activationRequestHash(req, releaseId);
  const target = `${release.chip}|${release.board_id}|${release.partition_layout}|${release.artifact_type}`;

  const run = async (tx: StorageReader): Promise<{ statusCode: number; data: ActivationResult }> => {
    const existing = await tx.get<{ request_hash: string; result_json: string }>(SELECT_ACTIVATION, req.activation_id);
    if (existing) {
      if (existing.request_hash === requestHash) {
        const original = JSON.parse(existing.result_json) as ActivationResult;
        await writeAudit(tx, {
          actor: 'service',
          action: AUDIT_ACTIONS.releaseActivate,
          target,
          result: 'idempotent',
          requestId,
          detail: { activation_id: req.activation_id, release_id: releaseId, status: original.status },
        });
        return { statusCode: 200, data: original };
      }
      throw new OtaError(409, 'ACTIVATION_ID_CONFLICT', 'activation_id was already used with different request content', {
        activation_id: req.activation_id,
      });
    }

    const active = await getActivePointer(tx, req.compatibility_target, req.artifact_type);
    const currentVersion = active ? active.version : null;

    if (req.expected_active_version === null) {
      if (currentVersion !== null) {
        throw new OtaError(
          409,
          'ACTIVATION_VERSION_CONFLICT',
          'expected_active_version was null but a version is already active for this target',
          { expected_active_version: null, current_active_version: currentVersion },
        );
      }
    } else {
      if (currentVersion === null) {
        throw new OtaError(
          409,
          'ACTIVATION_VERSION_CONFLICT',
          'expected_active_version was set but no version is currently active for this target',
          { expected_active_version: req.expected_active_version, current_active_version: null },
        );
      }
      if (compareSemVer(req.expected_active_version, currentVersion) !== 0) {
        throw new OtaError(409, 'ACTIVATION_VERSION_CONFLICT', 'expected_active_version does not match the active version', {
          expected_active_version: req.expected_active_version,
          current_active_version: currentVersion,
        });
      }
    }

    const alreadyActive = active !== undefined && active.release_id === releaseId;
    const result: ActivationResult = {
      status: alreadyActive ? 'already_active' : 'activated',
      activation_id: req.activation_id,
      release_id: releaseId,
      artifact_type: 'application',
      version: release.version,
      chip: release.chip,
      board_id: release.board_id,
      partition_layout: release.partition_layout,
      previous_version: currentVersion,
      activated_at_ms: alreadyActive && active ? active.activated_at_ms : nowMs(),
    };

    if (!alreadyActive) {
      await tx.run(
        UPSERT_ACTIVE,
        release.chip,
        release.board_id,
        release.partition_layout,
        release.artifact_type,
        releaseId,
        release.version,
        req.activation_id,
        result.activated_at_ms,
      );
    }
    await tx.run(
      INSERT_ACTIVATION,
      req.activation_id,
      releaseId,
      release.chip,
      release.board_id,
      release.partition_layout,
      release.artifact_type,
      release.version,
      req.expected_active_version,
      requestHash,
      result.status,
      stableStringify(result),
      nowMs(),
    );
    await writeAudit(tx, {
      actor: 'service',
      action: AUDIT_ACTIONS.releaseActivate,
      target,
      result: 'ok',
      requestId,
      detail: {
        activation_id: req.activation_id,
        release_id: releaseId,
        status: result.status,
        previous_version: result.previous_version,
      },
    });
    return { statusCode: 200, data: result };
  };

  try {
    return await db.write(run);
  } catch (err) {
    if (err instanceof OtaError && err.statusCode === 409) {
      await writeAuditBestEffort(db, {
        actor: 'service',
        action: AUDIT_ACTIONS.releaseActivate,
        target,
        result: 'conflict',
        requestId,
        detail: { activation_id: req.activation_id, release_id: releaseId, code: err.code },
      });
    }
    throw err;
  }
}

/** Original-result query for lost activation responses (design §16.3). */
export async function getActivationResult(db: StorageReader, activationId: string): Promise<unknown> {
  if (!ACTIVATION_UUID_PATTERN.test(activationId)) {
    throw new OtaError(404, 'ACTIVATION_NOT_FOUND', 'no activation with this activation_id', {
      activation_id: activationId,
    });
  }
  const row = await db.get<{ result_json: string }>(SELECT_ACTIVATION, activationId);
  if (!row) {
    throw new OtaError(404, 'ACTIVATION_NOT_FOUND', 'no activation with this activation_id', {
      activation_id: activationId,
    });
  }
  return JSON.parse(row.result_json);
}

export interface ActiveView {
  release_id: string;
  version: string;
  chip: string;
  board_id: string;
  partition_layout: string;
  artifact_type: string;
  activation_id: string;
  activated_at_ms: number;
}

export async function getActiveView(
  db: StorageReader,
  chip: string,
  boardId: string,
  partitionLayout: string,
  artifactType: string,
): Promise<ActiveView> {
  const row = await getActivePointer(db, { chip, board_id: boardId, partition_layout: partitionLayout }, artifactType);
  if (!row) {
    throw new OtaError(404, 'ACTIVE_NOT_FOUND', 'no active release for this target and artifact_type', {
      chip,
      board_id: boardId,
      partition_layout: partitionLayout,
      artifact_type: artifactType,
    });
  }
  return {
    release_id: row.release_id,
    version: row.version,
    chip: row.chip,
    board_id: row.board_id,
    partition_layout: row.partition_layout,
    artifact_type: row.artifact_type,
    activation_id: row.activation_id,
    activated_at_ms: row.activated_at_ms,
  };
}
