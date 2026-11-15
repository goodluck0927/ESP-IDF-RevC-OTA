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
