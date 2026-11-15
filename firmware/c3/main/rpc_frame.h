/*
 * rpc_frame - USB Serial/JTAG framed RPC codec (design §15.2).
 * Frame: magic '5A 48' | version(1B)=0x01 | flags(1B) | payload_len u32LE |
 *        payload (UTF-8 JSON, <=4096) | crc32 u32LE
 * CRC covers version..payload inclusive, IEEE init/xorout 0xFFFFFFFF.
 *
 * The decoder is a byte-oriented state machine that resynchronizes on the
 * magic sequence, so boot ROM noise / stray logs never wedge the session.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_RPC_FRAME_H
#define FW_RPC_FRAME_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define RPC_MAGIC0        0x5A
#define RPC_MAGIC1        0x48
#define RPC_VERSION       0x01
#define RPC_FLAG_RESPONSE 0x01
#define RPC_FLAG_ERROR    0x02
#define RPC_FLAG_EVENT    0x04
#define RPC_FLAG_MASK     0x07
#define RPC_MAX_PAYLOAD   4096
#define RPC_HEADER_LEN    8 /* magic(2)+ver(1)+flags(1)+len(4) */
#define RPC_FRAME_OVERHEAD (RPC_HEADER_LEN + 4)
#define RPC_MAX_FRAME     (RPC_HEADER_LEN + RPC_MAX_PAYLOAD + 4)

/* Encode one frame into out. Returns 0 on success, -1 on capacity/size error. */
int rpc_frame_encode(uint8_t *out, size_t cap, uint8_t flags,
                     const uint8_t *payload, size_t payload_len,
                     size_t *out_frame_len);

typedef enum {
    RPC_DEC_OK = 0,       /* a frame was delivered to the callback */
    RPC_DEC_NEED_MORE,    /* partial frame buffered, feed more bytes */
    RPC_DEC_BAD_CRC,      /* frame dropped (payload garbage), resynced */
    RPC_DEC_BAD_VERSION,  /* wrong protocol byte, byte skipped */
    RPC_DEC_BAD_FLAGS,    /* reserved flag bits set, frame skipped */
    RPC_DEC_BAD_LEN,      /* length field out of range, resynced */
    RPC_DEC_CB_ERR,       /* callback returned nonzero */
} rpc_dec_result_t;

typedef struct {
    /* public diagnostics */
    uint32_t frames_ok;
    uint32_t frames_bad_crc;
    uint32_t bytes_skipped; /* resync garbage including boot text */
    /* internal state */
    uint8_t state;        /* 0 sync, 1 magic1, 2 header, 3 payload, 4 crc */
    uint8_t hdr[RPC_HEADER_LEN];
    uint8_t hdr_have;
    uint8_t payload[RPC_MAX_PAYLOAD];
    size_t payload_have;
    size_t payload_want;
    uint8_t crc_have;
    uint8_t crc_buf[4];
    uint32_t crc_run;
    uint8_t flags;
} rpc_decoder_t;

/* Feed bytes; for every complete valid frame calls on_frame(ud, flags,
 * payload, len). Callback returning nonzero aborts feeding (returned as
 * RPC_DEC_CB_ERR). Returns the first notable result. */
rpc_dec_result_t rpc_decoder_feed(rpc_decoder_t *d, const uint8_t *data, size_t len,
                                  int (*on_frame)(void *ud, uint8_t flags,
                                                  const uint8_t *payload, size_t len),
                                  void *ud);

void rpc_decoder_reset(rpc_decoder_t *d);

#ifdef __cplusplus
}
#endif

#endif /* FW_RPC_FRAME_H */
