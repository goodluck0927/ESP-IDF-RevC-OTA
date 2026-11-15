/*
 * selfcheck - local self-test within 30 s of boot, independent of
 * AP/Broker/sensors (design §9.1, §16.4, §20.2).
 *
 * This is what gates esp_ota_mark_app_valid_cancel_rollback(): a new image
 * is confirmed ONLY if these pass; any failure leads to
 * esp_ota_mark_app_invalid_rollback_and_reboot(). It must not touch WiFi,
 * the broker or RS-485 field bus.
 *
 * Checks (each cheap, deterministic, local):
 *   1. NVS read/write probe in own namespace
 *   2. committed config blob CRC (if present)
 *   3. free heap >= 64 KB
 *   4. both OTA slots carry a 0xE9 image header + esp32c3 chip byte
 *   5. partition table fits actual flash size
 *   6. maintenance RPC task heartbeat alive
 *   7. system task stack high-water marks above floor
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_SELFCHECK_H
#define FW_SELFCHECK_H

#include <stdbool.h>

#include "fw_config.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    bool all_ok;
    bool nvs_rw;
    bool config_crc;
    bool heap_ok;
    bool slots_ok;
    bool parts_ok;
    bool maint_alive;
    bool stacks_ok;
} selfcheck_result_t;

/* Run the full local suite. Budget-bounded (no retries, no network). */
selfcheck_result_t selfcheck_run(const fw_config_t *cfg);

/* Convenience for logging a one-line verdict. */
void selfcheck_log(const selfcheck_result_t *r);

#ifdef __cplusplus
}
#endif

#endif /* FW_SELFCHECK_H */
