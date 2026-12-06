/**
 * CLI entry point for the OTA monitor-server.
 *
 * Modes:
 *   node --import tsx apps/monitor-server/src/start.ts --config <file>
 *     Production mode: strict JSON configuration, HTTPS (direct TLS or an
 *     explicitly trusted loopback reverse proxy), credentials from files.
 *
 *   node --import tsx apps/monitor-server/src/start.ts --dev [--port N]
 *     Development mode: listens on 127.0.0.1 only, generates random
 *     synthetic tokens (never written to disk, never logged), stores the
 *     database and artifacts under .dev/ (gitignored). Plain HTTP is fine
 *     here because nothing leaves loopback.
 *
 * Tokens/secrets are never logged in either mode.
 */
import { createOtaServer, type CreateOtaServerOptions } from './app.ts';
import { ConfigError, loadProductionConfig } from './config.ts';
import {
  createGatewayMqttRuntime,
  loadMqttRuntimeConfig,
  resolveMqttJsConnect,
  type GatewayMqttRuntime,
} from './gateway-mqtt-runtime.ts';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function generateSyntheticToken(prefix: string, bytes: number): string {
  return `${prefix}${randomBytes(bytes).toString('hex')}`;
}

function readPostgresUrlFile(file: string): string {
  try {
    const value = readFileSync(file, 'utf8').trim();
    const url = new URL(value);
    if ((url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') || !url.hostname
        || url.pathname.length < 2 || url.search || url.hash || /\s/.test(value)) {
      throw new Error('Invalid PostgreSQL URL');
    }
    return value;
  } catch {
    throw new ConfigError(['PostgreSQL URL file must be readable and contain one PostgreSQL URL without query parameters']);
  }
}

export async function runDev(options: {
  port?: number;
}): Promise<{ app: FastifyInstance; port: number; close: () => Promise<void> }> {
  const port = options.port ?? 8433;
  const devDir = path.resolve(__dirname, '../../.dev');
  const postgresFile = process.env['REVC_OTA_POSTGRES_URL_FILE'];
  const database = postgresFile === undefined
    ? { dbPath: path.join(devDir, 'ota-dev.sqlite3') }
    : { postgresConnectionString: readPostgresUrlFile(postgresFile) };
  const artifactDir = path.join(devDir, 'artifacts');
  const serviceToken = generateSyntheticToken('srv_', 24);
  const devices = [
    {
      device_id: 'revc-dev-1',
      token: generateSyntheticToken('dev_', 18),
      chip: 'esp32c3',
      board_id: 'revc-v1',
      partition_layout: 'legacy-c3-4m-v1',
    },
  ];
  const serverOptions: CreateOtaServerOptions = {
    ...database,
    artifactDir,
    serviceToken,
    devices,
  };
  const app = await createOtaServer(serverOptions);
  await app.listen({ port, host: '127.0.0.1' });
  const close = async (): Promise<void> => {
    await app.close();
  };
  return { app, port, close };
}

export async function runProduction(configPath: string): Promise<{ app: FastifyInstance; close: () => Promise<void> }> {
  const loaded = loadProductionConfig(configPath);

  // Malformed OPTIONAL MQTT configuration must fail startup BEFORE the OTA
  // database is opened; the same holds for a missing/incompatible mqtt
  // package on an explicitly configured deployment.
  const mqttParsed =
    loaded.config.mqtt_config_file !== undefined ? loadMqttRuntimeConfig(loaded.config.mqtt_config_file) : null;
  const mqttConnect = mqttParsed !== null ? resolveMqttJsConnect() : null;

  const database = loaded.config.postgres_url_file === undefined
    ? { dbPath: loaded.config.db_path }
    : { postgresConnectionString: readPostgresUrlFile(loaded.config.postgres_url_file) };
  const app = await createOtaServer({
    ...database,
    artifactDir: loaded.config.artifact_dir,
    serviceToken: loaded.serviceToken,
    devices: loaded.devices,
    retentionDays: loaded.config.retention_days,
    serverOptions: {
      // ESP TLS clients used by the C3 OTA path use a much smaller inbound
      // TLS record buffer than desktop clients. Keep direct-TLS artifacts in
      // 2 KiB records so a large firmware response remains decodable end to end.
      https:
        loaded.tls === null
          ? undefined
          : { cert: loaded.tls.cert, key: loaded.tls.key, maxSendFragment: 2048 },
      logger:
        loaded.config.log_level === undefined
          ? true
          : { level: loaded.config.log_level },
    },
  });
  let mqtt: GatewayMqttRuntime | null = null;
  if (mqttParsed !== null && mqttConnect !== null) {
    mqtt = createGatewayMqttRuntime({
      db: app.ota.db,
      parsed: mqttParsed,
      mqttConnect,
    });
    // Stop the MQTT session BEFORE the database closes — including on a
    // direct app.close(), whose preClose hooks always run first.
    const runtime = mqtt;
    await app.addHook('preClose', async () => {
      await runtime.stop();
    });
  }
  await app.listen({ port: loaded.config.listen_port, host: loaded.config.listen_host });
  // The telemetry runtime starts asynchronously after HTTPS is serving: a
  // TLS/broker outage degrades telemetry, never the OTA API. start() is
  // bounded and never rejects; broker loss retries with bounded backoff.
  if (mqtt !== null) {
    void mqtt.start();
    process.stdout.write('[ota-server] mqtt telemetry runtime enabled (broker details and credentials are never logged)\n');
  }
  const close = async (): Promise<void> => {
    await app.close();
  };
  return { app, close };
}

function usage(code: number): never {
  process.stderr.write(
    [
      'usage:',
      '  start.ts --config <config.json>       production mode (HTTPS required)',
      '  start.ts --dev [--port <port>]         development mode on 127.0.0.1',
      '',
    ].join('\n'),
  );
  process.exit(code);
}

function parseArgs(argv: string[]): { config?: string | undefined; dev: boolean; port?: number | undefined } {
  const result: { config?: string | undefined; dev: boolean; port?: number | undefined } = { dev: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dev') {
      result.dev = true;
    } else if (arg === '--config') {
      const value = argv[i + 1];
      if (value === undefined) {
        process.stderr.write('--config requires a file path\n');
        usage(2);
      }
      result.config = value;
      i++;
    } else if (arg === '--port') {
      const value = argv[i + 1];
      const port = Number(value);
      if (value === undefined || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
        process.stderr.write('--port requires an integer between 1 and 65535\n');
        usage(2);
      }
      result.port = port;
      i++;
    } else if (arg === '--help' || arg === '-h') {
      usage(0);
    } else {
      process.stderr.write(`unknown argument: ${arg}\n`);
      usage(2);
    }
  }
  return result;
}

function installSignalHandlers(close: () => Promise<void>): void {
  let closing = false;
  const handler = (signal: string): void => {
    if (closing) return;
    closing = true;
    close()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on('SIGINT', () => handler('SIGINT'));
  process.on('SIGTERM', () => handler('SIGTERM'));
  process.on('SIGBREAK', () => handler('SIGBREAK'));
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.dev && args.config !== undefined) {
    process.stderr.write('--dev and --config are mutually exclusive\n');
    usage(2);
  }
  if (!args.dev && args.config === undefined) {
    usage(2);
  }
  if (args.dev) {
    const { port, close } = await runDev({ port: args.port });
    process.stdout.write(`[dev] OTA server listening on http://127.0.0.1:${port}\n`);
    process.stdout.write('[dev] synthetic credentials generated in-memory only (not logged)\n');
    installSignalHandlers(close);
  } else {
    const configPath = args.config as string;
    let mode: string;
    try {
      const loaded = loadProductionConfig(configPath);
      mode = loaded.mode;
    } catch (err) {
      if (err instanceof ConfigError) {
        process.stderr.write(`${err.message}\n`);
        process.exit(2);
      }
      throw err;
    }
    const { close } = await runProduction(configPath);
    process.stdout.write(`[ota-server] listening (${mode}; host/port from config; secrets are never logged)\n`);
    installSignalHandlers(close);
  }
}

const isDirectRun = process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main().catch((err) => {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(2);
    }
    process.stderr.write(
      // L-S4: no raw stack traces on the fatal path — driver and runtime
      // errors can embed file paths, config values or connection metadata.
      `fatal: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}\n`,
    );
    process.exit(1);
  });
}
