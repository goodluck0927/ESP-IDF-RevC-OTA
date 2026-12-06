/**
 * Production startup configuration (JSON file). Strict parsing: unknown
 * keys are rejected, all paths must be absolute, public_url must be
 * https, and secrets are read from separate files and checked against
 * placeholder patterns and minimum lengths. Deployment is either direct
 * TLS (tls_cert_file + tls_key_file) or an explicitly configured trusted
 * loopback reverse proxy (allow_loopback_reverse_proxy with a loopback
 * listen_host). Credential values are never echoed in error messages.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createSecureContext } from 'node:tls';
import { looksLikePlaceholderToken, sha256Hex, type OtaServerDevice } from './auth.ts';
import { isValidRetentionDays, MAX_RETENTION_DAYS } from './db.ts';
import {
  BOARD_ID_PATTERN,
  CHIP_PATTERN,
  DEVICE_ID_PATTERN,
  parseSemVer,
} from './contracts-api.ts';

export const SERVICE_TOKEN_MIN_LENGTH = 32;
export const DEVICE_TOKEN_MIN_LENGTH = 24;
export const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export interface ProductionConfig {
  db_path?: string | undefined;
  postgres_url_file?: string | undefined;
  artifact_dir: string;
  service_token_file: string;
  devices_file: string;
  listen_host: string;
  listen_port: number;
  public_url: string;
  tls_cert_file?: string | undefined;
  tls_key_file?: string | undefined;
  allow_loopback_reverse_proxy?: boolean | undefined;
  log_level?: string | undefined;
  /** Opt-in M1 MQTT telemetry runtime: absolute path to a strict MQTT JSON config (gateway-mqtt-runtime.ts). */
  mqtt_config_file?: string | undefined;
  /** Optional M-4 retention override: days of ota_reports/telemetry history to keep (default 90). */
  retention_days?: number | undefined;
}

const REQUIRED_KEYS = [
  'artifact_dir',
  'service_token_file',
  'devices_file',
  'listen_host',
  'listen_port',
  'public_url',
] as const;
const OPTIONAL_KEYS = [
  'db_path',
  'postgres_url_file',
  'tls_cert_file',
  'tls_key_file',
  'allow_loopback_reverse_proxy',
  'log_level',
  'mqtt_config_file',
  'retention_days',
] as const;
const LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error', 'silent']);

export class ConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`invalid server configuration:\n- ${problems.join('\n- ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

function isPlainObject(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function validateTokenFile(token: string, label: string, minLength: number): string {
  const trimmed = token.replace(/^\uFEFF/, '').trim();
  if (trimmed.length === 0) {
    throw new ConfigError([`${label} file is empty`]);
  }
  if (looksLikePlaceholderToken(trimmed)) {
    throw new ConfigError([`${label} looks like a placeholder value; generate a real secret`]);
  }
  if (trimmed.length < minLength) {
    throw new ConfigError([`${label} must be at least ${minLength} characters`]);
  }
  if (/\s/.test(trimmed)) {
    throw new ConfigError([`${label} must not contain whitespace`]);
  }
  return trimmed;
}

function readTokenFile(file: string, label: string, minLength: number): string {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new ConfigError([
      `${label} file "${file}" could not be read: ${err instanceof Error ? err.message : String(err)}`,
    ]);
  }
  return validateTokenFile(raw, label, minLength);
}

function validateDeviceRegistryEntry(entry: Record<string, unknown>, index: number): OtaServerDevice {
  const where = `devices_file registry[${index}]`;
  const problems: string[] = [];
  for (const key of Object.keys(entry)) {
    if (!['device_id', 'token', 'chip', 'board_id', 'partition_layout'].includes(key)) {
      problems.push(`${where}: unknown field "${key}"`);
    }
  }
  for (const key of ['device_id', 'token', 'chip', 'board_id', 'partition_layout'] as const) {
    if (typeof entry[key] !== 'string' || (entry[key] as string).length === 0) {
      problems.push(`${where}: field "${key}" must be a non-empty string`);
    }
  }
  const device: OtaServerDevice = {
    device_id: String(entry['device_id'] ?? ''),
    token: String(entry['token'] ?? ''),
    chip: String(entry['chip'] ?? ''),
    board_id: String(entry['board_id'] ?? ''),
    partition_layout: String(entry['partition_layout'] ?? ''),
  };
  if (!DEVICE_ID_PATTERN.test(device.device_id)) {
    problems.push(`${where}: device_id must match [a-z0-9][a-z0-9-]{0,47}`);
  }
  if (!CHIP_PATTERN.test(device.chip)) {
    problems.push(`${where}: chip must match [a-z0-9][a-z0-9-]{0,15}`);
  }
  if (!BOARD_ID_PATTERN.test(device.board_id)) {
    problems.push(`${where}: board_id must match [a-z0-9][a-z0-9._-]{0,63}`);
  }
  if (!BOARD_ID_PATTERN.test(device.partition_layout)) {
    problems.push(`${where}: partition_layout must match [a-z0-9][a-z0-9._-]{0,63}`);
  }
  if (looksLikePlaceholderToken(device.token)) {
    problems.push(`${where}: token looks like a placeholder value; generate a real secret`);
  } else if (device.token.length < DEVICE_TOKEN_MIN_LENGTH) {
    problems.push(`${where}: token must be at least ${DEVICE_TOKEN_MIN_LENGTH} characters`);
  } else if (/\s/.test(device.token)) {
    problems.push(`${where}: token must not contain whitespace`);
  }
  if (problems.length > 0) {
    throw new ConfigError(problems);
  }
  return device;
}

function readDevicesFile(file: string, serviceTokenHash: string): OtaServerDevice[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ConfigError([
      `devices_file "${file}" could not be parsed as JSON: ${err instanceof Error ? err.message : String(err)}`,
    ]);
  }
  if (!isPlainObject(raw) || !Array.isArray(raw['registry'])) {
    throw new ConfigError([`devices_file "${file}" must contain a JSON object with a "registry" array`]);
  }
  const registry = raw['registry'];
  for (const key of Object.keys(raw)) {
    if (key !== 'registry') {
      throw new ConfigError([`devices_file "${file}": unknown top-level field "${key}"`]);
    }
  }
  const devices: OtaServerDevice[] = [];
  const seenIds = new Set<string>();
  const seenTokenHashes = new Set<string>();
  const problems: string[] = [];
  registry.forEach((entry, index) => {
    if (!isPlainObject(entry)) {
      problems.push(`devices_file registry[${index}]: must be an object`);
      return;
    }
    const device = validateDeviceRegistryEntry(entry, index);
    if (seenIds.has(device.device_id)) {
      problems.push(`devices_file registry[${index}]: duplicate device_id "${device.device_id}"`);
    }
    const tokenHash = sha256Hex(device.token);
    if (seenTokenHashes.has(tokenHash)) {
      problems.push(`devices_file registry[${index}]: duplicate token (shared with another device)`);
    }
    if (tokenHash === serviceTokenHash) {
      problems.push(`devices_file registry[${index}]: device token must differ from the service token`);
    }
    seenIds.add(device.device_id);
    seenTokenHashes.add(tokenHash);
    devices.push(device);
  });
  if (problems.length > 0) {
    throw new ConfigError(problems);
  }
  return devices;
}

export function parseProductionConfig(raw: unknown, source: string): ProductionConfig {
  if (!isPlainObject(raw)) {
    throw new ConfigError([`${source}: top level must be a JSON object`]);
  }
  const problems: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!(REQUIRED_KEYS as readonly string[]).includes(key) && !(OPTIONAL_KEYS as readonly string[]).includes(key)) {
      problems.push(`${source}: unknown key "${key}"`);
    }
  }
  const stringKeys: (keyof ProductionConfig)[] = [
    'artifact_dir',
    'service_token_file',
    'devices_file',
    'listen_host',
    'public_url',
  ];
  const cfg: Record<string, unknown> = { ...raw };
  for (const key of stringKeys) {
    const value = cfg[key];
    if (typeof value !== 'string' || value.length === 0) {
      problems.push(`${source}: "${key}" must be a non-empty string`);
    }
  }
  const port = cfg['listen_port'];
  if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    problems.push(`${source}: "listen_port" must be an integer between 1 and 65535`);
  }
  for (const key of ['tls_cert_file', 'tls_key_file'] as const) {
    const value = cfg[key];
    if (value !== undefined && (typeof value !== 'string' || value.length === 0)) {
      problems.push(`${source}: "${key}" must be a non-empty string when present`);
    }
  }
  const loopback = cfg['allow_loopback_reverse_proxy'];
  if (loopback !== undefined && typeof loopback !== 'boolean') {
    problems.push(`${source}: "allow_loopback_reverse_proxy" must be a boolean when present`);
  }
  const logLevel = cfg['log_level'];
  if (logLevel !== undefined && (typeof logLevel !== 'string' || !LOG_LEVELS.has(logLevel))) {
    problems.push(`${source}: "log_level" must be one of debug/info/warn/error/silent`);
  }
  const retentionDays = cfg['retention_days'];
  if (retentionDays !== undefined && (typeof retentionDays !== 'number' || !isValidRetentionDays(retentionDays))) {
    problems.push(`${source}: "retention_days" must be an integer between 1 and ${MAX_RETENTION_DAYS}`);
  }
  for (const key of ['db_path', 'postgres_url_file', 'mqtt_config_file'] as const) {
    const value = cfg[key];
    if (value !== undefined && (typeof value !== 'string' || value.length === 0)) {
      problems.push(`${source}: "${key}" must be a non-empty string when present`);
    } else if (typeof value === 'string' && !path.isAbsolute(value)) {
      problems.push(`${source}: "${key}" must be an absolute path when present`);
    }
  }
  if ((cfg['db_path'] === undefined) === (cfg['postgres_url_file'] === undefined)) {
    problems.push(`${source}: specify exactly one of "db_path" and "postgres_url_file"`);
  }
  if (problems.length > 0) {
    throw new ConfigError(problems);
  }

  const config: ProductionConfig = {
    db_path: raw['db_path'] as string | undefined,
    postgres_url_file: raw['postgres_url_file'] as string | undefined,
    artifact_dir: raw['artifact_dir'] as string,
    service_token_file: raw['service_token_file'] as string,
    devices_file: raw['devices_file'] as string,
    listen_host: raw['listen_host'] as string,
    listen_port: raw['listen_port'] as number,
    public_url: raw['public_url'] as string,
    tls_cert_file: raw['tls_cert_file'] as string | undefined,
    tls_key_file: raw['tls_key_file'] as string | undefined,
    allow_loopback_reverse_proxy: raw['allow_loopback_reverse_proxy'] as boolean | undefined,
    log_level: raw['log_level'] as string | undefined,
    mqtt_config_file: raw['mqtt_config_file'] as string | undefined,
    retention_days: raw['retention_days'] as number | undefined,
  };

  // Paths must be absolute so a service started from an unexpected cwd
  // cannot silently point storage elsewhere.
  for (const key of ['artifact_dir', 'service_token_file', 'devices_file'] as const) {
    if (!path.isAbsolute(config[key])) {
      problems.push(`${source}: "${key}" must be an absolute path`);
    }
  }
  if (config.tls_cert_file !== undefined && !path.isAbsolute(config.tls_cert_file)) {
    problems.push(`${source}: "tls_cert_file" must be an absolute path`);
  }
  if (config.tls_key_file !== undefined && !path.isAbsolute(config.tls_key_file)) {
    problems.push(`${source}: "tls_key_file" must be an absolute path`);
  }
  if (problems.length > 0) {
    throw new ConfigError(problems);
  }
  return config;
}

export interface LoadedConfig {
  config: ProductionConfig;
  serviceToken: string;
  devices: OtaServerDevice[];
  tls: { cert: Buffer; key: Buffer } | null;
  mode: 'direct-tls' | 'loopback-reverse-proxy';
}

export function loadProductionConfig(configPath: string): LoadedConfig {
  let rawText: string;
  try {
    rawText = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    throw new ConfigError([`config file "${configPath}" could not be read: ${err instanceof Error ? err.message : String(err)}`]);
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new ConfigError([`config file "${configPath}" is not valid JSON: ${err instanceof Error ? err.message : String(err)}`]);
  }
  const config = parseProductionConfig(rawJson, 'config');

  const problems: string[] = [];

  // public_url must always be https; the device fleet never talks plain HTTP.
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(config.public_url);
  } catch {
    throw new ConfigError([`config: "public_url" is not a valid URL: ${config.public_url}`]);
  }
  if (parsedUrl.protocol !== 'https:') {
    problems.push(`config: "public_url" must use https:// (got "${parsedUrl.protocol}//")`);
  }
  if (parsedUrl.username !== '' || parsedUrl.password !== '') {
    problems.push('config: "public_url" must not embed credentials');
  }
  if (parsedUrl.hash !== '') {
    problems.push('config: "public_url" must not contain a fragment');
  }

  // TLS: direct pair, or explicit trusted loopback reverse proxy.
  const hasCert = config.tls_cert_file !== undefined;
  const hasKey = config.tls_key_file !== undefined;
  let tls: LoadedConfig['tls'] = null;
  if (hasCert !== hasKey) {
    problems.push('config: "tls_cert_file" and "tls_key_file" must be configured together');
  } else if (hasCert && hasKey) {
    try {
      const cert = fs.readFileSync(config.tls_cert_file as string);
      const key = fs.readFileSync(config.tls_key_file as string);
      try {
        createSecureContext({ cert, key });
      } catch (err) {
        problems.push(
          `config: TLS cert/key pair is invalid: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      tls = { cert, key };
    } catch (err) {
      problems.push(
        `config: TLS file could not be read: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else if (config.allow_loopback_reverse_proxy !== true || !LOOPBACK_HOSTS.has(config.listen_host)) {
    problems.push(
      'config: configure either a TLS cert/key pair for direct HTTPS, or set allow_loopback_reverse_proxy=true with a loopback listen_host (127.0.0.1/::1/localhost) behind a trusted reverse proxy that terminates TLS',
    );
  }

  const serviceToken = readTokenFile(config.service_token_file, 'service_token_file', SERVICE_TOKEN_MIN_LENGTH);
  const devices = readDevicesFile(config.devices_file, sha256Hex(serviceToken));

  if (problems.length > 0) {
    throw new ConfigError(problems);
  }

  const mode: LoadedConfig['mode'] = tls !== null ? 'direct-tls' : 'loopback-reverse-proxy';
  return { config, serviceToken, devices, tls, mode };
}

/** Helper for config generators: assert a dev/prod semantic version string. */
export function assertVersionString(value: string): void {
  try {
    parseSemVer(value);
  } catch {
    throw new Error(`invalid semantic version: ${value}`);
  }
}
