import { ContractError } from "./errors.ts";
import { expectSemVer } from "./semver.ts";
import { expectObject, expectSafeIntegerInRange, expectString, hasField, requireField, requireTopLevelObject } from "./shared.ts";
import { gatewayMqttRoute, parseGatewayEnvelope, readGatewaySensor, SENSOR_UNITS } from "./telemetry.ts";
import type { GatewayEnvelope, SensorBus, SensorField } from "./telemetry.ts";

const CONTEXT = "gateway snapshot";
const MAX = Number.MAX_SAFE_INTEGER;
export const INVENTORY_PROFILE_STATUSES = Object.freeze(["bound", "feature_match", "candidate", "unknown"] as const);
export type InventoryProfileStatus = typeof INVENTORY_PROFILE_STATUSES[number];

interface GatewaySensor {
  readonly device_id: string;
  readonly bus: SensorBus;
}

export interface GatewayInventoryDevice extends GatewaySensor {
  readonly profile_id: string | null;
  readonly profile_status: InventoryProfileStatus;
  readonly fields: readonly SensorField[];
  readonly sample_interval_ms: number | null;
  readonly accepted_interval_ms: number | null;
}

export interface GatewayInventory extends GatewayEnvelope {
  readonly inventory_revision: number;
  readonly complete: true;
  readonly devices: readonly GatewayInventoryDevice[];
}

export interface GatewayEndpointStatus extends GatewaySensor {
  readonly sensor_ok: boolean;
  readonly last_success_age_ms: number | null;
  readonly last_error: string | null;
  readonly sample_interval_ms: number;
  readonly actual_interval_ms: number | null;
  readonly accepted_interval_ms: number;
  readonly schedule_lag_ms: number;
  readonly rate_limit_reason: string | null;
}

export interface GatewayStatus extends GatewayEnvelope {
  readonly online: boolean;
  /**
   * Command UUID this status answers (design §7: a request_status challenge
   * is confirmed by the device echoing the backend-generated command_id in
   * reply_to of a NON-retained status). Omitted on unsolicited status; an
   * explicitly undefined value is treated as omitted, any other invalid
   * value is rejected.
   */
  readonly reply_to?: string;
  /** Periodic online snapshot. Omitted on announcements and challenge replies. */
  readonly heartbeat?: true;
  readonly wifi_rssi: number | null;
  readonly free_heap: number;
  readonly firmware_version: string;
  readonly profile_version: string;
  readonly read_failures: number;
  readonly cache_depth: number;
  readonly dropped_samples: number;
  readonly reset_reason: string;
  readonly queue_depth: number;
  readonly queue_oldest_age_ms: number;
  readonly devices: readonly GatewayEndpointStatus[];
}

function invalid(field: string, reason: string): never {
  throw new ContractError("invalid_field", `${CONTEXT}: ${field} ${reason}`, field);
}

/**
 * Canonical lowercase UUID (RFC 9562) with version 1-8 and variant bit 10x —
 * mirrors the shared activation.ts UUID_PATTERN used for activation_id; the
 * same convention carries the gateway command_id/reply_to pair (design §7-§8).
 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function expectUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    invalid(field, "must be a canonical lowercase UUID (RFC 9562, 8-4-4-4-12 hex groups, version 1-8, variant 8/9/a/b)");
  }
  return value;
}

function reader(obj: Record<string, unknown>, path = "") {
  const field = (name: string) => requireField(obj, name, CONTEXT, path + name);
  const integer = (name: string, min = 0, max = MAX) =>
    expectSafeIntegerInRange(field(name), path + name, CONTEXT, min, max);
  const nullableInteger = (name: string, min = 0, max = MAX) => {
    const value = field(name);
    return value === null ? null : expectSafeIntegerInRange(value, path + name, CONTEXT, min, max);
  };
  const bool = (name: string) => {
    const value = field(name);
    if (typeof value !== "boolean") invalid(path + name, "must be a boolean");
    return value;
  };
  const token = (name: string, value: unknown = field(name)) => {
    const text = expectString(value, path + name, CONTEXT);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(text)) invalid(path + name, "must be a bounded code");
    return text;
  };
  const nullableToken = (name: string) => {
    const value = field(name);
    return value === null ? null : token(name, value);
  };
  return { field, integer, nullableInteger, bool, token, nullableToken };
}

type ReadFields = ReturnType<typeof reader>;

function readDevices<T extends GatewaySensor>(
  input: unknown, sourceId: string, decode: (read: ReadFields, path: string, sensor: GatewaySensor) => T,
): readonly T[] {
  if (!Array.isArray(input) || input.length > 32) invalid("devices", "must be an array of at most 32 endpoints");
  const stations = new Set<string>();
  return Object.freeze(Array.from(input, (value: unknown, i) => {
    const label = `devices[${i}]`;
    const path = `${label}.`;
    const obj = expectObject(value, label, CONTEXT);
    const sensor = readGatewaySensor(obj, sourceId, path);
    const station = `${sensor.bus.port}/${sensor.bus.address}`;
    if (stations.has(station)) invalid(`${path}device_id`, "duplicates an address on this channel");
    stations.add(station);
    return Object.freeze(decode(reader(obj, path), path, sensor));
  }));
}

function readInventoryDevice(read: ReadFields, path: string, sensor: GatewaySensor): GatewayInventoryDevice {
  const status = read.field("profile_status");
  const profile_status = INVENTORY_PROFILE_STATUSES.find((entry) => entry === status);
  if (profile_status === undefined) invalid(path + "profile_status", "is not a supported profile status");
  const profile_id = read.nullableToken("profile_id");
  if (profile_id !== null && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile_id)) {
    invalid(path + "profile_id", "must be a lowercase profile ID");
  }
  const fieldNames = read.field("fields");
  if (!Array.isArray(fieldNames) || fieldNames.length > Object.keys(SENSOR_UNITS).length) {
    invalid(path + "fields", "must be an array of supported field names");
  }
  const fields = new Set<SensorField>();
  for (const field of fieldNames) {
    if (typeof field !== "string" || !Object.hasOwn(SENSOR_UNITS, field) || fields.has(field as SensorField)) {
      invalid(path + "fields", "contains an invalid or duplicate field name");
    }
    fields.add(field as SensorField);
  }
  const sample_interval_ms = read.nullableInteger("sample_interval_ms", 100, 60_000);
  const accepted_interval_ms = read.nullableInteger("accepted_interval_ms", sample_interval_ms ?? 100);
  if (profile_status === "unknown") {
    if (fields.size !== 0 || accepted_interval_ms !== null) {
      invalid(path + "profile_status", "an unknown device reports presence without fields or an admitted interval");
    }
  } else if (profile_id === null || fields.size === 0 || sample_interval_ms === null) {
    invalid(path + "profile_status", "a matching profile needs an ID, fields and a configured interval");
  }
  return { ...sensor, profile_id, profile_status, fields: Object.freeze([...fields]),
    sample_interval_ms, accepted_interval_ms };
}

export function parseGatewayInventory(input: unknown): GatewayInventory {
  const obj = requireTopLevelObject(input, CONTEXT, 16_384);
  const envelope = parseGatewayEnvelope(obj);
  const read = reader(obj);
  if (read.field("complete") !== true) invalid("complete", "must be true for an inventory snapshot");
  return Object.freeze({ ...envelope, complete: true,
    inventory_revision: read.integer("inventory_revision"),
    devices: readDevices(read.field("devices"), envelope.source_id, readInventoryDevice),
  });
}

function readEndpointStatus(read: ReadFields, _path: string, sensor: GatewaySensor): GatewayEndpointStatus {
  const sample_interval_ms = read.integer("sample_interval_ms", 100, 60_000);
  return { ...sensor, sample_interval_ms,
    sensor_ok: read.bool("sensor_ok"),
    last_success_age_ms: read.nullableInteger("last_success_age_ms"),
    last_error: read.nullableToken("last_error"),
    actual_interval_ms: read.nullableInteger("actual_interval_ms"),
    accepted_interval_ms: read.integer("accepted_interval_ms", sample_interval_ms),
    schedule_lag_ms: read.integer("schedule_lag_ms"),
    rate_limit_reason: read.nullableToken("rate_limit_reason"),
  };
}

export function parseGatewayStatus(input: unknown): GatewayStatus {
  const obj = requireTopLevelObject(input, CONTEXT, 16_384);
  const envelope = parseGatewayEnvelope(obj);
  const read = reader(obj);
  // Optional challenge correlation (§7): absent keeps the legacy snapshot
  // shape byte-for-byte; a present value must be a canonical UUID.
  const reply_to = hasField(obj, "reply_to") ? expectUuid(obj.reply_to, "reply_to") : undefined;
  const heartbeat = hasField(obj, "heartbeat");
  const online = read.bool("online");
  if (heartbeat && (obj.heartbeat !== true || !online || reply_to !== undefined)) {
    invalid("heartbeat", "requires true, online status and no reply_to");
  }
  return Object.freeze({ ...envelope,
    online, wifi_rssi: read.nullableInteger("wifi_rssi", -127, 0),
    free_heap: read.integer("free_heap"),
    firmware_version: expectSemVer(read.field("firmware_version"), "firmware_version", CONTEXT),
    profile_version: expectSemVer(read.field("profile_version"), "profile_version", CONTEXT),
    read_failures: read.integer("read_failures"), cache_depth: read.integer("cache_depth"),
    dropped_samples: read.integer("dropped_samples"), reset_reason: read.token("reset_reason"),
    queue_depth: read.integer("queue_depth"), queue_oldest_age_ms: read.integer("queue_oldest_age_ms"),
    devices: readDevices(read.field("devices"), envelope.source_id, readEndpointStatus),
    ...(reply_to === undefined ? {} : { reply_to }),
    ...(heartbeat ? { heartbeat: true as const } : {}),
  });
}

export function parseGatewayInventoryAtTopic(root: string, topic: string, input: unknown): GatewayInventory {
  const inventory = parseGatewayInventory(input);
  if (topic !== gatewayMqttRoute(root, inventory.source_id, "inventory").topic) {
    invalid("topic", "does not match source_id and inventory route");
  }
  return inventory;
}

export function parseGatewayStatusAtTopic(root: string, topic: string, input: unknown): GatewayStatus {
  const status = parseGatewayStatus(input);
  if (topic !== gatewayMqttRoute(root, status.source_id, "status").topic) {
    invalid("topic", "does not match source_id and status route");
  }
  return status;
}
