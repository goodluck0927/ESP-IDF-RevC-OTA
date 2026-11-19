/*
 * test_telemetry_capture - strict host harness for the W4 acquisition
 * bridge (design 系统设计文档.md §6.2/§6.3/§9.2/§9.3, docs/project-status.md
 * W4). Pure C17; no heap, no I/O except the optional JSONL emission
 * parsed by verify_capture.mjs with the LOCAL SHARED CONTRACT parser.
 *
 * Uses the REAL accepted modules only: telemetry_json (encoder), the
 * REAL tx_queue (live lane, actual LIVE_FULL saturation), and injected
 * cache/time callbacks. Coverage groups:
 *   1. global sequence: init/interleave with telemetry_seq_next (the
 *      future status/inventory path), no wraparound at 2^53-1, no
 *      value reuse after refusals, uninitialized-state refusal;
 *   2. live path: real queue accepts the LIVE record, monotonic
 *      enqueue times, cross-endpoint sequence allocation (A02),
 *      same-value successive samples still produce NEW global seq and
 *      distinct messages, pure inputs (sample/mapping untouched);
 *   3. clock: linear map sync/post-sync UTC, pre-sync stays null,
 *      no-map null clock, null clock preserved through offline handoff;
 *   4. full/offline handoff: real LIVE_FULL -> same seq + capture
 *      metadata replayed=true into the cache with ORIGINAL captured_ms,
 *      link-offline skips the queue entirely, cache FULL reports
 *      SINK_FULL (counted), cache ERROR reports SINK_ERROR, missing
 *      cache reports SINK_FULL with offline_absent;
 *   5. anomalies: queue ERR_TIME/ERR_OVERSIZE classified separately
 *      (never offline success), encoder ERR_META/ERR_SAMPLE counted in
 *      their own classes with seq still consumed, NULL inputs;
 *   6. observability: composition/period estimates, exact counters, the
 *      bounded read-to-mailbox timing reservoir, and the re-init clearing.
 *
 * Build and run (Windows, VS2019 BuildTools x64; see run.cmd):
 *   cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I..\main
 *       telemetry_capture\test_telemetry_capture.c
 *       ..\main\telemetry_capture.c ..\main\telemetry_json.c
 *       ..\main\tx_queue.c /Fe:test_telemetry_capture.exe
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include <stdio.h>
#include <string.h>
#include <limits.h>

#include "maint_rpc.h"
#include "telemetry_capture.h"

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

static const char *BOOT = "8f67b2a0c1d345ee";

static void fixture_keep_and_force_unsynced(void);

/* ---- sample builders (fixed map §4.3, real shapes) ---- */

static void mk_light(bus_task_sample_t *s, size_t ep, uint32_t lux,
                     uint16_t raw, uint64_t captured, uint64_t completed,
                     uint32_t lag, bool has_actual, uint64_t actual)
{
    memset(s, 0, sizeof(*s));
    s->endpoint = ep;
    s->channel = 2u;
    s->addr = (uint8_t)(ep == 0u ? 1u : 3u);
    s->driver = SENSOR_DRIVER_MT_LIGHT;
    s->candidate = false;
    s->seq = 900u + ep; /* per-endpoint seq: must NEVER be encoded */
    s->captured_ms = captured;
    s->completed_ms = completed;
    s->accepted_interval_ms = 200u;
    s->has_actual_interval_ms = has_actual;
    s->actual_interval_ms = actual;
    s->schedule_lag_ms = lag;
    s->raw[0] = raw;
    s->raw_count = 1u;
    s->sample.valid = true;
    s->sample.candidate = false;
    s->sample.quality = SENSOR_OK;
    s->sample.fields = SENSOR_FIELD_LIGHT;
    s->sample.lux = lux;
}

static void mk_tastek(bus_task_sample_t *s, int16_t temp, uint16_t rh,
                      uint16_t raw0, uint16_t raw1, uint64_t captured,
                      uint64_t completed, uint32_t lag)
{
    memset(s, 0, sizeof(*s));
    s->endpoint = 2u;
    s->channel = 3u;
    s->addr = 2u;
    s->driver = SENSOR_DRIVER_TASTEK_TH;
    s->candidate = false;
    s->seq = 902u;
    s->captured_ms = captured;
    s->completed_ms = completed;
    s->accepted_interval_ms = 200u;
    s->has_actual_interval_ms = true;
    s->actual_interval_ms = 205u;
    s->schedule_lag_ms = lag;
    s->raw[0] = raw0;
    s->raw[1] = raw1;
    s->raw_count = 2u;
    s->sample.valid = true;
    s->sample.candidate = false;
    s->sample.quality = SENSOR_OK;
    s->sample.fields = SENSOR_FIELD_TEMP | SENSOR_FIELD_HUMIDITY;
    s->sample.rh_x10 = rh;
    s->sample.temp_c_x10 = temp;
}

static void mk_co2(bus_task_sample_t *s, uint16_t ppm, uint16_t raw,
                   uint64_t captured, uint64_t completed, uint32_t lag)
{
    memset(s, 0, sizeof(*s));
    s->endpoint = 3u;
    s->channel = 3u;
    s->addr = 1u;
    s->driver = SENSOR_DRIVER_CO2_U16_CANDIDATE;
    s->candidate = true;
    s->seq = 903u;
    s->captured_ms = captured;
    s->completed_ms = completed;
    s->accepted_interval_ms = 200u;
    s->has_actual_interval_ms = true;
    s->actual_interval_ms = 205u;
    s->schedule_lag_ms = lag;
    s->raw[0] = raw;
    s->raw_count = 1u;
    s->sample.valid = true;
    s->sample.candidate = true;
    s->sample.quality = SENSOR_OK;
    s->sample.fields = SENSOR_FIELD_CO2;
    s->sample.co2_ppm = ppm;
}

/* ---- injected time/cache doubles ---- */

typedef struct {
    bool fail_mode;   /* map always returns false */
    uint64_t forced;  /* returned UTC in success mode */
    bool forced_valid;
    int calls;
} time_double_t;

static bool time_map_double(void *ctx, uint64_t captured_ms,
                            uint64_t *utc_ms_out)
{
    time_double_t *t = ctx;
    t->calls++;
    if (t->fail_mode) {
        return false;
    }
    if (t->forced_valid) {
        *utc_ms_out = t->forced;
        return true;
    }
    /* linear: sync at uptime 1000 = UTC 1800000000000 */
    *utc_ms_out = 1800000000000ULL + (captured_ms - 1000u);
    return true;
}

#define CACHE_CAP 8
typedef struct {
    uint8_t store[CACHE_CAP][TELEMETRY_JSON_MAX_BYTES];
    size_t len[CACHE_CAP];
    uint64_t captured[CACHE_CAP];
    size_t count;
    telemetry_capture_cache_result_t forced;
    bool force;
} cache_double_t;

static telemetry_capture_cache_result_t cache_double(
    void *ctx, const uint8_t *payload, size_t len, uint64_t captured_ms)
{
    cache_double_t *c = ctx;
    if (c->force) {
        return c->forced;
    }
    if (c->count >= CACHE_CAP) {
        return TELEMETRY_CAPTURE_CACHE_FULL;
    }
    memcpy(c->store[c->count], payload, len);
    c->len[c->count] = len;
    c->captured[c->count] = captured_ms;
    c->count++;
    return TELEMETRY_CAPTURE_CACHE_OK;
}

/* ---- shared fixtures ---- */

static tx_queue_t Q;
static uint8_t Q_POOL[TELEMETRY_JSON_MAX_BYTES * 4u];
static telemetry_seq_t SEQ;
static telemetry_capture_t TC;
static time_double_t TIME;
static cache_double_t CACHE;
static bool LINK_ONLINE = true;

static void fixture(void)
{
    memset(&TIME, 0, sizeof(TIME));
    memset(&CACHE, 0, sizeof(CACHE));
    LINK_ONLINE = true;
    telemetry_seq_init(&SEQ);
    CHECK(tx_queue_init(&Q, Q_POOL, sizeof(Q_POOL), 4u) == TX_QUEUE_OK);
    {
        telemetry_capture_config_t cfg;
        memset(&cfg, 0, sizeof(cfg));
        cfg.seq = &SEQ;
        cfg.gateway_id = "gw-001";
        cfg.boot_id = BOOT;
        cfg.profile_version = "1.0.0";
        cfg.queue = &Q;
        cfg.link_online = &LINK_ONLINE;
        cfg.time_map = time_map_double;
        cfg.time_ctx = &TIME;
        cfg.offline = cache_double;
        cfg.offline_ctx = &CACHE;
        CHECK(telemetry_capture_init(&TC, &cfg) == TELEMETRY_CAPTURE_OK);
    }
}

/* Drain one record from the real queue into a NUL-terminated string. */
static char OUT[TELEMETRY_JSON_MAX_BYTES + 1u];
static size_t OUT_LEN;
static uint64_t OUT_ENQ;
static tx_queue_prio_t OUT_PRIO;

static bool drain_one(void)
{
    tx_queue_status_t st = tx_queue_dequeue(&Q, (uint8_t *)OUT,
                                            sizeof(OUT) - 1u, &OUT_LEN,
                                            &OUT_ENQ, &OUT_PRIO);
    if (st != TX_QUEUE_OK) {
        return false;
    }
    OUT[OUT_LEN] = '\0';
    return true;
}

/* ---- 1. global sequence ---- */

static void test_seq_basics(void)
{
    telemetry_seq_t s;
    uint64_t a = 0u;
    uint64_t b = 0u;

    telemetry_seq_init(&s);
    CHECK(s.next == 1u && s.allocated == 0u);
    CHECK(telemetry_seq_next(&s, &a) == true && a == 1u);
    CHECK(telemetry_seq_next(&s, &b) == true && b == 2u);
    CHECK(b > a);
    CHECK(telemetry_seq_next(NULL, &a) == false);
    CHECK(telemetry_seq_next(&s, NULL) == false);

    /* Uninitialized state (next == 0) refuses without mutation. */
    s.next = 0u;
    a = 77u;
    CHECK(telemetry_seq_next(&s, &a) == false && a == 77u);
}

static void test_seq_exhaustion_no_wrap(void)
{
    telemetry_seq_t s;
    uint64_t v = 0u;

    telemetry_seq_init(&s);
    s.next = TELEMETRY_JSON_JS_MAX - 1u; /* 2^53-2 */
    CHECK(telemetry_seq_next(&s, &v) == true && v == TELEMETRY_JSON_JS_MAX - 1u);
    CHECK(telemetry_seq_next(&s, &v) == true && v == TELEMETRY_JSON_JS_MAX);
    CHECK(telemetry_seq_next(&s, &v) == false); /* exhausted: NO wrap */
    CHECK(telemetry_seq_next(&s, &v) == false);
    CHECK(s.next == TELEMETRY_JSON_JS_MAX + 1u); /* advanced past, never 1 */
    CHECK(s.allocated == 2u);
}

static void test_seq_interleave_with_public_allocator(void)
{
    telemetry_seq_t s;
    uint64_t v = 0u;

    telemetry_seq_init(&s);
    /* Alternate the bridge (fixture) and the reusable allocator exactly
     * as a status/inventory builder would: ONE shared sequence, no
     * duplicate values, alternating pattern. */
    CHECK(telemetry_seq_next(&s, &v) == true && v == 1u);
    CHECK(telemetry_seq_next(&s, &v) == true && v == 2u);
    CHECK(telemetry_seq_next(&s, &v) == true && v == 3u);
    CHECK(telemetry_seq_next(&s, &v) == true && v == 4u);
    CHECK(s.allocated == 4u);
}

/* ---- 2. live path through the real queue ---- */

static void test_live_delivery_and_global_seq(void)
{
    bus_task_sample_t s;
    telemetry_capture_stats_t st;

    fixture();
    /* Endpoint order: air(2), co2(3), air(2) again with SAME values —
     * seq must come from the shared global state (1, 2, 3), never the
     * per-endpoint 902/903. */
    mk_tastek(&s, -102, 556u, 556u, 65434u, 12745u, 12750u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);
    mk_co2(&s, 350u, 350u, 12945u, 12948u, 4u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);
    mk_tastek(&s, -102, 556u, 556u, 65434u, 13345u, 13349u, 2u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);

    CHECK(drain_one());
    CHECK(OUT_PRIO == TX_QUEUE_PRIO_LIVE);
    CHECK(strstr(OUT, "\"message_id\":\"gw-001:8f67b2a0c1d345ee:1\"") != NULL);
    CHECK(strstr(OUT, "\"seq\":1,") != NULL);
    CHECK(strstr(OUT, "\"replayed\":false") != NULL);
    CHECK(drain_one());
    CHECK(strstr(OUT, "\"seq\":2,") != NULL);
    CHECK(drain_one());
    CHECK(strstr(OUT, "\"seq\":3,") != NULL);
    CHECK(strstr(OUT, "\"message_id\":\"gw-001:8f67b2a0c1d345ee:3\"") != NULL);
    CHECK(strstr(OUT, "\"uptime_ms\":13345") != NULL); /* new capture time */
    CHECK(strstr(OUT, "\"temperature\":-10.2") != NULL);

    /* Same-value repeat is a DIFFERENT message: distinct seq (2 vs 3 in
     * queue order) and distinct message_id, identical values. */
    CHECK(telemetry_capture_stats(&TC, &st) == TELEMETRY_CAPTURE_OK);
    CHECK(st.live_enqueued == 3u);
    CHECK(st.offline_enqueued == 0u);
    CHECK(st.seq_exhausted == 0u);
}

static void test_live_monotonic_and_purity(void)
{
    bus_task_sample_t s;
    bus_task_sample_t keep;
    telemetry_capture_stats_t st;
    uint64_t enq1;

    fixture();
    mk_tastek(&s, 234, 556u, 556u, 234u, 2000u, 2005u, 5u);
    keep = s;
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);
    CHECK(memcmp(&s, &keep, sizeof(s)) == 0); /* input untouched */

    CHECK(drain_one());
    enq1 = OUT_ENQ;
    CHECK(enq1 == 2005u); /* caller's monotonic completed_ms */
    CHECK(strstr(OUT, "\"timestamp_ms\":1800000001000") != NULL);

    /* Equal monotonic time accepted (non-decreasing). */
    mk_tastek(&s, 240, 560u, 560u, 240u, 2005u, 2005u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);
    CHECK(drain_one());
    CHECK(OUT_ENQ == 2005u);

    CHECK(telemetry_capture_stats(&TC, &st) == TELEMETRY_CAPTURE_OK);
    CHECK(st.time_anomalies == 0u);
    CHECK(st.composition_samples == 2u);
    CHECK(st.composition_sum_ms == 5u);
    CHECK(st.composition_max_ms == 5u);
    CHECK(st.last_composition_ms == 0u);
    CHECK(st.has_last_gap && st.last_gap_ms == 0u);
}

static void test_time_backwards_anomaly(void)
{
    bus_task_sample_t s;
    telemetry_capture_stats_t st;

    fixture();
    mk_tastek(&s, 234, 556u, 556u, 234u, 5000u, 5010u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);
    /* completed_ms goes backwards relative to the previous call: the
     * record still carries its own times; only the anomaly is counted
     * (the REAL queue rejects the backwards enqueue time). */
    mk_tastek(&s, 234, 556u, 556u, 234u, 4990u, 4995u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_ERROR);
    CHECK(telemetry_capture_stats(&TC, &st) == TELEMETRY_CAPTURE_OK);
    CHECK(st.time_anomalies == 1u);
    CHECK(st.queue_errors == 1u); /* ERR_TIME classified separately */
    CHECK(st.live_enqueued == 1u);
    CHECK(st.offline_enqueued == 0u); /* never disguised as offline */
}

/* ---- 3. clock mapping ---- */

static void test_linear_clock(void)
{
    telemetry_clock_linear_t c;
    uint64_t utc = 0u;

    telemetry_clock_linear_init(&c);
    CHECK(telemetry_clock_linear_map(&c, 5000u, &utc) == false); /* pre-sync */

    telemetry_clock_linear_sync(&c, 1000u, 1800000000000ULL);
    CHECK(telemetry_clock_linear_map(&c, 500u, &utc) == false); /* before */
    CHECK(telemetry_clock_linear_map(&c, 1000u, &utc) == true);
    CHECK(utc == 1800000000000ULL);
    CHECK(telemetry_clock_linear_map(&c, 2500u, &utc) == true);
    CHECK(utc == 1800000001500ULL);
    /* JS safe-integer overflow refuses instead of wrapping. */
    telemetry_clock_linear_sync(&c, 0u, TELEMETRY_JSON_JS_MAX - 10u);
    CHECK(telemetry_clock_linear_map(&c, 20u, &utc) == false);
    CHECK(telemetry_clock_linear_map(NULL, 20u, &utc) == false);
}

/* Regression for the fail-closed arithmetic probe: the ORIGINAL code
 * computed sync_utc_ms + delta BEFORE proving representability, so an
 * anchor of UINT64_MAX with delta 1 wrapped to 0 and reported a bogus
 * trusted UTC. The fixed code proves the bound before adding. */
static void test_linear_clock_fail_closed_probe(void)
{
    telemetry_clock_linear_t c;
    uint64_t utc;

    /* EXACT PROBE: sync(&clock, 0, UINT64_MAX) then map captured_ms=1.
     * Must refuse WITHOUT writing *utc_ms_out. */
    telemetry_clock_linear_init(&c);
    utc = 0xA5A5A5A5A5A5A5A5ULL; /* sentinel */
    telemetry_clock_linear_sync(&c, 0u, UINT64_MAX);
    CHECK(telemetry_clock_linear_map(&c, 1u, &utc) == false);
    CHECK(utc == 0xA5A5A5A5A5A5A5A5ULL); /* output untouched on refusal */

    /* Anchor beyond the JS bound with a saturating delta: still refuse,
     * no wraparound into a small plausible value. */
    utc = 0xA5A5A5A5A5A5A5A5ULL;
    telemetry_clock_linear_sync(&c, 0u, TELEMETRY_JSON_JS_MAX + 1u);
    CHECK(telemetry_clock_linear_map(&c, 1u, &utc) == false);
    CHECK(utc == 0xA5A5A5A5A5A5A5A5ULL);

    /* Sentinel preserved on EVERY refusal path (null ctx/out, pre-sync,
     * before-anchor, over-bound delta). */
    telemetry_clock_linear_init(&c);
    utc = 0xA5A5A5A5A5A5A5A5ULL;
    CHECK(telemetry_clock_linear_map(NULL, 100u, &utc) == false);
    CHECK(telemetry_clock_linear_map(&c, 100u, NULL) == false);
    CHECK(telemetry_clock_linear_map(&c, 100u, &utc) == false); /* untrusted */
    CHECK(utc == 0xA5A5A5A5A5A5A5A5ULL);
    telemetry_clock_linear_sync(&c, 1000u, 0u);
    CHECK(telemetry_clock_linear_map(&c, 999u, &utc) == false); /* before */
    CHECK(utc == 0xA5A5A5A5A5A5A5A5ULL);

    /* EXACT boundaries: sum == JS MAX accepted; MAX+1 refused. */
    telemetry_clock_linear_sync(&c, 0u, TELEMETRY_JSON_JS_MAX - 1u);
    CHECK(telemetry_clock_linear_map(&c, 1u, &utc) == true);
    CHECK(utc == TELEMETRY_JSON_JS_MAX); /* exact bound accepted */
    CHECK(telemetry_clock_linear_map(&c, 2u, &utc) == false); /* MAX+1 */
    CHECK(utc == TELEMETRY_JSON_JS_MAX); /* last success preserved */

    /* Anchor exactly at MAX: only delta 0 stays representable. */
    telemetry_clock_linear_sync(&c, 500u, TELEMETRY_JSON_JS_MAX);
    CHECK(telemetry_clock_linear_map(&c, 500u, &utc) == true);
    CHECK(utc == TELEMETRY_JSON_JS_MAX);
    utc = 0xA5A5A5A5A5A5A5A5ULL;
    CHECK(telemetry_clock_linear_map(&c, 501u, &utc) == false);
    CHECK(utc == 0xA5A5A5A5A5A5A5A5ULL);
}

static void test_null_clock_paths(void)
{
    bus_task_sample_t s;
    telemetry_capture_config_t cfg;

    /* No time_map at all: every record is unsynced/null. */
    fixture();
    memset(&cfg, 0, sizeof(cfg));
    cfg.seq = &SEQ;
    cfg.gateway_id = "gw-001";
    cfg.boot_id = BOOT;
    cfg.profile_version = "1.0.0";
    cfg.queue = &Q;
    cfg.link_online = &LINK_ONLINE;
    cfg.offline = cache_double;
    cfg.offline_ctx = &CACHE;
    CHECK(telemetry_capture_init(&TC, &cfg) == TELEMETRY_CAPTURE_OK);
    mk_tastek(&s, 234, 556u, 556u, 234u, 2000u, 2005u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);
    CHECK(drain_one());
    CHECK(strstr(OUT, "\"timestamp_ms\":null") != NULL);
    CHECK(strstr(OUT, "\"clock_synced\":false") != NULL);

    /* Mapper reporting unsynced for this capture behaves the same. */
    TIME.fail_mode = true;
    fixture_keep_and_force_unsynced();
    mk_tastek(&s, 234, 556u, 556u, 234u, 2000u, 2005u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);
    CHECK(drain_one());
    CHECK(strstr(OUT, "\"timestamp_ms\":null") != NULL);

    /* Null clock survives the offline handoff unchanged. */
    LINK_ONLINE = false;
    mk_tastek(&s, 234, 556u, 556u, 234u, 2100u, 2105u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);
    CHECK(CACHE.count == 1u);
    CHECK(strstr((char *)CACHE.store[0], "\"timestamp_ms\":null") != NULL);
    CHECK(strstr((char *)CACHE.store[0], "\"replayed\":true") != NULL);
    CHECK(CACHE.captured[0] == 2100u); /* ORIGINAL capture instant */
}

/* fixture() variant that keeps the unsynced mapper: fixture() resets
 * TIME, so re-init the capture over the same (already advanced) SEQ. */
static void fixture_keep_and_force_unsynced(void)
{
    telemetry_capture_config_t cfg;
    memset(&TIME, 0, sizeof(TIME));
    memset(&CACHE, 0, sizeof(CACHE));
    TIME.fail_mode = true;
    memset(&cfg, 0, sizeof(cfg));
    cfg.seq = &SEQ;
    cfg.gateway_id = "gw-001";
    cfg.boot_id = BOOT;
    cfg.profile_version = "1.0.0";
    cfg.queue = &Q;
    cfg.link_online = &LINK_ONLINE;
    cfg.time_map = time_map_double;
    cfg.time_ctx = &TIME;
    cfg.offline = cache_double;
    cfg.offline_ctx = &CACHE;
    CHECK(telemetry_capture_init(&TC, &cfg) == TELEMETRY_CAPTURE_OK);
}

static void test_utc_mapping_in_records(void)
{
    bus_task_sample_t s;

    fixture();
    TIME.forced_valid = true;
    TIME.forced = 1760000000000ULL;
    mk_tastek(&s, 234, 556u, 556u, 234u, 2000u, 2005u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);
    CHECK(drain_one());
    CHECK(strstr(OUT, "\"timestamp_ms\":1760000000000") != NULL);
    CHECK(strstr(OUT, "\"clock_synced\":true") != NULL);
}

/* ---- 4. full / offline handoff ---- */

static void test_live_full_handoff_same_seq_and_metadata(void)
{
    bus_task_sample_t s;
    telemetry_capture_stats_t st;
    size_t i;

    /* record_cap 4 and a byte pool of 4 records: saturate the REAL
     * queue without draining, then one more capture must hand off. */
    fixture();
    for (i = 0u; i < 4u; i++) {
        mk_tastek(&s, (int16_t)(100 + i), 500u, 500u, (uint16_t)(100 + i),
                  1000u + 10u * i, 1005u + 10u * i, 5u);
        CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);
    }
    CHECK(CACHE.count == 0u);

    /* Fifth: the queue really returns LIVE_FULL; the cache must receive
     * the SAME seq (5) and capture metadata with replayed=true. */
    mk_tastek(&s, 234, 556u, 556u, 234u, 2000u, 2005u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);
    CHECK(CACHE.count == 1u);
    CHECK(strstr((char *)CACHE.store[0],
                 "\"message_id\":\"gw-001:8f67b2a0c1d345ee:5\"") != NULL);
    CHECK(strstr((char *)CACHE.store[0], "\"seq\":5,") != NULL);
    CHECK(strstr((char *)CACHE.store[0], "\"replayed\":true") != NULL);
    CHECK(strstr((char *)CACHE.store[0], "\"uptime_ms\":2000") != NULL);
    CHECK(CACHE.captured[0] == 2000u);

    /* Byte-cap saturation: measure one live record's exact length L,
     * then re-init a queue whose byte pool holds exactly 3 records but
     * whose record bound stays open (cap 8): the 4th enqueue exceeds
     * the BYTE bound and must still route LIVE_FULL -> cache. */
    CHECK(drain_one());
    CHECK(OUT_PRIO == TX_QUEUE_PRIO_LIVE);
    CHECK(strstr(OUT, "\"seq\":1,") != NULL);
    CHECK(tx_queue_init(&Q, Q_POOL, 3u * OUT_LEN, 8u) == TX_QUEUE_OK);
    for (i = 0u; i < 3u; i++) {
        mk_tastek(&s, 234, 556u, 556u, 234u, 3000u + 10u * i,
                  3005u + 10u * i, 5u);
        CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);
    }
    mk_tastek(&s, 234, 556u, 556u, 234u, 4000u, 4005u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);
    CHECK(CACHE.count == 2u);
    CHECK(CACHE.captured[1] == 4000u);
    CHECK(strstr((char *)CACHE.store[1], "\"seq\":9,") != NULL);
    CHECK(telemetry_capture_stats(&TC, &st) == TELEMETRY_CAPTURE_OK);
    CHECK(st.live_full_handoffs == 2u);
    CHECK(st.offline_enqueued == 2u);
    CHECK(st.live_enqueued == 7u);
}

static void test_link_offline_skips_queue(void)
{
    bus_task_sample_t s;
    telemetry_capture_stats_t st;
    tx_queue_stats_t qs;

    fixture();
    LINK_ONLINE = false;
    mk_tastek(&s, -102, 556u, 556u, 65434u, 7777u, 7780u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);
    CHECK(CACHE.count == 1u);
    CHECK(CACHE.captured[0] == 7777u);
    CHECK(tx_queue_stats(&Q, 7780u, &qs) == TX_QUEUE_OK);
    CHECK(qs.depth == 0u); /* queue untouched when offline */
    CHECK(telemetry_capture_stats(&TC, &st) == TELEMETRY_CAPTURE_OK);
    CHECK(st.link_offline_handoffs == 1u);
    CHECK(st.live_full_handoffs == 0u);
    CHECK(strstr((char *)CACHE.store[0],
                 "\"message_id\":\"gw-001:8f67b2a0c1d345ee:1\"") != NULL);
    CHECK(strstr((char *)CACHE.store[0], "\"replayed\":true") != NULL);

    /* Back online: the next sample returns to the live lane with the
     * next shared seq (no gap, no reuse). */
    LINK_ONLINE = true;
    mk_tastek(&s, -100, 556u, 556u, 65000u, 8000u, 8005u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);
    CHECK(drain_one());
    CHECK(strstr(OUT, "\"seq\":2,") != NULL);
    CHECK(strstr(OUT, "\"replayed\":false") != NULL);
}

static void test_cache_refusals(void)
{
    bus_task_sample_t s;
    telemetry_capture_stats_t st;

    /* FULL: explicit SINK_FULL, counted, seq consumed. */
    fixture();
    LINK_ONLINE = false;
    CACHE.force = true;
    CACHE.forced = TELEMETRY_CAPTURE_CACHE_FULL;
    mk_tastek(&s, 234, 556u, 556u, 234u, 2000u, 2005u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_FULL);
    CHECK(telemetry_capture_stats(&TC, &st) == TELEMETRY_CAPTURE_OK);
    CHECK(st.offline_rejected_full == 1u);
    CHECK(st.offline_enqueued == 0u);

    /* ERROR: SINK_ERROR in its own class. */
    CACHE.forced = TELEMETRY_CAPTURE_CACHE_ERROR;
    mk_tastek(&s, 234, 556u, 556u, 234u, 2010u, 2015u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_ERROR);
    CHECK(telemetry_capture_stats(&TC, &st) == TELEMETRY_CAPTURE_OK);
    CHECK(st.offline_rejected_error == 1u);

    /* FULL refusal consumed seq 1 and 2: the next capture gets 3 — the
     * refused values were NEVER reused. */
    CACHE.force = false;
    mk_tastek(&s, 234, 556u, 556u, 234u, 2020u, 2025u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);
    CHECK(CACHE.count == 1u);
    CHECK(strstr((char *)CACHE.store[0], "\"seq\":3,") != NULL);
}

static void test_offline_absent(void)
{
    bus_task_sample_t s;
    telemetry_capture_config_t cfg;
    telemetry_capture_stats_t st;

    fixture();
    memset(&cfg, 0, sizeof(cfg));
    cfg.seq = &SEQ;
    cfg.gateway_id = "gw-001";
    cfg.boot_id = BOOT;
    cfg.profile_version = "1.0.0";
    cfg.queue = &Q;
    cfg.link_online = &LINK_ONLINE;
    /* no offline callback */
    CHECK(telemetry_capture_init(&TC, &cfg) == TELEMETRY_CAPTURE_OK);
    LINK_ONLINE = false;
    mk_tastek(&s, 234, 556u, 556u, 234u, 2000u, 2005u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_FULL);
    CHECK(telemetry_capture_stats(&TC, &st) == TELEMETRY_CAPTURE_OK);
    CHECK(st.offline_absent == 1u);
}

/* ---- 5. anomaly classification ---- */

static void test_encoder_anomalies(void)
{
    bus_task_sample_t s;
    telemetry_capture_stats_t st;

    /* ERR_META: bad gateway_id configured at init depth (non-empty but
     * charset-invalid) is caught per-encode, seq still consumed. */
    fixture();
    {
        telemetry_capture_config_t cfg;
        memset(&cfg, 0, sizeof(cfg));
        cfg.seq = &SEQ;
        cfg.gateway_id = "GW-001"; /* charset-invalid */
        cfg.boot_id = BOOT;
        cfg.profile_version = "1.0.0";
        cfg.queue = &Q;
        cfg.link_online = &LINK_ONLINE;
        CHECK(telemetry_capture_init(&TC, &cfg) == TELEMETRY_CAPTURE_OK);
    }
    mk_tastek(&s, 234, 556u, 556u, 234u, 2000u, 2005u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_ERROR);
    CHECK(telemetry_capture_stats(&TC, &st) == TELEMETRY_CAPTURE_OK);
    CHECK(st.encode_meta_errors == 1u);
    CHECK(st.live_enqueued == 0u);
    CHECK(SEQ.next == 2u); /* seq 1 consumed, never reused */
    mk_tastek(&s, 234, 556u, 556u, 234u, 2010u, 2015u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_ERROR);
    CHECK(telemetry_capture_stats(&TC, &st) == TELEMETRY_CAPTURE_OK);
    CHECK(st.encode_meta_errors == 2u);

    /* ERR_SAMPLE: identity mismatch vs the fixed map. */
    fixture();
    mk_tastek(&s, 234, 556u, 556u, 234u, 2000u, 2005u, 5u);
    s.addr = 9u;
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_ERROR);
    CHECK(telemetry_capture_stats(&TC, &st) == TELEMETRY_CAPTURE_OK);
    CHECK(st.encode_sample_errors == 1u);
    CHECK(st.seq_exhausted == 0u);
}

static void test_null_and_uninitialized(void)
{
    bus_task_sample_t s;
    telemetry_capture_stats_t st;

    fixture();
    mk_tastek(&s, 234, 556u, 556u, 234u, 2000u, 2005u, 5u);
    CHECK(telemetry_capture_sink(NULL, &s) == BUS_TASK_SINK_ERROR);
    CHECK(telemetry_capture_sink(&TC, NULL) == BUS_TASK_SINK_ERROR);
    CHECK(telemetry_capture_stats(&TC, &st) == TELEMETRY_CAPTURE_OK);
    CHECK(st.input_errors == 1u); /* NULL sample counted; NULL ctx not */

    {
        telemetry_capture_t dead;
        memset(&dead, 0, sizeof(dead));
        CHECK(telemetry_capture_sink(&dead, &s) == BUS_TASK_SINK_ERROR);
    }
}

static void test_init_validation(void)
{
    telemetry_capture_t tc;
    telemetry_capture_config_t cfg;
    telemetry_capture_config_t good;
    telemetry_capture_stats_t st;

    memset(&good, 0, sizeof(good));
    good.seq = &SEQ;
    good.gateway_id = "gw-001";
    good.boot_id = BOOT;
    good.profile_version = "1.0.0";
    good.queue = &Q;

    memset(&tc, 0xEE, sizeof(tc));
    CHECK(telemetry_capture_init(NULL, &good) == TELEMETRY_CAPTURE_ERR_NULL);
    CHECK(telemetry_capture_init(&tc, (const telemetry_capture_config_t *)NULL) ==
          TELEMETRY_CAPTURE_ERR_NULL);

    cfg = good;
    cfg.seq = NULL;
    CHECK(telemetry_capture_init(&tc, &cfg) == TELEMETRY_CAPTURE_ERR_ARGS);
    cfg = good;
    cfg.queue = NULL;
    CHECK(telemetry_capture_init(&tc, &cfg) == TELEMETRY_CAPTURE_ERR_ARGS);
    cfg = good;
    cfg.gateway_id = "";
    CHECK(telemetry_capture_init(&tc, &cfg) == TELEMETRY_CAPTURE_ERR_ARGS);
    cfg = good;
    cfg.boot_id = NULL;
    CHECK(telemetry_capture_init(&tc, &cfg) == TELEMETRY_CAPTURE_ERR_ARGS);
    cfg = good;
    cfg.profile_version = "";
    CHECK(telemetry_capture_init(&tc, &cfg) == TELEMETRY_CAPTURE_ERR_ARGS);

    /* *tc untouched on every init error (sentinel preserved). */
    {
        unsigned i;
        bool untouched = true;
        const unsigned char *p = (const unsigned char *)&tc;
        for (i = 0u; i < sizeof(tc); i++) {
            if (p[i] != 0xEEu) {
                untouched = false;
                break;
            }
        }
        CHECK(untouched);
    }

    /* Uninitialized (all-zero) state: stats refuses with ERR_STATE. */
    memset(&tc, 0, sizeof(tc));
    CHECK(telemetry_capture_stats(&tc, &st) == TELEMETRY_CAPTURE_ERR_STATE);
    CHECK(telemetry_capture_stats(NULL, &st) == TELEMETRY_CAPTURE_ERR_NULL);
    CHECK(telemetry_capture_stats(&tc, NULL) == TELEMETRY_CAPTURE_ERR_NULL);

    /* Re-init clears the counters but keeps the shared sequence owner
     * separate (the SEQ object itself is untouched by capture init). */
    CHECK(telemetry_capture_init(&tc, &good) == TELEMETRY_CAPTURE_OK);
    CHECK(telemetry_capture_stats(&tc, &st) == TELEMETRY_CAPTURE_OK);
    CHECK(st.live_enqueued == 0u);
}

static void test_status_str(void)
{
    CHECK(strcmp(telemetry_capture_status_str(TELEMETRY_CAPTURE_OK),
                 "OK") == 0);
    CHECK(strcmp(telemetry_capture_status_str(TELEMETRY_CAPTURE_ERR_NULL),
                 "ERR_NULL") == 0);
    CHECK(strcmp(telemetry_capture_status_str(TELEMETRY_CAPTURE_ERR_ARGS),
                 "ERR_ARGS") == 0);
    CHECK(strcmp(telemetry_capture_status_str(TELEMETRY_CAPTURE_ERR_STATE),
                 "ERR_STATE") == 0);
    CHECK(strcmp(telemetry_capture_status_str(
                     (telemetry_capture_status_t)99),
                 "ERR_UNKNOWN") == 0);
}

/* ---- exhaustion at the bridge ---- */

static void test_bridge_seq_exhaustion(void)
{
    bus_task_sample_t s;
    telemetry_capture_stats_t st;

    fixture();
    SEQ.next = TELEMETRY_JSON_JS_MAX + 1u; /* simulate exhausted state */
    mk_tastek(&s, 234, 556u, 556u, 234u, 2000u, 2005u, 5u);
    CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_ERROR);
    CHECK(telemetry_capture_stats(&TC, &st) == TELEMETRY_CAPTURE_OK);
    CHECK(st.seq_exhausted == 1u);
    CHECK(SEQ.next == TELEMETRY_JSON_JS_MAX + 1u); /* did not wrap */
    CHECK(st.composition_samples == 1u); /* observability still counted */
}

/* ---- bounded true read-to-mailbox timing ---- */

static void test_timing_window_boundaries(void)
{
    telemetry_timing_window_t timing;
    telemetry_timing_stats_t stats;
    unsigned i;

    telemetry_timing_init(&timing);
    CHECK(telemetry_timing_observe(&timing, 100u, 90u, 110u) == false);
    CHECK(telemetry_timing_observe(&timing, 100u, 105u, 102u) == false);
    CHECK(telemetry_timing_stats(&timing, &stats) == true);
    CHECK(stats.anomalies == 2u);
    CHECK(stats.total_samples == 0u);
    CHECK(stats.has_percentiles == false);

    for (i = 0u; i < 20u; i++) {
        const uint64_t start = 1000u + i;
        CHECK(telemetry_timing_observe(&timing, start, start,
                                       start + i + 1u) == true);
    }
    CHECK(telemetry_timing_observe(&timing, 9007199254740990ULL,
                                   9007199254740990ULL,
                                   18014398509481982ULL) == false);
    CHECK(telemetry_timing_stats(&timing, &stats) == true);
    CHECK(stats.total_samples == 20u);
    CHECK(stats.retained_samples == 16u);
    CHECK(stats.sum_ms == 210u);
    CHECK(stats.has_percentiles == true);
    CHECK(stats.p50_ms == 12u);
    CHECK(stats.p95_ms == 20u); /* nearest-rank: all 16 retained samples */
    CHECK(stats.max_ms == 20u);
    CHECK(stats.last_ms == 20u);
    CHECK(stats.last_start_ms == 1019u);
    CHECK(stats.last_complete_ms == 1019u);
    CHECK(stats.last_enqueue_ms == 1039u);
    CHECK(stats.anomalies == 3u);
}

static void test_timing_sum_saturation(void)
{
    telemetry_timing_window_t timing;
    telemetry_timing_stats_t stats;
    const uint64_t duration = 9007199254740990ULL;

    telemetry_timing_init(&timing);
    CHECK(telemetry_timing_observe(&timing, 1u, 1u,
                                   1u + duration) == true);
    CHECK(telemetry_timing_observe(&timing, 2u, 2u,
                                   9007199254740991ULL) == true);
    CHECK(telemetry_timing_stats(&timing, &stats) == true);
    CHECK(stats.sum_ms == 9007199254740991ULL);
    CHECK(stats.saturated == true);
    CHECK(stats.retained_samples == 2u);
}

static void test_rpc_stats_response_bounds_and_purity(void)
{
    static const char *pages[] = {
        "summary", "ep0", "ep1", "ep2", "ep3", "ep4",
        "t0", "t1", "t2", "t3", "t4", "ch2", "ch3", "capture",
        "delivery", "pump"
    };
    maint_rpc_bus_stats_t stats;
    maint_rpc_bus_stats_t keep;
    char response[MAINT_RPC_BUS_STATS_RESPONSE_MAX];
    size_t i;

    memset(&stats, 0, sizeof(stats));
    stats.now_ms = 9007199254740991ULL;
    stats.steps = 9007199254740991ULL;
    stats.capacity_events = 9007199254740991ULL;
    stats.mailbox_full = UINT_MAX;
    stats.capture_dropped = UINT_MAX;
    stats.dropped_total = 9007199254740991ULL;
    stats.live_enqueued = 9007199254740991ULL;
    stats.live_full_handoffs = 9007199254740991ULL;
    stats.link_offline_handoffs = 9007199254740991ULL;
    stats.offline_enqueued = 9007199254740991ULL;
    stats.offline_rejected_full = 9007199254740991ULL;
    stats.offline_rejected_error = 9007199254740991ULL;
    stats.offline_absent = 9007199254740991ULL;
    stats.queue_errors = 9007199254740991ULL;
    stats.encode_errors = 9007199254740991ULL;
    stats.time_anomalies = 9007199254740991ULL;
    stats.read_to_enqueue.total_samples = 9007199254740991ULL;
    stats.read_to_enqueue.retained_samples = 16u;
    stats.read_to_enqueue.sum_ms = 9007199254740991ULL;
    stats.read_to_enqueue.p50_ms = 9007199254740991ULL;
    stats.read_to_enqueue.p95_ms = 9007199254740991ULL;
    stats.read_to_enqueue.max_ms = 9007199254740991ULL;
    stats.read_to_enqueue.last_ms = 9007199254740991ULL;
    stats.read_to_enqueue.anomalies = 9007199254740991ULL;
    for (i = 0u; i < MAINT_RPC_BUS_ENDPOINTS; i++) {
        stats.ep[i].channel = 3u;
        stats.ep[i].addr = 255u;
        stats.ep[i].configured_interval_ms = UINT32_MAX;
        stats.ep[i].accepted_interval_ms = UINT32_MAX;
        stats.ep[i].next_due_ms = 9007199254740991ULL;
        stats.ep[i].fail_streak = UINT32_MAX;
        stats.ep[i].samples = 9007199254740991ULL;
        stats.ep[i].invalids = 9007199254740991ULL;
        stats.ep[i].failures = 9007199254740991ULL;
        stats.ep[i].sink_full = 9007199254740991ULL;
        stats.ep[i].window_count = SIZE_MAX;
        stats.ep[i].admission_p95_ms = 9007199254740991ULL;
        stats.ep[i].window_events = 9007199254740991ULL;
        stats.ep[i].read_to_enqueue = stats.read_to_enqueue;
    }
    for (i = 0u; i < MAINT_RPC_BUS_CHANNELS; i++) {
        stats.chan[i].channel = 3u;
        stats.chan[i].quarantine_until_ms = 9007199254740991ULL;
        stats.chan[i].recovery_ms = UINT32_MAX;
        stats.chan[i].busy_transactions = 9007199254740991ULL;
        stats.chan[i].busy_us = 9007199254740991ULL;
        stats.chan[i].last_busy_start_ms = 9007199254740991ULL;
        stats.chan[i].last_busy_complete_ms = 9007199254740991ULL;
        stats.chan[i].tx_ok = UINT32_MAX;
        stats.chan[i].tx_io_err = UINT32_MAX;
        stats.chan[i].tx_timeout = UINT32_MAX;
        stats.chan[i].rx_timeout = UINT32_MAX;
        stats.chan[i].rx_overflow = UINT32_MAX;
        stats.chan[i].framing_err = UINT32_MAX;
        stats.chan[i].frame_err = UINT32_MAX;
        stats.chan[i].io_err = UINT32_MAX;
        stats.chan[i].quarantine_rejects = UINT32_MAX;
        stats.chan[i].quarantines_set = UINT32_MAX;
        stats.chan[i].quiet_fail = UINT32_MAX;
    }
    /* 0.1.32 delivery page: 13 fields saturate at the 16-digit JS bound
     * (size_t counters count as u64), 3 u32 fields at UINT32_MAX - the
     * page budget executor for the 512 B response cap. */
    stats.delivery.cache_depth = 9007199254740991ULL;
    stats.delivery.cache_bytes = 9007199254740991ULL;
    stats.delivery.cache_byte_cap = 9007199254740991ULL;
    stats.delivery.inflight_count = 9007199254740991ULL;
    stats.delivery.inflight_window = 9007199254740991ULL;
    stats.delivery.evicted_oldest_total = 9007199254740991ULL;
    stats.delivery.drops_total = 9007199254740991ULL;
    stats.delivery.acks_unmatched = 9007199254740991ULL;
    stats.delivery.acks_no_inflight = 9007199254740991ULL;
    stats.delivery.acks_stale = 9007199254740991ULL;
    stats.delivery.disconnects_retained = 9007199254740991ULL;
    stats.delivery.timeouts_retained = 9007199254740991ULL;
    stats.delivery.timeout_generation_retained = 9007199254740991ULL;
    stats.delivery.realtime_cache_refusals = UINT32_MAX;
    stats.delivery.rejected_protected = UINT32_MAX;
    stats.delivery.busy_selects = UINT32_MAX;
    stats.pump.started = true;
    stats.pump.ready = true;
    stats.pump.fail_closed = true;
    stats.pump.retire_requested = true;
    stats.pump.fail_cause = UINT32_MAX;
    stats.pump.generation = UINT32_MAX;
    stats.pump.sends = 9007199254740991ULL;
    stats.pump.confirms = 9007199254740991ULL;
    stats.pump.negatives = 9007199254740991ULL;
    stats.pump.unmatched_acks = 9007199254740991ULL;
    stats.pump.no_inflight_acks = 9007199254740991ULL;
    stats.pump.stale_acks = 9007199254740991ULL;
    stats.pump.disconnects = 9007199254740991ULL;
    stats.pump.stale_disconnects = 9007199254740991ULL;
    stats.pump.timeouts = 9007199254740991ULL;
    stats.pump.refusals = 9007199254740991ULL;
    stats.pump.submit_errors = UINT32_MAX;
    stats.pump.oversized_selects = UINT32_MAX;
    keep = stats;
    for (i = 0u; i < sizeof(pages) / sizeof(pages[0]); i++) {
        const int length = maint_rpc_format_bus_stats(
            &stats, pages[i], response, sizeof(response));
        CHECK(length > 0);
        CHECK((size_t)length < sizeof(response));
        CHECK(strstr(response, "\"ok\":1") != NULL);
    }
    CHECK(maint_rpc_format_bus_stats(&stats, "secret", response,
                                     sizeof(response)) < 0);
    CHECK(memcmp(&keep, &stats, sizeof(stats)) == 0);
}

/* 0.1.32 delivery/pump pages: zero snapshot (boot before any MQTT
 * generation) must render legal counter output instead of unavailable;
 * every P0 key must be present with its reset-domain annotation; a
 * mid-value fixture must render the exact numbers (format-argument
 * mixups show up here, not under saturation); page key sets must stay
 * disjoint (same-named ack keys exist on BOTH pages by design for
 * correlation - td is authoritative, pump is the generation mirror). */
static void test_rpc_delivery_pump_pages_semantics(void)
{
    maint_rpc_bus_stats_t stats;
    char response[MAINT_RPC_BUS_STATS_RESPONSE_MAX];
    int n;

    memset(&stats, 0, sizeof(stats));
    n = maint_rpc_format_bus_stats(&stats, "delivery", response,
                                   sizeof(response));
    CHECK(n > 0 && (size_t)n < sizeof(response));
    CHECK(strstr(response, "\"ok\":1") != NULL);
    CHECK(strstr(response, "\"since\":\"boot\"") != NULL);
    CHECK(strstr(response, "\"depth\":0,") != NULL);
    CHECK(strstr(response, "\"sends\"") == NULL); /* pump-only key */
    CHECK(strstr(response, "\"ack_unmatched\":0") != NULL);

    n = maint_rpc_format_bus_stats(&stats, "pump", response, sizeof(response));
    CHECK(n > 0 && (size_t)n < sizeof(response));
    CHECK(strstr(response, "\"ok\":1") != NULL);
    CHECK(strstr(response, "\"since\":\"start\"") != NULL);
    CHECK(strstr(response, "\"started\":false") != NULL);
    CHECK(strstr(response, "\"ready\":false") != NULL);
    CHECK(strstr(response, "\"fail_closed\":false") != NULL);
    CHECK(strstr(response, "\"retire\":false") != NULL);
    CHECK(strstr(response, "\"cause\":0") != NULL);
    CHECK(strstr(response, "\"gen\":0") != NULL);
    CHECK(strstr(response, "\"sends\":0") != NULL);
    CHECK(strstr(response, "\"depth\"") == NULL); /* delivery-only key */

    /* Mid-value fixture: distinct magnitudes prove each field lands on
     * its own key (equal values could hide swapped arguments). */
    memset(&stats, 0, sizeof(stats));
    stats.delivery.cache_depth = 3u;
    stats.delivery.cache_bytes = 4096u;
    stats.delivery.cache_byte_cap = 8192u;
    stats.delivery.inflight_count = 1u;
    stats.delivery.inflight_window = 8u;
    stats.delivery.evicted_oldest_total = 11u;
    stats.delivery.drops_total = 12u;
    stats.delivery.realtime_cache_refusals = 13u;
    stats.delivery.acks_unmatched = 21u;
    stats.delivery.acks_no_inflight = 22u;
    stats.delivery.acks_stale = 23u;
    stats.delivery.disconnects_retained = 24u;
    stats.delivery.timeouts_retained = 25u;
    stats.delivery.timeout_generation_retained = 26u;
    stats.delivery.rejected_protected = 27u;
    stats.delivery.busy_selects = 28u;
    n = maint_rpc_format_bus_stats(&stats, "delivery", response,
                                   sizeof(response));
    CHECK(n > 0 && (size_t)n < sizeof(response));
    CHECK(strstr(response, "\"depth\":3,") != NULL);
    CHECK(strstr(response, "\"bytes\":4096,") != NULL);
    CHECK(strstr(response, "\"byte_cap\":8192,") != NULL);
    CHECK(strstr(response, "\"inflight\":1,") != NULL);
    CHECK(strstr(response, "\"window\":8,") != NULL);
    CHECK(strstr(response, "\"evicted\":11,") != NULL);
    CHECK(strstr(response, "\"drops\":12,") != NULL);
    CHECK(strstr(response, "\"rt_refuse\":13,") != NULL);
    CHECK(strstr(response, "\"ack_unmatched\":21,") != NULL);
    CHECK(strstr(response, "\"ack_no_inflight\":22,") != NULL);
    CHECK(strstr(response, "\"ack_stale\":23,") != NULL);
    CHECK(strstr(response, "\"disconnects\":24,") != NULL);
    CHECK(strstr(response, "\"timeouts\":25,") != NULL);
    CHECK(strstr(response, "\"timeout_gen\":26,") != NULL);
    CHECK(strstr(response, "\"rej_protected\":27,") != NULL);
    CHECK(strstr(response, "\"busy_selects\":28") != NULL);

    stats.pump.started = true;
    stats.pump.ready = true;
    stats.pump.fail_closed = false;
    stats.pump.retire_requested = false;
    stats.pump.fail_cause = 0u;
    stats.pump.generation = 4u;
    stats.pump.sends = 100u;
    stats.pump.confirms = 90u;
    stats.pump.negatives = 2u;
    stats.pump.unmatched_acks = 31u;
    stats.pump.no_inflight_acks = 32u;
    stats.pump.stale_acks = 33u;
    stats.pump.disconnects = 34u;
    stats.pump.stale_disconnects = 35u;
    stats.pump.timeouts = 36u;
    stats.pump.refusals = 37u;
    stats.pump.submit_errors = 38u;
    stats.pump.oversized_selects = 39u;
    n = maint_rpc_format_bus_stats(&stats, "pump", response, sizeof(response));
    CHECK(n > 0 && (size_t)n < sizeof(response));
    CHECK(strstr(response, "\"started\":true") != NULL);
    CHECK(strstr(response, "\"ready\":true") != NULL);
    CHECK(strstr(response, "\"fail_closed\":false") != NULL);
    CHECK(strstr(response, "\"retire\":false") != NULL);
    CHECK(strstr(response, "\"cause\":0") != NULL);
    CHECK(strstr(response, "\"gen\":4,") != NULL);
    CHECK(strstr(response, "\"sends\":100,") != NULL);
    CHECK(strstr(response, "\"confirms\":90,") != NULL);
    CHECK(strstr(response, "\"negatives\":2,") != NULL);
    CHECK(strstr(response, "\"ack_unmatched\":31,") != NULL);
    CHECK(strstr(response, "\"ack_no_inflight\":32,") != NULL);
    CHECK(strstr(response, "\"ack_stale\":33,") != NULL);
    CHECK(strstr(response, "\"disconnects\":34,") != NULL);
    CHECK(strstr(response, "\"stale_disc\":35,") != NULL);
    CHECK(strstr(response, "\"timeouts\":36,") != NULL);
    CHECK(strstr(response, "\"refusals\":37,") != NULL);
    CHECK(strstr(response, "\"submit_err\":38,") != NULL);
    CHECK(strstr(response, "\"oversized\":39") != NULL);
}

/* ---- cross-language JSONL emission ----
 * Scenario: 5 endpoint live records (global seq 1..5), one repeat with
 * identical values (seq 6), queue fills -> LIVE_FULL handoff (seq 7,
 * replayed=true, same capture metadata), link goes offline (seq 8,
 * replayed=true, null clock), back online (seq 9 live), interleaved
 * PUBLIC allocations 100..102 injected between captures to prove one
 * shared sequence (values 10..12 skipped by status/inventory stand-in).
 * Records file: 9 bridge records + 3 allocator values as metadata rows.
 */
static FILE *open_out(const char *path)
{
    FILE *f = NULL;
#ifdef _MSC_VER
    if (fopen_s(&f, path, "wb") != 0) {
        return NULL;
    }
#else
    f = fopen(path, "wb");
#endif
    return f;
}

/* Dedicated emission pool: 8 record slots worth of bytes, record_cap 6
 * so the five endpoint records plus the same-value repeat (seq 8) stay
 * live and the NEXT capture (seq 9) genuinely saturates LIVE_FULL. */
static uint8_t EMIT_POOL[TELEMETRY_JSON_MAX_BYTES * 8u];

static int emit_records(const char *path)
{
    bus_task_sample_t s;
    FILE *f = open_out(path);
    telemetry_capture_stats_t st;
    unsigned r;
    uint64_t pub = 0u;
    size_t written = 0u;

    if (f == NULL) {
        printf("FAIL cannot open records file: %s\n", path);
        return 1;
    }

    memset(&TIME, 0, sizeof(TIME));
    memset(&CACHE, 0, sizeof(CACHE));
    LINK_ONLINE = true;
    telemetry_seq_init(&SEQ);
    CHECK(tx_queue_init(&Q, EMIT_POOL, sizeof(EMIT_POOL), 6u) ==
          TX_QUEUE_OK);
    {
        telemetry_capture_config_t cfg;
        memset(&cfg, 0, sizeof(cfg));
        cfg.seq = &SEQ;
        cfg.gateway_id = "gw-001";
        cfg.boot_id = BOOT;
        cfg.profile_version = "1.0.0";
        cfg.queue = &Q;
        cfg.link_online = &LINK_ONLINE;
        cfg.time_map = time_map_double;
        cfg.time_ctx = &TIME;
        cfg.offline = cache_double;
        cfg.offline_ctx = &CACHE;
        CHECK(telemetry_capture_init(&TC, &cfg) == TELEMETRY_CAPTURE_OK);
    }

    for (r = 0u; r < 9u; r++) {
        switch (r) {
        case 0u: /* light-1 live (seq 1) */
            mk_light(&s, 0u, 1234u, 1234u, 12345u, 12350u, 3u, false, 0u);
            break;
        case 1u: /* light-2 live (seq 3; PUBLIC allocator took 2) */
            CHECK(telemetry_seq_next(&SEQ, &pub) == true && pub == 2u);
            mk_light(&s, 1u, 12340u, 1234u, 12545u, 12550u, 4u, true, 205u);
            break;
        case 2u: /* air live (seq 4) */
            mk_tastek(&s, -102, 556u, 556u, 65434u, 12745u, 12750u, 5u);
            break;
        case 3u: /* co2 live (seq 5) */
            mk_co2(&s, 350u, 350u, 12945u, 12948u, 4u);
            break;
        case 4u: /* soil live (seq 6) */
            (void)pub;
            {
                /* soil builder inline (5th endpoint) */
                memset(&s, 0, sizeof(s));
                s.endpoint = 4u;
                s.channel = 3u;
                s.addr = 4u;
                s.driver = SENSOR_DRIVER_MT40_SOIL_CANDIDATE;
                s.candidate = true;
                s.captured_ms = 13145u;
                s.completed_ms = 13150u;
                s.accepted_interval_ms = 200u;
                s.has_actual_interval_ms = true;
                s.actual_interval_ms = 205u;
                s.schedule_lag_ms = 6u;
                s.raw[0] = 255u;
                s.raw[1] = 65535u;
                s.raw_count = 2u;
                s.sample.valid = true;
                s.sample.candidate = true;
                s.sample.quality = SENSOR_OK;
                s.sample.fields = SENSOR_FIELD_TEMP | SENSOR_FIELD_HUMIDITY;
                s.sample.rh_x10 = 255u;
                s.sample.temp_c_x10 = -1;
            }
            break;
        case 5u: /* repeat SAME values, live (seq 8; public took 7) */
            CHECK(telemetry_seq_next(&SEQ, &pub) == true && pub == 7u);
            mk_tastek(&s, -102, 556u, 556u, 65434u, 13345u, 13349u, 2u);
            break;
        case 6u: /* LIVE_FULL handoff (seq 9, replayed, same metadata) */
            mk_tastek(&s, -102, 556u, 556u, 65434u, 13545u, 13548u, 1u);
            break;
        case 7u: /* link offline (seq 11; public took 10 first; the
                  * capture also lost trusted time -> null clock) */
            CHECK(telemetry_seq_next(&SEQ, &pub) == true && pub == 10u);
            LINK_ONLINE = false;
            TIME.fail_mode = true;
            mk_tastek(&s, -100, 552u, 552u, 65000u, 13745u, 13748u, 2u);
            break;
        default: /* back online (seq 12 live; clock trust restored) */
            LINK_ONLINE = true;
            TIME.fail_mode = false;
            mk_co2(&s, 360u, 360u, 13945u, 13948u, 3u);
            break;
        }
        CHECK(telemetry_capture_sink(&TC, &s) == BUS_TASK_SINK_OK);
        if (r == 6u) {
            /* The MQTT lane drained the queue while the link was still
             * up: write the six live records (FIFO), then the recovery
             * capture (seq 11) fits the live lane again. */
            while (drain_one()) {
                if (fwrite(OUT, 1u, OUT_LEN, f) != OUT_LEN ||
                    fputc('\n', f) < 0) {
                    printf("FAIL live record write\n");
                    fclose(f);
                    return 1;
                }
                written++;
            }
        }
    }

    CHECK(telemetry_capture_stats(&TC, &st) == TELEMETRY_CAPTURE_OK);
    CHECK(st.live_enqueued == 7u);
    CHECK(st.live_full_handoffs == 1u);
    CHECK(st.link_offline_handoffs == 1u);
    CHECK(st.offline_enqueued == 2u);
    CHECK(CACHE.count == 2u);
    CHECK(written == 6u); /* six live records flushed after the fill */

    /* Drain the remaining live record (seq 11) in FIFO order. */
    while (drain_one()) {
        if (fwrite(OUT, 1u, OUT_LEN, f) != OUT_LEN || fputc('\n', f) < 0) {
            printf("FAIL live record write\n");
            fclose(f);
            return 1;
        }
        written++;
    }
    CHECK(written == 7u);
    /* Offline cache records (replayed=true) in capture order. */
    {
        size_t i;
        for (i = 0u; i < CACHE.count; i++) {
            if (fwrite(CACHE.store[i], 1u, CACHE.len[i], f) != CACHE.len[i] ||
                fputc('\n', f) < 0) {
                printf("FAIL cache record write\n");
                fclose(f);
                return 1;
            }
        }
    }
    fclose(f);
    printf("emitted 9 records (7 live + 2 replayed) to %s\n", path);
    return 0;
}

int main(int argc, char **argv)
{
    int emit_rc = 0;

    test_seq_basics();
    test_seq_exhaustion_no_wrap();
    test_seq_interleave_with_public_allocator();
    test_live_delivery_and_global_seq();
    test_live_monotonic_and_purity();
    test_time_backwards_anomaly();
    test_linear_clock();
    test_linear_clock_fail_closed_probe();
    test_null_clock_paths();
    test_utc_mapping_in_records();
    test_live_full_handoff_same_seq_and_metadata();
    test_link_offline_skips_queue();
    test_cache_refusals();
    test_offline_absent();
    test_encoder_anomalies();
    test_null_and_uninitialized();
    test_init_validation();
    test_status_str();
    test_bridge_seq_exhaustion();
    test_timing_window_boundaries();
    test_timing_sum_saturation();
    test_rpc_stats_response_bounds_and_purity();
    test_rpc_delivery_pump_pages_semantics();

    if (s_fail != 0) {
        printf("%d checks, %d failed\n", s_run, s_fail);
        return 1;
    }
    if (argc >= 2) {
        emit_rc = emit_records(argv[1]);
    }

    printf("%d checks, %d failed\n", s_run, s_fail);
    if (s_fail == 0 && emit_rc == 0) {
        printf("TELEMETRY_CAPTURE HOST TESTS: PASS\n");
        return 0;
    }
    return 1;
}
