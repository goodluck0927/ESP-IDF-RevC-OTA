# @revc/contracts

Languages: [中文](./README.md) | **English**

Related documents: [Project User Guide](../../docs/project-user-guide.en.md) · [Deployment Guide](../../docs/deployment-guide.en.md) · [Project Design](../../docs/project-design.en.md)

Shared TypeScript (ESM) data contracts and pure runtime validators for the RevC
M0 application-OTA pipeline. Implements the manifest, activation, and device
report structures from the [Project Design](../../docs/project-design.en.md) §16.2–16.4 with the validation rules of
§17 and the rejection matrix of §20.2 (O05).

- **Zero runtime dependencies.** Only `typescript` + `@types/node` as
  devDependencies for typechecking.
- **Pure validators.** No firmware-runtime imports, no server framework, no
  I/O. Every parse function accepts the raw JSON text or an already-parsed
  object and returns a deeply frozen, normalized copy; the input is never
  mutated.
- **Strict by default, lenient where the design says so.** Manifest and
  activation requests reject unknown fields; device reports ignore unknown
  fields (design §6.2: device-originated messages may carry extra optional
  fields).
- **No firmware binaries.** All hashes in tests are synthetic; nothing here
  claims to be genuine ESP-IDF firmware.

## Exports

Types: `ApplicationManifest`, `ApplicationManifestFile`, `ActivationRequest`,
`CompatibilityTarget`, `PartitionLayout`, `PartitionLayoutInfo`, `Chip`,
`ArtifactType`, `OtaReport`, `OtaReportStatus`, `OtaSlot`, `SemVer`,
`ContractErrorCode`.

Functions:

- `parseApplicationManifest(input: unknown): ApplicationManifest` — design
  §16.2 release manifest (schema_version 1).
- `parseActivationRequest(input: unknown): ActivationRequest` — design §16.3
  activate body.
- `parseOtaReport(input: unknown): OtaReport` — design §16.4 device report.
- `parseCompatibilityTarget(value: unknown, field?, context?): CompatibilityTarget`
  — the structured chip/board_id/partition_layout tuple (strict: unknown
  fields are rejected).
- `compatibilityKey(target: CompatibilityTargetSource, artifactType: ArtifactType): string`
  — canonical active-pointer key, e.g.
  `"application:esp32c3:revc-v1:legacy-c3-4m-v1"`. Reads **only**
  `chip` / `board_id` / `partition_layout` from `target` (extra properties such
  as the remaining manifest fields are ignored) and still validates those
  three values exactly like `parseCompatibilityTarget`. A parsed
  `ApplicationManifest` can therefore be keyed directly.
- `compareSemVer(a: string, b: string): -1 | 0 | 1` and
  `parseSemVer(value: string, field?): SemVer` — SemVer 2.0.0 precedence.

Constants: `PARTITION_LAYOUTS`, `PARTITION_LAYOUT_APP_SLOT_MARGIN_BYTES`,
`SUPPORTED_CHIPS`, `SUPPORTED_ARTIFACT_TYPES`, `OTA_REPORT_STATUSES`, and the
`ContractError` class (`code` + optional `field`).

## Error model

```ts
class ContractError extends Error {
  readonly code: ContractErrorCode; // machine-readable
  readonly field: string | undefined; // offending field, dotted paths for nested
}
```

Codes: `invalid_input` (wrong top-level shape / oversized JSON),
`invalid_json`, `missing_field`, `unknown_field` (strict objects),
`invalid_field`, `invalid_semver`, `invalid_uuid`,
`unsupported_artifact_type`, `unsupported_schema_version`, `file_too_large`,
`invalid_file_url`.

## Key validation rules (M0 scope)

- **Artifact type.** `application` only. `profile_bundle` is explicitly
  rejected (`unsupported_artifact_type`) — it arrives after the collection
  framework (design §16.5).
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

## Usage

```ts
import { parseApplicationManifest, compatibilityKey } from "@revc/contracts";

const manifest = parseApplicationManifest(manifestJsonString); // throws ContractError
const key = compatibilityKey(manifest, manifest.artifact_type);
// "application:esp32c3:revc-v1:legacy-c3-4m-v1"
```

The package is consumed from TypeScript source (`exports` → `./src/index.ts`);
run consumers with `tsx` (or Node ≥ 23 type stripping).

## Commands

```sh
# from packages/contracts (or: npm test -w @revc/contracts)
node --test "test/*.test.ts"     # 89 tests
npm run typecheck                # tsc --noEmit -p tsconfig.json (needs devDependencies installed)
```

Tests use `node:test` on Node ≥ 22.20 via built-in TypeScript type stripping
(verified on Node 24.19.0). All fixtures use synthetic hashes/ids; no real
credentials, no firmware images.

## Dependency policy

No runtime dependencies. `typescript@^5.9` and `@types/node@^24` are
devDependencies only; the root workspace install is owned by the apps worker
(OpenCode) — this package never runs `npm install` at the repo root.

## License

Copyright (c) 2026 不知名网页. All rights reserved. [Project license](../../LICENSE).
