/*
 * test_bus_admission - host acceptance tests for the M1-W3 portable
 * admission math and healthy P95 window (design 系统设计文档.md §2/§5.1/
 * §9.2, docs/project-status.md).
 *
 * Coverage:
 *   - five endpoints at feasible 200 ms vs overloaded 100 ms using
 *     synthetic 9600-8N1 line-time costs derived from §2/§5.1 (15/17-byte
 *     transactions plus two 3.5-char gaps, rounded up);
 *   - independent device floors, exact-budget boundaries (sum == limit
 *     fits, limit-1 permille raises by the smallest common increment),
 *     per-endpoint ceiling rounding at ppm granularity;
 *   - no-fit / floor-above-max capacity errors and invalid arguments with
 *     byte-compared untouched outputs; uint64 bounds (max occupation,
 *     UINT32_MAX search range, saturating sums);
 *   - nearest-rank P95 (31st of 32 sorted) across three ring rotations
 *     against an independent sorted model, one-outlier immunity;
 *   - sustained overage: one capacity event per run, re-arm on a normal
 *     full-window update, recovery reset and explicit re-admission;
 *     near-maximum counter regression: exact UINT32_MAX threshold event,
 *     saturated streak on further overages (no wrap), re-arm and re-latch,
 *     and UINT64_MAX-saturated events_emitted still reporting new events;
 *   - failure/degraded windows never add gaps; recovery excludes the
 *     exposed recovery gap and restarts the window with the first healthy
 *     gaps afterwards;
 *   - integration against the ACCEPTED read-only bus_schedule core: real
 *     select/complete events (two channels, same station address) fill the
 *     windows, three failures back off, the recovered event resets only
 *     that endpoint's window while the healthy neighbour keeps its P95.
 *
 * Build and run (Windows, VS2019 BuildTools x64; from host_tests dir):
 *   call "C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
 *   cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I..\main test_bus_admission.c ^
 *       ..\main\bus_admission.c ..\main\bus_schedule.c /Fe:test_bus_admission.exe
 *   test_bus_admission.exe
 * (Any C17 compiler works; no ESP-IDF, no OS services, no heap/locks.)
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include <stdio.h>
#include <string.h>

#include "bus_admission.h"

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

#define SENTINEL 0xEEu

/* Independent conservative ppm math (ceiling per endpoint, then sum). */
static uint64_t ceil_div(uint64_t a, uint64_t b)
{
    return a / b + ((a % b) != 0u ? 1u : 0u);
}

static uint64_t sum_ppm(const uint32_t *periods, const uint64_t *occ,
                        size_t n)
{
    uint64_t s = 0u;
    size_t i;
    for (i = 0u; i < n; i++) {
        s += ceil_div(occ[i] * 1000u, periods[i]);
    }
    return s;
}

/* Synthetic healthy line-time costs (us) at 9600 8N1 per §2/§5.1:
 * 15-byte transaction ~15625 us / 17-byte ~17708 us, plus two 3.5-char
 * gaps (~7292 us), rounded up. These are INPUTS, not measurements. */
static const uint64_t OCC5[5] = { 23000u, 23000u, 25000u, 23000u, 25000u };

static void mk_eps(bus_adm_endpoint_t *eps, uint32_t cfg, uint32_t devmin,
                   const uint64_t *occ, size_t n)
{
    size_t i;
    for (i = 0u; i < n; i++) {
        eps[i].configured_interval_ms = cfg;
        eps[i].device_min_interval_ms = devmin;
        eps[i].occupation_us = occ[i];
    }
}

/* ---------------- admission plan ---------------- */

static void test_plan_feasible_200(void)
{
    bus_adm_endpoint_t eps[5];
    bus_admission_plan_t plan;
    uint32_t periods[5];
    size_t i;

    mk_eps(eps, 200u, 100u, OCC5, 5u);
    CHECK(bus_admission_plan(eps, 5u, 800u, 60000u, &plan) == BUS_ADM_OK);
    CHECK(plan.count == 5u);
    CHECK(plan.increment_ms == 0u); /* floored periods fit: preserved */
    CHECK(plan.limit_ppm == 800000u);
    for (i = 0u; i < 5u; i++) {
        CHECK(plan.accepted_interval_ms[i] == 200u);
        CHECK(plan.reasons[i] == 0u);
        periods[i] = plan.accepted_interval_ms[i];
    }
    CHECK(plan.utilization_ppm == 595000u);
    CHECK(plan.utilization_ppm == sum_ppm(periods, OCC5, 5u));
    CHECK(plan.utilization_ppm <= plan.limit_ppm);
}

static void test_plan_overloaded_100(void)
{
    bus_adm_endpoint_t eps[5];
    bus_admission_plan_t plan;
    uint32_t at148[5];
    uint32_t at149[5];
    size_t i;

    mk_eps(eps, 100u, 100u, OCC5, 5u);
    /* 100 ms is requestable but not guaranteed for five endpoints (§2):
     * 1190000 ppm at 100 ms > 800 permille. Smallest common increment is
     * 49 ms -> 149 ms; 148 ms still does not fit (independent math). */
    for (i = 0u; i < 5u; i++) {
        at148[i] = 148u;
        at149[i] = 149u;
    }
    CHECK(sum_ppm(at148, OCC5, 5u) == 804056u);
    CHECK(sum_ppm(at148, OCC5, 5u) > 800000u);
    CHECK(sum_ppm(at149, OCC5, 5u) == 798661u);

    CHECK(bus_admission_plan(eps, 5u, 800u, 60000u, &plan) == BUS_ADM_OK);
    CHECK(plan.increment_ms == 49u);
    CHECK(plan.utilization_ppm == 798661u);
    CHECK(plan.utilization_ppm == sum_ppm(at149, OCC5, 5u));
    for (i = 0u; i < 5u; i++) {
        CHECK(plan.accepted_interval_ms[i] == 149u);
        CHECK(plan.reasons[i] == BUS_ADM_REASON_BUS_BUDGET);
    }
}

static void test_plan_device_floors(void)
{
    bus_adm_endpoint_t eps[5];
    bus_admission_plan_t plan;
    static const uint32_t devmin[5] = { 100u, 250u, 100u, 300u, 100u };
    static const uint32_t want[5] = { 159u, 309u, 159u, 359u, 159u };
    uint64_t occ[5];
    uint32_t at58[5];
    size_t i;

    for (i = 0u; i < 5u; i++) {
        eps[i].configured_interval_ms = 100u;
        eps[i].device_min_interval_ms = devmin[i];
        eps[i].occupation_us = 20000u;
        occ[i] = 20000u;
        at58[i] = devmin[i] + 58u; /* floors + 58 still does not fit */
    }
    CHECK(sum_ppm(at58, occ, 5u) == 500551u);
    CHECK(sum_ppm(at58, occ, 5u) > 500000u);

    CHECK(bus_admission_plan(eps, 5u, 500u, 1000u, &plan) == BUS_ADM_OK);
    CHECK(plan.increment_ms == 59u);
    CHECK(plan.utilization_ppm == 497797u);
    CHECK(plan.utilization_ppm == sum_ppm(want, occ, 5u));
    for (i = 0u; i < 5u; i++) {
        CHECK(plan.accepted_interval_ms[i] == want[i]);
        if (devmin[i] > 100u) {
            CHECK(plan.reasons[i] ==
                  (BUS_ADM_REASON_DEVICE_FLOOR | BUS_ADM_REASON_BUS_BUDGET));
        } else {
            CHECK(plan.reasons[i] == BUS_ADM_REASON_BUS_BUDGET);
        }
    }
}

static void test_plan_exact_budget(void)
{
    bus_adm_endpoint_t ep;
    bus_admission_plan_t plan;

    ep.configured_interval_ms = 200u;
    ep.device_min_interval_ms = 200u;
    ep.occupation_us = 100000u; /* 100 ms line time */
    /* Exactly 500 permille: sum == limit fits and is preserved. */
    CHECK(bus_admission_plan(&ep, 1u, 500u, 1000u, &plan) == BUS_ADM_OK);
    CHECK(plan.increment_ms == 0u && plan.accepted_interval_ms[0] == 200u);
    CHECK(plan.utilization_ppm == 500000u && plan.limit_ppm == 500000u);
    /* One permille less: smallest common increment is 1 ms -> 201 ms. */
    CHECK(bus_admission_plan(&ep, 1u, 499u, 1000u, &plan) == BUS_ADM_OK);
    CHECK(plan.increment_ms == 1u && plan.accepted_interval_ms[0] == 201u);
    CHECK(plan.utilization_ppm == 497513u);
    CHECK(plan.reasons[0] == BUS_ADM_REASON_BUS_BUDGET);
    /* 1000 permille allows exactly 100% utilization. */
    ep.occupation_us = 200000u;
    CHECK(bus_admission_plan(&ep, 1u, 1000u, 1000u, &plan) == BUS_ADM_OK);
    CHECK(plan.increment_ms == 0u && plan.utilization_ppm == 1000000u);
    CHECK(plan.limit_ppm == 1000000u);
    /* Per-endpoint CEILING at ppm granularity: 1 us over 3 ms = 334 ppm. */
    ep.occupation_us = 1u;
    ep.configured_interval_ms = 3u;
    ep.device_min_interval_ms = 3u;
    CHECK(bus_admission_plan(&ep, 1u, 1u, 100u, &plan) == BUS_ADM_OK);
    CHECK(plan.utilization_ppm == 334u && plan.increment_ms == 0u);
}

static void test_plan_no_fit(void)
{
    bus_adm_endpoint_t eps[5];
    bus_admission_plan_t plan;
    bus_admission_plan_t sentinel;

    memset(&sentinel, SENTINEL, sizeof(sentinel));
    mk_eps(eps, 100u, 100u, OCC5, 5u);
    /* Even the maximum allowed 148 ms periods do not fit 800 permille. */
    memcpy(&plan, &sentinel, sizeof(plan));
    CHECK(bus_admission_plan(eps, 5u, 800u, 148u, &plan) ==
          BUS_ADM_ERR_CAPACITY);
    CHECK_BYTES_EQ(&plan, &sentinel, sizeof(plan));
    /* A device floor above the caller maximum can never conform. */
    eps[0].device_min_interval_ms = 200u;
    memcpy(&plan, &sentinel, sizeof(plan));
    CHECK(bus_admission_plan(eps, 5u, 800u, 150u, &plan) ==
          BUS_ADM_ERR_CAPACITY);
    CHECK_BYTES_EQ(&plan, &sentinel, sizeof(plan));
    /* Absurdly small budget. */
    eps[0].device_min_interval_ms = 100u;
    memcpy(&plan, &sentinel, sizeof(plan));
    CHECK(bus_admission_plan(eps, 5u, 1u, 60000u, &plan) ==
          BUS_ADM_ERR_CAPACITY);
    CHECK_BYTES_EQ(&plan, &sentinel, sizeof(plan));
}

static void test_plan_validation(void)
{
    bus_adm_endpoint_t eps[5];
    bus_admission_plan_t plan;
    bus_admission_plan_t sentinel;

    memset(&sentinel, SENTINEL, sizeof(sentinel));
    mk_eps(eps, 200u, 100u, OCC5, 5u);
    memcpy(&plan, &sentinel, sizeof(plan));
    CHECK(bus_admission_plan(NULL, 5u, 800u, 1000u, &plan) ==
          BUS_ADM_ERR_NULL);
    CHECK(bus_admission_plan(eps, 5u, 800u, 1000u, NULL) ==
          BUS_ADM_ERR_NULL);
    CHECK(bus_admission_plan(eps, 0u, 800u, 1000u, &plan) ==
          BUS_ADM_ERR_ARGS);
    CHECK(bus_admission_plan(eps, 6u, 800u, 1000u, &plan) ==
          BUS_ADM_ERR_ARGS);
    CHECK(bus_admission_plan(eps, 5u, 0u, 1000u, &plan) == BUS_ADM_ERR_ARGS);
    CHECK(bus_admission_plan(eps, 5u, 1001u, 1000u, &plan) ==
          BUS_ADM_ERR_ARGS);
    CHECK(bus_admission_plan(eps, 5u, 800u, 0u, &plan) == BUS_ADM_ERR_ARGS);
    CHECK_BYTES_EQ(&plan, &sentinel, sizeof(plan));

    eps[0].configured_interval_ms = 0u;
    CHECK(bus_admission_plan(eps, 5u, 800u, 1000u, &plan) ==
          BUS_ADM_ERR_ARGS);
    eps[0].configured_interval_ms = 200u;
    eps[1].device_min_interval_ms = 0u;
    CHECK(bus_admission_plan(eps, 5u, 800u, 1000u, &plan) ==
          BUS_ADM_ERR_ARGS);
    eps[1].device_min_interval_ms = 100u;
    eps[2].occupation_us = 0u;
    CHECK(bus_admission_plan(eps, 5u, 800u, 1000u, &plan) ==
          BUS_ADM_ERR_ARGS);
    eps[2].occupation_us = OCC5[2];
    eps[3].occupation_us = UINT64_MAX / 1000u + 1u; /* numerator would wrap */
    CHECK(bus_admission_plan(eps, 5u, 800u, 1000u, &plan) ==
          BUS_ADM_ERR_ARGS);
    CHECK_BYTES_EQ(&plan, &sentinel, sizeof(plan));
}

static void test_plan_integer_bounds(void)
{
    bus_adm_endpoint_t eps[2];
    bus_admission_plan_t plan;
    bus_admission_plan_t sentinel;

    memset(&sentinel, SENTINEL, sizeof(sentinel));
    /* Maximum representable occupation: utilization saturates far above
     * any limit at every allowed period -> capacity error, no wrap. */
    eps[0].configured_interval_ms = 1u;
    eps[0].device_min_interval_ms = 1u;
    eps[0].occupation_us = UINT64_MAX / 1000u;
    eps[1] = eps[0];
    memcpy(&plan, &sentinel, sizeof(plan));
    CHECK(bus_admission_plan(eps, 2u, 1000u, 2u, &plan) ==
          BUS_ADM_ERR_CAPACITY);
    CHECK_BYTES_EQ(&plan, &sentinel, sizeof(plan));

    /* Huge but feasible search range: 1e9 us line time needs a 1e6 ms
     * period at 1000 permille; binary search over [0, UINT32_MAX-1]. */
    eps[0].occupation_us = 1000000000u;
    CHECK(bus_admission_plan(eps, 1u, 1000u, UINT32_MAX, &plan) ==
          BUS_ADM_OK);
    CHECK(plan.increment_ms == 999999u);
    CHECK(plan.accepted_interval_ms[0] == 1000000u);
    CHECK(plan.utilization_ppm == 1000000u);
    CHECK(plan.reasons[0] == BUS_ADM_REASON_BUS_BUDGET);
    /* AT_MAX reason when the proposal lands exactly on the maximum. */
    CHECK(bus_admission_plan(eps, 1u, 1000u, 1000000u, &plan) ==
          BUS_ADM_OK);
    CHECK(plan.accepted_interval_ms[0] == 1000000u);
    CHECK((plan.reasons[0] & BUS_ADM_REASON_AT_MAX) != 0u);
}

/* ---------------- window helpers ---------------- */

static bus_sched_completion_t mk_ev(size_t ep, bool valid, bool recovered,
                                    bool has_gap, uint64_t gap)
{
    bus_sched_completion_t ev;
    memset(&ev, 0, sizeof(ev));
    ev.endpoint = ep;
    ev.valid = valid;
    ev.recovered = recovered;
    ev.has_gap_ms = has_gap;
    ev.gap_ms = gap;
    return ev;
}

/* Feed one healthy gap; returns whether a capacity event was latched. */
static bool feed(bus_admission_t *a, size_t ep, uint64_t gap)
{
    bus_sched_completion_t ev = mk_ev(ep, true, false, true, gap);
    bool latched = false;
    if (bus_admission_observe(a, &ev, &latched) != BUS_ADM_OK) {
        s_fail++;
        s_run++;
        printf("FAIL feed observe ep=%zu gap=%llu\n", ep,
               (unsigned long long)gap);
        return false;
    }
    return latched;
}

static bus_adm_window_stats_t wstats(const bus_admission_t *a, size_t ep)
{
    bus_adm_window_stats_t st;
    if (bus_admission_window_stats(a, ep, &st) != BUS_ADM_OK) {
        s_fail++;
        s_run++;
        printf("FAIL window_stats ep=%zu\n", ep);
        memset(&st, 0, sizeof(st));
    }
    return st;
}

/* Independent nearest-rank P95 model over the last 32 gaps. */
static uint64_t model_p95(const uint64_t *last32)
{
    uint64_t t[BUS_ADM_WINDOW_CAP];
    size_t i;
    memcpy(t, last32, sizeof(t));
    for (i = 1u; i < BUS_ADM_WINDOW_CAP; i++) {
        uint64_t v = t[i];
        size_t j = i;
        while (j > 0u && t[j - 1u] > v) {
            t[j] = t[j - 1u];
            j--;
        }
        t[j] = v;
    }
    return t[BUS_ADM_P95_RANK - 1u];
}

/* ---------------- P95 rank and ring rotation ---------------- */

static void test_window_rank_rotation(void)
{
    bus_admission_t a;
    uint32_t admitted[1] = { 1000u };
    uint64_t last32[BUS_ADM_WINDOW_CAP];
    size_t n = 0u;
    unsigned i;

    CHECK(bus_admission_init(&a, 1u, admitted, 3u) == BUS_ADM_OK);
    for (i = 0u; i < 96u; i++) { /* three full rotations of the ring */
        uint64_t gap = (uint64_t)((i * 7u) % 251u);
        bus_adm_window_stats_t st;
        CHECK(feed(&a, 0u, gap) == false); /* admitted 1000: never over */
        last32[n % BUS_ADM_WINDOW_CAP] = gap;
        n++;
        st = wstats(&a, 0u);
        CHECK(st.count == (n < BUS_ADM_WINDOW_CAP ? n : BUS_ADM_WINDOW_CAP));
        CHECK(st.degraded == false && st.overage_streak == 0u);
        CHECK(st.event_pending == false && st.events_emitted == 0u);
        if (n < BUS_ADM_WINDOW_CAP) {
            CHECK(st.full == false && st.has_p95 == false);
        } else {
            CHECK(st.full == true && st.has_p95 == true);
            CHECK(st.p95_ms == model_p95(last32));
        }
    }
}

static void test_window_one_outlier(void)
{
    bus_admission_t a;
    uint32_t admitted[1] = { 200u };
    bus_adm_window_stats_t st;
    unsigned i;

    CHECK(bus_admission_init(&a, 1u, admitted, 3u) == BUS_ADM_OK);
    for (i = 0u; i < 31u; i++) {
        CHECK(feed(&a, 0u, 200u) == false);
    }
    CHECK(feed(&a, 0u, 10000u) == false); /* single outlier: 31st is 200 */
    st = wstats(&a, 0u);
    CHECK(st.full && st.p95_ms == 200u && st.overage_streak == 0u);
    CHECK(feed(&a, 0u, 10000u) == false); /* two outliers: 31st is 10000 */
    st = wstats(&a, 0u);
    CHECK(st.p95_ms == 10000u && st.overage_streak == 1u);
    CHECK(st.event_pending == false);
    CHECK(feed(&a, 0u, 200u) == false); /* one normal gap does not re-arm */
    st = wstats(&a, 0u);
    CHECK(st.p95_ms == 10000u && st.overage_streak == 2u);
    CHECK(st.event_pending == false && st.events_emitted == 0u);
}

/* ---------------- sustained overage and re-arm ---------------- */

static void test_window_sustained_rearm(void)
{
    bus_admission_t a;
    uint32_t admitted[1] = { 200u };
    bus_adm_window_stats_t st;
    unsigned i;

    CHECK(bus_admission_init(&a, 1u, admitted, 3u) == BUS_ADM_OK);
    for (i = 0u; i < 31u; i++) {
        CHECK(feed(&a, 0u, 250u) == false);
        st = wstats(&a, 0u);
        CHECK(st.has_p95 == false && st.overage_streak == 0u);
    }
    CHECK(feed(&a, 0u, 250u) == false); /* 32nd: full, streak 1 */
    st = wstats(&a, 0u);
    CHECK(st.full && st.p95_ms == 250u && st.overage_streak == 1u);
    CHECK(feed(&a, 0u, 250u) == false); /* streak 2 */
    CHECK(wstats(&a, 0u).overage_streak == 2u);
    CHECK(feed(&a, 0u, 250u) == true); /* streak 3 -> ONE event */
    st = wstats(&a, 0u);
    CHECK(st.overage_streak == 3u && st.event_pending == true);
    CHECK(st.events_emitted == 1u);
    for (i = 0u; i < 6u; i++) {
        CHECK(feed(&a, 0u, 250u) == false); /* same run: no repeat event */
    }
    st = wstats(&a, 0u);
    CHECK(st.events_emitted == 1u && st.overage_streak == 9u);

    /* 31 normal gaps push the 31st sorted value back to 200 -> re-arm. */
    for (i = 0u; i < 30u; i++) {
        CHECK(feed(&a, 0u, 200u) == false);
        CHECK(wstats(&a, 0u).event_pending == true);
    }
    CHECK(feed(&a, 0u, 200u) == false);
    st = wstats(&a, 0u);
    CHECK(st.p95_ms == 200u && st.overage_streak == 0u);
    CHECK(st.event_pending == false && st.events_emitted == 1u);

    /* A new sustained run latches a second event. The first overage feed
     * evicts the lone remaining old outlier (P95 stays 200), then three
     * consecutive overages reach the threshold again. */
    CHECK(feed(&a, 0u, 250u) == false);
    CHECK(wstats(&a, 0u).overage_streak == 0u);
    CHECK(feed(&a, 0u, 250u) == false);
    CHECK(feed(&a, 0u, 250u) == false);
    CHECK(feed(&a, 0u, 250u) == true);
    st = wstats(&a, 0u);
    CHECK(st.events_emitted == 2u && st.event_pending == true);
}

/* ---------------- failure / recovery exclusion ---------------- */

static void test_window_failure_recovery(void)
{
    bus_admission_t a;
    uint32_t admitted[1] = { 200u };
    bus_adm_window_stats_t st;
    bus_sched_completion_t ev;
    bool latched;
    unsigned i;

    CHECK(bus_admission_init(&a, 1u, admitted, 2u) == BUS_ADM_OK);
    /* First-ever valid completion has no gap: nothing is added. */
    ev = mk_ev(0u, true, false, false, 0u);
    CHECK(bus_admission_observe(&a, &ev, &latched) == BUS_ADM_OK);
    CHECK(latched == false && wstats(&a, 0u).count == 0u);

    for (i = 0u; i < 10u; i++) {
        CHECK(feed(&a, 0u, 200u) == false);
    }
    CHECK(wstats(&a, 0u).count == 10u);

    /* Failures never add gaps and freeze the baseline (degraded). */
    ev = mk_ev(0u, false, false, false, 0u);
    CHECK(bus_admission_observe(&a, &ev, &latched) == BUS_ADM_OK);
    st = wstats(&a, 0u);
    CHECK(st.degraded == true && st.count == 10u && latched == false);
    CHECK(bus_admission_observe(&a, &ev, &latched) == BUS_ADM_OK);
    CHECK(wstats(&a, 0u).count == 10u);
    /* Defensive: a non-recovered valid while degraded adds nothing. */
    ev = mk_ev(0u, true, false, true, 200u);
    CHECK(bus_admission_observe(&a, &ev, &latched) == BUS_ADM_OK);
    CHECK(wstats(&a, 0u).count == 10u);

    /* Recovery exposes the fault-spanning gap for telemetry but the
     * window resets and EXCLUDES it (§9.2 恢复先重置窗口). */
    ev = mk_ev(0u, true, true, true, 5000u);
    CHECK(bus_admission_observe(&a, &ev, &latched) == BUS_ADM_OK);
    st = wstats(&a, 0u);
    CHECK(st.count == 0u && st.degraded == false && st.has_p95 == false);
    CHECK(st.overage_streak == 0u && st.event_pending == false);
    CHECK(latched == false);

    /* The first healthy gaps afterwards start the fresh window. */
    CHECK(feed(&a, 0u, 200u) == false);
    CHECK(wstats(&a, 0u).count == 1u);
    for (i = 0u; i < 31u; i++) {
        CHECK(feed(&a, 0u, 200u) == false);
    }
    st = wstats(&a, 0u);
    CHECK(st.count == 32u && st.full && st.p95_ms == 200u);
    CHECK(st.events_emitted == 0u); /* 5000 ms recovery gap never entered */
}

static void test_recovery_rearms_event(void)
{
    bus_admission_t a;
    uint32_t admitted[1] = { 200u };
    bus_sched_completion_t ev;
    bool latched;
    unsigned i;

    CHECK(bus_admission_init(&a, 1u, admitted, 2u) == BUS_ADM_OK);
    for (i = 0u; i < 32u; i++) {
        CHECK(feed(&a, 0u, 250u) == false);
    }
    CHECK(feed(&a, 0u, 250u) == true); /* sustained run latched */
    CHECK(wstats(&a, 0u).events_emitted == 1u);
    ev = mk_ev(0u, false, false, false, 0u);
    CHECK(bus_admission_observe(&a, &ev, &latched) == BUS_ADM_OK);
    ev = mk_ev(0u, true, true, true, 9000u);
    CHECK(bus_admission_observe(&a, &ev, &latched) == BUS_ADM_OK);
    CHECK(wstats(&a, 0u).event_pending == false); /* recovery re-arms */
    CHECK(wstats(&a, 0u).count == 0u);
    for (i = 0u; i < 32u; i++) {
        CHECK(feed(&a, 0u, 250u) == false);
    }
    CHECK(feed(&a, 0u, 250u) == true); /* new run -> new event */
    CHECK(wstats(&a, 0u).events_emitted == 2u);
}

/* ---------------- counter saturation near the integer bounds ---------------- */

static void test_counter_saturation(void)
{
    bus_admission_t a;
    uint32_t admitted[1] = { 200u };
    bus_adm_window_stats_t st;
    unsigned i;

    /* Exact UINT32_MAX threshold: the event latches when the streak reaches
     * UINT32_MAX exactly, and further overages keep it saturated (the old
     * wrapping increment reset it to 0 and lost the sustained run). */
    CHECK(bus_admission_init(&a, 1u, admitted, UINT32_MAX) == BUS_ADM_OK);
    for (i = 0u; i < 32u; i++) {
        CHECK(feed(&a, 0u, 250u) == false);
    }
    st = wstats(&a, 0u);
    CHECK(st.full && st.p95_ms == 250u && st.overage_streak == 1u);
    CHECK(st.event_pending == false && st.events_emitted == 0u);
    a.ep[0].overage_streak = UINT32_MAX - 1u; /* near-maximum run seed */
    CHECK(feed(&a, 0u, 250u) == true); /* exact UINT32_MAX threshold event */
    st = wstats(&a, 0u);
    CHECK(st.overage_streak == UINT32_MAX);
    CHECK(st.event_pending == true && st.events_emitted == 1u);
    /* Coordinator probe: next overage after a latched saturated run must
     * keep streak UINT32_MAX, events 1, latched 0 — never wrap to 0. */
    CHECK(feed(&a, 0u, 250u) == false);
    st = wstats(&a, 0u);
    CHECK(st.overage_streak == UINT32_MAX && st.events_emitted == 1u);
    CHECK(st.event_pending == true);
    for (i = 0u; i < 10u; i++) {
        CHECK(feed(&a, 0u, 250u) == false);
    }
    CHECK(wstats(&a, 0u).overage_streak == UINT32_MAX);
    CHECK(wstats(&a, 0u).events_emitted == 1u);

    /* Re-arm from saturation via normal full-window updates. */
    for (i = 0u; i < 31u; i++) {
        CHECK(feed(&a, 0u, 200u) == false);
    }
    st = wstats(&a, 0u);
    CHECK(st.p95_ms == 200u && st.overage_streak == 0u);
    CHECK(st.event_pending == false && st.events_emitted == 1u);
    /* A new sustained run latches again even at the extreme threshold:
     * two overages rebuild P95 > admitted, then the seeded near-max streak
     * reaches UINT32_MAX on the next update. */
    CHECK(feed(&a, 0u, 250u) == false);
    CHECK(feed(&a, 0u, 250u) == false);
    CHECK(wstats(&a, 0u).p95_ms == 250u);
    a.ep[0].overage_streak = UINT32_MAX - 1u;
    CHECK(feed(&a, 0u, 250u) == true);
    st = wstats(&a, 0u);
    CHECK(st.overage_streak == UINT32_MAX && st.events_emitted == 2u);
    CHECK(st.event_pending == true);

    /* Lifetime events_emitted saturates at UINT64_MAX while newly latched
     * events are still reported. */
    CHECK(bus_admission_init(&a, 1u, admitted, 2u) == BUS_ADM_OK);
    for (i = 0u; i < 32u; i++) {
        CHECK(feed(&a, 0u, 250u) == false);
    }
    a.ep[0].events_emitted = UINT64_MAX;
    a.ep[0].overage_streak = 1u; /* threshold 2: next overage latches */
    CHECK(feed(&a, 0u, 250u) == true);
    st = wstats(&a, 0u);
    CHECK(st.events_emitted == UINT64_MAX && st.event_pending == true);
    CHECK(feed(&a, 0u, 250u) == false); /* same run: counter stays saturated */
    CHECK(wstats(&a, 0u).events_emitted == UINT64_MAX);
    for (i = 0u; i < 31u; i++) {
        CHECK(feed(&a, 0u, 200u) == false); /* re-arm */
    }
    CHECK(wstats(&a, 0u).event_pending == false);
    CHECK(feed(&a, 0u, 250u) == false);
    CHECK(feed(&a, 0u, 250u) == false);
    a.ep[0].overage_streak = 1u;
    CHECK(feed(&a, 0u, 250u) == true); /* still latched at UINT64_MAX */
    st = wstats(&a, 0u);
    CHECK(st.events_emitted == UINT64_MAX && st.event_pending == true);
}

/* ---------------- explicit re-admission / maintenance return ---------------- */

static void test_readmit(void)
{
    bus_admission_t a;
    uint32_t admitted[1] = { 200u };
    bus_adm_window_stats_t st;
    unsigned i;

    CHECK(bus_admission_init(&a, 1u, admitted, 2u) == BUS_ADM_OK);
    for (i = 0u; i < 33u; i++) {
        feed(&a, 0u, 250u);
    }
    CHECK(wstats(&a, 0u).events_emitted == 1u);

    /* Explicit re-admission to a larger period resets and re-arms. */
    CHECK(bus_admission_readmit(&a, 0u, 300u) == BUS_ADM_OK);
    st = wstats(&a, 0u);
    CHECK(st.count == 0u && st.admitted_interval_ms == 300u);
    CHECK(st.event_pending == false && st.overage_streak == 0u);
    CHECK(st.events_emitted == 1u); /* lifetime counter preserved */
    for (i = 0u; i < 34u; i++) {
        CHECK(feed(&a, 0u, 250u) == false); /* 250 <= 300: healthy again */
    }
    st = wstats(&a, 0u);
    CHECK(st.full && st.p95_ms == 250u && st.overage_streak == 0u);
    CHECK(st.events_emitted == 1u);

    /* Maintenance return with the SAME admitted value also restarts the
     * window: the old baseline no longer describes the operating point. */
    CHECK(bus_admission_readmit(&a, 0u, 200u) == BUS_ADM_OK);
    CHECK(wstats(&a, 0u).count == 0u);
    for (i = 0u; i < 32u; i++) {
        CHECK(feed(&a, 0u, 250u) == false);
    }
    CHECK(feed(&a, 0u, 250u) == true);
    CHECK(wstats(&a, 0u).events_emitted == 2u);

    /* Validation leaves state untouched. */
    st = wstats(&a, 0u);
    CHECK(bus_admission_readmit(&a, 1u, 300u) == BUS_ADM_ERR_ARGS);
    CHECK(bus_admission_readmit(&a, 0u, 0u) == BUS_ADM_ERR_ARGS);
    CHECK(bus_admission_readmit(NULL, 0u, 300u) == BUS_ADM_ERR_NULL);
    {
        bus_adm_window_stats_t after = wstats(&a, 0u);
        CHECK_BYTES_EQ(&after, &st, sizeof(st));
    }
}

/* ---------------- init / observe / stats validation ---------------- */

static void test_window_validation(void)
{
    bus_admission_t a;
    bus_admission_t sentinel_a;
    uint32_t admitted[2] = { 200u, 200u };
    uint32_t bad[2] = { 200u, 0u };
    bus_sched_completion_t ev;
    bus_adm_window_stats_t st;
    bus_adm_window_stats_t sentinel_st;
    bool latched;

    memset(&sentinel_a, SENTINEL, sizeof(sentinel_a));
    memcpy(&a, &sentinel_a, sizeof(a));
    CHECK(bus_admission_init(NULL, 1u, admitted, 2u) == BUS_ADM_ERR_NULL);
    CHECK(bus_admission_init(&a, 1u, NULL, 2u) == BUS_ADM_ERR_NULL);
    CHECK(bus_admission_init(&a, 6u, admitted, 2u) == BUS_ADM_ERR_ARGS);
    CHECK(bus_admission_init(&a, 1u, admitted, 0u) == BUS_ADM_ERR_ARGS);
    CHECK(bus_admission_init(&a, 2u, bad, 2u) == BUS_ADM_ERR_ARGS);
    CHECK_BYTES_EQ(&a, &sentinel_a, sizeof(a));
    /* count 0 is a valid permanently-idle detector. */
    CHECK(bus_admission_init(&a, 0u, NULL, 2u) == BUS_ADM_OK);
    ev = mk_ev(0u, true, false, true, 200u);
    CHECK(bus_admission_observe(&a, &ev, &latched) == BUS_ADM_ERR_ARGS);

    CHECK(bus_admission_init(&a, 2u, admitted, 2u) == BUS_ADM_OK);
    CHECK(bus_admission_observe(NULL, &ev, &latched) == BUS_ADM_ERR_NULL);
    CHECK(bus_admission_observe(&a, NULL, &latched) == BUS_ADM_ERR_NULL);
    ev = mk_ev(2u, true, false, true, 200u); /* endpoint out of range */
    latched = true;
    CHECK(bus_admission_observe(&a, &ev, &latched) == BUS_ADM_ERR_ARGS);
    CHECK(latched == true); /* output untouched on error */
    CHECK(wstats(&a, 0u).count == 0u && wstats(&a, 1u).count == 0u);

    memset(&sentinel_st, SENTINEL, sizeof(sentinel_st));
    memcpy(&st, &sentinel_st, sizeof(st));
    CHECK(bus_admission_window_stats(NULL, 0u, &st) == BUS_ADM_ERR_NULL);
    CHECK(bus_admission_window_stats(&a, 0u, NULL) == BUS_ADM_ERR_NULL);
    CHECK(bus_admission_window_stats(&a, 2u, &st) == BUS_ADM_ERR_ARGS);
    CHECK_BYTES_EQ(&st, &sentinel_st, sizeof(st));
    /* NULL out_capacity_event is allowed. */
    ev = mk_ev(0u, true, false, true, 200u);
    CHECK(bus_admission_observe(&a, &ev, NULL) == BUS_ADM_OK);
    CHECK(wstats(&a, 0u).count == 1u);
}

/* ---------------- integration with the accepted scheduler ---------------- */

/* Drive one real transaction: select (advancing now to the next wake when
 * idle), then complete at now + dur with per-endpoint validity. */
static bool drive_step(bus_schedule_t *s, uint64_t *now, const bool *fail_ep,
                       uint64_t dur, bus_sched_completion_t *ev)
{
    bus_sched_select_t sel;
    for (;;) {
        bus_sched_status_t st = bus_schedule_select(s, *now, &sel);
        if (st != BUS_SCHED_OK) {
            return false;
        }
        if (sel.selected) {
            break;
        }
        if (!sel.has_next_wake_ms) {
            return false;
        }
        *now = sel.next_wake_ms;
    }
    *now += dur;
    return bus_schedule_complete(s, *now, !fail_ep[sel.endpoint], ev) ==
           BUS_SCHED_OK;
}

static void test_integration_scheduler(void)
{
    bus_schedule_t s;
    bus_admission_t a;
    bus_sched_endpoint_cfg_t cfgs[2];
    uint32_t admitted[2] = { 200u, 200u };
    bool fail_ep[2] = { false, false };
    bus_sched_completion_t ev;
    bus_adm_window_stats_t st0;
    bus_adm_window_stats_t st1;
    uint64_t now = 1000u;
    unsigned i;
    unsigned failures = 0u;
    bool latched;
    bool saw_recovery = false;

    /* Same station address on two channels: fully independent (§4.2/A02). */
    cfgs[0].channel = 1u;
    cfgs[0].addr = 1u;
    cfgs[0].configured_interval_ms = 200u;
    cfgs[0].device_min_interval_ms = 200u;
    cfgs[0].accepted_interval_ms = 200u;
    cfgs[1] = cfgs[0];
    cfgs[1].channel = 2u;
    CHECK(bus_schedule_init(&s, cfgs, 2u, now) == BUS_SCHED_OK);
    CHECK(bus_admission_init(&a, 2u, admitted, 2u) == BUS_ADM_OK);

    /* 80 healthy transactions (~40 per endpoint): both windows fill with
     * 200 ms gaps; P95 == admitted, no capacity events. */
    for (i = 0u; i < 80u; i++) {
        CHECK(drive_step(&s, &now, fail_ep, 25u, &ev));
        CHECK(bus_admission_observe(&a, &ev, &latched) == BUS_ADM_OK);
        CHECK(latched == false);
    }
    st0 = wstats(&a, 0u);
    st1 = wstats(&a, 1u);
    CHECK(st0.full && st0.p95_ms == 200u && st0.events_emitted == 0u);
    CHECK(st1.full && st1.p95_ms == 200u && st1.events_emitted == 0u);

    /* Three consecutive failures on endpoint 0 (endpoint 1 stays healthy):
     * the window freezes degraded and never gains gaps. Synthetic failure
     * duration stays short (25 ms) so the shared bus keeps the healthy
     * neighbour on its exact 200 ms grid — longer fault transactions would
     * legitimately inflate its gaps and raise its own P95. */
    fail_ep[0] = true;
    for (i = 0u; i < 1000u && failures < 3u; i++) {
        CHECK(drive_step(&s, &now, fail_ep, 25u, &ev));
        CHECK(bus_admission_observe(&a, &ev, &latched) == BUS_ADM_OK);
        CHECK(latched == false);
        if (ev.endpoint == 0u && !ev.valid) {
            failures++;
        }
    }
    CHECK(failures == 3u);
    st0 = wstats(&a, 0u);
    CHECK(st0.degraded == true && st0.count == 32u);
    CHECK(wstats(&a, 1u).degraded == false);

    /* Recovery: the scheduler exposes the fault-spanning gap, but the
     * admission window resets and excludes it; endpoint 1 is unaffected. */
    fail_ep[0] = false;
    for (i = 0u; i < 2000u && !saw_recovery; i++) {
        CHECK(drive_step(&s, &now, fail_ep, 25u, &ev));
        CHECK(bus_admission_observe(&a, &ev, &latched) == BUS_ADM_OK);
        CHECK(latched == false);
        if (ev.endpoint == 0u && ev.valid && ev.recovered) {
            saw_recovery = true;
            CHECK(ev.has_gap_ms == true && ev.gap_ms > 200u);
        }
    }
    CHECK(saw_recovery == true);
    st0 = wstats(&a, 0u);
    st1 = wstats(&a, 1u);
    CHECK(st0.count == 0u && st0.degraded == false && st0.has_p95 == false);
    CHECK(st1.full && st1.p95_ms == 200u && st1.degraded == false);

    /* First healthy gaps afterwards rebuild endpoint 0's window. */
    for (i = 0u; i < 80u; i++) {
        CHECK(drive_step(&s, &now, fail_ep, 25u, &ev));
        CHECK(bus_admission_observe(&a, &ev, &latched) == BUS_ADM_OK);
        CHECK(latched == false);
    }
    st0 = wstats(&a, 0u);
    CHECK(st0.full && st0.p95_ms == 200u);
    CHECK(st0.events_emitted == 0u && wstats(&a, 1u).events_emitted == 0u);
}

/* ---------------- names and compile-time pins ---------------- */

static void test_names(void)
{
    CHECK(strcmp(bus_adm_status_str(BUS_ADM_OK), "OK") == 0);
    CHECK(strcmp(bus_adm_status_str(BUS_ADM_ERR_NULL), "ERR_NULL") == 0);
    CHECK(strcmp(bus_adm_status_str(BUS_ADM_ERR_ARGS), "ERR_ARGS") == 0);
    CHECK(strcmp(bus_adm_status_str(BUS_ADM_ERR_CAPACITY),
                 "ERR_CAPACITY") == 0);
    CHECK(bus_adm_status_str((bus_adm_status_t)99) != NULL);
}

typedef char w3_adm_max_ok[(BUS_ADM_MAX_ENDPOINTS == 5u) ? 1 : -1];
typedef char w3_adm_cap_ok[(BUS_ADM_WINDOW_CAP == 32u) ? 1 : -1];
typedef char w3_adm_rank_ok[(BUS_ADM_P95_RANK == 31u) ? 1 : -1];

int main(void)
{
    test_plan_feasible_200();
    test_plan_overloaded_100();
    test_plan_device_floors();
    test_plan_exact_budget();
    test_plan_no_fit();
    test_plan_validation();
    test_plan_integer_bounds();
    test_window_rank_rotation();
    test_window_one_outlier();
    test_window_sustained_rearm();
    test_window_failure_recovery();
    test_recovery_rearms_event();
    test_counter_saturation();
    test_readmit();
    test_window_validation();
    test_integration_scheduler();
    test_names();

    printf("sizeof(bus_admission_t)=%zu bytes, sizeof(bus_adm_window_t)=%zu "
           "bytes (caller-owned, no heap)\n",
           sizeof(bus_admission_t), sizeof(bus_adm_window_t));
    printf("%d checks, %d failed\n", s_run, s_fail);
    if (s_fail == 0) {
        printf("BUS_ADMISSION HOST TESTS: PASS\n");
    }
    return s_fail == 0 ? 0 : 1;
}