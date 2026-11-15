/*
 * crc32 - CRC-32 (IEEE 802.3, reflected, poly 0xEDB88320, init/xorout 0xFFFFFFFF).
 * Portable, dependency-free. Table generated at first use (single-threaded
 * startup in every caller context; tasks call fw_crc32_init_early() from main
 * before concurrency if strictness is wanted).
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "crc32.h"

static uint32_t s_table[256];
static int s_table_ready = 0;

static void table_build(void)
{
    for (uint32_t i = 0; i < 256; i++) {
        uint32_t c = i;
        for (int k = 0; k < 8; k++) {
            if (c & 1u) {
                c = 0xEDB88320u ^ (c >> 1);
            } else {
                c >>= 1;
            }
        }
        s_table[i] = c;
    }
    s_table_ready = 1;
}

void fw_crc32_init_early(void)
{
    if (!s_table_ready) {
        table_build();
    }
}

void fw_crc32_init(fw_crc32_ctx *ctx)
{
    if (!s_table_ready) {
        table_build();
    }
    ctx->state = 0xFFFFFFFFu;
}

void fw_crc32_update(fw_crc32_ctx *ctx, const void *data, size_t len)
{
    const uint8_t *p = (const uint8_t *)data;
    uint32_t c = ctx->state;
    while (len--) {
        c = s_table[(c ^ *p++) & 0xFFu] ^ (c >> 8);
    }
    ctx->state = c;
}

uint32_t fw_crc32_final(fw_crc32_ctx *ctx)
{
    return ctx->state ^ 0xFFFFFFFFu;
}

uint32_t fw_crc32_feed(uint32_t state, const void *data, size_t len)
{
    if (!s_table_ready) {
        table_build();
    }
    const uint8_t *p = (const uint8_t *)data;
    uint32_t c = state;
    while (len--) {
        c = s_table[(c ^ *p++) & 0xFFu] ^ (c >> 8);
    }
    return c;
}

uint32_t fw_crc32_final_value(uint32_t state)
{
    return state ^ 0xFFFFFFFFu;
}

uint32_t fw_crc32(const void *data, size_t len)
{
    fw_crc32_ctx ctx;
    fw_crc32_init(&ctx);
    fw_crc32_update(&ctx, data, len);
    return fw_crc32_final(&ctx);
}
