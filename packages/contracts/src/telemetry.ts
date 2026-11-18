import { ContractError } from "./errors.ts";
import { expectSemVer } from "./semver.ts";
import {
  expectLowercaseId, expectObject, expectSafeIntegerInRange, expectString,
  hasField, requireField, requireTopLevelObject,
} from "./shared.ts";

export const SENSOR_UNITS = Object.freeze({
  temperature: "\u00b0C", humidity: "%RH", illuminance: "lx", co2: "ppm",
  soil_temperature: "\u00b0C", soil_moisture: "%",
});
const CONNECTORS = Object.freeze({ 1: "J7", 2: "J9", 3: "J11" } as const);
const QUALITIES = ["good", "invalid", "out_of_range", "unknown"] as const;
const CONTEXT = "gateway telemetry";
const MAX = Number.MAX_SAFE_INTEGER;

export type SensorField = keyof typeof SENSOR_UNITS;
export type SampleQuality = typeof QUALITIES[number];
export type SensorBus = { [P in keyof typeof CONNECTORS]: Readonly<{
  port: P; connector: typeof CONNECTORS[P]; baudrate: number; address: number;
}> }[keyof typeof CONNECTORS];
type SensorValues = Readonly<Partial<Record<SensorField, number | null>>>;
type SensorQuality = Readonly<Partial<Record<SensorField, SampleQuality>>>;

export interface GatewayEnvelope {
  readonly schema_version: 1;
  readonly message_id: string;
  readonly source_id: string;
  readonly boot_id: string;
  readonly seq: number;
  readonly timestamp_ms: number | null;
  readonly uptime_ms: number;
  readonly clock_synced: boolean;
}

export interface GatewayTelemetry extends GatewayEnvelope {
  readonly device_id: string;
  readonly bus: SensorBus;
  readonly profile_id: string;
  readonly profile_version: string;
  readonly sample_interval_ms: number;
  readonly actual_interval_ms: number | null;
  readonly schedule_lag_ms: number;
  readonly values: SensorValues;
  readonly quality: SensorQuality;
  readonly registers: readonly number[];
  readonly filtered_values?: SensorValues;
  readonly replayed: boolean;
}

function invalid(field: string, reason: string): never {
  throw new ContractError("invalid_field", `${CONTEXT}: ${field} ${reason}`, field);
}

const required = (obj: Record<string, unknown>, field: string): unknown => requireField(obj, field, CONTEXT);
const integer = (value: unknown, field: string, min = 0, max = MAX): number =>
  expectSafeIntegerInRange(value, field, CONTEXT, min, max);

function flag(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") invalid(field, "must be a boolean");
  return value;
}

export function parseGatewayEnvelope(input: unknown): GatewayEnvelope {
  return Object.freeze(readEnvelope(requireTopLevelObject(input, CONTEXT, 16_384)));
}

function readEnvelope(obj: Record<string, unknown>): GatewayEnvelope {
  if (required(obj, "schema_version") !== 1) {
    throw new ContractError("unsupported_schema_version", `${CONTEXT}: expected schema_version 1`, "schema_version");
  }
  const source_id = expectLowercaseId(required(obj, "source_id"), "source_id", CONTEXT, "gw-001");
  const boot_id = expectString(required(obj, "boot_id"), "boot_id", CONTEXT);
  if (!/^[0-9a-f]{16}$/.test(boot_id)) invalid("boot_id", "must be 16 lowercase hex characters");
  const seq = integer(required(obj, "seq"), "seq");
  const message_id = `${source_id}:${boot_id}:${seq}`;
  if (required(obj, "message_id") !== message_id) invalid("message_id", "does not match source_id, boot_id and seq");
  const clock_synced = flag(required(obj, "clock_synced"), "clock_synced");
  const timestamp = required(obj, "timestamp_ms");
  if (!clock_synced && timestamp !== null) invalid("timestamp_ms", "must be null when the clock is unsynced");
  return {
    schema_version: 1, message_id, source_id, boot_id, seq,
    timestamp_ms: clock_synced ? integer(timestamp, "timestamp_ms") : null,
    uptime_ms: integer(required(obj, "uptime_ms"), "uptime_ms"), clock_synced,
  };
}

function readBus(input: unknown): SensorBus {
  const bus = expectObject(input, "bus", CONTEXT);
  const port = required(bus, "port");
  if (port !== 1 && port !== 2 && port !== 3) invalid("bus.port", "must be 1, 2 or 3");
  const connector = CONNECTORS[port];
  if (!hasField(bus, "connector") || bus.connector !== connector) invalid("bus.connector", "does not match bus.port");
  const baudrate = integer(hasField(bus, "baudrate") ? bus.baudrate : undefined, "bus.baudrate", 1);
  const address = integer(hasField(bus, "address") ? bus.address : undefined, "bus.address", 1, 247);
  // The equality check above enforces the runtime port/connector pairing.
  return Object.freeze({ port, connector, baudrate, address }) as SensorBus;
}

/** Shared identity check for telemetry, status, and inventory sensor entries. */
export function readGatewaySensor(obj: Record<string, unknown>, sourceId: string, path = "") {
  const bus = readBus(requireField(obj, "bus", CONTEXT, `${path}bus`));
  const field = `${path}device_id`;
  const device_id = `${sourceId}/modbus/${bus.port}/${bus.baudrate}/${bus.address}`;
  if (requireField(obj, "device_id", CONTEXT, field) !== device_id) {
    invalid(field, "does not match source_id and bus");
  }
  return { bus, device_id };
}

function sensorField(field: string, label: string): asserts field is SensorField {
  if (!Object.hasOwn(SENSOR_UNITS, field)) invalid(`${label}.${field}`, "is not a registered M1 sensor field");
}

function sampleValues(input: unknown, label: string): SensorValues {
  const output: Partial<Record<SensorField, number | null>> = {};
  for (const [field, value] of Object.entries(expectObject(input, label, CONTEXT))) {
    sensorField(field, label);
    if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
      invalid(`${label}.${field}`, "must be a finite number or null");
    }
    output[field] = value;
  }
  return Object.freeze(output);
}

function sampleQuality(input: unknown, raw: SensorValues, filtered?: SensorValues): SensorQuality {
  const output: Partial<Record<SensorField, SampleQuality>> = {};
  for (const [field, value] of Object.entries(expectObject(input, "quality", CONTEXT))) {
    sensorField(field, "quality");
    const quality = QUALITIES.find((entry) => entry === value);
    if (quality === undefined) invalid(`quality.${field}`, "is not a supported quality");
    if ((quality === "good") !== (typeof raw[field] === "number")) {
      invalid(`values.${field}`, "must be numeric only for good quality");
    }
    output[field] = quality;
  }
  if (Object.keys(output).length === 0) invalid("quality", "must describe at least one field");
  for (const field of Object.keys(raw)) {
    if (!Object.hasOwn(output, field)) invalid(`quality.${field}`, "is required for a raw field");
  }
  for (const [field, value] of Object.entries(filtered ?? {})) {
    sensorField(field, "filtered_values");
    if (!Object.hasOwn(output, field) || (value !== null && output[field] !== "good")) {
      invalid(`filtered_values.${field}`, "cannot supply a value without a good raw reading");
    }
  }
  return Object.freeze(output);
}

/** Parse wire telemetry; endpoint registration and profile-specific bounds belong to ingress. */
export function parseGatewayTelemetry(input: unknown): GatewayTelemetry {
  const obj = requireTopLevelObject(input, CONTEXT, 16_384);
  const envelope = readEnvelope(obj);
  const { bus, device_id } = readGatewaySensor(obj, envelope.source_id);
  const profile_id = expectString(required(obj, "profile_id"), "profile_id", CONTEXT);
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile_id)) invalid("profile_id", "must be a lowercase profile ID");
  const values = sampleValues(required(obj, "values"), "values");
  const filtered = hasField(obj, "filtered_values") ? sampleValues(obj.filtered_values, "filtered_values") : undefined;
  const quality = sampleQuality(required(obj, "quality"), values, filtered);
  const rawRegisters = required(obj, "registers");
  if (!Array.isArray(rawRegisters) || rawRegisters.length > 125) invalid("registers", "must be an array of at most 125 words");
  const registers = Object.freeze(Array.from(rawRegisters, (word: unknown, i) => integer(word, `registers[${i}]`, 0, 65_535)));
  const actual = required(obj, "actual_interval_ms");
  return Object.freeze({
    ...envelope, device_id, bus, profile_id,
    profile_version: expectSemVer(required(obj, "profile_version"), "profile_version", CONTEXT),
    sample_interval_ms: integer(required(obj, "sample_interval_ms"), "sample_interval_ms", 100, 60_000),
    actual_interval_ms: actual === null ? null : integer(actual, "actual_interval_ms"),
    schedule_lag_ms: integer(required(obj, "schedule_lag_ms"), "schedule_lag_ms"),
    values, quality, registers,
    ...(filtered === undefined ? {} : { filtered_values: filtered }),
    replayed: flag(required(obj, "replayed"), "replayed"),
  });
}

/** Stable input to SHA-256 for a parsed sample; delivery metadata is excluded. */
export function canonicalTelemetrySample(sample: GatewayTelemetry): string {
  const { replayed: _deliveryFlag, ...immutable } = sample;
  return JSON.stringify(immutable, (_key, value: unknown) => {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const object = value as Record<string, unknown>;
      return Object.fromEntries(Object.keys(object).sort().map((key) => [key, object[key]]));
    }
    return value;
  });
}

const GATEWAY_CHANNELS = Object.freeze({
  telemetry: false, status: true, online: true, inventory: true, commands: false, acks: false,
});
export type GatewayChannel = keyof typeof GATEWAY_CHANNELS;

/** Exact topic only: wildcards/empty levels are not accepted in a configured root. */
export function gatewayMqttRoute(root: string, id: string, channel: GatewayChannel) {
  if (typeof root !== "string" || root.length === 0 || root.length > 65_535 || /[+#\u0000-\u001f\u007f]/.test(root) || root.split("/").includes("")) {
    invalid("root", "must contain nonempty, literal MQTT topic levels");
  }
  const gatewayId = expectLowercaseId(id, "gateway_id", CONTEXT, "gw-001");
  if (!Object.hasOwn(GATEWAY_CHANNELS, channel)) invalid("channel", "is not a gateway channel");
  const topic = `${root}/v1/gateways/${gatewayId}/${channel}`;
  if (new TextEncoder().encode(topic).length > 65_535) invalid("root", "produces an overlong MQTT topic");
  return Object.freeze({ topic, qos: 1 as const, retain: GATEWAY_CHANNELS[channel] });
}

export function parseGatewayTelemetryAtTopic(root: string, topic: string, input: unknown): GatewayTelemetry {
  const sample = parseGatewayTelemetry(input);
  if (topic !== gatewayMqttRoute(root, sample.source_id, "telemetry").topic) invalid("topic", "does not match source_id and telemetry route");
  return sample;
}
