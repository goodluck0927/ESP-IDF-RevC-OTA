/*
 * test_bus_task - strict host harness for the M1-W3 sole-owner acquisition
 * composition (design 系统设计文档.md §2/§4.2/§4.3/§5.1/§5.2/§9.2,
 * docs/project-status.md). Runs the REAL bus_task + bus_uart + bus_schedule
 * + bus_admission + modbus_rtu + sensor_profile against a fake monotonic
 * clock and a fake UART driver with a per-channel auto-responder. No UART
 * is opened on Windows and no hardware is touched.
 *
 * Coverage: fixed endpoint map and read-only FC42-before-sample plan with
 * independent per-endpoint MT range/correction; same station address on
 * J9/J11 without crosstalk; negative/candidate decodes and quality-invalid
 * isolation; identical repeated sample emissions (new time/seq each read);
 * malformed/slow/timeout isolation with per-channel quarantine gating,
 * hard fail-closed + trusted maintenance clear, no spin when all gated;
 * 3-failure backoff + recovery metadata and admission window reset;
 * exactly-once nonblocking sink with explicit FULL refusal (no waits);
 * no catch-up burst / one transaction per step; admission plan, sustained
 * P95 capacity events without automatic period growth and explicit
 * re-admission; backwards-time rejection without mutation.
 *
 * Build and run (Windows, VS2019 BuildTools x64; from host_tests dir):
 *   call "C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
 *   cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I..\main bus_task\test_bus_task.c ^
 *       ..\main\bus_task.c ..\main\bus_uart.c ..\main\bus_schedule.c ^
 *       ..\main\bus_admission.c ..\main\modbus_rtu.c ..\main\sensor_profile.c ^
 *       /Fe:test_bus_task.exe
 *   test_bus_task.exe
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include <stdio.h>
#include <string.h>

#include "bus_task.h"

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

#define SENT 0xEEu

/* ---------------- fake clock / UART driver ---------------- */

enum { OV_NONE = 0, OV_BADCRC, OV_TIMEOUT, OV_SHORT, OV_EXC, OV_SLOW };

typedef struct {
    uint64_t t;
    uint8_t de[4];
    int route;
    uint64_t de_fall_ms;
    bool de_fell;
    bool in_rx;                    /* between DE fall and the next DE rise */
    uint8_t tx[16];
    size_t tx_len;
    unsigned tx_count;
    struct {
        uint8_t ch;
        uint8_t addr;
        uint8_t func;
        uint16_t reg;
        uint16_t count;
    } log[512];
    unsigned nlog;
    uint16_t words[4][248][2];     /* FC03 reply words per channel/addr */
    uint16_t param_range[4][248];  /* FC42 0x0045 reply value */
    uint16_t param_corr[4][248];   /* FC42 0x0044 reply value */
    uint64_t reply_delay;
    int override;                  /* consumed by the next write */
    bool reply_pending;
    uint8_t reply[16];
    size_t reply_len;
    uint64_t reply_delay_cur;
    int flush_calls;
    int flush_after_fall;
    uint64_t write_ms;
    uint64_t shift_ms;
    unsigned read_calls;
} fake_t;

static fake_t F;

static void put_crc(uint8_t *p, size_t n)
{
    uint16_t crc = modbus_crc16(p, n);
    p[n] = (uint8_t)(crc & 0xFFu);
    p[n + 1] = (uint8_t)(crc >> 8);
}

static void build_reply(fake_t *f)
{
    uint8_t addr = f->tx[0];
    uint8_t func = f->tx[1];
    uint8_t *r = f->reply;
    size_t n = 0u;

    f->reply_pending = false;
    f->reply_len = 0u;
    f->reply_delay_cur = f->reply_delay;
    if (f->override == OV_TIMEOUT) {
        f->override = OV_NONE;
        return; /* silence -> complete-frame timeout */
    }
    if (f->override == OV_EXC) {
        r[0] = addr;
        r[1] = (uint8_t)(func | 0x80u);
        r[2] = 0x02u;
        put_crc(r, 3u);
        n = 5u;
    } else if (func == MODBUS_FUNC_MT_PARAM) {
        uint16_t reg = (uint16_t)(((uint16_t)f->tx[2] << 8) | f->tx[3]);
        uint16_t v = (reg == MODBUS_MT_REG_RANGE)
                         ? f->param_range[f->route][addr]
                         : f->param_corr[f->route][addr];
        r[0] = addr;
        r[1] = func;
        r[2] = f->tx[2];
        r[3] = f->tx[3];
        r[4] = (uint8_t)(v >> 8);
        r[5] = (uint8_t)v;
        put_crc(r, 6u);
        n = 8u;
    } else {
        uint16_t count = (uint16_t)(((uint16_t)f->tx[4] << 8) | f->tx[5]);
        uint16_t w0 = f->words[f->route][addr][0];
        uint16_t w1 = f->words[f->route][addr][1];
        r[0] = addr;
        r[1] = func;
        r[2] = (uint8_t)(2u * count);
        r[3] = (uint8_t)(w0 >> 8);
        r[4] = (uint8_t)w0;
        n = 5u;
        if (count > 1u) {
            r[5] = (uint8_t)(w1 >> 8);
            r[6] = (uint8_t)w1;
            n = 7u;
        }
        put_crc(r, n);
        n += 2u;
    }
    if (f->override == OV_BADCRC) {
        r[n - 1u] ^= 0xFFu;
    } else if (f->override == OV_SHORT) {
        n = 3u;
    } else if (f->override == OV_SLOW) {
        f->reply_delay_cur = 301u; /* past the 300 ms deadline */
    }
    f->override = OV_NONE;
    f->reply_pending = true;
    f->reply_len = n;
}

static int fk_write(void *ctx, const uint8_t *data, size_t len)
{
    fake_t *f = (fake_t *)ctx;
    f->t += f->write_ms;
    memcpy(f->tx, data, len);
    f->tx_len = len;
    f->tx_count++;
    if (f->nlog < 512u) {
        f->log[f->nlog].ch = (uint8_t)f->route;
        f->log[f->nlog].addr = data[0];
        f->log[f->nlog].func = data[1];
        f->log[f->nlog].reg = (uint16_t)(((uint16_t)data[2] << 8) | data[3]);
        f->log[f->nlog].count =
            (uint16_t)(((uint16_t)data[4] << 8) | data[5]);
        f->nlog++;
    }
    build_reply(f);
    return (int)len;
}

static int fk_wait_tx(void *ctx, uint32_t timeout_ms)
{
    fake_t *f = (fake_t *)ctx;
    (void)timeout_ms;
    f->t += f->shift_ms;
    return 0;
}

static int fk_read(void *ctx, uint8_t *buf, size_t cap, uint32_t timeout_ms,
                   size_t *out_len)
{
    fake_t *f = (fake_t *)ctx;
    f->read_calls++;
    if (!f->de_fell) {
        f->t += timeout_ms; /* pre-TX quiet: no traffic */
        *out_len = 0u;
        return 0;
    }
    if (f->reply_pending) {
        uint64_t at = f->de_fall_ms + f->reply_delay_cur;
        if (at <= f->t + timeout_ms) {
            size_t n = f->reply_len < cap ? f->reply_len : cap;
            if (at > f->t) {
                f->t = at;
            }
            memcpy(buf, f->reply, n);
            f->reply_pending = false;
            *out_len = n;
            return 0;
        }
    }
    f->t += timeout_ms;
    *out_len = 0u;
    return 0;
}

static int fk_flush(void *ctx)
{
    fake_t *f = (fake_t *)ctx;
    f->flush_calls++;
    if (f->in_rx) {
        f->flush_after_fall++; /* flush after DE release: violation */
    }
    return 0;
}

static int fk_route(void *ctx, uint8_t channel)
{
    fake_t *f = (fake_t *)ctx;
    f->route = (int)channel;
    f->t += 1u;
    return 0;
}

static int fk_de(void *ctx, uint8_t channel, bool level)
{
    fake_t *f = (fake_t *)ctx;
    if (level) {
        f->in_rx = false; /* new transaction: pre-TX flushes are legal */
    } else if (f->de[channel] != 0u) {
        f->de_fall_ms = f->t;
        f->de_fell = true;
        f->in_rx = true; /* RX phase: a flush now would be a violation */
    } else {
        f->in_rx = false; /* idle-bus re-command starts a new transaction */
    }
    f->de[channel] = level ? 1u : 0u;
    return 0;
}

static uint64_t fk_now(void *ctx)
{
    return ((fake_t *)ctx)->t;
}

static void fake_ops(bus_uart_ops_t *ops)
{
    ops->ctx = &F;
    ops->write = fk_write;
    ops->wait_tx_done = fk_wait_tx;
    ops->read = fk_read;
    ops->flush_input = fk_flush;
    ops->set_route = fk_route;
    ops->de_write = fk_de;
    ops->now_ms = fk_now;
}

/* ---------------- sink recorder ---------------- */

typedef struct {
    unsigned calls;
    unsigned per_ep[BUS_TASK_ENDPOINTS];
    bus_task_sample_t last[BUS_TASK_ENDPOINTS];
    uint64_t prev_cap[BUS_TASK_ENDPOINTS];
    int refuse_next;
    uint64_t t_seen;
} sink_rec_t;

static bus_task_sink_result_t sink_fn(void *ctx, const bus_task_sample_t *s)
{
    sink_rec_t *r = (sink_rec_t *)ctx;
    r->calls++;
    r->t_seen = F.t; /* sink must not advance the clock (nonblocking) */
    if (s->endpoint < BUS_TASK_ENDPOINTS) {
        if (r->per_ep[s->endpoint] > 0u) {
            /* identical repeated values still carry new time and seq */
            CHECK(s->captured_ms > r->prev_cap[s->endpoint]);
            CHECK(s->seq == r->per_ep[s->endpoint] + 1u);
        }
        r->prev_cap[s->endpoint] = s->captured_ms;
        r->per_ep[s->endpoint]++;
        r->last[s->endpoint] = *s;
    }
    if (r->refuse_next > 0) {
        r->refuse_next--;
        return BUS_TASK_SINK_FULL;
    }
    return BUS_TASK_SINK_OK;
}

/* ---------------- helpers ---------------- */

static void fake_reset(void)
{
    unsigned ch;
    unsigned a;
    memset(&F, 0, sizeof(F));
    F.write_ms = 9u;
    F.shift_ms = 2u;
    F.reply_delay = 5u;
    for (ch = 0u; ch < 4u; ch++) {
        for (a = 0u; a < 248u; a++) {
            F.param_range[ch][a] = 0x0030u;
            F.param_corr[ch][a] = 700u;
        }
    }
}

static void setup(bus_task_t *bt, sink_rec_t *r, const bus_task_config_t *cfg)
{
    bus_uart_ops_t ops;
    fake_reset();
    F.t = 1000u; /* fake clock and scheduler seed share the same instant */
    memset(r, 0, sizeof(*r));
    fake_ops(&ops);
    CHECK(bus_task_init(bt, cfg, &ops, sink_fn, r, 1000u) == BUS_TASK_OK);
}

static bus_task_step_out_t step(bus_task_t *bt)
{
    bus_task_step_out_t out;
    memset(&out, SENT, sizeof(out));
    CHECK(bus_task_step(bt, F.t, &out) == BUS_TASK_OK);
    return out;
}

/* Step until idle, then jump the fake clock to the reported wake. */
static bus_task_step_out_t pump(bus_task_t *bt, unsigned budget)
{
    bus_task_step_out_t out;
    unsigned i;
    memset(&out, 0, sizeof(out));
    for (i = 0u; i < budget; i++) {
        out = step(bt);
        if (out.kind != BUS_TASK_STEP_IDLE) {
            return out;
        }
        if (!out.has_next_wake_ms || out.next_wake_ms >= BUS_TASK_GATE_CLOSED) {
            return out; /* all gated: caller must maintenance-clear */
        }
        if (out.next_wake_ms > F.t) {
            F.t = out.next_wake_ms;
        }
    }
    return out;
}

/* Pump until endpoint ep has emitted at least n samples. */
static void pump_samples(bus_task_t *bt, sink_rec_t *r, size_t ep,
                         unsigned n, unsigned budget)
{
    unsigned i;
    for (i = 0u; i < budget && r->per_ep[ep] < n; i++) {
        (void)pump(bt, 400u);
    }
    CHECK(r->per_ep[ep] >= n);
}

/* Arm an override only when the scheduler would select `target`. */
static bus_task_step_out_t step_target(bus_task_t *bt, size_t target, int ov)
{
    bus_task_t copy = *bt;
    bus_sched_select_t sel;
    F.override = OV_NONE;
    if (bus_schedule_select(&copy.sched, F.t, &sel) == BUS_SCHED_OK &&
        sel.selected && sel.endpoint == target) {
        F.override = ov;
    }
    return step(bt);
}

/* Step (advancing idle wakes) until `target` actually fails with `ov`. */
static bus_task_step_out_t force_fail(bus_task_t *bt, size_t target, int ov,
                                      unsigned budget)
{
    bus_task_step_out_t out;
    unsigned i;
    memset(&out, 0, sizeof(out));
    for (i = 0u; i < budget; i++) {
        out = step_target(bt, target, ov);
        if (out.kind == BUS_TASK_STEP_FAILURE && out.endpoint == target) {
            return out;
        }
        if (out.kind == BUS_TASK_STEP_IDLE) {
            if (!out.has_next_wake_ms ||
                out.next_wake_ms >= BUS_TASK_GATE_CLOSED) {
                return out;
            }
            if (out.next_wake_ms > F.t) {
                F.t = out.next_wake_ms;
            }
        }
    }
    return out;
}

static unsigned count_func(unsigned func)
{
    unsigned i;
    unsigned n = 0u;
    for (i = 0u; i < F.nlog; i++) {
        if (F.log[i].func == (uint8_t)func) {
            n++;
        }
    }
    return n;
}

/* ---------------- init / fixed map ---------------- */

static void test_init_validation(void)
{
    bus_task_t bt;
    bus_task_t sentinel;
    bus_task_config_t cfg;
    bus_uart_ops_t ops;
    sink_rec_t r;
    bus_task_ep_stats_t es;
    size_t i;

    memset(&sentinel, SENT, sizeof(sentinel));
    fake_reset();
    fake_ops(&ops);
    memset(&r, 0, sizeof(r));
    cfg = bus_task_config_default();
    CHECK(cfg.ep[0].configured_interval_ms == 200u);
    CHECK(cfg.ep[0].device_min_interval_ms == 100u);
    CHECK(cfg.ep[0].occupation_us == 23000u);
    CHECK(cfg.ep[2].occupation_us == 25000u);
    CHECK(cfg.limit_permille == 800u && cfg.max_admitted_ms == 60000u);
    CHECK(cfg.sustain_threshold == 3u && cfg.co2_limit_ppm == 10000u);
    CHECK(cfg.late_bound_ms == 0u && cfg.rx_timeout_ms == 300u);

    memcpy(&bt, &sentinel, sizeof(bt));
    CHECK(bus_task_init(NULL, &cfg, &ops, sink_fn, &r, 1000u) ==
          BUS_TASK_ERR_NULL);
    CHECK(bus_task_init(&bt, NULL, &ops, sink_fn, &r, 1000u) ==
          BUS_TASK_ERR_NULL);
    CHECK(bus_task_init(&bt, &cfg, NULL, sink_fn, &r, 1000u) ==
          BUS_TASK_ERR_NULL);
    CHECK(bus_task_init(&bt, &cfg, &ops, NULL, &r, 1000u) ==
          BUS_TASK_ERR_NULL);
    cfg.ep[0].configured_interval_ms = 0u;
    CHECK(bus_task_init(&bt, &cfg, &ops, sink_fn, &r, 1000u) ==
          BUS_TASK_ERR_ARGS);
    cfg = bus_task_config_default();
    cfg.co2_limit_ppm = 10001u;
    CHECK(bus_task_init(&bt, &cfg, &ops, sink_fn, &r, 1000u) ==
          BUS_TASK_ERR_ARGS);
    cfg = bus_task_config_default();
    cfg.sustain_threshold = 0u;
    CHECK(bus_task_init(&bt, &cfg, &ops, sink_fn, &r, 1000u) ==
          BUS_TASK_ERR_ARGS);
    cfg = bus_task_config_default();
    cfg.rx_timeout_ms = 49u;
    CHECK(bus_task_init(&bt, &cfg, &ops, sink_fn, &r, 1000u) ==
          BUS_TASK_ERR_ARGS);
    cfg = bus_task_config_default();
    cfg.pre_tx_quiet_max_ms = BUS_UART_T35_WAIT_MS - 1u;
    CHECK(bus_task_init(&bt, &cfg, &ops, sink_fn, &r, 1000u) ==
          BUS_TASK_ERR_ARGS);
    cfg = bus_task_config_default();
    cfg.owner_id = 0u;
    CHECK(bus_task_init(&bt, &cfg, &ops, sink_fn, &r, 1000u) ==
          BUS_TASK_ERR_ARGS);
    cfg = bus_task_config_default();
    cfg.limit_permille = 1u; /* infeasible budget -> plan capacity error */
    CHECK(bus_task_init(&bt, &cfg, &ops, sink_fn, &r, 1000u) ==
          BUS_TASK_ERR_ARGS);
    CHECK(memcmp(&bt, &sentinel, sizeof(bt)) == 0);

    /* Fixed endpoint map (§4.3), read-only drivers, candidate marks. */
    cfg = bus_task_config_default();
    CHECK(bus_task_init(&bt, &cfg, &ops, sink_fn, &r, 1000u) == BUS_TASK_OK);
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        CHECK(bus_task_ep_stats(&bt, i, &es) == BUS_TASK_OK);
        CHECK(es.accepted_interval_ms == 200u); /* feasible default plan */
        CHECK(es.configured_interval_ms == 200u);
        CHECK(es.device_min_interval_ms == 100u);
    }
    CHECK(bus_task_ep_stats(&bt, 0, &es) == BUS_TASK_OK);
    CHECK(es.channel == 2u && es.addr == 1u &&
          es.driver == SENSOR_DRIVER_MT_LIGHT);
    CHECK(es.phase == BUS_TASK_PHASE_RANGE && es.params_valid == false);
    CHECK(bus_task_ep_stats(&bt, 1, &es) == BUS_TASK_OK);
    CHECK(es.channel == 2u && es.addr == 3u);
    CHECK(bus_task_ep_stats(&bt, 2, &es) == BUS_TASK_OK);
    CHECK(es.channel == 3u && es.addr == 2u &&
          es.driver == SENSOR_DRIVER_TASTEK_TH);
    CHECK(es.phase == BUS_TASK_PHASE_SAMPLE && es.candidate == false);
    CHECK(bus_task_ep_stats(&bt, 3, &es) == BUS_TASK_OK);
    CHECK(es.channel == 3u && es.addr == 1u && es.candidate == true);
    CHECK(bus_task_ep_stats(&bt, 4, &es) == BUS_TASK_OK);
    CHECK(es.channel == 3u && es.addr == 4u && es.candidate == true);
    CHECK(bus_task_ep_stats(&bt, 5, &es) == BUS_TASK_ERR_ARGS);
    CHECK(bus_task_ep_stats(&bt, 0, NULL) == BUS_TASK_ERR_NULL);
    /* No transaction ran at init (no auto-start). */
    CHECK(F.tx_count == 0u);
}

/* ---------------- FC42 plan / cross-channel ---------------- */

static void test_fc42_plan_and_cross_channel(void)
{
    bus_task_t bt;
    sink_rec_t r;
    bus_task_config_t cfg = bus_task_config_default();
    bus_task_ep_stats_t es;
    unsigned i;
    unsigned light1_fc03_before_params = 0u;
    bool seen_range1 = false;
    bool seen_corr1 = false;

    /* Independent params: light-2 reports range 0x0031 (raw*10). */
    fake_reset();
    F.t = 1000u;
    F.param_range[2][3] = 0x0031u;
    F.words[2][1][0] = 1234u;  /* light-1 raw lx */
    F.words[2][3][0] = 1234u;  /* light-2 raw*10 lx */
    F.words[3][1][0] = 350u;   /* CO2 at the SAME addr 1 on J11 */
    {
        bus_uart_ops_t ops;
        fake_ops(&ops);
        memset(&r, 0, sizeof(r));
        CHECK(bus_task_init(&bt, &cfg, &ops, sink_fn, &r, 1000u) ==
              BUS_TASK_OK);
    }
    pump_samples(&bt, &r, 0, 1u, 60u);
    pump_samples(&bt, &r, 1, 1u, 60u);
    pump_samples(&bt, &r, 3, 1u, 60u);

    /* Read-only traffic only; per-endpoint FC42 plan order. */
    CHECK(count_func(0x03u) + count_func(0x42u) == F.nlog);
    for (i = 0u; i < F.nlog; i++) {
        if (F.log[i].ch == 2u && F.log[i].addr == 1u) {
            if (F.log[i].func == 0x42u) {
                if (F.log[i].reg == MODBUS_MT_REG_RANGE) {
                    CHECK(seen_corr1 == false);
                    seen_range1 = true;
                } else {
                    CHECK(F.log[i].reg == MODBUS_MT_REG_CORRECTION);
                    CHECK(seen_range1 == true);
                    seen_corr1 = true;
                }
            } else {
                CHECK(seen_range1 && seen_corr1); /* sample only after both */
                CHECK(F.log[i].reg == 0x000Au && F.log[i].count == 1u);
                light1_fc03_before_params++;
            }
        }
        if (F.log[i].ch == 3u && F.log[i].addr == 2u) {
            CHECK(F.log[i].func == 0x03u); /* air: no FC42 phase */
            CHECK(F.log[i].reg == 0x0000u && F.log[i].count == 2u);
        }
        if (F.log[i].ch == 3u && F.log[i].addr == 4u) {
            CHECK(F.log[i].func == 0x03u);
            CHECK(F.log[i].reg == 0x0002u && F.log[i].count == 2u);
        }
    }
    CHECK(seen_range1 && seen_corr1 && light1_fc03_before_params > 0u);

    /* Independent per-endpoint params and scaling; same addr 1 on two
     * channels decodes independently (A02). */
    CHECK(bus_task_ep_stats(&bt, 0, &es) == BUS_TASK_OK);
    CHECK(es.params_valid && es.range_code == 0x0030u &&
          es.correction == 700u);
    CHECK(es.phase == BUS_TASK_PHASE_SAMPLE);
    CHECK(bus_task_ep_stats(&bt, 1, &es) == BUS_TASK_OK);
    CHECK(es.params_valid && es.range_code == 0x0031u);
    CHECK(r.last[0].sample.lux == 1234u);
    CHECK(r.last[1].sample.lux == 12340u);
    CHECK(r.last[3].sample.co2_ppm == 350u);
    CHECK(r.last[3].candidate == true);
    CHECK(r.last[0].channel == 2u && r.last[3].channel == 3u);
    CHECK(r.last[0].addr == 1u && r.last[3].addr == 1u);
    /* First light sample after the FC42 phases: parameters are transport,
     * not samples — no sample-gap predecessor. */
    CHECK(r.last[0].has_actual_interval_ms == false);
    CHECK(F.flush_after_fall == 0);
}

/* ---------------- decodes: negative / candidate / invalid ---------------- */

static void test_decode_values(void)
{
    bus_task_t bt;
    sink_rec_t r;
    bus_task_config_t cfg = bus_task_config_default();
    bus_task_ep_stats_t es;

    setup(&bt, &r, &cfg);
    F.words[3][2][0] = 255u;    /* air RH 25.5 % */
    F.words[3][2][1] = 0xFF9Au; /* air temp -10.2 C */
    F.words[3][4][0] = 255u;    /* soil moisture 25.5 % */
    F.words[3][4][1] = 0xFF9Cu; /* soil temp -10.0 C */
    F.words[3][1][0] = 350u;    /* CO2 ppm */
    pump_samples(&bt, &r, 2, 2u, 60u); /* second sample carries the gap */
    pump_samples(&bt, &r, 4, 1u, 60u);
    pump_samples(&bt, &r, 3, 1u, 60u);
    CHECK(r.last[2].sample.temp_c_x10 == -102);
    CHECK(r.last[2].sample.rh_x10 == 255u);
    CHECK(r.last[2].sample.valid == true);
    CHECK(r.last[2].candidate == false);
    CHECK(r.last[2].raw[0] == 255u && r.last[2].raw[1] == 0xFF9Au);
    CHECK(r.last[2].raw_count == 2u);
    CHECK(r.last[4].sample.temp_c_x10 == -100);
    CHECK(r.last[4].sample.rh_x10 == 255u);
    CHECK(r.last[4].candidate == true); /* soil stays candidate */
    CHECK(r.last[3].sample.co2_ppm == 350u);
    CHECK(r.last[3].candidate == true); /* CO2 stays candidate */
    CHECK(r.last[2].has_actual_interval_ms == true);
    CHECK(r.last[2].accepted_interval_ms == 200u);

    /* Quality-invalid decodes: no sample, endpoint stays bus-healthy. */
    F.words[3][1][0] = 10001u;  /* CO2 above software bound */
    F.words[3][2][0] = 1001u;   /* RH 100.1 % out of protection range */
    {
        unsigned air_calls = r.per_ep[2];
        unsigned co2_calls = r.per_ep[3];
        unsigned k;
        for (k = 0u; k < 60u; k++) {
            (void)pump(&bt, 400u);
        }
        CHECK(bus_task_ep_stats(&bt, 3, &es) == BUS_TASK_OK);
        CHECK(es.invalids >= 1u);
        CHECK(bus_task_ep_stats(&bt, 2, &es) == BUS_TASK_OK);
        CHECK(es.invalids >= 1u);
        /* No callback for the invalid decodes of these two endpoints. */
        CHECK(r.per_ep[2] == air_calls);
        CHECK(r.per_ep[3] == co2_calls);
    }
    /* Invalid decodes never polluted the healthy window: air window count
     * stays at valid-samples-minus-one. */
    CHECK(bus_task_ep_stats(&bt, 2, &es) == BUS_TASK_OK);
    CHECK(es.window_count == es.samples - 1u);
    CHECK(bus_task_ep_stats(&bt, 3, &es) == BUS_TASK_OK);
    CHECK(es.window_count == es.samples - 1u);
    CHECK(r.last[3].sample.co2_ppm == 350u); /* last valid unchanged */
}

/* ---------------- identical repeated emissions ---------------- */

static void test_repeated_identical(void)
{
    bus_task_t bt;
    sink_rec_t r;
    bus_task_config_t cfg = bus_task_config_default();
    bus_task_sample_t first;

    setup(&bt, &r, &cfg);
    F.words[3][2][0] = 255u;
    F.words[3][2][1] = 0xFF9Au;
    pump_samples(&bt, &r, 2, 1u, 60u);
    first = r.last[2];
    pump_samples(&bt, &r, 2, 3u, 120u);
    CHECK(r.per_ep[2] >= 3u);
    /* Same raw words and values, new captured time and sequence each read
     * (the sink recorder CHECKs monotonic captured/seq on every call). */
    CHECK(r.last[2].raw[0] == first.raw[0]);
    CHECK(r.last[2].raw[1] == first.raw[1]);
    CHECK(r.last[2].sample.temp_c_x10 == first.sample.temp_c_x10);
    CHECK(r.last[2].sample.rh_x10 == first.sample.rh_x10);
    CHECK(r.last[2].seq > first.seq);
    CHECK(r.last[2].captured_ms > first.captured_ms);
    CHECK(r.last[2].completed_ms == r.last[2].captured_ms);
}

/* ---------------- malformed / timeout isolation ---------------- */

static void test_malformed_isolation(void)
{
    bus_task_t bt;
    sink_rec_t r;
    bus_task_config_t cfg = bus_task_config_default();
    bus_task_step_out_t out;
    bus_task_ep_stats_t es;
    unsigned co2_before;

    setup(&bt, &r, &cfg);
    pump_samples(&bt, &r, 3, 1u, 60u);
    co2_before = r.per_ep[3];
    out = force_fail(&bt, 3u, OV_BADCRC, 200u);
    CHECK(out.kind == BUS_TASK_STEP_FAILURE);
    CHECK(out.uart_status == BUS_UART_ERR_FRAME);
    CHECK(out.completion.fail_streak == 1u);
    CHECK(out.completion.valid == false);
    CHECK(bus_task_ep_stats(&bt, 3, &es) == BUS_TASK_OK);
    CHECK(es.failures == 1u);
    /* Other endpoints keep sampling; the malformed one recovers next probe
     * (no in-place retry: exactly one transaction happened). */
    CHECK(F.tx_count > 0u);
    pump_samples(&bt, &r, 2, r.per_ep[2] + 1u, 80u);
    CHECK(r.per_ep[3] >= co2_before); /* recovered or still probing */
    {
        unsigned k;
        for (k = 0u; k < 60u; k++) {
            (void)pump(&bt, 400u);
        }
    }
    CHECK(bus_task_ep_stats(&bt, 3, &es) == BUS_TASK_OK);
    CHECK(es.fail_streak == 0u); /* recovered */
}

static void test_timeout_quarantine_gating(void)
{
    bus_task_t bt;
    sink_rec_t r;
    bus_task_config_t cfg = bus_task_config_default(); /* late bound 0 */
    bus_task_step_out_t out;
    bus_task_chan_stats_t cs2;
    bus_task_chan_stats_t cs3;
    unsigned tx_at_gate;
    unsigned light_calls;
    unsigned i;

    setup(&bt, &r, &cfg);
    pump_samples(&bt, &r, 0, 1u, 80u);
    pump_samples(&bt, &r, 2, 1u, 80u);

    /* Timeout on J9 -> hard quarantine; J11 proceeds. */
    out = force_fail(&bt, 0u, OV_TIMEOUT, 200u);
    CHECK(out.kind == BUS_TASK_STEP_FAILURE);
    CHECK(out.uart_status == BUS_UART_ERR_RX_TIMEOUT);
    CHECK(bus_task_chan_stats(&bt, 2, F.t, &cs2) == BUS_TASK_OK);
    CHECK(cs2.quarantine_hard == true);
    CHECK(cs2.uart.rx_timeout == 1u);
    /* The scheduler gate syncs on the next step. */
    (void)pump(&bt, 20u);
    CHECK(bus_task_chan_stats(&bt, 2, F.t, &cs2) == BUS_TASK_OK);
    CHECK(cs2.gate_closed == true);
    CHECK(bus_task_chan_stats(&bt, 3, F.t, &cs3) == BUS_TASK_OK);
    CHECK(cs3.quarantine_hard == false && cs3.gate_closed == false);
    light_calls = r.per_ep[0] + r.per_ep[1];
    for (i = 0u; i < 12u; i++) {
        (void)pump(&bt, 60u);
    }
    CHECK(r.per_ep[0] + r.per_ep[1] == light_calls); /* J9 gated */
    CHECK(r.per_ep[2] > 0u);                          /* J11 alive */

    /* Timeout on J11 too -> all gated: IDLE at UINT64_MAX, no spin. */
    out = force_fail(&bt, 2u, OV_TIMEOUT, 200u);
    CHECK(out.kind == BUS_TASK_STEP_FAILURE);
    CHECK(out.uart_status == BUS_UART_ERR_RX_TIMEOUT);
    out = step(&bt);
    CHECK(out.kind == BUS_TASK_STEP_IDLE);
    CHECK(out.has_next_wake_ms == true);
    CHECK(out.next_wake_ms == BUS_TASK_GATE_CLOSED);
    tx_at_gate = F.tx_count;
    for (i = 0u; i < 5u; i++) {
        F.t += 1000u;
        out = step(&bt);
        CHECK(out.kind == BUS_TASK_STEP_IDLE);
        CHECK(out.next_wake_ms == BUS_TASK_GATE_CLOSED);
    }
    CHECK(F.tx_count == tx_at_gate); /* no bus action while all gated */

    /* Trusted maintenance clear reopens J9 only; history preserved. */
    CHECK(bus_task_maintenance_clear(&bt, 2, F.t) == BUS_TASK_OK);
    CHECK(bus_task_chan_stats(&bt, 2, F.t, &cs2) == BUS_TASK_OK);
    CHECK(cs2.quarantine_hard == false && cs2.gate_closed == false);
    CHECK(cs2.uart.rx_timeout == 1u); /* timeout history preserved */
    CHECK(bus_task_chan_stats(&bt, 3, F.t, &cs3) == BUS_TASK_OK);
    CHECK(cs3.gate_closed == true); /* J11 still closed */
    pump_samples(&bt, &r, 1, light_calls + 1u, 200u);
    CHECK(r.per_ep[0] + r.per_ep[1] > light_calls);
    CHECK(bus_task_maintenance_clear(&bt, 3, F.t) == BUS_TASK_OK);
    CHECK(bus_task_maintenance_clear(&bt, 0, F.t) == BUS_TASK_ERR_ARGS);
    CHECK(bus_task_maintenance_clear(&bt, 4, F.t) == BUS_TASK_ERR_ARGS);
    CHECK(bus_task_maintenance_clear(NULL, 2, F.t) == BUS_TASK_ERR_NULL);
}

/* ---------------- sample cadence regressions (§9.2 review) ---------------- */

/* First light sample after two FC42 parameter transactions must report
 * has_actual_interval_ms == 0: parameters are transport, not samples. */
static void test_first_sample_gap_not_seeded(void)
{
    bus_task_t bt;
    sink_rec_t r;
    bus_task_config_t cfg = bus_task_config_default();
    bus_task_ep_stats_t es;

    setup(&bt, &r, &cfg);
    F.words[2][1][0] = 1234u;
    pump_samples(&bt, &r, 0, 1u, 80u);
    CHECK(bus_task_ep_stats(&bt, 0, &es) == BUS_TASK_OK);
    CHECK(es.params_valid == true); /* range + correction acquired */
    CHECK(r.last[0].has_actual_interval_ms == false);
    CHECK(r.last[0].actual_interval_ms == 0u);
    CHECK(es.has_actual_interval_ms == false);
    /* Second light sample: gap counts from the FIRST SAMPLE, not from the
     * correction transaction. */
    pump_samples(&bt, &r, 0, 2u, 120u);
    CHECK(r.last[0].has_actual_interval_ms == true);
    CHECK(r.last[0].actual_interval_ms >= 200u);
    CHECK(bus_task_ep_stats(&bt, 0, &es) == BUS_TASK_OK);
    CHECK(es.has_actual_interval_ms == true);
    CHECK(es.last_actual_interval_ms == r.last[0].actual_interval_ms);
}

/* valid air -> quality-invalid (CRC-valid) air -> valid air: the second
 * valid sample reports the ELAPSED gap since the previous valid sample
 * (~400 ms), and the invalid transaction adds no window gap. */
static void test_invalid_span_gap(void)
{
    bus_task_t bt;
    sink_rec_t r;
    bus_task_config_t cfg = bus_task_config_default();
    bus_task_step_out_t out;
    bus_task_ep_stats_t es;
    unsigned air_calls;
    uint64_t first_ms;
    uint64_t window_gaps;
    unsigned k;

    setup(&bt, &r, &cfg);
    F.words[3][2][0] = 255u;
    F.words[3][2][1] = 0xFF9Au;
    pump_samples(&bt, &r, 2, 2u, 80u);
    CHECK(r.last[2].has_actual_interval_ms == true);
    first_ms = r.last[2].captured_ms;

    /* Force one quality-invalid air read between two valid ones. */
    for (k = 0u; k < 200u; k++) {
        bus_task_t copy = bt;
        bus_sched_select_t sel;
        F.override = OV_NONE;
        if (bus_schedule_select(&copy.sched, F.t, &sel) == BUS_SCHED_OK &&
            sel.selected && sel.endpoint == 2u) {
            F.words[3][2][0] = 1001u; /* RH out of protection range */
            F.override = OV_NONE;
            break;
        }
        out = step(&bt);
        if (out.kind == BUS_TASK_STEP_IDLE) {
            if (out.next_wake_ms >= BUS_TASK_GATE_CLOSED) {
                break;
            }
            if (out.next_wake_ms > F.t) {
                F.t = out.next_wake_ms;
            }
        }
    }
    /* Run until the invalid decode is consumed, then restore the value. */
    {
        bool got_invalid = false;
        for (k = 0u; k < 300u && !got_invalid; k++) {
            out = step(&bt);
            if (out.kind == BUS_TASK_STEP_INVALID && out.endpoint == 2u) {
                got_invalid = true;
                CHECK(out.decode_status == SENSOR_OUT_OF_RANGE);
                CHECK(bus_task_ep_stats(&bt, 2, &es) == BUS_TASK_OK);
                CHECK(es.has_actual_interval_ms == true); /* unchanged */
                CHECK(es.last_actual_interval_ms >= 200u); /* unchanged */
            }
            if (out.kind == BUS_TASK_STEP_IDLE) {
                if (out.next_wake_ms >= BUS_TASK_GATE_CLOSED) {
                    break;
                }
                if (out.next_wake_ms > F.t) {
                    F.t = out.next_wake_ms;
                }
            }
        }
        CHECK(got_invalid == true);
    }
    F.words[3][2][0] = 255u; /* restore valid RH */

    /* Next valid air sample: gap spans the invalid decode (~400 ms) and
     * is RETAINED in the sample, but the quality-degraded span resets the
     * healthy window first (explicit quality-recovery signal; the
     * scheduler has no recovered flag for quality spans) so the spanning
     * gap is EXCLUDED from healthy P95. */
    {
        uint64_t before = r.last[2].captured_ms;
        pump_samples(&bt, &r, 2, r.per_ep[2] + 1u, 200u);
        CHECK(r.per_ep[2] >= 3u);
        CHECK(r.last[2].has_actual_interval_ms == true);
        CHECK(r.last[2].actual_interval_ms >= 400u); /* spans the invalid */
        CHECK(r.last[2].actual_interval_ms <=
              r.last[2].captured_ms - first_ms);
        (void)before;
    }
    CHECK(bus_task_ep_stats(&bt, 2, &es) == BUS_TASK_OK);
    CHECK(es.window_count == 0u); /* reset; spanning gap excluded */
    CHECK(es.window_degraded == false);
    /* Post-recovery valid samples grow the window again, one clean gap
     * per sample (the recovery sample itself is excluded). */
    pump_samples(&bt, &r, 2, r.per_ep[2] + 2u, 200u);
    CHECK(bus_task_ep_stats(&bt, 2, &es) == BUS_TASK_OK);
    CHECK(es.window_count == 2u); /* two post-recovery gaps */
    air_calls = r.per_ep[2];
    (void)air_calls;
    window_gaps = es.window_count;
    (void)window_gaps;
}

/* Parameter/invalid transactions must not feed the healthy window: fill
 * an air window entirely with valid gaps, then verify count == samples-1
 * (first sample has no gap) with no extra entries from transport events. */
static void test_window_only_valid_gaps(void)
{
    bus_task_t bt;
    sink_rec_t r;
    bus_task_config_t cfg = bus_task_config_default();
    bus_task_ep_stats_t es;
    unsigned i;

    setup(&bt, &r, &cfg);
    F.words[3][2][0] = 255u;
    F.words[3][2][1] = 0xFF9Au;
    pump_samples(&bt, &r, 2, 12u, 400u);
    CHECK(bus_task_ep_stats(&bt, 2, &es) == BUS_TASK_OK);
    CHECK(es.samples == 12u);
    CHECK(es.window_count == 11u); /* sample 1 has no gap; no transport gaps */
    /* Light endpoints ran FC42 phases in the same period and none of
     * those transactions polluted their own windows either. */
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        CHECK(bus_task_ep_stats(&bt, i, &es) == BUS_TASK_OK);
        if (es.samples > 0u) {
            CHECK(es.window_count == es.samples - 1u);
        } else {
            CHECK(es.window_count == 0u);
        }
    }
}

/* ---------------- backoff + recovery metadata ---------------- */

static void test_backoff_recovery(void)
{
    bus_task_t bt;
    sink_rec_t r;
    bus_task_config_t cfg = bus_task_config_default();
    bus_task_step_out_t out;
    bus_task_ep_stats_t es;
    uint64_t backoff_due = 0u;
    uint64_t completed = 0u;
    unsigned failures = 0u;
    unsigned i;
    bool recovered = false;

    cfg.late_bound_ms = 1000u; /* timed: channel reopens before 5 s probe */
    setup(&bt, &r, &cfg);
    pump_samples(&bt, &r, 2, 2u, 80u);

    /* Three consecutive failed air probes -> 5 s backoff. */
    for (i = 0u; i < 400u && failures < 3u; i++) {
        out = step_target(&bt, 2u, OV_TIMEOUT);
        if (out.kind == BUS_TASK_STEP_FAILURE && out.endpoint == 2u) {
            failures++;
            if (failures == 3u) {
                CHECK(out.completion.entered_backoff == true);
                CHECK(out.completion.in_backoff == true);
                CHECK(out.completion.fail_streak == 3u);
                backoff_due = out.completion.next_due_ms;
                completed = F.t;
            }
        }
        if (out.kind == BUS_TASK_STEP_IDLE && out.has_next_wake_ms &&
            out.next_wake_ms < BUS_TASK_GATE_CLOSED &&
            out.next_wake_ms > F.t) {
            F.t = out.next_wake_ms;
        }
    }
    CHECK(failures == 3u);
    CHECK(backoff_due == completed + BUS_SCHED_BACKOFF_MS);
    CHECK(bus_task_ep_stats(&bt, 2, &es) == BUS_TASK_OK);
    CHECK(es.in_backoff == true && es.fail_streak == 3u);

    /* Recovery: valid probe clears streak, resets the admission window and
     * excludes the fault-spanning gap. */
    for (i = 0u; i < 600u && !recovered; i++) {
        out = pump(&bt, 400u);
        if (out.kind == BUS_TASK_STEP_SAMPLE && out.endpoint == 2u &&
            out.completion.recovered) {
            recovered = true;
            CHECK(out.completion.fail_streak == 0u);
            CHECK(out.completion.in_backoff == false);
            CHECK(out.completion.has_gap_ms == true);
            CHECK(out.completion.gap_ms > 200u); /* spans the fault */
            /* Recovery gap resets the window and is excluded; the fault
             * span is NOT in the healthy sample cadence baseline either:
             * the emitted sample still reports the true elapsed gap. */
            CHECK(out.sample.has_actual_interval_ms == true);
            CHECK(out.sample.actual_interval_ms >= out.completion.gap_ms -
                  1u);
            CHECK(bus_task_ep_stats(&bt, 2, &es) == BUS_TASK_OK);
            CHECK(es.window_count == 0u); /* reset, recovery gap excluded */
            CHECK(es.window_degraded == false);
            CHECK(es.fail_streak == 0u && es.in_backoff == false);
        }
        if (out.kind == BUS_TASK_STEP_IDLE &&
            out.next_wake_ms >= BUS_TASK_GATE_CLOSED) {
            break;
        }
    }
    CHECK(recovered == true);
}

/* ---------------- sink refusal: bounded, nonblocking ---------------- */

static void test_sink_refusal(void)
{
    bus_task_t bt;
    sink_rec_t r;
    bus_task_config_t cfg = bus_task_config_default();
    bus_task_step_out_t out;
    bus_task_ep_stats_t es;
    unsigned total_samples = 0u;
    unsigned full_seen = 0u;
    size_t i;

    setup(&bt, &r, &cfg);
    r.refuse_next = 2;
    /* Drive until two refusals happened. */
    for (i = 0u; i < 400u && full_seen < 2u; i++) {
        out = pump(&bt, 400u);
        if (out.kind == BUS_TASK_STEP_SAMPLE) {
            CHECK(r.t_seen == out.sample.completed_ms); /* no sink wait */
            if (out.sink == BUS_TASK_SINK_FULL) {
                full_seen++;
            }
        }
        if (out.kind == BUS_TASK_STEP_IDLE &&
            out.next_wake_ms >= BUS_TASK_GATE_CLOSED) {
            break;
        }
    }
    CHECK(full_seen == 2u);
    /* Exactly one sink call per valid sample; refusals counted, not retried. */
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        CHECK(bus_task_ep_stats(&bt, i, &es) == BUS_TASK_OK);
        total_samples += (unsigned)es.samples;
        CHECK(r.per_ep[i] == (unsigned)es.samples);
    }
    CHECK(r.calls == total_samples);
    CHECK(bus_task_ep_stats(&bt, 0, &es) == BUS_TASK_OK);
    /* Refusals are distributed over whichever endpoints emitted first. */
    {
        unsigned full_total = 0u;
        for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
            CHECK(bus_task_ep_stats(&bt, i, &es) == BUS_TASK_OK);
            full_total += (unsigned)es.sink_full;
        }
        CHECK(full_total == 2u);
    }
    /* Delivery resumes without any retry of the refused samples. */
    (void)pump(&bt, 60u);
    CHECK(r.calls > total_samples);
}

/* ---------------- no catch-up burst / one transaction per step ---------- */

static void test_no_burst(void)
{
    bus_task_t bt;
    sink_rec_t r;
    bus_task_config_t cfg = bus_task_config_default();
    bus_task_step_out_t out;
    unsigned tx_before;

    setup(&bt, &r, &cfg);
    pump_samples(&bt, &r, 2, 1u, 60u);
    F.t += 10000u; /* long idle: many missed windows */
    tx_before = F.tx_count;
    out = step(&bt);
    CHECK(out.kind != BUS_TASK_STEP_IDLE);
    CHECK(F.tx_count == tx_before + 1u); /* exactly one transaction */
    /* Overrun collapse: next due is completion + accepted, never a burst of
     * made-up windows. */
    CHECK(out.completion.next_due_ms == F.t + out.completion.accepted_interval_ms);
    tx_before = F.tx_count;
    out = step(&bt);
    CHECK(F.tx_count <= tx_before + 1u);
}

/* ---------------- measured diagnostics snapshot ---------------- */

static void test_stats_snapshot_and_timing(void)
{
    bus_task_t bt;
    bus_task_t before;
    sink_rec_t r;
    bus_task_config_t cfg = bus_task_config_default();
    bus_task_stats_snapshot_t snapshot;
    bus_task_step_out_t out;

    setup(&bt, &r, &cfg);
    pump_samples(&bt, &r, 0u, 1u, 100u);
    CHECK(r.last[0].has_transaction_timing == true);
    CHECK(r.last[0].transaction_start_ms <
          r.last[0].transaction_completed_ms);
    CHECK(r.last[0].transaction_completed_ms <= r.last[0].captured_ms);
    before = bt;
    CHECK(bus_task_stats_snapshot(&bt, F.t, &snapshot) == BUS_TASK_OK);
    CHECK(memcmp(&before, &bt, sizeof(bt)) == 0);
    CHECK(snapshot.steps >= 3u);
    CHECK(snapshot.ep[0].samples == 1u);
    CHECK(snapshot.chan[1].timing.transactions >= 3u);
    CHECK(snapshot.chan[1].timing.busy_us > 0u);
    CHECK(snapshot.chan[1].timing.has_last == true);

    out = force_fail(&bt, 0u, OV_TIMEOUT, 200u);
    CHECK(out.kind == BUS_TASK_STEP_FAILURE);
    before = bt;
    CHECK(bus_task_stats_snapshot(&bt, F.t, &snapshot) == BUS_TASK_OK);
    CHECK(memcmp(&before, &bt, sizeof(bt)) == 0);
    CHECK(snapshot.chan[1].quarantine_hard == true);
    CHECK(snapshot.chan[1].gate_closed == false);
    CHECK(snapshot.chan[1].uart.rx_timeout == 1u);
    CHECK(snapshot.chan[1].late_bound_ms == 0u);
    CHECK(snapshot.chan[1].timing.transactions >= 4u);

    bt.channel_timing[2].busy_us = 9007199254740991ULL;
    bt.channel_timing[2].saturated = false;
    pump_samples(&bt, &r, 2u, r.per_ep[2] + 1u, 100u);
    CHECK(bus_task_stats_snapshot(&bt, F.t, &snapshot) == BUS_TASK_OK);
    CHECK(snapshot.chan[2].timing.busy_us == 9007199254740991ULL);
    CHECK(snapshot.chan[2].timing.saturated == true);
    CHECK(snapshot.ep[0].sink_full == 0u);
}

/* ---------------- admission plan / capacity / explicit readmit ---------- */

static void test_admission_readmit(void)
{
    bus_task_t bt;
    sink_rec_t r;
    bus_task_config_t cfg = bus_task_config_default();
    bus_task_ep_stats_t es;
    bus_task_stats_snapshot_t snapshot;
    size_t changed = 0u;
    uint64_t events_before;
    unsigned i;

    /* Overloaded 100 ms target: plan raises every period (common increment
     * 49 -> 149 ms with the labeled synthetic occupation/budget). */
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        cfg.ep[i].configured_interval_ms = 100u;
    }
    setup(&bt, &r, &cfg);
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        CHECK(bus_task_ep_stats(&bt, i, &es) == BUS_TASK_OK);
        CHECK(es.accepted_interval_ms == 149u);
    }

    /* Sustained overage: inflate the clock so actual gaps far exceed the
     * admitted period; windows fill and latch capacity events. Periods
     * must NOT grow automatically. */
    for (i = 0u; i < 260u; i++) {
        F.t += 400u;
        (void)pump(&bt, 400u);
    }
    CHECK(bt.capacity_events >= 1u);
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        CHECK(bus_task_ep_stats(&bt, i, &es) == BUS_TASK_OK);
        CHECK(es.accepted_interval_ms == 149u); /* no automatic growth */
        CHECK(es.window_full == true);
        CHECK(es.has_p95 == true && es.p95_ms > 149u);
    }
    CHECK(bus_task_stats_snapshot(&bt, F.t, &snapshot) == BUS_TASK_OK);
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        CHECK(snapshot.ep[i].window_full == true);
        CHECK(snapshot.ep[i].has_p95 == true);
        CHECK(snapshot.ep[i].p95_ms > 149u);
    }

    /* Explicit caller policy: relax the configured target, then readmit. */
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        bt.cfg.ep[i].configured_interval_ms = 2000u;
    }
    CHECK(bus_task_readmit(&bt, F.t, &changed) == BUS_TASK_OK);
    CHECK(changed == BUS_TASK_ENDPOINTS);
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        CHECK(bus_task_ep_stats(&bt, i, &es) == BUS_TASK_OK);
        CHECK(es.accepted_interval_ms == 2000u);
        CHECK(es.window_count == 0u); /* windows reset on re-admission */
        CHECK(es.capacity_pending == false);
    }
    /* Normal cadence afterwards: no new capacity events. */
    events_before = bt.capacity_events;
    for (i = 0u; i < 40u; i++) {
        (void)pump(&bt, 400u);
    }
    CHECK(bt.capacity_events == events_before);
    /* Unchanged config -> no change, no mutation of periods. */
    CHECK(bus_task_readmit(&bt, F.t, &changed) == BUS_TASK_OK);
    CHECK(changed == 0u);
    CHECK(bus_task_readmit(&bt, bt.last_now_ms - 1u, &changed) ==
          BUS_TASK_ERR_TIME);
    CHECK(bus_task_readmit(NULL, F.t, &changed) == BUS_TASK_ERR_NULL);
}

/* ---------------- time safety ---------------- */

static void test_time_error(void)
{
    bus_task_t bt;
    sink_rec_t r;
    bus_task_config_t cfg = bus_task_config_default();
    bus_task_step_out_t out;
    bus_task_step_out_t sentinel;

    setup(&bt, &r, &cfg);
    memset(&sentinel, SENT, sizeof(sentinel));
    memcpy(&out, &sentinel, sizeof(out));
    CHECK(bus_task_step(&bt, 999u, &out) == BUS_TASK_ERR_TIME);
    CHECK(memcmp(&out, &sentinel, sizeof(out)) == 0);
    CHECK(F.tx_count == 0u);
    CHECK(bus_task_step(NULL, 1000u, &out) == BUS_TASK_ERR_NULL);
    CHECK(bus_task_step(&bt, 1000u, NULL) == BUS_TASK_ERR_NULL);
}

/* ---------------- names / pins ---------------- */

static void test_names(void)
{
    CHECK(strcmp(bus_task_status_str(BUS_TASK_OK), "OK") == 0);
    CHECK(strcmp(bus_task_status_str(BUS_TASK_ERR_TIME), "ERR_TIME") == 0);
    CHECK(bus_task_status_str((bus_task_status_t)99) != NULL);
}

typedef char w3_bt_count_ok[(BUS_TASK_ENDPOINTS == 5u) ? 1 : -1];
typedef char w3_bt_gate_ok[(BUS_TASK_GATE_CLOSED == UINT64_MAX) ? 1 : -1];

int main(void)
{
    test_init_validation();
    test_fc42_plan_and_cross_channel();
    test_decode_values();
    test_repeated_identical();
    test_first_sample_gap_not_seeded();
    test_invalid_span_gap();
    test_window_only_valid_gaps();
    test_malformed_isolation();
    test_timeout_quarantine_gating();
    test_backoff_recovery();
    test_sink_refusal();
    test_no_burst();
    test_stats_snapshot_and_timing();
    test_admission_readmit();
    test_time_error();
    test_names();

    /* Global read-only invariant across every scenario. */
    CHECK(count_func(0x03u) + count_func(0x42u) == F.nlog);

    printf("sizeof(bus_task_t)=%zu bytes (caller-owned, no heap)\n",
           sizeof(bus_task_t));
    printf("%d checks, %d failed\n", s_run, s_fail);
    if (s_fail == 0) {
        printf("BUS_TASK HOST TESTS: PASS\n");
    }
    return s_fail == 0 ? 0 : 1;
}
