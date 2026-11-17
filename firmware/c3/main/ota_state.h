/*
 * ota_state - durable OTA attempt metadata, release blocklist and report
 * queue in NVS namespace "ota" (design §16.4 / §20.2).
 *
 * Keys:
 *   attempt  - blob (attempt_rec_t + crc)
 *   blk0..3  - blob blocklist entries (release_id + full sha256)
 *   blkcnt   - u8
 *   rep0..7  - blob pending report JSON payloads (ring)
 *   rephd    - blob {head u8, count u8, seq u32}
 *
 * Writes happen ONLY at durable transitions (design requirement): before
 * set_boot_partition, on confirm, on rollback detection, on blocklist add.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_OTA_STATE_H
#define FW_OTA_STATE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Field limits follow packages/contracts (single semantic source) so any
 * manifest-validated string persists untruncated:
 *   attempt_id  "<boot_id16>-NNN"  (boot_id 16 hex + '-' + 3 digits)
 *   release_id  <= 127 (RELEASE_ID_PATTERN, shared.ts)
 *   version     <= 255 (MAX_TOTAL_LENGTH, semver.ts)
 *   labels      partition labels <= 7 (slot A/B style names)
 *   sha256      64 lowercase hex + NUL
 * Records written before the expansion (release 48 / version 24) are
 * migrated on read - see OTA_ATTEMPT_REC_V1_SIZE in ota_state.c. */
#define OTA_ATTEMPT_ID_MAX 40
#define OTA_RELEASE_MAX    128
#define OTA_VERSION_MAX    256
#define OTA_LABEL_MAX      8
#define OTA_SHA_MAX        65
#define OTA_BLOCKLIST_CAP  4
#define OTA_REPORT_CAP     8
/* Worst-case report JSON (T2-R2 #1): attempt_id 40, device_id 48,
 * release_id 127, version 255, boot_id 16, status 14, code 48,
 * detail 96 - all +2 for quotes, keys 147, braces/NUL 3 -> 1106; 1280
 * leaves margin. Queue cost in NVS: 8 * (ceil(1280/32)+1) = 328 entries,
 * inside the 6-page/24KB partition budget (see docs/firmware-m0.md). */
#define OTA_REPORT_MAX     1280

typedef enum {
    OTA_STAGE_NONE = 0,
    OTA_STAGE_DOWNLOADING = 1,
    OTA_STAGE_DOWNLOADED = 2,
    OTA_STAGE_WRITTEN = 3,
    OTA_STAGE_SWITCHED = 4,
    OTA_STAGE_CONFIRMED = 5,
    OTA_STAGE_ROLLED_BACK = 6,
    OTA_STAGE_FAILED = 7,
} ota_stage_t;

typedef struct {
    char attempt_id[OTA_ATTEMPT_ID_MAX];
    char release_id[OTA_RELEASE_MAX];
    char version[OTA_VERSION_MAX];
    char sha256[OTA_SHA_MAX];
    char target_label[OTA_LABEL_MAX];
    char old_label[OTA_LABEL_MAX];
    char old_version[OTA_VERSION_MAX];
    uint8_t stage;
    uint8_t reported_failed; /* failed report already queued */
    uint64_t started_epoch_s;
} ota_attempt_rec_t;

/* open/init: reads nothing eagerly; NVS handle opened per operation. */
esp_err_t ota_state_init(void);

void ota_state_get_attempt(ota_attempt_rec_t *out);
const char *ota_state_stage_name(ota_stage_t st);

/* Persist a new attempt record (stage=DOWNLOADING). */
esp_err_t ota_state_begin_attempt(const char *boot_id, unsigned seq,
                                  const char *release_id, const char *version,
                                  const char *sha256, const char *target_label,
                                  const char *old_label, const char *old_version,
                                  uint64_t epoch_s);

/* Update stage; write is skipped when the value is unchanged. */
esp_err_t ota_state_set_stage(ota_stage_t stage);

/* Record that the failed report for this attempt has been queued. */
esp_err_t ota_state_mark_failed_reported(void);

/* Clear the attempt record (after final outcome persisted/reported). */
esp_err_t ota_state_clear_attempt(void);

/* Blocklist: persistently suppress a failed release until explicit retry. */
esp_err_t ota_state_blocklist_add(const char *release_id, const char *sha256);
bool ota_state_blocklist_hit(const char *release_id, const char *sha256);
int ota_state_blocklist_count(void);
esp_err_t ota_state_retry_clear(void); /* explicit ota.retry */

/* Report queue: JSON payload ring. */
esp_err_t ota_state_report_enqueue(const char *json, size_t len);
/* Peek head (does not remove). Returns false when empty. */
bool ota_state_report_peek(char *out, size_t cap, size_t *len_out);
/* Remove head (after a 2xx). */
esp_err_t ota_state_report_pop(void);
int ota_state_report_count(void);

/* Monotonic per-boot sequence number shared by reports/events. */
unsigned fw_seq_next(void);

#ifdef __cplusplus
}
#endif

#endif /* FW_OTA_STATE_H */
