/**
 * Credential handling (design §16.3/16.4): one service token for the
 * internal publisher/CLI API, one token per registered device. Tokens are
 * stored hashed (SHA-256) and compared via digest, never logged or echoed.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { OtaError } from './errors.ts';

export interface OtaServerDevice {
  device_id: string;
  token: string;
  chip: string;
  board_id: string;
  partition_layout: string;
}

export interface DeviceIndex {
  byTokenHash: Map<string, OtaServerDevice>;
  byDeviceId: Map<string, OtaServerDevice>;
}

const OBVIOUS_PLACEHOLDER = /^(<[^>]*>|\{[^}]*\}|change[-_]?me|placeholder|example[-_]?token|your[-_].*|x+)$/i;

export function looksLikePlaceholderToken(token: string): boolean {
  return OBVIOUS_PLACEHOLDER.test(token.trim());
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function tokensEqual(a: string, b: string): boolean {
  const da = createHash('sha256').update(a, 'utf8').digest();
  const db = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(da, db);
}

export function buildDeviceIndex(devices: readonly OtaServerDevice[]): DeviceIndex {
  const byTokenHash = new Map<string, OtaServerDevice>();
  const byDeviceId = new Map<string, OtaServerDevice>();
  for (const device of devices) {
    const tokenHash = sha256Hex(device.token);
    if (byTokenHash.has(tokenHash)) {
      throw new Error(`duplicate device token detected (device_id "${device.device_id}" shares a token with another device)`);
    }
    if (byDeviceId.has(device.device_id)) {
      throw new Error(`duplicate device_id in registry: "${device.device_id}"`);
    }
    byTokenHash.set(tokenHash, device);
    byDeviceId.set(device.device_id, device);
  }
  return { byTokenHash, byDeviceId };
}

function extractToken(request: FastifyRequest, header: string): string {
  const raw = request.headers[header];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string' || value.length === 0) {
    return '';
  }
  return value;
}

export interface ServiceAuth {
  readonly tokenHash: string;
  authenticate(request: FastifyRequest): void;
}

export function createServiceAuth(serviceToken: string): ServiceAuth {
  const tokenHash = sha256Hex(serviceToken);
  return {
    tokenHash,
    authenticate(request: FastifyRequest): void {
      const presented = extractToken(request, 'x-service-token');
      if (presented.length === 0) {
        throw new OtaError(401, 'SERVICE_TOKEN_INVALID', 'missing X-Service-Token header', {});
      }
      if (!tokensEqual(presented, serviceToken) || sha256Hex(presented) !== tokenHash) {
        throw new OtaError(401, 'SERVICE_TOKEN_INVALID', 'invalid X-Service-Token credential', {});
      }
    },
  };
}

export function authenticateDevice(deviceIndex: DeviceIndex, request: FastifyRequest): OtaServerDevice {
  const presented = extractToken(request, 'x-device-token');
  if (presented.length === 0) {
    throw new OtaError(401, 'DEVICE_TOKEN_INVALID', 'missing X-Device-Token header', {});
  }
  const device = deviceIndex.byTokenHash.get(sha256Hex(presented));
  if (!device) {
    throw new OtaError(401, 'DEVICE_TOKEN_INVALID', 'invalid X-Device-Token credential', {});
  }
  return device;
}

// ---------------------------------------------------------------------------
// M-2: hand-rolled failure rate limiting for device authentication.
// No npm dependency: a fixed-window counter per (source, claimed device id)
// key, held in process memory. After `maxFailures` failed attempts inside
// one window the key is blocked (429) until the window rolls over; a
// SUCCESSFUL authentication clears the key, so a transient mistyped token
// never locks a healthy device out. This is per-process state: it bounds
// online guessing against one server instance and produces audit-visible
// rejection logs; distributed fleets would need a shared store (out of
// scope, documented in the security notes).
// ---------------------------------------------------------------------------

export interface FailureRateLimiterOptions {
  /** Fixed window length in milliseconds (default 60 000). */
  readonly windowMs?: number | undefined;
  /** Failed attempts tolerated per window before the key is blocked (default 10). */
  readonly maxFailures?: number | undefined;
  /** Injectable clock for tests. */
  readonly now?: (() => number) | undefined;
}

export interface FailureRateLimiter {
  readonly windowMs: number;
  readonly maxFailures: number;
  /** True while the key has exhausted its failure budget in the current window. */
  isBlocked(key: string): boolean;
  /** Milliseconds until the current window for the key rolls over (0 when not blocked). */
  retryAfterMs(key: string): number;
  /** Count one failed attempt; opens a new window when the previous one expired. */
  recordFailure(key: string): void;
  /** Clear all failure state for the key (call on successful authentication). */
  reset(key: string): void;
}

/** Hard cap on tracked keys so attacker-chosen claimed ids cannot grow memory unboundedly. */
const MAX_TRACKED_KEYS = 10_000;

export function createFailureRateLimiter(options: FailureRateLimiterOptions = {}): FailureRateLimiter {
  const windowMs = options.windowMs ?? 60_000;
  const maxFailures = options.maxFailures ?? 10;
  const now = options.now ?? Date.now;
  if (!Number.isSafeInteger(windowMs) || windowMs < 1) {
    throw new Error('createFailureRateLimiter: windowMs must be a positive integer');
  }
  if (!Number.isSafeInteger(maxFailures) || maxFailures < 1) {
    throw new Error('createFailureRateLimiter: maxFailures must be a positive integer');
  }
  const windows = new Map<string, { windowStart: number; failures: number }>();
  const live = (key: string): { windowStart: number; failures: number } | undefined => {
    const state = windows.get(key);
    if (state === undefined) return undefined;
    if (now() - state.windowStart >= windowMs) {
      windows.delete(key);
      return undefined;
    }
    return state;
  };
  return {
    windowMs,
    maxFailures,
    isBlocked(key: string): boolean {
      const state = live(key);
      return state !== undefined && state.failures >= maxFailures;
    },
    retryAfterMs(key: string): number {
      const state = live(key);
      if (state === undefined || state.failures < maxFailures) return 0;
      const remaining = state.windowStart + windowMs - now();
      return remaining > 0 ? remaining : 0;
    },
    recordFailure(key: string): void {
      const state = live(key);
      const at = now();
      if (state === undefined) {
        if (windows.size >= MAX_TRACKED_KEYS) {
          // Bound memory: first drop expired windows, then stop accounting
          // for NEW keys instead of growing (blocking degrades, never OOM).
          for (const [stale, entry] of windows) {
            if (at - entry.windowStart >= windowMs) windows.delete(stale);
          }
          if (windows.size >= MAX_TRACKED_KEYS) return;
        }
        windows.set(key, { windowStart: at, failures: 1 });
        return;
      }
      state.failures += 1;
    },
    reset(key: string): void {
      windows.delete(key);
    },
  };
}

export function assertCredentialsDistinct(serviceToken: string, devices: readonly OtaServerDevice[]): void {
  const serviceHash = sha256Hex(serviceToken);
  for (const device of devices) {
    if (sha256Hex(device.token) === serviceHash) {
      throw new Error(
        `device "${device.device_id}" must not reuse the service token; service and device credentials must be distinct`,
      );
    }
  }
}
