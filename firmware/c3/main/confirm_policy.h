/*
 * confirm_policy - pure decision logic for the boot-time pending-verify
 * confirmation step (design 16.4, T2-R1 #4).
 *
 * Extracted from main.c so the outcome matrix - including the previously
 * untested "selftest ok but the durable mark failed" path - is host-testable
 * without a device. The caller injects the real
 * esp_ota_mark_app_valid_cancel_rollback() result.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_CONFIRM_POLICY_H
#define FW_CONFIRM_POLICY_H

#include <stdbool.h>

typedef enum {
    /* local selftest failed: mark invalid + reboot (unchanged behavior) */
    CONFIRM_ROLLBACK = 0,
    /* selftest ok and the durable mark succeeded: advance stage, report
     * "applied" */
    CONFIRM_CONFIRMED = 1,
    /* selftest ok but the mark failed: keep the image pending-verify
     * (recoverable - the bootloader rolls back on the next boot), keep the
     * attempt stage at SWITCHED so the next boot's rollback handling still
     * fires, and report "failed" with a truthful code */
    CONFIRM_MARK_FAILED = 2,
} confirm_action_t;

/* mark_result: 0 == success (ESP_OK on target), any other value == failure.
 * Ignored when selfcheck_ok is false. */
confirm_action_t confirm_policy_decide(bool selfcheck_ok, int mark_result);

#endif /* FW_CONFIRM_POLICY_H */
