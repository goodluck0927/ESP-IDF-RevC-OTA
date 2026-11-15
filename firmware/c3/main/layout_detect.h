/*
 * layout_detect - derive the partition_layout identity from the RUNNING
 * partition table. The layout is a property of the actual flash map, never
 * of configuration claims: a caller (config blob, RPC) cannot declare a
 * layout that the table does not implement.
 *
 * Recognized layouts (must stay in sync with the .csv files):
 *   legacy-c3-4m-v1 : nvs 0x9000/0x6000, phy 0xf000/0x1000,
 *                     otadata 0x10000/0x2000, ota_0 0x20000/0x1f0000,
 *                     ota_1 0x210000/0x1f0000  (reference baseline;
 *                     NO storage partition)
 *   revc-4m-v1      : nvs 0x9000/0x6000, otadata 0xf000/0x2000,
 *                     phy_init 0x11000/0x1000, ota_0 0x20000/0x180000,
 *                     ota_1 0x1a0000/0x180000, storage 0x320000/0xe0000
 * Unknown table -> NULL: updates are rejected wholesale (design 9.1/16.4).
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef LAYOUT_DETECT_H
#define LAYOUT_DETECT_H

#ifdef __cplusplus
extern "C" {
#endif

#include <stdbool.h>

/* Detect once, cache the result. Returns the layout name or NULL. */
const char *layout_detect_name(void);

/* True when the running table matches a known layout. */
bool layout_detect_known(void);

/* One-time init from app_main (before any OTA decisions). */
void layout_detect_init(void);

#ifdef __cplusplus
}
#endif

#endif /* LAYOUT_DETECT_H */
