/**
 * OTA monitor-server library entry point (design §16): a Fastify 5
 * instance backed by persistent SQLite. `createOtaServer` wires up the
 * internal publisher/CLI API and the device API, transactional release
 * import/activation, append-only reports and audits. `app.close()`
 * releases the database. All secrets stay in memory only.
 */
import Fastify, { LogController, type FastifyInstance, type FastifyRequest, type FastifyReply } from 'fastify';
import type { SecureContextOptions, TLSSocket } from 'node:tls';
import multipart from '@fastify/multipart';
import { assignRequestId, otaErrorHandler, otaNotFoundHandler, sendOk } from './http.ts';
import {
  assertCredentialsDistinct,
  authenticateDevice,
  buildDeviceIndex,
  createFailureRateLimiter,
  createServiceAuth,
  looksLikePlaceholderToken,
  sha256Hex,
  type DeviceIndex,
  type FailureRateLimiter,
  type OtaServerDevice,
  type ServiceAuth,
} from './auth.ts';
import { OtaError } from './errors.ts';
import {
  DEFAULT_RETENTION_DAYS,
  isValidRetentionDays,
  MAX_RETENTION_DAYS,
  RETENTION_SWEEP_INTERVAL_MS,
  openDatabase,
  runRetentionSweep,
} from './db.ts';
import { asStorage, openPostgres, type Storage } from './storage.ts';
import {
  MAX_ARTIFACT_BYTES,
  MAX_MANIFEST_BYTES,
  discardStaged,
  importRelease,
  initializeArtifactStorage,
  readReleaseMultipart,
} from './releases.ts';
import { activateRelease, getActivationResult, getActiveView } from './activation.ts';
import { appendDeviceReport, getDeviceManifest, serveDeviceArtifact } from './device-api.ts';
import { BOARD_ID_PATTERN, CHIP_PATTERN, DEVICE_ID_PATTERN } from './contracts-api.ts';

export type { OtaServerDevice } from './auth.ts';

export interface OtaServerFastifyOptions {
  https?: SecureContextOptions & { maxSendFragment?: number };
  logger?: boolean | Record<string, unknown>;
}

export interface CreateOtaServerOptions {
  /** Absolute or cwd-relative path of the SQLite database file. */
  dbPath?: string;
  /** Connection string loaded from private server-side configuration. */
  postgresConnectionString?: string;
  /** Root directory for immutable release artifacts. */
  artifactDir: string;
  /** Publisher/CLI credential (design §16.3 X-Service-Token). */
  serviceToken: string;
  /** Registered devices (design §16.4 X-Device-Token). */
  devices: OtaServerDevice[];
  /**
   * M-4 retention: days of ota_reports / telemetry_messages history to keep
   * (swept at startup and hourly). Defaults to 90; 1..36500.
   */
  retentionDays?: number;
  /** Optional Fastify construction options (TLS, logger). */
  serverOptions?: OtaServerFastifyOptions | undefined;
}

export interface OtaServerRuntime {
  db: Storage;
  artifactDir: string;
  devices: readonly OtaServerDevice[];
}

declare module 'fastify' {
  interface FastifyInstance {
    ota: OtaServerRuntime;
  }
  interface FastifyRequest {
    /** Authenticated device, set once by the requireDeviceAuth preHandler (L-S6). */
    otaDevice?: OtaServerDevice | undefined;
  }
}

function validateLibraryOptions(options: CreateOtaServerOptions): void {
  const problems: string[] = [];
  const hasSqlitePath = typeof options.dbPath === 'string' && options.dbPath.length > 0;
  const hasPostgresUrl = typeof options.postgresConnectionString === 'string' && options.postgresConnectionString.length > 0;
  if (hasSqlitePath === hasPostgresUrl) {
    problems.push('provide exactly one of dbPath and postgresConnectionString');
  }
  if (typeof options.artifactDir !== 'string' || options.artifactDir.length === 0) {
    problems.push('artifactDir must be a non-empty string');
  }
  if (typeof options.serviceToken !== 'string' || options.serviceToken.length === 0) {
    problems.push('serviceToken must be a non-empty string');
  } else if (looksLikePlaceholderToken(options.serviceToken)) {
    problems.push('serviceToken looks like a placeholder value; generate a real secret');
  }
  if (!Array.isArray(options.devices)) {
    problems.push('devices must be an array of {device_id, token, chip, board_id, partition_layout}');
  } else {
    const seenIds = new Set<string>();
    for (const device of options.devices) {
      if (!DEVICE_ID_PATTERN.test(device.device_id)) {
        problems.push(`device "${device.device_id}": device_id must match [a-z0-9][a-z0-9-]{0,47}`);
      }
      if (typeof device.token !== 'string' || device.token.length === 0) {
        problems.push(`device "${device.device_id}": token must be a non-empty string`);
      } else if (looksLikePlaceholderToken(device.token)) {
        problems.push(`device "${device.device_id}": token looks like a placeholder value`);
      }
      if (!CHIP_PATTERN.test(device.chip)) {
        problems.push(`device "${device.device_id}": chip must match [a-z0-9][a-z0-9-]{0,15}`);
      }
      if (!BOARD_ID_PATTERN.test(device.board_id)) {
        problems.push(`device "${device.device_id}": board_id must match [a-z0-9][a-z0-9._-]{0,63}`);
      }
      if (!BOARD_ID_PATTERN.test(device.partition_layout)) {
        problems.push(`device "${device.device_id}": partition_layout must match [a-z0-9][a-z0-9._-]{0,63}`);
      }
      if (seenIds.has(device.device_id)) {
        problems.push(`duplicate device_id in registry: "${device.device_id}"`);
      }
      seenIds.add(device.device_id);
    }
  }
  const maxSendFragment = options.serverOptions?.https?.maxSendFragment;
  if (
    maxSendFragment !== undefined &&
    (!Number.isSafeInteger(maxSendFragment) || maxSendFragment < 512 || maxSendFragment > 16384)
  ) {
    problems.push('serverOptions.https.maxSendFragment must be an integer between 512 and 16384');
  }
  if (options.retentionDays !== undefined && !isValidRetentionDays(options.retentionDays)) {
    problems.push(`retentionDays must be an integer between 1 and ${MAX_RETENTION_DAYS}`);
  }
  if (problems.length > 0) {
    throw new Error(`createOtaServer: invalid options:\n- ${problems.join('\n- ')}`);
  }
}

export async function createOtaServer(options: CreateOtaServerOptions): Promise<FastifyInstance> {
  validateLibraryOptions(options);
  if (options.devices.length > 0) {
    assertCredentialsDistinct(options.serviceToken, options.devices);
  }
  const artifactDir = initializeArtifactStorage(options.artifactDir);
  const db = options.postgresConnectionString
    ? await openPostgres(options.postgresConnectionString)
    : asStorage(openDatabase(options.dbPath as string));
  const deviceIndex: DeviceIndex = buildDeviceIndex(options.devices);
  const serviceAuth: ServiceAuth = createServiceAuth(options.serviceToken);

  const logger = options.serverOptions?.logger ?? false;
  // Fastify 5 deprecates the top-level `disableRequestLogging` flag
  // (FSTDEP023). The supported equivalent is a LogController instance:
  // fastify adopts it as its request-log controller and suppresses the
  // request-lifecycle log lines exactly like the old flag did.
  const requestLogController = new LogController({ disableRequestLogging: true });
  const app: FastifyInstance = options.serverOptions?.https === undefined
    ? Fastify({
        logger,
        bodyLimit: 64 * 1024,
        logController: requestLogController,
      })
    : Fastify({
        logger,
        https: options.serverOptions.https,
        bodyLimit: 64 * 1024,
        logController: requestLogController,
      }) as FastifyInstance;
  const maxSendFragment = options.serverOptions?.https?.maxSendFragment;
  if (maxSendFragment !== undefined) {
    // Node does not expose this HTTPS option through every Fastify server
    // factory path. Apply it to each authenticated TLS socket as well, before
    // the first artifact request can produce a fragmented application stream.
    app.server.on('secureConnection', (socket: TLSSocket) => {
      if (!socket.setMaxSendFragment(maxSendFragment)) {
        socket.destroy(new Error(`unable to set TLS maxSendFragment=${maxSendFragment}`));
      }
    });
  }

  app.decorate('ota', {
    db,
    artifactDir,
    devices: options.devices.slice(),
  });

  // M-4 retention: prune the append-only tables at startup and then hourly.
  // The timer is unref'd so it never keeps a closing process alive, and the
  // sweep is best-effort: a failure is logged and retried on the next tick,
  // never propagated into request handling.
  const retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
  let retentionStopped = false;
  const sweepRetention = async (): Promise<void> => {
    if (retentionStopped || !db.open) return;
    try {
      const result = await runRetentionSweep(db, { retentionDays });
      if (result.otaReportsDeleted > 0 || result.telemetryMessagesDeleted > 0) {
        app.log.info({ ...result, retentionDays }, 'retention sweep pruned old rows');
      }
    } catch (err) {
      app.log.warn(
        { err: err instanceof Error ? { name: err.name, message: err.message } : String(err), retentionDays },
        'retention sweep failed; will retry on the next interval',
      );
    }
  };
  void sweepRetention();
  const retentionTimer = setInterval(() => {
    void sweepRetention();
  }, RETENTION_SWEEP_INTERVAL_MS);
  retentionTimer.unref();

  app.addHook('onRequest', async (request: FastifyRequest) => {
    assignRequestId(request);
  });

  const multipartOptions = {
    limits: {
      fileSize: MAX_ARTIFACT_BYTES,
      files: 1,
      fields: 2,
      fieldSize: MAX_MANIFEST_BYTES,
      parts: 3,
    },
  };
  await app.register(multipart, multipartOptions);

  const requireServiceAuth = async (request: FastifyRequest): Promise<void> => {
    serviceAuth.authenticate(request);
  };

  // M-2: rate-limit device-auth failures per (source, claimed device id) and
  // log every rejection as a structured warn line (tokens are never logged —
  // only the claimed device id, source and closed outcome codes).
  const deviceAuthFailures: FailureRateLimiter = createFailureRateLimiter();
  const claimedDeviceId = (request: FastifyRequest): string | null => {
    const fromQuery = (request.query as Record<string, unknown> | null | undefined)?.['device_id'];
    if (typeof fromQuery === 'string' && fromQuery.length > 0) return fromQuery;
    const body = request.body;
    if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
      const fromBody = (body as Record<string, unknown>)['device_id'];
      if (typeof fromBody === 'string' && fromBody.length > 0) return fromBody;
    }
    return null;
  };
  const requireDeviceAuth = async (request: FastifyRequest): Promise<void> => {
    // Hash the attacker-controlled claim: the limiter key must stay bounded
    // no matter how long the supplied device_id string is.
    const claim = claimedDeviceId(request);
    const limiterKey = `${request.ip}|${claim === null ? '-' : sha256Hex(claim)}`;
    if (deviceAuthFailures.isBlocked(limiterKey)) {
      request.log.warn(
        { requestId: request.requestId, source: request.ip, claimed_device_id: claim, code: 'RATE_LIMITED' },
        'device authentication rejected: failure budget exhausted',
      );
      throw new OtaError(429, 'RATE_LIMITED', 'too many failed device authentication attempts; retry later', {
        retry_after_ms: deviceAuthFailures.retryAfterMs(limiterKey),
      });
    }
    try {
      // L-S6: authenticate exactly once here and stash the device on the
      // request; the route handlers read it instead of re-authenticating.
      request.otaDevice = authenticateDevice(deviceIndex, request);
    } catch (err) {
      deviceAuthFailures.recordFailure(limiterKey);
      request.log.warn(
        {
          requestId: request.requestId,
          source: request.ip,
          claimed_device_id: claim,
          code: err instanceof OtaError ? err.code : 'UNKNOWN',
        },
        'device authentication failed',
      );
      throw err;
    }
    deviceAuthFailures.reset(limiterKey);
  };
  const deviceFromRequest = (request: FastifyRequest): OtaServerDevice => {
    const device = request.otaDevice;
    if (device === undefined) {
      // Unreachable for routes behind requireDeviceAuth.
      throw new OtaError(500, 'INTERNAL', 'authenticated device context missing', {});
    }
    return device;
  };

  app.get('/healthz', async (_request: FastifyRequest, reply: FastifyReply) => {
    await db.get('SELECT 1');
    return sendOk(reply, 200, { status: 'ok' });
  });

  app.post(
    '/internal/v1/ota/releases',
    { preHandler: requireServiceAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const upload = await readReleaseMultipart(request, artifactDir);
      try {
        const result = await importRelease(db, artifactDir, upload.manifestText, upload.staged, request.requestId);
        return sendOk(reply, result.statusCode, result.data);
      } finally {
        // The staged temp file is always dropped here: importRelease either
        // moved it into artifact storage (nothing left to remove) or failed,
        // and a failed import must not leak the upload file.
        discardStaged(upload.staged);
      }
    },
  );

  app.post(
    '/internal/v1/ota/releases/:release_id/activate',
    { preHandler: requireServiceAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const releaseId = (request.params as { release_id?: string }).release_id;
      if (typeof releaseId !== 'string' || releaseId.length === 0) {
        throw new OtaError(400, 'BAD_REQUEST', 'release_id path parameter is required', {});
      }
      const result = await activateRelease(db, releaseId, request.body, request.requestId);
      return sendOk(reply, result.statusCode, result.data);
    },
  );

  app.get(
    '/internal/v1/ota/activations/:activation_id',
    { preHandler: requireServiceAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const activationId = (request.params as { activation_id?: string }).activation_id;
      if (typeof activationId !== 'string' || activationId.length === 0) {
        throw new OtaError(400, 'BAD_REQUEST', 'activation_id path parameter is required', {});
      }
      return sendOk(reply, 200, await getActivationResult(db, activationId));
    },
  );

  app.get(
    '/internal/v1/ota/releases/:release_id/reports',
    { preHandler: requireServiceAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const releaseId = (request.params as { release_id?: string }).release_id;
      if (typeof releaseId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,126}$/.test(releaseId) || releaseId.includes('..')) {
        throw new OtaError(400, 'BAD_REQUEST', 'release_id path parameter is invalid', {});
      }
      const deviceId = (request.query as { device_id?: unknown }).device_id;
      if (deviceId !== undefined && (typeof deviceId !== 'string' || !DEVICE_ID_PATTERN.test(deviceId))) {
        throw new OtaError(400, 'BAD_REQUEST', 'device_id query parameter is invalid', {});
      }
      const filter = deviceId === undefined ? '' : ' AND device_id = ?';
      const params = deviceId === undefined ? [releaseId] : [releaseId, deviceId];
      const rows = await db.all(
        `SELECT attempt_id, status, device_id, release_id, artifact_type, version, code, detail,
                running_slot, target_slot, old_version, boot_id, timestamp_ms, received_at_ms
         FROM ota_reports WHERE release_id = ?${filter}
         ORDER BY received_at_ms DESC, attempt_id DESC, status DESC LIMIT 200`,
        ...params,
      );
      return sendOk(reply, 200, { release_id: releaseId, reports: rows });
    },
  );

  app.get(
    '/internal/v1/ota/active',
    { preHandler: requireServiceAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const query = request.query as Record<string, string | undefined>;
      const missing = (['chip', 'board_id', 'partition_layout', 'artifact_type'] as const).filter(
        (key) => typeof query[key] !== 'string' || (query[key] as string).length === 0,
      );
      if (missing.length > 0) {
        throw new OtaError(400, 'BAD_REQUEST', `missing required query parameter(s): ${missing.join(', ')}`, {
          missing,
        });
      }
      const artifactType = query['artifact_type'] as string;
      if (artifactType === 'profile_bundle') {
        throw new OtaError(
          422,
          'UNSUPPORTED_ARTIFACT_TYPE',
          'artifact_type "profile_bundle" is not supported in M0; only "application" has an active pointer',
          { artifact_type: artifactType, supported: ['application'] },
        );
      }
      if (artifactType !== 'application') {
        throw new OtaError(422, 'ARTIFACT_TYPE_INVALID', 'unsupported artifact_type', {
          artifact_type: artifactType,
          supported: ['application'],
        });
      }
      if (!CHIP_PATTERN.test(query['chip'] as string)) {
        throw new OtaError(400, 'BAD_REQUEST', 'query parameter "chip" is invalid', {});
      }
      if (!BOARD_ID_PATTERN.test(query['board_id'] as string)) {
        throw new OtaError(400, 'BAD_REQUEST', 'query parameter "board_id" is invalid', {});
      }
      if (!BOARD_ID_PATTERN.test(query['partition_layout'] as string)) {
        throw new OtaError(400, 'BAD_REQUEST', 'query parameter "partition_layout" is invalid', {});
      }
      const view = await getActiveView(
        db,
        query['chip'] as string,
        query['board_id'] as string,
        query['partition_layout'] as string,
        artifactType,
      );
      return sendOk(reply, 200, view);
    },
  );

  app.get(
    '/device/v1/ota/manifest',
    { preHandler: requireDeviceAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const device = deviceFromRequest(request);
      const q = request.query as Record<string, string | undefined>;
      for (const key of ['device_id', 'chip', 'board_id', 'partition_layout'] as const) {
        if (typeof q[key] !== 'string' || (q[key] as string).length === 0) {
          throw new OtaError(400, 'BAD_REQUEST', `missing required query parameter "${key}"`, { missing: key });
        }
      }
      const outcome = await getDeviceManifest(db, device, {
        device_id: q['device_id'] as string,
        artifact_type: (q['artifact_type'] ?? '') as string,
        chip: q['chip'] as string,
        board_id: q['board_id'] as string,
        partition_layout: q['partition_layout'] as string,
        current: q['current'],
        config_schema: q['config_schema'] === undefined ? undefined : Number(q['config_schema']),
        bootstrap_version: q['bootstrap_version'],
      });
      if (outcome.statusCode === 204) {
        return reply.code(204).send();
      }
      return sendOk(reply, 200, outcome.manifest);
    },
  );

  app.get(
    '/device/v1/ota/files/:release_id/:filename',
    { preHandler: requireDeviceAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const device = deviceFromRequest(request);
      const params = request.params as { release_id?: string; filename?: string };
      const releaseId = params['release_id'];
      const filename = params['filename'];
      if (typeof releaseId !== 'string' || releaseId.length === 0) {
        throw new OtaError(400, 'BAD_REQUEST', 'release_id path parameter is required', {});
      }
      if (typeof filename !== 'string' || filename.length === 0) {
        throw new OtaError(400, 'BAD_REQUEST', 'filename path parameter is required', {});
      }
      await serveDeviceArtifact(db, artifactDir, device, releaseId, filename, reply);
      return reply;
    },
  );

  app.post(
    '/device/v1/ota/reports',
    { preHandler: requireDeviceAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const device = deviceFromRequest(request);
      const result = await appendDeviceReport(db, device, request.body, request.requestId);
      return sendOk(reply, 200, result);
    },
  );

  app.setErrorHandler(otaErrorHandler);
  app.setNotFoundHandler(otaNotFoundHandler);

  app.addHook('onClose', async () => {
    retentionStopped = true;
    clearInterval(retentionTimer);
    if (db.open) {
      await db.close();
    }
  });

  return app;
}
