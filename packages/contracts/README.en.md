# @revc/contracts

Languages: [中文](./README.md) | **English**

Shared TypeScript types and runtime validators for C3 application OTA, gateway telemetry, inventory, and status snapshots. Validators have no runtime dependencies or I/O and return normalized, frozen copies. OTA manifests and activation requests reject unknown fields. Device reports allow extension fields. See the [Project Design](../../docs/project-design.en.md) for the protocol.

Related documents: [Project Design](../../docs/project-design.en.md) · [Documentation Index](../../docs/README.md). The 2026-11-27 frontend release changed no contracts in this package. A contract change must update tests first and then firmware, backend, and web consumers together.

## Entry Points

| Area | Common exports |
| --- | --- |
| OTA | `parseApplicationManifest`, `parseActivationRequest`, `parseOtaReport` |
| Compatibility and version comparison | `parseCompatibilityTarget`, `compatibilityKey`, `PARTITION_LAYOUTS`, `parseSemVer`, `compareSemVer` |
| MQTT | `parseGatewayEnvelope`, `gatewayMqttRoute`, `parseGatewayTelemetryAtTopic`, `parseGatewayInventoryAtTopic`, `parseGatewayStatusAtTopic` |

Parsing failures throw `ContractError`. See [src/index.ts](./src/index.ts) for all exports and types.

## Key validation rules (M0 scope)

- **Artifact type.** `application` only. `profile_bundle` is explicitly
  rejected (`unsupported_artifact_type`).
- **Partition layouts.** Exactly two, never interchangeable:
  - `legacy-c3-4m-v1` — baseline layout for compatible app updates (ota_0
    0x20000/0x1f0000, ota_1 0x210000/0x1f0000). No storage partition is
    defined for this layout. App slot 0x1f0000 = 2031616 bytes.
  - `revc-4m-v1` — original design §16.1 layout (ota slots 0x180000 each,
    storage 0x320000/0xe0000). App slot 0x180000 = 1572864 bytes.
  - `maxAppImageSize` = the exact application slot capacity: 2031616 bytes
    (`0x1f0000`) for legacy, 1572864 bytes (`0x180000`) for revc.
    `PARTITION_LAYOUT_APP_SLOT_MARGIN_BYTES` is `0` — no sector is deducted.
    Basis: ESP-IDF v6.1 checks only "full image length ≤ partition length"
    (`components/bootloader_support/src/esp_image_format.c:1032-1035`), and
    `esp_ota_begin()` erases `ALIGN_UP(image_size, partition->erase_size)`
    (`components/app_update/esp_ota_ops.c:209-217`), which stays inside the
    partition because partition sizes are sector aligned. An image that
    exactly fills the slot is therefore valid; oversize manifests are rejected
    with `file_too_large`; a 1.6 MB image fits a legacy slot but never a revc
    slot.
  - Crossing layouts requires an explicit serial migration, never an app OTA.
- **Chip allowlist.** `esp32c3` only (M0).
- **Manifest files.** Exactly one entry, `path` must be `app.bin` (no
  bootloader / partition-table / merged images), `sha256` exactly 64 lowercase
  hex chars over all uploaded app.bin bytes, `size` a positive safe integer
  within the slot capacity, and `url` the exact same-origin relative path
  `/device/v1/ota/files/<release_id>/app.bin`. Traversal (`..`), percent-encoded
  traversal, absolute/protocol-relative URLs, queries, fragments, and
  backslashes are all rejected (`invalid_file_url`).
- **Identities.** `release_id`: 1–127 chars of `[a-z0-9._-]` starting
  alphanumeric, no `..` (it is embedded in file URLs). `board_id`/`device_id`
  follow design §6.1 `/^[a-z0-9][a-z0-9-]{0,47}$/` (the OTA device is the C3
  gateway — no slashed sensor ids). `boot_id` is exactly 16 lowercase hex chars.
- **SemVer.** Official grammar with core components ≤ 2^31−1 (C-int safe) and
  total length ≤ 255. Numeric compare, never lexical (`1.10.0 > 1.9.0`);
  prerelease identifiers compare numerically without float loss; build
  metadata ignored for precedence.
- **Activation.** `activation_id` is a canonical lowercase RFC 9562 UUID
  (versions 1–8, variant 8/9/a/b). `expected_active_version` is `null` for the
  first activation of a compatibility target, otherwise the currently active
  version.
- **Config schema range.** `config_schema_min`/`max` are integers in
  [1, 65535] with min ≤ max.
- **Reports.** `status` ∈ `downloading | pending_verify | applied | failed |
  rolled_back`; slots are `ota_0`/`ota_1`; `code` is SCREAMING_SNAKE (≤ 64
  chars) and `detail` ≤ 1024 chars without control characters (tab/LF/CR
  allowed); `timestamp_ms` is null or a non-negative safe integer; optional
  `schema_version` must be 1; unknown fields are ignored (design §6.2).
- **Input caps.** JSON text inputs are capped: manifest 65536 chars,
  activation 8192, report 16384 → `invalid_input` beyond. A single leading
  UTF-8 BOM is tolerated.

An OTA device report requires `attempt_id`. `code` and `detail` can be omitted or set to `null`.

Fastify schema v3 stores and deduplicates reports by `(device_id, attempt_id, status)`. The parser validates one report. The server applies authorization, release compatibility, and deduplication. [Report endpoint implementation](../../apps/monitor-server/src/device-api.ts)

## Usage

```ts
import { parseApplicationManifest, compatibilityKey } from "@revc/contracts";

const manifest = parseApplicationManifest(manifestJsonString); // throws ContractError
const key = compatibilityKey(manifest, manifest.artifact_type);
// "application:esp32c3:revc-v1:legacy-c3-4m-v1"
```

The package is consumed from TypeScript source (`exports` → `./src/index.ts`);
run consumers with `tsx` (or use built-in type stripping in Node.js 22.20 or later).

## Verification

Use Node.js 22.20 or later from the repository root. Type checking requires installed workspace dependencies. Tests use synthetic artifact metadata and messages.

```sh
npm test -w @revc/contracts
npm run typecheck -w @revc/contracts
```

Change workflow: add a failing synthetic case first, then modify types or validators; update the design document and consumer tests together. Never bypass a failure with a loose conversion or by removing unknown-field checks. Passing tests establish contract consistency, not live OTA, telemetry, or history acceptance.

## License

Copyright (c) 2026 不知名网友. All rights reserved. [LICENSE](../../LICENSE).
