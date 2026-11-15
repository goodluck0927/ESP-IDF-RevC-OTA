/*
 * ota_worker - application OTA state machine (design §16.4).
 *
 * Flow per check cycle (only when WiFi+OTA config present):
 *   1. drain persisted report queue first (post-connectivity recovery)
 *   2. GET manifest with device identity + token (interval + jitter)
 *   3. validate: schema/artifact/chip/board/layout/config-schema/bootstrap/
 *      slot size/same-origin URL/newer version/blocklist
 *   4. stream download to the inactive slot with esp_ota_begin/write/end,
 *      SHA256 + length accumulated over the FULL file
 *   5. verify digest/size/app descriptor (version + project name)
 *   6. persist attempt stage SWITCHED, set_boot_partition, queue
 *      pending_verify report, reboot
 * Deterministic failures durably block the release (release_id+sha256)
 * until an explicit ota.retry; network failures are plain retries.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_OTA_WORKER_H
#define FW_OTA_WORKER_H

#include <stdbool.h>
#include <stdint.h>

#include "esp_err.h"
#include "fw_config.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Create the worker task. cfg = committed config (may lack ota section). */
esp_err_t ota_worker_start(const fw_config_t *cfg);

/* Request an immediate check (ota.check / ota.retry ops). */
void ota_worker_request_check(void);

/* True while a check/download cycle is running. */
bool ota_worker_busy(void);

/* True when a check was requested but not yet serviced. */
bool ota_worker_check_requested(void);

/* Stack high-water check for the worker task (floor in words). */
bool ota_worker_stacks_ok(uint32_t floor_words);

/* Build + queue an OtaReport JSON payload (contract: packages/contracts).
 * timestamp_ms only when time is trusted; old_version may be NULL. */
esp_err_t ota_worker_queue_report(const char *attempt_id, const char *release_id,
                                  const char *version, const char *status,
                                  const char *running_slot,
                                  const char *target_slot,
                                  const char *old_version, const char *code,
                                  const char *detail);

/* Try to POST all queued reports now (2xx pops). Returns 0/-1. */
int ota_worker_drain_reports(void);

#ifdef __cplusplus
}
#endif

#endif /* FW_OTA_WORKER_H */
