/*
 * bus_task - sole-owner acquisition composition implementation.
 * See bus_task.h for the design contract (§2/§4.2-§4.3/§5.1/§5.2/§9.2).
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "bus_task.h"

#include <string.h>

#ifdef ESP_PLATFORM
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#endif

/* Fixed endpoint map (§4.3). Validated at init; never written to devices. */
typedef struct {
    uint8_t channel;
    uint8_t addr;
    sensor_driver_id_t driver;
    uint16_t start_reg;
    uint16_t reg_count;
} map_entry_t;

static const map_entry_t MAP[BUS_TASK_ENDPOINTS] = {
    { 2u, 1u, SENSOR_DRIVER_MT_LIGHT, 0x000Au, 1u },           /* light-1 J9 */
    { 2u, 3u, SENSOR_DRIVER_MT_LIGHT, 0x000Au, 1u },           /* light-2 J9 */
    { 3u, 2u, SENSOR_DRIVER_TASTEK_TH, 0x0000u, 2u },          /* air-th J11 */
    { 3u, 1u, SENSOR_DRIVER_CO2_U16_CANDIDATE, 0x0000u, 1u },  /* co2-1 J11 */
    { 3u, 4u, SENSOR_DRIVER_MT40_SOIL_CANDIDATE, 0x0002u, 2u } /* soil J11 */
};

const char *bus_task_status_str(bus_task_status_t st)
{
    switch (st) {
    case BUS_TASK_OK:         return "OK";
    case BUS_TASK_ERR_NULL:   return "ERR_NULL";
    case BUS_TASK_ERR_ARGS:   return "ERR_ARGS";
    case BUS_TASK_ERR_TIME:   return "ERR_TIME";
    case BUS_TASK_ERR_STATE:  return "ERR_STATE";
    default:                  return "ERR_UNKNOWN";
    }
}

bus_task_config_t bus_task_config_default(void)
{
    bus_task_config_t c;
    size_t i;
    static const uint64_t occ[BUS_TASK_ENDPOINTS] = {
        23000u, 23000u, 25000u, 23000u, 25000u
    };

    memset(&c, 0, sizeof(c));
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        c.ep[i].configured_interval_ms = 200u; /* §2 default target */
        c.ep[i].device_min_interval_ms = 100u; /* labeled ASSUMPTION */
        c.ep[i].occupation_us = occ[i];        /* labeled SYNTHETIC estimate */
    }
    c.limit_permille = 800u;   /* labeled ASSUMPTION incl. headroom */
    c.max_admitted_ms = 60000u;/* §2 configurable ceiling */
    c.sustain_threshold = 3u;  /* labeled ASSUMPTION */
    c.co2_limit_ppm = 10000u;  /* §5.2 software bound */
    c.owner_id = 1u;
    c.rx_timeout_ms = BUS_UART_RX_TIMEOUT_DEFAULT_MS;
    c.tx_timeout_ms = BUS_UART_TX_TIMEOUT_DEFAULT_MS;
    c.trailing_wait_ms = BUS_UART_TRAILING_WAIT_DEFAULT_MS;
    c.pre_tx_quiet_max_ms = BUS_UART_PRE_TX_QUIET_MAX_DEFAULT_MS;
    c.late_bound_ms = 0u; /* fail closed until trusted maintenance clear */
    return c;
}

/* ---- validation ---- */

static bool cfg_valid(const bus_task_config_t *c)
{
    size_t i;

    if (c == NULL) {
        return false;
    }
    if (c->limit_permille == 0u || c->limit_permille > 1000u ||
        c->max_admitted_ms == 0u || c->sustain_threshold == 0u ||
        c->co2_limit_ppm > 10000u || c->owner_id == 0u) {
        return false;
    }
    if (c->rx_timeout_ms < MODBUS_RSP_TIMEOUT_MIN_MS ||
        c->rx_timeout_ms > MODBUS_RSP_TIMEOUT_MAX_MS ||
        c->tx_timeout_ms == 0u || c->trailing_wait_ms == 0u ||
        c->pre_tx_quiet_max_ms < BUS_UART_T35_WAIT_MS) {
        return false;
    }
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        if (c->ep[i].configured_interval_ms == 0u ||
            c->ep[i].device_min_interval_ms == 0u ||
            c->ep[i].occupation_us == 0u ||
            c->ep[i].occupation_us > UINT64_MAX / 1000u) {
            return false;
        }
    }
    return true;
}

/* ---- gate sync ---- */

static void sync_gates(bus_task_t *bt, uint64_t now_ms)
{
    uint8_t ch;
    for (ch = 1u; ch <= BUS_UART_CHAN_MAX; ch++) {
        bool hard = false;
        bool active = false;
        uint64_t until = 0u;
        uint64_t gate;
        if (bus_uart_quarantine_info(&bt->uart, ch, now_ms, &hard, &active,
                                     &until) != BUS_UART_OK) {
            continue; /* cannot happen for an initialized UART */
        }
        gate = hard ? BUS_TASK_GATE_CLOSED : (active ? until : 0u);
        (void)bus_schedule_set_channel_gate(&bt->sched, ch, gate);
    }
}

static uint64_t saturating_add_js(uint64_t left, uint64_t right)
{
    const uint64_t js_max = 9007199254740991ULL;

    if (right > js_max) {
        return js_max;
    }
    if (left > js_max - right) {
        return js_max;
    }
    return left + right;
}

static void observe_channel_timing(bus_task_t *bt, uint8_t channel,
                                   uint64_t start_ms, uint64_t complete_ms)
{
    bus_task_channel_timing_t *timing;

    if (channel == 0u || channel > BUS_UART_CHAN_MAX ||
        complete_ms < start_ms) {
        return;
    }
    timing = &bt->channel_timing[channel - 1u];
    if (timing->transactions == 9007199254740991ULL) {
        timing->saturated = true;
        return;
    }
    timing->transactions++;
    timing->last_start_ms = start_ms;
    timing->last_complete_ms = complete_ms;
    timing->has_last = true;
    if (timing->busy_us == 9007199254740991ULL) {
        timing->saturated = true;
    } else {
        const uint64_t elapsed_ms = complete_ms - start_ms;
        const uint64_t elapsed_us =
            elapsed_ms > (9007199254740991ULL / 1000u)
                ? 9007199254740991ULL
                : elapsed_ms * 1000u;
        timing->busy_us = saturating_add_js(timing->busy_us, elapsed_us);
        if (timing->busy_us == 9007199254740991ULL) {
            timing->saturated = true;
        }
    }
}

/* ---- admission observation ---- */

/* Transport-completion observation: mirror the scheduler event into the
 * admission module WITHOUT adding a window gap (the composition calls
 * this for every completed transaction so failures freeze the baseline
 * and recoveries reset the window, §9.2). Only bus_admission_observe on a
 * valid event with a gap appends one, and the composition feeds it
 * exclusively from valid sample events (see observe_sample below). */
static void observe_transport(bus_task_t *bt,
                              const bus_sched_completion_t *comp,
                              bus_task_step_out_t *out)
{
    bus_sched_completion_t neutral;
    bool latched = false;

    neutral = *comp;
    neutral.has_gap_ms = false; /* transport event: no sample gap */
    neutral.gap_ms = 0u;
    (void)bus_admission_observe(&bt->adm, &neutral, &latched);
    out->completion = *comp;
    out->capacity_event = latched;
    if (latched) {
        bt->capacity_events++;
    }
}

/* Valid-sample observation: the SAMPLE-CADENCE gap (since the last valid
 * sample, spanning parameters/invalids/faults) feeds the healthy window —
 * NOT the scheduler's transport gap, which also spans FC42 parameter
 * transactions. recover forces the admission recovery reset for
 * quality-degraded spans (the scheduler has no recovered flag for them);
 * transport recoveries keep comp->recovered. Either way a fault/quality-
 * spanning first gap resets the window and is excluded (§9.2). */
static void observe_sample(bus_task_t *bt,
                           const bus_sched_completion_t *comp,
                           bool has_sample_gap, uint64_t sample_gap,
                           bool recover, bus_task_step_out_t *out)
{
    bus_sched_completion_t ev = *comp;
    bool latched = false;
    ev.has_gap_ms = has_sample_gap;
    ev.gap_ms = sample_gap;
    ev.recovered = recover || comp->recovered;
    (void)bus_admission_observe(&bt->adm, &ev, &latched);
    out->completion = *comp;
    out->capacity_event = latched;
    if (latched) {
        bt->capacity_events++;
    }
}

/* ---- init ---- */

bus_task_status_t bus_task_init(bus_task_t *bt, const bus_task_config_t *cfg,
                                const bus_uart_ops_t *uart_ops,
                                bus_task_sink_fn sink, void *sink_ctx,
                                uint64_t now_ms)
{
    bus_adm_endpoint_t aeps[BUS_TASK_ENDPOINTS];
    bus_admission_plan_t plan;
    bus_sched_endpoint_cfg_t scfgs[BUS_TASK_ENDPOINTS];
    uint32_t accepted[BUS_TASK_ENDPOINTS];
    bus_uart_config_t ucfg;
    bus_uart_t luart;
    bus_schedule_t lsched;
    bus_admission_t ladm;
    sensor_profile_t lprof[BUS_TASK_ENDPOINTS];
    size_t i;

    if (bt == NULL || cfg == NULL || uart_ops == NULL || sink == NULL) {
        return BUS_TASK_ERR_NULL;
    }
    if (!cfg_valid(cfg)) {
        return BUS_TASK_ERR_ARGS;
    }

    /* Startup/re-admission math (§9.2): floor at max(configured, device
     * floor), preserve fitting periods, else the smallest common increment
     * under the caller budget/ceiling. */
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        aeps[i].configured_interval_ms = cfg->ep[i].configured_interval_ms;
        aeps[i].device_min_interval_ms = cfg->ep[i].device_min_interval_ms;
        aeps[i].occupation_us = cfg->ep[i].occupation_us;
    }
    if (bus_admission_plan(aeps, BUS_TASK_ENDPOINTS, cfg->limit_permille,
                           cfg->max_admitted_ms, &plan) != BUS_ADM_OK) {
        return BUS_TASK_ERR_ARGS; /* infeasible explicit configuration */
    }
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        accepted[i] = plan.accepted_interval_ms[i];
        if (now_ms > UINT64_MAX - accepted[i]) {
            return BUS_TASK_ERR_ARGS; /* scheduler due would overflow */
        }
    }

    ucfg = bus_uart_config_default();
    ucfg.owner_id = cfg->owner_id;
    ucfg.rx_timeout_ms = cfg->rx_timeout_ms;
    ucfg.tx_timeout_ms = cfg->tx_timeout_ms;
    ucfg.trailing_wait_ms = cfg->trailing_wait_ms;
    ucfg.pre_tx_quiet_max_ms = cfg->pre_tx_quiet_max_ms;
    ucfg.late_bound_ms = cfg->late_bound_ms;

    /* Compose into locals first so any failure leaves *bt untouched. */
    if (bus_uart_init(&luart, uart_ops, &ucfg) != BUS_UART_OK) {
        return BUS_TASK_ERR_STATE; /* DE driver command failed */
    }
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        scfgs[i].channel = MAP[i].channel;
        scfgs[i].addr = MAP[i].addr;
        scfgs[i].configured_interval_ms = cfg->ep[i].configured_interval_ms;
        scfgs[i].device_min_interval_ms = cfg->ep[i].device_min_interval_ms;
        scfgs[i].accepted_interval_ms = accepted[i];
    }
    if (bus_schedule_init(&lsched, scfgs, BUS_TASK_ENDPOINTS, now_ms) !=
        BUS_SCHED_OK) {
        return BUS_TASK_ERR_STATE;
    }
    if (bus_admission_init(&ladm, BUS_TASK_ENDPOINTS, accepted,
                           cfg->sustain_threshold) != BUS_ADM_OK) {
        return BUS_TASK_ERR_STATE;
    }
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        int r;
        switch (MAP[i].driver) {
        case SENSOR_DRIVER_MT_LIGHT:
            r = sensor_profile_init_light(&lprof[i], MAP[i].channel,
                                          MAP[i].addr);
            break;
        case SENSOR_DRIVER_TASTEK_TH:
            r = sensor_profile_init_tastek(&lprof[i], MAP[i].channel,
                                           MAP[i].addr);
            break;
        case SENSOR_DRIVER_CO2_U16_CANDIDATE:
            r = sensor_profile_init_co2(&lprof[i], MAP[i].channel,
                                        MAP[i].addr, cfg->co2_limit_ppm);
            break;
        default:
            r = sensor_profile_init_soil(&lprof[i], MAP[i].channel,
                                         MAP[i].addr);
            break;
        }
        if (r != 0) {
            return BUS_TASK_ERR_STATE; /* fixed map is statically valid */
        }
    }

    memset(bt, 0, sizeof(*bt));
    bt->cfg = *cfg;
    bt->uart = luart;
    bt->sched = lsched;
    bt->adm = ladm;
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        bt->ep[i].profile = lprof[i];
        bt->ep[i].phase = (MAP[i].driver == SENSOR_DRIVER_MT_LIGHT)
                              ? BUS_TASK_PHASE_RANGE
                              : BUS_TASK_PHASE_SAMPLE;
    }
    bt->sink = sink;
    bt->sink_ctx = sink_ctx;
    bt->last_now_ms = now_ms;
    bt->initialized = true;
    return BUS_TASK_OK;
}

/* ---- one step ---- */

static bus_task_status_t fail_completion(bus_task_t *bt,
                                         bus_task_step_out_t *out,
                                         uint64_t completed_ms,
                                         bus_uart_status_t us,
                                         modbus_status_t ms,
                                         uint8_t exc)
{
    bus_sched_completion_t comp;
    if (bus_schedule_complete(&bt->sched, completed_ms, false, &comp) !=
        BUS_SCHED_OK) {
        return BUS_TASK_ERR_STATE;
    }
    observe_transport(bt, &comp, out); /* failures freeze the baseline */
    out->kind = BUS_TASK_STEP_FAILURE;
    out->uart_status = us;
    out->frame_status = ms;
    out->exception_code = exc;
    bt->ep[out->endpoint].failures++;
    return BUS_TASK_OK;
}

bus_task_status_t bus_task_step(bus_task_t *bt, uint64_t now_ms,
                                bus_task_step_out_t *out)
{
    bus_sched_select_t sel;
    bus_sched_status_t ss;
    bus_uart_status_t us;
    modbus_status_t ms;
    uint8_t frame[BUS_UART_RX_MAX];
    size_t flen = 0u;
    size_t e;
    uint16_t reg;
    uint16_t count;
    uint8_t req[8];
    size_t req_len = 0u;
    uint64_t transaction_start_ms;
    uint64_t completed_ms;
    uint16_t regs[2];
    uint8_t exc = 0u;
    bus_sched_completion_t comp;

    if (bt == NULL || out == NULL) {
        return BUS_TASK_ERR_NULL;
    }
    if (!bt->initialized) {
        return BUS_TASK_ERR_STATE;
    }
    if (now_ms < bt->last_now_ms) {
        return BUS_TASK_ERR_TIME;
    }
    memset(out, 0, sizeof(*out));
    bt->last_now_ms = now_ms;

    sync_gates(bt, now_ms);
    ss = bus_schedule_select(&bt->sched, now_ms, &sel);
    if (ss != BUS_SCHED_OK) {
        return BUS_TASK_ERR_STATE;
    }
    if (!sel.selected) {
        out->kind = BUS_TASK_STEP_IDLE;
        out->has_next_wake_ms = sel.has_next_wake_ms;
        out->next_wake_ms = sel.next_wake_ms;
        return BUS_TASK_OK;
    }

    e = sel.endpoint;
    out->endpoint = e;
    out->channel = sel.channel;
    out->addr = sel.addr;
    reg = MAP[e].start_reg;
    count = MAP[e].reg_count;

    /* Build the canonical read-only request for this endpoint's phase.
     * Light endpoints need their independent FC42 parameters before the
     * first sample (§5.2); parameters are never inferred from readings. */
    if (bt->ep[e].phase == BUS_TASK_PHASE_RANGE) {
        if (bus_uart_build_mt42_req(req, sizeof(req), sel.addr,
                                    MODBUS_MT_REG_RANGE, &req_len) !=
            MODBUS_OK) {
            return BUS_TASK_ERR_STATE;
        }
    } else if (bt->ep[e].phase == BUS_TASK_PHASE_CORRECTION) {
        if (bus_uart_build_mt42_req(req, sizeof(req), sel.addr,
                                    MODBUS_MT_REG_CORRECTION, &req_len) !=
            MODBUS_OK) {
            return BUS_TASK_ERR_STATE;
        }
    } else {
        if (bus_uart_build_fc03_req(req, sizeof(req), sel.addr, reg, count,
                                    &req_len) != MODBUS_OK) {
            return BUS_TASK_ERR_STATE;
        }
    }

    bt->steps++;
    transaction_start_ms = bt->uart.ops.now_ms(bt->uart.ops.ctx);
    us = bus_uart_transact(&bt->uart, bt->cfg.owner_id, sel.channel, req,
                           req_len, frame, sizeof(frame), &flen);
    completed_ms = bt->uart.ops.now_ms(bt->uart.ops.ctx);
    observe_channel_timing(bt, sel.channel, transaction_start_ms,
                           completed_ms);

    if (us != BUS_UART_OK) {
        /* One transaction per step; the accepted scheduler defers the next
         * probe (no in-place retry) and counts the streak/backoff. A fresh
         * quarantine is picked up by the gate sync at the next step. */
        return fail_completion(bt, out, completed_ms, us, MODBUS_OK, 0u);
    }

    if (bt->ep[e].phase == BUS_TASK_PHASE_SAMPLE) {
        sensor_sample_t smp;
        sensor_status_t ps;

        ms = modbus_parse_fc03_rsp(frame, flen, sel.addr, count, regs, 2u,
                                   &exc);
        if (ms == MODBUS_EXCEPTION) {
            /* Valid exception frame: the device refused the read. Failure
             * path (deferred probe / backoff), no sample. */
            return fail_completion(bt, out, completed_ms, BUS_UART_OK, ms,
                                   exc);
        }
        if (ms != MODBUS_OK) {
            /* Defensive: bus_uart already validated the frame. */
            return fail_completion(bt, out, completed_ms, BUS_UART_OK, ms,
                                   0u);
        }
        ps = sensor_profile_decode(&bt->ep[e].profile, regs, count, &smp);
        if (bus_schedule_complete(&bt->sched, completed_ms, true, &comp) !=
            BUS_SCHED_OK) {
            return BUS_TASK_ERR_STATE;
        }
        out->frame_status = MODBUS_OK;

        if (ps != SENSOR_OK) {
            /* Quality-invalid decode: the transport stays healthy (the
             * valid completion drives scheduling/backoff) but NO sample
             * exists — no sample-gap seeding, no admission-window gap. The
             * span is marked so the next valid sample resets the healthy
             * window (the scheduler has no recovered flag for quality). */
            observe_transport(bt, &comp, out);
            bt->ep[e].quality_span = true;
            out->kind = BUS_TASK_STEP_INVALID;
            out->decode_status = ps;
            bt->ep[e].invalids++;
            return BUS_TASK_OK;
        }
        {
            bus_task_sample_t *s = &out->sample;
            uint64_t gap = 0u;
            bool has_gap = false;
            bool quality_recover = bt->ep[e].quality_span;
            /* Sample cadence (§9.2): gap since the LAST VALID SAMPLE of
             * this endpoint — parameter transactions and invalid decodes
             * never seeded the baseline, so this spans them. */
            if (bt->ep[e].has_last_sample_ms) {
                has_gap = true;
                gap = completed_ms - bt->ep[e].last_sample_ms;
            }
            bt->ep[e].has_last_sample_ms = true;
            bt->ep[e].last_sample_ms = completed_ms;
            bt->ep[e].has_last_sample_gap = has_gap;
            bt->ep[e].last_sample_gap_ms = gap;
            bt->ep[e].quality_span = false; /* span resolved by this sample */

            /* Feed the healthy window with the SAMPLE gap (not the
             * scheduler's transport gap, which also spans FC42). A
             * quality-degraded span synthesizes the recovery reset so the
             * window clears and the spanning gap stays out of healthy
             * P95; transport recoveries keep comp->recovered (§9.2). */
            observe_sample(bt, &comp, has_gap, gap, quality_recover, out);

            memset(s, 0, sizeof(*s));
            s->endpoint = e;
            s->channel = sel.channel;
            s->addr = sel.addr;
            s->driver = MAP[e].driver;
            s->candidate = smp.candidate;
            s->seq = bt->ep[e].seq + 1u;
            s->captured_ms = completed_ms;
            s->completed_ms = completed_ms;
            s->accepted_interval_ms = comp.accepted_interval_ms;
            s->has_actual_interval_ms = has_gap;
            s->actual_interval_ms = gap;
            s->schedule_lag_ms = comp.lag_ms;
            s->has_transaction_timing = true;
            s->transaction_start_ms = transaction_start_ms;
            s->transaction_completed_ms = completed_ms;
            s->raw[0] = regs[0];
            s->raw_count = count;
            if (count > 1u) {
                s->raw[1] = regs[1];
            }
            s->sample = smp;
            /* Exactly one bounded nonblocking sink call per valid sample,
             * including unchanged values (new time, new sequence). */
            out->sink = bt->sink(bt->sink_ctx, s);
            bt->ep[e].seq = s->seq;
            bt->ep[e].samples++;
            if (out->sink != BUS_TASK_SINK_OK) {
                bt->ep[e].sink_full++; /* offline handoff diagnostic */
            }
            out->kind = BUS_TASK_STEP_SAMPLE;
        }
        return BUS_TASK_OK;
    }

    /* MT light parameter phases: independent FC42 range/correction. */
    {
        uint16_t value = 0u;
        uint16_t preg = (bt->ep[e].phase == BUS_TASK_PHASE_RANGE)
                            ? MODBUS_MT_REG_RANGE
                            : MODBUS_MT_REG_CORRECTION;
        sensor_status_t ps;

        ms = modbus_parse_mt42_rsp(frame, flen, sel.addr, preg, &value,
                                   &exc);
        if (ms == MODBUS_EXCEPTION) {
            return fail_completion(bt, out, completed_ms, BUS_UART_OK, ms,
                                   exc);
        }
        if (ms != MODBUS_OK) {
            return fail_completion(bt, out, completed_ms, BUS_UART_OK, ms,
                                   0u);
        }
        ps = sensor_profile_light_param(&bt->ep[e].profile, preg, value);
        if (bus_schedule_complete(&bt->sched, completed_ms, true, &comp) !=
            BUS_SCHED_OK) {
            return BUS_TASK_ERR_STATE;
        }
        /* Parameter transaction: transport-healthy, but it is NOT a
         * sample — no sample-gap seeding, no admission-window gap. */
        observe_transport(bt, &comp, out);
        out->frame_status = MODBUS_OK;
        out->param_reg = preg;
        out->param_value = value;

        if (ps != SENSOR_OK) {
            /* Out-of-spec parameter: profile flag cleared, phase stays —
             * retried on the next due probe, never guessed from samples. */
            out->kind = BUS_TASK_STEP_INVALID;
            out->decode_status = ps;
            bt->ep[e].invalids++;
            return BUS_TASK_OK;
        }
        if (bt->ep[e].phase == BUS_TASK_PHASE_RANGE) {
            bt->ep[e].phase = BUS_TASK_PHASE_CORRECTION;
        } else {
            bt->ep[e].phase = BUS_TASK_PHASE_SAMPLE;
        }
        out->kind = BUS_TASK_STEP_PARAM;
        return BUS_TASK_OK;
    }
}

/* ---- explicit re-admission ---- */

bus_task_status_t bus_task_readmit(bus_task_t *bt, uint64_t now_ms,
                                   size_t *changed)
{
    bus_adm_endpoint_t aeps[BUS_TASK_ENDPOINTS];
    bus_admission_plan_t plan;
    size_t i;
    size_t n = 0u;

    if (bt == NULL) {
        return BUS_TASK_ERR_NULL;
    }
    if (!bt->initialized) {
        return BUS_TASK_ERR_STATE;
    }
    if (now_ms < bt->last_now_ms) {
        return BUS_TASK_ERR_TIME;
    }
    if (!cfg_valid(&bt->cfg)) {
        return BUS_TASK_ERR_ARGS;
    }
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        aeps[i].configured_interval_ms = bt->cfg.ep[i].configured_interval_ms;
        aeps[i].device_min_interval_ms = bt->cfg.ep[i].device_min_interval_ms;
        aeps[i].occupation_us = bt->cfg.ep[i].occupation_us;
    }
    if (bus_admission_plan(aeps, BUS_TASK_ENDPOINTS, bt->cfg.limit_permille,
                           bt->cfg.max_admitted_ms, &plan) != BUS_ADM_OK) {
        return BUS_TASK_ERR_ARGS; /* infeasible after caller adjustment */
    }
    for (i = 0u; i < BUS_TASK_ENDPOINTS; i++) {
        uint32_t cur = bt->sched.ep[i].accepted_interval_ms;
        /* Explicit re-admission also clears any quality-degraded mark. */
        bt->ep[i].quality_span = false;
        if (plan.accepted_interval_ms[i] == cur) {
            continue;
        }
        if (bus_schedule_set_accepted_interval(&bt->sched, i,
                                               plan.accepted_interval_ms[i]) !=
            BUS_SCHED_OK) {
            return BUS_TASK_ERR_STATE;
        }
        if (bus_admission_readmit(&bt->adm, i,
                                  plan.accepted_interval_ms[i]) != BUS_ADM_OK) {
            return BUS_TASK_ERR_STATE;
        }
        n++;
    }
    if (changed != NULL) {
        *changed = n;
    }
    return BUS_TASK_OK;
}

/* ---- maintenance recovery ---- */

bus_task_status_t bus_task_maintenance_clear(bus_task_t *bt, uint8_t channel,
                                             uint64_t now_ms)
{
    if (bt == NULL) {
        return BUS_TASK_ERR_NULL;
    }
    if (!bt->initialized || channel == 0u || channel > BUS_UART_CHAN_MAX) {
        return BUS_TASK_ERR_ARGS;
    }
    if (bus_uart_quarantine_clear(&bt->uart, channel) != BUS_UART_OK) {
        return BUS_TASK_ERR_STATE;
    }
    if (bus_schedule_set_channel_gate(&bt->sched, channel, 0u) !=
        BUS_SCHED_OK) {
        return BUS_TASK_ERR_STATE;
    }
    (void)now_ms; /* timeout history in the UART counters is preserved */
    return BUS_TASK_OK;
}

/* ---- observability ---- */

bus_task_status_t bus_task_ep_stats(const bus_task_t *bt, size_t endpoint,
                                    bus_task_ep_stats_t *out)
{
    const bus_sched_endpoint_t *se;
    const bus_task_ep_state_t *pe;
    bus_adm_window_stats_t ws;

    if (bt == NULL || out == NULL) {
        return BUS_TASK_ERR_NULL;
    }
    if (!bt->initialized || endpoint >= BUS_TASK_ENDPOINTS) {
        return BUS_TASK_ERR_ARGS;
    }
    se = &bt->sched.ep[endpoint];
    pe = &bt->ep[endpoint];
    memset(out, 0, sizeof(*out));
    out->channel = MAP[endpoint].channel;
    out->addr = MAP[endpoint].addr;
    out->driver = MAP[endpoint].driver;
    out->candidate =
        (MAP[endpoint].driver == SENSOR_DRIVER_CO2_U16_CANDIDATE ||
         MAP[endpoint].driver == SENSOR_DRIVER_MT40_SOIL_CANDIDATE);
    out->configured_interval_ms = se->configured_interval_ms;
    out->device_min_interval_ms = se->device_min_interval_ms;
    out->accepted_interval_ms = se->accepted_interval_ms;
    out->next_due_ms = se->next_due_ms;
    out->fail_streak = se->fail_streak;
    out->in_backoff = se->in_backoff;
    out->has_last_lag_ms = se->has_last_lag_ms;
    out->last_lag_ms = se->last_lag_ms;
    /* Sample cadence (§9.2): from the endpoint's valid-sample baseline. */
    out->has_actual_interval_ms = pe->has_last_sample_gap;
    out->last_actual_interval_ms = pe->last_sample_gap_ms;
    out->phase = pe->phase;
    out->params_valid = pe->profile.u.mt_light.params_valid;
    out->range_code = pe->profile.u.mt_light.range_code;
    out->correction = pe->profile.u.mt_light.correction;
    out->samples = pe->samples;
    out->invalids = pe->invalids;
    out->failures = pe->failures;
    out->sink_full = pe->sink_full;
    if (bus_admission_window_stats(&bt->adm, endpoint, &ws) == BUS_ADM_OK) {
        out->window_count = ws.count;
        out->window_full = ws.full;
        out->window_degraded = ws.degraded;
        out->has_p95 = ws.has_p95;
        out->p95_ms = ws.p95_ms;
        out->capacity_pending = ws.event_pending;
        out->window_events = ws.events_emitted;
    }
    return BUS_TASK_OK;
}

bus_task_status_t bus_task_chan_stats(const bus_task_t *bt, uint8_t channel,
                                      uint64_t now_ms,
                                      bus_task_chan_stats_t *out)
{
    if (bt == NULL || out == NULL) {
        return BUS_TASK_ERR_NULL;
    }
    if (!bt->initialized || channel == 0u || channel > BUS_UART_CHAN_MAX) {
        return BUS_TASK_ERR_ARGS;
    }
    memset(out, 0, sizeof(*out));
    if (bus_uart_stats(&bt->uart, channel, &out->uart) != BUS_UART_OK) {
        return BUS_TASK_ERR_STATE;
    }
    if (bus_uart_quarantine_info(&bt->uart, channel, now_ms,
                                 &out->quarantine_hard, &out->quarantine_active,
                                 &out->quarantine_until_ms) != BUS_UART_OK) {
        return BUS_TASK_ERR_STATE;
    }
    out->gate_closed =
        bt->sched.gate_ms[channel - 1u] >= BUS_TASK_GATE_CLOSED;
    out->late_bound_ms = bt->cfg.late_bound_ms;
    out->timing = bt->channel_timing[channel - 1u];
    return BUS_TASK_OK;
}

bus_task_status_t bus_task_stats_snapshot(const bus_task_t *bt,
                                          uint64_t now_ms,
                                          bus_task_stats_snapshot_t *out)
{
    size_t endpoint;
    size_t channel;

    if (bt == NULL || out == NULL) {
        return BUS_TASK_ERR_NULL;
    }
    if (!bt->initialized) {
        return BUS_TASK_ERR_STATE;
    }
    memset(out, 0, sizeof(*out));
    out->now_ms = now_ms;
    out->steps = bt->steps;
    out->capacity_events = bt->capacity_events;
    for (endpoint = 0u; endpoint < BUS_TASK_ENDPOINTS; endpoint++) {
        if (bus_task_ep_stats(bt, endpoint, &out->ep[endpoint]) !=
            BUS_TASK_OK) {
            return BUS_TASK_ERR_STATE;
        }
    }
    for (channel = 1u; channel <= BUS_UART_CHAN_MAX; channel++) {
        if (bus_task_chan_stats(bt, (uint8_t)channel, now_ms,
                                &out->chan[channel - 1u]) != BUS_TASK_OK) {
            return BUS_TASK_ERR_STATE;
        }
    }
    return BUS_TASK_OK;
}

#ifdef ESP_PLATFORM

/* ---- optional FreeRTOS wrapper (compile-verified; no auto-start) ---- */

/* Worker-side wait: consumes ONE notification. Used both for bounded
 * sleeps and for the indefinite all-gated wait. */
static void worker_wait(bus_task_esp_t *t, uint32_t timeout_ticks)
{
    (void)ulTaskNotifyTake(pdTRUE, timeout_ticks);
}

/* Worker exit: set the EXIT bit (value 0) on the owner's notification so
 * only the owner's xTaskNotifyWait handshake consumes it; unrelated
 * default notifications to the owner can never falsely satisfy the join. */
static void worker_signal_exit(bus_task_esp_t *t)
{
    (void)xTaskNotify(t->owner, BUS_TASK_ESP_EXIT_BIT, eSetValueWithOverwrite);
}

static void bus_task_esp_body(void *arg)
{
    bus_task_esp_t *t = (bus_task_esp_t *)arg;
    bus_task_step_out_t out;

    while (t->run) {
        uint64_t now = (uint64_t)(esp_timer_get_time() / 1000);
        bus_task_status_t st;
        if (t->snapshot_mutex != NULL) {
            (void)xSemaphoreTake(t->snapshot_mutex, portMAX_DELAY);
        }
        st = bus_task_step(t->bt, now, &out);
        if (t->snapshot_mutex != NULL) {
            xSemaphoreGive(t->snapshot_mutex);
        }
        if (st != BUS_TASK_OK) {
            vTaskDelay(pdMS_TO_TICKS(10u)); /* transient: retry next loop */
            continue;
        }
        if (out.kind == BUS_TASK_STEP_IDLE) {
            uint64_t wake = out.has_next_wake_ms ? out.next_wake_ms
                                                 : BUS_TASK_GATE_CLOSED;
            if (wake >= BUS_TASK_GATE_CLOSED) {
                /* Every channel gated: wait indefinitely on the
                 * notification — no spin; stop/kick resumes. */
                worker_wait(t, portMAX_DELAY);
                continue;
            }
            {
                uint64_t now2 = (uint64_t)(esp_timer_get_time() / 1000);
                uint64_t delta = wake > now2 ? wake - now2 : 0u;
                if (delta == 0u) {
                    continue;
                }
                if (delta > BUS_TASK_ESP_MAX_SLEEP_MS) {
                    delta = BUS_TASK_ESP_MAX_SLEEP_MS; /* bounded re-check */
                }
                /* Tick rounding only shortens the sleep (pdMS_TO_TICKS
                 * floors); the loop re-checks gates after waking. */
                worker_wait(t, pdMS_TO_TICKS((uint32_t)delta));
            }
        }
        /* Transaction outcomes loop immediately: one transaction per step,
         * and the accepted scheduler never bursts. */
    }
    worker_signal_exit(t);
    vTaskDelete(NULL);
    /* The FreeRTOS idle task reaps the deleted TCB; t->handle must not be
     * used for task API calls from here on (the owner NULLs it in stop). */
}

bus_task_status_t bus_task_esp_start(bus_task_esp_t *t, bus_task_t *bt,
                                     UBaseType_t priority,
                                     uint32_t stack_words)
{
    if (t == NULL || bt == NULL) {
        return BUS_TASK_ERR_NULL;
    }
    if (!bt->initialized || t->started || t->abandoned) {
        return BUS_TASK_ERR_STATE;
    }
    if (xTaskGetCurrentTaskHandle() == NULL) {
        return BUS_TASK_ERR_ARGS; /* not callable before the scheduler runs */
    }
    t->bt = bt;
    t->snapshot_mutex = NULL;
    t->run = true;
    t->owner = xTaskGetCurrentTaskHandle();
    /* Clear any stale exit bit on the owner before starting. */
    (void)xTaskNotifyStateClear(t->owner);
    if (xTaskCreate(bus_task_esp_body, "bus_task", stack_words, t, priority,
                    &t->handle) != pdPASS) {
        t->run = false;
        t->handle = NULL;
        return BUS_TASK_ERR_STATE;
    }
    t->started = true;
    return BUS_TASK_OK;
}

bus_task_status_t bus_task_esp_set_snapshot_mutex(bus_task_esp_t *t,
                                                   SemaphoreHandle_t mutex)
{
    if (t == NULL) {
        return BUS_TASK_ERR_NULL;
    }
    if (t->started || t->abandoned) {
        return BUS_TASK_ERR_STATE;
    }
    t->snapshot_mutex = mutex;
    return BUS_TASK_OK;
}

bus_task_status_t bus_task_esp_stop(bus_task_esp_t *t)
{
    uint32_t value = 0u;

    if (t == NULL) {
        return BUS_TASK_ERR_NULL;
    }
    if (!t->started) {
        return BUS_TASK_ERR_STATE;
    }
    if (xTaskGetCurrentTaskHandle() != t->owner) {
        /* Stop must run in the creator task; a foreign stopper cannot be
         * joined safely (app_main return while running is unsupported). */
        return BUS_TASK_ERR_ARGS;
    }
    t->run = false;
    bus_task_esp_kick(t); /* wake from a gated/sleep wait */
    /* Dedicated exit handshake: only the worker's EXIT bit counts, so
     * stray default notifications can never falsely complete the stop. */
    if (xTaskNotifyWait(0u, 0xFFFFFFFFu, &value,
                        pdMS_TO_TICKS(BUS_TASK_ESP_STOP_TIMEOUT_MS)) !=
            pdTRUE ||
        (value & BUS_TASK_ESP_EXIT_BIT) == 0u) {
        /* The worker did not exit in the bounded wait. Its handle must
         * NOT be used again (a late exit frees the TCB): drop it now,
         * mark the wrapper abandoned (restart rejected) and let the
         * pending exit request finish on its own. The caller keeps
         * bus_task_t/bus_task_esp_t alive until then. */
        t->started = false;
        t->handle = NULL;
        t->abandoned = true;
        return BUS_TASK_ERR_STATE;
    }
    t->started = false;
    t->handle = NULL; /* the TCB is reaped by the idle task */
    return BUS_TASK_OK;
}

void bus_task_esp_kick(bus_task_esp_t *t)
{
    if (t != NULL && t->started && t->handle != NULL) {
        xTaskNotifyGive(t->handle);
    }
}

#endif /* ESP_PLATFORM */
