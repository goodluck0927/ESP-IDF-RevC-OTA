/*
 * config_store - NVS A/B blob storage for device config (design §9.4).
 *
 * Namespace "cfg":
 *   cfg_a / cfg_b - full config blobs (fw_config blob format, self-CRCed)
 *   cfg_ptr       - u8 commit pointer: 0=none, 1=A, 2=B
 *
 * Rules:
 *   - load: read the pointed slot; if it is missing/corrupt, transparently
 *     try the other slot (never nvs_erase; design §9.4 forbids erase fallback)
 *   - stage: write the INACTIVE slot only; committed slot is untouched
 *   - commit: re-validate the staged slot (CRC + unpack + revision
 *     monotonicity), then flip cfg_ptr
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_CONFIG_STORE_H
#define FW_CONFIG_STORE_H

#include <stdbool.h>
#include <stdint.h>

#include "esp_err.h"
#include "fw_config.h"

#ifdef __cplusplus
extern "C" {
#endif

/* No NVS erase anywhere. Opens lazily; safe to call once at boot. */
esp_err_t config_store_init(void);

/* Load the committed config. has=false when no valid commit exists
 * (factory state). Out config filled when has=true. */
esp_err_t config_store_load(fw_config_t *out, bool *has);

/* Currently committed revision (0 when none). */
uint32_t config_store_committed_revision(void);

/* Stage a candidate config into the inactive slot. Validates structurally
 * and enforces revision > committed revision. */
fw_cfg_err_t config_store_stage(const fw_config_t *cfg);

/* True when a staged blob is waiting (and its revision). */
bool config_store_staged(uint32_t *staged_rev_out);

/* Commit the staged blob: re-validate, flip pointer. */
fw_cfg_err_t config_store_commit(void);

/* Drop a staged blob (e.g. after provisioning flow abort). */
esp_err_t config_store_discard_stage(void);

#ifdef __cplusplus
}
#endif

#endif /* FW_CONFIG_STORE_H */
