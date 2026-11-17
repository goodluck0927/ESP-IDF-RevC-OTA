/*
 * rpc_frame - framed RPC codec with resync. See header.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "rpc_frame.h"

#include <string.h>

#include "crc32.h"

static void put_u32le(uint8_t *p, uint32_t v)
{
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)((v >> 8) & 0xFFu);
    p[2] = (uint8_t)((v >> 16) & 0xFFu);
    p[3] = (uint8_t)((v >> 24) & 0xFFu);
}

static uint32_t get_u32le(const uint8_t *p)
{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) |
           ((uint32_t)p[3] << 24);
}

static uint32_t crc_feed_byte(uint32_t state, uint8_t b)
{
    return fw_crc32_feed(state, &b, 1);
}

/* header tail after the two magic bytes: version(1)+flags(1)+len(4) */
#define RPC_HDR_TAIL (RPC_HEADER_LEN - 2)

int rpc_frame_encode(uint8_t *out, size_t cap, uint8_t flags,
                     const uint8_t *payload, size_t payload_len,
                     size_t *out_frame_len)
{
    if ((flags & ~RPC_FLAG_MASK) != 0) {
        return -1;
    }
    if (payload_len > RPC_MAX_PAYLOAD) {
        return -1;
    }
    /* EXEC-4 (T2-R2 #4): a NULL payload with a non-zero length used to skip
     * the memcpy yet still CRC payload_len bytes of uninitialized memory,
     * producing a frame whose payload bytes leak stack garbage on the wire
     * and whose CRC is unverifiable at the peer. Reject explicitly; a NULL
     * payload with length 0 stays legal (empty frame). */
    if (payload_len > 0 && payload == NULL) {
        return -1;
    }
    size_t total = RPC_FRAME_OVERHEAD + payload_len;
    if (cap < total) {
        return -1;
    }
    out[0] = RPC_MAGIC0;
    out[1] = RPC_MAGIC1;
    out[2] = RPC_VERSION;
    out[3] = flags;
    put_u32le(&out[4], (uint32_t)payload_len);
    if (payload_len > 0) {
        memcpy(&out[RPC_HEADER_LEN], payload, payload_len);
    }
    fw_crc32_ctx ctx;
    fw_crc32_init(&ctx);
    fw_crc32_update(&ctx, &out[2], 1 + 1 + 4 + payload_len); /* version..payload */
    put_u32le(&out[RPC_HEADER_LEN + payload_len], fw_crc32_final(&ctx));
    if (out_frame_len != NULL) {
        *out_frame_len = total;
    }
    return 0;
}

void rpc_decoder_reset(rpc_decoder_t *d)
{
    memset(d, 0, sizeof(*d));
}

/* Handle one fully buffered frame; returns 1 frame delivered, 0 dropped. */
static int frame_complete(rpc_decoder_t *d,
                          int (*on_frame)(void *, uint8_t, const uint8_t *, size_t),
                          void *ud)
{
    uint32_t crc_rx = get_u32le(d->crc_buf);
    /* crc_run is the raw running state; the wire CRC is the finalized value
     * (init/xorout 0xFFFFFFFF), like every CRC-32 (design §15.2). */
    if (crc_rx != fw_crc32_final_value(d->crc_run)) {
        d->frames_bad_crc++;
        return 0;
    }
    d->frames_ok++;
    return on_frame(ud, d->flags, d->payload, d->payload_want) == 0 ? 1 : -1;
}

rpc_dec_result_t rpc_decoder_feed(rpc_decoder_t *d, const uint8_t *data, size_t len,
                                  int (*on_frame)(void *ud, uint8_t flags,
                                                  const uint8_t *payload, size_t len),
                                  void *ud)
{
    rpc_dec_result_t result = RPC_DEC_NEED_MORE;
    for (size_t i = 0; i < len; i++) {
        uint8_t b = data[i];
        switch (d->state) {
        case 0: /* sync: hunting for MAGIC0 */
            if (b == RPC_MAGIC0) {
                d->state = 1;
            } else {
                d->bytes_skipped++;
            }
            break;
        case 1: /* expect MAGIC1 */
            if (b == RPC_MAGIC1) {
                d->state = 2;
                d->hdr_have = 0;
                d->hdr[0] = RPC_MAGIC0;
                d->hdr[1] = RPC_MAGIC1;
            } else if (b == RPC_MAGIC0) {
                d->state = 1; /* stay hunting */
                d->bytes_skipped++;
            } else {
                d->state = 0;
                d->bytes_skipped += 2;
            }
            break;
        case 2: /* collect version..len (RPC_HDR_TAIL bytes after magic) */
            d->hdr[2 + d->hdr_have] = b;
            d->hdr_have++;
            if (d->hdr_have == 1) {
                if (b != RPC_VERSION) {
                    result = RPC_DEC_BAD_VERSION;
                    d->state = 0;
                    d->bytes_skipped += 3;
                }
            } else if (d->hdr_have == 2) {
                if ((b & ~RPC_FLAG_MASK) != 0) {
                    result = RPC_DEC_BAD_FLAGS;
                    d->state = 0;
                    d->bytes_skipped += 4;
                } else {
                    d->flags = b;
                }
            } else if (d->hdr_have == RPC_HDR_TAIL) {
                uint32_t plen = get_u32le(&d->hdr[4]);
                if (plen > RPC_MAX_PAYLOAD) {
                    result = RPC_DEC_BAD_LEN;
                    d->state = 0;
                    d->bytes_skipped += RPC_HEADER_LEN;
                } else {
                    d->payload_want = plen;
                    d->payload_have = 0;
                    fw_crc32_ctx ctx;
                    fw_crc32_init(&ctx);
                    /* CRC covers version..len (6 bytes) then payload */
                    fw_crc32_update(&ctx, &d->hdr[2], RPC_HDR_TAIL);
                    d->crc_run = ctx.state;
                    if (plen == 0) {
                        d->state = 4;
                        d->crc_have = 0;
                    } else {
                        d->state = 3;
                    }
                }
            }
            break;
        case 3: /* payload */
            d->payload[d->payload_have++] = b;
            d->crc_run = crc_feed_byte(d->crc_run, b);
            if (d->payload_have == d->payload_want) {
                d->state = 4;
                d->crc_have = 0;
            }
            break;
        case 4: /* crc */
            d->crc_buf[d->crc_have++] = b;
            if (d->crc_have == 4) {
                int r = frame_complete(d, on_frame, ud);
                if (r < 0) {
                    return RPC_DEC_CB_ERR;
                }
                if (r > 0 && result == RPC_DEC_NEED_MORE) {
                    result = RPC_DEC_OK;
                }
                if (r == 0 && result == RPC_DEC_NEED_MORE) {
                    result = RPC_DEC_BAD_CRC; /* dropped, resynced */
                }
                d->state = 0;
            }
            break;
        default:
            d->state = 0;
            break;
        }
    }
    return result;
}
