/*
 * test_telemetry_delivery - host acceptance tests for the M1-W4 portable
 * bounded RAM replay cache and single-flight QoS 1 acknowledgment owner
 * (design 系统设计文档.md §6.3/§9.3, docs/project-status.md, spec
 * REVC-M1-W4-QOS-REPLAY).
 *
 * Coverage (task-required scenarios first):
 *   - entry-count and byte-capacity boundaries of the cache: exact fits,
 *     one-over evictions, whole-pool oversize, per-entry cap, zero length,
 *     NULL data; every rejection leaves the pool byte-identical;
 *   - oldest-eviction policy: full cache drops the oldest UNRESERVED
 *     record, counts it, preserves FIFO order of the survivors;
 *   - cannot-store-while-protected: entry and byte variants of
 *     TD_ERR_CACHE_PROTECTED with the in-flight owner pinned (nothing is
 *     evicted on the refusal), and recovery after cancel/confirm;
 *   - same-bytes retry: timeout/disconnect/negative demotions re-offer
 *     the IDENTICAL bytes and message identity (attempt++ only), for both
 *     history and extracted realtime records; the history hand-off time is
 *     never rewritten (禁止更新其采集时间);
 *   - unconfirmed retention: a submitted history record stays stored and
 *     protected until the matching PUBACK; only the confirmed send removes
 *     it (尚未实际发送时不删除历史记录);
 *   - stale connection with the SAME packet-id value: the old generation's
 *     PUBACK is classified stale and ignored, the current one confirms;
 *     a PUBACK after a drop/timeout is a counted no-inflight;
 *   - negative PUBACK (reason >= 0x80): retained, retried, confirmed;
 *   - duplicate/late/unmatched/zero packet ids: explicit classifications,
 *     counters, no state corruption;
 *   - priority and the four-per-round replay limit: through the REAL
 *     tx_queue selector trampoline CONTROL beats LIVE beats history, the
 *     independent safety slot is never touched, a too-large realtime
 *     record is refused without being consumed, and history selection
 *     stops at TD_REPLAY_BATCH_MAX until td_replay_round_open();
 *   - retry preemption after every in-flight resolution: a demoted
 *     history retry (timeout / disconnect / negative PUBACK) yields to
 *     pending control/live traffic, is deferred eviction-protected with
 *     its original bytes, hand-off time and preserved attempt, and
 *     returns once the selector idles (re-selection costs a NEW budget
 *     unit, never a refund); fresh history selections and retained
 *     realtime owners are never preempted; an oversized preemption
 *     consult keeps the retry owned;
 *   - single-flight gate: SELECTED owners are re-offered (never silently
 *     lost), SUBMITTED owners block selection until resolved;
 *   - cancel (history-only) and explicit drops with their counters;
 *   - time-domain rules: backwards store/select/submit times and stats
 *     now older than pending entries fail with outputs untouched;
 *   - init validation, NULL matrix, names, compile-time pins;
 *   - 2 x 20000-step deterministic randomized phases checked against an
 *     independent reference model (state machine, cache contents, pool
 *     image, counters, ages) with guard canaries around every caller-owned
 *     buffer and the module object.
 *
 * Build and run (Windows, VS2019 BuildTools x64; from host_tests dir):
 *   call "C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
 *   cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I..\main telemetry_delivery\test_telemetry_delivery.c ^
 *       ..\main\telemetry_delivery.c ..\main\tx_queue.c /Fe:test_telemetry_delivery.exe
 *   test_telemetry_delivery.exe
 * (Any C17 compiler works; no ESP-IDF, no OS services, no heap in the core.)
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include <stdio.h>
#include <string.h>

#include "telemetry_delivery.h"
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

#define CHECK_BYTES_EQ(got, want, n)                                         \
    do {                                                                     \
        s_run++;                                                             \
        if (memcmp((got), (want), (n)) != 0) {                               \
            s_fail++;                                                        \
            printf("FAIL %s:%d: bytes mismatch (%s)\n", __FILE__, __LINE__,  \
                   #got " != " #want);                                       \
        }                                                                    \
    } while (0)

#define GUARD 16u
#define GUARD_BYTE 0xA5u
#define CACHE_POOL_MAX 4096u
#define LIVE_POOL_MAX 512u
#define OUT_SENTINEL 0xEEu

/* Caller-owned storage with guard canaries: any write outside a pool or
 * the module object corrupts a guard and fails the test. */
static struct {
    uint8_t before[GUARD];
    uint8_t pool[CACHE_POOL_MAX];
    uint8_t after[GUARD];
} C;

static struct {
    uint8_t before[GUARD];
    uint8_t pool[LIVE_POOL_MAX];
    uint8_t after[GUARD];
} L;

static union {
    long double align;
    uint8_t bytes[sizeof(td_t) + 2u * GUARD];
} DAREA;

static td_t *d_new(void)
{
    memset(DAREA.bytes, GUARD_BYTE, sizeof(DAREA.bytes));
    return (td_t *)(DAREA.bytes + GUARD);
}

static bool d_guard_ok(void)
{
    size_t i;
    for (i = 0u; i < GUARD; i++) {
        if (DAREA.bytes[i] != GUARD_BYTE ||
            DAREA.bytes[sizeof(DAREA.bytes) - GUARD + i] != GUARD_BYTE) {
            return false;
        }
    }
    return true;
}

static void pools_new(void)
{
    memset(C.before, GUARD_BYTE, GUARD);
    memset(C.after, GUARD_BYTE, GUARD);
    memset(L.before, GUARD_BYTE, GUARD);
    memset(L.after, GUARD_BYTE, GUARD);
    memset(C.pool, 0xCDu, CACHE_POOL_MAX);
    memset(L.pool, 0xCDu, LIVE_POOL_MAX);
}

static bool pools_guard_ok(void)
{
    size_t i;
    for (i = 0u; i < GUARD; i++) {
        if (C.before[i] != GUARD_BYTE || C.after[i] != GUARD_BYTE ||
            L.before[i] != GUARD_BYTE || L.after[i] != GUARD_BYTE) {
            return false;
        }
    }
    return true;
}

static void fill_pattern(uint8_t *buf, size_t len, uint8_t seed)
{
    size_t i;
    for (i = 0u; i < len; i++) {
        buf[i] = (uint8_t)(seed + i);
    }
}

static bool pattern_ok(const uint8_t *buf, size_t len, uint8_t seed)
{
    size_t i;
    for (i = 0u; i < len; i++) {
        if (buf[i] != (uint8_t)(seed + i)) {
            return false;
        }
    }
    return true;
}

static uint8_t SNAP_CACHE[CACHE_POOL_MAX];

static void cache_snapshot(void)
{
    memcpy(SNAP_CACHE, C.pool, CACHE_POOL_MAX);
}

static bool cache_unchanged(void)
{
    return memcmp(SNAP_CACHE, C.pool, CACHE_POOL_MAX) == 0;
}

/* Wire a delivery object over the guarded pools with a NULL selector. */
static td_t *d_history_only(size_t cache_bytes, size_t entry_cap)
{
    td_t *d = d_new();
    td_init_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.cache_pool = C.pool;
    cfg.cache_pool_size = cache_bytes;
    cfg.entry_cap = entry_cap;
    cfg.live_pool = L.pool;
    cfg.live_pool_size = LIVE_POOL_MAX;
    cfg.selector.pop = NULL;
    cfg.selector.user = NULL;
    CHECK(td_init(d, &cfg) == TD_OK);
    return d;
}

/* Rebind an existing object with fresh capacities (NULL selector). */
static void d_rebind(td_t *d, size_t cache_bytes, size_t entry_cap)
{
    td_init_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.cache_pool = C.pool;
    cfg.cache_pool_size = cache_bytes;
    cfg.entry_cap = entry_cap;
    cfg.live_pool = L.pool;
    cfg.live_pool_size = LIVE_POOL_MAX;
    cfg.selector.pop = NULL;
    cfg.selector.user = NULL;
    CHECK(td_init(d, &cfg) == TD_OK);
}

/* ---------------- init / validation / NULL matrix ---------------- */

static void test_init(void)
{
    td_t *d = d_new();
    td_init_t cfg;
    td_stats_t st;
    uint8_t junk[8];

    pools_new();
    memset(&cfg, 0, sizeof(cfg));
    cfg.cache_pool = C.pool;
    cfg.cache_pool_size = 64u;
    cfg.entry_cap = 4u;
    cfg.live_pool = L.pool;
    cfg.live_pool_size = 64u;

    CHECK(td_init(NULL, &cfg) == TD_ERR_NULL);
    CHECK(td_init(d, NULL) == TD_ERR_NULL);
    CHECK(td_init(d, &cfg) == TD_OK);
    CHECK(d_guard_ok() && pools_guard_ok());

    /* Invalid capacities are rejected without touching the object. */
    memset(DAREA.bytes, GUARD_BYTE, sizeof(DAREA.bytes));
    d = (td_t *)(DAREA.bytes + GUARD);
    cfg.cache_pool = NULL;
    CHECK(td_init(d, &cfg) == TD_ERR_ARGS);
    cfg.cache_pool = C.pool;
    cfg.cache_pool_size = 0u;
    CHECK(td_init(d, &cfg) == TD_ERR_ARGS);
    cfg.cache_pool_size = 64u;
    cfg.entry_cap = 0u;
    CHECK(td_init(d, &cfg) == TD_ERR_ARGS);
    cfg.entry_cap = TD_MAX_ENTRIES + 1u;
    CHECK(td_init(d, &cfg) == TD_ERR_ARGS);
    cfg.entry_cap = 4u;
    cfg.live_pool = NULL;
    CHECK(td_init(d, &cfg) == TD_ERR_ARGS);
    cfg.live_pool = L.pool;
    cfg.live_pool_size = 0u;
    CHECK(td_init(d, &cfg) == TD_ERR_ARGS);
    cfg.live_pool_size = 64u;
    CHECK(d_guard_ok() && pools_guard_ok());

    CHECK(td_init(d, &cfg) == TD_OK);
    CHECK(td_stats(d, 0u, &st) == TD_OK);
    CHECK(st.cache_depth == 0u && st.cache_bytes == 0u);
    CHECK(st.cache_entry_cap == 4u && st.cache_byte_cap == 64u);
    CHECK(st.oldest_age_ms == 0u);
    CHECK(st.replay_budget_left == TD_REPLAY_BATCH_MAX);
    CHECK(st.replay_rounds_opened == 0u); /* init opens round #1 silently */
    CHECK(st.inflight_state == TD_SLOT_EMPTY);
    CHECK(st.inflight_kind == TD_KIND_REALTIME && st.inflight_class == 0u);
    CHECK(st.inflight_attempt == 0u && st.inflight_id == 0u);
    CHECK(st.inflight_generation == 0u && st.inflight_packet_id == 0u);
    CHECK(st.inflight_age_ms == 0u && st.inflight_submit_age_ms == 0u);
    CHECK(st.stored_total == 0u && st.evicted_oldest_total == 0u);
    CHECK(st.selects_total == 0u && st.reselects_total == 0u);
    CHECK(st.selector_selected_total == 0u && st.selector_confirmed_total == 0u);
    CHECK(st.selector_dropped_total == 0u && st.history_dropped_total == 0u);
    CHECK(st.history_selected_total == 0u && st.history_confirmed_total == 0u);
    CHECK(st.submits_total == 0u && st.drops_total == 0u && st.cancels_total == 0u);
    CHECK(st.acks_confirmed == 0u && st.acks_negative == 0u);
    CHECK(st.acks_stale == 0u && st.acks_unmatched == 0u);
    CHECK(st.acks_no_inflight == 0u);
    CHECK(st.disconnects_retained == 0u && st.timeouts_retained == 0u);
    CHECK(st.rejected_invalid == 0u && st.rejected_oversize == 0u);
    CHECK(st.rejected_time == 0u && st.rejected_protected == 0u);
    CHECK(st.busy_selects == 0u && st.round_exhausted_hits == 0u);
    CHECK(st.inflight_oversize == 0u);

    /* NULL matrix over every public path (state must not move). */
    fill_pattern(junk, sizeof(junk), 1u);
    CHECK(td_cache_store(NULL, junk, 8u, 1u) == TD_ERR_NULL);
    CHECK(td_replay_round_open(NULL) == TD_ERR_NULL);
    {
        td_msg_view_t v;
        CHECK(td_select(NULL, 1u, &v) == TD_ERR_NULL);
        CHECK(td_select(d, 1u, NULL) == TD_ERR_NULL);
    }
    CHECK(td_submit_send(NULL, 1u, 1u, 1u) == TD_ERR_NULL);
    CHECK(td_puback(NULL, 1u, 1u, false) == TD_ERR_NULL);
    CHECK(td_on_disconnect(NULL, 1u) == TD_ERR_NULL);
    CHECK(td_inflight_timeout(NULL) == TD_ERR_NULL);
    CHECK(td_select_cancel(NULL) == TD_ERR_NULL);
    CHECK(td_inflight_drop(NULL) == TD_ERR_NULL);
    CHECK(td_stats(NULL, 1u, &st) == TD_ERR_NULL);
    CHECK(td_stats(d, 1u, NULL) == TD_ERR_NULL);
    CHECK(td_stats(d, 1u, &st) == TD_OK);
    CHECK(st.cache_depth == 0u && st.selects_total == 0u);

    /* §9.3 default entry cap is accepted; re-init clears everything. */
    CHECK(td_cache_store(d, junk, 8u, 10u) == TD_OK);
    CHECK(td_replay_round_open(d) == TD_OK);
    cfg.entry_cap = TD_DEFAULT_ENTRIES;
    cfg.cache_pool_size = CACHE_POOL_MAX;
    CHECK(td_init(d, &cfg) == TD_OK);
    CHECK(td_stats(d, 0u, &st) == TD_OK);
    CHECK(st.cache_depth == 0u && st.replay_rounds_opened == 0u);
    CHECK(st.replay_budget_left == TD_REPLAY_BATCH_MAX);
    CHECK(d_guard_ok() && pools_guard_ok());
}

/* ---------------- entry / byte boundaries ---------------- */

static void test_store_boundaries(void)
{
    td_t *d;
    td_stats_t st;
    static uint8_t big[TD_ENTRY_MAX_BYTES]; /* full-capacity record */
    uint8_t in[64];
    unsigned i;

    pools_new();
    d = d_history_only(64u, 3u);
    fill_pattern(big, sizeof(big), 0x0Bu);

    /* Record boundary: 3 entries fit exactly, the 4th evicts the oldest. */
    for (i = 0u; i < 3u; i++) {
        fill_pattern(in, 4u, (uint8_t)(i + 1u));
        CHECK(td_cache_store(d, in, 4u, 100u + i) == TD_OK);
    }
    CHECK(td_stats(d, 200u, &st) == TD_OK);
    CHECK(st.cache_depth == 3u && st.cache_bytes == 12u);
    CHECK(st.oldest_age_ms == 100u); /* now 200 - oldest hand-off 100 */
    fill_pattern(in, 4u, 9u);
    CHECK(td_cache_store(d, in, 4u, 200u) == TD_OK);
    CHECK(td_stats(d, 200u, &st) == TD_OK);
    CHECK(st.cache_depth == 3u && st.evicted_oldest_total == 1u);
    CHECK(st.oldest_age_ms == 99u); /* oldest is now the 101 record */

    /* Byte boundary on a fresh cache: 30+30 = 60 of 64 bytes used. */
    d_rebind(d, 64u, 8u);
    fill_pattern(in, 30u, 1u);
    CHECK(td_cache_store(d, in, 30u, 300u) == TD_OK);
    fill_pattern(in, 30u, 2u);
    CHECK(td_cache_store(d, in, 30u, 301u) == TD_OK);
    fill_pattern(in, 5u, 3u);
    CHECK(td_cache_store(d, in, 5u, 302u) == TD_OK);
    CHECK(td_stats(d, 400u, &st) == TD_OK);
    /* 30+30 = 60; the 5-byte record needs 65 > 64, so the oldest record
     * (30 bytes) was evicted, leaving 30 + 5 = 35 bytes over 2 entries. */
    CHECK(st.cache_depth == 2u && st.cache_bytes == 35u);
    CHECK(st.evicted_oldest_total == 1u);
    CHECK(pattern_ok(C.pool, 30u, 2u));       /* survivor order kept */
    CHECK(pattern_ok(C.pool + 30u, 5u, 3u));

    /* A record larger than the whole pool can never fit. */
    fill_pattern(in, 64u, 4u);
    cache_snapshot();
    CHECK(td_cache_store(d, in, 65u, 401u) == TD_ERR_OVERSIZE);
    CHECK(cache_unchanged());
    CHECK(td_stats(d, 402u, &st) == TD_OK);
    CHECK(st.rejected_oversize == 1u && st.cache_depth == 2u);

    /* Zero length and NULL data are invalid; the pool never moves. */
    CHECK(td_cache_store(d, in, 0u, 403u) == TD_ERR_ARGS);
    CHECK(cache_unchanged());
    CHECK(td_cache_store(d, NULL, 4u, 404u) == TD_ERR_NULL);
    CHECK(cache_unchanged());

    /* Per-entry cap == TELEMETRY_JSON_MAX_BYTES even on a huge pool. */
    d_rebind(d, CACHE_POOL_MAX, 4u);
    CHECK(td_cache_store(d, big, TD_ENTRY_MAX_BYTES + 1u, 410u) ==
          TD_ERR_OVERSIZE);
    CHECK(td_cache_store(d, big, TD_ENTRY_MAX_BYTES, 411u) == TD_OK);
    CHECK(td_stats(d, 420u, &st) == TD_OK);
    CHECK(st.cache_depth == 1u && st.cache_bytes == TD_ENTRY_MAX_BYTES);
    CHECK(st.rejected_oversize == 1u && st.rejected_invalid == 0u);
    CHECK(d_guard_ok() && pools_guard_ok());
}

/* ---------------- oldest eviction, FIFO, immutability ---------------- */

static void test_evict_oldest(void)
{
    td_t *d;
    td_msg_view_t v;
    td_stats_t st;
    uint8_t in[16];
    uint8_t expect[32];
    unsigned i;

    pools_new();
    d = d_history_only(128u, 4u);

    /* Six stores into a 4-entry cache: stores 5 and 6 evict #1 and #2. */
    for (i = 0u; i < 6u; i++) {
        fill_pattern(in, 8u, (uint8_t)(i + 1u));
        CHECK(td_cache_store(d, in, 8u, 1000u + i * 10u) == TD_OK);
    }
    CHECK(td_stats(d, 1100u, &st) == TD_OK);
    CHECK(st.cache_depth == 4u && st.cache_bytes == 32u);
    CHECK(st.evicted_oldest_total == 2u && st.stored_total == 6u);
    CHECK(st.oldest_age_ms == 1100u - 1020u); /* survivor head = #3 */

    /* The surviving pool image is exactly records 3,4,5,6 in order. */
    {
        size_t off = 0u;
        for (i = 0u; i < 4u; i++) {
            fill_pattern(expect + off, 8u, (uint8_t)(i + 3u));
            off += 8u;
        }
        CHECK_BYTES_EQ(C.pool, expect, 32u);
    }

    /* History drains oldest-first across replay rounds (delivery-domain
     * times are monotonic: every select follows the previous submit). */
    for (i = 0u; i < 4u; i++) {
        CHECK(td_select(d, 2000u + i * 100u, &v) == TD_OK);
        CHECK(v.kind == TD_KIND_HISTORY && v.class_tag == TD_CLASS_REPLAY);
        CHECK(v.len == 8u && v.attempt == 1u);
        CHECK(pattern_ok(v.bytes, v.len, (uint8_t)(i + 3u)));
        CHECK(td_submit_send(d, (uint16_t)(i + 1u), 1u, 2050u + i * 100u) == TD_OK);
        CHECK(td_puback(d, 1u, (uint16_t)(i + 1u), false) == TD_ACK_CONFIRMED);
    }
    CHECK(td_stats(d, 3000u, &st) == TD_OK);
    CHECK(st.cache_depth == 0u && st.history_confirmed_total == 4u);
    CHECK(st.evicted_oldest_total == 2u);
    CHECK(td_select(d, 3100u, &v) == TD_ERR_EMPTY);
    CHECK(d_guard_ok() && pools_guard_ok());
}

/* ---------------- cannot store while protected ---------------- */

static void test_store_protected(void)
{
    td_t *d;
    td_msg_view_t v;
    td_stats_t st;
    uint8_t in[16];
    uint8_t saved[8];

    pools_new();
    d = d_history_only(64u, 1u);

    /* Entry variant: the single entry is pinned as the in-flight owner. */
    fill_pattern(in, 8u, 1u);
    CHECK(td_cache_store(d, in, 8u, 100u) == TD_OK);
    CHECK(td_select(d, 200u, &v) == TD_OK);
    CHECK(v.kind == TD_KIND_HISTORY && v.len == 8u);
    memcpy(saved, v.bytes, 8u);
    fill_pattern(in, 8u, 2u);
    cache_snapshot();
    CHECK(td_cache_store(d, in, 8u, 300u) == TD_ERR_CACHE_PROTECTED);
    CHECK(cache_unchanged()); /* the refusal evicted nothing */
    CHECK(td_stats(d, 400u, &st) == TD_OK);
    CHECK(st.rejected_protected == 1u && st.cache_depth == 1u);
    CHECK(st.evicted_oldest_total == 0u); /* never evicts the owner */

    /* The pinned bytes survived the refused store byte-for-byte. */
    CHECK(td_select(d, 410u, &v) == TD_OK);
    CHECK_BYTES_EQ(v.bytes, saved, 8u);

    /* Cancel returns the record; the next store can evict it again. */
    CHECK(td_select_cancel(d) == TD_OK);
    CHECK(td_cache_store(d, in, 8u, 300u) == TD_OK); /* evicts the old #1 */
    CHECK(td_stats(d, 400u, &st) == TD_OK);
    CHECK(st.cache_depth == 1u && st.evicted_oldest_total == 1u);
    CHECK(pattern_ok(C.pool, 8u, 2u));

    /* Byte variant: pool 12 bytes, A(4) pinned, B(4) stored; C(9) cannot
     * fit without evicting A -> protected refusal with nothing evicted. */
    d_rebind(d, 12u, 4u);
    fill_pattern(in, 4u, 10u);
    CHECK(td_cache_store(d, in, 4u, 500u) == TD_OK);
    fill_pattern(in, 4u, 11u);
    CHECK(td_cache_store(d, in, 4u, 501u) == TD_OK);
    CHECK(td_select(d, 600u, &v) == TD_OK); /* pins the 4-byte A */
    CHECK(pattern_ok(v.bytes, 4u, 10u));
    fill_pattern(in, 9u, 12u);
    CHECK(td_cache_store(d, in, 9u, 700u) == TD_ERR_CACHE_PROTECTED);
    CHECK(td_stats(d, 800u, &st) == TD_OK);
    CHECK(st.cache_depth == 2u && st.cache_bytes == 8u);
    CHECK(st.rejected_protected == 1u && st.evicted_oldest_total == 0u);

    /* Confirming the owner unpins it and frees the space. */
    CHECK(td_submit_send(d, 9u, 2u, 900u) == TD_OK);
    CHECK(td_puback(d, 2u, 9u, false) == TD_ACK_CONFIRMED);
    CHECK(td_cache_store(d, in, 9u, 910u) == TD_OK); /* evicts B, fits C */
    CHECK(td_stats(d, 950u, &st) == TD_OK);
    CHECK(st.cache_depth == 1u && st.cache_bytes == 9u);
    CHECK(pattern_ok(C.pool, 9u, 12u));
    CHECK(d_guard_ok() && pools_guard_ok());
}

/* ---------------- history flow, retention until PUBACK ---------------- */

static void test_history_flow(void)
{
    td_t *d;
    td_msg_view_t v;
    td_stats_t st;
    uint8_t in[16];
    uint64_t id1;

    pools_new();
    d = d_history_only(256u, 8u);

    fill_pattern(in, 10u, 7u);
    CHECK(td_cache_store(d, in, 10u, 1000u) == TD_OK);
    fill_pattern(in, 12u, 8u);
    CHECK(td_cache_store(d, in, 12u, 1010u) == TD_OK);

    CHECK(td_select(d, 1100u, &v) == TD_OK);
    CHECK(v.kind == TD_KIND_HISTORY && v.len == 10u && v.attempt == 1u);
    CHECK(pattern_ok(v.bytes, 10u, 7u));
    id1 = v.id;
    CHECK(td_submit_send(d, 42u, 5u, 1150u) == TD_OK);

    /* Unconfirmed: the record is still stored and protected. */
    CHECK(td_stats(d, 1200u, &st) == TD_OK);
    CHECK(st.inflight_state == TD_SLOT_SUBMITTED);
    CHECK(st.inflight_kind == TD_KIND_HISTORY);
    CHECK(st.inflight_generation == 5u && st.inflight_packet_id == 42u);
    CHECK(st.inflight_id == id1 && st.inflight_attempt == 1u);
    CHECK(st.inflight_age_ms == 100u && st.inflight_submit_age_ms == 50u);
    CHECK(st.cache_depth == 2u && st.cache_bytes == 22u);

    /* Wrong packet id does not release anything. */
    CHECK(td_puback(d, 5u, 43u, false) == TD_ACK_UNMATCHED);
    CHECK(td_stats(d, 1200u, &st) == TD_OK);
    CHECK(st.cache_depth == 2u && st.inflight_state == TD_SLOT_SUBMITTED);

    /* The matching PUBACK removes exactly the pinned record. */
    CHECK(td_puback(d, 5u, 42u, false) == TD_ACK_CONFIRMED);
    CHECK(td_stats(d, 1250u, &st) == TD_OK);
    CHECK(st.cache_depth == 1u && st.cache_bytes == 12u);
    CHECK(st.inflight_state == TD_SLOT_EMPTY);
    CHECK(st.history_confirmed_total == 1u && st.acks_confirmed == 1u);
    CHECK(st.oldest_age_ms == 1250u - 1010u);

    /* The survivor is byte-identical to what was stored. */
    CHECK(td_select(d, 1300u, &v) == TD_OK);
    CHECK(v.len == 12u && v.id != id1);
    CHECK(pattern_ok(v.bytes, 12u, 8u));
    CHECK(d_guard_ok() && pools_guard_ok());
}

/* ------------- same-bytes retry / capture time frozen (history) ------------- */

static void test_same_bytes_retry(void)
{
    td_t *d;
    td_msg_view_t v;
    td_stats_t st;
    uint8_t in[16];
    uint8_t first[10];
    uint64_t id1;

    pools_new();
    d = d_history_only(128u, 4u);

    fill_pattern(in, 10u, 0x33u);
    CHECK(td_cache_store(d, in, 10u, 5000u) == TD_OK);
    CHECK(td_select(d, 5100u, &v) == TD_OK);
    memcpy(first, v.bytes, 10u);
    id1 = v.id;

    /* Timeout: retained, re-offered with IDENTICAL bytes and identity. */
    CHECK(td_submit_send(d, 100u, 1u, 5200u) == TD_OK);
    CHECK(td_inflight_timeout(d) == TD_TIMEOUT_RETAINED);
    CHECK(td_select(d, 5300u, &v) == TD_OK);
    CHECK(v.attempt == 2u && v.id == id1 && v.len == 10u);
    CHECK_BYTES_EQ(v.bytes, first, 10u);

    /* Disconnect of the matching generation: same story. */
    CHECK(td_submit_send(d, 101u, 1u, 5400u) == TD_OK);
    CHECK(td_on_disconnect(d, 1u) == TD_DISCONNECT_RETAINED);
    CHECK(td_on_disconnect(d, 2u) == TD_DISCONNECT_NOOP);
    CHECK(td_select(d, 5500u, &v) == TD_OK);
    CHECK(v.attempt == 3u && v.id == id1);
    CHECK_BYTES_EQ(v.bytes, first, 10u);

    /* Negative PUBACK: same story. */
    CHECK(td_submit_send(d, 102u, 1u, 5600u) == TD_OK);
    CHECK(td_puback(d, 1u, 102u, true) == TD_ACK_NEGATIVE);
    CHECK(td_select(d, 5700u, &v) == TD_OK);
    CHECK(v.attempt == 4u && v.id == id1);
    CHECK_BYTES_EQ(v.bytes, first, 10u);

    /* The hand-off time was never rewritten: the record stayed at 5000
     * through every demotion (age measured from the ORIGINAL store). */
    CHECK(td_stats(d, 5800u, &st) == TD_OK);
    CHECK(st.cache_depth == 1u && st.oldest_age_ms == 800u);

    /* Final confirmation removes it and counts exactly one confirmation. */
    CHECK(td_submit_send(d, 103u, 1u, 5900u) == TD_OK);
    CHECK(td_puback(d, 1u, 103u, false) == TD_ACK_CONFIRMED);
    CHECK(td_stats(d, 5950u, &st) == TD_OK);
    CHECK(st.cache_depth == 0u && st.acks_confirmed == 1u);
    CHECK(st.reselects_total == 3u); /* attempts 2, 3 and 4 re-offers */
    CHECK(st.timeouts_retained == 1u && st.disconnects_retained == 1u);
    CHECK(st.acks_negative == 1u);
    CHECK(d_guard_ok() && pools_guard_ok());
}

/* File-static source queue + trampoline for the realtime-lane tests.
 * Row width 192 covers the longest generated record (190 bytes). */
#define FAKE_SRC_MAX 32u
#define FAKE_SRC_ROW 192u
static struct {
    uint8_t data[FAKE_SRC_MAX][FAKE_SRC_ROW];
    size_t len[FAKE_SRC_MAX];
    uint8_t seed[FAKE_SRC_MAX];
    size_t head;
    size_t count;
} Fsrc;

static void fsrc_reset(void)
{
    memset(&Fsrc, 0, sizeof(Fsrc));
}

static void fsrc_push(size_t len, uint8_t seed)
{
    size_t tail = (Fsrc.head + Fsrc.count) % FAKE_SRC_MAX;
    fill_pattern(Fsrc.data[tail], len, seed);
    Fsrc.len[tail] = len;
    Fsrc.seed[tail] = seed;
    Fsrc.count++;
}

static td_sel_result_t fsrc_pop(void *user, uint8_t *out, size_t cap,
                                size_t *out_len, uint8_t *out_class)
{
    size_t head;
    (void)user;
    if (Fsrc.count == 0u) {
        return TD_SEL_EMPTY;
    }
    head = Fsrc.head;
    if (Fsrc.len[head] > cap) {
        return TD_SEL_ERROR; /* record stays in the source */
    }
    memcpy(out, Fsrc.data[head], Fsrc.len[head]);
    *out_len = Fsrc.len[head];
    *out_class = TD_CLASS_LIVE;
    Fsrc.head = (Fsrc.head + 1u) % FAKE_SRC_MAX;
    Fsrc.count--;
    return TD_SEL_POPPED;
}

/* ---------------- realtime retry (transport re-send) ---------------- */

static void test_realtime_retry(void)
{
    td_t *d = d_new();
    td_init_t cfg;
    td_msg_view_t v;
    td_stats_t st;
    uint8_t first[20];

    pools_new();
    fsrc_reset();
    memset(&cfg, 0, sizeof(cfg));
    cfg.cache_pool = C.pool;
    cfg.cache_pool_size = 64u;
    cfg.entry_cap = 4u;
    cfg.live_pool = L.pool;
    cfg.live_pool_size = LIVE_POOL_MAX;
    cfg.selector.pop = fsrc_pop;
    cfg.selector.user = NULL;
    CHECK(td_init(d, &cfg) == TD_OK);

    fsrc_push(20u, 0x51u);
    CHECK(td_select(d, 100u, &v) == TD_OK);
    CHECK(v.kind == TD_KIND_REALTIME && v.class_tag == TD_CLASS_LIVE);
    CHECK(v.len == 20u && v.attempt == 1u);
    memcpy(first, v.bytes, 20u);
    CHECK(Fsrc.count == 0u); /* extracted out of the source */

    /* The extracted bytes survive a disconnect in the retention pool. */
    CHECK(td_submit_send(d, 7u, 3u, 150u) == TD_OK);
    CHECK(td_on_disconnect(d, 3u) == TD_DISCONNECT_RETAINED);
    CHECK(td_select(d, 200u, &v) == TD_OK);
    CHECK(v.kind == TD_KIND_REALTIME && v.attempt == 2u && v.len == 20u);
    CHECK_BYTES_EQ(v.bytes, first, 20u);

    /* Cancel is refused for realtime (destructive pop, no back-store):
     * the owner stays retained rather than silently lost. */
    CHECK(td_select_cancel(d) == TD_ERR_ARGS);
    CHECK(td_stats(d, 300u, &st) == TD_OK);
    CHECK(st.inflight_state == TD_SLOT_SELECTED);
    CHECK(st.inflight_kind == TD_KIND_REALTIME && st.inflight_attempt == 2u);
    CHECK(st.rejected_invalid == 1u);

    /* Re-send on the new generation and confirm. */
    CHECK(td_submit_send(d, 8u, 4u, 350u) == TD_OK);
    CHECK(td_puback(d, 3u, 8u, false) == TD_ACK_STALE); /* old generation */
    CHECK(td_puback(d, 4u, 8u, false) == TD_ACK_CONFIRMED);
    CHECK(td_stats(d, 400u, &st) == TD_OK);
    CHECK(st.inflight_state == TD_SLOT_EMPTY);
    CHECK(st.selector_selected_total == 1u && st.selector_confirmed_total == 1u);
    CHECK(st.acks_stale == 1u && st.reselects_total == 1u);

    /* An explicit drop of a realtime owner is counted, never silent. */
    fsrc_push(12u, 0x77u);
    CHECK(td_select(d, 500u, &v) == TD_OK);
    CHECK(v.len == 12u && pattern_ok(v.bytes, 12u, 0x77u));
    CHECK(td_inflight_drop(d) == TD_OK);
    CHECK(td_stats(d, 550u, &st) == TD_OK);
    CHECK(st.inflight_state == TD_SLOT_EMPTY);
    CHECK(st.selector_dropped_total == 1u && st.drops_total == 1u);
    CHECK(d_guard_ok() && pools_guard_ok());
}

/* ---------------- stale generation / duplicate / unmatched acks ---------------- */

static void test_ack_classifications(void)
{
    td_t *d;
    td_msg_view_t v;
    td_stats_t st;
    uint8_t in[8];

    pools_new();
    d = d_history_only(128u, 4u);

    fill_pattern(in, 6u, 0x21u);
    CHECK(td_cache_store(d, in, 6u, 100u) == TD_OK);

    /* Nothing submitted yet: any PUBACK is a counted no-inflight. */
    CHECK(td_puback(d, 1u, 5u, false) == TD_ACK_NO_INFLIGHT);
    CHECK(td_puback(d, 1u, 5u, true) == TD_ACK_NO_INFLIGHT);
    CHECK(td_puback(d, 1u, 0u, false) == TD_ERR_ARGS); /* zero packet id */
    CHECK(td_select(d, 150u, &v) == TD_OK);
    CHECK(td_puback(d, 1u, 5u, false) == TD_ACK_NO_INFLIGHT); /* only selected */
    CHECK(td_submit_send(d, 0u, 1u, 160u) == TD_ERR_ARGS); /* zero pid */

    /* Submit on generation 5, disconnect, re-send on generation 6 with
     * the SAME packet-id value 30 (packet-id reuse). */
    CHECK(td_submit_send(d, 30u, 5u, 170u) == TD_OK);
    CHECK(td_on_disconnect(d, 5u) == TD_DISCONNECT_RETAINED);
    CHECK(td_select(d, 180u, &v) == TD_OK);
    CHECK(v.attempt == 2u);
    CHECK(td_submit_send(d, 30u, 6u, 190u) == TD_OK);

    /* The old generation's PUBACK with the same pid must NOT confirm. */
    CHECK(td_puback(d, 5u, 30u, false) == TD_ACK_STALE);
    CHECK(td_stats(d, 200u, &st) == TD_OK);
    CHECK(st.inflight_state == TD_SLOT_SUBMITTED);
    CHECK(st.inflight_generation == 6u);
    CHECK(st.cache_depth == 1u); /* still retained */

    /* The current generation's PUBACK with the same pid confirms. */
    CHECK(td_puback(d, 6u, 30u, false) == TD_ACK_CONFIRMED);
    CHECK(td_stats(d, 210u, &st) == TD_OK);
    CHECK(st.cache_depth == 0u && st.acks_confirmed == 1u);
    CHECK(st.acks_stale == 1u && st.acks_no_inflight == 3u);
    CHECK(st.rejected_invalid == 2u); /* zero pid probes */

    /* Duplicate (late) PUBACK after confirmation: counted no-op. */
    CHECK(td_puback(d, 6u, 30u, false) == TD_ACK_NO_INFLIGHT);
    CHECK(td_puback(d, 6u, 30u, true) == TD_ACK_NO_INFLIGHT);

    /* Unmatched pid while another owner is submitted. */
    fill_pattern(in, 6u, 0x22u);
    CHECK(td_cache_store(d, in, 6u, 300u) == TD_OK);
    CHECK(td_select(d, 310u, &v) == TD_OK);
    CHECK(td_submit_send(d, 61u, 7u, 320u) == TD_OK);
    CHECK(td_puback(d, 7u, 62u, false) == TD_ACK_UNMATCHED);
    CHECK(td_puback(d, 7u, 61u, false) == TD_ACK_CONFIRMED);

    /* Late ack after a timeout demotion: no-inflight (re-send follows). */
    fill_pattern(in, 6u, 0x23u);
    CHECK(td_cache_store(d, in, 6u, 400u) == TD_OK);
    CHECK(td_select(d, 410u, &v) == TD_OK);
    CHECK(td_submit_send(d, 63u, 7u, 420u) == TD_OK);
    CHECK(td_inflight_timeout(d) == TD_TIMEOUT_RETAINED);
    CHECK(td_puback(d, 7u, 63u, false) == TD_ACK_NO_INFLIGHT);
    CHECK(td_select(d, 430u, &v) == TD_OK);
    CHECK(v.attempt == 2u);
    CHECK(td_submit_send(d, 64u, 7u, 440u) == TD_OK);
    CHECK(td_puback(d, 7u, 64u, false) == TD_ACK_CONFIRMED);

    CHECK(td_stats(d, 500u, &st) == TD_OK);
    CHECK(st.acks_no_inflight == 6u && st.acks_unmatched == 1u);
    CHECK(st.acks_confirmed == 3u && st.timeouts_retained == 1u);
    CHECK(d_guard_ok() && pools_guard_ok());
}

/* ---------------- negative PUBACK ---------------- */

static void test_negative_ack(void)
{
    td_t *d;
    td_msg_view_t v;
    td_stats_t st;
    uint8_t in[8];
    uint8_t first[6];

    pools_new();
    d = d_history_only(64u, 2u);

    fill_pattern(in, 6u, 0x44u);
    CHECK(td_cache_store(d, in, 6u, 100u) == TD_OK);
    CHECK(td_select(d, 110u, &v) == TD_OK);
    memcpy(first, v.bytes, 6u);
    CHECK(td_submit_send(d, 11u, 2u, 120u) == TD_OK);

    /* Negative reason code: retained, not confirmed, not dropped. */
    CHECK(td_puback(d, 2u, 11u, true) == TD_ACK_NEGATIVE);
    CHECK(td_stats(d, 130u, &st) == TD_OK);
    CHECK(st.inflight_state == TD_SLOT_SELECTED);
    CHECK(st.inflight_kind == TD_KIND_HISTORY);
    CHECK(st.cache_depth == 1u && st.acks_negative == 1u);
    CHECK(st.acks_confirmed == 0u);

    /* Retry offers the same bytes; the positive PUBACK then confirms. */
    CHECK(td_select(d, 140u, &v) == TD_OK);
    CHECK(v.attempt == 2u && v.len == 6u);
    CHECK_BYTES_EQ(v.bytes, first, 6u);
    CHECK(td_submit_send(d, 12u, 2u, 150u) == TD_OK);
    CHECK(td_puback(d, 2u, 12u, false) == TD_ACK_CONFIRMED);
    CHECK(td_stats(d, 160u, &st) == TD_OK);
    CHECK(st.cache_depth == 0u && st.acks_confirmed == 1u);
    CHECK(st.reselects_total == 1u);
    CHECK(d_guard_ok() && pools_guard_ok());
}

/* ---------------- priority via the REAL tx_queue ---------------- */

static td_sel_result_t txq_pop(void *user, uint8_t *out, size_t cap,
                               size_t *out_len, uint8_t *out_class)
{
    tx_queue_prio_t prio = TX_QUEUE_PRIO_LIVE;
    tx_queue_status_t st = tx_queue_dequeue((tx_queue_t *)user, out, cap,
                                            out_len, NULL, &prio);
    if (st == TX_QUEUE_OK) {
        *out_class = (uint8_t)prio;
        return TD_SEL_POPPED;
    }
    if (st == TX_QUEUE_ERR_EMPTY) {
        return TD_SEL_EMPTY;
    }
    return TD_SEL_ERROR; /* ERR_SHORT_BUF: the record stays queued */
}

static void test_priority_tx_queue(void)
{
    td_t *d = d_new();
    td_init_t cfg;
    tx_queue_t tq;
    static uint8_t tq_pool[2048];
    static uint8_t big[600];
    td_msg_view_t v;
    td_stats_t st;
    tx_queue_stats_t tst;
    uint8_t in[128];
    uint8_t out[128];
    size_t olen;
    uint64_t ot;

    pools_new();
    memset(&tq, 0, sizeof(tq));
    memset(&cfg, 0, sizeof(cfg));
    cfg.cache_pool = C.pool;
    cfg.cache_pool_size = 128u;
    cfg.entry_cap = 4u;
    cfg.live_pool = L.pool;
    cfg.live_pool_size = LIVE_POOL_MAX;
    cfg.selector.pop = txq_pop;
    cfg.selector.user = &tq;
    CHECK(td_init(d, &cfg) == TD_OK);
    CHECK(tx_queue_init(&tq, tq_pool, sizeof(tq_pool), 16u) == TX_QUEUE_OK);

    /* control jumps ahead of live; history waits behind both. */
    fill_pattern(in, 4u, 0x81u);
    CHECK(tx_queue_enqueue(&tq, TX_QUEUE_PRIO_LIVE, in, 4u, 10u) == TX_QUEUE_OK);
    fill_pattern(in, 3u, 0x82u);
    CHECK(tx_queue_enqueue(&tq, TX_QUEUE_PRIO_CONTROL, in, 3u, 11u) == TX_QUEUE_OK);
    fill_pattern(in, 5u, 0x83u);
    CHECK(tx_queue_enqueue(&tq, TX_QUEUE_PRIO_LIVE, in, 5u, 12u) == TX_QUEUE_OK);
    fill_pattern(in, 6u, 0x84u);
    CHECK(td_cache_store(d, in, 6u, 20u) == TD_OK);

    /* A control record in the independent safety slot must be invisible
     * to the selector trampoline and survive the whole delivery cycle. */
    fill_pattern(in, 8u, 0x5Au);
    CHECK(tx_queue_safety_enqueue(&tq, in, 8u, 13u) == TX_QUEUE_OK);

    CHECK(td_select(d, 100u, &v) == TD_OK);
    CHECK(v.kind == TD_KIND_REALTIME && v.class_tag == TD_CLASS_CONTROL);
    CHECK(v.len == 3u && pattern_ok(v.bytes, 3u, 0x82u));

    /* While submitted, nothing else may be selected. */
    CHECK(td_submit_send(d, 1u, 1u, 110u) == TD_OK);
    CHECK(td_select(d, 120u, &v) == TD_ERR_INFLIGHT_BUSY);
    CHECK(td_puback(d, 1u, 1u, false) == TD_ACK_CONFIRMED);

    CHECK(td_select(d, 130u, &v) == TD_OK);
    CHECK(v.class_tag == TD_CLASS_LIVE && v.len == 4u);
    CHECK(pattern_ok(v.bytes, 4u, 0x81u));
    CHECK(td_submit_send(d, 2u, 1u, 140u) == TD_OK);
    CHECK(td_puback(d, 1u, 2u, false) == TD_ACK_CONFIRMED);

    CHECK(td_select(d, 150u, &v) == TD_OK);
    CHECK(v.class_tag == TD_CLASS_LIVE && v.len == 5u);
    CHECK(pattern_ok(v.bytes, 5u, 0x83u));
    CHECK(td_submit_send(d, 3u, 1u, 160u) == TD_OK);
    CHECK(td_puback(d, 1u, 3u, false) == TD_ACK_CONFIRMED);

    /* Only now does history get its turn. */
    CHECK(td_select(d, 170u, &v) == TD_OK);
    CHECK(v.kind == TD_KIND_HISTORY && v.class_tag == TD_CLASS_REPLAY);
    CHECK(v.len == 6u && pattern_ok(v.bytes, 6u, 0x84u));
    CHECK(td_submit_send(d, 4u, 1u, 180u) == TD_OK);
    CHECK(td_puback(d, 1u, 4u, false) == TD_ACK_CONFIRMED);

    CHECK(td_select(d, 190u, &v) == TD_ERR_EMPTY); /* both lanes drained */

    /* The safety slot was never consumed by the delivery lane. */
    CHECK(tx_queue_safety_dequeue(&tq, out, sizeof(out), &olen, &ot) ==
          TX_QUEUE_OK);
    CHECK(olen == 8u && ot == 13u && pattern_ok(out, olen, 0x5Au));
    CHECK(tx_queue_stats(&tq, 200u, &tst) == TX_QUEUE_OK);
    CHECK(tst.depth == 0u);

    /* A realtime record larger than the retention pool is refused with
     * the source untouched (tx_queue short-buffer semantics). */
    fill_pattern(big, sizeof(big), 0x99u);
    CHECK(tx_queue_enqueue(&tq, TX_QUEUE_PRIO_CONTROL, big, sizeof(big),
                           300u) == TX_QUEUE_OK);
    CHECK(td_select(d, 310u, &v) == TD_ERR_INFLIGHT_OVERSIZE);
    CHECK(tx_queue_stats(&tq, 320u, &tst) == TX_QUEUE_OK);
    CHECK(tst.depth == 1u); /* still queued, not consumed */
    CHECK(td_stats(d, 330u, &st) == TD_OK);
    CHECK(st.inflight_oversize == 1u && st.inflight_state == TD_SLOT_EMPTY);
    CHECK(d_guard_ok() && pools_guard_ok());
}

/* -------- retry preemption: pending control/live win after resolution --------
 *
 * Spec: after ANY in-flight resolution (timeout / disconnect / negative
 * PUBACK), new realtime/control traffic takes priority over the retained
 * history retry (§9.3 让位于实时队列). The preempted retry is deferred:
 * its cache entry stays stored, eviction-protected, with the original
 * bytes, hand-off time and retry-attempt diagnostics; the re-selection
 * consumes a NEW budget unit (the preempted one is not refunded). FRESH
 * history selections and retained REALTIME owners are NOT preempted.
 */
static void test_preempt_after_resolution(void)
{
    td_t *d = d_new();
    td_init_t cfg;
    tx_queue_t tq;
    static uint8_t tq_pool[2048];
    static uint8_t big[600];
    td_msg_view_t v;
    td_stats_t st;
    uint8_t in[16];
    uint8_t first[6];
    uint64_t hid;
    size_t olen;
    tx_queue_prio_t oprio;

    pools_new();
    memset(&tq, 0, sizeof(tq));
    memset(&cfg, 0, sizeof(cfg));
    cfg.cache_pool = C.pool;
    cfg.cache_pool_size = 64u;
    cfg.entry_cap = 4u;
    cfg.live_pool = L.pool;
    cfg.live_pool_size = LIVE_POOL_MAX;
    cfg.selector.pop = txq_pop;
    cfg.selector.user = &tq;
    CHECK(td_init(d, &cfg) == TD_OK);
    CHECK(tx_queue_init(&tq, tq_pool, sizeof(tq_pool), 16u) == TX_QUEUE_OK);

    /* --- timeout resolution: pending control and live preempt the retry --- */
    fill_pattern(in, 6u, 0xA1u);
    CHECK(td_cache_store(d, in, 6u, 100u) == TD_OK);
    CHECK(td_select(d, 200u, &v) == TD_OK); /* selector idle: history first */
    CHECK(v.kind == TD_KIND_HISTORY && v.attempt == 1u);
    memcpy(first, v.bytes, 6u);
    hid = v.id;
    CHECK(td_submit_send(d, 21u, 1u, 250u) == TD_OK);

    fill_pattern(in, 2u, 0xB1u);
    CHECK(tx_queue_enqueue(&tq, TX_QUEUE_PRIO_CONTROL, in, 2u, 260u) == TX_QUEUE_OK);
    fill_pattern(in, 3u, 0xB2u);
    CHECK(tx_queue_enqueue(&tq, TX_QUEUE_PRIO_LIVE, in, 3u, 261u) == TX_QUEUE_OK);

    CHECK(td_inflight_timeout(d) == TD_TIMEOUT_RETAINED);
    CHECK(td_select(d, 270u, &v) == TD_OK); /* CONTROL preempts the retry */
    CHECK(v.kind == TD_KIND_REALTIME && v.class_tag == TD_CLASS_CONTROL);
    CHECK(v.len == 2u && pattern_ok(v.bytes, 2u, 0xB1u));

    CHECK(td_stats(d, 280u, &st) == TD_OK);
    CHECK(st.history_deferred == true && st.history_deferred_attempt == 2u);
    CHECK(st.preempted_history_total == 1u);
    CHECK(st.cache_depth == 1u && st.cache_bytes == 6u);
    CHECK(st.inflight_state == TD_SLOT_SELECTED);
    CHECK(st.inflight_kind == TD_KIND_REALTIME);

    CHECK(td_submit_send(d, 31u, 1u, 290u) == TD_OK);
    CHECK(td_puback(d, 1u, 31u, false) == TD_ACK_CONFIRMED);
    CHECK(td_select(d, 300u, &v) == TD_OK); /* LIVE before the retry */
    CHECK(v.kind == TD_KIND_REALTIME && v.class_tag == TD_CLASS_LIVE);
    CHECK(v.len == 3u && pattern_ok(v.bytes, 3u, 0xB2u));
    CHECK(td_submit_send(d, 32u, 1u, 310u) == TD_OK);
    CHECK(td_puback(d, 1u, 32u, false) == TD_ACK_CONFIRMED);

    /* selector idle again: the deferred retry returns with the SAME
     * bytes, identity and attempt; the re-selection costs one NEW
     * budget unit (the preempted one is not refunded). */
    CHECK(td_select(d, 320u, &v) == TD_OK);
    CHECK(v.kind == TD_KIND_HISTORY && v.id == hid && v.attempt == 2u);
    CHECK(v.len == 6u);
    CHECK_BYTES_EQ(v.bytes, first, 6u);
    CHECK(td_stats(d, 330u, &st) == TD_OK);
    CHECK(st.history_deferred == false);
    CHECK(st.replay_budget_left == TD_REPLAY_BATCH_MAX - 2u);
    CHECK(st.reselects_total == 1u);
    CHECK(td_submit_send(d, 22u, 1u, 340u) == TD_OK);
    CHECK(td_puback(d, 1u, 22u, false) == TD_ACK_CONFIRMED);
    CHECK(td_stats(d, 350u, &st) == TD_OK);
    CHECK(st.cache_depth == 0u && st.history_confirmed_total == 1u);
    CHECK(st.selector_confirmed_total == 2u);
    CHECK(st.timeouts_retained == 1u);

    /* --- negative PUBACK resolution also yields to pending control --- */
    CHECK(td_replay_round_open(d) == TD_OK);
    fill_pattern(in, 6u, 0xA3u);
    CHECK(td_cache_store(d, in, 6u, 400u) == TD_OK);
    CHECK(td_select(d, 410u, &v) == TD_OK);
    CHECK(td_submit_send(d, 41u, 1u, 420u) == TD_OK);
    CHECK(td_puback(d, 1u, 41u, true) == TD_ACK_NEGATIVE);
    fill_pattern(in, 2u, 0xB4u);
    CHECK(tx_queue_enqueue(&tq, TX_QUEUE_PRIO_CONTROL, in, 2u, 430u) == TX_QUEUE_OK);
    CHECK(td_select(d, 440u, &v) == TD_OK);
    CHECK(v.kind == TD_KIND_REALTIME && v.class_tag == TD_CLASS_CONTROL);
    CHECK(pattern_ok(v.bytes, 2u, 0xB4u));
    CHECK(td_submit_send(d, 42u, 1u, 450u) == TD_OK);
    CHECK(td_puback(d, 1u, 42u, false) == TD_ACK_CONFIRMED);
    CHECK(td_select(d, 460u, &v) == TD_OK); /* the retry returns */
    CHECK(v.kind == TD_KIND_HISTORY && v.attempt == 2u);
    CHECK(pattern_ok(v.bytes, 6u, 0xA3u));
    CHECK(td_submit_send(d, 43u, 1u, 470u) == TD_OK);
    CHECK(td_puback(d, 1u, 43u, false) == TD_ACK_CONFIRMED);

    /* --- disconnect resolution also yields to pending live --- */
    CHECK(td_replay_round_open(d) == TD_OK);
    fill_pattern(in, 6u, 0xA5u);
    CHECK(td_cache_store(d, in, 6u, 500u) == TD_OK);
    CHECK(td_select(d, 510u, &v) == TD_OK);
    CHECK(td_submit_send(d, 51u, 2u, 520u) == TD_OK);
    CHECK(td_on_disconnect(d, 2u) == TD_DISCONNECT_RETAINED);
    fill_pattern(in, 3u, 0xB6u);
    CHECK(tx_queue_enqueue(&tq, TX_QUEUE_PRIO_LIVE, in, 3u, 530u) == TX_QUEUE_OK);
    CHECK(td_select(d, 540u, &v) == TD_OK);
    CHECK(v.kind == TD_KIND_REALTIME && v.class_tag == TD_CLASS_LIVE);
    CHECK(pattern_ok(v.bytes, 3u, 0xB6u));
    CHECK(td_submit_send(d, 52u, 3u, 550u) == TD_OK);
    CHECK(td_puback(d, 3u, 52u, false) == TD_ACK_CONFIRMED);
    CHECK(td_select(d, 560u, &v) == TD_OK); /* retry on the new generation */
    CHECK(v.kind == TD_KIND_HISTORY && v.attempt == 2u);
    CHECK(pattern_ok(v.bytes, 6u, 0xA5u));
    CHECK(td_submit_send(d, 53u, 3u, 570u) == TD_OK);
    CHECK(td_puback(d, 3u, 53u, false) == TD_ACK_CONFIRMED);
    CHECK(td_stats(d, 580u, &st) == TD_OK);
    CHECK(st.preempted_history_total == 3u);
    CHECK(st.cache_depth == 0u);

    /* --- a FRESH history selection is NOT preempted --- */
    fill_pattern(in, 6u, 0xA7u);
    CHECK(td_cache_store(d, in, 6u, 600u) == TD_OK);
    CHECK(td_select(d, 610u, &v) == TD_OK); /* fresh history pin */
    fill_pattern(in, 2u, 0xB8u);
    CHECK(tx_queue_enqueue(&tq, TX_QUEUE_PRIO_CONTROL, in, 2u, 620u) == TX_QUEUE_OK);
    CHECK(td_select(d, 630u, &v) == TD_OK); /* idempotent re-offer */
    CHECK(v.kind == TD_KIND_HISTORY && v.attempt == 1u);
    CHECK(pattern_ok(v.bytes, 6u, 0xA7u));
    CHECK(td_submit_send(d, 61u, 4u, 640u) == TD_OK);
    CHECK(td_puback(d, 4u, 61u, false) == TD_ACK_CONFIRMED);
    CHECK(td_select(d, 650u, &v) == TD_OK); /* and only then the control */
    CHECK(v.class_tag == TD_CLASS_CONTROL);
    CHECK(pattern_ok(v.bytes, 2u, 0xB8u));
    CHECK(td_submit_send(d, 62u, 4u, 660u) == TD_OK);
    CHECK(td_puback(d, 4u, 62u, false) == TD_ACK_CONFIRMED);
    CHECK(td_stats(d, 670u, &st) == TD_OK);
    CHECK(st.preempted_history_total == 3u); /* unchanged: fresh never yields */

    /* --- a retained REALTIME retry is NOT preempted --- */
    fill_pattern(in, 4u, 0xB9u);
    CHECK(tx_queue_enqueue(&tq, TX_QUEUE_PRIO_LIVE, in, 4u, 680u) == TX_QUEUE_OK);
    CHECK(td_select(d, 690u, &v) == TD_OK);
    CHECK(v.kind == TD_KIND_REALTIME);
    memcpy(first, v.bytes, 4u);
    CHECK(td_submit_send(d, 71u, 4u, 700u) == TD_OK);
    CHECK(td_on_disconnect(d, 4u) == TD_DISCONNECT_RETAINED);
    fill_pattern(in, 2u, 0xBAu);
    CHECK(tx_queue_enqueue(&tq, TX_QUEUE_PRIO_CONTROL, in, 2u, 710u) == TX_QUEUE_OK);
    CHECK(td_select(d, 720u, &v) == TD_OK); /* realtime stays owned */
    CHECK(v.kind == TD_KIND_REALTIME && v.attempt == 2u && v.len == 4u);
    CHECK_BYTES_EQ(v.bytes, first, 4u);
    CHECK(td_submit_send(d, 72u, 5u, 730u) == TD_OK);
    CHECK(td_puback(d, 5u, 72u, false) == TD_ACK_CONFIRMED);
    CHECK(td_select(d, 740u, &v) == TD_OK); /* the queued control now */
    CHECK(v.class_tag == TD_CLASS_CONTROL);
    CHECK(pattern_ok(v.bytes, 2u, 0xBAu));
    CHECK(td_submit_send(d, 73u, 5u, 750u) == TD_OK);
    CHECK(td_puback(d, 5u, 73u, false) == TD_ACK_CONFIRMED);

    /* --- a deferred retry is eviction-protected (tight cache) --- */
    cfg.cache_pool_size = 12u;
    CHECK(td_init(d, &cfg) == TD_OK); /* fresh round budget of four */
    fill_pattern(in, 6u, 0xACu);
    CHECK(td_cache_store(d, in, 6u, 100u) == TD_OK);
    fill_pattern(in, 4u, 0xADu);
    CHECK(td_cache_store(d, in, 4u, 110u) == TD_OK); /* 10 of 12 bytes */
    CHECK(td_select(d, 200u, &v) == TD_OK); /* pins the 6-byte head */
    CHECK(td_submit_send(d, 21u, 1u, 250u) == TD_OK);
    CHECK(td_inflight_timeout(d) == TD_TIMEOUT_RETAINED);
    fill_pattern(in, 2u, 0xBEu);
    CHECK(tx_queue_enqueue(&tq, TX_QUEUE_PRIO_CONTROL, in, 2u, 760u) == TX_QUEUE_OK);
    CHECK(td_select(d, 270u, &v) == TD_OK); /* preempts -> deferred */
    CHECK(v.class_tag == TD_CLASS_CONTROL);
    CHECK(td_submit_send(d, 22u, 1u, 280u) == TD_OK);
    CHECK(td_puback(d, 1u, 22u, false) == TD_ACK_CONFIRMED);
    CHECK(td_stats(d, 290u, &st) == TD_OK);
    CHECK(st.history_deferred == true && st.cache_depth == 2u);
    /* a 9-byte record cannot fit without evicting the deferred 6-byte
     * entry (2 free + 4 evictable < 9): explicit protected refusal */
    fill_pattern(in, 9u, 0xAEu);
    cache_snapshot();
    CHECK(td_cache_store(d, in, 9u, 300u) == TD_ERR_CACHE_PROTECTED);
    CHECK(cache_unchanged());
    /* confirming the retry frees it and the store succeeds */
    CHECK(td_select(d, 310u, &v) == TD_OK);
    CHECK(v.kind == TD_KIND_HISTORY && v.attempt == 2u);
    CHECK(pattern_ok(v.bytes, 6u, 0xACu));
    CHECK(td_submit_send(d, 23u, 1u, 320u) == TD_OK);
    CHECK(td_puback(d, 1u, 23u, false) == TD_ACK_CONFIRMED);
    CHECK(td_cache_store(d, in, 9u, 330u) == TD_OK); /* evicts 0xAD, fits */
    CHECK(td_stats(d, 340u, &st) == TD_OK);
    CHECK(st.cache_depth == 1u && st.cache_bytes == 9u);
    CHECK(st.evicted_oldest_total == 1u);

    /* --- an oversized selector record keeps the retry owned --- */
    cfg.cache_pool_size = 64u;
    CHECK(td_init(d, &cfg) == TD_OK);
    fill_pattern(in, 6u, 0xAFu);
    CHECK(td_cache_store(d, in, 6u, 400u) == TD_OK);
    CHECK(td_select(d, 410u, &v) == TD_OK);
    CHECK(td_submit_send(d, 91u, 1u, 420u) == TD_OK);
    CHECK(td_inflight_timeout(d) == TD_TIMEOUT_RETAINED);
    fill_pattern(big, sizeof(big), 0x9Eu);
    CHECK(tx_queue_enqueue(&tq, TX_QUEUE_PRIO_CONTROL, big, sizeof(big),
                           770u) == TX_QUEUE_OK);
    CHECK(td_select(d, 440u, &v) == TD_ERR_INFLIGHT_OVERSIZE);
    CHECK(td_stats(d, 450u, &st) == TD_OK);
    CHECK(st.inflight_state == TD_SLOT_SELECTED);
    CHECK(st.inflight_kind == TD_KIND_HISTORY && st.inflight_attempt == 2u);
    CHECK(st.history_deferred == false); /* consult failed: not deferred */
    CHECK(st.inflight_oversize == 1u);
    /* the wiring drains the oversized record from its own side */
    CHECK(tx_queue_dequeue(&tq, big, sizeof(big), &olen, NULL, &oprio) ==
          TX_QUEUE_OK);
    CHECK(olen == sizeof(big) && oprio == TX_QUEUE_PRIO_CONTROL);
    CHECK(td_select(d, 460u, &v) == TD_OK); /* the retry is re-offered */
    CHECK(v.kind == TD_KIND_HISTORY && v.attempt == 2u);
    CHECK(pattern_ok(v.bytes, 6u, 0xAFu));
    CHECK(td_submit_send(d, 92u, 1u, 470u) == TD_OK);
    CHECK(td_puback(d, 1u, 92u, false) == TD_ACK_CONFIRMED);
    CHECK(d_guard_ok() && pools_guard_ok());
}

/* ---------------- four-per-round replay limit ---------------- */

static void test_round_limit(void)
{
    td_t *d;
    td_msg_view_t v;
    td_stats_t st;
    uint8_t in[8];
    unsigned i;

    pools_new();
    d = d_history_only(256u, 16u);

    for (i = 0u; i < 6u; i++) {
        fill_pattern(in, 8u, (uint8_t)(i + 1u));
        CHECK(td_cache_store(d, in, 8u, 1000u + i) == TD_OK);
    }

    /* The init-opened round allows exactly four history selections. */
    for (i = 0u; i < 4u; i++) {
        CHECK(td_select(d, 2000u + i * 100u, &v) == TD_OK);
        CHECK(v.kind == TD_KIND_HISTORY);
        CHECK(pattern_ok(v.bytes, v.len, (uint8_t)(i + 1u)));
        CHECK(td_submit_send(d, (uint16_t)(i + 1u), 1u, 2100u + i * 100u) == TD_OK);
        CHECK(td_puback(d, 1u, (uint16_t)(i + 1u), false) == TD_ACK_CONFIRMED);
    }
    CHECK(td_stats(d, 3000u, &st) == TD_OK);
    CHECK(st.replay_budget_left == 0u && st.cache_depth == 2u);
    CHECK(td_select(d, 3100u, &v) == TD_ERR_ROUND_EXHAUSTED);
    CHECK(td_select(d, 3200u, &v) == TD_ERR_ROUND_EXHAUSTED);
    CHECK(td_stats(d, 3300u, &st) == TD_OK);
    CHECK(st.round_exhausted_hits == 2u && st.cache_depth == 2u);

    /* Opening a round resumes replay with the budget reset to four. */
    CHECK(td_replay_round_open(d) == TD_OK);
    CHECK(td_stats(d, 3400u, &st) == TD_OK);
    CHECK(st.replay_budget_left == TD_REPLAY_BATCH_MAX);
    CHECK(st.replay_rounds_opened == 1u);
    for (i = 0u; i < 2u; i++) {
        CHECK(td_select(d, 3500u + i * 100u, &v) == TD_OK);
        CHECK(pattern_ok(v.bytes, v.len, (uint8_t)(i + 5u)));
        CHECK(td_submit_send(d, (uint16_t)(i + 10u), 1u, 3550u + i * 100u) == TD_OK);
        CHECK(td_puback(d, 1u, (uint16_t)(i + 10u), false) == TD_ACK_CONFIRMED);
    }
    CHECK(td_select(d, 3700u, &v) == TD_ERR_EMPTY); /* drained, not blocked */
    CHECK(td_stats(d, 3800u, &st) == TD_OK);
    CHECK(st.cache_depth == 0u && st.history_selected_total == 6u);
    CHECK(st.round_exhausted_hits == 2u);

    /* Budget counts selections: cancel does not refund it. */
    for (i = 0u; i < 3u; i++) {
        fill_pattern(in, 8u, (uint8_t)(i + 20u));
        CHECK(td_cache_store(d, in, 8u, 4000u + i) == TD_OK);
    }
    CHECK(td_replay_round_open(d) == TD_OK);
    for (i = 0u; i < 4u; i++) {
        CHECK(td_select(d, 4100u + i, &v) == TD_OK);
        CHECK(td_select_cancel(d) == TD_OK); /* back to the cache */
    }
    CHECK(td_stats(d, 4200u, &st) == TD_OK);
    CHECK(st.cache_depth == 3u && st.cancels_total == 4u);
    CHECK(st.replay_budget_left == 0u);
    CHECK(td_select(d, 4300u, &v) == TD_ERR_ROUND_EXHAUSTED);
    CHECK(td_replay_round_open(d) == TD_OK);
    CHECK(td_select(d, 4400u, &v) == TD_OK);
    CHECK(v.id != 0u && v.attempt == 1u); /* re-select of a canceled record */
    CHECK(d_guard_ok() && pools_guard_ok());
}

/* ---------------- cancel / drop / single-flight gate ---------------- */

static void test_cancel_drop_gate(void)
{
    td_t *d;
    td_msg_view_t v;
    td_stats_t st;
    uint8_t in[8];
    uint64_t id1;

    pools_new();
    d = d_history_only(128u, 4u);

    CHECK(td_select_cancel(d) == TD_ERR_NOT_SELECTED); /* nothing held */
    CHECK(td_inflight_drop(d) == TD_ERR_NOT_SELECTED);
    CHECK(td_inflight_timeout(d) == TD_ERR_NOT_SUBMITTED);

    fill_pattern(in, 6u, 0x31u);
    CHECK(td_cache_store(d, in, 6u, 100u) == TD_OK);
    fill_pattern(in, 6u, 0x32u);
    CHECK(td_cache_store(d, in, 6u, 110u) == TD_OK);
    CHECK(td_select(d, 200u, &v) == TD_OK);
    id1 = v.id;

    /* A fresh SELECTED owner is re-offered idempotently (never lost). */
    CHECK(td_select(d, 210u, &v) == TD_OK);
    CHECK(v.id == id1 && v.attempt == 1u);
    CHECK(td_stats(d, 220u, &st) == TD_OK);
    CHECK(st.selects_total == 2u && st.reselects_total == 0u);
    CHECK(st.replay_budget_left == TD_REPLAY_BATCH_MAX - 1u); /* one used */
    CHECK(td_inflight_timeout(d) == TD_ERR_NOT_SUBMITTED); /* not submitted */

    /* Cancel returns the record to the cache, still the oldest. */
    CHECK(td_select_cancel(d) == TD_OK);
    CHECK(td_stats(d, 230u, &st) == TD_OK);
    CHECK(st.inflight_state == TD_SLOT_EMPTY && st.cache_depth == 2u);
    CHECK(st.cancels_total == 1u);
    CHECK(td_select(d, 240u, &v) == TD_OK);
    CHECK(v.id == id1 && pattern_ok(v.bytes, 6u, 0x31u));

    /* Cancel is refused once the owner is submitted; the explicit drop
     * is legal even while submitted (wiring gives up the wait). */
    CHECK(td_submit_send(d, 55u, 9u, 270u) == TD_OK);
    CHECK(td_select_cancel(d) == TD_ERR_NOT_SELECTED);
    CHECK(td_inflight_drop(d) == TD_OK);
    CHECK(td_puback(d, 9u, 55u, false) == TD_ACK_NO_INFLIGHT);
    CHECK(td_stats(d, 280u, &st) == TD_OK);
    CHECK(st.cache_depth == 1u && st.drops_total == 1u);
    CHECK(st.history_dropped_total == 1u && st.acks_no_inflight == 1u);
    CHECK(st.oldest_age_ms == 280u - 110u);

    /* The survivor is selectable and drains to empty. */
    CHECK(td_select(d, 290u, &v) == TD_OK);
    CHECK(pattern_ok(v.bytes, 6u, 0x32u));
    CHECK(td_submit_send(d, 56u, 9u, 300u) == TD_OK);
    CHECK(td_puback(d, 9u, 56u, false) == TD_ACK_CONFIRMED);
    CHECK(td_select(d, 310u, &v) == TD_ERR_EMPTY);
    CHECK(td_select_cancel(d) == TD_ERR_NOT_SELECTED);
    CHECK(d_guard_ok() && pools_guard_ok());
}

/* ---------------- time-domain rules ---------------- */

static void test_time_rules(void)
{
    td_t *d;
    td_msg_view_t v;
    td_stats_t st;
    td_stats_t sentinel;
    uint8_t in[8];

    pools_new();
    d = d_history_only(128u, 4u);

    fill_pattern(in, 4u, 1u);
    CHECK(td_cache_store(d, in, 4u, 100u) == TD_OK);
    CHECK(td_cache_store(d, in, 4u, 99u) == TD_ERR_TIME); /* backwards */
    CHECK(td_cache_store(d, in, 4u, 100u) == TD_OK);       /* equal ok */

    CHECK(td_select(d, 150u, &v) == TD_OK);
    CHECK(td_submit_send(d, 1u, 1u, 149u) == TD_ERR_TIME); /* backwards */
    CHECK(td_stats(d, 160u, &st) == TD_OK);
    CHECK(st.inflight_state == TD_SLOT_SELECTED); /* submit refused */
    CHECK(st.rejected_time == 2u); /* store 99 + submit 149 */
    CHECK(td_submit_send(d, 1u, 1u, 150u) == TD_OK); /* equal ok */

    /* Backwards clock is refused before the busy gate; equal clock
     * shows the busy gate while the owner awaits its PUBACK. */
    CHECK(td_select(d, 149u, &v) == TD_ERR_TIME);
    CHECK(td_select(d, 150u, &v) == TD_ERR_INFLIGHT_BUSY);
    CHECK(td_inflight_timeout(d) == TD_TIMEOUT_RETAINED);
    CHECK(td_select(d, 149u, &v) == TD_ERR_TIME);
    CHECK(td_select(d, 160u, &v) == TD_OK);

    /* stats with now older than pending entries: untouched output. */
    memset(&st, OUT_SENTINEL, sizeof(st));
    memset(&sentinel, OUT_SENTINEL, sizeof(sentinel));
    CHECK(td_stats(d, 99u, &st) == TD_ERR_TIME);   /* newest store = 100 */
    CHECK_BYTES_EQ(&st, &sentinel, sizeof(st));
    CHECK(td_stats(d, 159u, &st) == TD_ERR_TIME);  /* pin selected at 160 */
    CHECK_BYTES_EQ(&st, &sentinel, sizeof(st));
    CHECK(td_stats(d, 160u, &st) == TD_OK);
    CHECK(st.cache_depth == 2u && st.inflight_age_ms == 0u);
    CHECK(td_stats(d, 300u, &st) == TD_OK);
    CHECK(st.oldest_age_ms == 200u && st.inflight_age_ms == 140u);
    CHECK(st.rejected_time == 4u); /* store 99, submit 149, selects 149x2 */
    CHECK(d_guard_ok() && pools_guard_ok());
}

/* ---------------- long randomized phases vs reference model ---------------- */

typedef struct {
    size_t len;
    uint8_t seed;
    uint64_t enq;
    uint64_t id;
    bool reserved;
} m_ent_t;

typedef struct {
    m_ent_t ent[TD_MAX_ENTRIES];
    size_t count;
    size_t bytes;
    size_t entry_cap;
    size_t pool_cap;
    uint64_t last_store;
    bool has_store;
    /* mirrored selector source queue */
    struct {
        size_t len;
        uint8_t seed;
    } src[FAKE_SRC_MAX];
    size_t src_head;
    size_t src_count;
    /* pin */
    td_slot_state_t pin_state;
    td_kind_t pin_kind;
    uint8_t pin_class;
    uint32_t pin_attempt;
    size_t pin_len;
    uint8_t pin_seed;
    uint64_t pin_id;
    uint32_t pin_gen;
    uint16_t pin_pid;
    uint64_t pin_select_ms;
    uint64_t pin_submit_ms;
    uint64_t defer_id;      /* preempted history retry (0 = none) */
    uint32_t defer_attempt;
    uint32_t budget;
    uint64_t last_act;
    bool has_act;
    uint64_t next_id;
    /* counters */
    uint64_t stored_total, evicted_total, selects_total, reselects_total;
    uint64_t sel_selected, sel_confirmed, sel_dropped;
    uint64_t hist_selected, hist_confirmed, hist_dropped;
    uint64_t submits_total, acks_confirmed, acks_negative, acks_stale;
    uint64_t acks_unmatched, acks_no_inflight;
    uint64_t disconnects_retained, timeouts_retained, cancels_total;
    uint64_t drops_total, preempt_total, rounds_opened;
    uint32_t rej_invalid, rej_oversize, rej_time, rej_protected;
    uint32_t busy_selects, round_hits, inflight_oversize;
} model_t;

static void model_pin_clear(model_t *m)
{
    m->pin_state = TD_SLOT_EMPTY;
    m->pin_kind = TD_KIND_REALTIME;
    m->pin_class = 0u;
    m->pin_attempt = 0u;
    m->pin_len = 0u;
    m->pin_seed = 0u;
    m->pin_id = 0u;
    m->pin_gen = 0u;
    m->pin_pid = 0u;
    m->pin_select_ms = 0u;
    m->pin_submit_ms = 0u;
}

static void model_reset(model_t *m, size_t entry_cap, size_t pool_cap)
{
    memset(m, 0, sizeof(*m));
    m->entry_cap = entry_cap;
    m->pool_cap = pool_cap;
    m->budget = TD_REPLAY_BATCH_MAX;
    m->next_id = 1u;
}

static td_status_t model_store(model_t *m, size_t len, uint8_t seed,
                               uint64_t t)
{
    if (len == 0u) {
        m->rej_invalid++;
        return TD_ERR_ARGS;
    }
    if (len > TD_ENTRY_MAX_BYTES || len > m->pool_cap) {
        m->rej_oversize++;
        return TD_ERR_OVERSIZE;
    }
    if (m->has_store && t < m->last_store) {
        m->rej_time++;
        return TD_ERR_TIME;
    }
    /* Decide first whether room is possible without reserved entries:
     * a refusal must never evict anything (mirrors the implementation). */
    {
        size_t freeable = m->pool_cap - m->bytes;
        size_t unreserved = 0u;
        size_t pos;
        for (pos = 0u; pos < m->count; pos++) {
            if (!m->ent[pos].reserved) {
                unreserved++;
                freeable += m->ent[pos].len;
            }
        }
        if ((m->count == m->entry_cap && unreserved == 0u) ||
            len > freeable) {
            m->rej_protected++;
            return TD_ERR_CACHE_PROTECTED;
        }
    }
    while (m->count == m->entry_cap || len > m->pool_cap - m->bytes) {
        size_t pos;
        for (pos = 0u; pos < m->count; pos++) {
            if (!m->ent[pos].reserved) {
                break;
            }
        }
        if (pos == m->count) {
            m->rej_protected++;
            return TD_ERR_CACHE_PROTECTED;
        }
        m->bytes -= m->ent[pos].len;
        memmove(&m->ent[pos], &m->ent[pos + 1u],
                (m->count - pos - 1u) * sizeof(m_ent_t));
        m->count--;
        m->evicted_total++;
    }
    m->ent[m->count].len = len;
    m->ent[m->count].seed = seed;
    m->ent[m->count].enq = t;
    m->ent[m->count].id = m->next_id;
    m->ent[m->count].reserved = false;
    m->count++;
    m->bytes += len;
    m->last_store = t;
    m->has_store = true;
    m->stored_total++;
    m->next_id++;
    return TD_OK;
}

static td_status_t model_select(model_t *m, uint64_t t, td_msg_view_t *view)
{
    if (m->has_act && t < m->last_act) {
        m->rej_time++;
        return TD_ERR_TIME;
    }
    if (m->pin_state == TD_SLOT_SUBMITTED) {
        m->busy_selects++;
        return TD_ERR_INFLIGHT_BUSY;
    }
    if (m->pin_state == TD_SLOT_SELECTED) {
        bool demoted_history =
            (m->pin_kind == TD_KIND_HISTORY && m->pin_attempt > 1u);
        if (demoted_history && m->src_count > 0u) {
            /* preemption consult: mirrors try_pin_realtime + deferral */
            size_t head = m->src_head;
            if (m->src[head].len > LIVE_POOL_MAX) {
                m->inflight_oversize++;
                return TD_ERR_INFLIGHT_OVERSIZE; /* retry stays owned */
            }
            m->defer_id = m->pin_id;
            m->defer_attempt = m->pin_attempt;
            m->pin_state = TD_SLOT_SELECTED;
            m->pin_kind = TD_KIND_REALTIME;
            m->pin_class = TD_CLASS_LIVE;
            m->pin_attempt = 1u;
            m->pin_len = m->src[head].len;
            m->pin_seed = m->src[head].seed;
            m->pin_id = m->next_id;
            m->pin_gen = 0u;
            m->pin_pid = 0u;
            m->pin_select_ms = t;
            m->next_id++;
            m->src_head = (m->src_head + 1u) % FAKE_SRC_MAX;
            m->src_count--;
            m->selects_total++;
            m->sel_selected++;
            m->preempt_total++;
            m->last_act = t;
            m->has_act = true;
            if (view != NULL) {
                view->len = m->pin_len;
                view->kind = m->pin_kind;
                view->class_tag = m->pin_class;
                view->attempt = m->pin_attempt;
                view->id = m->pin_id;
            }
            return TD_OK;
        }
        if (m->pin_attempt > 1u) {
            m->reselects_total++;
        }
        m->selects_total++;
        m->pin_select_ms = t;
        m->last_act = t;
        m->has_act = true;
        if (view != NULL) {
            view->len = m->pin_len;
            view->kind = m->pin_kind;
            view->class_tag = m->pin_class;
            view->attempt = m->pin_attempt;
            view->id = m->pin_id;
        }
        return TD_OK;
    }
    if (m->src_count > 0u) {
        size_t head = m->src_head;
        if (m->src[head].len > LIVE_POOL_MAX) {
            m->inflight_oversize++;
            return TD_ERR_INFLIGHT_OVERSIZE;
        }
        m->pin_state = TD_SLOT_SELECTED;
        m->pin_kind = TD_KIND_REALTIME;
        m->pin_class = TD_CLASS_LIVE;
        m->pin_attempt = 1u;
        m->pin_len = m->src[head].len;
        m->pin_seed = m->src[head].seed;
        m->pin_id = m->next_id;
        m->pin_select_ms = t;
        m->next_id++;
        m->src_head = (m->src_head + 1u) % FAKE_SRC_MAX;
        m->src_count--;
        m->selects_total++;
        m->sel_selected++;
        m->last_act = t;
        m->has_act = true;
        if (view != NULL) {
            view->len = m->pin_len;
            view->kind = m->pin_kind;
            view->class_tag = m->pin_class;
            view->attempt = m->pin_attempt;
            view->id = m->pin_id;
        }
        return TD_OK;
    }
    if (m->count == 0u) {
        return TD_ERR_EMPTY;
    }
    if (m->budget == 0u) {
        m->round_hits++;
        return TD_ERR_ROUND_EXHAUSTED;
    }
    m->ent[0].reserved = true;
    m->pin_state = TD_SLOT_SELECTED;
    m->pin_kind = TD_KIND_HISTORY;
    m->pin_class = TD_CLASS_REPLAY;
    if (m->defer_id != 0u && m->ent[0].id == m->defer_id) {
        m->pin_attempt = m->defer_attempt; /* restore retry diagnostics */
        m->defer_id = 0u;
        m->reselects_total++; /* re-offer of an attempt > 1 owner */
    } else {
        m->pin_attempt = 1u;
    }
    m->pin_len = m->ent[0].len;
    m->pin_seed = m->ent[0].seed;
    m->pin_id = m->ent[0].id;
    m->pin_select_ms = t;
    m->budget--;
    m->selects_total++;
    m->hist_selected++;
    m->last_act = t;
    m->has_act = true;
    if (view != NULL) {
        view->len = m->pin_len;
        view->kind = m->pin_kind;
        view->class_tag = m->pin_class;
        view->attempt = m->pin_attempt;
        view->id = m->pin_id;
    }
    return TD_OK;
}

static td_status_t model_submit(model_t *m, uint16_t pid, uint32_t gen,
                                uint64_t t)
{
    if (pid == 0u) {
        m->rej_invalid++;
        return TD_ERR_ARGS;
    }
    if (m->pin_state != TD_SLOT_SELECTED) {
        return TD_ERR_NOT_SELECTED;
    }
    if (m->has_act && t < m->last_act) {
        m->rej_time++;
        return TD_ERR_TIME;
    }
    m->pin_state = TD_SLOT_SUBMITTED;
    m->pin_gen = gen;
    m->pin_pid = pid;
    m->pin_submit_ms = t;
    m->last_act = t;
    m->has_act = true;
    m->submits_total++;
    return TD_OK;
}

static void model_demote(model_t *m)
{
    m->pin_state = TD_SLOT_SELECTED;
    m->pin_attempt++;
    m->pin_gen = 0u;
    m->pin_pid = 0u;
    m->pin_submit_ms = 0u;
}

static td_status_t model_puback(model_t *m, uint32_t gen, uint16_t pid,
                                bool neg)
{
    if (pid == 0u) {
        m->rej_invalid++;
        return TD_ERR_ARGS;
    }
    if (m->pin_state != TD_SLOT_SUBMITTED) {
        m->acks_no_inflight++;
        return TD_ACK_NO_INFLIGHT;
    }
    if (gen != m->pin_gen) {
        m->acks_stale++;
        return TD_ACK_STALE;
    }
    if (pid != m->pin_pid) {
        m->acks_unmatched++;
        return TD_ACK_UNMATCHED;
    }
    if (neg) {
        model_demote(m);
        m->acks_negative++;
        return TD_ACK_NEGATIVE;
    }
    if (m->pin_kind == TD_KIND_HISTORY) {
        size_t pos;
        for (pos = 0u; pos < m->count; pos++) {
            if (m->ent[pos].id == m->pin_id) {
                break;
            }
        }
        if (pos < m->count) {
            m->bytes -= m->ent[pos].len;
            memmove(&m->ent[pos], &m->ent[pos + 1u],
                    (m->count - pos - 1u) * sizeof(m_ent_t));
            m->count--;
        }
        m->hist_confirmed++;
    } else {
        m->sel_confirmed++;
    }
    model_pin_clear(m);
    m->acks_confirmed++;
    return TD_ACK_CONFIRMED;
}

static td_status_t model_disconnect(model_t *m, uint32_t gen)
{
    if (m->pin_state == TD_SLOT_SUBMITTED && gen == m->pin_gen) {
        model_demote(m);
        m->disconnects_retained++;
        return TD_DISCONNECT_RETAINED;
    }
    return TD_DISCONNECT_NOOP;
}

static td_status_t model_timeout(model_t *m)
{
    if (m->pin_state != TD_SLOT_SUBMITTED) {
        return TD_ERR_NOT_SUBMITTED;
    }
    model_demote(m);
    m->timeouts_retained++;
    return TD_TIMEOUT_RETAINED;
}

static td_status_t model_cancel(model_t *m)
{
    if (m->pin_state != TD_SLOT_SELECTED) {
        return TD_ERR_NOT_SELECTED;
    }
    if (m->pin_kind == TD_KIND_REALTIME) {
        m->rej_invalid++;
        return TD_ERR_ARGS;
    }
    {
        size_t pos;
        for (pos = 0u; pos < m->count; pos++) {
            if (m->ent[pos].id == m->pin_id) {
                m->ent[pos].reserved = false;
                break;
            }
        }
    }
    model_pin_clear(m);
    m->cancels_total++;
    return TD_OK;
}

static td_status_t model_drop(model_t *m)
{
    if (m->pin_state == TD_SLOT_EMPTY) {
        return TD_ERR_NOT_SELECTED;
    }
    if (m->pin_kind == TD_KIND_HISTORY) {
        size_t pos;
        for (pos = 0u; pos < m->count; pos++) {
            if (m->ent[pos].id == m->pin_id) {
                break;
            }
        }
        if (pos < m->count) {
            m->bytes -= m->ent[pos].len;
            memmove(&m->ent[pos], &m->ent[pos + 1u],
                    (m->count - pos - 1u) * sizeof(m_ent_t));
            m->count--;
        }
        m->hist_dropped++;
    } else {
        m->sel_dropped++;
    }
    m->drops_total++;
    model_pin_clear(m);
    return TD_OK;
}

static void compare_stats(const td_t *d, const model_t *m, uint64_t now)
{
    td_stats_t st;
    CHECK(td_stats(d, now, &st) == TD_OK);
    CHECK(st.cache_depth == m->count);
    CHECK(st.cache_bytes == m->bytes);
    CHECK(st.cache_entry_cap == m->entry_cap);
    CHECK(st.cache_byte_cap == m->pool_cap);
    CHECK(st.oldest_age_ms == (m->count > 0u ? now - m->ent[0].enq : 0u));
    CHECK(st.stored_total == m->stored_total);
    CHECK(st.evicted_oldest_total == m->evicted_total);
    CHECK(st.rejected_invalid == m->rej_invalid);
    CHECK(st.rejected_oversize == m->rej_oversize);
    CHECK(st.rejected_time == m->rej_time);
    CHECK(st.rejected_protected == m->rej_protected);
    CHECK(st.replay_budget_left == m->budget);
    CHECK(st.replay_rounds_opened == m->rounds_opened);
    CHECK(st.inflight_state == m->pin_state);
    CHECK(st.inflight_kind == m->pin_kind);
    CHECK(st.inflight_class == m->pin_class);
    CHECK(st.inflight_attempt == m->pin_attempt);
    CHECK(st.inflight_id == m->pin_id);
    CHECK(st.inflight_generation == m->pin_gen);
    CHECK(st.inflight_packet_id == m->pin_pid);
    CHECK(st.inflight_age_ms ==
          (m->pin_state != TD_SLOT_EMPTY ? now - m->pin_select_ms : 0u));
    CHECK(st.inflight_submit_age_ms ==
          (m->pin_state == TD_SLOT_SUBMITTED ? now - m->pin_submit_ms : 0u));
    CHECK(st.history_deferred == (m->defer_id != 0u));
    CHECK(st.history_deferred_attempt ==
          (m->defer_id != 0u ? m->defer_attempt : 0u));
    CHECK(st.preempted_history_total == m->preempt_total);
    CHECK(st.selects_total == m->selects_total);
    CHECK(st.reselects_total == m->reselects_total);
    CHECK(st.selector_selected_total == m->sel_selected);
    CHECK(st.selector_confirmed_total == m->sel_confirmed);
    CHECK(st.selector_dropped_total == m->sel_dropped);
    CHECK(st.history_selected_total == m->hist_selected);
    CHECK(st.history_confirmed_total == m->hist_confirmed);
    CHECK(st.history_dropped_total == m->hist_dropped);
    CHECK(st.submits_total == m->submits_total);
    CHECK(st.acks_confirmed == m->acks_confirmed);
    CHECK(st.acks_negative == m->acks_negative);
    CHECK(st.acks_stale == m->acks_stale);
    CHECK(st.acks_unmatched == m->acks_unmatched);
    CHECK(st.acks_no_inflight == m->acks_no_inflight);
    CHECK(st.disconnects_retained == m->disconnects_retained);
    CHECK(st.timeouts_retained == m->timeouts_retained);
    CHECK(st.cancels_total == m->cancels_total);
    CHECK(st.drops_total == m->drops_total);
    CHECK(st.busy_selects == m->busy_selects);
    CHECK(st.round_exhausted_hits == m->round_hits);
    CHECK(st.inflight_oversize == m->inflight_oversize);
}

/* The cache pool must always equal the model payloads concatenated. */
static void check_cache_image(const model_t *m)
{
    static uint8_t image[CACHE_POOL_MAX];
    size_t off = 0u;
    size_t i;
    for (i = 0u; i < m->count; i++) {
        fill_pattern(image + off, m->ent[i].len, m->ent[i].seed);
        off += m->ent[i].len;
    }
    CHECK(off == m->bytes);
    CHECK(memcmp(C.pool, image, m->bytes) == 0);
}

static void check_live_image(const model_t *m)
{
    if (m->pin_state != TD_SLOT_EMPTY && m->pin_kind == TD_KIND_REALTIME) {
        CHECK(pattern_ok(L.pool, m->pin_len, m->pin_seed));
    }
}

static void long_phase(size_t entry_cap, size_t pool_cap, unsigned steps,
                       uint32_t rng_seed, bool push_enabled)
{
    td_t *d = d_new();
    td_init_t cfg;
    model_t m;
    td_msg_view_t v;
    td_msg_view_t mv;
    uint8_t in[1400];
    uint32_t rng = rng_seed;
    uint64_t clock = 1000u;
    uint16_t pid_seq = 1u;
    unsigned step;

    pools_new();
    fsrc_reset();
    memset(&cfg, 0, sizeof(cfg));
    cfg.cache_pool = C.pool;
    cfg.cache_pool_size = pool_cap;
    cfg.entry_cap = entry_cap;
    cfg.live_pool = L.pool;
    cfg.live_pool_size = LIVE_POOL_MAX;
    cfg.selector.pop = fsrc_pop;
    cfg.selector.user = NULL;
    CHECK(td_init(d, &cfg) == TD_OK);
    model_reset(&m, entry_cap, pool_cap);

    for (step = 0u; step < steps; step++) {
        unsigned op;
        td_status_t want;
        td_status_t got;
        size_t len;
        uint8_t seed;
        uint64_t t;

        rng = rng * 1664525u + 1013904223u;
        clock += (rng >> 16) % 7u; /* monotonic, sometimes stands still */
        op = (rng >> 8) % 100u;
        seed = (uint8_t)(rng >> 24);
        t = clock;
        if (((rng >> 12) % 23u) == 0u) {
            t = (t > 0u) ? t - 1u : t; /* backwards-time probe */
        }

        if (push_enabled && op < 14u && Fsrc.count < 3u) {
            /* push a synthetic realtime record into the shared source;
             * the small-depth cap lets the lane drain so randomized
             * history selections also happen (mirrored guard below). */
            len = 1u + (rng >> 4) % 190u; /* within FAKE_SRC_ROW */
            if (m.src_count < 3u) {
                fsrc_push(len, seed);
                m.src[(m.src_head + m.src_count) % FAKE_SRC_MAX].len = len;
                m.src[(m.src_head + m.src_count) % FAKE_SRC_MAX].seed = seed;
                m.src_count++;
            }
        } else if (op < 44u) {
            len = 1u + (rng >> 4) % 60u;
            if (((rng >> 13) % 29u) == 0u) {
                len = 1281u + (rng % 120u); /* oversize probe */
            }
            fill_pattern(in, len < sizeof(in) ? len : sizeof(in), seed);
            want = model_store(&m, len, seed, t);
            cache_snapshot();
            got = td_cache_store(d, in, len, t);
            CHECK(got == want);
            if (got != TD_OK) {
                CHECK(cache_unchanged());
            }
        } else if (op < 76u) {
            want = model_select(&m, t, &mv);
            memset(&v, OUT_SENTINEL, sizeof(v));
            got = td_select(d, t, &v);
            CHECK(got == want);
            if (got == TD_OK) {
                CHECK(v.len == mv.len);
                CHECK(v.kind == mv.kind);
                CHECK(v.class_tag == mv.class_tag);
                CHECK(v.attempt == mv.attempt);
                CHECK(v.id == mv.id);
                CHECK(pattern_ok(v.bytes, v.len, m.pin_seed));
            } else {
                td_msg_view_t sent;
                memset(&sent, OUT_SENTINEL, sizeof(sent));
                CHECK_BYTES_EQ(&v, &sent, sizeof(v));
            }
        } else if (op < 86u) {
            uint32_t gen = 1u + ((rng >> 6) % 3u);
            uint16_t pid = pid_seq++;
            if (((rng >> 9) % 11u) == 0u) {
                pid = 0u; /* zero-pid probe */
            }
            want = model_submit(&m, pid, gen, t);
            got = td_submit_send(d, pid, gen, t);
            CHECK(got == want);
        } else if (op < 93u) {
            /* mostly the submitted generation (real confirmations), with
             * stale-generation and wrong-pid probes mixed in */
            uint32_t gen = (((rng >> 21) % 4u) == 0u)
                               ? ((rng >> 6) % 4u)
                               : m.pin_gen;
            uint16_t pid;
            bool neg = ((rng >> 3) % 4u) == 0u;
            switch ((rng >> 14) % 4u) {
            case 0u: pid = m.pin_pid; break;
            case 1u: pid = (uint16_t)(m.pin_pid + 1u); break;
            case 2u: pid = (uint16_t)pid_seq++; break;
            default: pid = 0u; break;
            }
            want = model_puback(&m, gen, pid, neg);
            got = td_puback(d, gen, pid, neg);
            CHECK(got == want);
        } else if (op < 95u) {
            uint32_t gen = (rng >> 6) % 4u;
            want = model_disconnect(&m, gen);
            got = td_on_disconnect(d, gen);
            CHECK(got == want);
        } else if (op < 95u) {
            want = model_timeout(&m);
            got = td_inflight_timeout(d);
            CHECK(got == want);
        } else if (op < 97u) {
            want = model_cancel(&m);
            got = td_select_cancel(d);
            CHECK(got == want);
        } else if (op < 98u) {
            want = model_drop(&m);
            got = td_inflight_drop(d);
            CHECK(got == want);
        } else {
            want = TD_OK;
            m.budget = TD_REPLAY_BATCH_MAX;
            m.rounds_opened++;
            got = td_replay_round_open(d);
            CHECK(got == want);
        }

        compare_stats(d, &m, clock + 1000u);
        check_cache_image(&m);
        check_live_image(&m);
        if ((step % 256u) == 0u) {
            CHECK(d_guard_ok() && pools_guard_ok());
        }
    }
    CHECK(d_guard_ok() && pools_guard_ok());
    printf("long phase cap=%zu bytes=%zu steps=%u push=%d: depth=%zu "
           "stored=%llu evicted=%llu sel=%llu hist=%llu confirmed=%llu "
           "neg=%llu stale=%llu unmatch=%llu noinf=%llu prot=%u\n",
           entry_cap, pool_cap, steps, push_enabled ? 1 : 0, m.count,
           (unsigned long long)m.stored_total,
           (unsigned long long)m.evicted_total,
           (unsigned long long)m.sel_selected,
           (unsigned long long)m.hist_selected,
           (unsigned long long)m.acks_confirmed,
           (unsigned long long)m.acks_negative,
           (unsigned long long)m.acks_stale,
           (unsigned long long)m.acks_unmatched,
           (unsigned long long)m.acks_no_inflight, m.rej_protected);
}

static void test_long_mixed(void)
{
    long_phase(8u, 400u, 20000u, 0x1BADC0DEu, true);
    long_phase(64u, 2048u, 20000u, 0x0C0FFEE0u, true);
    /* History-lane fuzz: no realtime pushes, so selects reach the cache
     * and the replay/budget/pin state machine interleaves with stores,
     * evictions, cancels, drops, round opens and every ack outcome. */
    long_phase(16u, 1024u, 20000u, 0x5EEDFEEDu, false);
}

static void test_wide_history_replay_budget_and_ids(void)
{
    td_t *d = d_history_only(256u, 8u);
    td_msg_view_t view;
    uint8_t record[6];
    unsigned int i;

    CHECK(td_set_inflight_window(d, 16u) == TD_OK);
    for (i = 0u; i < 6u; ++i) {
        record[i] = (uint8_t)(0xD0u + i);
        CHECK(td_cache_store(d, record + i, 1u, 100u + i) == TD_OK);
    }
    for (i = 0u; i < 4u; ++i) {
        CHECK(td_select(d, 200u + 10u * i, &view) == TD_OK);
        CHECK(view.id == (uint64_t)(i + 1u) && view.attempt == 1u);
        CHECK(td_submit_send(d, (uint16_t)(i + 1u), 7u, 200u + 10u * i) ==
              TD_OK);
    }
    for (i = 0u; i < 4u; ++i) {
        CHECK(td_puback(d, 7u, (uint16_t)(i + 1u), true) ==
              TD_ACK_NEGATIVE);
    }
    /* The first four entries are now history retries, but they cannot
     * bypass the four-per-round replay budget. */
    CHECK(td_select(d, 300u, &view) == TD_ERR_ROUND_EXHAUSTED);
    CHECK(td_replay_round_open(d) == TD_OK);
    for (i = 0u; i < 4u; ++i) {
        CHECK(td_select(d, 310u + 10u * i, &view) == TD_OK);
        CHECK(view.id == (uint64_t)(i + 1u) && view.attempt == 2u);
        CHECK(td_submit_send(d, (uint16_t)(10u + i), 7u, 310u + 10u * i) ==
              TD_OK);
    }
    CHECK(td_select(d, 400u, &view) == TD_ERR_ROUND_EXHAUSTED);
    CHECK(d_guard_ok() && pools_guard_ok());
}

static void test_wide_realtime_retry_survives_full_retention(void)
{
    td_t *d = d_new();
    td_init_t cfg;
    tx_queue_t tq;
    static uint8_t tq_pool[2048];
    static uint8_t record[300];
    td_msg_view_t view;
    td_stats_t stats;
    tx_queue_stats_t queue_stats;
    unsigned int i;

    pools_new();
    memset(&tq, 0, sizeof(tq));
    memset(&cfg, 0, sizeof(cfg));
    cfg.cache_pool = C.pool;
    /* Two retained 300-byte realtime owners leave only 1,200 bytes free,
     * below the destructive-pop worst-case reservation (1,280 bytes). */
    cfg.cache_pool_size = 1800u;
    cfg.entry_cap = 8u;
    cfg.live_pool = L.pool;
    cfg.live_pool_size = LIVE_POOL_MAX;
    cfg.selector.pop = txq_pop;
    cfg.selector.user = &tq;
    CHECK(td_init(d, &cfg) == TD_OK);
    CHECK(td_set_inflight_window(d, 4u) == TD_OK);
    CHECK(tx_queue_init(&tq, tq_pool, sizeof(tq_pool), 16u) == TX_QUEUE_OK);

    fill_pattern(record, sizeof(record), 0xE1u);
    for (i = 0u; i < 4u; ++i) {
        CHECK(tx_queue_enqueue(&tq, TX_QUEUE_PRIO_LIVE, record,
                               sizeof(record), 100u + i) == TX_QUEUE_OK);
    }

    CHECK(td_select(d, 200u, &view) == TD_OK);
    CHECK(view.kind == TD_KIND_REALTIME && view.id == 1u);
    CHECK(td_submit_send(d, 1u, 7u, 210u) == TD_OK);
    CHECK(td_select(d, 220u, &view) == TD_OK);
    CHECK(view.kind == TD_KIND_REALTIME && view.id == 2u);
    CHECK(td_submit_send(d, 2u, 7u, 230u) == TD_OK);

    /* The source still has two records, but staging a third now needs a
     * worst-case reservation that no longer fits. With no retry available
     * this is an empty/idle result, not a permanent protected failure. */
    CHECK(td_select(d, 240u, &view) == TD_ERR_EMPTY);
    CHECK(tx_queue_stats(&tq, 250u, &queue_stats) == TX_QUEUE_OK);
    CHECK(queue_stats.depth == 2u);
    CHECK(td_stats(d, 260u, &stats) == TD_OK);
    CHECK(stats.realtime_cache_refusals == 1u);
    CHECK(stats.inflight_count == 2u);

    /* A disconnect demotes both owners. Retained retries must remain
     * selectable even though the destructive selector lane is still gated;
     * otherwise a full protected window could stall forever. */
    CHECK(td_on_disconnect(d, 7u) == TD_DISCONNECT_RETAINED);
    CHECK(td_select(d, 270u, &view) == TD_OK);
    CHECK(view.kind == TD_KIND_REALTIME && view.id == 1u &&
          view.attempt == 2u);
    CHECK(td_submit_send(d, 3u, 8u, 280u) == TD_OK);
    CHECK(td_puback(d, 8u, 3u, false) == TD_ACK_CONFIRMED);
    CHECK(td_select(d, 290u, &view) == TD_OK);
    /* Enough space now exists for one destructive pop, so new realtime
     * correctly wins over the remaining retained retry. */
    CHECK(view.kind == TD_KIND_REALTIME && view.id == 3u);
    CHECK(td_submit_send(d, 4u, 8u, 300u) == TD_OK);
    CHECK(td_puback(d, 8u, 4u, false) == TD_ACK_CONFIRMED);

    /* Once retention pressure clears, the untouched source records resume. */
    CHECK(td_select(d, 310u, &view) == TD_OK);
    CHECK(view.kind == TD_KIND_REALTIME && view.id == 4u);
    CHECK(td_submit_send(d, 5u, 8u, 320u) == TD_OK);
    CHECK(td_puback(d, 8u, 5u, false) == TD_ACK_CONFIRMED);
    CHECK(td_select(d, 330u, &view) == TD_OK);
    /* The staging gate closes again; retained id 2 must still be
     * recoverable rather than leaving the lane permanently protected. */
    CHECK(view.kind == TD_KIND_REALTIME && view.id == 2u &&
          view.attempt == 2u);
    CHECK(td_submit_send(d, 6u, 8u, 340u) == TD_OK);
    CHECK(td_puback(d, 8u, 6u, false) == TD_ACK_CONFIRMED);
    CHECK(td_stats(d, 350u, &stats) == TD_OK);
    CHECK(stats.realtime_cache_refusals >= 2u);
    CHECK(stats.cache_depth == 0u && stats.inflight_count == 0u);
    CHECK(d_guard_ok() && pools_guard_ok());
}

/* ---------------- names and compile-time pins ---------------- */

static void test_names(void)
{
    CHECK(strcmp(td_status_str(TD_OK), "OK") == 0);
    CHECK(strcmp(td_status_str(TD_ERR_NULL), "ERR_NULL") == 0);
    CHECK(strcmp(td_status_str(TD_ERR_ARGS), "ERR_ARGS") == 0);
    CHECK(strcmp(td_status_str(TD_ERR_TIME), "ERR_TIME") == 0);
    CHECK(strcmp(td_status_str(TD_ERR_OVERSIZE), "ERR_OVERSIZE") == 0);
    CHECK(strcmp(td_status_str(TD_ERR_CACHE_PROTECTED), "ERR_CACHE_PROTECTED") == 0);
    CHECK(strcmp(td_status_str(TD_ERR_EMPTY), "ERR_EMPTY") == 0);
    CHECK(strcmp(td_status_str(TD_ERR_ROUND_EXHAUSTED), "ERR_ROUND_EXHAUSTED") == 0);
    CHECK(strcmp(td_status_str(TD_ERR_INFLIGHT_BUSY), "ERR_INFLIGHT_BUSY") == 0);
    CHECK(strcmp(td_status_str(TD_ERR_INFLIGHT_OVERSIZE), "ERR_INFLIGHT_OVERSIZE") == 0);
    CHECK(strcmp(td_status_str(TD_ERR_NOT_SELECTED), "ERR_NOT_SELECTED") == 0);
    CHECK(strcmp(td_status_str(TD_ERR_NOT_SUBMITTED), "ERR_NOT_SUBMITTED") == 0);
    CHECK(strcmp(td_status_str(TD_DISCONNECT_RETAINED), "DISCONNECT_RETAINED") == 0);
    CHECK(strcmp(td_status_str(TD_DISCONNECT_NOOP), "DISCONNECT_NOOP") == 0);
    CHECK(strcmp(td_status_str(TD_ACK_CONFIRMED), "ACK_CONFIRMED") == 0);
    CHECK(strcmp(td_status_str(TD_ACK_NEGATIVE), "ACK_NEGATIVE") == 0);
    CHECK(strcmp(td_status_str(TD_ACK_STALE), "ACK_STALE") == 0);
    CHECK(strcmp(td_status_str(TD_ACK_UNMATCHED), "ACK_UNMATCHED") == 0);
    CHECK(strcmp(td_status_str(TD_ACK_NO_INFLIGHT), "ACK_NO_INFLIGHT") == 0);
    CHECK(strcmp(td_status_str(TD_TIMEOUT_RETAINED), "TIMEOUT_RETAINED") == 0);
    CHECK(td_status_str((td_status_t)99) != NULL);
}

/* §6.3/§9.3 bounds pinned at compile time (negative array size breaks
 * drift), including the coupling to the accepted telemetry_json cap. */
typedef char td_entry_max_is_json_max[
    (TD_ENTRY_MAX_BYTES == TELEMETRY_JSON_MAX_BYTES) ? 1 : -1];
typedef char td_entry_max_1280[(TD_ENTRY_MAX_BYTES == 1280u) ? 1 : -1];
typedef char td_max_entries[(TD_MAX_ENTRIES == 512u) ? 1 : -1];
typedef char td_default_entries[(TD_DEFAULT_ENTRIES == 512u) ? 1 : -1];
typedef char td_batch_four[(TD_REPLAY_BATCH_MAX == 4u) ? 1 : -1];
typedef char td_class_control_matches_txq[
    (TD_CLASS_CONTROL == (uint8_t)TX_QUEUE_PRIO_CONTROL) ? 1 : -1];
typedef char td_class_live_matches_txq[
    (TD_CLASS_LIVE == (uint8_t)TX_QUEUE_PRIO_LIVE) ? 1 : -1];

int main(void)
{
    test_init();
    test_store_boundaries();
    test_evict_oldest();
    test_store_protected();
    test_history_flow();
    test_same_bytes_retry();
    test_realtime_retry();
    test_ack_classifications();
    test_negative_ack();
    test_priority_tx_queue();
    test_preempt_after_resolution();
    test_round_limit();
    test_cancel_drop_gate();
    test_time_rules();
    test_wide_history_replay_budget_and_ids();
    test_wide_realtime_retry_survives_full_retention();
    test_long_mixed();
    test_names();

    printf("sizeof(td_t)=%zu bytes, sizeof(td_ent_t)=%zu bytes "
           "(cache + live pools are caller-owned; per-entry cap %zu)\n",
           sizeof(td_t), sizeof(td_ent_t), (size_t)TD_ENTRY_MAX_BYTES);
    printf("%d checks, %d failed\n", s_run, s_fail);
    if (s_fail == 0) {
        printf("TELEMETRY_DELIVERY HOST TESTS: PASS\n");
    }
    return s_fail == 0 ? 0 : 1;
}
