/*
 * net_link - WiFi STA + SNTP trusted time (design §9.1, §16.4, §17.1).
 *
 * Responsibilities:
 *   - bring up WiFi STA with a configured SSID/password (PS_NONE: the
 *     radio is quiet when not in use, matching low-power station duties)
 *   - SNTP via esp_netif_sntp; exposes a "trusted time" flag set only by
 *     the SNTP sync callback (TLS/reporting gate on this flag)
 *   - never blocks the boot path: net_start() returns immediately and the
 *     link comes up asynchronously; pending-image confirmation is done
 *     before/independently of this module (main.c ordering)
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_NET_LINK_H
#define FW_NET_LINK_H

#include <stdbool.h>

#include "esp_err.h"
#include "fw_config.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Async start with the staged committed config. Safe to call when neither
 * wifi nor ntp is configured (no-op, stays offline). */
esp_err_t net_link_start(const fw_config_t *cfg);

bool net_link_wifi_got_ip(void);
bool net_link_time_trusted(void); /* set by SNTP sync callback only */
void net_link_time_invalidate(void);
/* epoch seconds; valid only when time is trusted */
uint64_t net_link_epoch_s(void);

#ifdef __cplusplus
}
#endif

#endif /* FW_NET_LINK_H */
