/**
 * Production-entry MQTT telemetry runtime (design §7/§8.1/§11.1; W4).
 *
 * Strict opt-in composition around the accepted session coordinator and the
 * coordinator-owned MQTT.js transport adapter:
 *
 *   - The server config gains one optional absolute path (`mqtt_config_file`).
 *     Its JSON is parsed HERE, strictly (unknown keys rejected, every path
 *     absolute, bounded finite gateway registry, per-enrollment scalar shape
 *     validated rather than cast), and may fail startup BEFORE the OTA
 *     database is opened.
 *   - Exactly one authentication method is required: a username +
 *     password_file pair, or a client_cert_file/client_key_file mTLS pair.
 *     Secrets are read into memory and NEVER logged; error messages never
 *     echo config contents, usernames, passwords or raw I/O errors.
 *   - The MQTT.js factory is resolved at runtime via createRequire with
 *     normal package resolution (deployment installs mqtt@5.16.1 externally
 *     through NODE_PATH); nothing about MQTT is imported statically. Tests
 *     inject a fake factory.
 *   - The runtime starts asynchronously AFTER the HTTPS listener is up: a TLS
 *     or broker outage degrades telemetry but never the OTA API. Reconnect
 *     uses bounded exponential backoff with a single-flight loop.
 *   - stop() must run before the database closes (including a direct
 *     app.close()), which the caller arranges via a pre-close hook.
 *
 * Flagged policy boundaries (kept out of the public API on purpose):
 * wire-loss detection polls the sanitized session snapshot (the transport's
 * single disconnect slot belongs to the session), each reconnect re-issues a
 * fresh §7 challenge to every gateway, the reconnect failure budget is
 * forgiven only after a stability window (immediate post-start loss keeps
 * backing off). A trusted online announcement schedules a paced challenge.
 * Stale-boot eviction remains an explicit operator decision.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { ConfigError } from './config.ts';
import { gatewayMqttRoute, parseSemVer } from './contracts-api.ts';
import type { OtaDatabase } from './db.ts';
import type { Storage } from './storage.ts';
import {
  createGatewayMqttSession,
  type GatewayMqttSession,
  type GatewayMqttSessionSnapshot,
} from './gateway-mqtt-session.ts';
import { createGatewayMqttJsTransport, type MqttJsConnect } from './gateway-mqttjs-transport.ts';
import type { GatewayRegistration } from './gateway-boot-authority.ts';
import type { TrustedEnrollment } from './telemetry-store.ts';

// ---------------------------------------------------------------------------
// bounds
// ---------------------------------------------------------------------------

export const MAX_MQTT_GATEWAYS = 16;
export const MAX_MQTT_ENROLLMENTS_PER_GATEWAY = 32;
export const MQTT_PASSWORD_MAX_BYTES = 256;
export const REQUIRED_MQTTJS_VERSION = '5.16.1';
export const DEFAULT_MQTT_RETRY_SCHEDULE_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000];
export const DEFAULT_MQTT_LOSS_POLL_MS = 1_000;
/**
 * A connection must stay up this long (monotonic poll accumulation) before
 * the reconnect failure budget is forgiven. Wire loss BEFORE the window
 * completes keeps backing off, so a pathological deferred backlog packet
 * that returns no-ACK and kills every fresh connection right after CONNACK
 * produces bounded exponential backoff rather than a fast reconnect loop.
 */
export const DEFAULT_MQTT_RECONNECT_STABILITY_MS = 30_000;

const ROOT_ROUTE_PROBE_GATEWAY = 'gw-001';
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
const MQTT_USERNAME_PATTERN = /^[A-Za-z0-9_.@:-]{1,128}$/;
const ENROLLMENT_PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ENROLLMENT_DEVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{2,95}$/;
const MIN_ACCEPTED_INTERVAL_MS = 100;
const MAX_ACCEPTED_INTERVAL_MS = 60_000;
const MAX_TRACKED_DELAYS = 64;

// ---------------------------------------------------------------------------
// strict MQTT config parsing (paths only; file bytes read by the loader)
// ---------------------------------------------------------------------------

export type MqttRuntimeAuthPaths =
  | { readonly kind: 'user'; readonly username: string; readonly password_file: string }
  | { readonly kind: 'mtls'; readonly client_cert_file: string; readonly client_key_file: string };

export interface ParsedMqttGateway {
  readonly gatewayId: string;
  readonly enrollments: readonly TrustedEnrollment[];
}

export interface ParsedMqttRuntimeConfig {
  readonly broker_url: string;
  readonly client_id: string;
  readonly root: string;
  readonly ca_file: string;
  readonly auth: MqttRuntimeAuthPaths;
  readonly gateways: readonly ParsedMqttGateway[];
}

/** Loaded runtime inputs: secrets held in memory, never logged. */
export interface LoadedMqttRuntimeConfig {
  readonly broker_url: string;
  readonly client_id: string;
  readonly root: string;
  readonly ca: Buffer;
  readonly clientTls: { readonly cert: Buffer; readonly key: Buffer } | null;
  readonly auth: { readonly username: string; readonly password: string } | null;
  readonly gateways: readonly GatewayRegistration[];
}

function isPlainObject(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function stripLeadingBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function validateBrokerUrl(value: unknown, problems: string[], source: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    problems.push(`${source}: "broker_url" must be a non-empty string`);
    return;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    problems.push(`${source}: "broker_url" is not a valid URL`);
    return;
  }
  if (url.protocol !== 'mqtts:') {
    problems.push(`${source}: "broker_url" must use mqtts://`);
  }
  if (url.hostname === '' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    problems.push(`${source}: "broker_url" must be a bare mqtts host without credentials, query or fragment`);
  }
  if (url.pathname !== '' && url.pathname !== '/') {
    problems.push(`${source}: "broker_url" must not carry a path`);
  }
}

function validateEnrollment(
  entry: unknown,
  index: number,
  gatewayId: string,
  problems: string[],
  source: string,
): TrustedEnrollment | null {
  const where = `${source}: gateways enrollment[${index}]`;
  if (!isPlainObject(entry)) {
    problems.push(`${where}: must be an object`);
    return null;
  }
  for (const key of Object.keys(entry)) {
    if (!['gateway_id', 'device_id', 'profile_id', 'profile_version', 'accepted_interval_ms', 'status'].includes(key)) {
      problems.push(`${where}: unknown field "${key}"`);
    }
  }
  const deviceId = entry['device_id'];
  const profileId = entry['profile_id'];
  const profileVersion = entry['profile_version'];
  const interval = entry['accepted_interval_ms'];
  const status = entry['status'];
  if (entry['gateway_id'] !== gatewayId) {
    problems.push(`${where}: "gateway_id" must match the enclosing registry gateway`);
  }
  if (typeof deviceId !== 'string' || !deviceId.startsWith(`${gatewayId}/`) || !ENROLLMENT_DEVICE_ID_PATTERN.test(deviceId)) {
    problems.push(`${where}: "device_id" must be a bounded composite id under the owning gateway`);
    return null;
  }
  if (typeof profileId !== 'string' || !ENROLLMENT_PROFILE_ID_PATTERN.test(profileId)) {
    problems.push(`${where}: "profile_id" must match [a-z0-9][a-z0-9_-]{0,63}`);
    return null;
  }
  if (typeof profileVersion !== 'string') {
    problems.push(`${where}: "profile_version" must be a semantic version string`);
    return null;
  }
  try {
    parseSemVer(profileVersion);
  } catch {
    problems.push(`${where}: "profile_version" must be a semantic version string`);
    return null;
  }
  if (
    typeof interval !== 'number' || !Number.isSafeInteger(interval) ||
    interval < MIN_ACCEPTED_INTERVAL_MS || interval > MAX_ACCEPTED_INTERVAL_MS
  ) {
    problems.push(`${where}: "accepted_interval_ms" must be an integer between ${MIN_ACCEPTED_INTERVAL_MS} and ${MAX_ACCEPTED_INTERVAL_MS}`);
    return null;
  }
  if (status !== 'accepted' && status !== 'candidate') {
    problems.push(`${where}: "status" must be "accepted" or "candidate"`);
    return null;
  }
  // Validated scalars only: construct and freeze a fresh entry so later
  // mutation of the parsed JSON cannot alter the trusted registry.
  return Object.freeze({
    gateway_id: gatewayId,
    device_id: deviceId,
    profile_id: profileId,
    profile_version: profileVersion,
    accepted_interval_ms: interval,
    status,
  });
}

function validateGatewayEntry(
  entry: unknown,
  index: number,
  problems: string[],
  source: string,
  root: string,
  seenIds: Set<string>,
): { gatewayId: string; enrollments: readonly TrustedEnrollment[] } | null {
  const where = `${source}: gateways[${index}]`;
  if (!isPlainObject(entry)) {
    problems.push(`${where}: must be an object`);
    return null;
  }
  for (const key of Object.keys(entry)) {
    if (key !== 'gateway_id' && key !== 'enrollments') {
      problems.push(`${where}: unknown field "${key}"`);
    }
  }
  const gatewayId = entry['gateway_id'];
  if (typeof gatewayId !== 'string' || gatewayId.length === 0) {
    problems.push(`${where}: "gateway_id" must be a non-empty string`);
    return null;
  }
  try {
    // Identity + root shape stay centralized in the shared route contract.
    gatewayMqttRoute(root, gatewayId, 'status');
  } catch {
    problems.push(`${where}: "gateway_id" is not a valid route identity`);
    return null;
  }
  if (seenIds.has(gatewayId)) {
    problems.push(`${where}: duplicate "gateway_id"`);
    return null;
  }
  seenIds.add(gatewayId);
  const enrollmentsRaw = entry['enrollments'];
  if (!Array.isArray(enrollmentsRaw) || enrollmentsRaw.length > MAX_MQTT_ENROLLMENTS_PER_GATEWAY) {
    problems.push(`${where}: "enrollments" must be an array of at most ${MAX_MQTT_ENROLLMENTS_PER_GATEWAY} entries`);
    return null;
  }
  const enrollments: TrustedEnrollment[] = [];
  const problemsBefore = problems.length;
  enrollmentsRaw.forEach((enrollment, enrollmentIndex) => {
    const validated = validateEnrollment(enrollment, enrollmentIndex, gatewayId, problems, source);
    if (validated !== null) {
      enrollments.push(validated);
    }
  });
  if (problems.length > problemsBefore) {
    return null;
  }
  return { gatewayId, enrollments };
}

/**
 * Strictly parse the MQTT runtime config (unknown values, never a cast).
 * `source` labels problems; no config value that could carry a secret
 * (username, password) is ever echoed into them.
 */
export function parseMqttRuntimeConfig(raw: unknown, source: string): ParsedMqttRuntimeConfig {
  if (!isPlainObject(raw)) {
    throw new ConfigError([`${source}: top level must be a JSON object`]);
  }
  const problems: string[] = [];
  for (const key of Object.keys(raw)) {
    if (
      !['broker_url', 'client_id', 'root', 'ca_file', 'gateways',
        'username', 'password_file', 'client_cert_file', 'client_key_file'].includes(key)
    ) {
      problems.push(`${source}: unknown key "${key}"`);
    }
  }
  validateBrokerUrl(raw['broker_url'], problems, source);
  const clientId = raw['client_id'];
  if (typeof clientId !== 'string' || !CLIENT_ID_PATTERN.test(clientId)) {
    problems.push(`${source}: "client_id" must match [A-Za-z0-9_.-]{1,128}`);
  }
  const root = raw['root'];
  if (typeof root !== 'string' || root.length === 0) {
    problems.push(`${source}: "root" must be a non-empty MQTT topic root`);
  } else {
    try {
      gatewayMqttRoute(root, ROOT_ROUTE_PROBE_GATEWAY, 'status');
    } catch {
      problems.push(`${source}: "root" is not a valid shared route root`);
    }
  }
  const caFile = raw['ca_file'];
  if (typeof caFile !== 'string' || caFile.length === 0) {
    problems.push(`${source}: "ca_file" must be a non-empty string`);
  }
  for (const key of ['password_file', 'client_cert_file', 'client_key_file'] as const) {
    const value = raw[key];
    if (value !== undefined && (typeof value !== 'string' || value.length === 0)) {
      problems.push(`${source}: "${key}" must be a non-empty string when present`);
    }
  }
  const username = typeof raw['username'] === 'string' ? raw['username'] : undefined;
  if (username !== undefined && !MQTT_USERNAME_PATTERN.test(username)) {
    problems.push(`${source}: "username" must be a bounded credential-safe string when present`);
  }

  // Exactly one explicit authentication method.
  const passwordFile = typeof raw['password_file'] === 'string' ? raw['password_file'] : undefined;
  const clientCertFile = typeof raw['client_cert_file'] === 'string' ? raw['client_cert_file'] : undefined;
  const clientKeyFile = typeof raw['client_key_file'] === 'string' ? raw['client_key_file'] : undefined;
  const hasUserPair = username !== undefined || passwordFile !== undefined;
  const hasTlsPair = clientCertFile !== undefined || clientKeyFile !== undefined;
  let auth: MqttRuntimeAuthPaths | null = null;
  if (hasUserPair && hasTlsPair) {
    problems.push(`${source}: configure exactly one authentication method (username+password_file or client_cert_file+client_key_file)`);
  } else if (!hasUserPair && !hasTlsPair) {
    problems.push(`${source}: explicit broker authentication is required (username+password_file or client_cert_file+client_key_file)`);
  } else if (hasUserPair) {
    if (username === undefined || passwordFile === undefined || !MQTT_USERNAME_PATTERN.test(username)) {
      problems.push(`${source}: "username" and "password_file" must be configured together as bounded strings`);
    } else {
      auth = { kind: 'user', username, password_file: passwordFile };
    }
  } else {
    if (clientCertFile === undefined || clientKeyFile === undefined) {
      problems.push(`${source}: "client_cert_file" and "client_key_file" must be configured together`);
    } else {
      auth = { kind: 'mtls', client_cert_file: clientCertFile, client_key_file: clientKeyFile };
    }
  }

  const gatewaysRaw = raw['gateways'];
  if (!Array.isArray(gatewaysRaw) || gatewaysRaw.length === 0 || gatewaysRaw.length > MAX_MQTT_GATEWAYS) {
    problems.push(`${source}: "gateways" must be an array of 1..${MAX_MQTT_GATEWAYS} registry entries`);
  }
  const seenIds = new Set<string>();
  const gateways: ParsedMqttGateway[] = [];
  const rootValue = root as string; // string type established above; problems throw before use
  if (Array.isArray(gatewaysRaw)) {
    gatewaysRaw.forEach((entry, index) => {
      const validated = validateGatewayEntry(entry, index, problems, source, rootValue, seenIds);
      if (validated !== null) {
        gateways.push(validated);
      }
    });
  }
  if (problems.length > 0) {
    throw new ConfigError(problems);
  }

  // Path checks last: they need the string type established above.
  const absoluteChecks: readonly (readonly [string, string])[] = [
    ['ca_file', caFile as string],
    ...(auth !== null && auth.kind === 'user' ? ([['password_file', auth.password_file]] as const) : []),
    ...(auth !== null && auth.kind === 'mtls'
      ? ([['client_cert_file', auth.client_cert_file], ['client_key_file', auth.client_key_file]] as const)
      : []),
  ];
  for (const [key, value] of absoluteChecks) {
    if (!path.isAbsolute(value)) {
      problems.push(`${source}: "${key}" must be an absolute path`);
    }
  }
  if (problems.length > 0) {
    throw new ConfigError(problems);
  }
  return {
    broker_url: raw['broker_url'] as string,
    client_id: clientId as string,
    root: rootValue,
    ca_file: caFile as string,
    auth: auth as MqttRuntimeAuthPaths,
    gateways,
  };
}

function readConfigFileBytes(file: string, label: string): Buffer {
  try {
    const bytes = fs.readFileSync(file);
    if (bytes.length === 0) {
      throw new ConfigError([`${label} file "${file}" is empty`]);
    }
    return bytes;
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError([`${label} file "${file}" could not be read`]);
  }
}

/**
 * Load and fully validate the MQTT runtime config file. Read failures are
 * reported by path only; file CONTENTS (passwords, keys) never enter any
 * message. Throws ConfigError, so a malformed optional configuration fails
 * production startup before the OTA database is opened.
 */
export function loadMqttRuntimeConfig(file: string): LoadedMqttRuntimeConfig {
  let rawText: string;
  try {
    rawText = fs.readFileSync(file, 'utf8');
  } catch {
    throw new ConfigError([`mqtt_config_file "${file}" could not be read`]);
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(stripLeadingBom(rawText));
  } catch {
    throw new ConfigError([`mqtt_config_file "${file}" is not valid JSON`]);
  }
  const parsed = parseMqttRuntimeConfig(rawJson, 'mqtt config');
  const ca = readConfigFileBytes(parsed.ca_file, 'ca_file');
  if (parsed.auth.kind === 'mtls') {
    const cert = readConfigFileBytes(parsed.auth.client_cert_file, 'client_cert_file');
    const key = readConfigFileBytes(parsed.auth.client_key_file, 'client_key_file');
    return {
      broker_url: parsed.broker_url,
      client_id: parsed.client_id,
      root: parsed.root,
      ca,
      clientTls: { cert, key },
      auth: null,
      gateways: parsed.gateways,
    };
  }
  let password = '';
  try {
    password = stripLeadingBom(fs.readFileSync(parsed.auth.password_file, 'utf8')).trim();
  } catch {
    throw new ConfigError([`password_file "${parsed.auth.password_file}" could not be read`]);
  }
  if (password.length === 0) {
    throw new ConfigError([`password_file "${parsed.auth.password_file}" is empty`]);
  }
  if (Buffer.byteLength(password, 'utf8') > MQTT_PASSWORD_MAX_BYTES) {
    throw new ConfigError([`password_file must hold at most ${MQTT_PASSWORD_MAX_BYTES} bytes`]);
  }
  return {
    broker_url: parsed.broker_url,
    client_id: parsed.client_id,
    root: parsed.root,
    ca,
    clientTls: null,
    auth: { username: parsed.auth.username, password },
    gateways: parsed.gateways,
  };
}

// ---------------------------------------------------------------------------
// MQTT.js factory resolution (runtime only, never a static import)
// ---------------------------------------------------------------------------

/**
 * Resolve the MQTT.js connect function through normal package resolution
 * (deployment installs mqtt@5.16.1 externally, e.g. via NODE_PATH). Bounded,
 * sanitized errors: no paths or raw module errors are exposed.
 */
export function resolveMqttJsConnect(): MqttJsConnect {
  let requireFn: NodeRequire;
  let mod: unknown;
  let version: unknown;
  try {
    requireFn = createRequire(import.meta.url);
    mod = requireFn('mqtt');
    version = (requireFn('mqtt/package.json') as { version?: unknown }).version;
  } catch {
    throw new Error(`mqtt package ${REQUIRED_MQTTJS_VERSION} is not available to this deployment`);
  }
  if (typeof mod !== 'object' || mod === null || typeof (mod as { connect?: unknown }).connect !== 'function') {
    throw new Error('mqtt package does not expose a connect function');
  }
  if (version !== REQUIRED_MQTTJS_VERSION) {
    throw new Error(`mqtt package version mismatch: this deployment requires ${REQUIRED_MQTTJS_VERSION}`);
  }
  return (mod as { connect: MqttJsConnect }).connect;
}

// ---------------------------------------------------------------------------
// runtime
// ---------------------------------------------------------------------------

export type GatewayMqttRuntimeState = 'idle' | 'starting' | 'running' | 'retrying' | 'failed' | 'stopped';

export interface GatewayMqttRuntimeSnapshot {
  readonly state: GatewayMqttRuntimeState;
  /** Total session start attempts (connect/subscribe/challenge cycles). */
  readonly startAttempts: number;
  /** Backoff delays actually awaited (diagnostics, bounded to the last 64). */
  readonly awaitedDelaysMs: readonly number[];
  readonly session: GatewayMqttSessionSnapshot;
}

export interface GatewayMqttRuntimeOptions {
  readonly db: Storage | OtaDatabase;
  readonly parsed: LoadedMqttRuntimeConfig;
  /** Injected factory (tests). Default: runtime resolution of mqtt@5.16.1. */
  readonly mqttConnect?: MqttJsConnect | undefined;
  readonly backoffScheduleMs?: readonly number[] | undefined;
  readonly lossPollMs?: number | undefined;
  /** Connection-stability window before the failure budget is forgiven. */
  readonly reconnectStabilityMs?: number | undefined;
  /** Injectable wait (tests). Default: a stop-wakeable setTimeout sleep. */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly monotonicNow?: (() => number) | undefined;
  readonly wallNow?: (() => number) | undefined;
}

export interface GatewayMqttRuntime {
  /** Kick the single-flight reconnect loop; resolves after the first start attempt settles. Never rejects. */
  start(): Promise<void>;
  /** Idempotent shutdown: supersede the session, stop retries, no background work outlives the call. */
  stop(): Promise<void>;
  getSnapshot(): GatewayMqttRuntimeSnapshot;
}

export function createGatewayMqttRuntime(options: GatewayMqttRuntimeOptions): GatewayMqttRuntime {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('createGatewayMqttRuntime: options object required');
  }
  if (options.db === null || typeof options.db !== 'object') {
    throw new TypeError('createGatewayMqttRuntime: db (open storage) required');
  }
  if (options.parsed === null || typeof options.parsed !== 'object') {
    throw new TypeError('createGatewayMqttRuntime: parsed (loadMqttRuntimeConfig result) required');
  }
  const schedule = options.backoffScheduleMs ?? DEFAULT_MQTT_RETRY_SCHEDULE_MS;
  if (
    !Array.isArray(schedule) || schedule.length === 0 ||
    schedule.some((delay) => typeof delay !== 'number' || !Number.isSafeInteger(delay) || delay < 0)
  ) {
    throw new TypeError('createGatewayMqttRuntime: backoffScheduleMs must be non-empty safe non-negative integers');
  }
  const pollMs = options.lossPollMs ?? DEFAULT_MQTT_LOSS_POLL_MS;
  if (typeof pollMs !== 'number' || !Number.isSafeInteger(pollMs) || pollMs < 1) {
    throw new TypeError('createGatewayMqttRuntime: lossPollMs must be a positive safe integer');
  }
  const stabilityMs = options.reconnectStabilityMs ?? DEFAULT_MQTT_RECONNECT_STABILITY_MS;
  if (typeof stabilityMs !== 'number' || !Number.isSafeInteger(stabilityMs) || stabilityMs < 1) {
    throw new TypeError('createGatewayMqttRuntime: reconnectStabilityMs must be a positive safe integer');
  }
  const monotonicNow = options.monotonicNow ?? (() => Math.round(process.uptime() * 1000));
  const wallNow = options.wallNow ?? Date.now;
  if (typeof monotonicNow !== 'function' || typeof wallNow !== 'function') {
    throw new TypeError('createGatewayMqttRuntime: monotonicNow and wallNow must be functions');
  }

  // Exact generated inbound routes from the trusted registry: two per gateway.
  const inboundTopics: string[] = [];
  for (const gateway of options.parsed.gateways) {
    inboundTopics.push(gatewayMqttRoute(options.parsed.root, gateway.gatewayId, 'status').topic);
    inboundTopics.push(gatewayMqttRoute(options.parsed.root, gateway.gatewayId, 'telemetry').topic);
  }
  const mqttConnect = options.mqttConnect ?? resolveMqttJsConnect();
  const transport = createGatewayMqttJsTransport(
    {
      url: options.parsed.broker_url,
      clientId: options.parsed.client_id,
      ca: options.parsed.ca,
      ...(options.parsed.clientTls !== null ? { clientTls: options.parsed.clientTls } : {}),
      ...(options.parsed.auth !== null ? { auth: options.parsed.auth } : {}),
      inboundTopics,
    },
    mqttConnect,
  );
  // The exact trusted status routes bound both collections by the registry size.
  const announced = new Set<string>();
  const nextChallengeMs = new Map<string, number>();
  const announceRetryMs = 3000;
  const ses: GatewayMqttSession = createGatewayMqttSession({
    root: options.parsed.root,
    gateways: options.parsed.gateways,
    db: options.db,
    transport,
    monotonicNow,
    wallNow,
    onStatusAnnouncement: (gatewayId) => { announced.add(gatewayId); },
  });

  let state: GatewayMqttRuntimeState = 'idle';
  let stopRequested = false;
  let runPromise: Promise<void> | null = null;
  let startAttempts = 0;
  let wake: (() => void) | null = null;
  const awaitedDelaysMs: number[] = [];
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          wake = null;
          resolve();
        }, ms);
        wake = () => {
          clearTimeout(timer);
          wake = null;
          resolve();
        };
      }));

  function recordDelay(ms: number): void {
    awaitedDelaysMs.push(ms);
    if (awaitedDelaysMs.length > MAX_TRACKED_DELAYS) {
      awaitedDelaysMs.shift();
    }
  }

  async function run(firstCycleDone: () => void): Promise<void> {
    let failures = 0;
    while (!stopRequested) {
      state = failures === 0 ? 'starting' : 'retrying';
      announced.clear();
      nextChallengeMs.clear();
      let result: { kind: string } | null = null;
      try {
        startAttempts += 1;
        result = await ses.start();
      } catch {
        result = null; // session.start maps transport failures; never crash the loop
      }
      firstCycleDone();
      if (stopRequested) return;
      if (result !== null && result.kind === 'started') {
        state = 'running';
        // Wire-loss policy: poll the sanitized session snapshot; the
        // transport's single disconnect slot belongs to the session. The
        // failure budget is only forgiven once the connection has proven
        // stable, so loss immediately after a successful start (e.g. a
        // deferred backlog packet that keeps returning no-ACK) applies the
        // next backoff step instead of hot-looping reconnects.
        let heldMs = 0;
        let lostBeforeStable = false;
        while (!stopRequested) {
          await sleep(pollMs);
          if (stopRequested) return;
          const sessionState = ses.getSnapshot().state;
          if (sessionState === 'disconnected' || sessionState === 'stopped' || sessionState === 'failed') {
            lostBeforeStable = heldMs < stabilityMs;
            break;
          }
          heldMs += pollMs;
          if (announced.size !== 0) {
            const now = monotonicNow();
            if (Number.isSafeInteger(now) && now >= 0 && Number.isSafeInteger(now + announceRetryMs)) {
              for (const gatewayId of announced) {
                if (now < (nextChallengeMs.get(gatewayId) ?? 0)) continue;
                announced.delete(gatewayId);
                nextChallengeMs.set(gatewayId, now + announceRetryMs);
                // Outside the inbound callback so the client can complete PUBACK independently.
                await ses.rechallenge(gatewayId);
                break; // at most one rechallenge per poll and no overlapping publishes
              }
            }
          }
        }
        if (stopRequested) return;
        if (lostBeforeStable) {
          failures += 1;
          const delay = schedule[Math.min(failures - 1, schedule.length - 1)] as number;
          recordDelay(delay);
          await sleep(delay);
        } else {
          failures = 0; // stable run observed: a later loss reconnects promptly
        }
        continue; // reconnect, re-challenging every gateway
      }
      failures += 1;
      const delay = schedule[Math.min(failures - 1, schedule.length - 1)] as number;
      recordDelay(delay);
      await sleep(delay);
    }
  }

  return {
    async start(): Promise<void> {
      if (runPromise !== null || stopRequested) return;
      let firstCycleDone!: () => void;
      const firstCycle = new Promise<void>((resolve) => {
        firstCycleDone = resolve;
      });
      // The loop never rejects: start() stays bounded for the HTTPS caller.
      runPromise = run(firstCycleDone).catch(() => {
        if (!stopRequested) state = 'retrying';
      });
      await firstCycle;
    },
    async stop(): Promise<void> {
      stopRequested = true;
      wake?.();
      wake = null;
      await ses.stop();
      state = 'stopped';
      if (runPromise !== null) {
        await runPromise;
      }
    },
    getSnapshot(): GatewayMqttRuntimeSnapshot {
      return { state, startAttempts, awaitedDelaysMs: [...awaitedDelaysMs], session: ses.getSnapshot() };
    },
  };
}
