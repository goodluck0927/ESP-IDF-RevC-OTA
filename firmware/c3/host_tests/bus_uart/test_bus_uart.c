/*
 * test_bus_uart - host fake-driver tests for the M1-W3 UART1 RS485
 * transport (design 系统设计文档.md §4.2/§5.1/§9.2, docs/project-status.md).
 *
 * The portable transaction core runs against a fake clock/driver ops table
 * (no UART is opened on Windows, no board is touched). Coverage:
 *   - init/config/board-map validation, owner token and reentrancy guard,
 *     J7 exclusion, canonical read-only request shape (M1 FC03 counts 1..2,
 *     FC42 0x0044/0x0045, address/CRC), untouched outputs on every error;
 *   - complete-frame deadline EXACTLY 300 ms from confirmed TX completion
 *     (no added allowance): last byte at the deadline OK, 1 ms late
 *     rejected, early-first/late-last cases, and driver wake-overshoot
 *     delivering bytes after the absolute deadline rejected with untouched
 *     outputs and quarantine (observed equality stays valid);
 *   - pre-TX t3.5 quiet after channel switch: bounded silence before DE
 *     high, stale traffic drains and restarts the window, continuous stale
 *     traffic fails closed into quarantine (hard and timed) with no TX;
 *   - bounded read over an IDF-model raw read (pinned uart_read_bytes on
 *     RINGBUF_TYPE_BYTEBUF: prvGetItemByteBuf advances the read pointer
 *     only by the requested amount, unrequested bytes PRESERVED; the
 *     driver loops until the requested length, renewing ticks per ring
 *     receive up to len times): demonstrates the unwrapped multi-byte
 *     repeated-blocking hazard and the actual bus_uart_bounded_read
 *     wrapper (one blocking byte read + zero-tick drain) returning an
 *     immediate 7-byte frame, a partial follow-up and trickling responses
 *     promptly;
 *   - pre-TX t3.5 quiet quantization: floor(ms) clock overcount guard
 *     (5 ms observed => > 4 ms true >= 3646 us), success at precisely the
 *     limit accepted, wake overshoot after the limit fails closed before
 *     DE, continuous stale traffic fails closed (hard and timed);
 *   - immediate reply right after DE low survives (no flush after DE
 *     release), all-DE-low before every route change, DE released on
 *     timeout and on every IO error path;
 *   - trailing/extra-byte framing check outside the frame deadline, short
 *     replies, malformed addr/func/byteCount/CRC, valid exception frames,
 *     caller-buffer overflow, stale RX flushed before DE high;
 *   - per-channel post-timeout quarantine: timed auto-reopen with the
 *     caller late bound, hard fail-closed with bound 0 until explicit
 *     operator clear, other channel unaffected;
 *   - same station address on J9 and J11 with independent replies/routes;
 *   - builders byte-exact against the design §5.3 vectors (W2 API wrapped).
 *
 * Build and run (Windows, VS2019 BuildTools x64; from host_tests dir):
 *   call "C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
 *   cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I..\main bus_uart\test_bus_uart.c ^
 *       ..\main\bus_uart.c ..\main\modbus_rtu.c /Fe:test_bus_uart.exe
 *   test_bus_uart.exe
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include <stdio.h>
#include <string.h>

#include "bus_uart.h"

static int s_fail;
static int s_run;

#define CHECK(cond)                                                          \
    do {                                                                     \
        s_run++;                                                             \
        if (!(cond)) {                                                       \
            s_fail++;                                                        \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);           \
        }                                                                    \
    } while (0)

#define CHECK_BYTES_EQ(got, want, n)                                         \
    do {                                                                     \
        s_run++;                                                             \
        if (memcmp((got), (want), (n)) != 0) {                               \
            s_fail++;                                                        \
            printf("FAIL %s:%d: bytes mismatch (%s)\n", __FILE__, __LINE__,  \
                   #got " != " #want);                                       \
        }                                                                    \
    } while (0)

#define SENT 0xEEu
#define OWNER 7u

/* ---------------- fake clock / driver ---------------- */

typedef struct {
    uint64_t t;              /* fake monotonic ms */
    uint8_t de[4];           /* DE levels, index channel */
    int route;               /* last routed channel (0 = none) */
    uint64_t route_ms;       /* time of the last route change */
    uint64_t de_rise_ms;     /* time of the last low->high transition */
    bool de_fell;            /* a high->low transition happened */
    uint64_t de_fall_ms;     /* time of the last high->low transition */
    uint8_t de_at_first_read;/* selected DE level when RX started */
    int flush_calls;
    int flush_after_fall;    /* VIOLATION: flush after DE release */
    bool flush_before_high;  /* flush happened with all DE low */
    int route_with_de_high;  /* VIOLATION: route change with DE high */
    uint8_t tx[16];
    size_t tx_len;
    int read_calls;
    uint32_t read_overshoot_ms; /* task wake overshoot added after delivery */
    /* scripted reply segments, arrival relative to DE fall */
    struct {
        uint64_t at;
        const uint8_t *p;
        size_t n;
    } seg[8];
    size_t nseg;
    size_t seg_done;
    /* pre-TX stale traffic, arrival relative to the route change */
    struct {
        uint64_t at;
        const uint8_t *p;
        size_t n;
    } pstale[64];
    size_t npstale;
    size_t pstale_done;
    uint8_t stale[8];        /* pre-existing RX garbage (flush must clear) */
    size_t stale_len;
    bool fail_write, fail_tx_done, fail_read, fail_flush, fail_route, fail_de;
    bool partial_write;
    uint64_t write_ms;       /* clock cost of a write (8 bytes ~ 8.3 ms) */
    uint64_t shift_ms;       /* uart_wait_tx_done drain proof cost */
} fake_t;

static int f_write(void *ctx, const uint8_t *data, size_t len)
{
    fake_t *f = (fake_t *)ctx;
    if (f->fail_write) {
        return -1;
    }
    f->t += f->write_ms;
    if (f->partial_write) {
        return (int)len - 1;
    }
    memcpy(f->tx, data, len);
    f->tx_len = len;
    return (int)len;
}

static int f_wait_tx(void *ctx, uint32_t timeout_ms)
{
    fake_t *f = (fake_t *)ctx;
    if (f->fail_tx_done) {
        f->t += timeout_ms;
        return -1;
    }
    f->t += f->shift_ms;
    return 0;
}

static int f_read(void *ctx, uint8_t *buf, size_t cap, uint32_t timeout_ms,
                  size_t *out_len)
{
    fake_t *f = (fake_t *)ctx;
    uint64_t deadline;
    size_t got = 0u;

    f->read_calls++;
    if (f->read_calls == 1) {
        f->de_at_first_read = f->de[f->route > 0 ? f->route : 1];
    }
    if (f->fail_read) {
        return -1;
    }
    deadline = f->t + timeout_ms;
    if (f->stale_len > 0u) { /* stale bytes are already in the FIFO */
        size_t n = f->stale_len < cap ? f->stale_len : cap;
        memcpy(buf, f->stale, n);
        f->stale_len = 0u;
        got += n;
    }
    if (!f->de_fell) {
        /* Pre-TX: only stale traffic scheduled after the route change. */
        while (got < cap && f->pstale_done < f->npstale) {
            uint64_t at = f->route_ms + f->pstale[f->pstale_done].at;
            size_t n;
            size_t i;
            if (at > deadline) {
                break;
            }
            if (at > f->t) {
                f->t = at;
            }
            n = f->pstale[f->pstale_done].n;
            if (n > cap - got) {
                n = cap - got;
            }
            for (i = 0u; i < n; i++) {
                buf[got + i] = f->pstale[f->pstale_done].p[i];
            }
            got += n;
            f->pstale_done++;
        }
    } else {
        while (got < cap && f->seg_done < f->nseg) {
            uint64_t at = f->de_fall_ms + f->seg[f->seg_done].at;
            size_t n;
            size_t i;
            if (at > deadline) {
                break;
            }
            if (at > f->t) {
                f->t = at;
            }
            n = f->seg[f->seg_done].n;
            if (n > cap - got) {
                n = cap - got;
            }
            for (i = 0u; i < n; i++) {
                buf[got + i] = f->seg[f->seg_done].p[i];
            }
            got += n;
            f->seg_done++;
        }
    }
    if (got == 0u) {
        f->t = deadline; /* bounded wait elapsed with no data */
    } else if (f->read_overshoot_ms > 0u) {
        f->t += f->read_overshoot_ms; /* task wake overshoot after delivery */
    }
    *out_len = got;
    return 0;
}

static int f_flush(void *ctx)
{
    fake_t *f = (fake_t *)ctx;
    f->flush_calls++;
    if (f->de_fell) {
        f->flush_after_fall++;
    }
    if (f->de[1] == 0u && f->de[2] == 0u && f->de[3] == 0u) {
        f->flush_before_high = true;
    }
    f->stale_len = 0u;
    return f->fail_flush ? -1 : 0;
}

static int f_route(void *ctx, uint8_t channel)
{
    fake_t *f = (fake_t *)ctx;
    if (f->de[1] != 0u || f->de[2] != 0u || f->de[3] != 0u) {
        f->route_with_de_high++;
    }
    if (f->fail_route) {
        return -1;
    }
    f->route = (int)channel;
    f->route_ms = f->t;
    f->t += 1u; /* route setup cost */
    return 0;
}

static int f_de(void *ctx, uint8_t channel, bool level)
{
    fake_t *f = (fake_t *)ctx;
    if (f->fail_de) {
        return -1;
    }
    if (level && f->de[channel] == 0u) {
        f->de_rise_ms = f->t;
    }
    if (!level && f->de[channel] != 0u) {
        f->de_fall_ms = f->t;
        f->de_fell = true;
    }
    f->de[channel] = level ? 1u : 0u;
    return 0;
}

static uint64_t f_now(void *ctx)
{
    return ((fake_t *)ctx)->t;
}

static void fake_ops(bus_uart_ops_t *ops, fake_t *f)
{
    ops->ctx = f;
    ops->write = f_write;
    ops->wait_tx_done = f_wait_tx;
    ops->read = f_read;
    ops->flush_input = f_flush;
    ops->set_route = f_route;
    ops->de_write = f_de;
    ops->now_ms = f_now;
}

static void fake_begin(fake_t *f)
{
    f->route = 0;
    f->route_ms = 0u;
    f->de_rise_ms = 0u;
    f->de_fell = false;
    f->de_fall_ms = 0u;
    f->de_at_first_read = 0xFFu;
    f->flush_calls = 0;
    f->flush_after_fall = 0;
    f->flush_before_high = false;
    f->route_with_de_high = 0;
    f->tx_len = 0u;
    f->read_calls = 0;
    f->read_overshoot_ms = 0u;
    f->nseg = 0u;
    f->seg_done = 0u;
    f->npstale = 0u;
    f->pstale_done = 0u;
    memset(f->de, 0, sizeof(f->de));
}

static void add_seg(fake_t *f, uint64_t at, const uint8_t *p, size_t n)
{
    f->seg[f->nseg].at = at;
    f->seg[f->nseg].p = p;
    f->seg[f->nseg].n = n;
    f->nseg++;
}

static void setup(bus_uart_t *b, fake_t *f, uint32_t late_bound_ms)
{
    bus_uart_ops_t ops;
    bus_uart_config_t cfg = bus_uart_config_default();
    memset(f, 0, sizeof(*f));
    f->write_ms = 9u;
    f->shift_ms = 2u;
    cfg.owner_id = OWNER;
    cfg.late_bound_ms = late_bound_ms;
    fake_ops(&ops, f);
    CHECK(bus_uart_init(b, &ops, &cfg) == BUS_UART_OK);
}

static bool all_de_low(const fake_t *f)
{
    return f->de[1] == 0u && f->de[2] == 0u && f->de[3] == 0u;
}

/* ---------------- fixtures (design §5.3 / W2 independent CRC truth) ------ */

static const uint8_t V_LIGHT1[8] = { 0x01, 0x03, 0x00, 0x0A, 0x00, 0x01, 0xA4, 0x08 };
static const uint8_t V_CO2[8]    = { 0x01, 0x03, 0x00, 0x00, 0x00, 0x01, 0x84, 0x0A };
static const uint8_t V_TASTEK[8] = { 0x02, 0x03, 0x00, 0x00, 0x00, 0x02, 0xC4, 0x38 };
static const uint8_t V_SOIL[8]   = { 0x04, 0x03, 0x00, 0x02, 0x00, 0x02, 0x65, 0x9E };
static const uint8_t V_MT_RANGE[8] = { 0x01, 0x42, 0x00, 0x45, 0x00, 0x01, 0xA9, 0xD0 };
static const uint8_t V_MT_CORR[8]  = { 0x01, 0x42, 0x00, 0x44, 0x00, 0x01, 0xF8, 0x10 };

static const uint8_t R_LIGHT1[7] = { 0x01, 0x03, 0x02, 0x04, 0xD2, 0x3A, 0xD9 };
static const uint8_t R_CO2[7]    = { 0x01, 0x03, 0x02, 0x01, 0x5E, 0x38, 0x2C };
static const uint8_t R_TASTEK[9] = { 0x02, 0x03, 0x04, 0x02, 0x2B, 0xFF, 0x9A, 0x79, 0x18 };
static const uint8_t R_EXC[5]    = { 0x01, 0x83, 0x02, 0xC0, 0xF1 };
static const uint8_t R_MT_RANGE30[8] = { 0x01, 0x42, 0x00, 0x45, 0x00, 0x30, 0x68, 0x04 };

/* ---------------- init / validation ---------------- */

static void test_init_validation(void)
{
    bus_uart_t b;
    bus_uart_t sentinel;
    fake_t f;
    bus_uart_ops_t ops;
    bus_uart_config_t cfg;

    memset(&sentinel, SENT, sizeof(sentinel));
    memset(&f, 0, sizeof(f));
    f.write_ms = 9u;
    f.shift_ms = 2u;
    fake_ops(&ops, &f);
    cfg = bus_uart_config_default();
    CHECK(cfg.owner_id == 1u);
    CHECK(cfg.rx_timeout_ms == 300u && cfg.tx_timeout_ms == 100u);
    CHECK(cfg.trailing_wait_ms == 5u && cfg.late_bound_ms == 0u);
    CHECK(cfg.pre_tx_quiet_max_ms == 50u);
    CHECK(bus_uart_board_sanity() == BUS_UART_OK);

    memcpy(&b, &sentinel, sizeof(b));
    CHECK(bus_uart_init(NULL, &ops, &cfg) == BUS_UART_ERR_NULL);
    CHECK(bus_uart_init(&b, NULL, &cfg) == BUS_UART_ERR_NULL);
    CHECK(bus_uart_init(&b, &ops, NULL) == BUS_UART_ERR_NULL);
    CHECK_BYTES_EQ(&b, &sentinel, sizeof(b));
    ops.write = NULL;
    CHECK(bus_uart_init(&b, &ops, &cfg) == BUS_UART_ERR_ARGS);
    fake_ops(&ops, &f);
    cfg.owner_id = 0u;
    CHECK(bus_uart_init(&b, &ops, &cfg) == BUS_UART_ERR_ARGS);
    cfg = bus_uart_config_default();
    cfg.rx_timeout_ms = 49u;
    CHECK(bus_uart_init(&b, &ops, &cfg) == BUS_UART_ERR_ARGS);
    cfg.rx_timeout_ms = 2001u;
    CHECK(bus_uart_init(&b, &ops, &cfg) == BUS_UART_ERR_ARGS);
    cfg.rx_timeout_ms = 300u;
    cfg.tx_timeout_ms = 0u;
    CHECK(bus_uart_init(&b, &ops, &cfg) == BUS_UART_ERR_ARGS);
    cfg.tx_timeout_ms = 100u;
    cfg.trailing_wait_ms = 0u;
    CHECK(bus_uart_init(&b, &ops, &cfg) == BUS_UART_ERR_ARGS);
    cfg.trailing_wait_ms = 5u;
    cfg.pre_tx_quiet_max_ms = BUS_UART_T35_MS - 1u;
    CHECK(bus_uart_init(&b, &ops, &cfg) == BUS_UART_ERR_ARGS);
    cfg.pre_tx_quiet_max_ms = BUS_UART_T35_MS; /* below the quantized wait */
    CHECK(bus_uart_init(&b, &ops, &cfg) == BUS_UART_ERR_ARGS);
    CHECK_BYTES_EQ(&b, &sentinel, sizeof(b));

    cfg = bus_uart_config_default();
    cfg.owner_id = OWNER;
    CHECK(bus_uart_init(&b, &ops, &cfg) == BUS_UART_OK);
    CHECK(all_de_low(&f)); /* init commands the idle bus state */
    /* uninitialized adapter rejects everything */
    {
        bus_uart_t zero;
        uint8_t frame[16];
        size_t olen = SIZE_MAX;
        memset(&zero, 0, sizeof(zero));
        CHECK(bus_uart_transact(&zero, OWNER, BUS_UART_CHAN_J9, V_LIGHT1,
                                8u, frame, sizeof(frame), &olen) ==
              BUS_UART_ERR_ARGS);
        CHECK(bus_uart_quarantine_clear(&zero, BUS_UART_CHAN_J9) ==
              BUS_UART_ERR_ARGS);
    }
}

static void test_request_validation(void)
{
    bus_uart_t b;
    fake_t f;
    uint8_t frame[16];
    uint8_t bad[8];
    size_t olen;
    unsigned i;

    setup(&b, &f, 0u);
    memset(frame, SENT, sizeof(frame));
    olen = SIZE_MAX;
    fake_begin(&f);

    /* NULL / channel / owner / capacity */
    CHECK(bus_uart_transact(NULL, OWNER, 2u, V_LIGHT1, 8u, frame,
                            sizeof(frame), &olen) == BUS_UART_ERR_NULL);
    CHECK(bus_uart_transact(&b, OWNER, 2u, NULL, 8u, frame,
                            sizeof(frame), &olen) == BUS_UART_ERR_NULL);
    CHECK(bus_uart_transact(&b, OWNER, 0u, V_LIGHT1, 8u, frame,
                            sizeof(frame), &olen) == BUS_UART_ERR_ARGS);
    CHECK(bus_uart_transact(&b, OWNER, 4u, V_LIGHT1, 8u, frame,
                            sizeof(frame), &olen) == BUS_UART_ERR_ARGS);
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J7, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_ERR_J7);
    CHECK(bus_uart_transact(&b, OWNER + 1u, 2u, V_LIGHT1, 8u, frame,
                            sizeof(frame), &olen) == BUS_UART_ERR_OWNER);
    b.busy = true; /* reentrancy guard */
    CHECK(bus_uart_transact(&b, OWNER, 2u, V_LIGHT1, 8u, frame,
                            sizeof(frame), &olen) == BUS_UART_ERR_OWNER);
    b.busy = false;
    CHECK(bus_uart_transact(&b, OWNER, 2u, V_LIGHT1, 7u, frame,
                            sizeof(frame), &olen) == BUS_UART_ERR_ARGS);
    CHECK(bus_uart_transact(&b, OWNER, 2u, V_LIGHT1, 8u, frame, 4u,
                            &olen) == BUS_UART_ERR_ARGS);

    /* non-read-only function */
    memcpy(bad, V_LIGHT1, 8u);
    bad[1] = 0x06u;
    CHECK(bus_uart_transact(&b, OWNER, 2u, bad, 8u, frame, sizeof(frame),
                            &olen) == BUS_UART_ERR_ARGS);
    /* FC03 counts outside M1 sizes */
    memcpy(bad, V_LIGHT1, 8u);
    bad[5] = 0u;
    CHECK(bus_uart_transact(&b, OWNER, 2u, bad, 8u, frame, sizeof(frame),
                            &olen) == BUS_UART_ERR_ARGS);
    memcpy(bad, V_LIGHT1, 8u);
    bad[5] = 3u;
    CHECK(bus_uart_transact(&b, OWNER, 2u, bad, 8u, frame, sizeof(frame),
                            &olen) == BUS_UART_ERR_ARGS);
    /* FC42 wrong register / count */
    memcpy(bad, V_MT_RANGE, 8u);
    bad[3] = 0x46u;
    CHECK(bus_uart_transact(&b, OWNER, 2u, bad, 8u, frame, sizeof(frame),
                            &olen) == BUS_UART_ERR_ARGS);
    memcpy(bad, V_MT_RANGE, 8u);
    bad[5] = 2u;
    CHECK(bus_uart_transact(&b, OWNER, 2u, bad, 8u, frame, sizeof(frame),
                            &olen) == BUS_UART_ERR_ARGS);
    /* address bounds */
    memcpy(bad, V_LIGHT1, 8u);
    bad[0] = 0u;
    CHECK(bus_uart_transact(&b, OWNER, 2u, bad, 8u, frame, sizeof(frame),
                            &olen) == BUS_UART_ERR_ARGS);
    memcpy(bad, V_LIGHT1, 8u);
    bad[0] = 248u;
    CHECK(bus_uart_transact(&b, OWNER, 2u, bad, 8u, frame, sizeof(frame),
                            &olen) == BUS_UART_ERR_ARGS);
    /* CRC corruption */
    memcpy(bad, V_LIGHT1, 8u);
    bad[7] ^= 0xFFu;
    CHECK(bus_uart_transact(&b, OWNER, 2u, bad, 8u, frame, sizeof(frame),
                            &olen) == BUS_UART_ERR_ARGS);

    /* No rejected call touched the bus or the outputs. */
    CHECK(f.route == 0 && f.tx_len == 0u && f.read_calls == 0);
    CHECK(all_de_low(&f));
    for (i = 0u; i < sizeof(frame); i++) {
        CHECK(frame[i] == SENT);
    }
    CHECK(olen == SIZE_MAX);
}

/* ---------------- happy paths and DE discipline ---------------- */

static void test_happy_fc03(void)
{
    bus_uart_t b;
    fake_t f;
    uint8_t frame[16];
    size_t olen = SIZE_MAX;
    bus_uart_chan_stats_t st;

    setup(&b, &f, 0u);
    fake_begin(&f);
    add_seg(&f, 5u, R_LIGHT1, sizeof(R_LIGHT1));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    CHECK_BYTES_EQ(frame, R_LIGHT1, 7u);
    CHECK(f.route == BUS_UART_CHAN_J9);
    CHECK_BYTES_EQ(f.tx, V_LIGHT1, 8u);
    CHECK(all_de_low(&f));
    CHECK(f.route_with_de_high == 0);
    CHECK(f.flush_calls == 1 && f.flush_before_high == true);
    CHECK(f.flush_after_fall == 0);
    CHECK(f.de_at_first_read == 0u); /* RX started only after DE low */
    CHECK(bus_uart_stats(&b, BUS_UART_CHAN_J9, &st) == BUS_UART_OK);
    CHECK(st.tx_ok == 1u);
}

static void test_immediate_reply(void)
{
    bus_uart_t b;
    fake_t f;
    uint8_t frame[16];
    size_t olen = SIZE_MAX;

    setup(&b, &f, 0u);
    fake_begin(&f);
    add_seg(&f, 0u, R_LIGHT1, sizeof(R_LIGHT1)); /* reply at DE low + 0 ms */
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    CHECK_BYTES_EQ(frame, R_LIGHT1, 7u);
    CHECK(f.de_fell == true);
    CHECK(f.flush_after_fall == 0); /* never flush away the fast reply */
    CHECK(f.flush_calls == 1);
    CHECK(f.de_at_first_read == 0u);
    CHECK(all_de_low(&f));
}

/* ---------------- complete-frame deadline ---------------- */

/* Fake timing: route +1, pre-TX quiet +4, write +9, drain +2 -> DE fall at
 * t0+16; the absolute deadline is EXACTLY DE fall + 300 (design 300 ms from
 * confirmed TX completion, no added allowance). Trailing wait is separate. */

static void test_complete_deadline(void)
{
    bus_uart_t b;
    fake_t f;
    uint8_t frame[16];
    size_t olen;

    setup(&b, &f, 0u);

    /* Last byte exactly at the deadline: OK (observed equality is valid);
     * the trailing window adds time but is NOT frame receive time. */
    fake_begin(&f);
    add_seg(&f, 300u, R_LIGHT1, sizeof(R_LIGHT1));
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    CHECK(f.t == f.de_fall_ms + 300u + 5u);

    /* One millisecond past the deadline: timeout + quarantine, stopped at
     * the absolute deadline, outputs untouched. */
    fake_begin(&f);
    add_seg(&f, 301u, R_LIGHT1, sizeof(R_LIGHT1));
    memset(frame, SENT, sizeof(frame));
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_RX_TIMEOUT);
    CHECK(olen == SIZE_MAX && frame[0] == SENT);
    CHECK(f.t == f.de_fall_ms + 300u);
    CHECK(all_de_low(&f));
    CHECK(bus_uart_quarantine_clear(&b, BUS_UART_CHAN_J9) == BUS_UART_OK);

    /* Early FIRST byte, last byte at the deadline: still OK (deadline is
     * from TX completion, not from first receive). */
    fake_begin(&f);
    add_seg(&f, 1u, R_LIGHT1, 2u);
    add_seg(&f, 300u, R_LIGHT1 + 2, 5u);
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    CHECK_BYTES_EQ(frame, R_LIGHT1, 7u);

    /* Early first byte, last byte 1 ms late: timeout despite early bytes. */
    fake_begin(&f);
    add_seg(&f, 1u, R_LIGHT1, 2u);
    add_seg(&f, 301u, R_LIGHT1 + 2, 5u);
    memset(frame, SENT, sizeof(frame));
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_RX_TIMEOUT);
    CHECK(olen == SIZE_MAX && frame[0] == SENT);
    CHECK(all_de_low(&f));
}

/* Driver/task wake overshoot: bytes delivered but OBSERVED after the
 * absolute deadline must be rejected, with untouched outputs and
 * quarantine; observed equality without overshoot stays valid. */
static void test_deadline_overshoot(void)
{
    bus_uart_t b;
    fake_t f;
    uint8_t frame[16];
    size_t olen;
    bool hard;
    bool active;
    uint64_t until;

    setup(&b, &f, 1000u);

    /* Complete frame at the deadline, read returns 1 ms late. */
    fake_begin(&f);
    f.read_overshoot_ms = 1u;
    add_seg(&f, 300u, R_LIGHT1, sizeof(R_LIGHT1));
    memset(frame, SENT, sizeof(frame));
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_RX_TIMEOUT);
    CHECK(olen == SIZE_MAX && frame[0] == SENT && frame[15] == SENT);
    CHECK(all_de_low(&f));
    CHECK(f.t == f.de_fall_ms + 300u + 1u);
    CHECK(bus_uart_quarantine_info(&b, BUS_UART_CHAN_J9, f.t, &hard,
                                   &active, &until) == BUS_UART_OK);
    CHECK(active == true && hard == false && until == f.t + 1000u);
    CHECK(bus_uart_quarantine_clear(&b, BUS_UART_CHAN_J9) == BUS_UART_OK);

    /* Partial delivery: early bytes accepted, late remainder rejected. */
    fake_begin(&f);
    f.read_overshoot_ms = 1u;
    add_seg(&f, 1u, R_LIGHT1, 2u);
    add_seg(&f, 300u, R_LIGHT1 + 2, 5u);
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_RX_TIMEOUT);
    CHECK(olen == SIZE_MAX && frame[0] == SENT);
    CHECK(bus_uart_quarantine_clear(&b, BUS_UART_CHAN_J9) == BUS_UART_OK);

    /* Equality without overshoot remains valid. */
    fake_begin(&f);
    add_seg(&f, 300u, R_LIGHT1, sizeof(R_LIGHT1));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    CHECK_BYTES_EQ(frame, R_LIGHT1, 7u);
}

/* ---------------- pre-TX t3.5 quiet ---------------- */

static void test_pre_tx_quiet(void)
{
    bus_uart_t b;
    fake_t f;
    uint8_t frame[16];
    size_t olen;
    bool hard;
    bool active;
    uint64_t until;
    bus_uart_chan_stats_t st;
    unsigned i;
    static const uint8_t junk[64] = { 0 };

    setup(&b, &f, 0u);

    /* Quiet bus: DE rises only after route setup + a full t3.5 window. */
    fake_begin(&f);
    add_seg(&f, 5u, R_LIGHT1, sizeof(R_LIGHT1));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    CHECK(f.de_rise_ms >= f.route_ms + 1u + BUS_UART_T35_WAIT_MS);
    CHECK(f.flush_before_high == true && f.flush_after_fall == 0);
    CHECK(f.route_with_de_high == 0);

    /* Stale traffic during the quiet window is drained and RESTARTS the
     * silence; DE rises >= last stale byte + t3.5; the reply stays clean
     * and an immediate post-DE-low reply still survives. */
    fake_begin(&f);
    f.pstale[0].at = 2u;
    f.pstale[0].p = junk;
    f.pstale[0].n = 3u;
    f.pstale[1].at = 6u;
    f.pstale[1].p = junk;
    f.pstale[1].n = 2u;
    f.npstale = 2u;
    add_seg(&f, 0u, R_LIGHT1, sizeof(R_LIGHT1)); /* immediate reply */
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    CHECK_BYTES_EQ(frame, R_LIGHT1, 7u);
    CHECK(f.de_rise_ms >= f.route_ms + 6u + BUS_UART_T35_WAIT_MS);
    CHECK(f.flush_after_fall == 0);

    /* Continuous stale traffic beyond the bound: fail closed, NO TX, no DE
     * rise, hard quarantine (late bound 0) until operator recovery. */
    fake_begin(&f);
    for (i = 0u; i < 60u; i++) {
        f.pstale[i].at = (uint64_t)i + 1u;
        f.pstale[i].p = &junk[i];
        f.pstale[i].n = 1u;
    }
    f.npstale = 60u;
    memset(frame, SENT, sizeof(frame));
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_QUARANTINE);
    CHECK(olen == SIZE_MAX && frame[0] == SENT);
    CHECK(f.tx_len == 0u && f.de_rise_ms == 0u && f.de_fell == false);
    CHECK(all_de_low(&f));
    CHECK(bus_uart_quarantine_info(&b, BUS_UART_CHAN_J9, f.t, &hard,
                                   &active, &until) == BUS_UART_OK);
    CHECK(hard == true && active == true);
    CHECK(bus_uart_stats(&b, BUS_UART_CHAN_J9, &st) == BUS_UART_OK);
    CHECK(st.quiet_fail == 1u && st.quarantines_set == 1u);
    /* Time alone never reopens a hard quarantine. */
    f.t += 100000u;
    fake_begin(&f);
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_QUARANTINE);
    CHECK(f.tx_len == 0u);
    /* The other channel proceeds; operator clear reopens J9. */
    fake_begin(&f);
    add_seg(&f, 5u, R_CO2, sizeof(R_CO2));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J11, V_CO2, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    CHECK(bus_uart_quarantine_clear(&b, BUS_UART_CHAN_J9) == BUS_UART_OK);
    fake_begin(&f);
    add_seg(&f, 5u, R_LIGHT1, sizeof(R_LIGHT1));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);

    /* Timed variant: with a late bound the quiet failure auto-reopens. */
    setup(&b, &f, 1000u);
    fake_begin(&f);
    for (i = 0u; i < 60u; i++) {
        f.pstale[i].at = (uint64_t)i + 1u;
        f.pstale[i].p = &junk[i];
        f.pstale[i].n = 1u;
    }
    f.npstale = 60u;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_QUARANTINE);
    CHECK(bus_uart_quarantine_info(&b, BUS_UART_CHAN_J9, f.t, &hard,
                                   &active, &until) == BUS_UART_OK);
    CHECK(hard == false && active == true && until == f.t + 1000u);
    f.t = until;
    fake_begin(&f);
    add_seg(&f, 5u, R_LIGHT1, sizeof(R_LIGHT1));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
}

/* ---------------- DE release on timeout / IO errors ---------------- */

static void test_de_release_errors(void)
{
    bus_uart_t b;
    fake_t f;
    uint8_t frame[16];
    size_t olen;

    setup(&b, &f, 1000u);

    /* No reply at all: RX timeout, DE released, quarantine set. */
    fake_begin(&f);
    memset(frame, SENT, sizeof(frame));
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_RX_TIMEOUT);
    CHECK(all_de_low(&f) && olen == SIZE_MAX && frame[0] == SENT);
    CHECK(bus_uart_quarantine_clear(&b, BUS_UART_CHAN_J9) == BUS_UART_OK);

    /* Write IO error. */
    fake_begin(&f);
    f.fail_write = true;
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_TX_IO);
    CHECK(all_de_low(&f) && olen == SIZE_MAX);
    f.fail_write = false;

    /* Partial write. */
    fake_begin(&f);
    f.partial_write = true;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_TX_IO);
    CHECK(all_de_low(&f));
    f.partial_write = false;

    /* TX drain timeout: DE was high and must be released. */
    fake_begin(&f);
    f.fail_tx_done = true;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_TX_TIMEOUT);
    CHECK(all_de_low(&f) && f.de_fell == true);
    f.fail_tx_done = false;

    /* Read IO error mid-RX. */
    fake_begin(&f);
    f.fail_read = true;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_ERR_IO);
    CHECK(all_de_low(&f));
    f.fail_read = false;

    /* Flush error before DE high. */
    fake_begin(&f);
    f.fail_flush = true;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_ERR_IO);
    CHECK(all_de_low(&f) && f.de_fell == false);
    f.fail_flush = false;

    /* Route error. */
    fake_begin(&f);
    f.fail_route = true;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_ERR_IO);
    CHECK(all_de_low(&f));
    f.fail_route = false;

    /* DE driver error. */
    fake_begin(&f);
    f.fail_de = true;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_ERR_IO);
    f.fail_de = false;
    CHECK(olen == SIZE_MAX && frame[0] == SENT);
}

/* ---------------- quarantine ---------------- */

static void test_quarantine_timed(void)
{
    bus_uart_t b;
    fake_t f;
    uint8_t frame[16];
    size_t olen;
    bool hard;
    bool active;
    uint64_t until;
    uint64_t t_timeout;

    setup(&b, &f, 1000u);
    fake_begin(&f);
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_RX_TIMEOUT);
    t_timeout = f.t;
    CHECK(bus_uart_quarantine_info(&b, BUS_UART_CHAN_J9, f.t, &hard,
                                   &active, &until) == BUS_UART_OK);
    CHECK(hard == false && active == true && until == t_timeout + 1000u);

    /* Same channel fails closed with NO bus action. */
    fake_begin(&f);
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_QUARANTINE);
    CHECK(f.route == 0 && f.tx_len == 0u && f.read_calls == 0);

    /* The OTHER channel proceeds unaffected (same station address 1). */
    fake_begin(&f);
    add_seg(&f, 5u, R_CO2, sizeof(R_CO2));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J11, V_CO2, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    CHECK_BYTES_EQ(frame, R_CO2, 7u);
    CHECK(f.route == BUS_UART_CHAN_J11);

    /* After the assumed late bound elapses the channel auto-reopens. */
    f.t = until;
    fake_begin(&f);
    add_seg(&f, 5u, R_LIGHT1, sizeof(R_LIGHT1));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    CHECK(bus_uart_quarantine_info(&b, BUS_UART_CHAN_J9, f.t, &hard,
                                   &active, &until) == BUS_UART_OK);
    CHECK(active == false);
}

static void test_quarantine_hard(void)
{
    bus_uart_t b;
    fake_t f;
    uint8_t frame[16];
    size_t olen = SIZE_MAX;
    bool hard;
    bool active;
    uint64_t until;

    setup(&b, &f, 0u); /* no safe late bound: fail closed */
    fake_begin(&f);
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_RX_TIMEOUT);
    CHECK(bus_uart_quarantine_info(&b, BUS_UART_CHAN_J9, f.t, &hard,
                                   &active, &until) == BUS_UART_OK);
    CHECK(hard == true && active == true);
    f.t += 1000000u; /* time alone can never reopen a hard quarantine */
    fake_begin(&f);
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_QUARANTINE);
    CHECK(f.route == 0 && f.tx_len == 0u);
    /* Explicit operator/maintenance recovery. */
    CHECK(bus_uart_quarantine_clear(&b, BUS_UART_CHAN_J9) == BUS_UART_OK);
    CHECK(bus_uart_quarantine_info(&b, BUS_UART_CHAN_J9, f.t, &hard,
                                   &active, &until) == BUS_UART_OK);
    CHECK(hard == false && active == false);
    fake_begin(&f);
    add_seg(&f, 5u, R_LIGHT1, sizeof(R_LIGHT1));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    /* clear validation */
    CHECK(bus_uart_quarantine_clear(NULL, 2u) == BUS_UART_ERR_NULL);
    CHECK(bus_uart_quarantine_clear(&b, 0u) == BUS_UART_ERR_ARGS);
    CHECK(bus_uart_quarantine_clear(&b, 4u) == BUS_UART_ERR_ARGS);
    CHECK(bus_uart_quarantine_info(&b, 2u, 0u, NULL, &active, &until) ==
          BUS_UART_ERR_NULL);
    CHECK(bus_uart_quarantine_info(&b, 9u, 0u, &hard, &active, &until) ==
          BUS_UART_ERR_ARGS);
}

/* ---------------- same address, two channels ---------------- */

static void test_two_channels_same_addr(void)
{
    bus_uart_t b;
    fake_t f;
    uint8_t frame[16];
    size_t olen;

    setup(&b, &f, 0u);
    /* addr 1 on J9 (light) and addr 1 on J11 (CO2): independent replies. */
    fake_begin(&f);
    add_seg(&f, 5u, R_LIGHT1, sizeof(R_LIGHT1));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u && frame[3] == 0x04u && frame[4] == 0xD2u);
    CHECK(f.route == BUS_UART_CHAN_J9 && f.route_with_de_high == 0);

    fake_begin(&f);
    add_seg(&f, 5u, R_CO2, sizeof(R_CO2));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J11, V_CO2, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u && frame[3] == 0x01u && frame[4] == 0x5Eu);
    CHECK(f.route == BUS_UART_CHAN_J11 && f.route_with_de_high == 0);

    fake_begin(&f);
    add_seg(&f, 5u, R_LIGHT1, sizeof(R_LIGHT1));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(f.route == BUS_UART_CHAN_J9);
    CHECK(all_de_low(&f));
    CHECK(f.flush_after_fall == 0);
}

/* ---------------- stale state, framing, malformed, overflow ------------ */

static void test_stale_and_framing(void)
{
    bus_uart_t b;
    fake_t f;
    uint8_t frame[16];
    uint8_t bad[9];
    size_t olen;

    setup(&b, &f, 1000u);

    /* Stale RX garbage is flushed BEFORE DE high; the reply survives. */
    fake_begin(&f);
    memset(f.stale, 0xFFu, 5u);
    f.stale_len = 5u;
    add_seg(&f, 5u, R_LIGHT1, sizeof(R_LIGHT1));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    CHECK_BYTES_EQ(frame, R_LIGHT1, 7u);
    CHECK(f.flush_calls == 1 && f.flush_before_high == true);
    CHECK(f.flush_after_fall == 0);

    /* Trailing extra byte inside the quiet window: framing error. */
    fake_begin(&f);
    add_seg(&f, 5u, R_LIGHT1, sizeof(R_LIGHT1));
    add_seg(&f, 6u, R_CO2, 1u);
    memset(frame, SENT, sizeof(frame));
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_FRAMING);
    CHECK(olen == SIZE_MAX && frame[0] == SENT && all_de_low(&f));

    /* Extra byte delivered together with the frame: framing error. */
    fake_begin(&f);
    memcpy(bad, R_LIGHT1, 7u);
    bad[7] = 0x00u;
    add_seg(&f, 5u, bad, 8u);
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_FRAMING);
    CHECK(olen == SIZE_MAX);

    /* Short reply then silence: complete-frame timeout + quarantine. */
    fake_begin(&f);
    add_seg(&f, 5u, R_LIGHT1, 3u);
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_RX_TIMEOUT);
    CHECK(olen == SIZE_MAX && all_de_low(&f));
    CHECK(bus_uart_quarantine_clear(&b, BUS_UART_CHAN_J9) == BUS_UART_OK);

    /* Corrupt CRC. */
    fake_begin(&f);
    memcpy(bad, R_LIGHT1, 7u);
    bad[6] ^= 0xFFu;
    add_seg(&f, 5u, bad, 7u);
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_FRAME);
    CHECK(olen == SIZE_MAX && frame[0] == SENT);

    /* Wrong address / function / byteCount. */
    fake_begin(&f);
    memcpy(bad, R_LIGHT1, 7u);
    bad[0] = 0x02u;
    add_seg(&f, 5u, bad, 7u);
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_FRAME);
    fake_begin(&f);
    memcpy(bad, R_LIGHT1, 7u);
    bad[1] = 0x04u;
    add_seg(&f, 5u, bad, 7u);
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_FRAME);
    fake_begin(&f);
    memcpy(bad, R_LIGHT1, 7u);
    bad[2] = 0x03u;
    add_seg(&f, 5u, bad, 7u);
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_FRAME);
    CHECK(olen == SIZE_MAX);

    /* Caller buffer overflow: internal frame complete but cap too small. */
    fake_begin(&f);
    add_seg(&f, 5u, R_LIGHT1, sizeof(R_LIGHT1));
    memset(frame, SENT, sizeof(frame));
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, 6u, &olen) == BUS_UART_ERR_RX_OVERFLOW);
    CHECK(olen == SIZE_MAX && frame[0] == SENT && all_de_low(&f));

    /* Valid exception frame passes through raw. */
    fake_begin(&f);
    add_seg(&f, 5u, R_EXC, sizeof(R_EXC));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 5u);
    CHECK_BYTES_EQ(frame, R_EXC, 5u);

    /* FC42 parameter read happy path. */
    fake_begin(&f);
    add_seg(&f, 5u, R_MT_RANGE30, sizeof(R_MT_RANGE30));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_MT_RANGE, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 8u);
    CHECK_BYTES_EQ(frame, R_MT_RANGE30, 8u);

    /* Two-register FC03 (tastek) happy path. */
    fake_begin(&f);
    add_seg(&f, 5u, R_TASTEK, sizeof(R_TASTEK));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J11, V_TASTEK, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 9u);
    CHECK_BYTES_EQ(frame, R_TASTEK, 9u);
}

/* ---------------- quiet quantization / limit ordering ---------------- */

/* True-time tracking around the floor(ms) fake clock, mirroring the
 * independent review probe: the quiet window can start at a fractional
 * millisecond offset, and a task wake can overshoot the read return. */
static uint64_t s_q_true_us;
static uint64_t s_q_start_us;
static uint64_t s_q_rise_us;
static unsigned s_q_mode; /* 0 fractional start, 1 wake overshoot, 2 exact */

static uint64_t q_clk(void *ctx)
{
    fake_t *f = (fake_t *)ctx;
    if (f->t * 1000u > s_q_true_us) {
        s_q_true_us = f->t * 1000u;
    }
    return f->t;
}

static int q_read(void *ctx, uint8_t *buf, size_t cap, uint32_t wait_ms,
                  size_t *len)
{
    fake_t *f = (fake_t *)ctx;
    int r = f_read(ctx, buf, cap, wait_ms, len);
    if (!f->de_fell && s_q_start_us == 0u) {
        s_q_start_us = (f->t - wait_ms) * 1000u +
                       (s_q_mode == 0u ? 999u : 0u);
        if (s_q_mode == 1u) {
            f->t++; /* wake overshoot after the no-traffic read */
        }
        s_q_true_us = f->t * 1000u;
    }
    return r;
}

static int q_de(void *ctx, uint8_t channel, bool level)
{
    if (level) {
        s_q_rise_us = s_q_true_us;
    }
    return f_de(ctx, channel, level);
}

static void q_reset(fake_t *f, unsigned mode)
{
    fake_begin(f);
    s_q_true_us = 0u;
    s_q_start_us = 0u;
    s_q_rise_us = 0u;
    s_q_mode = mode;
}

static void test_quiet_quantization(void)
{
    bus_uart_t b;
    fake_t f;
    uint8_t frame[16];
    size_t olen;
    uint64_t gap;

    /* Fractional true start (+0.999 ms): the observed 5 ms quiet window
     * must still guarantee >= 3646 us of TRUE silence before DE rise. */
    setup(&b, &f, 0u);
    q_reset(&f, 0u);
    b.ops.now_ms = q_clk;
    b.ops.read = q_read;
    b.ops.de_write = q_de;
    add_seg(&f, 0u, R_LIGHT1, sizeof(R_LIGHT1));
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    gap = s_q_rise_us - s_q_start_us;
    CHECK(gap >= 3646u);
    CHECK(gap == 4001u); /* 5 ms observed - 0.999 ms fractional offset */

    /* Limit at the protocol minimum (4 ms) with a wake overshoot: the
     * no-traffic success lands AFTER the limit -> fail closed BEFORE DE,
     * no TX, hard quarantine (late bound 0). */
    setup(&b, &f, 0u);
    q_reset(&f, 1u);
    b.cfg.pre_tx_quiet_max_ms = BUS_UART_T35_MS;
    b.ops.now_ms = q_clk;
    b.ops.read = q_read;
    b.ops.de_write = q_de;
    add_seg(&f, 0u, R_LIGHT1, sizeof(R_LIGHT1));
    memset(frame, SENT, sizeof(frame));
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_QUARANTINE);
    CHECK(f.tx_len == 0u && s_q_rise_us == 0u);
    CHECK(olen == SIZE_MAX && frame[0] == SENT && all_de_low(&f));
    CHECK(b.quarantine_hard[BUS_UART_CHAN_J9 - 1u] == true);

    /* No-traffic quiet success at PRECISELY the limit is accepted. */
    setup(&b, &f, 0u);
    q_reset(&f, 2u);
    b.cfg.pre_tx_quiet_max_ms = BUS_UART_T35_WAIT_MS;
    b.ops.now_ms = q_clk;
    b.ops.read = q_read;
    b.ops.de_write = q_de;
    add_seg(&f, 0u, R_LIGHT1, sizeof(R_LIGHT1));
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    gap = s_q_rise_us - s_q_start_us;
    CHECK(gap == 5000u);

    /* The same limit with a wake overshoot past it fails closed. */
    setup(&b, &f, 0u);
    q_reset(&f, 1u);
    b.cfg.pre_tx_quiet_max_ms = BUS_UART_T35_WAIT_MS;
    b.ops.now_ms = q_clk;
    b.ops.read = q_read;
    b.ops.de_write = q_de;
    add_seg(&f, 0u, R_LIGHT1, sizeof(R_LIGHT1));
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_QUARANTINE);
    CHECK(f.tx_len == 0u && s_q_rise_us == 0u && olen == SIZE_MAX);
}

/* ---------------- IDF-model raw read + actual bounded wrapper ---------- */

/* Models the pinned ESP-IDF 6.1 uart_read_bytes on its RINGBUF_TYPE_BYTEBUF
 * RX ring: xRingbufferReceiveUpTo delivers up to the requested length and
 * prvGetItemByteBuf advances the read pointer ONLY by that amount
 * (vRingbufferReturnItem frees up to it), so UNREQUESTED BYTES ARE
 * PRESERVED. uart_read_bytes loops until the requested length, RENEWING
 * the full ticks_to_wait on every ring receive while short of length (up
 * to len renewals). Items arrive relative to DE fall. */
typedef struct {
    uint64_t t;
    uint8_t de[4];
    int route;
    uint64_t route_ms;
    uint64_t de_rise_ms;
    uint64_t de_fall_ms;
    bool de_fell;
    struct {
        uint64_t at;
        const uint8_t *p;
        size_t n;
    } item[8];
    size_t nitem;
    size_t item_done;
    size_t item_off;         /* consumed prefix of the current item */
    uint8_t tx[16];
    size_t tx_len;
    int flush_calls;
    int flush_after_fall;
    uint64_t write_ms;
    uint64_t shift_ms;
    uint64_t last_raw_elapsed;
} idf_fake_t;

static int idf_raw(void *ctx, uint8_t *buf, size_t len, uint32_t timeout_ms)
{
    idf_fake_t *f = (idf_fake_t *)ctx;
    size_t got = 0u;
    uint64_t start = f->t;

    for (;;) {
        /* BYTEBUF receive: take up to len-got available bytes, preserving
         * any unrequested remainder of the current item. */
        while (got < len && f->item_done < f->nitem) {
            uint64_t at = f->de_fell
                              ? f->de_fall_ms + f->item[f->item_done].at
                              : UINT64_MAX;
            size_t avail;
            size_t take;
            size_t i;
            if (at > f->t) {
                break;
            }
            avail = f->item[f->item_done].n - f->item_off;
            take = avail < len - got ? avail : len - got;
            for (i = 0u; i < take; i++) {
                buf[got + i] = f->item[f->item_done].p[f->item_off + i];
            }
            got += take;
            f->item_off += take;
            if (f->item_off == f->item[f->item_done].n) {
                f->item_done++;
                f->item_off = 0u;
            }
        }
        if (got == len) {
            break;
        }
        if (timeout_ms == 0u) {
            break; /* nonblocking */
        }
        {
            uint64_t next = UINT64_MAX;
            if (f->de_fell && f->item_done < f->nitem) {
                next = f->de_fall_ms + f->item[f->item_done].at;
            }
            if (next <= f->t + timeout_ms) {
                f->t = next; /* bytes arrive; next receive RENEWS the wait */
                continue;
            }
            f->t += timeout_ms;
            break;
        }
    }
    f->last_raw_elapsed = f->t - start;
    return (int)got;
}

static int idf_op_write(void *ctx, const uint8_t *data, size_t len)
{
    idf_fake_t *f = (idf_fake_t *)ctx;
    f->t += f->write_ms;
    memcpy(f->tx, data, len);
    f->tx_len = len;
    return (int)len;
}

static int idf_op_wait(void *ctx, uint32_t timeout_ms)
{
    idf_fake_t *f = (idf_fake_t *)ctx;
    (void)timeout_ms;
    f->t += f->shift_ms;
    return 0;
}

static int idf_op_read(void *ctx, uint8_t *buf, size_t cap,
                       uint32_t timeout_ms, size_t *out_len)
{
    /* The ACTUAL portable wrapper used by the ESP-IDF ops. */
    return bus_uart_bounded_read(idf_raw, ctx, buf, cap, timeout_ms, out_len);
}

static int idf_op_flush(void *ctx)
{
    idf_fake_t *f = (idf_fake_t *)ctx;
    f->flush_calls++;
    if (f->de_fell) {
        f->flush_after_fall++;
    }
    return 0;
}

static int idf_op_route(void *ctx, uint8_t channel)
{
    idf_fake_t *f = (idf_fake_t *)ctx;
    f->route = (int)channel;
    f->route_ms = f->t;
    f->t += 1u;
    return 0;
}

static int idf_op_de(void *ctx, uint8_t channel, bool level)
{
    idf_fake_t *f = (idf_fake_t *)ctx;
    if (level && f->de[channel] == 0u) {
        f->de_rise_ms = f->t;
    }
    if (!level && f->de[channel] != 0u) {
        f->de_fall_ms = f->t;
        f->de_fell = true;
    }
    f->de[channel] = level ? 1u : 0u;
    return 0;
}

static uint64_t idf_op_now(void *ctx)
{
    return ((idf_fake_t *)ctx)->t;
}

static void idf_setup(bus_uart_t *b, idf_fake_t *f)
{
    bus_uart_ops_t ops;
    bus_uart_config_t cfg = bus_uart_config_default();
    memset(f, 0, sizeof(*f));
    f->write_ms = 9u;
    f->shift_ms = 2u;
    cfg.owner_id = OWNER;
    ops.ctx = f;
    ops.write = idf_op_write;
    ops.wait_tx_done = idf_op_wait;
    ops.read = idf_op_read;
    ops.flush_input = idf_op_flush;
    ops.set_route = idf_op_route;
    ops.de_write = idf_op_de;
    ops.now_ms = idf_op_now;
    CHECK(bus_uart_init(b, &ops, &cfg) == BUS_UART_OK);
}

static void idf_item(idf_fake_t *f, uint64_t at, const uint8_t *p, size_t n)
{
    f->item[f->nitem].at = at;
    f->item[f->nitem].p = p;
    f->item[f->nitem].n = n;
    f->nitem++;
}

static void test_idf_bounded_read(void)
{
    bus_uart_t b;
    idf_fake_t f;
    uint8_t frame[16];
    uint8_t rawbuf[16];
    size_t olen = SIZE_MAX;
    size_t out_len = SIZE_MAX;
    int rn;
    unsigned i;

    idf_setup(&b, &f);

    /* Wrapper argument validation. */
    CHECK(bus_uart_bounded_read(NULL, &f, rawbuf, 16u, 10u, &out_len) == -1);
    CHECK(bus_uart_bounded_read(idf_raw, &f, NULL, 16u, 10u, &out_len) == -1);
    CHECK(bus_uart_bounded_read(idf_raw, &f, rawbuf, 0u, 10u, &out_len) == -1);
    CHECK(bus_uart_bounded_read(idf_raw, &f, rawbuf, 16u, 10u, NULL) == -1);
    CHECK(out_len == SIZE_MAX);

    /* HAZARD 1: an unwrapped IDF-style raw read requesting 16 bytes with a
     * 100 ms wait for a 7-byte item at +5 ms returns 7 but only after
     * 105 ms — the renewed ring wait blocks PAST the requested wait. */
    f.de_fell = true;
    f.de_fall_ms = f.t;
    idf_item(&f, 5u, R_LIGHT1, 7u);
    rn = idf_raw(&f, rawbuf, 16u, 100u);
    CHECK(rn == 7);
    CHECK(f.last_raw_elapsed == 105u);
    CHECK(f.last_raw_elapsed > 100u);
    /* BYTEBUF preservation: the 1-byte read of a buffered 7-byte frame
     * leaves the other 6 bytes available (no item-excess discard). */
    memset(&f, 0, sizeof(f));
    f.write_ms = 9u;
    f.shift_ms = 2u;
    f.de_fell = true;
    f.de_fall_ms = f.t;
    idf_item(&f, 0u, R_LIGHT1, 7u);
    rn = idf_raw(&f, rawbuf, 1u, 0u);
    CHECK(rn == 1 && rawbuf[0] == R_LIGHT1[0]);
    rn = idf_raw(&f, rawbuf, 16u, 0u);
    CHECK(rn == 6);
    CHECK_BYTES_EQ(rawbuf, R_LIGHT1 + 1, 6u);

    /* HAZARD 2: trickling whole items renew the 30 ms wait up to 85 ms. */
    memset(&f, 0, sizeof(f));
    f.write_ms = 9u;
    f.shift_ms = 2u;
    f.de_fell = true;
    f.de_fall_ms = f.t;
    idf_item(&f, 5u, R_LIGHT1, 2u);
    idf_item(&f, 30u, R_LIGHT1 + 2, 2u);
    idf_item(&f, 55u, R_LIGHT1 + 4, 3u);
    rn = idf_raw(&f, rawbuf, 16u, 30u);
    CHECK(rn == 7);
    CHECK(f.last_raw_elapsed == 85u);
    CHECK(f.last_raw_elapsed > 30u);

    /* HAZARD 3: byte-by-byte arrival renews the wait up to len times — a
     * 2 ms wait becomes 9 ms for 7 single-byte items (7 renewals). */
    memset(&f, 0, sizeof(f));
    f.write_ms = 9u;
    f.shift_ms = 2u;
    f.de_fell = true;
    f.de_fall_ms = f.t;
    f.t += 4u;
    for (i = 0u; i < 7u; i++) {
        idf_item(&f, 5u + i, &R_LIGHT1[i], 1u);
    }
    rn = idf_raw(&f, rawbuf, 16u, 2u);
    CHECK(rn == 7);
    CHECK(f.last_raw_elapsed == 9u);
    CHECK(f.last_raw_elapsed > 2u);

    /* FIX: immediate 7-byte frame — one blocking byte read + zero-tick
     * drain returns the whole frame at DE fall, then the trailing window. */
    idf_setup(&b, &f);
    idf_item(&f, 0u, R_LIGHT1, 7u);
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    CHECK_BYTES_EQ(frame, R_LIGHT1, 7u);
    CHECK(f.t == f.de_fall_ms + 5u); /* no read delay at all */
    CHECK(f.flush_after_fall == 0);
    CHECK(f.de_rise_ms >= f.route_ms + 1u + BUS_UART_T35_WAIT_MS);

    /* FIX: 7-byte frame at +5 ms returns at arrival + trailing only. */
    idf_setup(&b, &f);
    idf_item(&f, 5u, R_LIGHT1, 7u);
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    CHECK_BYTES_EQ(frame, R_LIGHT1, 7u);
    CHECK(f.t == f.de_fall_ms + 5u + 5u);
    CHECK(f.t - f.de_fall_ms < 300u);

    /* FIX: partial follow-up — 2 bytes now, 5 bytes at +20 ms; each
     * available part is consumed promptly and the frame completes at the
     * last part, not at the deadline. */
    idf_setup(&b, &f);
    idf_item(&f, 0u, R_LIGHT1, 2u);
    idf_item(&f, 20u, R_LIGHT1 + 2, 5u);
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    CHECK_BYTES_EQ(frame, R_LIGHT1, 7u);
    CHECK(f.t == f.de_fall_ms + 20u + 5u);

    /* FIX: trickling whole items stay within the deadline. */
    idf_setup(&b, &f);
    idf_item(&f, 5u, R_LIGHT1, 2u);
    idf_item(&f, 30u, R_LIGHT1 + 2, 2u);
    idf_item(&f, 55u, R_LIGHT1 + 4, 3u);
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    CHECK_BYTES_EQ(frame, R_LIGHT1, 7u);
    CHECK(f.t == f.de_fall_ms + 55u + 5u);
    CHECK(f.t - f.de_fall_ms < 300u);

    /* FIX: byte-by-byte trickle — one blocking byte read per availability,
     * zero-tick drains, complete at the last byte + trailing. */
    idf_setup(&b, &f);
    for (i = 0u; i < 7u; i++) {
        idf_item(&f, 1u + i, &R_LIGHT1[i], 1u);
    }
    olen = SIZE_MAX;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    CHECK(olen == 7u);
    CHECK_BYTES_EQ(frame, R_LIGHT1, 7u);
    CHECK(f.t == f.de_fall_ms + 7u + 5u);
}

/* ---------------- stats ---------------- */

static void test_stats(void)
{
    bus_uart_t b;
    fake_t f;
    uint8_t frame[16];
    uint8_t bad[8];
    size_t olen = SIZE_MAX;
    bus_uart_chan_stats_t st;

    setup(&b, &f, 1000u);
    fake_begin(&f);
    add_seg(&f, 5u, R_LIGHT1, sizeof(R_LIGHT1));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_OK);
    fake_begin(&f); /* timeout -> quarantine */
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_RX_TIMEOUT);
    fake_begin(&f);
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_QUARANTINE);
    CHECK(bus_uart_quarantine_clear(&b, BUS_UART_CHAN_J9) == BUS_UART_OK);
    fake_begin(&f);
    memcpy(bad, R_LIGHT1, 7u);
    bad[6] ^= 0xFFu;
    add_seg(&f, 5u, bad, 7u);
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_FRAME);
    fake_begin(&f);
    add_seg(&f, 5u, R_LIGHT1, sizeof(R_LIGHT1));
    add_seg(&f, 6u, R_CO2, 1u);
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_FRAMING);
    fake_begin(&f);
    add_seg(&f, 5u, R_LIGHT1, sizeof(R_LIGHT1));
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, 6u, &olen) == BUS_UART_ERR_RX_OVERFLOW);
    fake_begin(&f);
    f.fail_write = true;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_TX_IO);
    f.fail_write = false;
    fake_begin(&f);
    f.fail_tx_done = true;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) ==
          BUS_UART_ERR_TX_TIMEOUT);
    f.fail_tx_done = false;
    fake_begin(&f);
    f.fail_read = true;
    CHECK(bus_uart_transact(&b, OWNER, BUS_UART_CHAN_J9, V_LIGHT1, 8u,
                            frame, sizeof(frame), &olen) == BUS_UART_ERR_IO);
    f.fail_read = false;

    CHECK(bus_uart_stats(&b, BUS_UART_CHAN_J9, &st) == BUS_UART_OK);
    CHECK(st.tx_ok == 1u);
    CHECK(st.rx_timeout == 1u && st.quarantines_set == 1u);
    CHECK(st.quarantine_rejects == 1u);
    CHECK(st.frame_err == 1u && st.framing_err == 1u);
    CHECK(st.rx_overflow == 1u);
    CHECK(st.tx_io_err == 1u && st.tx_timeout == 1u && st.io_err == 1u);
    CHECK(st.quiet_fail == 0u);
    CHECK(bus_uart_stats(&b, BUS_UART_CHAN_J11, &st) == BUS_UART_OK);
    CHECK(st.tx_ok == 0u && st.rx_timeout == 0u); /* per-channel isolation */
    CHECK(bus_uart_stats(NULL, 2u, &st) == BUS_UART_ERR_NULL);
    CHECK(bus_uart_stats(&b, 2u, NULL) == BUS_UART_ERR_NULL);
    CHECK(bus_uart_stats(&b, 4u, &st) == BUS_UART_ERR_ARGS);
}

/* ---------------- builders (W2 API preserved) ---------------- */

static void test_builders(void)
{
    uint8_t out[8];
    size_t len = 0u;

    CHECK(bus_uart_build_fc03_req(out, sizeof(out), 1u, 0x000Au, 1u,
                                  &len) == MODBUS_OK);
    CHECK(len == 8u);
    CHECK_BYTES_EQ(out, V_LIGHT1, 8u);
    CHECK(bus_uart_build_fc03_req(out, sizeof(out), 1u, 0x0000u, 1u,
                                  &len) == MODBUS_OK);
    CHECK_BYTES_EQ(out, V_CO2, 8u);
    CHECK(bus_uart_build_fc03_req(out, sizeof(out), 2u, 0x0000u, 2u,
                                  &len) == MODBUS_OK);
    CHECK_BYTES_EQ(out, V_TASTEK, 8u);
    CHECK(bus_uart_build_fc03_req(out, sizeof(out), 4u, 0x0002u, 2u,
                                  &len) == MODBUS_OK);
    CHECK_BYTES_EQ(out, V_SOIL, 8u);
    CHECK(bus_uart_build_fc03_req(out, sizeof(out), 1u, 0u, 0u, &len) ==
          MODBUS_ERR_ARGS);
    CHECK(bus_uart_build_fc03_req(out, sizeof(out), 1u, 0u, 3u, &len) ==
          MODBUS_ERR_ARGS); /* M1 sizes only */
    CHECK(bus_uart_build_fc03_req(out, 7u, 1u, 0u, 1u, &len) ==
          MODBUS_ERR_ARGS);
    CHECK(bus_uart_build_mt42_req(out, sizeof(out), 1u, 0x0045u, &len) ==
          MODBUS_OK);
    CHECK_BYTES_EQ(out, V_MT_RANGE, 8u);
    CHECK(bus_uart_build_mt42_req(out, sizeof(out), 1u, 0x0044u, &len) ==
          MODBUS_OK);
    CHECK_BYTES_EQ(out, V_MT_CORR, 8u);
    CHECK(bus_uart_build_mt42_req(out, sizeof(out), 1u, 0x0046u, &len) ==
          MODBUS_ERR_ARGS);
}

/* ---------------- names and board pins ---------------- */

static void test_names_pins(void)
{
    CHECK(strcmp(bus_uart_status_str(BUS_UART_OK), "OK") == 0);
    CHECK(strcmp(bus_uart_status_str(BUS_UART_ERR_QUARANTINE),
                 "ERR_QUARANTINE") == 0);
    CHECK(strcmp(bus_uart_status_str(BUS_UART_ERR_RX_TIMEOUT),
                 "ERR_RX_TIMEOUT") == 0);
    CHECK(strcmp(bus_uart_status_str(BUS_UART_ERR_J7), "ERR_J7") == 0);
    CHECK(bus_uart_status_str((bus_uart_status_t)99) != NULL);
}

typedef char w3_uart_tx_ok[(BUS_UART_TX_GPIO == 4u) ? 1 : -1];
typedef char w3_uart_j7_ok[(BUS_UART_J7_RX_GPIO == 5u &&
                            BUS_UART_J7_DE_GPIO == 1u) ? 1 : -1];
typedef char w3_uart_j9_ok[(BUS_UART_J9_RX_GPIO == 6u &&
                            BUS_UART_J9_DE_GPIO == 3u) ? 1 : -1];
typedef char w3_uart_j11_ok[(BUS_UART_J11_RX_GPIO == 7u &&
                             BUS_UART_J11_DE_GPIO == 10u) ? 1 : -1];
typedef char w3_uart_uncert_ok[(BUS_UART_TX_CHAR_UNCERTAINTY_MS == 2u) ? 1 : -1];
typedef char w3_uart_t35_ok[(BUS_UART_T35_MS == 4u) ? 1 : -1];
typedef char w3_uart_t35q_ok[(BUS_UART_T35_QUANTUM_MS == 1u) ? 1 : -1];
typedef char w3_uart_t35w_ok[(BUS_UART_T35_WAIT_MS == 5u) ? 1 : -1];
typedef char w3_uart_quiet_ok[(BUS_UART_PRE_TX_QUIET_MAX_DEFAULT_MS == 50u) ? 1 : -1];
typedef char w3_uart_rxdef_ok[(BUS_UART_RX_TIMEOUT_DEFAULT_MS == 300u) ? 1 : -1];

int main(void)
{
    test_init_validation();
    test_request_validation();
    test_happy_fc03();
    test_immediate_reply();
    test_complete_deadline();
    test_deadline_overshoot();
    test_pre_tx_quiet();
    test_quiet_quantization();
    test_idf_bounded_read();
    test_de_release_errors();
    test_quarantine_timed();
    test_quarantine_hard();
    test_two_channels_same_addr();
    test_stale_and_framing();
    test_stats();
    test_builders();
    test_names_pins();

    printf("sizeof(bus_uart_t)=%zu bytes (caller-owned, no heap)\n",
           sizeof(bus_uart_t));
    printf("%d checks, %d failed\n", s_run, s_fail);
    if (s_fail == 0) {
        printf("BUS_UART HOST TESTS: PASS\n");
    }
    return s_fail == 0 ? 0 : 1;
}