import { expectArtifactType } from "./artifact.ts";
import type { ArtifactType } from "./artifact.ts";
import { ContractError } from "./errors.ts";
import { checkAllowedKeys, expectLowercaseId, expectObject, expectString, formatValue, requireField } from "./shared.ts";

/** Chips supported by the M0 contract. Adding a chip is a coordinated contract change. */
export type Chip = "esp32c3";

export const SUPPORTED_CHIPS: readonly Chip[] = ["esp32c3"];

/**
 * The two frozen M0 partition layouts (scope gate):
 * - legacy-c3-4m-v1 — baseline layout kept for compatible app updates:
 *   nvs 0x9000/0x6000, phy 0xf000/0x1000, otadata 0x10000/0x2000,
 *   ota_0 0x20000/0x1f0000, ota_1 0x210000/0x1f0000. No storage partition is
 *   defined for this layout and none may be claimed.
 * - revc-4m-v1 — original design 16.1 layout: ota_0 0x20000/0x180000,
 *   ota_1 0x1a0000/0x180000, storage 0x320000/0xe0000.
 * The two are distinct compatibility targets and are never interchangeable:
 * a 0x1f0000-slot image does not fit a 0x180000 slot. Crossing layouts requires
 * an explicit serial migration, never an app OTA.
 */
export type PartitionLayout = "legacy-c3-4m-v1" | "revc-4m-v1";

/**
 * Bytes reserved (not usable for the app image) inside each application slot.
 *
 * The value is 0: the ESP-IDF v6.1 loader has exactly one size limit, namely
 * "full image length <= partition length"
 * (`components/bootloader_support/src/esp_image_format.c:1032-1035`), and
 * `esp_ota_begin()` only erases `ALIGN_UP(image_size, partition->erase_size)`
 * (`components/app_update/esp_ota_ops.c:209-217`), which stays inside the
 * partition because partition sizes are sector aligned. An app.bin that exactly
 * fills the slot is therefore valid; no extra 4 KiB sector is deducted.
 *
 * The constant is kept (value 0) so existing imports keep compiling.
 */
export const PARTITION_LAYOUT_APP_SLOT_MARGIN_BYTES = 0;

export interface PartitionLayoutInfo {
  /** Exact byte size of each application slot (ota_0 / ota_1). */
  readonly appSlotSize: number;
  /** Maximum accepted app.bin size: the exact slot capacity (appSlotSize). */
  readonly maxAppImageSize: number;
}

function layoutInfo(appSlotSize: number): PartitionLayoutInfo {
  return { appSlotSize, maxAppImageSize: appSlotSize - PARTITION_LAYOUT_APP_SLOT_MARGIN_BYTES };
}

export const PARTITION_LAYOUTS: Readonly<Record<PartitionLayout, PartitionLayoutInfo>> = Object.freeze({
  "legacy-c3-4m-v1": Object.freeze(layoutInfo(0x1f0000)),
  "revc-4m-v1": Object.freeze(layoutInfo(0x180000)),
});

/**
 * Structured compatibility tuple from design 16.3: chip / board_id /
 * partition_layout. Every tuple + artifact_type has exactly one active pointer.
 */
export interface CompatibilityTarget {
  readonly chip: Chip;
  readonly board_id: string;
  readonly partition_layout: PartitionLayout;
}

const CHIP_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

const COMPATIBILITY_TARGET_FIELDS = ["chip", "board_id", "partition_layout"] as const;

/**
 * Validate a structured compatibility target (strict: unknown fields are
 * rejected). Accepts the parsed body shape used by GET
 * /device/v1/ota/manifest query parameters, device registry entries, and the
 * nested activation `compatibility_target`.
 */
export function parseCompatibilityTarget(
  value: unknown,
  field = "compatibility_target",
  context = "compatibility target",
): CompatibilityTarget {
  const obj = expectObject(value, field, context);
  checkAllowedKeys(obj, COMPATIBILITY_TARGET_FIELDS, context);
  const chip = expectString(requireField(obj, "chip", context), "chip", context);
  if (!CHIP_PATTERN.test(chip) || !(SUPPORTED_CHIPS as readonly string[]).includes(chip)) {
    throw new ContractError(
      "invalid_field",
      `${context}: field "chip" must be one of [${SUPPORTED_CHIPS.map((chip) => JSON.stringify(chip)).join(", ")}] in M0, got ${formatValue(chip)}`,
      "chip",
    );
  }
  const boardId = expectLowercaseId(requireField(obj, "board_id", context), "board_id", context, "revc-v1");
  const layout = expectString(requireField(obj, "partition_layout", context), "partition_layout", context);
  if (!Object.hasOwn(PARTITION_LAYOUTS, layout)) {
    throw new ContractError(
      "invalid_field",
      `${context}: field "partition_layout" must be one of ["legacy-c3-4m-v1", "revc-4m-v1"] (the two layouts are distinct compatibility targets and are never interchangeable; crossing layouts requires an explicit serial migration, never an app OTA), got ${formatValue(layout)}`,
      "partition_layout",
    );
  }
  const target: CompatibilityTarget = Object.freeze({
    chip: chip as Chip,
    board_id: boardId,
    partition_layout: layout as PartitionLayout,
  });
  return target;
}

/**
 * Any object carrying the three compatibility tuple fields. A parsed
 * {@link ApplicationManifest} satisfies this shape, so a release can be keyed
 * without re-shaping it.
 */
export interface CompatibilityTargetSource {
  readonly chip: unknown;
  readonly board_id: unknown;
  readonly partition_layout: unknown;
}

/**
 * Canonical registry key for one active pointer, e.g.
 * "application:esp32c3:revc-v1:legacy-c3-4m-v1".
 *
 * Only chip / board_id / partition_layout are read from `target`; extra
 * properties (for example the fields of a full application manifest) are
 * ignored. The three tuple fields are still validated exactly as
 * {@link parseCompatibilityTarget} validates them — that function stays
 * strict about unknown fields, this key builder does not.
 */
export function compatibilityKey(target: CompatibilityTargetSource, artifactType: ArtifactType): string {
  const obj = expectObject(target, "compatibility_target", "compatibility key");
  const validated = parseCompatibilityTarget(
    {
      chip: obj["chip"],
      board_id: obj["board_id"],
      partition_layout: obj["partition_layout"],
    },
    "compatibility_target",
    "compatibility key",
  );
  const artifact = expectArtifactType(artifactType, "artifact_type", "compatibility key");
  return `${artifact}:${validated.chip}:${validated.board_id}:${validated.partition_layout}`;
}
