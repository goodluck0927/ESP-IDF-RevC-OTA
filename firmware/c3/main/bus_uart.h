/*
 * bus_uart - ESP-IDF UART1 RS485 transport for the sole bus_task (design
 * 系统设计文档.md §4.2/§5.1/§9.2, docs/project-status.md). SCOPE: one
 * serialized read-only Modbus transaction on the shared UART1 — route
 * selection, DE control, bounded TX drain, bounded complete-frame RX with
 * a deadline counted from TX completion, frame validation via the accepted
 * W2 codec, and per-channel post-timeout quarantine. It is NOT the
 * scheduler, the admission logic, the tx queue or any business/MQTT code;
 * those stay in their own modules. No hidden retry, no dynamic
 * per-transaction allocation, no heap: all state is caller-owned.
 *
 * Board map (§4.2, RevC fixed pins, ESP32-C3): UART1 TX GPIO4 shared;
 * channel 1 = J7 (RX GPIO5, DE GPIO1), channel 2 = J9 (RX GPIO6, DE GPIO3),
 * channel 3 = J11 (RX GPIO7, DE GPIO10). J7 is EXCLUDED from M1 polling:
 * bus_uart_transact() rejects channel 1. bus_uart_board_sanity() checks the
 * fixed map (distinct pins, valid C3 GPIO range) at init.
 *
 * Ownership: exactly ONE serialized owner (the future bus_task). init
 * installs a nonzero owner token; every transaction must present it, and a
 * reentrant call while a transaction is in flight is rejected. The core
 * takes no locks and never waits on anything but the bounded driver ops.
 *
 * Transaction sequence (§4.2): ALL DE low -> route UART1 RX to the selected
 * channel -> flush stale input -> selected DE high -> uart_write_bytes of
 * the canonical 8-byte request -> uart_wait_tx_done (bounded) -> DE low
 * IMMEDIATELY -> bounded RX. DE is released on EVERY return/error path.
 * uart_flush_input() is used ONLY before DE high (stale-state isolation);
 * it is never a substitute for uart_wait_tx_done() and never called after
 * DE release, so an immediate slave reply after DE low is not discarded.
 * Manual DE is not mixed with RTS auto-DE.
 *
 * RX timing (§5.1): the complete-frame deadline (default 300 ms, caller
 * range 50..2000 ms) is EXACTLY rx_timeout_ms after the CONFIRMED TX
 * completion (uart_wait_tx_done), NOT from the first received byte. This is
 * the conservative direction: the driver cannot prove the exact
 * last-stop-bit instant, and the confirmed completion can only PRECEDE the
 * true one (stated uncertainty bound BUS_UART_TX_CHAR_UNCERTAINTY_MS = 2 ms,
 * one 9600-8N1 character ~1.042 ms), so the effective window from the true
 * last stop bit is at most that much SHORTER than the design 300 ms and
 * never longer — no tolerance is added, and bytes OBSERVED after the
 * absolute deadline are rejected (task wake overshoot included) with
 * timeout, untouched outputs and quarantine; a frame observed exactly AT
 * the deadline is valid. After the expected complete frame length is
 * reached, a separate bounded quiet/trailing window (trailing_wait_ms,
 * default 5 ms >= one 3.5-char silence ~3.646 ms) checks for extra bytes;
 * that trailing wait is NOT counted as frame receive time and does not
 * extend the frame deadline. Short/malformed replies, invalid framing,
 * overflow and IO errors are typed failures; the caller's frame output is
 * preserved untouched on every error.
 *
 * Pre-TX quiet (§4.2/§5.1): after the route switch and stale-input flush,
 * the adapter requires a bounded t3.5 inter-frame silence BEFORE driving
 * DE high. The protocol minimum is 3646 us at 9600
 * (modbus_t35_us(MODBUS_DEFAULT_BAUD)); because the caller clock is
 * whole-millisecond (floor of esp_timer_get_time()/1000) and a ms delta
 * can overcount true elapsed time by up to ~1 ms, the required quiet is
 * BUS_UART_T35_WAIT_MS = BUS_UART_T35_MS(4) + BUS_UART_T35_QUANTUM_MS(1)
 * = 5 ms, which guarantees TRUE silence > 4 ms >= 3646 us. Bytes seen
 * during the quiet window are stale traffic: they are drained, discarded
 * and RESTART the silence window. The total establishment wait is bounded
 * by pre_tx_quiet_max_ms (default 50 ms, must be >= BUS_UART_T35_WAIT_MS):
 * a no-traffic quiet success observed at PRECISELY the limit is accepted;
 * anything observed strictly AFTER the limit fails closed into the same
 * per-channel quarantine as an RX timeout (ERR_QUARANTINE, quiet_fail
 * counter) BEFORE DE is asserted — no TX, other channels unaffected,
 * operator recovery via bus_uart_quarantine_clear(). Reads are NEVER
 * discarded after DE release, so an immediate post-DE-low reply survives.
 * Note for admission: the pre-TX quiet (>= 5 ms observed, > 4 ms true) is
 * real line time and belongs in the caller's per-transaction occupation
 * estimate.
 *
 * Quarantine (§5.1 late-frame isolation): after an RX timeout (or a failed
 * pre-TX quiet establishment) the channel is quarantined. late_bound_ms is
 * a CONFIGURABLE CALLER-SUPPLIED ASSUMPTION about the latest possible late
 * response: with late_bound_ms > 0 the channel reopens automatically at
 * quarantine + late_bound_ms; with late_bound_ms == 0 no safe same-channel
 * reuse boundary can be established, so the channel FAILS CLOSED until an
 * explicit operator / maintenance recovery via
 * bus_uart_quarantine_clear(). Other channels proceed unaffected. Bytes
 * alone cannot attribute a late frame (see modbus_rtu.h); the bound is an
 * assumption, not a measurement.
 *
 * Requests: only the read-only W2-built shapes are accepted — FC03 with
 * M1 register counts 1..2, and FC42 private parameter reads of 0x0044
 * (correction) / 0x0045 (range) with count 1. bus_uart_build_* wrap the
 * accepted W2 builder API unchanged. Responses are returned as RAW complete
 * frames (valid exception frames included, distinguished by the caller via
 * the W2 parsers); validation reuses modbus_parse_* so a corrupt frame can
 * never yield valid-looking data.
 *
 * Portability: the transaction core is C17 over a caller-supplied
 * bus_uart_ops_t driver/clock table, so host tests exercise it with a fake
 * clock/driver. When compiled with ESP_PLATFORM the real ESP-IDF ops and
 * bus_uart_esp_board_setup() (UART1 9600 8N1, DE GPIOs output low, bounded
 * driver buffers) are provided. Board wiring assumptions stated for the
 * integrator: DE high disables the transceiver receiver (no TX echo), and
 * actual line-time/occupation numbers for admission must be measured on
 * the real bus — nothing here guarantees throughput.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_BUS_UART_H
#define FW_BUS_UART_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "modbus_rtu.h" /* accepted W2 codec: builders, parsers, constants */

#ifdef __cplusplus
extern "C" {
#endif

/* ---- RevC fixed board map (§4.2) ---- */

#define BUS_UART_TX_GPIO   4u  /* UART1 TX, shared by all three channels */
#define BUS_UART_J7_RX_GPIO 5u
#define BUS_UART_J7_DE_GPIO 1u
#define BUS_UART_J9_RX_GPIO 6u
#define BUS_UART_J9_DE_GPIO 3u
#define BUS_UART_J11_RX_GPIO 7u
#define BUS_UART_J11_DE_GPIO 10u

#define BUS_UART_CHAN_J7  1u  /* EXCLUDED from M1 polling */
#define BUS_UART_CHAN_J9  2u
#define BUS_UART_CHAN_J11 3u
#define BUS_UART_CHAN_MAX 3u

#define BUS_UART_GPIO_MAX 21u /* ESP32-C3 GPIO0..GPIO21 */

/* Stated uncertainty bound of the TX-completion proof: uart_wait_tx_done
 * confirms FIFO drain, but the exact last-stop-bit instant is unprovable
 * (one 9600-8N1 character ~1.042 ms; 2 ms covers it). This bound is for
 * DOCUMENTATION only: it is deliberately NOT added to the RX deadline —
 * the deadline is exactly rx_timeout_ms from the confirmed completion,
 * which is conservative (never accepts a late frame). */
#define BUS_UART_TX_CHAR_UNCERTAINTY_MS 2u

/* Pre-TX t3.5 silence: protocol minimum ceil(3.5 chars @ 9600 = 3646 us)
 * = 4 ms (§4.2/§5.1; modbus_t35_us(MODBUS_DEFAULT_BAUD) == 3646). */
#define BUS_UART_T35_MS 4u

/* Conservative quantum added to the protocol minimum: the caller clock is
 * floor(ms), so an observed ms delta can exceed true elapsed time by up to
 * ~1 ms (e.g. 3.001 ms true can read as a 4 ms delta). Requiring 5 ms
 * observed guarantees TRUE silence > 4 ms >= 3646 us. */
#define BUS_UART_T35_QUANTUM_MS 1u
#define BUS_UART_T35_WAIT_MS (BUS_UART_T35_MS + BUS_UART_T35_QUANTUM_MS)

/* Bounded total pre-TX quiet establishment wait (stale traffic restarts the
 * silence window inside this bound). Default 50 ms; must be >=
 * BUS_UART_T35_WAIT_MS or quiet can never be established. */
#define BUS_UART_PRE_TX_QUIET_MAX_DEFAULT_MS 50u

/* Internal bounded RX scratch: M1 responses are at most 9 bytes (FC03 with
 * 2 registers); 16 leaves headroom. No per-transaction allocation. */
#define BUS_UART_RX_MAX 16u

#define BUS_UART_RX_TIMEOUT_DEFAULT_MS MODBUS_RSP_TIMEOUT_DEFAULT_MS /* 300 */
#define BUS_UART_TX_TIMEOUT_DEFAULT_MS 100u
#define BUS_UART_TRAILING_WAIT_DEFAULT_MS 5u /* >= one 3.5-char silence */

/* ---- results ---- */

typedef enum {
    BUS_UART_OK = 0,          /* raw complete frame returned (data OR valid
                               * exception; caller decodes via W2 parsers) */
    BUS_UART_ERR_NULL,        /* required pointer argument was NULL */
    BUS_UART_ERR_ARGS,        /* bad config / request shape / channel / cap */
    BUS_UART_ERR_OWNER,       /* wrong owner token or reentrant call */
    BUS_UART_ERR_BOARD,       /* fixed board map sanity check failed */
    BUS_UART_ERR_J7,          /* J7 is excluded from M1 polling */
    BUS_UART_ERR_QUARANTINE,  /* channel quarantined (post-timeout or failed
                               * pre-TX quiet): fail closed, no TX */
    BUS_UART_ERR_TX_IO,       /* write failed or wrote fewer bytes */
    BUS_UART_ERR_TX_TIMEOUT,  /* uart_wait_tx_done exceeded its bound */
    BUS_UART_ERR_RX_TIMEOUT,  /* complete-frame deadline (incl. short reply
                               * and bytes observed after it); quarantined */
    BUS_UART_ERR_RX_OVERFLOW, /* frame does not fit the caller/internal cap */
    BUS_UART_ERR_FRAMING,     /* extra/trailing bytes after the frame */
    BUS_UART_ERR_FRAME,       /* addr/func/byteCount/CRC validation failed */
    BUS_UART_ERR_IO,          /* driver route/flush/read/DE error */
} bus_uart_status_t;

/* Stable human-readable name (never NULL). */
const char *bus_uart_status_str(bus_uart_status_t st);

/* ---- driver / clock ops (caller-supplied; ESP-IDF or host fake) ---- */

typedef struct {
    void *ctx;
    /* Write len bytes; returns bytes written (== len on success) or < 0. */
    int (*write)(void *ctx, const uint8_t *data, size_t len);
    /* Bounded TX drain (uart_wait_tx_done on target); 0 ok, < 0 error or
     * timeout. MUST NOT be replaced by a flush. */
    int (*wait_tx_done)(void *ctx, uint32_t timeout_ms);
    /* Bounded read of up to cap bytes; 0 ok with *out_len bytes (0 when the
     * wait elapsed with no data), < 0 driver error. Must return available
     * short frames PROMPTLY (see bus_uart_bounded_read for the ESP-IDF
     * wrapper contract); the core re-checks the absolute deadline against
     * the observed time after every call. */
    int (*read)(void *ctx, uint8_t *buf, size_t cap, uint32_t timeout_ms,
                size_t *out_len);
    /* Discard stale RX (uart_flush_input); 0 ok, < 0 error. Called only
     * BEFORE DE high, never after DE release. */
    int (*flush_input)(void *ctx);
    /* Route UART1 RX to the channel's fixed RX pin (TX stays GPIO4);
     * 0 ok, < 0 error. Called only with all DE low. */
    int (*set_route)(void *ctx, uint8_t channel);
    /* Drive one channel's DE GPIO; 0 ok, < 0 error. */
    int (*de_write)(void *ctx, uint8_t channel, bool level);
    /* Monotonic milliseconds (esp_timer_get_time()/1000 on target). */
    uint64_t (*now_ms)(void *ctx);
} bus_uart_ops_t;

/* ---- bounded-read wrapper over IDF-style raw reads ---- */

/* Low-level read with the pinned ESP-IDF 6.1 uart_read_bytes semantics on
 * its RINGBUF_TYPE_BYTEBUF RX ring: xRingbufferReceiveUpTo delivers up to
 * the requested length and prvGetItemByteBuf advances the read pointer
 * ONLY by that amount (vRingbufferReturnItem frees up to it), so
 * UNREQUESTED BYTES ARE PRESERVED for later reads. uart_read_bytes loops
 * until the requested length is gathered, RENEWING the full ticks_to_wait
 * on every ring receive while short of length — a multi-byte request can
 * therefore renew up to `len` times and block far beyond one wait.
 * Returns bytes read (>= 0) or < 0; timeout_ms 0 is nonblocking. */
typedef int (*bus_uart_raw_read_t)(void *ctx, uint8_t *buf, size_t len,
                                   uint32_t timeout_ms);

/* Portable bounded availability read used by the ESP-IDF ops and testable
 * on the host against an IDF-model raw read: AT MOST ONE blocking raw read
 * of a SINGLE byte with the caller's wait (a length-1 request is exactly
 * one ring receive, so the absolute wait is bounded by timeout_ms — no
 * per-byte renewal — and the BYTEBUF ring preserves the rest of the
 * frame), then ZERO-TICK raw drains for the remainder (each drain returns
 * >= 1 buffered byte or stops, so the work is bounded by cap). Immediate
 * multi-byte frames and partial follow-ups are returned promptly.
 *
 * Tick rounding / progress handling: on target the wait is converted with
 * pdMS_TO_TICKS, which FLOORS to the tick period (the board runs
 * FreeRTOS at 1 kHz, so ms convert exactly; lower tick rates round DOWN,
 * never up). Waits can therefore only be shorter than requested, and the
 * transaction core re-checks the absolute deadline / quiet bound against
 * the observed clock after EVERY driver call, so rounding or a task wake
 * overshoot can never make late data acceptable. The single-owner contract
 * (one bus_task) keeps the driver's rx_mux uncontended.
 *
 * Returns 0 with *out_len, or < 0 on error (NULL args / cap 0 / raw
 * error); outputs untouched on error. */
int bus_uart_bounded_read(bus_uart_raw_read_t raw, void *ctx, uint8_t *buf,
                          size_t cap, uint32_t timeout_ms, size_t *out_len);

/* ---- configuration ---- */

typedef struct {
    uint32_t owner_id;         /* nonzero serialized-owner token */
    uint32_t rx_timeout_ms;    /* complete-frame deadline from TX completion;
                                * 50..2000 (§5.1), default 300 */
    uint32_t tx_timeout_ms;    /* uart_wait_tx_done bound, >= 1, default 100 */
    uint32_t trailing_wait_ms; /* quiet/extra-byte window after the complete
                                * frame, >= 1, default 5; NOT frame time */
    uint32_t pre_tx_quiet_max_ms; /* bounded total t3.5 quiet establishment
                                * wait after route switch + flush, >=
                                * BUS_UART_T35_WAIT_MS, default 50; success
                                * at precisely the limit is accepted, after
                                * it the channel quarantines (fail closed) */
    uint32_t late_bound_ms;    /* ASSUMED latest late response after timeout:
                                * > 0 auto-reopen at timeout + bound;
                                * 0 = unknown -> fail closed until explicit
                                * bus_uart_quarantine_clear() (operator
                                * recovery). Default 0. */
} bus_uart_config_t;

/* Policy defaults: owner 1, rx 300, tx 100, trailing 5, pre-TX quiet max
 * 50, late bound 0. */
bus_uart_config_t bus_uart_config_default(void);

/* ---- per-channel observability ---- */

typedef struct {
    uint32_t tx_ok;             /* transactions returning a raw frame */
    uint32_t tx_io_err;
    uint32_t tx_timeout;
    uint32_t rx_timeout;
    uint32_t rx_overflow;
    uint32_t framing_err;
    uint32_t frame_err;
    uint32_t io_err;
    uint32_t quarantine_rejects;/* transactions refused while quarantined */
    uint32_t quarantines_set;
    uint32_t quiet_fail;        /* pre-TX quiet could not be established */
} bus_uart_chan_stats_t;

/* ---- caller-owned adapter state ---- */

typedef struct {
    bus_uart_ops_t ops;
    bus_uart_config_t cfg;
    bool initialized;
    bool busy;                          /* reentrancy guard (one owner) */
    bool quarantine_hard[BUS_UART_CHAN_MAX];   /* index channel-1 */
    uint64_t quarantine_until_ms[BUS_UART_CHAN_MAX];
    bus_uart_chan_stats_t stats[BUS_UART_CHAN_MAX];
    /* bounded internal scratch (no per-transaction allocation) */
    uint8_t rx[BUS_UART_RX_MAX];
    uint8_t trail[8];
    uint16_t regs[2];
    uint16_t param_value;
    uint8_t exception_code;
} bus_uart_t;

/* Validate the fixed RevC board map (distinct pins, C3 GPIO range).
 * Pure check; returns BUS_UART_OK or BUS_UART_ERR_BOARD. */
bus_uart_status_t bus_uart_board_sanity(void);

/* Initialize the caller-owned adapter: board sanity, complete ops table,
 * valid config (owner != 0, rx 50..2000, tx >= 1, trailing >= 1,
 * pre_tx_quiet_max >= BUS_UART_T35_WAIT_MS). All DE lines are commanded low
 * and all quarantines/stats cleared. On any error *b is left untouched.
 * The caller owns serialization (one bus_task). */
bus_uart_status_t bus_uart_init(bus_uart_t *b, const bus_uart_ops_t *ops,
                                const bus_uart_config_t *cfg);

/* Run ONE read-only transaction on channel (J9=2 or J11=3; J7=1 rejected).
 * req/req_len must be a canonical W2-built 8-byte request: FC03 with count
 * 1..2 (M1 sizes) or FC42 with register 0x0044/0x0045 and count 1, valid
 * address 1..247 and CRC. frame_out/frame_len_out receive the RAW complete
 * response (data or valid exception frame) ONLY on BUS_UART_OK; on every
 * error they are preserved untouched. frame_cap must be >= 5 (smallest
 * exception frame); a response that does not fit is BUS_UART_ERR_RX_OVERFLOW.
 * owner_id must equal the configured token. Sequence: all DE low -> route
 * -> stale flush -> bounded t3.5 quiet (fail-closed quarantine if silence
 * cannot be established) -> DE high -> TX drain -> DE low -> bounded RX.
 * No retry is ever performed. */
bus_uart_status_t bus_uart_transact(bus_uart_t *b, uint32_t owner_id,
                                    uint8_t channel, const uint8_t *req,
                                    size_t req_len, uint8_t *frame_out,
                                    size_t frame_cap, size_t *frame_len_out);

/* Explicit operator/maintenance recovery: clear one channel's quarantine
 * (hard or timed). Use after the operator has established a safe bus state
 * (e.g. maintenance window, verified quiet bus). Other channels unaffected.
 * This is the ONLY way to reopen a hard (late_bound_ms == 0) quarantine. */
bus_uart_status_t bus_uart_quarantine_clear(bus_uart_t *b, uint8_t channel);

/* Quarantine snapshot for status reporting: *hard and *until_ms describe
 * the channel (until_ms 0 when not timed). now_ms is not backwards-checked
 * here; it is only used to report whether a timed quarantine has expired. */
bus_uart_status_t bus_uart_quarantine_info(const bus_uart_t *b,
                                           uint8_t channel, uint64_t now_ms,
                                           bool *hard, bool *active,
                                           uint64_t *until_ms);

/* Copy one channel's counters. Errors leave *out untouched. */
bus_uart_status_t bus_uart_stats(const bus_uart_t *b, uint8_t channel,
                                 bus_uart_chan_stats_t *out);

/* ---- canonical request builders (wrap the accepted W2 API unchanged) ---- */

/* FC03 read-holding request restricted to M1 register counts 1..2.
 * Otherwise identical to modbus_build_fc03_req (8 bytes, CRC included). */
modbus_status_t bus_uart_build_fc03_req(uint8_t *out, size_t cap,
                                        uint8_t addr, uint16_t start_reg,
                                        uint16_t count, size_t *out_len);

/* FC42 private parameter read restricted to 0x0044/0x0045 (the only two
 * read-only MT parameters, §5.2). Otherwise modbus_build_mt42_req. */
modbus_status_t bus_uart_build_mt42_req(uint8_t *out, size_t cap,
                                        uint8_t addr, uint16_t param_reg,
                                        size_t *out_len);

#ifdef ESP_PLATFORM
/* Real ESP-IDF ops for UART1 (uart_write_bytes / uart_wait_tx_done /
 * uart_read_bytes / uart_flush_input / uart_set_pin / gpio_set_level /
 * esp_timer_get_time). ctx is unused (NULL). */
bus_uart_ops_t bus_uart_esp_default_ops(void);

/* Board bring-up for the sole bus_task: UART1 9600 8N1 on TX GPIO4,
 * bounded driver buffers (256/256, no event queue), all three DE GPIOs
 * configured as outputs and driven LOW, initial RX route J9. Call once
 * before bus_uart_init with bus_uart_esp_default_ops(). Returns BUS_UART_OK
 * or BUS_UART_ERR_IO; on error the caller must not poll. Does not touch
 * J7 polling policy (enforced per transaction) or any other peripheral. */
bus_uart_status_t bus_uart_esp_board_setup(void);
#endif

#ifdef __cplusplus
}
#endif

#endif /* FW_BUS_UART_H */