/*
 * test_bus_schedule - host acceptance tests for the W3 portable polling
 * scheduler core (design 系统设计文档.md §9.2, docs/project-status.md).
 * Pure C17, no ESP-IDF: everything is driven by explicit monotonic
 * millisecond arguments, so all scheduling decisions are deterministic.
 *
 * Coverage (task REVC-M1-W3-SCHED):
 *   - idle vs due, earliest-due order and the rotating deterministic
 *     tie-break (fairness over repeated lockstep rounds);
 *   - single in-flight transaction (second select -> BUSY with the out
 *     struct untouched, double complete -> ERR_STATE);
 *   - slow completion: no catch-up burst, missed windows collapse into
 *     one rephased next_due (now + accepted), never now + epsilon;
 *   - 3 consecutive failures -> 5 s backoff (entered exactly at the 3rd,
 *     repeated defer on later failures, recovery exits backoff);
 *   - first valid completion has NO gap, subsequent gaps are valid-to-
 *     valid completion intervals, schedule lag is now - due per event;
 *   - recovery (review r2): the gap between consecutive valid completions
 *     stays observable across faults and backoff (valid@1010, fail@2010,
 *     recovery@3010 reports gap 2000 and recovered=true so downstream P95
 *     can exclude it), while a first-ever valid after failures has no gap;
 *   - admission bound (review r2): accepted >= max(configured,
 *     device_min) enforced at init and set_accepted_interval, exact
 *     boundary accepted, rejected values leave state untouched;
 *   - same station address on two channels: independent slots, one
 *     endpoint's failures/backoff never touch the other;
 *   - healthy endpoints preferred over due failed/backoff probes at an
 *     exact due tie with the rotating cursor favoring the probe (a failed
 *     probe must not postpone healthy work);
 *   - per-channel not-before quarantine gate: blocks only that channel,
 *     wake computation accounts for the gate, other channels keep the
 *     lockstep rounds, past gate value reopens;
 *   - backwards time detection (ERR_TIME, state and out untouched) on
 *     select and complete, including while in flight;
 *   - invalid config: NULL, count > 5, channel/addr range, zero
 *     intervals, accepted < device minimum, duplicate (channel, addr),
 *     and init overflow — all leaving the scheduler byte-identical;
 *   - arithmetic overflow at completion on all three advance branches
 *     (on-time, late rephase, backoff) detected without wrapping, with
 *     no state mutation;
 *   - set_accepted_interval re-admission hook validation and effect,
 *     including a mid-flight change applied at completion.
 *
 * Build and run (Windows, VS2019 BuildTools x64 prompt):
 *   cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I..\main ^
 *       test_bus_schedule.c ..\main\bus_schedule.c /Fe:test_bus_schedule.exe
 *   .\test_bus_schedule.exe
 * (Any C17 compiler works; no ESP-IDF, no OS services. Evidence script and
 * logs live in the git-ignored build/host_tests/bus-sched-w3/ directory.)
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include <stdio.h>
#include <string.h>

#include "bus_schedule.h"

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

/* Build an endpoint config (positional helpers keep the fixtures free of
 * designated initializers for maximal compiler compatibility). */
static bus_sched_endpoint_cfg_t mkcfg(uint8_t ch, uint8_t addr, uint32_t conf,
                                      uint32_t dmin, uint32_t acc)
{
    bus_sched_endpoint_cfg_t c;

    c.channel = ch;
    c.addr = addr;
    c.configured_interval_ms = conf;
    c.device_min_interval_ms = dmin;
    c.accepted_interval_ms = acc;
    return c;
}

/* select() and require a selected transaction for slot want_idx. */
static bus_sched_select_t expect_pick(bus_schedule_t *s, uint64_t now,
                                      size_t want_idx)
{
    bus_sched_select_t sel;

    memset(&sel, 0, sizeof(sel));
    CHECK(bus_schedule_select(s, now, &sel) == BUS_SCHED_OK);
    CHECK(sel.selected);
    CHECK(sel.endpoint == want_idx);
    return sel;
}

/* select() and require idle (optionally checking the reported wake). */
static void expect_idle(bus_schedule_t *s, uint64_t now, bool check_wake,
                        uint64_t wake)
{
    bus_sched_select_t sel;

    memset(&sel, 0, sizeof(sel));
    CHECK(bus_schedule_select(s, now, &sel) == BUS_SCHED_OK);
    CHECK(!sel.selected);
    if (check_wake) {
        CHECK(sel.has_next_wake_ms);
        CHECK(sel.next_wake_ms == wake);
    }
}

/* complete() the in-flight transaction and require success. */
static bus_sched_completion_t do_complete(bus_schedule_t *s, uint64_t now,
                                          bool valid)
{
    bus_sched_completion_t c;

    memset(&c, 0, sizeof(c));
    CHECK(bus_schedule_complete(s, now, valid, &c) == BUS_SCHED_OK);
    return c;
}

/* ---------------- status strings ---------------- */

static void test_status_strings(void)
{
    static const bus_sched_status_t all[] = {
        BUS_SCHED_OK,           BUS_SCHED_BUSY,
        BUS_SCHED_ERR_NULL,     BUS_SCHED_ERR_ARGS,
        BUS_SCHED_ERR_STATE,    BUS_SCHED_ERR_TIME,
        BUS_SCHED_ERR_OVERFLOW,
    };
    const size_t n = sizeof(all) / sizeof(all[0]);

    for (size_t i = 0; i < n; i++) {
        const char *a = bus_sched_status_str(all[i]);

        CHECK(a != NULL);
        CHECK(a[0] == 'B'); /* stable BUS_SCHED_* spelling */
        for (size_t j = 0; j < i; j++) {
            CHECK(strcmp(a, bus_sched_status_str(all[j])) != 0);
        }
    }
    CHECK(strcmp(bus_sched_status_str(BUS_SCHED_OK), "BUS_SCHED_OK") == 0);
    CHECK(strcmp(bus_sched_status_str(BUS_SCHED_BUSY), "BUS_SCHED_BUSY") == 0);
}

/* ---------------- init / config validation ---------------- */

static void test_init_validation(void)
{
    bus_schedule_t s, keep;
    bus_sched_endpoint_cfg_t cfg[2];
    bus_sched_select_t sel;

    CHECK(bus_schedule_init(NULL, cfg, 1u, 0u) == BUS_SCHED_ERR_NULL);
    CHECK(bus_schedule_init(&s, NULL, 1u, 0u) == BUS_SCHED_ERR_NULL);

    /* count 0 with NULL cfgs is a valid permanently-idle scheduler */
    CHECK(bus_schedule_init(&s, NULL, 0u, 0u) == BUS_SCHED_OK);
    CHECK(s.count == 0u);
    memset(&sel, 0, sizeof(sel));
    CHECK(bus_schedule_select(&s, 0u, &sel) == BUS_SCHED_OK);
    CHECK(!sel.selected && !sel.has_next_wake_ms);

    cfg[0] = mkcfg(2u, 1u, 1000u, 200u, 1000u);
    CHECK(bus_schedule_init(&s, cfg, BUS_SCHED_MAX_ENDPOINTS + 1u, 0u) ==
          BUS_SCHED_ERR_ARGS);

    /* channel / address ranges */
    CHECK(bus_schedule_init(&s, cfg, 1u, 0u) == BUS_SCHED_OK);
    cfg[0] = mkcfg(0u, 1u, 1000u, 200u, 1000u);
    CHECK(bus_schedule_init(&s, cfg, 1u, 0u) == BUS_SCHED_ERR_ARGS);
    cfg[0] = mkcfg(4u, 1u, 1000u, 200u, 1000u);
    CHECK(bus_schedule_init(&s, cfg, 1u, 0u) == BUS_SCHED_ERR_ARGS);
    cfg[0] = mkcfg(1u, 0u, 1000u, 200u, 1000u);
    CHECK(bus_schedule_init(&s, cfg, 1u, 0u) == BUS_SCHED_ERR_ARGS);
    cfg[0] = mkcfg(1u, 248u, 1000u, 200u, 1000u);
    CHECK(bus_schedule_init(&s, cfg, 1u, 0u) == BUS_SCHED_ERR_ARGS);

    /* interval triples: nothing may be zero; accepted >= device minimum */
    cfg[0] = mkcfg(1u, 1u, 0u, 200u, 1000u);
    CHECK(bus_schedule_init(&s, cfg, 1u, 0u) == BUS_SCHED_ERR_ARGS);
    cfg[0] = mkcfg(1u, 1u, 1000u, 0u, 1000u);
    CHECK(bus_schedule_init(&s, cfg, 1u, 0u) == BUS_SCHED_ERR_ARGS);
    cfg[0] = mkcfg(1u, 1u, 1000u, 200u, 0u);
    CHECK(bus_schedule_init(&s, cfg, 1u, 0u) == BUS_SCHED_ERR_ARGS);
    cfg[0] = mkcfg(1u, 1u, 1000u, 200u, 199u);
    CHECK(bus_schedule_init(&s, cfg, 1u, 0u) == BUS_SCHED_ERR_ARGS);

    /* admission bound (review r2): accepted must be >= max(configured,
     * device_min) — the W1 snapshot contract rejects accepted <
     * sample_interval; bus budget may lengthen, never shorten */
    cfg[0] = mkcfg(1u, 1u, 1000u, 100u, 500u); /* above floor, below target */
    CHECK(bus_schedule_init(&s, cfg, 1u, 0u) == BUS_SCHED_ERR_ARGS);
    cfg[0] = mkcfg(1u, 1u, 1000u, 1500u, 1499u); /* floor dominates */
    CHECK(bus_schedule_init(&s, cfg, 1u, 0u) == BUS_SCHED_ERR_ARGS);
    cfg[0] = mkcfg(1u, 1u, 1000u, 1500u, 1500u); /* == max: boundary ok */
    CHECK(bus_schedule_init(&s, cfg, 1u, 100u) == BUS_SCHED_OK);
    CHECK(s.ep[0].next_due_ms == 100u + 1500u);
    cfg[0] = mkcfg(1u, 1u, 1000u, 100u, 1000u); /* == configured: ok */
    CHECK(bus_schedule_init(&s, cfg, 1u, 100u) == BUS_SCHED_OK);
    CHECK(s.ep[0].next_due_ms == 100u + 1000u);

    /* duplicate (channel,addr) rejected; same addr on another channel ok */
    cfg[0] = mkcfg(2u, 1u, 1000u, 200u, 1000u);
    cfg[1] = mkcfg(2u, 1u, 1000u, 200u, 1000u);
    CHECK(bus_schedule_init(&s, cfg, 2u, 0u) == BUS_SCHED_ERR_ARGS);
    cfg[1] = mkcfg(3u, 1u, 1000u, 200u, 1000u);
    CHECK(bus_schedule_init(&s, cfg, 2u, 0u) == BUS_SCHED_OK);
    CHECK(s.count == 2u);

    /* errors leave the scheduler byte-identical */
    memset(&s, 0xEE, sizeof(s));
    memcpy(&keep, &s, sizeof(keep));
    cfg[0] = mkcfg(1u, 1u, 1000u, 200u, 100u); /* accepted < device min */
    CHECK(bus_schedule_init(&s, cfg, 1u, 0u) == BUS_SCHED_ERR_ARGS);
    CHECK(memcmp(&s, &keep, sizeof(s)) == 0);

    /* good init: the five design §4.3 endpoints (J9/J11, addr 1 shared
     * across channels 2 and 3) */
    {
        bus_sched_endpoint_cfg_t five[BUS_SCHED_MAX_ENDPOINTS];

        five[0] = mkcfg(2u, 1u, 1000u, 200u, 1000u);  /* light-1  J9  */
        five[1] = mkcfg(2u, 3u, 1000u, 200u, 1000u);  /* light-2  J9  */
        five[2] = mkcfg(3u, 2u, 1000u, 200u, 1000u);  /* air-th   J11 */
        five[3] = mkcfg(3u, 1u, 1000u, 200u, 1000u);  /* co2-1    J11 */
        five[4] = mkcfg(3u, 4u, 1000u, 200u, 1000u);  /* soil-th  J11 */
        CHECK(bus_schedule_init(&s, five, 5u, 100u) == BUS_SCHED_OK);
        CHECK(s.count == 5u);
        CHECK(!s.has_inflight);
        CHECK(s.cursor == 0u);
        CHECK(s.last_now_ms == 100u);
        for (size_t ch = 0u; ch < BUS_SCHED_CHANNEL_MAX; ch++) {
            CHECK(s.gate_ms[ch] == 0u); /* all channels open */
        }
        for (size_t i = 0; i < 5u; i++) {
            CHECK(s.ep[i].next_due_ms == 100u + 1000u);
            CHECK(s.ep[i].fail_streak == 0u);
            CHECK(!s.ep[i].in_backoff);
            CHECK(!s.ep[i].has_last_valid_ms);
        }
    }
}

/* ---------------- idle / due / fairness ---------------- */

static void test_idle_and_due(void)
{
    bus_schedule_t s;
    bus_sched_endpoint_cfg_t cfg[1];
    bus_sched_select_t sel;
    bus_sched_completion_t c;

    cfg[0] = mkcfg(1u, 9u, 500u, 100u, 500u);
    CHECK(bus_schedule_init(&s, cfg, 1u, 1000u) == BUS_SCHED_OK);

    expect_idle(&s, 1499u, true, 1500u);
    sel = expect_pick(&s, 1500u, 0u);
    CHECK(sel.channel == 1u && sel.addr == 9u);
    CHECK(sel.due_ms == 1500u);
    CHECK(sel.lag_at_select_ms == 0u);

    c = do_complete(&s, 1520u, true);
    CHECK(c.valid && c.lag_ms == 20u);
    CHECK(!c.has_gap_ms); /* first valid completion: no gap */
    CHECK(c.accepted_interval_ms == 500u);
    CHECK(c.next_due_ms == 2000u); /* lag 20 < 500: phase-locked */

    expect_idle(&s, 1520u, true, 2000u);
    expect_idle(&s, 1999u, true, 2000u);
    expect_pick(&s, 2000u, 0u);
    c = do_complete(&s, 2010u, true);
    CHECK(c.has_gap_ms && c.gap_ms == 2010u - 1520u);
    CHECK(c.next_due_ms == 2500u);
}

static void test_fairness_rotation(void)
{
    bus_schedule_t s;
    bus_sched_endpoint_cfg_t cfg[3];
    static const size_t want[9] = { 0u, 1u, 2u, 0u, 1u, 2u, 0u, 1u, 2u };
    size_t counts[3] = { 0u, 0u, 0u };
    uint64_t base = 100u;

    for (size_t i = 0; i < 3u; i++) {
        cfg[i] = mkcfg((uint8_t)(i + 1u), (uint8_t)(i + 1u), 100u, 50u, 100u);
    }
    CHECK(bus_schedule_init(&s, cfg, 3u, 0u) == BUS_SCHED_OK);

    /* three lockstep rounds: every completion happens inside its period,
     * so all dues stay phase-locked at the round base and the rotating
     * cursor decides the order deterministically 0,1,2 / 0,1,2 / 0,1,2 */
    for (size_t r = 0u; r < 3u; r++) {
        for (size_t k = 0u; k < 3u; k++) {
            uint64_t now = base + 5u * (uint64_t)k;
            bus_sched_select_t sel = expect_pick(&s, now, want[r * 3u + k]);

            CHECK(sel.due_ms == base); /* lockstep, no drift */
            counts[sel.endpoint]++;
            do_complete(&s, now + 5u, true);
        }
        expect_idle(&s, base + 15u, true, base + 100u);
        base += 100u;
    }
    CHECK(counts[0] == 3u && counts[1] == 3u && counts[2] == 3u);
    for (size_t i = 0; i < 3u; i++) {
        CHECK(s.ep[i].next_due_ms == 400u); /* still phase-locked */
    }
}

/* ---------------- single in-flight ---------------- */

static void test_single_inflight(void)
{
    bus_schedule_t s;
    bus_sched_endpoint_cfg_t cfg[2];
    bus_sched_select_t sel, sentinel;
    bus_sched_completion_t c;

    cfg[0] = mkcfg(1u, 1u, 100u, 50u, 100u);
    cfg[1] = mkcfg(1u, 2u, 100u, 50u, 100u);
    CHECK(bus_schedule_init(&s, cfg, 2u, 0u) == BUS_SCHED_OK);

    expect_pick(&s, 100u, 0u);

    /* second select while in flight: BUSY, out struct untouched */
    memset(&sel, 0xA5, sizeof(sel));
    memcpy(&sentinel, &sel, sizeof(sentinel));
    CHECK(bus_schedule_select(&s, 100u, &sel) == BUS_SCHED_BUSY);
    CHECK(memcmp(&sel, &sentinel, sizeof(sel)) == 0);

    c = do_complete(&s, 110u, true);
    CHECK(c.endpoint == 0u && c.next_due_ms == 200u);

    /* completing again without a new select is a state error */
    memset(&c, 0xA5, sizeof(c));
    {
        bus_sched_completion_t keep_c;

        memcpy(&keep_c, &c, sizeof(keep_c));
        CHECK(bus_schedule_complete(&s, 115u, true, &c) == BUS_SCHED_ERR_STATE);
        CHECK(memcmp(&c, &keep_c, sizeof(c)) == 0);
    }

    /* the OTHER endpoint is still due and can be served */
    expect_pick(&s, 110u, 1u);
    do_complete(&s, 120u, true);
    expect_idle(&s, 120u, true, 200u);
}

/* ---------------- slow completion / no burst ---------------- */

static void test_slow_completion_no_burst(void)
{
    bus_schedule_t s;
    bus_sched_endpoint_cfg_t cfg[1];
    bus_sched_completion_t c;

    cfg[0] = mkcfg(1u, 1u, 100u, 50u, 100u);
    CHECK(bus_schedule_init(&s, cfg, 1u, 0u) == BUS_SCHED_OK);

    expect_pick(&s, 100u, 0u);
    c = do_complete(&s, 350u, true); /* 250 ms slow transaction */
    CHECK(c.lag_ms == 250u);
    CHECK(!c.has_gap_ms);
    /* overran a full period: missed windows (200, 300) are SKIPPED, the
     * period restarts from now -> no catch-up burst, no now+epsilon */
    CHECK(c.next_due_ms == 350u + 100u);
    CHECK(s.ep[0].next_due_ms == 450u);

    for (uint64_t t = 351u; t < 450u; t += 49u) {
        expect_idle(&s, t, true, 450u);
    }
    expect_idle(&s, 449u, true, 450u);

    expect_pick(&s, 450u, 0u);
    c = do_complete(&s, 455u, true);
    CHECK(c.lag_ms == 5u);
    CHECK(c.has_gap_ms && c.gap_ms == 455u - 350u); /* 105 */
    CHECK(c.next_due_ms == 550u); /* inside period: phase-locked to 450 */
    CHECK(s.ep[0].has_actual_interval_ms);
    CHECK(s.ep[0].last_actual_interval_ms == 105u);
}

/* ---------------- 3 failures / 5 s backoff ---------------- */

static void test_backoff_three_failures(void)
{
    bus_schedule_t s;
    bus_sched_endpoint_cfg_t cfg[1];
    bus_sched_completion_t c;

    cfg[0] = mkcfg(2u, 5u, 100u, 50u, 100u);
    CHECK(bus_schedule_init(&s, cfg, 1u, 0u) == BUS_SCHED_OK);

    expect_pick(&s, 100u, 0u);
    c = do_complete(&s, 110u, false);
    CHECK(c.first_failure && !c.recovered && !c.entered_backoff);
    CHECK(c.fail_streak == 1u && !c.in_backoff);
    CHECK(c.next_due_ms == 200u); /* next probe deferred one period */

    expect_pick(&s, 200u, 0u);
    c = do_complete(&s, 210u, false);
    CHECK(!c.first_failure && c.fail_streak == 2u && !c.entered_backoff);
    CHECK(c.next_due_ms == 300u);

    expect_pick(&s, 300u, 0u);
    c = do_complete(&s, 310u, false);
    CHECK(c.entered_backoff && c.fail_streak == 3u && c.in_backoff);
    CHECK(s.ep[0].in_backoff);
    CHECK(c.next_due_ms == 310u + BUS_SCHED_BACKOFF_MS); /* 5310 */

    expect_idle(&s, 320u, true, 5310u);
    expect_idle(&s, 5309u, true, 5310u);
    expect_pick(&s, 5310u, 0u);

    /* 4th failure while in backoff: keep deferring 5 s from NOW, no
     * duplicate entered_backoff transition */
    c = do_complete(&s, 5320u, false);
    CHECK(!c.entered_backoff && c.fail_streak == 4u && c.in_backoff);
    CHECK(c.next_due_ms == 5320u + BUS_SCHED_BACKOFF_MS);
    expect_idle(&s, 5321u, true, 10320u);

    /* recovery from backoff: one valid read clears everything. This
     * endpoint never had a valid sample, so the recovery is a FIRST-ever
     * valid and still reports no gap (review r2). */
    expect_pick(&s, 10320u, 0u);
    c = do_complete(&s, 10330u, true);
    CHECK(c.recovered && c.fail_streak == 0u && !c.in_backoff);
    CHECK(!s.ep[0].in_backoff);
    CHECK(!c.has_gap_ms);
    CHECK(c.next_due_ms == 10320u + 100u); /* probe served in period */

    /* the next valid resumes gap reporting from the recovery point */
    expect_pick(&s, 10420u, 0u);
    c = do_complete(&s, 10430u, true);
    CHECK(!c.recovered && c.has_gap_ms && c.gap_ms == 10430u - 10330u);
}

/* ---------------- first valid / gap / lag ---------------- */

static void test_first_valid_gap_lag(void)
{
    bus_schedule_t s;
    bus_sched_endpoint_cfg_t cfg[1];
    bus_sched_completion_t c;

    cfg[0] = mkcfg(1u, 9u, 100u, 100u, 200u); /* accepted may exceed both */
    CHECK(bus_schedule_init(&s, cfg, 1u, 1000u) == BUS_SCHED_OK);

    expect_pick(&s, 1200u, 0u);
    c = do_complete(&s, 1215u, true);
    CHECK(c.due_ms == 1200u && c.lag_ms == 15u);
    CHECK(!c.has_gap_ms && c.gap_ms == 0u); /* FIRST valid: gap absent */
    CHECK(c.accepted_interval_ms == 200u);
    CHECK(c.next_due_ms == 1400u);
    CHECK(s.ep[0].has_last_valid_ms && s.ep[0].last_valid_ms == 1215u);
    CHECK(!s.ep[0].has_actual_interval_ms);

    expect_idle(&s, 1300u, true, 1400u);
    expect_pick(&s, 1400u, 0u);
    c = do_complete(&s, 1410u, true);
    CHECK(c.lag_ms == 10u);
    CHECK(c.has_gap_ms && c.gap_ms == 1410u - 1215u); /* 195 */
    CHECK(c.next_due_ms == 1600u);
    CHECK(s.ep[0].has_actual_interval_ms);
    CHECK(s.ep[0].last_actual_interval_ms == 195u);

    expect_pick(&s, 1600u, 0u);
    c = do_complete(&s, 2900u, true); /* very late (stalled caller) */
    CHECK(c.lag_ms == 1300u);
    CHECK(c.has_gap_ms && c.gap_ms == 2900u - 1410u); /* 1490 */
    CHECK(c.next_due_ms == 2900u + 200u); /* rephased, no catch-up */
}

/* ---------------- recovery gap semantics (review r2) ---------------- */

static void test_recovery_baseline_reset(void)
{
    bus_schedule_t s;
    bus_sched_endpoint_cfg_t cfg[1];
    bus_sched_completion_t c;

    cfg[0] = mkcfg(2u, 1u, 1000u, 100u, 1000u);
    CHECK(bus_schedule_init(&s, cfg, 1u, 0u) == BUS_SCHED_OK);

    /* coordinator repro: valid@1010, failure@2010, recovery@3010 */
    expect_pick(&s, 1000u, 0u);
    c = do_complete(&s, 1010u, true);
    CHECK(c.valid && !c.recovered && !c.has_gap_ms); /* first-ever valid */

    expect_pick(&s, 2000u, 0u);
    c = do_complete(&s, 2010u, false);
    CHECK(!c.valid && c.first_failure && !c.recovered && !c.has_gap_ms);
    CHECK(s.ep[0].last_valid_ms == 1010u); /* baseline frozen during fault */

    expect_pick(&s, 3000u, 0u);
    c = do_complete(&s, 3010u, true);
    CHECK(c.valid && c.recovered && c.fail_streak == 0u);
    /* actual_interval_ms is between consecutive VALID completions and is
     * recorded per sample: the 2000 ms recovery gap IS observable; the
     * recovered flag is what lets downstream P95 reset the healthy window
     * and exclude it (downstream, out of scope here) */
    CHECK(c.has_gap_ms && c.gap_ms == 3010u - 1010u);
    CHECK(s.ep[0].has_actual_interval_ms);
    CHECK(s.ep[0].last_actual_interval_ms == 2000u);
    CHECK(c.next_due_ms == 4000u);

    /* after recovery, gaps resume between valid neighbours */
    expect_pick(&s, 4000u, 0u);
    c = do_complete(&s, 4010u, true);
    CHECK(!c.recovered && c.has_gap_ms && c.gap_ms == 4010u - 3010u);

    /* backoff recovery with a prior valid: the gap stays observable
     * across the whole 5 s backoff, marked by recovered */
    expect_pick(&s, 5000u, 0u);
    do_complete(&s, 5010u, false); /* streak 1 */
    expect_pick(&s, 6000u, 0u);
    do_complete(&s, 6010u, false); /* streak 2 */
    expect_pick(&s, 7000u, 0u);
    c = do_complete(&s, 7010u, false);
    CHECK(c.entered_backoff && c.next_due_ms == 12010u);
    expect_idle(&s, 7011u, true, 12010u);
    expect_pick(&s, 12010u, 0u);
    c = do_complete(&s, 12020u, true);
    CHECK(c.valid && c.recovered && !c.entered_backoff);
    CHECK(c.has_gap_ms && c.gap_ms == 12020u - 4010u); /* 8010, spans backoff */
    CHECK(s.ep[0].last_actual_interval_ms == 8010u);
    CHECK(s.ep[0].fail_streak == 0u && !s.ep[0].in_backoff);
}

/* ---------------- same address on two channels ---------------- */

static void test_same_addr_two_channels_independent(void)
{
    bus_schedule_t s;
    bus_sched_endpoint_cfg_t cfg[2];

    /* addr 7 on J7 and on J9: valid, fully independent slots */
    cfg[0] = mkcfg(1u, 7u, 10000u, 1000u, 10000u);
    cfg[1] = mkcfg(2u, 7u, 100u, 50u, 100u);
    CHECK(bus_schedule_init(&s, cfg, 2u, 0u) == BUS_SCHED_OK);

    expect_pick(&s, 100u, 1u); /* only the fast J9 endpoint is due */
    do_complete(&s, 110u, false);
    expect_pick(&s, 200u, 1u);
    do_complete(&s, 210u, false);
    expect_pick(&s, 300u, 1u);
    {
        bus_sched_completion_t c = do_complete(&s, 310u, false);

        CHECK(c.entered_backoff && c.next_due_ms == 5310u);
    }
    /* J7 slot untouched by J9 failures */
    CHECK(s.ep[0].fail_streak == 0u && !s.ep[0].in_backoff);
    CHECK(s.ep[0].next_due_ms == 10000u);
    CHECK(s.ep[0].channel == 1u && s.ep[0].addr == 7u);
    CHECK(s.ep[1].channel == 2u && s.ep[1].addr == 7u);

    expect_idle(&s, 5309u, true, 5310u);
    expect_pick(&s, 5310u, 1u);
    {
        bus_sched_completion_t c = do_complete(&s, 5320u, true);

        CHECK(c.recovered && !c.has_gap_ms); /* first valid, baseline fresh */
    }
    /* let the J9 endpoint fall behind, then serve it once more */
    expect_pick(&s, 5410u, 1u);
    {
        bus_sched_completion_t c = do_complete(&s, 9999u, true);

        CHECK(c.has_gap_ms && c.gap_ms == 9999u - 5320u);
        CHECK(c.next_due_ms == 9999u + 100u); /* > 10000: J7's turn next */
    }
    expect_pick(&s, 10000u, 0u); /* same addr on J7, own clean slot */
    {
        bus_sched_completion_t c = do_complete(&s, 10005u, true);

        CHECK(!c.has_gap_ms && !c.recovered); /* its own first valid */
        CHECK(c.next_due_ms == 10000u + 10000u);
    }
    CHECK(s.ep[0].last_valid_ms == 10005u);
    CHECK(s.ep[1].last_valid_ms == 9999u);
}

/* ---------------- healthy preferred over probes ---------------- */

static void test_healthy_over_backoff_probe(void)
{
    bus_schedule_t s;
    bus_sched_endpoint_cfg_t cfg[2];

    /* slot 0 = failing probe (scanned FIRST by the rotating cursor),
     * slot 1 = healthy endpoint; both accepted 100 ms */
    cfg[0] = mkcfg(2u, 1u, 100u, 50u, 100u);
    cfg[1] = mkcfg(1u, 1u, 100u, 50u, 100u); /* same addr, other channel */
    CHECK(bus_schedule_init(&s, cfg, 2u, 0u) == BUS_SCHED_OK);

    expect_pick(&s, 100u, 0u); /* tie -> cursor picks slot 0 first */
    do_complete(&s, 105u, false); /* streak 1 */
    expect_pick(&s, 105u, 1u);
    do_complete(&s, 110u, true);

    /* both due at 200; cursor favors slot 0 but the FAILED endpoint must
     * yield to the healthy one: failed probe never postpones healthy work */
    expect_pick(&s, 200u, 1u);
    do_complete(&s, 205u, true);
    expect_pick(&s, 205u, 0u);
    do_complete(&s, 210u, false); /* streak 2 */
    expect_pick(&s, 300u, 1u);
    do_complete(&s, 305u, true);
    expect_pick(&s, 305u, 0u);
    {
        bus_sched_completion_t c = do_complete(&s, 310u, false);

        CHECK(c.entered_backoff && c.next_due_ms == 5310u);
    }

    /* rephase the healthy endpoint so BOTH are due at exactly 5310 */
    expect_pick(&s, 5210u, 1u); /* due 400, very late */
    do_complete(&s, 5210u, true); /* late -> next 5210 + 100 = 5310 */
    CHECK(s.ep[1].next_due_ms == 5310u);

    /* exact due tie, cursor scans the backoff probe first: the HEALTHY
     * endpoint still wins */
    expect_pick(&s, 5310u, 1u);
    do_complete(&s, 5315u, true);
    /* only now the probe is served, one transaction later */
    {
        bus_sched_select_t sel;
        bus_sched_completion_t c;

        memset(&sel, 0, sizeof(sel));
        CHECK(bus_schedule_select(&s, 5315u, &sel) == BUS_SCHED_OK);
        CHECK(sel.selected && sel.endpoint == 0u && sel.due_ms == 5310u);
        c = do_complete(&s, 5320u, true);
        CHECK(c.recovered && c.lag_ms == 10u);
    }
}

/* ---------------- per-channel quarantine gate ---------------- */

static void test_quarantine_gate_blocks_only_channel(void)
{
    bus_schedule_t s;
    bus_sched_endpoint_cfg_t cfg[3];

    cfg[0] = mkcfg(1u, 1u, 100u, 50u, 100u); /* J7  */
    cfg[1] = mkcfg(2u, 2u, 100u, 50u, 100u); /* J9  */
    cfg[2] = mkcfg(3u, 3u, 100u, 50u, 100u); /* J11 */
    CHECK(bus_schedule_init(&s, cfg, 3u, 0u) == BUS_SCHED_OK);

    CHECK(bus_schedule_set_channel_gate(NULL, 2u, 600u) ==
          BUS_SCHED_ERR_NULL);
    CHECK(bus_schedule_set_channel_gate(&s, 0u, 600u) == BUS_SCHED_ERR_ARGS);
    CHECK(bus_schedule_set_channel_gate(&s, 4u, 600u) == BUS_SCHED_ERR_ARGS);
    CHECK(bus_schedule_set_channel_gate(&s, 2u, 600u) == BUS_SCHED_OK);
    CHECK(s.gate_ms[1] == 600u);

    /* round at t=100: J9 (slot 1) gated out, J7 + J11 served normally */
    expect_pick(&s, 100u, 0u);
    do_complete(&s, 105u, true);
    expect_pick(&s, 105u, 2u); /* slot 1 skipped: only that channel */
    do_complete(&s, 110u, true);
    expect_idle(&s, 110u, true, 200u); /* wake ignores the gated channel */

    /* lockstep rounds continue on the open channels */
    for (uint64_t base = 200u; base <= 500u; base += 100u) {
        expect_pick(&s, base, 0u);
        do_complete(&s, base + 5u, true);
        expect_pick(&s, base + 5u, 2u);
        do_complete(&s, base + 10u, true);
    }
    CHECK(s.ep[1].fail_streak == 0u); /* gating is not a failure */
    CHECK(s.ep[1].next_due_ms == 100u); /* still waiting, un-served */

    expect_idle(&s, 599u, true, 600u); /* gate still closed at 599 */
    {
        bus_sched_select_t sel;

        /* gate opens exactly at 600: slot 1 is due since 100 (earliest) */
        memset(&sel, 0, sizeof(sel));
        CHECK(bus_schedule_select(&s, 600u, &sel) == BUS_SCHED_OK);
        CHECK(sel.selected && sel.endpoint == 1u);
        CHECK(sel.due_ms == 100u && sel.lag_at_select_ms == 500u);
        {
            bus_sched_completion_t c = do_complete(&s, 605u, true);

            CHECK(c.lag_ms == 505u);
            CHECK(c.next_due_ms == 605u + 100u); /* late -> rephased */
            CHECK(!c.has_gap_ms); /* first valid on this endpoint */
        }
    }

    /* a past gate value simply reopens the channel; slot 2 wins the tie
     * because the rotating cursor now starts there (poll times stay
     * monotonic: the previous completion observed t=605) */
    CHECK(bus_schedule_set_channel_gate(&s, 2u, 0u) == BUS_SCHED_OK);
    expect_pick(&s, 605u, 2u);
    do_complete(&s, 610u, true);
    expect_pick(&s, 610u, 0u);
    do_complete(&s, 615u, true);
    CHECK(s.ep[0].next_due_ms == 700u);
    CHECK(s.ep[2].next_due_ms == 700u);
    CHECK(s.ep[1].next_due_ms == 705u);
}

/* ---------------- backwards time ---------------- */

static void test_backwards_time(void)
{
    bus_schedule_t s;
    bus_sched_endpoint_cfg_t cfg[1];
    bus_sched_select_t sel, sel_keep;
    bus_sched_completion_t c, c_keep;

    cfg[0] = mkcfg(1u, 1u, 100u, 50u, 100u);
    CHECK(bus_schedule_init(&s, cfg, 1u, 1000u) == BUS_SCHED_OK);

    memset(&sel, 0xA5, sizeof(sel));
    memcpy(&sel_keep, &sel, sizeof(sel_keep));
    CHECK(bus_schedule_select(&s, 999u, &sel) == BUS_SCHED_ERR_TIME);
    CHECK(memcmp(&sel, &sel_keep, sizeof(sel)) == 0);
    CHECK(s.last_now_ms == 1000u); /* error observed nothing */

    expect_idle(&s, 1000u, true, 1100u); /* idle poll observes time */
    CHECK(s.last_now_ms == 1000u);

    expect_pick(&s, 1100u, 0u);
    /* time is checked before the busy/state checks */
    CHECK(bus_schedule_select(&s, 1099u, &sel) == BUS_SCHED_ERR_TIME);
    memset(&c, 0xA5, sizeof(c));
    memcpy(&c_keep, &c, sizeof(c_keep));
    CHECK(bus_schedule_complete(&s, 1099u, true, &c) == BUS_SCHED_ERR_TIME);
    CHECK(memcmp(&c, &c_keep, sizeof(c)) == 0);
    CHECK(s.has_inflight); /* transaction still in flight, state intact */

    CHECK(bus_schedule_select(&s, 1100u, &sel) == BUS_SCHED_BUSY);
    {
        c = do_complete(&s, 1100u, true);

        CHECK(c.lag_ms == 0u && c.next_due_ms == 1200u);
    }
    CHECK(bus_schedule_complete(&s, 1100u, true, &c) == BUS_SCHED_ERR_STATE);

    /* idle observation also advances the floor */
    expect_idle(&s, 1150u, true, 1200u);
    CHECK(bus_schedule_select(&s, 1149u, &sel) == BUS_SCHED_ERR_TIME);
}

/* ---------------- arithmetic overflow ---------------- */

static void test_overflow_detection(void)
{
    bus_schedule_t s, keep;
    bus_sched_endpoint_cfg_t cfg[1];
    bus_sched_select_t sel;
    bus_sched_completion_t c;

    /* init: now + accepted would wrap */
    cfg[0] = mkcfg(1u, 1u, 200u, 200u, 200u);
    memset(&s, 0x5C, sizeof(s));
    memcpy(&keep, &s, sizeof(keep));
    CHECK(bus_schedule_init(&s, cfg, 1u, UINT64_MAX - 100u) ==
          BUS_SCHED_ERR_OVERFLOW);
    CHECK(memcmp(&s, &keep, sizeof(s)) == 0);

    /* completion, on-time branch: due + accepted wraps */
    cfg[0] = mkcfg(1u, 1u, 6u, 6u, 6u);
    CHECK(bus_schedule_init(&s, cfg, 1u, UINT64_MAX - 10u) == BUS_SCHED_OK);
    CHECK(s.ep[0].next_due_ms == UINT64_MAX - 4u);
    expect_pick(&s, UINT64_MAX - 4u, 0u); /* lag 0 < 6: on-time branch */
    memset(&c, 0xA5, sizeof(c));
    CHECK(bus_schedule_complete(&s, UINT64_MAX - 4u, true, &c) ==
          BUS_SCHED_ERR_OVERFLOW);
    /* no wrap, no state change: due unchanged, transaction still in flight */
    CHECK(s.ep[0].next_due_ms == UINT64_MAX - 4u);
    CHECK(bus_schedule_select(&s, UINT64_MAX - 4u, &sel) == BUS_SCHED_BUSY);

    /* completion, late branch: now + accepted wraps */
    cfg[0] = mkcfg(1u, 1u, 10u, 10u, 10u);
    CHECK(bus_schedule_init(&s, cfg, 1u, UINT64_MAX - 100u) == BUS_SCHED_OK);
    expect_pick(&s, UINT64_MAX - 5u, 0u); /* lag 85 >= 10: late branch */
    CHECK(bus_schedule_complete(&s, UINT64_MAX - 5u, true, &c) ==
          BUS_SCHED_ERR_OVERFLOW);
    CHECK(s.ep[0].next_due_ms == UINT64_MAX - 90u);

    /* completion, backoff branch: now + 5000 wraps at the 3rd failure */
    cfg[0] = mkcfg(1u, 1u, 4u, 4u, 4u);
    CHECK(bus_schedule_init(&s, cfg, 1u, UINT64_MAX - 3000u) == BUS_SCHED_OK);
    CHECK(s.ep[0].next_due_ms == UINT64_MAX - 2996u);
    expect_pick(&s, UINT64_MAX - 2996u, 0u);
    do_complete(&s, UINT64_MAX - 2996u, false); /* streak 1 */
    expect_pick(&s, UINT64_MAX - 2992u, 0u);
    do_complete(&s, UINT64_MAX - 2992u, false); /* streak 2 */
    expect_pick(&s, UINT64_MAX - 2988u, 0u);
    CHECK(bus_schedule_complete(&s, UINT64_MAX - 2988u, false, &c) ==
          BUS_SCHED_ERR_OVERFLOW);
    CHECK(s.ep[0].fail_streak == 2u); /* streak NOT incremented */
    CHECK(!s.ep[0].in_backoff);       /* backoff NOT entered */
    CHECK(s.has_inflight);            /* transaction still in flight */
}

/* ---------------- downstream re-admission hook ---------------- */

static void test_set_accepted_interval(void)
{
    bus_schedule_t s;
    bus_sched_endpoint_cfg_t cfg[1];
    bus_sched_completion_t c;

    cfg[0] = mkcfg(1u, 1u, 1000u, 200u, 1000u);
    CHECK(bus_schedule_init(&s, cfg, 1u, 0u) == BUS_SCHED_OK);

    CHECK(bus_schedule_set_accepted_interval(NULL, 0u, 1500u) ==
          BUS_SCHED_ERR_NULL);
    CHECK(bus_schedule_set_accepted_interval(&s, 1u, 1500u) ==
          BUS_SCHED_ERR_ARGS); /* endpoint out of range */
    CHECK(bus_schedule_set_accepted_interval(&s, 0u, 0u) ==
          BUS_SCHED_ERR_ARGS);
    CHECK(bus_schedule_set_accepted_interval(&s, 0u, 199u) ==
          BUS_SCHED_ERR_ARGS); /* below the declared device minimum */
    CHECK(bus_schedule_set_accepted_interval(&s, 0u, 999u) ==
          BUS_SCHED_ERR_ARGS); /* below the configured target (r2) */
    CHECK(bus_schedule_set_accepted_interval(&s, 0u, 1000u) ==
          BUS_SCHED_OK); /* == max(configured, device_min): boundary */

    expect_pick(&s, 1000u, 0u);
    do_complete(&s, 1010u, true);
    CHECK(s.ep[0].next_due_ms == 2000u);

    CHECK(bus_schedule_set_accepted_interval(&s, 0u, 1500u) ==
          BUS_SCHED_OK);
    CHECK(s.ep[0].accepted_interval_ms == 1500u);
    CHECK(s.ep[0].next_due_ms == 2000u); /* current due left as-is */

    expect_pick(&s, 2000u, 0u);
    c = do_complete(&s, 2010u, true);
    CHECK(c.accepted_interval_ms == 1500u);
    CHECK(c.next_due_ms == 2000u + 1500u);

    /* mid-flight change applies at completion */
    expect_pick(&s, 3500u, 0u);
    CHECK(bus_schedule_set_accepted_interval(&s, 0u, 2500u) ==
          BUS_SCHED_OK);
    c = do_complete(&s, 3510u, true);
    CHECK(c.lag_ms == 10u); /* inside the new period */
    CHECK(c.next_due_ms == 3500u + 2500u);
}

/* ---------------- main ---------------- */

int main(void)
{
    test_status_strings();
    test_init_validation();
    test_idle_and_due();
    test_fairness_rotation();
    test_single_inflight();
    test_slow_completion_no_burst();
    test_backoff_three_failures();
    test_first_valid_gap_lag();
    test_recovery_baseline_reset();
    test_same_addr_two_channels_independent();
    test_healthy_over_backoff_probe();
    test_quarantine_gate_blocks_only_channel();
    test_backwards_time();
    test_overflow_detection();
    test_set_accepted_interval();

    printf("%d checks, %d failures\n", s_run, s_fail);
    return (s_fail == 0) ? 0 : 1;
}
