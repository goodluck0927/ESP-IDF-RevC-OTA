/*
 * crc32 - CRC-32 (IEEE 802.3, reflected, poly 0xEDB88320, init/xorout 0xFFFFFFFF).
 * Matches the frame CRC defined in 系统设计文档.md §15.2 and zlib.crc32().
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_CRC32_H
#define FW_CRC32_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    uint32_t state; /* running value, already ref */
} fw_crc32_ctx;

#define FW_CRC32_INIT 0xFFFFFFFFu

void fw_crc32_init(fw_crc32_ctx *ctx);
void fw_crc32_update(fw_crc32_ctx *ctx, const void *data, size_t len);
uint32_t fw_crc32_final(fw_crc32_ctx *ctx);

/* Value-style streaming: state starts at FW_CRC32_INIT; final result still
 * needs the XOR with 0xFFFFFFFF (fw_crc32_final_value). */
uint32_t fw_crc32_feed(uint32_t state, const void *data, size_t len);
uint32_t fw_crc32_final_value(uint32_t state);

/* One-shot: returns CRC-32(IEEE) of data, i.e. zlib.crc32(data). */
uint32_t fw_crc32(const void *data, size_t len);

#ifdef __cplusplus
}
#endif

#endif /* FW_CRC32_H */
