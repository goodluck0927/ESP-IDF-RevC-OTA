/**
 * @revc/contracts — shared TypeScript types and runtime validators for the
 * RevC OTA pipeline (design doc docs/项目设计文档.md §16.2–16.4, §17, §6.1, §20.2).
 *
 * Pure data contracts for application OTA and gateway telemetry. No firmware runtime,
 * no server framework, no I/O, no runtime dependencies. Every parse function
 * accepts the raw JSON text or an already-parsed object and returns a frozen,
 * normalized copy; every violation throws a structured {@link ContractError}.
 */
export { ContractError } from "./errors.ts";
export type { ContractErrorCode } from "./errors.ts";

export { compareSemVer, parseSemVer } from "./semver.ts";
export type { SemVer } from "./semver.ts";

export { compatibilityKey, parseCompatibilityTarget, PARTITION_LAYOUTS, PARTITION_LAYOUT_APP_SLOT_MARGIN_BYTES, SUPPORTED_CHIPS } from "./compatibility.ts";
export type { Chip, CompatibilityTarget, CompatibilityTargetSource, PartitionLayout, PartitionLayoutInfo } from "./compatibility.ts";

export { parseApplicationManifest } from "./manifest.ts";
export type { ApplicationManifest, ApplicationManifestFile } from "./manifest.ts";

export { parseActivationRequest } from "./activation.ts";
export type { ActivationRequest } from "./activation.ts";

export { OTA_REPORT_STATUSES, parseOtaReport } from "./report.ts";
export type { OtaReport, OtaReportStatus, OtaSlot } from "./report.ts";

export { SUPPORTED_ARTIFACT_TYPES } from "./artifact.ts";
export type { ArtifactType } from "./artifact.ts";

export {
  SENSOR_UNITS, canonicalTelemetrySample, gatewayMqttRoute, parseGatewayEnvelope,
  parseGatewayTelemetry, parseGatewayTelemetryAtTopic,
} from "./telemetry.ts";
export type { GatewayChannel, GatewayEnvelope, GatewayTelemetry, SampleQuality, SensorBus, SensorField } from "./telemetry.ts";

export {
  INVENTORY_PROFILE_STATUSES, parseGatewayInventory, parseGatewayInventoryAtTopic,
  parseGatewayStatus, parseGatewayStatusAtTopic,
} from "./gateway-snapshots.ts";
export type {
  GatewayEndpointStatus, GatewayInventory, GatewayInventoryDevice, GatewayStatus, InventoryProfileStatus,
} from "./gateway-snapshots.ts";
