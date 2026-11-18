/*
 * bus_uart - UART1 RS485 transport implementation for the sole bus_task.
 * See bus_uart.h for the design contract (§4.2/§5.1/§9.2, workplan W3).
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "bus_uart.h"

#include <string.h>

#ifdef ESP_PLATFORM
#include "driver/gpio.h"
#include "driver/uart.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#endif

/* M1 endpoint register counts (§4.3/§5.2): light/CO2 read 1 register,
 * air-th/soil read 2. Larger FC03 counts are not M1 traffic. */
#define BUS_UART_M1_FC03_MAX_REGS 2u

const char *bus_uart_status_str(bus_uart_status_t st)
{
    switch (st) {
    case BUS_UART_OK:             return "OK";
    case BUS_UART_ERR_NULL:       return "ERR_NULL";
    case BUS_UART_ERR_ARGS:       return "ERR_ARGS";
    case BUS_UART_ERR_OWNER:      return "ERR_OWNER";
    case BUS_UART_ERR_BOARD:      return "ERR_BOARD";
    case BUS_UART_ERR_J7:         return "ERR_J7";
    case BUS_UART_ERR_QUARANTINE: return "ERR_QUARANTINE";
    case BUS_UART_ERR_TX_IO:      return "ERR_TX_IO";
    case BUS_UART_ERR_TX_TIMEOUT: return "ERR_TX_TIMEOUT";
    case BUS_UART_ERR_RX_TIMEOUT: return "ERR_RX_TIMEOUT";
    case BUS_UART_ERR_RX_OVERFLOW: return "ERR_RX_OVERFLOW";
    case BUS_UART_ERR_FRAMING:    return "ERR_FRAMING";
    case BUS_UART_ERR_FRAME:      return "ERR_FRAME";
    case BUS_UART_ERR_IO:         return "ERR_IO";
    default:                      return "ERR_UNKNOWN";
    }
}

bus_uart_config_t bus_uart_config_default(void)
{
    bus_uart_config_t cfg;
    cfg.owner_id = 1u;
    cfg.rx_timeout_ms = BUS_UART_RX_TIMEOUT_DEFAULT_MS;
    cfg.tx_timeout_ms = BUS_UART_TX_TIMEOUT_DEFAULT_MS;
    cfg.trailing_wait_ms = BUS_UART_TRAILING_WAIT_DEFAULT_MS;
    cfg.pre_tx_quiet_max_ms = BUS_UART_PRE_TX_QUIET_MAX_DEFAULT_MS;
    cfg.late_bound_ms = 0u; /* unknown late bound: fail closed by default */
    return cfg;
}

int bus_uart_bounded_read(bus_uart_raw_read_t raw, void *ctx, uint8_t *buf,
                          size_t cap, uint32_t timeout_ms, size_t *out_len)
{
    size_t got;
    int n;

    if (raw == NULL || buf == NULL || out_len == NULL || cap == 0u) {
        return -1;
    }
    /* AT MOST ONE blocking read of a SINGLE byte: the pinned IDF
     * uart_read_bytes on its BYTEBUF ring performs exactly one
     * xRingbufferReceiveUpTo for a length-1 request, so the absolute wait
     * is bounded by timeout_ms (a multi-byte request would renew the full
     * wait per ring receive, up to len times). BYTEBUF preserves the
     * unrequested bytes, so the rest of a buffered frame survives for the
     * zero-tick drain below. */
    n = raw(ctx, buf, 1u, timeout_ms);
    if (n < 0) {
        return -1;
    }
    got = (size_t)n; /* 0 or 1 */
    /* Zero-tick drain: bounded progress (each call yields >= 1 byte or
     * stops), never waits. */
    while (got < cap) {
        int m = raw(ctx, buf + got, cap - got, 0u);
        if (m < 0) {
            return -1;
        }
        if (m == 0) {
            break;
        }
        got += (size_t)m;
    }
    *out_len = got;
    return 0;
}

bus_uart_status_t bus_uart_board_sanity(void)
{
    static const uint8_t pins[7] = {
        BUS_UART_TX_GPIO,
        BUS_UART_J7_RX_GPIO, BUS_UART_J7_DE_GPIO,
        BUS_UART_J9_RX_GPIO, BUS_UART_J9_DE_GPIO,
        BUS_UART_J11_RX_GPIO, BUS_UART_J11_DE_GPIO
    };
    size_t i;
    size_t j;

    for (i = 0u; i < 7u; i++) {
        if (pins[i] > BUS_UART_GPIO_MAX) {
            return BUS_UART_ERR_BOARD;
        }
        for (j = i + 1u; j < 7u; j++) {
            if (pins[i] == pins[j]) {
                return BUS_UART_ERR_BOARD;
            }
        }
    }
    return BUS_UART_OK;
}

#ifdef ESP_PLATFORM
static uint8_t de_gpio(uint8_t channel)
{
    switch (channel) {
    case BUS_UART_CHAN_J7:  return (uint8_t)BUS_UART_J7_DE_GPIO;
    case BUS_UART_CHAN_J9:  return (uint8_t)BUS_UART_J9_DE_GPIO;
    default:                return (uint8_t)BUS_UART_J11_DE_GPIO;
    }
}

static uint8_t rx_gpio(uint8_t channel)
{
    switch (channel) {
    case BUS_UART_CHAN_J7:  return (uint8_t)BUS_UART_J7_RX_GPIO;
    case BUS_UART_CHAN_J9:  return (uint8_t)BUS_UART_J9_RX_GPIO;
    default:                return (uint8_t)BUS_UART_J11_RX_GPIO;
    }
}
#endif

bus_uart_status_t bus_uart_init(bus_uart_t *b, const bus_uart_ops_t *ops,
                                const bus_uart_config_t *cfg)
{
    uint8_t c;

    if (b == NULL || ops == NULL || cfg == NULL) {
        return BUS_UART_ERR_NULL;
    }
    if (ops->write == NULL || ops->wait_tx_done == NULL ||
        ops->read == NULL || ops->flush_input == NULL ||
        ops->set_route == NULL || ops->de_write == NULL ||
        ops->now_ms == NULL) {
        return BUS_UART_ERR_ARGS;
    }
    if (cfg->owner_id == 0u ||
        cfg->rx_timeout_ms < MODBUS_RSP_TIMEOUT_MIN_MS ||
        cfg->rx_timeout_ms > MODBUS_RSP_TIMEOUT_MAX_MS ||
        cfg->tx_timeout_ms == 0u || cfg->trailing_wait_ms == 0u ||
        cfg->pre_tx_quiet_max_ms < BUS_UART_T35_WAIT_MS) {
        return BUS_UART_ERR_ARGS;
    }
    if (bus_uart_board_sanity() != BUS_UART_OK) {
        return BUS_UART_ERR_BOARD;
    }
    /* Command the idle bus state before committing: all DE low. */
    for (c = 1u; c <= BUS_UART_CHAN_MAX; c++) {
        if (ops->de_write(ops->ctx, c, false) != 0) {
            return BUS_UART_ERR_IO;
        }
    }
    memset(b, 0, sizeof(*b));
    b->ops = *ops;
    b->cfg = *cfg;
    b->initialized = true;
    return BUS_UART_OK;
}

/* Canonical read-only M1 request shape (§5.1/§5.2), CRC included. */
static bool request_valid(const uint8_t *req, size_t req_len)
{
    uint8_t addr;
    uint8_t func;
    uint16_t count;
    uint16_t reg;
    uint16_t crc;

    if (req_len != MODBUS_FC03_REQ_LEN) { /* FC03 and FC42 requests: 8 */
        return false;
    }
    addr = req[0];
    if (addr < MODBUS_ADDR_MIN || addr > MODBUS_ADDR_MAX) {
        return false;
    }
    func = req[1];
    count = (uint16_t)(((uint16_t)req[4] << 8) | req[5]);
    if (func == MODBUS_FUNC_READ_HOLDING) {
        if (count == 0u || count > BUS_UART_M1_FC03_MAX_REGS) {
            return false;
        }
    } else if (func == MODBUS_FUNC_MT_PARAM) {
        reg = (uint16_t)(((uint16_t)req[2] << 8) | req[3]);
        if ((reg != MODBUS_MT_REG_CORRECTION && reg != MODBUS_MT_REG_RANGE) ||
            count != 1u) {
            return false;
        }
    } else {
        return false; /* read-only M1: no other function is ever sent */
    }
    crc = modbus_crc16(req, 6u);
    return req[6] == (uint8_t)(crc & 0xFFu) &&
           req[7] == (uint8_t)(crc >> 8);
}

/* Progressive complete-frame length from the bytes received so far.
 * *expected == 0 means "not yet determinable". */
static bus_uart_status_t frame_progress(const bus_uart_t *b,
                                        const uint8_t *req, size_t got,
                                        size_t *expected)
{
    uint8_t func;
    uint16_t count;

    if (*expected != 0u) {
        return BUS_UART_OK;
    }
    if (got >= 1u && b->rx[0] != req[0]) {
        return BUS_UART_ERR_FRAME;
    }
    if (got < 2u) {
        return BUS_UART_OK;
    }
    func = b->rx[1];
    if (func == (uint8_t)(req[1] | MODBUS_FUNC_EXC_BIT)) {
        *expected = MODBUS_EXC_RSP_LEN;
        return BUS_UART_OK;
    }
    if (func != req[1]) {
        return BUS_UART_ERR_FRAME;
    }
    if (req[1] == MODBUS_FUNC_READ_HOLDING) {
        if (got < 3u) {
            return BUS_UART_OK;
        }
        count = (uint16_t)(((uint16_t)req[4] << 8) | req[5]);
        if (b->rx[2] != (uint8_t)(2u * count)) {
            return BUS_UART_ERR_FRAME;
        }
        *expected = 3u + b->rx[2] + 2u;
    } else {
        *expected = MODBUS_FC42_RSP_LEN;
    }
    if (*expected > BUS_UART_RX_MAX) {
        return BUS_UART_ERR_RX_OVERFLOW;
    }
    return BUS_UART_OK;
}

/* Fail-closed per-channel quarantine (§5.1). The late bound is a caller
 * assumption; without one (or near clock wrap) no safe same-channel reuse
 * boundary exists, so only explicit operator recovery reopens it. */
static void quarantine_channel(bus_uart_t *b, uint8_t channel)
{
    uint64_t now = b->ops.now_ms(b->ops.ctx);
    if (b->cfg.late_bound_ms > 0u &&
        now <= UINT64_MAX - b->cfg.late_bound_ms) {
        b->quarantine_until_ms[channel - 1u] = now + b->cfg.late_bound_ms;
    } else {
        b->quarantine_hard[channel - 1u] = true;
    }
    b->stats[channel - 1u].quarantines_set++;
}

/* Pre-TX t3.5 quiet after route switch + stale flush (§4.2/§5.1): require
 * BUS_UART_T35_WAIT_MS of observed silence before DE high — the protocol
 * minimum 4 ms plus a 1 ms quantum, because the floor(ms) caller clock can
 * overcount true elapsed time by up to ~1 ms (5 ms observed guarantees
 * > 4 ms true >= 3646 us). Any observed byte is stale traffic: drained,
 * discarded, and the silence window RESTARTS. The total establishment wait
 * is bounded by pre_tx_quiet_max_ms: a no-traffic success at PRECISELY the
 * limit is accepted; strictly after the limit fails closed into quarantine
 * BEFORE DE is asserted. Never runs after DE low. */
static bus_uart_status_t pre_tx_quiet(bus_uart_t *b, uint8_t channel)
{
    const bus_uart_ops_t *o = &b->ops;
    uint64_t silent_since = o->now_ms(o->ctx);
    uint64_t limit;

    if (silent_since > UINT64_MAX - b->cfg.pre_tx_quiet_max_ms) {
        return BUS_UART_ERR_IO; /* clock near wrap: no safe bound */
    }
    limit = silent_since + b->cfg.pre_tx_quiet_max_ms;

    for (;;) {
        uint64_t now = o->now_ms(o->ctx);
        uint64_t elapsed = now - silent_since;
        uint64_t need;
        uint64_t left;
        uint32_t wait;
        uint64_t after;
        size_t n = 0u;

        if (elapsed >= BUS_UART_T35_WAIT_MS) {
            if (now > limit) {
                quarantine_channel(b, channel);
                return BUS_UART_ERR_QUARANTINE; /* observed after bound */
            }
            return BUS_UART_OK; /* success at precisely limit accepted */
        }
        if (now >= limit) {
            quarantine_channel(b, channel);
            return BUS_UART_ERR_QUARANTINE; /* cannot establish in bound */
        }
        need = BUS_UART_T35_WAIT_MS - elapsed;
        left = limit - now;
        wait = (uint32_t)(need < left ? need : left);
        if (o->read(o->ctx, b->trail, sizeof(b->trail), wait, &n) != 0) {
            return BUS_UART_ERR_IO;
        }
        after = o->now_ms(o->ctx);
        if (n > 0u) {
            if (after > limit) {
                quarantine_channel(b, channel);
                return BUS_UART_ERR_QUARANTINE;
            }
            silent_since = after; /* stale traffic: restart the silence */
            continue;
        }
        if (after - silent_since >= BUS_UART_T35_WAIT_MS) {
            if (after > limit) {
                quarantine_channel(b, channel);
                return BUS_UART_ERR_QUARANTINE; /* wake overshoot past bound */
            }
            return BUS_UART_OK;
        }
        if (after >= limit) {
            quarantine_channel(b, channel);
            return BUS_UART_ERR_QUARANTINE;
        }
        if (after <= now) {
            return BUS_UART_ERR_IO; /* driver ignored the bounded wait */
        }
    }
}

/* Bounded complete-frame RX. The absolute deadline is EXACTLY rx_timeout_ms
 * after the confirmed TX completion (design 300 ms default) — the stated
 * TX-proof uncertainty is NOT added, because the confirmed completion can
 * only precede the true last stop bit, making this the conservative
 * direction. Bytes OBSERVED after the deadline are rejected even if a
 * driver wake overshoot delivered them; observed equality is valid. The
 * trailing quiet window afterwards is separate and is NOT frame time. */
static bus_uart_status_t rx_frame(bus_uart_t *b, uint8_t channel,
                                  const uint8_t *req, uint64_t tx_done_ms,
                                  uint8_t *frame_out, size_t frame_cap,
                                  size_t *frame_len_out)
{
    const bus_uart_ops_t *o = &b->ops;
    bus_uart_status_t st = BUS_UART_OK;
    size_t got = 0u;
    size_t expected = 0u;
    uint64_t deadline;

    if (tx_done_ms > UINT64_MAX - b->cfg.rx_timeout_ms) {
        return BUS_UART_ERR_IO; /* clock near wrap: no safe deadline */
    }
    deadline = tx_done_ms + b->cfg.rx_timeout_ms;

    for (;;) {
        uint64_t now = o->now_ms(o->ctx);
        uint64_t after;
        uint32_t remain;
        size_t n = 0u;

        if (now >= deadline) {
            st = BUS_UART_ERR_RX_TIMEOUT;
            break;
        }
        remain = (uint32_t)(deadline - now);
        if (o->read(o->ctx, b->rx + got, BUS_UART_RX_MAX - got, remain,
                    &n) != 0) {
            st = BUS_UART_ERR_IO;
            break;
        }
        after = o->now_ms(o->ctx);
        if (after > deadline) {
            /* Observed late (e.g. task wake overshoot): reject regardless
             * of any bytes delivered; outputs stay untouched. */
            st = BUS_UART_ERR_RX_TIMEOUT;
            break;
        }
        if (n == 0u) {
            if (after >= deadline) {
                st = BUS_UART_ERR_RX_TIMEOUT;
                break;
            }
            if (after <= now) {
                st = BUS_UART_ERR_IO; /* driver ignored the bounded wait */
                break;
            }
            continue;
        }
        got += n;
        st = frame_progress(b, req, got, &expected);
        if (st != BUS_UART_OK) {
            break;
        }
        if (expected != 0u) {
            if (got > expected) {
                st = BUS_UART_ERR_FRAMING; /* extra bytes past the frame */
                break;
            }
            if (got == expected) {
                break; /* complete frame observed at or before deadline */
            }
        }
        if (got == BUS_UART_RX_MAX) {
            st = BUS_UART_ERR_RX_OVERFLOW;
            break;
        }
    }

    if (st == BUS_UART_OK) {
        /* Quiet/trailing check: extra bytes within the FULL silence window
         * are invalid framing. Loop over bounded reads so a slice-based
         * driver cannot shorten the window; this wait does not extend the
         * frame deadline. */
        uint64_t trail_start = o->now_ms(o->ctx);
        uint64_t trail_end;
        if (trail_start > UINT64_MAX - b->cfg.trailing_wait_ms) {
            st = BUS_UART_ERR_IO;
        } else {
            trail_end = trail_start + b->cfg.trailing_wait_ms;
            for (;;) {
                uint64_t now = o->now_ms(o->ctx);
                uint64_t after;
                size_t tn = 0u;
                if (now >= trail_end) {
                    break; /* full quiet window observed, no extra bytes */
                }
                if (o->read(o->ctx, b->trail, sizeof(b->trail),
                            (uint32_t)(trail_end - now), &tn) != 0) {
                    st = BUS_UART_ERR_IO;
                    break;
                }
                if (tn > 0u) {
                    st = BUS_UART_ERR_FRAMING;
                    break;
                }
                after = o->now_ms(o->ctx);
                if (after >= trail_end) {
                    break;
                }
                if (after <= now) {
                    st = BUS_UART_ERR_IO; /* driver ignored the wait */
                    break;
                }
            }
        }
    }

    if (st == BUS_UART_OK) {
        /* Reuse the accepted W2 validation: a corrupt frame can never
         * yield valid-looking data. Valid exception frames pass through
         * as raw frames (the caller distinguishes them via the parsers). */
        modbus_status_t ms;
        if (req[1] == MODBUS_FUNC_READ_HOLDING) {
            uint16_t count = (uint16_t)(((uint16_t)req[4] << 8) | req[5]);
            ms = modbus_parse_fc03_rsp(b->rx, expected, req[0], count,
                                       b->regs, 2u, &b->exception_code);
        } else {
            uint16_t reg = (uint16_t)(((uint16_t)req[2] << 8) | req[3]);
            ms = modbus_parse_mt42_rsp(b->rx, expected, req[0], reg,
                                       &b->param_value, &b->exception_code);
        }
        if (ms != MODBUS_OK && ms != MODBUS_EXCEPTION) {
            st = BUS_UART_ERR_FRAME;
        }
    }

    if (st == BUS_UART_OK) {
        if (expected > frame_cap) {
            st = BUS_UART_ERR_RX_OVERFLOW; /* caller buffer too small */
        } else {
            memcpy(frame_out, b->rx, expected);
            *frame_len_out = expected;
        }
    }

    if (st == BUS_UART_ERR_RX_TIMEOUT) {
        /* Post-timeout per-channel quarantine (§5.1); other channels are
         * unaffected. */
        quarantine_channel(b, channel);
    }
    return st;
}

/* One serialized bus transaction. Every exit path releases DE. */
static bus_uart_status_t run_transaction(bus_uart_t *b, uint8_t channel,
                                         const uint8_t *req,
                                         uint8_t *frame_out,
                                         size_t frame_cap,
                                         size_t *frame_len_out)
{
    const bus_uart_ops_t *o = &b->ops;
    bus_uart_status_t st = BUS_UART_OK;
    bool de_high = false;
    uint64_t tx_done_ms;
    uint8_t c;
    int wr;

    /* All DE low BEFORE any route change (§4.2). */
    for (c = 1u; c <= BUS_UART_CHAN_MAX; c++) {
        if (o->de_write(o->ctx, c, false) != 0) {
            st = BUS_UART_ERR_IO;
            goto out;
        }
    }
    if (o->set_route(o->ctx, channel) != 0) {
        st = BUS_UART_ERR_IO;
        goto out;
    }
    /* Isolate stale receive state BEFORE driving DE high; never flush
     * after DE release (an immediate reply must survive). */
    if (o->flush_input(o->ctx) != 0) {
        st = BUS_UART_ERR_IO;
        goto out;
    }
    /* Bounded t3.5 quiet after the channel switch (§4.2): drain/restart on
     * stale traffic; fail closed into quarantine if silence cannot be
     * established within the configured bound. */
    st = pre_tx_quiet(b, channel);
    if (st != BUS_UART_OK) {
        goto out;
    }
    if (o->de_write(o->ctx, channel, true) != 0) {
        st = BUS_UART_ERR_IO;
        goto out;
    }
    de_high = true;

    wr = o->write(o->ctx, req, MODBUS_FC03_REQ_LEN);
    if (wr != (int)MODBUS_FC03_REQ_LEN) {
        st = BUS_UART_ERR_TX_IO;
        goto out;
    }
    /* Bounded TX drain: uart_wait_tx_done semantics, never a flush. */
    if (o->wait_tx_done(o->ctx, b->cfg.tx_timeout_ms) != 0) {
        st = BUS_UART_ERR_TX_TIMEOUT;
        goto out;
    }
    tx_done_ms = o->now_ms(o->ctx);
    /* Release DE immediately after the drain proof, before any RX wait. */
    if (o->de_write(o->ctx, channel, false) != 0) {
        st = BUS_UART_ERR_IO;
        goto out;
    }
    de_high = false;

    st = rx_frame(b, channel, req, tx_done_ms, frame_out, frame_cap,
                  frame_len_out);

out:
    if (de_high) {
        (void)o->de_write(o->ctx, channel, false); /* release on every error */
    }
    switch (st) {
    case BUS_UART_OK:              b->stats[channel - 1u].tx_ok++; break;
    case BUS_UART_ERR_TX_IO:       b->stats[channel - 1u].tx_io_err++; break;
    case BUS_UART_ERR_TX_TIMEOUT:  b->stats[channel - 1u].tx_timeout++; break;
    case BUS_UART_ERR_RX_TIMEOUT:  b->stats[channel - 1u].rx_timeout++; break;
    case BUS_UART_ERR_RX_OVERFLOW: b->stats[channel - 1u].rx_overflow++; break;
    case BUS_UART_ERR_FRAMING:     b->stats[channel - 1u].framing_err++; break;
    case BUS_UART_ERR_FRAME:       b->stats[channel - 1u].frame_err++; break;
    case BUS_UART_ERR_QUARANTINE:  b->stats[channel - 1u].quiet_fail++; break;
    default:                       b->stats[channel - 1u].io_err++; break;
    }
    return st;
}

bus_uart_status_t bus_uart_transact(bus_uart_t *b, uint32_t owner_id,
                                    uint8_t channel, const uint8_t *req,
                                    size_t req_len, uint8_t *frame_out,
                                    size_t frame_cap, size_t *frame_len_out)
{
    bus_uart_status_t st;
    uint64_t now;

    if (b == NULL || req == NULL || frame_out == NULL ||
        frame_len_out == NULL) {
        return BUS_UART_ERR_NULL;
    }
    if (!b->initialized) {
        return BUS_UART_ERR_ARGS;
    }
    if (owner_id != b->cfg.owner_id || b->busy) {
        return BUS_UART_ERR_OWNER; /* one serialized owner, no reentrancy */
    }
    if (channel == 0u || channel > BUS_UART_CHAN_MAX) {
        return BUS_UART_ERR_ARGS;
    }
    if (channel == BUS_UART_CHAN_J7) {
        return BUS_UART_ERR_J7; /* J7 stays out of M1 polling */
    }
    if (!request_valid(req, req_len)) {
        return BUS_UART_ERR_ARGS;
    }
    if (frame_cap < MODBUS_EXC_RSP_LEN) {
        return BUS_UART_ERR_ARGS;
    }

    now = b->ops.now_ms(b->ops.ctx);
    if (b->quarantine_hard[channel - 1u]) {
        b->stats[channel - 1u].quarantine_rejects++;
        return BUS_UART_ERR_QUARANTINE; /* fail closed, no bus action */
    }
    if (b->quarantine_until_ms[channel - 1u] != 0u) {
        if (now < b->quarantine_until_ms[channel - 1u]) {
            b->stats[channel - 1u].quarantine_rejects++;
            return BUS_UART_ERR_QUARANTINE;
        }
        b->quarantine_until_ms[channel - 1u] = 0u; /* assumed bound elapsed */
    }

    b->busy = true;
    st = run_transaction(b, channel, req, frame_out, frame_cap,
                         frame_len_out);
    b->busy = false;
    return st;
}

bus_uart_status_t bus_uart_quarantine_clear(bus_uart_t *b, uint8_t channel)
{
    if (b == NULL) {
        return BUS_UART_ERR_NULL;
    }
    if (!b->initialized || channel == 0u || channel > BUS_UART_CHAN_MAX) {
        return BUS_UART_ERR_ARGS;
    }
    b->quarantine_hard[channel - 1u] = false;
    b->quarantine_until_ms[channel - 1u] = 0u;
    return BUS_UART_OK;
}

bus_uart_status_t bus_uart_quarantine_info(const bus_uart_t *b,
                                           uint8_t channel, uint64_t now_ms,
                                           bool *hard, bool *active,
                                           uint64_t *until_ms)
{
    if (b == NULL || hard == NULL || active == NULL || until_ms == NULL) {
        return BUS_UART_ERR_NULL;
    }
    if (!b->initialized || channel == 0u || channel > BUS_UART_CHAN_MAX) {
        return BUS_UART_ERR_ARGS;
    }
    *hard = b->quarantine_hard[channel - 1u];
    *until_ms = b->quarantine_until_ms[channel - 1u];
    *active = *hard || (*until_ms != 0u && now_ms < *until_ms);
    return BUS_UART_OK;
}

bus_uart_status_t bus_uart_stats(const bus_uart_t *b, uint8_t channel,
                                 bus_uart_chan_stats_t *out)
{
    if (b == NULL || out == NULL) {
        return BUS_UART_ERR_NULL;
    }
    if (!b->initialized || channel == 0u || channel > BUS_UART_CHAN_MAX) {
        return BUS_UART_ERR_ARGS;
    }
    *out = b->stats[channel - 1u];
    return BUS_UART_OK;
}

modbus_status_t bus_uart_build_fc03_req(uint8_t *out, size_t cap,
                                        uint8_t addr, uint16_t start_reg,
                                        uint16_t count, size_t *out_len)
{
    if (count == 0u || count > BUS_UART_M1_FC03_MAX_REGS) {
        return MODBUS_ERR_ARGS; /* M1 sizes only */
    }
    return modbus_build_fc03_req(out, cap, addr, start_reg, count, out_len);
}

modbus_status_t bus_uart_build_mt42_req(uint8_t *out, size_t cap,
                                        uint8_t addr, uint16_t param_reg,
                                        size_t *out_len)
{
    if (param_reg != MODBUS_MT_REG_CORRECTION &&
        param_reg != MODBUS_MT_REG_RANGE) {
        return MODBUS_ERR_ARGS; /* only the two read-only MT parameters */
    }
    return modbus_build_mt42_req(out, cap, addr, param_reg, out_len);
}

#ifdef ESP_PLATFORM

/* ---- real ESP-IDF driver/clock ops (UART1, manual DE) ---- */

static int esp_raw_read(void *ctx, uint8_t *buf, size_t len,
                        uint32_t timeout_ms);

static int esp_op_write(void *ctx, const uint8_t *data, size_t len)
{
    (void)ctx;
    return uart_write_bytes(UART_NUM_1, data, len);
}

static int esp_op_wait_tx_done(void *ctx, uint32_t timeout_ms)
{
    (void)ctx;
    return uart_wait_tx_done(UART_NUM_1, pdMS_TO_TICKS(timeout_ms)) == ESP_OK
               ? 0
               : -1;
}

static int esp_op_read(void *ctx, uint8_t *buf, size_t cap,
                       uint32_t timeout_ms, size_t *out_len)
{
    /* One blocking byte read + zero-tick drain over the pinned IDF
     * uart_read_bytes (BYTEBUF preserves unrequested bytes; multi-byte
     * requests renew ticks per ring receive): see bus_uart_bounded_read. */
    return bus_uart_bounded_read(esp_raw_read, ctx, buf, cap, timeout_ms,
                                 out_len);
}

static int esp_op_flush_input(void *ctx)
{
    (void)ctx;
    return uart_flush_input(UART_NUM_1) == ESP_OK ? 0 : -1;
}

/* Raw read with the pinned IDF uart_read_bytes semantics (BYTEBUF ring:
 * unrequested bytes preserved; loops until the requested length, renewing
 * ticks per ring receive). */
static int esp_raw_read(void *ctx, uint8_t *buf, size_t len,
                        uint32_t timeout_ms)
{
    (void)ctx;
    return uart_read_bytes(UART_NUM_1, buf, len, pdMS_TO_TICKS(timeout_ms));
}

static int esp_op_set_route(void *ctx, uint8_t channel)
{
    (void)ctx;
    return uart_set_pin(UART_NUM_1, (int)BUS_UART_TX_GPIO,
                        (int)rx_gpio(channel), UART_PIN_NO_CHANGE,
                        UART_PIN_NO_CHANGE) == ESP_OK
               ? 0
               : -1;
}

static int esp_op_de_write(void *ctx, uint8_t channel, bool level)
{
    (void)ctx;
    return gpio_set_level((gpio_num_t)de_gpio(channel), level ? 1u : 0u) ==
                   ESP_OK
               ? 0
               : -1;
}

static uint64_t esp_op_now_ms(void *ctx)
{
    (void)ctx;
    return (uint64_t)(esp_timer_get_time() / 1000);
}

bus_uart_ops_t bus_uart_esp_default_ops(void)
{
    bus_uart_ops_t ops;
    ops.ctx = NULL;
    ops.write = esp_op_write;
    ops.wait_tx_done = esp_op_wait_tx_done;
    ops.read = esp_op_read;
    ops.flush_input = esp_op_flush_input;
    ops.set_route = esp_op_set_route;
    ops.de_write = esp_op_de_write;
    ops.now_ms = esp_op_now_ms;
    return ops;
}

bus_uart_status_t bus_uart_esp_board_setup(void)
{
    uart_config_t uc;
    gpio_config_t gc;

    memset(&uc, 0, sizeof(uc));
    uc.baud_rate = 9600; /* M1: all endpoints 9600 8N1 (§4.3) */
    uc.data_bits = UART_DATA_8_BITS;
    uc.parity = UART_PARITY_DISABLE;
    uc.stop_bits = UART_STOP_BITS_1;
    uc.flow_ctrl = UART_HW_FLOWCTRL_DISABLE; /* manual DE, no RTS auto-DE */
    uc.source_clk = UART_SCLK_DEFAULT;
    if (uart_param_config(UART_NUM_1, &uc) != ESP_OK) {
        return BUS_UART_ERR_IO;
    }
    if (uart_set_pin(UART_NUM_1, (int)BUS_UART_TX_GPIO,
                     (int)BUS_UART_J9_RX_GPIO, UART_PIN_NO_CHANGE,
                     UART_PIN_NO_CHANGE) != ESP_OK) {
        return BUS_UART_ERR_IO;
    }
    /* Bounded driver buffers, no event queue: blocking reads only. */
    if (uart_driver_install(UART_NUM_1, 256, 256, 0, NULL, 0) != ESP_OK) {
        return BUS_UART_ERR_IO;
    }
    memset(&gc, 0, sizeof(gc));
    gc.pin_bit_mask = (1ULL << BUS_UART_J7_DE_GPIO) |
                      (1ULL << BUS_UART_J9_DE_GPIO) |
                      (1ULL << BUS_UART_J11_DE_GPIO);
    gc.mode = GPIO_MODE_OUTPUT;
    gc.pull_up_en = GPIO_PULLUP_DISABLE;
    gc.pull_down_en = GPIO_PULLDOWN_DISABLE;
    gc.intr_type = GPIO_INTR_DISABLE;
    if (gpio_config(&gc) != ESP_OK) {
        return BUS_UART_ERR_IO;
    }
    /* Initialization: ALL DE low (§4.2). */
    if (gpio_set_level((gpio_num_t)BUS_UART_J7_DE_GPIO, 0) != ESP_OK ||
        gpio_set_level((gpio_num_t)BUS_UART_J9_DE_GPIO, 0) != ESP_OK ||
        gpio_set_level((gpio_num_t)BUS_UART_J11_DE_GPIO, 0) != ESP_OK) {
        return BUS_UART_ERR_IO;
    }
    return BUS_UART_OK;
}

#endif /* ESP_PLATFORM */