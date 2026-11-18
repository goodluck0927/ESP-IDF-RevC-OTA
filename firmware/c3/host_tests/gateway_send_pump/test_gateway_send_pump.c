/*
 * test_gateway_send_pump - host acceptance tests for the M1-W4 QoS 1 MQTT
 * send coordinator (design 系统设计文档.md §6.3/§9.3, docs/project-status.md
 * W4, spec REVC-M1-W4-C3-MQTT-PUMP).
 *
 * Coverage (task-required scenarios first):
 *   - no send before ready: tick before start/ready touches neither the
 *     selector, the callback, nor pipeline->link_online;
 *   - reconnect / old ACK: a generation-1 submission survives disconnect,
 *     is re-sent identically (attempt 2) under generation 2, the late
 *     generation-1 PUBACK and a late generation-1 disconnect are stale and
 *     never clear the new connection's state;
 *   - negative-ACK retention and delay: the owner is retained (td SELECTED,
 *     cache entry still stored), every tick inside the backoff window is
 *     PACED with zero transport calls, the re-send carries byte-identical
 *     payload;
 *   - timeout and retire: the bounded PUBACK wait retires the WHOLE
 *     generation - the pump goes offline (ready and link_online cleared,
 *     fail-closed with cause ACK_TIMEOUT), the owner stays retained with
 *     its original bytes, and every further tick/ready on that generation
 *     refuses until a fresh strictly greater gw_pump_start; late PUBACKs
 *     classify no-inflight at ANY packet id, and after the reconnect the
 *     old generation's PUBACKs are stale even when the transport reuses
 *     the old packet id value;
 *   - PUBACK at the deadline: the bounded wait is applied when a matching
 *     PUBACK is FIRST handled at/after its deadline, BEFORE td_puback
 *     (equality counts: at exactly submitted_ms + ack_timeout_ms the wait
 *     is expired and the PUBACK classifies no-inflight; one millisecond
 *     before it still confirms);
 *   - refusal retry without byte changes: a refused NEVER-SENT history
 *     extract (attempt 1) goes back to the cache (never consumed), a
 *     refused history RETRY (attempt > 1) keeps its pin/eviction
 *     protection and attempt (no cancel; the re-offer still reports
 *     attempt 2 with identical bytes), and a refused REALTIME extract
 *     stays retained by td; all re-send byte-identically after backoff;
 *   - replay window: at most 4 history sends per configured round interval
 *     through the REAL pipeline (td budget + pump time pacing), with the
 *     round counter only advancing at interval boundaries;
 *   - realtime priority: safety slot before CONTROL before LIVE before
 *     history, and a demoted history retry is preempted by pending control
 *     traffic (td preemption driven through the pump);
 *   - submit contract violations (accepted with packet id 0) fail closed;
 *   - oversized selector records leave the source queue untouched and pace;
 *   - validation matrix (NULL args, zero/non-increasing generation, zero
 *     config fields), status_str coverage, time watermark, idle PUBACK
 *     classification, stats fields;
 *   - guard canaries around every caller-owned buffer, the pipeline and
 *     the pump object.
 *
 * Composition: the tests bind the pump to a REAL telemetry_pipeline_t
 * initialized with real pools; history records are produced through
 * telemetry_capture_sink's offline handoff (link offline), live samples
 * through its live lane, control/safety through tx_queue_enqueue/
 * tx_queue_safety_enqueue - exactly the wiring the coordinator owns.
 *
 * Build and run (Windows, VS2019 BuildTools x64; see run.cmd):
 *   cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I..\main \
 *       gateway_send_pump\test_gateway_send_pump.c ..\main\gateway_send_pump.c \
 *       ..\main\telemetry_pipeline.c ..\main\telemetry_capture.c \
 *       ..\main\telemetry_delivery.c ..\main\telemetry_json.c ..\main\tx_queue.c
 * (Any C17 compiler works; no ESP-IDF, no OS services, no heap.)
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include <stdio.h>
#include <string.h>

#include "gateway_send_pump.h"
#include "tx_queue.h"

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

#define GUARD 16u
#define GUARD_BYTE 0xA5u
#define QUEUE_POOL_MAX (3u * TD_ENTRY_MAX_BYTES)
#define REPLAY_POOL_MAX (12u * TD_ENTRY_MAX_BYTES)

/* ---- caller-owned storage with guard canaries ---- */

static struct {
    uint8_t before[GUARD];
    uint8_t pool[QUEUE_POOL_MAX];
    uint8_t after[GUARD];
} Q;

static struct {
    uint8_t before[GUARD];
    uint8_t pool[REPLAY_POOL_MAX];
    uint8_t after[GUARD];
} R;

static struct {
    uint8_t before[GUARD];
    uint8_t pool[TD_ENTRY_MAX_BYTES];
    uint8_t after[GUARD];
} I;

static struct {
    uint8_t before[GUARD];
    telemetry_pipeline_t pipeline;
    uint8_t after[GUARD];
} P;

static union {
    long double align;
    uint8_t bytes[sizeof(gw_pump_t) + 2u * GUARD];
} PUMPAREA;

static gw_pump_t *pump_ptr(void)
{
    return (gw_pump_t *)(PUMPAREA.bytes + GUARD);
}

static bool guards_ok(void)
{
    size_t i;
    for (i = 0u; i < GUARD; i++) {
        if (Q.before[i] != GUARD_BYTE || Q.after[i] != GUARD_BYTE ||
            R.before[i] != GUARD_BYTE || R.after[i] != GUARD_BYTE ||
            I.before[i] != GUARD_BYTE || I.after[i] != GUARD_BYTE ||
            P.before[i] != GUARD_BYTE || P.after[i] != GUARD_BYTE ||
            PUMPAREA.bytes[i] != GUARD_BYTE ||
            PUMPAREA.bytes[sizeof(PUMPAREA.bytes) - GUARD + i] != GUARD_BYTE) {
            return false;
        }
    }
    return true;
}

/* ---- injected synchronous transport (the esp-mqtt adapter stand-in) ---- */

#define FAKE_MAX_CALLS 128

static struct {
    bool refuse;      /* refuse every submit */
    bool zero_pid;    /* accepted but report packet id 0 (contract break) */
    bool reuse_pid;   /* hand out fixed_pid instead of the sequence */
    uint16_t fixed_pid;
    uint16_t next_pid;
    int calls;
    struct {
        uint8_t bytes[TD_ENTRY_MAX_BYTES];
        size_t len;
        gw_pump_msg_info_t info;
        uint16_t pid;
        bool accepted;
    } log[FAKE_MAX_CALLS];
} fake;

static bool fake_submit(void *ctx, const uint8_t *bytes, size_t len,
                        const gw_pump_msg_info_t *msg, uint16_t *packet_id)
{
    const int idx = fake.calls;
    (void)ctx;
    if (idx < FAKE_MAX_CALLS && len <= TD_ENTRY_MAX_BYTES) {
        memcpy(fake.log[idx].bytes, bytes, len);
        fake.log[idx].len = len;
        fake.log[idx].info = *msg;
    }
    fake.calls++;
    if (fake.refuse) {
        if (idx < FAKE_MAX_CALLS) {
            fake.log[idx].accepted = false;
        }
        return false;
    }
    {
        uint16_t pid = fake.reuse_pid ? fake.fixed_pid : fake.next_pid;
        if (!fake.reuse_pid) {
            fake.next_pid++;
            if (fake.next_pid == 0u) {
                fake.next_pid = 1u; /* packet id 0 is never valid */
            }
        }
        if (fake.zero_pid) {
            pid = 0u;
        }
        if (idx < FAKE_MAX_CALLS) {
            fake.log[idx].pid = pid;
            fake.log[idx].accepted = true;
        }
        *packet_id = pid;
        return true;
    }
}

static uint16_t fake_last_pid(void)
{
    return (fake.calls > 0 && fake.calls <= FAKE_MAX_CALLS)
               ? fake.log[fake.calls - 1].pid
               : 0u;
}

static bool fake_log_equal(int a, int b)
{
    return fake.log[a].len == fake.log[b].len &&
           memcmp(fake.log[a].bytes, fake.log[b].bytes, fake.log[a].len) == 0;
}

/* ---- scenario helpers ---- */

static uint32_t cur_gen;
static uint64_t T0;

static const gw_pump_config_t def_cfg = {
    .ack_timeout_ms = 500u,
    .retry_backoff_ms = 100u,
    .replay_round_interval_ms = 1000u,
};

static void scenario_begin(uint32_t gen, uint64_t base)
{
    telemetry_pipeline_config_t pcfg = {
        .gateway_id = "gw-pump-test",
        .boot_id = "0123456789abcdef",
        .profile_version = "1.0.0",
        .queue_pool = Q.pool,
        .queue_bytes = sizeof(Q.pool),
        .queue_records = 8u,
        .replay_pool = R.pool,
        .replay_bytes = sizeof(R.pool),
        .replay_records = 12u,
        .inflight_pool = I.pool,
        .inflight_bytes = sizeof(I.pool),
    };

    memset(&fake, 0, sizeof fake);
    fake.next_pid = 1u;
    memset(Q.before, GUARD_BYTE, GUARD);
    memset(Q.after, GUARD_BYTE, GUARD);
    memset(R.before, GUARD_BYTE, GUARD);
    memset(R.after, GUARD_BYTE, GUARD);
    memset(I.before, GUARD_BYTE, GUARD);
    memset(I.after, GUARD_BYTE, GUARD);
    memset(Q.pool, 0xCDu, sizeof(Q.pool));
    memset(R.pool, 0xCDu, sizeof(R.pool));
    memset(I.pool, 0xCDu, sizeof(I.pool));
    memset(P.before, GUARD_BYTE, GUARD);
    memset(P.after, GUARD_BYTE, GUARD);
    memset(&P.pipeline, 0, sizeof(P.pipeline));
    /* The pump object itself must start ZEROED (a zeroed gw_pump_t reads as
     * "not started"; guard canaries live at the perimeter only - filling
     * the interior would fake ever_started/highest_generation and leave a
     * garbage pipeline pointer behind a garbage-true started flag). */
    memset(PUMPAREA.bytes, 0, sizeof(PUMPAREA.bytes));
    memset(PUMPAREA.bytes, GUARD_BYTE, GUARD);
    memset(PUMPAREA.bytes + sizeof(PUMPAREA.bytes) - GUARD, GUARD_BYTE,
           GUARD);

    CHECK(telemetry_pipeline_init(&P.pipeline, &pcfg));
    CHECK(gw_pump_start(pump_ptr(), &P.pipeline, &def_cfg, fake_submit, NULL,
                        gen) == GW_PUMP_OK);
    cur_gen = gen;
    T0 = base;
}

static td_status_t td_snap(uint64_t now, td_stats_t *out)
{
    return td_stats(&P.pipeline.delivery, now, out);
}

static bus_task_sample_t mk_sample(uint64_t captured, uint32_t lux)
{
    bus_task_sample_t s = {0};
    s.endpoint = 0u;
    s.channel = 2u;
    s.addr = 1u;
    s.driver = SENSOR_DRIVER_MT_LIGHT;
    s.captured_ms = captured;
    s.completed_ms = captured + 1u;
    s.accepted_interval_ms = 200u;
    s.raw[0] = (uint16_t)lux;
    s.raw_count = 1u;
    s.sample.valid = true;
    s.sample.quality = SENSOR_OK;
    s.sample.fields = SENSOR_FIELD_LIGHT;
    s.sample.lux = lux;
    return s;
}

static td_sel_result_t test_pop(void *user, uint8_t *out, size_t cap,
                                size_t *out_len, uint8_t *out_class)
{
    tx_queue_t *queue = user;
    tx_queue_status_t result = tx_queue_safety_dequeue(queue, out, cap,
                                                       out_len, NULL);
    if (result == TX_QUEUE_OK) {
        *out_class = TELEMETRY_PIPELINE_CLASS_SAFETY;
        return TD_SEL_POPPED;
    }
    if (result != TX_QUEUE_ERR_EMPTY) {
        return TD_SEL_ERROR;
    }
    {
        tx_queue_prio_t priority;
        result = tx_queue_dequeue(queue, out, cap, out_len, NULL, &priority);
        if (result == TX_QUEUE_OK) {
            *out_class = priority == TX_QUEUE_PRIO_CONTROL
                ? TD_CLASS_CONTROL : TD_CLASS_LIVE;
            return TD_SEL_POPPED;
        }
    }
    return result == TX_QUEUE_ERR_EMPTY ? TD_SEL_EMPTY : TD_SEL_ERROR;
}

static void rebind_delivery(size_t entries)
{
    td_init_t cfg;
    memset(&cfg, 0, sizeof cfg);
    cfg.cache_pool = R.pool;
    cfg.cache_pool_size = sizeof R.pool;
    cfg.entry_cap = entries;
    cfg.live_pool = I.pool;
    cfg.live_pool_size = sizeof I.pool;
    cfg.selector.pop = test_pop;
    cfg.selector.user = &P.pipeline.queue;
    CHECK(td_init(&P.pipeline.delivery, &cfg) == TD_OK);
}

/* History record through the REAL offline handoff path (link offline). */
static void seed_offline(uint64_t captured, uint32_t lux)
{
    bus_task_sample_t s = mk_sample(captured, lux);
    P.pipeline.link_online = false;
    CHECK(telemetry_capture_sink(&P.pipeline.capture, &s) ==
          BUS_TASK_SINK_OK);
}

/* Live sample through the REAL live lane (link online). */
static void seed_live(uint64_t captured, uint32_t lux)
{
    bus_task_sample_t s = mk_sample(captured, lux);
    P.pipeline.link_online = true;
    CHECK(telemetry_capture_sink(&P.pipeline.capture, &s) ==
          BUS_TASK_SINK_OK);
}

static void seed_control(const void *data, size_t len, uint64_t enq_ms)
{
    CHECK(tx_queue_enqueue(&P.pipeline.queue, TX_QUEUE_PRIO_CONTROL,
                           (const uint8_t *)data, len, enq_ms) ==
          TX_QUEUE_OK);
}

static void seed_safety(const void *data, size_t len, uint64_t enq_ms)
{
    CHECK(tx_queue_safety_enqueue(&P.pipeline.queue,
                                  (const uint8_t *)data, len, enq_ms) ==
          TX_QUEUE_OK);
}

/* Confirm the last accepted submission positively. */
static void confirm_last(uint64_t now)
{
    CHECK(gw_pump_on_puback(pump_ptr(), cur_gen, fake_last_pid(), false,
                            now) == GW_PUMP_ACK_CONFIRMED);
}

/* ---- tests ---- */

static void test_validation_and_names(void)
{
    static gw_pump_t raw;
    const gw_pump_config_t bad = {0};
    int i;

    memset(&raw, 0, sizeof raw);
    CHECK(gw_pump_tick(&raw, 10u) == GW_PUMP_ERR_STATE);
    CHECK(gw_pump_ready(&raw, 10u) == GW_PUMP_ERR_STATE);
    CHECK(gw_pump_on_puback(&raw, 1u, 1u, false, 10u) == GW_PUMP_ERR_STATE);
    CHECK(gw_pump_on_disconnect(&raw, 1u) == GW_PUMP_ERR_STATE);
    {
        gw_pump_stats_t out;
        out.started = true;
        CHECK(gw_pump_stats(&raw, 10u, &out) == GW_PUMP_ERR_STATE &&
              out.started == true); /* untouched on refusal */
    }

    CHECK(gw_pump_start(NULL, &P.pipeline, &def_cfg, fake_submit, NULL, 1u) ==
          GW_PUMP_ERR_NULL);
    CHECK(gw_pump_start(pump_ptr(), NULL, &def_cfg, fake_submit, NULL, 1u) ==
          GW_PUMP_ERR_NULL);
    CHECK(gw_pump_start(pump_ptr(), &P.pipeline, NULL, fake_submit, NULL,
                        1u) == GW_PUMP_ERR_NULL);
    CHECK(gw_pump_start(pump_ptr(), &P.pipeline, &def_cfg, NULL, NULL, 1u) ==
          GW_PUMP_ERR_NULL);
    CHECK(gw_pump_start(pump_ptr(), &P.pipeline, &def_cfg, fake_submit, NULL,
                        0u) == GW_PUMP_ERR_ARGS);
    CHECK(gw_pump_start(pump_ptr(), &P.pipeline, &bad, fake_submit, NULL,
                        1u) == GW_PUMP_ERR_ARGS);
    {
        gw_pump_config_t c = def_cfg;
        c.ack_timeout_ms = 0u;
        CHECK(gw_pump_start(pump_ptr(), &P.pipeline, &c, fake_submit, NULL,
                            1u) == GW_PUMP_ERR_ARGS);
        c = def_cfg;
        c.retry_backoff_ms = 0u;
        CHECK(gw_pump_start(pump_ptr(), &P.pipeline, &c, fake_submit, NULL,
                            1u) == GW_PUMP_ERR_ARGS);
        c = def_cfg;
        c.replay_round_interval_ms = 0u;
        CHECK(gw_pump_start(pump_ptr(), &P.pipeline, &c, fake_submit, NULL,
                            1u) == GW_PUMP_ERR_ARGS);
    }

    scenario_begin(7u, 100000u);
    CHECK(gw_pump_start(pump_ptr(), &P.pipeline, &def_cfg, fake_submit, NULL,
                        7u) == GW_PUMP_ERR_ARGS); /* not strictly greater */
    CHECK(gw_pump_start(pump_ptr(), &P.pipeline, &def_cfg, fake_submit, NULL,
                        6u) == GW_PUMP_ERR_ARGS);
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK); /* still functional */
    CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_IDLE);

    CHECK(gw_pump_status_str(GW_PUMP_OK) != NULL);
    for (i = 0; i <= (int)GW_PUMP_DISCONNECT_STALE; i++) {
        const char *name = gw_pump_status_str((gw_pump_status_t)i);
        CHECK(name != NULL && name[0] != '\0');
    }
    CHECK(strcmp(gw_pump_status_str((gw_pump_status_t)-1),
                 "GW_PUMP_UNKNOWN") == 0);
}

static void test_no_send_before_ready(void)
{
    scenario_begin(1u, 100000u);
    seed_offline(100u, 500u);
    CHECK(!P.pipeline.link_online);

    CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_ERR_NOT_READY);
    CHECK(fake.calls == 0);
    {
        gw_pump_stats_t st;
        CHECK(gw_pump_stats(pump_ptr(), T0, &st) == GW_PUMP_OK);
        CHECK(!st.ready && st.sends == 0u && st.ticks == 0u);
    }
    /* a loss before the green-light is still an offline event */
    CHECK(gw_pump_on_disconnect(pump_ptr(), cur_gen) ==
          GW_PUMP_DISCONNECT_OFFLINE);
    CHECK(!P.pipeline.link_online);

    CHECK(gw_pump_ready(pump_ptr(), T0 + 10u) == GW_PUMP_OK);
    CHECK(P.pipeline.link_online);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 20u) == GW_PUMP_SENT);
    CHECK(fake.calls == 1 && fake.log[0].info.class_tag == TD_CLASS_REPLAY);
    confirm_last(T0 + 30u);
    {
        td_stats_t td;
        CHECK(td_snap(T0 + 30u, &td) == TD_OK && td.cache_depth == 0u);
    }
    CHECK(gw_pump_tick(pump_ptr(), T0 + 40u) == GW_PUMP_IDLE);
}

static void test_priority_and_lanes(void)
{
    static const uint8_t ctl[] = "CTL-payload";
    static const uint8_t saf[] = "SAFE-payload";
    const uint8_t want_class[4] = {TELEMETRY_PIPELINE_CLASS_SAFETY,
                                   TD_CLASS_CONTROL, TD_CLASS_LIVE,
                                   TD_CLASS_REPLAY};
    int i;

    scenario_begin(1u, 100000u);
    seed_offline(100u, 500u); /* history */
    seed_live(200u, 600u);    /* live lane */
    seed_control(ctl, sizeof ctl, 210u);
    seed_safety(saf, sizeof saf, 220u);

    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);
    for (i = 0; i < 4; i++) {
        CHECK(gw_pump_tick(pump_ptr(), T0 + 10u + 2u * (uint64_t)i) ==
              GW_PUMP_SENT);
        CHECK(fake.log[i].info.class_tag == want_class[i]);
        confirm_last(T0 + 11u + 2u * (uint64_t)i);
    }
    CHECK(fake.calls == 4);
    CHECK(fake.log[2].info.kind == TD_KIND_REALTIME);
    CHECK(fake.log[3].info.kind == TD_KIND_HISTORY);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 100u) == GW_PUMP_IDLE);
}

static void test_reconnect_old_ack(void)
{
    scenario_begin(1u, 100000u);
    seed_offline(100u, 500u);
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 5u) == GW_PUMP_SENT);
    CHECK(fake_last_pid() == 1u);

    CHECK(gw_pump_on_disconnect(pump_ptr(), 1u) ==
          GW_PUMP_DISCONNECT_RETAINED);
    CHECK(!P.pipeline.link_online);
    {
        gw_pump_stats_t st;
        td_stats_t td;
        CHECK(gw_pump_stats(pump_ptr(), T0 + 6u, &st) == GW_PUMP_OK);
        CHECK(!st.ready && !st.submitted);
        CHECK(td_snap(T0 + 6u, &td) == TD_OK && td.cache_depth == 1u &&
              td.inflight_state == TD_SLOT_SELECTED); /* retained re-send */
    }
    CHECK(gw_pump_tick(pump_ptr(), T0 + 7u) == GW_PUMP_ERR_NOT_READY);

    /* reconnect: strictly greater generation, pipeline state survives */
    CHECK(gw_pump_start(pump_ptr(), &P.pipeline, &def_cfg, fake_submit, NULL,
                        2u) == GW_PUMP_OK);
    CHECK(!P.pipeline.link_online); /* new connection starts unproven */
    {
        td_stats_t td;
        CHECK(td_snap(T0 + 8u, &td) == TD_OK && td.cache_depth == 1u);
    }
    CHECK(gw_pump_ready(pump_ptr(), T0 + 1000u) == GW_PUMP_OK);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 1005u) == GW_PUMP_SENT);
    CHECK(fake_last_pid() == 2u);
    CHECK(fake.log[1].info.attempt == 2u); /* transport re-send */
    CHECK(fake_log_equal(0, 1));           /* identical original bytes */

    /* late PUBACK of the old generation: stale, state untouched */
    CHECK(gw_pump_on_puback(pump_ptr(), 1u, 1u, false, T0 + 1006u) ==
          GW_PUMP_ACK_STALE);
    CHECK(P.pipeline.link_online);
    /* late DISCONNECT of the old generation: stale, cannot clear state */
    CHECK(gw_pump_on_disconnect(pump_ptr(), 1u) == GW_PUMP_DISCONNECT_STALE);
    {
        gw_pump_stats_t st;
        CHECK(gw_pump_stats(pump_ptr(), T0 + 1007u, &st) == GW_PUMP_OK);
        CHECK(st.ready && st.submitted && st.stale_disconnects == 1u &&
              st.stale_acks == 1u);
    }
    CHECK(gw_pump_tick(pump_ptr(), T0 + 1010u) == GW_PUMP_WAITING);
    CHECK(gw_pump_on_puback(pump_ptr(), 2u, 2u, false, T0 + 1015u) ==
          GW_PUMP_ACK_CONFIRMED);
    {
        td_stats_t td;
        CHECK(td_snap(T0 + 1015u, &td) == TD_OK && td.cache_depth == 0u);
    }
    CHECK(gw_pump_tick(pump_ptr(), T0 + 1020u) == GW_PUMP_IDLE);

    /* a fresh start on a bound, ready pump forces offline again */
    CHECK(gw_pump_start(pump_ptr(), &P.pipeline, &def_cfg, fake_submit, NULL,
                        3u) == GW_PUMP_OK);
    CHECK(!P.pipeline.link_online);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 1021u) == GW_PUMP_ERR_NOT_READY);
}

static void test_negative_ack_pace(void)
{
    scenario_begin(1u, 100000u);
    seed_offline(100u, 500u);
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 5u) == GW_PUMP_SENT);

    CHECK(gw_pump_on_puback(pump_ptr(), 1u, fake_last_pid(), true,
                            T0 + 10u) == GW_PUMP_ACK_NEGATIVE);
    {
        td_stats_t td;
        CHECK(td_snap(T0 + 10u, &td) == TD_OK);
        CHECK(td.inflight_state == TD_SLOT_SELECTED); /* retained owner */
        CHECK(td.inflight_kind == TD_KIND_HISTORY);
        CHECK(td.inflight_attempt == 2u);
        CHECK(td.cache_depth == 1u); /* entry not deleted */
    }
    /* retry pacing: no transport calls inside the backoff window */
    CHECK(gw_pump_tick(pump_ptr(), T0 + 20u) == GW_PUMP_PACED);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 100u) == GW_PUMP_PACED);
    CHECK(fake.calls == 1);
    {
        gw_pump_stats_t st;
        CHECK(gw_pump_stats(pump_ptr(), T0 + 100u, &st) == GW_PUMP_OK);
        CHECK(st.paced && st.pace_remaining_ms == 10u && st.negatives == 1u);
    }
    CHECK(gw_pump_tick(pump_ptr(), T0 + 111u) == GW_PUMP_SENT);
    CHECK(fake.calls == 2);
    CHECK(fake.log[1].info.attempt == 2u);
    CHECK(fake_log_equal(0, 1)); /* byte-identical retry */
    confirm_last(T0 + 120u);
    {
        td_stats_t td;
        CHECK(td_snap(T0 + 120u, &td) == TD_OK && td.cache_depth == 0u);
    }
}

static void test_timeout_retires_generation(void)
{
    scenario_begin(1u, 100000u);
    seed_offline(100u, 500u);
    fake.next_pid = 7u;
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);
    CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_SENT);
    CHECK(fake_last_pid() == 7u);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 400u) == GW_PUMP_WAITING);

    /* bounded wait expires: the whole generation is retired (no further
     * sends on it, whatever packet id the SDK would assign next) */
    CHECK(gw_pump_tick(pump_ptr(), T0 + 500u) == GW_PUMP_TIMEOUT_RETAINED);
    {
        gw_pump_stats_t st;
        td_stats_t td;
        CHECK(gw_pump_stats(pump_ptr(), T0 + 500u, &st) == GW_PUMP_OK);
        CHECK(st.timeouts == 1u && !st.submitted && !st.ready);
        CHECK(st.fail_closed && st.retire_requested &&
              st.fail_cause == GW_PUMP_FAIL_ACK_TIMEOUT);
        CHECK(!P.pipeline.link_online); /* acquisition went offline */
        CHECK(td_snap(T0 + 500u, &td) == TD_OK);
        CHECK(td.inflight_state == TD_SLOT_SELECTED &&
              td.inflight_attempt == 2u && td.cache_depth == 1u);
    }
    /* late ACK of the retired generation: nothing submitted -> no-inflight,
     * and the pump stays retired */
    CHECK(gw_pump_on_puback(pump_ptr(), 1u, 7u, false, T0 + 505u) ==
          GW_PUMP_ACK_NO_INFLIGHT);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 550u) == GW_PUMP_ERR_FAIL_CLOSED);
    CHECK(gw_pump_ready(pump_ptr(), T0 + 560u) == GW_PUMP_ERR_FAIL_CLOSED);
    CHECK(fake.calls == 1);
    {
        td_stats_t td;
        CHECK(td_snap(T0 + 560u, &td) == TD_OK);
        CHECK(td.inflight_state == TD_SLOT_SELECTED && td.cache_depth == 1u);
    }

    /* recovery REQUIRES a fresh, strictly greater generation; the transport
     * may even REUSE the old packet id value - the old generation's ACKs
     * are stale by generation, so no pid collision can matter */
    fake.reuse_pid = true;
    fake.fixed_pid = 7u;
    CHECK(gw_pump_start(pump_ptr(), &P.pipeline, &def_cfg, fake_submit, NULL,
                        2u) == GW_PUMP_OK);
    CHECK(gw_pump_ready(pump_ptr(), T0 + 2000u) == GW_PUMP_OK);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 2005u) == GW_PUMP_SENT);
    CHECK(fake_last_pid() == 7u); /* same value, new generation */
    CHECK(fake_log_equal(0, 1) && fake.log[1].info.attempt == 2u);
    CHECK(gw_pump_on_puback(pump_ptr(), 1u, 7u, false, T0 + 2006u) ==
          GW_PUMP_ACK_STALE);
    CHECK(gw_pump_on_puback(pump_ptr(), 2u, 7u, false, T0 + 2010u) ==
          GW_PUMP_ACK_CONFIRMED);
    {
        td_stats_t td;
        CHECK(td_snap(T0 + 2010u, &td) == TD_OK && td.cache_depth == 0u);
    }
}

static void test_puback_at_deadline_applies_timeout(void)
{
    /* boundary: one millisecond BEFORE the deadline the PUBACK confirms */
    scenario_begin(1u, 100000u);
    seed_offline(100u, 500u);
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);
    CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_SENT);
    CHECK(gw_pump_on_puback(pump_ptr(), 1u, fake_last_pid(), false,
                            T0 + 499u) == GW_PUMP_ACK_CONFIRMED);
    {
        gw_pump_stats_t st;
        CHECK(gw_pump_stats(pump_ptr(), T0 + 499u, &st) == GW_PUMP_OK);
        CHECK(!st.fail_closed && st.timeouts == 0u && st.confirms == 1u);
    }

    /* equality: the FIRST PUBACK handled exactly AT the deadline resolves
     * the bounded wait BEFORE td_puback - the owner is retained, the
     * generation goes offline, and the PUBACK classifies no-inflight */
    scenario_begin(2u, 200000u);
    seed_offline(100u, 500u);
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);
    CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_SENT);
    CHECK(gw_pump_on_puback(pump_ptr(), 2u, fake_last_pid(), false,
                            T0 + 500u) == GW_PUMP_ACK_NO_INFLIGHT);
    {
        gw_pump_stats_t st;
        td_stats_t td;
        CHECK(gw_pump_stats(pump_ptr(), T0 + 500u, &st) == GW_PUMP_OK);
        CHECK(st.timeouts == 1u && st.fail_closed &&
              st.fail_cause == GW_PUMP_FAIL_ACK_TIMEOUT && !st.ready);
        CHECK(st.confirms == 0u && !st.submitted);
        CHECK(!P.pipeline.link_online);
        CHECK(td_snap(T0 + 500u, &td) == TD_OK);
        CHECK(td.inflight_state == TD_SLOT_SELECTED &&
              td.inflight_attempt == 2u && td.cache_depth == 1u);
    }
    CHECK(gw_pump_tick(pump_ptr(), T0 + 501u) == GW_PUMP_ERR_FAIL_CLOSED);

    /* same rule one tick later: a PUBACK first handled AFTER the deadline
     * (matching pair) still resolves the timeout first */
    scenario_begin(3u, 300000u);
    seed_offline(100u, 500u);
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);
    CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_SENT);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 300u) == GW_PUMP_WAITING);
    CHECK(gw_pump_on_puback(pump_ptr(), 3u, fake_last_pid(), true,
                            T0 + 700u) == GW_PUMP_ACK_NO_INFLIGHT);
    {
        gw_pump_stats_t st;
        td_stats_t td;
        CHECK(gw_pump_stats(pump_ptr(), T0 + 700u, &st) == GW_PUMP_OK);
        CHECK(st.timeouts == 1u && st.negatives == 0u &&
              st.no_inflight_acks == 1u);
        CHECK(td_snap(T0 + 700u, &td) == TD_OK);
        CHECK(td.inflight_state == TD_SLOT_SELECTED &&
              td.inflight_attempt == 2u && td.cache_depth == 1u);
    }
}

static void test_invalid_pid_fail_closed(void)
{
    scenario_begin(1u, 100000u);
    seed_offline(100u, 500u);
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);
    fake.zero_pid = true;
    CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_ERR_FAIL_CLOSED);
    {
        gw_pump_stats_t st;
        td_stats_t td;
        CHECK(gw_pump_stats(pump_ptr(), T0, &st) == GW_PUMP_OK);
        CHECK(st.fail_closed && st.fail_cause == GW_PUMP_FAIL_INVALID_PID &&
              st.invalid_submits == 1u && st.sends == 0u);
        CHECK(td_snap(T0, &td) == TD_OK && td.cache_depth == 1u);
    }
    CHECK(fake.calls == 1 && fake.log[0].accepted);
    CHECK(gw_pump_on_puback(pump_ptr(), 1u, 1u, false, T0 + 5u) ==
          GW_PUMP_ACK_NO_INFLIGHT);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 10u) == GW_PUMP_ERR_FAIL_CLOSED);
}

static void test_refusal_preserves_bytes(void)
{
    /* history refusal: the extract goes back to the cache, never consumed */
    scenario_begin(1u, 100000u);
    seed_offline(100u, 500u);
    seed_offline(110u, 501u);
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);
    fake.refuse = true;
    CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_REFUSED);
    CHECK(fake.calls == 1);
    {
        gw_pump_stats_t st;
        td_stats_t td;
        CHECK(gw_pump_stats(pump_ptr(), T0, &st) == GW_PUMP_OK);
        CHECK(st.refusals == 1u && st.cancels_on_refusal == 1u);
        CHECK(td_snap(T0, &td) == TD_OK);
        CHECK(td.cache_depth == 2u && td.inflight_state == TD_SLOT_EMPTY);
    }
    CHECK(gw_pump_tick(pump_ptr(), T0 + 50u) == GW_PUMP_PACED);
    CHECK(fake.calls == 1);
    fake.refuse = false;
    CHECK(gw_pump_tick(pump_ptr(), T0 + 101u) == GW_PUMP_SENT);
    CHECK(fake.calls == 2 && fake_log_equal(0, 1)); /* identical bytes */
    confirm_last(T0 + 110u);

    /* realtime refusal: the destructive extract stays retained by td */
    scenario_begin(2u, 200000u);
    {
        static const uint8_t ctl[] = "control-once";
        seed_control(ctl, sizeof ctl, 300u);
        CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);
        fake.refuse = true;
        CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_REFUSED);
        CHECK(fake.calls == 1);
        {
            td_stats_t td;
            CHECK(td_snap(T0, &td) == TD_OK);
            CHECK(td.inflight_state == TD_SLOT_SELECTED &&
                  td.inflight_kind == TD_KIND_REALTIME);
        }
        CHECK(gw_pump_tick(pump_ptr(), T0 + 50u) == GW_PUMP_PACED);
        CHECK(fake.calls == 1);
        fake.refuse = false;
        CHECK(gw_pump_tick(pump_ptr(), T0 + 101u) == GW_PUMP_SENT);
        CHECK(fake.calls == 2 && fake_log_equal(0, 1));
        CHECK(fake.log[1].info.class_tag == TD_CLASS_CONTROL);
        confirm_last(T0 + 110u);
        CHECK(gw_pump_tick(pump_ptr(), T0 + 120u) == GW_PUMP_IDLE);
    }
}

static void test_replay_window(void)
{
    int i;
    scenario_begin(1u, 100000u);
    for (i = 0; i < 10; i++) {
        seed_offline(100u + (uint64_t)i * 10u, 500u + (uint32_t)i);
    }
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);

    /* first round (opened by td_init at green-light time): 4 history sends */
    for (i = 0; i < 4; i++) {
        CHECK(gw_pump_tick(pump_ptr(), T0 + 10u + 2u * (uint64_t)i) ==
              GW_PUMP_SENT);
        CHECK(fake.log[i].info.class_tag == TD_CLASS_REPLAY);
        confirm_last(T0 + 11u + 2u * (uint64_t)i);
    }
    /* budget spent: held until the configured round interval elapses */
    CHECK(gw_pump_tick(pump_ptr(), T0 + 100u) == GW_PUMP_PACED);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 999u) == GW_PUMP_PACED);
    CHECK(fake.calls == 4);
    {
        gw_pump_stats_t st;
        td_stats_t td;
        CHECK(gw_pump_stats(pump_ptr(), T0 + 999u, &st) == GW_PUMP_OK);
        CHECK(st.sends == 4u && st.rounds_opened == 0u &&
              st.round_holds == 2u);
        CHECK(td_snap(T0 + 999u, &td) == TD_OK);
        CHECK(td.cache_depth == 6u && td.replay_budget_left == 0u);
    }
    CHECK(gw_pump_tick(pump_ptr(), T0 + 1000u) == GW_PUMP_SENT);
    {
        gw_pump_stats_t st;
        CHECK(gw_pump_stats(pump_ptr(), T0 + 1000u, &st) == GW_PUMP_OK);
        CHECK(st.rounds_opened == 1u);
    }
    confirm_last(T0 + 1001u);
    for (i = 0; i < 3; i++) {
        CHECK(gw_pump_tick(pump_ptr(), T0 + 1010u + 2u * (uint64_t)i) ==
              GW_PUMP_SENT);
        confirm_last(T0 + 1011u + 2u * (uint64_t)i);
    }
    CHECK(fake.calls == 8);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 1100u) == GW_PUMP_PACED);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 2000u) == GW_PUMP_SENT);
    {
        gw_pump_stats_t st;
        CHECK(gw_pump_stats(pump_ptr(), T0 + 2000u, &st) == GW_PUMP_OK);
        CHECK(st.rounds_opened == 2u && st.sends == 9u);
    }
    confirm_last(T0 + 2001u);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 2010u) == GW_PUMP_SENT);
    confirm_last(T0 + 2011u);
    {
        td_stats_t td;
        CHECK(td_snap(T0 + 2011u, &td) == TD_OK && td.cache_depth == 0u);
    }
    CHECK(gw_pump_tick(pump_ptr(), T0 + 2020u) == GW_PUMP_IDLE);
}

static void test_realtime_preempt_after_negative_ack(void)
{
    static const uint8_t ctl[] = "control-after-negative-ack";
    scenario_begin(1u, 100000u);
    seed_offline(100u, 500u);
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);
    CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_SENT);
    CHECK(fake.log[0].info.class_tag == TD_CLASS_REPLAY);
    CHECK(gw_pump_on_puback(pump_ptr(), 1u, fake_last_pid(), true,
                            T0 + 10u) == GW_PUMP_ACK_NEGATIVE);

    /* pending control traffic preempts the demoted history retry */
    seed_control(ctl, sizeof ctl, 900u);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 111u) == GW_PUMP_SENT);
    CHECK(fake.calls == 2 && fake.log[1].info.class_tag == TD_CLASS_CONTROL);
    {
        td_stats_t td;
        CHECK(td_snap(T0 + 111u, &td) == TD_OK);
        CHECK(td.history_deferred && td.preempted_history_total == 1u);
    }
    confirm_last(T0 + 115u);

    /* selector idle again: the deferred history returns byte-identically */
    CHECK(gw_pump_tick(pump_ptr(), T0 + 120u) == GW_PUMP_SENT);
    CHECK(fake.calls == 3 && fake_log_equal(0, 2));
    CHECK(fake.log[2].info.attempt == 2u);
    confirm_last(T0 + 125u);
    {
        td_stats_t td;
        CHECK(td_snap(T0 + 125u, &td) == TD_OK && td.cache_depth == 0u);
    }
}

static void test_refused_history_retry_keeps_pin(void)
{
    uint8_t fill[32u];
    int i;
    scenario_begin(1u, 100000u);
    seed_offline(100u, 500u);
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);
    CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_SENT);
    CHECK(gw_pump_on_puback(pump_ptr(), 1u, fake_last_pid(), true,
                            T0 + 10u) == GW_PUMP_ACK_NEGATIVE);

    /* the transport refuses the attempt-2 retry: the pinned entry keeps
     * its pin/eviction protection, hand-off time and attempt (NO cancel:
     * cancels_on_refusal stays 0 and the owner never leaves SELECTED,
     * where td guarantees a reserved entry is never evicted) */
    fake.refuse = true;
    CHECK(gw_pump_tick(pump_ptr(), T0 + 111u) == GW_PUMP_REFUSED);
    CHECK(fake.calls == 2);
    {
        gw_pump_stats_t st;
        td_stats_t td;
        CHECK(gw_pump_stats(pump_ptr(), T0 + 111u, &st) == GW_PUMP_OK);
        CHECK(st.cancels_on_refusal == 0u && st.refusals == 1u);
        CHECK(td_snap(T0 + 111u, &td) == TD_OK);
        CHECK(td.inflight_state == TD_SLOT_SELECTED &&
              td.inflight_kind == TD_KIND_HISTORY &&
              td.inflight_attempt == 2u && td.cache_depth == 1u);
    }
    /* unrelated stores still work around the pinned retry and leave it
     * untouched (still SELECTED, same attempt) */
    memset(fill, 0x5Au, sizeof fill);
    for (i = 0; i < 2; i++) {
        CHECK(td_cache_store(&P.pipeline.delivery, fill, sizeof fill,
                             200u + (uint64_t)i * 10u) == TD_OK);
    }
    {
        td_stats_t td;
        CHECK(td_snap(T0 + 111u, &td) == TD_OK);
        CHECK(td.cache_depth == 3u && td.inflight_state == TD_SLOT_SELECTED &&
              td.inflight_attempt == 2u);
    }

    /* after the backoff the SAME retry re-offers: attempt still 2 (a
     * cancel would have re-pinned it as a fresh attempt-1 selection),
     * bytes byte-identical, and confirming removes only the pinned entry */
    fake.refuse = false;
    CHECK(gw_pump_tick(pump_ptr(), T0 + 212u) == GW_PUMP_SENT);
    CHECK(fake.calls == 3 && fake_log_equal(0, 2));
    CHECK(fake.log[2].info.attempt == 2u);
    confirm_last(T0 + 220u);
    {
        td_stats_t td;
        CHECK(td_snap(T0 + 220u, &td) == TD_OK && td.cache_depth == 2u);
    }
}

static void test_oversized_selector_record(void)
{
    static uint8_t big[TD_ENTRY_MAX_BYTES + 8u];
    uint8_t drain[TD_ENTRY_MAX_BYTES + 8u];
    size_t drain_len = 0u;
    td_stats_t td;
    gw_pump_stats_t st;

    scenario_begin(1u, 100000u);
    memset(big, 0x7Bu, sizeof big);
    seed_offline(100u, 500u);
    seed_control(big, sizeof big, 200u);
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);

    CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_OVERSIZED);
    CHECK(fake.calls == 0); /* never handed to the transport */
    CHECK(tx_queue_dequeue(&P.pipeline.queue, drain, 0u, &drain_len, NULL,
                           NULL) == TX_QUEUE_ERR_SHORT_BUF);
    {
        tx_queue_stats_t qs;
        CHECK(tx_queue_stats(&P.pipeline.queue, T0, &qs) == TX_QUEUE_OK &&
              qs.depth == 1u); /* source untouched */
    }
    CHECK(gw_pump_tick(pump_ptr(), T0 + 50u) == GW_PUMP_PACED);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 101u) == GW_PUMP_OVERSIZED);
    CHECK(gw_pump_stats(pump_ptr(), T0 + 101u, &st) == GW_PUMP_OK);
    CHECK(st.oversized_selects == 2u);

    /* wiring-level recovery: remove the oversized record, history flows */
    CHECK(tx_queue_dequeue(&P.pipeline.queue, drain, sizeof drain, &drain_len,
                           NULL, NULL) == TX_QUEUE_OK &&
          drain_len == sizeof big);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 202u) == GW_PUMP_SENT);
    CHECK(fake.log[0].info.class_tag == TD_CLASS_REPLAY);
    confirm_last(T0 + 210u);
    CHECK(td_snap(T0 + 210u, &td) == TD_OK && td.cache_depth == 0u);
}

static void test_time_watermark_and_idle_puback(void)
{
    gw_pump_stats_t st;
    scenario_begin(1u, 100000u);
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);
    CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_IDLE);
    CHECK(gw_pump_tick(pump_ptr(), T0 - 1u) == GW_PUMP_ERR_TIME);
    CHECK(gw_pump_ready(pump_ptr(), T0 - 1u) == GW_PUMP_ERR_TIME);
    CHECK(gw_pump_stats(pump_ptr(), T0 - 1u, &st) == GW_PUMP_ERR_TIME);
    CHECK(gw_pump_on_puback(pump_ptr(), 1u, 3u, false, T0 - 1u) ==
          GW_PUMP_ERR_TIME);
    CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_IDLE); /* still healthy */

    CHECK(gw_pump_on_puback(pump_ptr(), 1u, 0u, false, T0 + 1u) ==
          GW_PUMP_ERR_ARGS); /* zero packet id */
    CHECK(gw_pump_on_puback(pump_ptr(), 1u, 3u, false, T0 + 2u) ==
          GW_PUMP_ACK_NO_INFLIGHT);
    CHECK(gw_pump_stats(pump_ptr(), T0 + 3u, &st) == GW_PUMP_OK);
    CHECK(st.started && st.ready && st.generation == 1u && st.sends == 0u &&
          st.no_inflight_acks == 1u && st.pace_remaining_ms == 0u);
}

static void test_waiting_and_stats_ages(void)
{
    gw_pump_stats_t st;
    scenario_begin(1u, 100000u);
    seed_offline(100u, 500u);
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 10u) == GW_PUMP_SENT);
    CHECK(gw_pump_stats(pump_ptr(), T0 + 10u, &st) == GW_PUMP_OK);
    CHECK(st.submitted && st.submitted_generation == 1u &&
          st.submitted_packet_id == 1u && st.submitted_age_ms == 0u &&
          st.ack_deadline_ms == T0 + 510u);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 210u) == GW_PUMP_WAITING);
    CHECK(gw_pump_stats(pump_ptr(), T0 + 210u, &st) == GW_PUMP_OK);
    CHECK(st.submitted_age_ms == 200u);
    CHECK(guards_ok());
}

static void test_multi_inflight_out_of_order_and_duplicate(void)
{
    gw_pump_config_t wide = def_cfg;
    gw_pump_stats_t st;
    td_stats_t td;
    uint8_t record[4];
    unsigned int i;

    scenario_begin(1u, 100000u);
    rebind_delivery(20u);
    wide.inflight_window = 16u;
    CHECK(gw_pump_start(pump_ptr(), &P.pipeline, &wide, fake_submit,
                        NULL, 2u) == GW_PUMP_OK);
    cur_gen = 2u;
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);

    for (i = 0u; i < 16u; ++i) {
        record[0] = (uint8_t)i;
        record[1] = 0xA0u;
        record[2] = (uint8_t)(i ^ 0x5Au);
        record[3] = 0x3Cu;
        CHECK(tx_queue_enqueue(&P.pipeline.queue, TX_QUEUE_PRIO_LIVE,
                               record, sizeof record,
                               T0 + (uint64_t)i) == TX_QUEUE_OK);
        CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_SENT);
    }
    CHECK(fake.calls == 16);
    CHECK(gw_pump_stats(pump_ptr(), T0, &st) == GW_PUMP_OK);
    CHECK(st.inflight_window == 16u && st.inflight_count == 16u &&
          st.sends == 16u);
    CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_WAITING);

    CHECK(gw_pump_on_puback(pump_ptr(), 2u, 16u, false, T0 + 1u) ==
          GW_PUMP_ACK_CONFIRMED);
    CHECK(gw_pump_on_puback(pump_ptr(), 2u, 15u, false, T0 + 2u) ==
          GW_PUMP_ACK_CONFIRMED);
    CHECK(gw_pump_stats(pump_ptr(), T0 + 2u, &st) == GW_PUMP_OK);
    CHECK(st.inflight_count == 14u && st.confirms == 2u);
    for (i = 14u; i >= 1u; --i) {
        CHECK(gw_pump_on_puback(pump_ptr(), 2u, (uint16_t)i, false,
                                T0 + 3u) == GW_PUMP_ACK_CONFIRMED);
    }
    CHECK(td_snap(T0 + 3u, &td) == TD_OK);
    CHECK(td.inflight_count == 0u && td.cache_depth == 0u &&
          td.acks_unmatched == 0u);

    CHECK(gw_pump_on_puback(pump_ptr(), 2u, 16u, false, T0 + 4u) ==
          GW_PUMP_ACK_NO_INFLIGHT);
    CHECK(gw_pump_stats(pump_ptr(), T0 + 4u, &st) == GW_PUMP_OK);
    CHECK(st.fail_closed && st.no_inflight_acks == 1u);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 5u) == GW_PUMP_ERR_FAIL_CLOSED);
}

static void test_multi_refusal_disconnect_wrap(void)
{
    gw_pump_config_t wide = def_cfg;
    gw_pump_stats_t st;
    td_stats_t td;
    uint8_t record[] = { 0xC3u, 0x4Au, 0x11u };

    scenario_begin(1u, 100000u);
    rebind_delivery(20u);
    wide.inflight_window = 4u;
    CHECK(gw_pump_start(pump_ptr(), &P.pipeline, &wide, fake_submit,
                        NULL, 10u) == GW_PUMP_OK);
    cur_gen = 10u;
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);
    CHECK(tx_queue_enqueue(&P.pipeline.queue, TX_QUEUE_PRIO_LIVE, record,
                           sizeof record, T0) == TX_QUEUE_OK);
    fake.refuse = true;
    CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_REFUSED);
    CHECK(td_snap(T0, &td) == TD_OK);
    CHECK(td.inflight_state == TD_SLOT_SELECTED &&
          td.inflight_kind == TD_KIND_REALTIME && td.cache_depth == 1u);
    fake.refuse = false;
    CHECK(gw_pump_tick(pump_ptr(), T0 + 101u) == GW_PUMP_SENT);
    CHECK(fake_log_equal(0, 1) && fake.log[1].info.attempt == 1u);
    CHECK(gw_pump_on_puback(pump_ptr(), 10u, fake_last_pid(), false,
                            T0 + 102u) == GW_PUMP_ACK_CONFIRMED);

    CHECK(td_cache_store(&P.pipeline.delivery, record, sizeof record,
                         T0 + 200u) == TD_OK);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 300u) == GW_PUMP_SENT);
    CHECK(gw_pump_on_disconnect(pump_ptr(), 10u) ==
          GW_PUMP_DISCONNECT_RETAINED);
    CHECK(gw_pump_stats(pump_ptr(), T0 + 301u, &st) == GW_PUMP_OK);
    CHECK(!st.ready && st.inflight_count == 0u);
    CHECK(gw_pump_start(pump_ptr(), &P.pipeline, &wide, fake_submit,
                        NULL, 11u) == GW_PUMP_OK);
    cur_gen = 11u;
    CHECK(gw_pump_ready(pump_ptr(), T0 + 400u) == GW_PUMP_OK);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 401u) == GW_PUMP_SENT);
    CHECK(fake.log[3].info.attempt == 2u && fake_log_equal(2, 3));
    CHECK(gw_pump_on_puback(pump_ptr(), 10u, fake.log[2].pid, false,
                            T0 + 402u) == GW_PUMP_ACK_STALE);
    CHECK(gw_pump_on_puback(pump_ptr(), 11u, fake_last_pid(), false,
                            T0 + 403u) == GW_PUMP_ACK_CONFIRMED);

    scenario_begin(3u, 200000u);
    rebind_delivery(20u);
    fake.next_pid = UINT16_MAX;
    CHECK(gw_pump_start(pump_ptr(), &P.pipeline, &wide, fake_submit,
                        NULL, 4u) == GW_PUMP_OK);
    CHECK(gw_pump_ready(pump_ptr(), T0) == GW_PUMP_OK);
    CHECK(td_cache_store(&P.pipeline.delivery, record, sizeof record,
                         T0) == TD_OK);
    CHECK(gw_pump_tick(pump_ptr(), T0) == GW_PUMP_SENT);
    CHECK(td_cache_store(&P.pipeline.delivery, record, sizeof record,
                         T0 + 1u) == TD_OK);
    CHECK(gw_pump_tick(pump_ptr(), T0 + 1u) == GW_PUMP_ERR_FAIL_CLOSED);
    CHECK(gw_pump_stats(pump_ptr(), T0 + 1u, &st) == GW_PUMP_OK);
    CHECK(st.fail_cause == GW_PUMP_FAIL_INVALID_PID && st.invalid_submits == 1u);
}

/* ---- suite ---- */

static void test_begin(const char *name)
{
    printf("[run] %s\n", name);
    fflush(stdout);
}

int main(void)
{
    test_begin("validation");
    test_validation_and_names();
    test_begin("no_send_before_ready");
    test_no_send_before_ready();
    test_begin("priority_and_lanes");
    test_priority_and_lanes();
    test_begin("reconnect_old_ack");
    test_reconnect_old_ack();
    test_begin("negative_ack_pace");
    test_negative_ack_pace();
    test_begin("timeout_retires_generation");
    test_timeout_retires_generation();
    test_begin("puback_at_deadline_applies_timeout");
    test_puback_at_deadline_applies_timeout();
    test_begin("invalid_pid_fail_closed");
    test_invalid_pid_fail_closed();
    test_begin("refusal_preserves_bytes");
    test_refusal_preserves_bytes();
    test_begin("refused_history_retry_keeps_pin");
    test_refused_history_retry_keeps_pin();
    test_begin("replay_window");
    test_replay_window();
    test_begin("realtime_preempt_after_negative_ack");
    test_realtime_preempt_after_negative_ack();
    test_begin("oversized_selector_record");
    test_oversized_selector_record();
    test_begin("time_watermark_and_idle_puback");
    test_time_watermark_and_idle_puback();
    test_begin("waiting_and_stats_ages");
    test_waiting_and_stats_ages();
    test_begin("multi_inflight_out_of_order_and_duplicate");
    test_multi_inflight_out_of_order_and_duplicate();
    test_begin("multi_refusal_disconnect_wrap");
    test_multi_refusal_disconnect_wrap();

    CHECK(guards_ok());
    printf("checks=%d failed=%d sizeof(gw_pump_t)=%zu\n", s_run, s_fail,
           sizeof(gw_pump_t));
    if (s_fail != 0) {
        printf("GATEWAY_SEND_PUMP HOST TESTS: FAIL\n");
        return 1;
    }
    printf("GATEWAY_SEND_PUMP HOST TESTS: PASS\n");
    return 0;
}
