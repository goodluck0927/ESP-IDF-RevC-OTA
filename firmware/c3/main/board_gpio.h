/*
 * board_gpio - safe boot-time GPIO defaults (design §4.2 / §9.1).
 * All RS-485 DE (driver-enable) pins are driven LOW before anything else,
 * so RS-485 transmitters never idle high into the bus while the app boots.
 * GPIO18/19 are reserved for USB Serial/JTAG and are not touched.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_BOARD_GPIO_H
#define FW_BOARD_GPIO_H

#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Configure every enabled DE pin as output-low. Call FIRST in app_main,
 * before NVS/network/OTA state work (design §9.1 order). */
void board_gpio_safe_init(void);

#ifdef __cplusplus
}
#endif

#endif /* FW_BOARD_GPIO_H */
