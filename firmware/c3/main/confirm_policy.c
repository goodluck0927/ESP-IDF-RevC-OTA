/*
 * confirm_policy - see header.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "confirm_policy.h"

confirm_action_t confirm_policy_decide(bool selfcheck_ok, int mark_result)
{
    if (!selfcheck_ok) {
        return CONFIRM_ROLLBACK;
    }
    if (mark_result != 0) {
        return CONFIRM_MARK_FAILED;
    }
    return CONFIRM_CONFIRMED;
}
