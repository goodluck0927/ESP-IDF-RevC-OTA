/*
 * test_tx_queue - host acceptance tests for the M1-W3 portable bounded RAM
 * send queue (design 系统设计文档.md §9.3, docs/project-status.md).
 *
 * Coverage:
 *   - init/capacity validation (record cap 1..128, positive byte bound),
 *     empty-queue behavior and NULL arguments on every public path;
 *   - FIFO within each priority, CONTROL (ACK/control/health) ahead of LIVE
 *     samples, FIFO inside each class across interleaved enqueues;
 *   - record AND byte saturation: ERR_BUSY for control, ERR_LIVE_FULL for
 *     live (explicit hand-off result, never a silent discard), exact-fit
 *     and oversize boundaries;
 *   - independent safety slot: never consumes regular capacity, occupied
 *     slot fails explicitly (no overwrite), reuse after dequeue, its own
 *     monotonic time domain;
 *   - oversize/zero-length/NULL/invalid-priority/backwards-time rejection
 *     with byte-for-byte pool snapshots proving queued bytes are untouched;
 *   - short caller output buffer leaves the record and all outputs intact;
 *   - equal payload bytes are distinct samples (no dedup);
 *   - depth/bytes/oldest-age/safety-age and all six rejection counters plus
 *     enqueue/dequeue totals; stats rejects a now older than the NEWEST
 *     pending record (regular ring tail or safety slot) with the output
 *     untouched, computes age from the head, and succeeds at the remaining
 *     older time after a priority dequeue removed the newer record;
 *   - capacity reuse across metadata-ring wrap and re-init;
 *   - 2 x 20000-step deterministic mixed enqueue/drain cycles checked against
 *     an independent reference model (order, bytes, times, priorities,
 *     counters, ages) with a full pool image comparison after every step and
 *     guard canaries around the caller pool and the queue object.
 *
 * Build and run (Windows, VS2019 BuildTools x64; from host_tests dir):
 *   call "C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
 *   cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I..\main test_tx_queue.c ^
 *       ..\main\tx_queue.c /Fe:test_tx_queue.exe
 *   test_tx_queue.exe
 * (Any C17 compiler works; no ESP-IDF, no OS services, no heap in the core.)
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include <stdio.h>
#include <string.h>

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
#define POOL_MAX 4096u
#define OUT_SENTINEL 0xEEu

/* Caller-owned storage with guard canaries: any write outside the pool or
 * the queue object corrupts a guard and fails the test. */
static struct {
    uint8_t before[GUARD];
    uint8_t pool[POOL_MAX];
    uint8_t after[GUARD];
} G;

static union {
    long double align; /* GUARD is a multiple of any fundamental alignment */
    uint8_t bytes[sizeof(tx_queue_t) + 2u * GUARD];
} QAREA;

static tx_queue_t *q_new(void)
{
    memset(QAREA.bytes, GUARD_BYTE, sizeof(QAREA.bytes));
    return (tx_queue_t *)(QAREA.bytes + GUARD);
}

static bool q_guard_ok(void)
{
    size_t i;
    for (i = 0u; i < GUARD; i++) {
        if (QAREA.bytes[i] != GUARD_BYTE ||
            QAREA.bytes[sizeof(QAREA.bytes) - GUARD + i] != GUARD_BYTE) {
            return false;
        }
    }
    return true;
}

static void g_new(void)
{
    memset(G.before, GUARD_BYTE, GUARD);
    memset(G.after, GUARD_BYTE, GUARD);
    memset(G.pool, 0xCDu, POOL_MAX);
}

static bool g_guard_ok(void)
{
    size_t i;
    for (i = 0u; i < GUARD; i++) {
        if (G.before[i] != GUARD_BYTE || G.after[i] != GUARD_BYTE) {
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

static uint8_t SNAP[POOL_MAX];

static void pool_snapshot(void)
{
    memcpy(SNAP, G.pool, POOL_MAX);
}

static bool pool_unchanged(void)
{
    return memcmp(SNAP, G.pool, POOL_MAX) == 0;
}

/* ---------------- init / empty / NULL ---------------- */

static void test_init(void)
{
    tx_queue_t *q = q_new();
    tx_queue_stats_t st;
    uint8_t buf[16];
    uint8_t data[4] = { 1u, 2u, 3u, 4u };
    size_t olen = SIZE_MAX;

    g_new();
    CHECK(tx_queue_init(NULL, G.pool, 64u, 4u) == TX_QUEUE_ERR_NULL);
    CHECK(tx_queue_init(q, NULL, 64u, 4u) == TX_QUEUE_ERR_ARGS);
    CHECK(tx_queue_init(q, G.pool, 0u, 4u) == TX_QUEUE_ERR_ARGS);
    CHECK(tx_queue_init(q, G.pool, 64u, 0u) == TX_QUEUE_ERR_ARGS);
    CHECK(tx_queue_init(q, G.pool, 64u, TX_QUEUE_MAX_RECORDS + 1u) ==
          TX_QUEUE_ERR_ARGS);
    CHECK(q_guard_ok() && g_guard_ok());

    CHECK(tx_queue_init(q, G.pool, 64u, 4u) == TX_QUEUE_OK);
    CHECK(tx_queue_stats(q, 0u, &st) == TX_QUEUE_OK);
    CHECK(st.depth == 0u && st.bytes == 0u);
    CHECK(st.record_cap == 4u && st.byte_cap == 64u);
    CHECK(st.safety_pending == false);
    CHECK(st.oldest_age_ms == 0u && st.safety_age_ms == 0u);
    CHECK(st.enqueued_total == 0u && st.dequeued_total == 0u);
    CHECK(st.safety_enqueued_total == 0u && st.safety_dequeued_total == 0u);
    CHECK(st.rejected_busy_control == 0u && st.rejected_full_live == 0u);
    CHECK(st.rejected_safety_busy == 0u && st.rejected_invalid == 0u);
    CHECK(st.rejected_time == 0u && st.rejected_oversize == 0u);

    CHECK(tx_queue_dequeue(q, buf, sizeof(buf), &olen, NULL, NULL) ==
          TX_QUEUE_ERR_EMPTY);
    CHECK(olen == SIZE_MAX);
    CHECK(tx_queue_safety_dequeue(q, buf, sizeof(buf), &olen, NULL) ==
          TX_QUEUE_ERR_EMPTY);
    CHECK(olen == SIZE_MAX);

    CHECK(tx_queue_stats(NULL, 0u, &st) == TX_QUEUE_ERR_NULL);
    CHECK(tx_queue_stats(q, 0u, NULL) == TX_QUEUE_ERR_NULL);
    CHECK(tx_queue_enqueue(NULL, TX_QUEUE_PRIO_LIVE, data, 4u, 0u) ==
          TX_QUEUE_ERR_NULL);
    CHECK(tx_queue_dequeue(NULL, buf, sizeof(buf), &olen, NULL, NULL) ==
          TX_QUEUE_ERR_NULL);
    CHECK(tx_queue_safety_enqueue(NULL, data, 4u, 0u) == TX_QUEUE_ERR_NULL);
    CHECK(tx_queue_safety_dequeue(NULL, buf, sizeof(buf), &olen, NULL) ==
          TX_QUEUE_ERR_NULL);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, NULL, 4u, 0u) ==
          TX_QUEUE_ERR_NULL);
    CHECK(tx_queue_safety_enqueue(q, NULL, 4u, 0u) == TX_QUEUE_ERR_NULL);
    CHECK(tx_queue_dequeue(q, NULL, sizeof(buf), &olen, NULL, NULL) ==
          TX_QUEUE_ERR_NULL);
    CHECK(tx_queue_dequeue(q, buf, sizeof(buf), NULL, NULL, NULL) ==
          TX_QUEUE_ERR_NULL);
    CHECK(tx_queue_safety_dequeue(q, NULL, sizeof(buf), &olen, NULL) ==
          TX_QUEUE_ERR_NULL);
    CHECK(tx_queue_safety_dequeue(q, buf, sizeof(buf), NULL, NULL) ==
          TX_QUEUE_ERR_NULL);

    /* §9.3 default capacity is accepted and reported. */
    CHECK(tx_queue_init(q, G.pool, POOL_MAX, TX_QUEUE_DEFAULT_RECORDS) ==
          TX_QUEUE_OK);
    CHECK(tx_queue_stats(q, 0u, &st) == TX_QUEUE_OK);
    CHECK(st.record_cap == 128u && st.byte_cap == POOL_MAX);
    CHECK(q_guard_ok() && g_guard_ok());
}

/* ---------------- FIFO and priority ---------------- */

static void test_fifo_live(void)
{
    tx_queue_t *q = q_new();
    tx_queue_stats_t st;
    uint8_t in[8];
    uint8_t out[8];
    size_t olen;
    uint64_t ot;
    tx_queue_prio_t op;
    unsigned i;
    static const size_t lens[4] = { 3u, 4u, 5u, 6u };
    static const uint64_t times[4] = { 10u, 10u, 11u, 12u };

    g_new();
    CHECK(tx_queue_init(q, G.pool, 64u, 4u) == TX_QUEUE_OK);
    for (i = 0u; i < 4u; i++) {
        fill_pattern(in, lens[i], (uint8_t)(i + 1u));
        CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, lens[i],
                               times[i]) == TX_QUEUE_OK);
    }
    CHECK(tx_queue_stats(q, 20u, &st) == TX_QUEUE_OK);
    CHECK(st.depth == 4u && st.bytes == 18u);
    CHECK(st.oldest_age_ms == 10u); /* now 20 - oldest enqueue 10 */

    for (i = 0u; i < 4u; i++) {
        olen = SIZE_MAX;
        CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
              TX_QUEUE_OK);
        CHECK(olen == lens[i]);
        CHECK(ot == times[i]);
        CHECK(op == TX_QUEUE_PRIO_LIVE);
        CHECK(pattern_ok(out, olen, (uint8_t)(i + 1u)));
        CHECK(tx_queue_stats(q, 20u, &st) == TX_QUEUE_OK);
        CHECK(st.depth == 3u - i);
    }
    CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
          TX_QUEUE_ERR_EMPTY);
    CHECK(tx_queue_stats(q, 20u, &st) == TX_QUEUE_OK);
    CHECK(st.depth == 0u && st.bytes == 0u && st.oldest_age_ms == 0u);
    CHECK(st.enqueued_total == 4u && st.dequeued_total == 4u);
    CHECK(q_guard_ok() && g_guard_ok());
}

static void test_priority(void)
{
    tx_queue_t *q = q_new();
    uint8_t in[8];
    uint8_t out[8];
    size_t olen;
    uint64_t ot;
    tx_queue_prio_t op;
    unsigned i;
    /* enqueue order: live A, control B, live C, control D, live E, ctrl F */
    static const tx_queue_prio_t prio[6] = {
        TX_QUEUE_PRIO_LIVE, TX_QUEUE_PRIO_CONTROL, TX_QUEUE_PRIO_LIVE,
        TX_QUEUE_PRIO_CONTROL, TX_QUEUE_PRIO_LIVE, TX_QUEUE_PRIO_CONTROL
    };
    static const uint8_t seed[6] = { 11u, 22u, 33u, 44u, 55u, 66u };
    /* expected dequeue order: B, D, F (control FIFO), A, C, E (live FIFO) */
    static const unsigned order[6] = { 1u, 3u, 5u, 0u, 2u, 4u };

    g_new();
    CHECK(tx_queue_init(q, G.pool, 128u, 8u) == TX_QUEUE_OK);
    for (i = 0u; i < 6u; i++) {
        fill_pattern(in, 4u, seed[i]);
        CHECK(tx_queue_enqueue(q, prio[i], in, 4u, 100u + i) == TX_QUEUE_OK);
    }
    for (i = 0u; i < 6u; i++) {
        unsigned w = order[i];
        CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
              TX_QUEUE_OK);
        CHECK(olen == 4u);
        CHECK(op == prio[w]);
        CHECK(ot == 100u + w);
        CHECK(pattern_ok(out, olen, seed[w]));
    }
    CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
          TX_QUEUE_ERR_EMPTY);

    /* A control record enqueued late still jumps ahead of older live ones,
     * and FIFO holds when several controls queue up behind live traffic. */
    fill_pattern(in, 2u, 71u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 2u, 200u) ==
          TX_QUEUE_OK);
    fill_pattern(in, 2u, 72u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 2u, 201u) ==
          TX_QUEUE_OK);
    fill_pattern(in, 2u, 73u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_CONTROL, in, 2u, 202u) ==
          TX_QUEUE_OK);
    fill_pattern(in, 2u, 74u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_CONTROL, in, 2u, 203u) ==
          TX_QUEUE_OK);
    CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
          TX_QUEUE_OK);
    CHECK(op == TX_QUEUE_PRIO_CONTROL && ot == 202u);
    CHECK(pattern_ok(out, olen, 73u));
    CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
          TX_QUEUE_OK);
    CHECK(op == TX_QUEUE_PRIO_CONTROL && ot == 203u);
    CHECK(pattern_ok(out, olen, 74u));
    CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
          TX_QUEUE_OK);
    CHECK(op == TX_QUEUE_PRIO_LIVE && ot == 200u);
    CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
          TX_QUEUE_OK);
    CHECK(op == TX_QUEUE_PRIO_LIVE && ot == 201u);
    CHECK(q_guard_ok() && g_guard_ok());
}

/* ---------------- saturation ---------------- */

static void test_record_full(void)
{
    tx_queue_t *q = q_new();
    tx_queue_stats_t st;
    uint8_t in[8];
    uint8_t out[8];
    size_t olen;
    uint64_t ot;
    tx_queue_prio_t op;
    unsigned i;

    g_new();
    CHECK(tx_queue_init(q, G.pool, 256u, 3u) == TX_QUEUE_OK);
    for (i = 0u; i < 3u; i++) {
        fill_pattern(in, 4u, (uint8_t)(i + 1u));
        CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 4u, 10u + i) ==
              TX_QUEUE_OK);
    }
    pool_snapshot();
    fill_pattern(in, 4u, 9u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 4u, 20u) ==
          TX_QUEUE_ERR_LIVE_FULL);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_CONTROL, in, 4u, 21u) ==
          TX_QUEUE_ERR_BUSY);
    CHECK(pool_unchanged());
    /* The independent safety slot still accepts while regular is full. */
    fill_pattern(in, 8u, 0x5Au);
    CHECK(tx_queue_safety_enqueue(q, in, 8u, 22u) == TX_QUEUE_OK);
    CHECK(tx_queue_stats(q, 30u, &st) == TX_QUEUE_OK);
    CHECK(st.depth == 3u && st.bytes == 12u);
    CHECK(st.rejected_full_live == 1u && st.rejected_busy_control == 1u);
    CHECK(st.safety_pending == true);

    for (i = 0u; i < 3u; i++) {
        CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
              TX_QUEUE_OK);
        CHECK(pattern_ok(out, olen, (uint8_t)(i + 1u)));
        CHECK(ot == 10u + i);
    }
    /* Freed record capacity is immediately reusable. */
    fill_pattern(in, 4u, 9u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 4u, 30u) ==
          TX_QUEUE_OK);
    CHECK(q_guard_ok() && g_guard_ok());
}

static void test_byte_full(void)
{
    tx_queue_t *q = q_new();
    tx_queue_stats_t st;
    uint8_t in[16];
    uint8_t out[16];
    size_t olen;
    uint64_t ot;
    tx_queue_prio_t op;

    g_new();
    CHECK(tx_queue_init(q, G.pool, 10u, 128u) == TX_QUEUE_OK);
    fill_pattern(in, 6u, 1u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 6u, 1u) == TX_QUEUE_OK);
    fill_pattern(in, 5u, 2u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 5u, 2u) ==
          TX_QUEUE_ERR_LIVE_FULL); /* 6 + 5 > 10 */
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_CONTROL, in, 5u, 3u) ==
          TX_QUEUE_ERR_BUSY);
    fill_pattern(in, 4u, 3u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_CONTROL, in, 4u, 4u) ==
          TX_QUEUE_OK); /* exact byte fit 6 + 4 */
    fill_pattern(in, 1u, 4u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 1u, 5u) ==
          TX_QUEUE_ERR_LIVE_FULL); /* records free, bytes full */
    CHECK(tx_queue_stats(q, 10u, &st) == TX_QUEUE_OK);
    CHECK(st.depth == 2u && st.bytes == 10u);
    CHECK(st.rejected_full_live == 2u && st.rejected_busy_control == 1u);

    /* Control dequeues first, freeing 4 bytes; 5 still does not fit. */
    CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
          TX_QUEUE_OK);
    CHECK(olen == 4u && op == TX_QUEUE_PRIO_CONTROL);
    fill_pattern(in, 5u, 2u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 5u, 6u) ==
          TX_QUEUE_ERR_LIVE_FULL);
    CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
          TX_QUEUE_OK);
    CHECK(olen == 6u && pattern_ok(out, olen, 1u));
    fill_pattern(in, 10u, 5u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 10u, 7u) ==
          TX_QUEUE_OK); /* exact full-capacity record */
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 1u, 8u) ==
          TX_QUEUE_ERR_LIVE_FULL);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_CONTROL, in, 1u, 9u) ==
          TX_QUEUE_ERR_BUSY);
    CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
          TX_QUEUE_OK);
    CHECK(olen == 10u && pattern_ok(out, olen, 5u));
    /* Larger than the whole byte bound: oversize even when empty. */
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 11u, 10u) ==
          TX_QUEUE_ERR_OVERSIZE);
    CHECK(tx_queue_stats(q, 10u, &st) == TX_QUEUE_OK);
    CHECK(st.depth == 0u && st.bytes == 0u && st.rejected_oversize == 1u);
    CHECK(q_guard_ok() && g_guard_ok());
}

/* ---------------- independent safety slot ---------------- */

static void test_safety_slot(void)
{
    tx_queue_t *q = q_new();
    tx_queue_stats_t st;
    uint8_t in[80];
    uint8_t out[80];
    size_t olen;
    uint64_t ot;
    tx_queue_prio_t op;

    g_new();
    CHECK(tx_queue_init(q, G.pool, 16u, 2u) == TX_QUEUE_OK);
    fill_pattern(in, 4u, 1u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 4u, 1000u) ==
          TX_QUEUE_OK);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 4u, 1001u) ==
          TX_QUEUE_OK);
    /* Regular queue is full; safety uses neither record nor byte capacity.
     * Safety time 500 < regular time 1000: independent monotonic domains. */
    fill_pattern(in, 8u, 0x5Au);
    CHECK(tx_queue_safety_enqueue(q, in, 8u, 500u) == TX_QUEUE_OK);
    CHECK(tx_queue_stats(q, 1100u, &st) == TX_QUEUE_OK);
    CHECK(st.depth == 2u && st.bytes == 8u && st.safety_pending == true);
    CHECK(st.safety_age_ms == 600u);

    pool_snapshot();
    fill_pattern(in, 8u, 0x6Bu);
    CHECK(tx_queue_safety_enqueue(q, in, 8u, 501u) ==
          TX_QUEUE_ERR_SAFETY_BUSY); /* explicit failure, never overwrite */
    CHECK(pool_unchanged());
    CHECK(tx_queue_stats(q, 1100u, &st) == TX_QUEUE_OK);
    CHECK(st.rejected_safety_busy == 1u && st.depth == 2u);

    /* Regular lane still drains normally while safety is pending. */
    CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
          TX_QUEUE_OK);
    CHECK(olen == 4u && ot == 1000u);

    /* Short output buffer leaves the safety record intact. */
    memset(out, OUT_SENTINEL, sizeof(out));
    olen = SIZE_MAX;
    ot = UINT64_MAX;
    CHECK(tx_queue_safety_dequeue(q, out, 7u, &olen, &ot) ==
          TX_QUEUE_ERR_SHORT_BUF);
    CHECK(olen == SIZE_MAX && ot == UINT64_MAX);
    CHECK(out[0] == OUT_SENTINEL);
    CHECK(tx_queue_stats(q, 1100u, &st) == TX_QUEUE_OK);
    CHECK(st.safety_pending == true);

    CHECK(tx_queue_safety_dequeue(q, out, sizeof(out), &olen, &ot) ==
          TX_QUEUE_OK);
    CHECK(olen == 8u && ot == 500u && pattern_ok(out, olen, 0x5Au));
    CHECK(tx_queue_stats(q, 1100u, &st) == TX_QUEUE_OK);
    CHECK(st.safety_pending == false && st.safety_age_ms == 0u);
    CHECK(st.safety_enqueued_total == 1u && st.safety_dequeued_total == 1u);

    /* Slot reuse with a newer time; backwards safety time is rejected. */
    fill_pattern(in, 8u, 0x7Cu);
    CHECK(tx_queue_safety_enqueue(q, in, 8u, 501u) == TX_QUEUE_OK);
    CHECK(tx_queue_safety_dequeue(q, out, sizeof(out), &olen, &ot) ==
          TX_QUEUE_OK);
    CHECK(pattern_ok(out, olen, 0x7Cu));
    CHECK(tx_queue_safety_enqueue(q, in, 8u, 500u) == TX_QUEUE_ERR_TIME);
    CHECK(tx_queue_stats(q, 1100u, &st) == TX_QUEUE_OK);
    CHECK(st.rejected_time == 1u);

    /* Safety input validation. */
    CHECK(tx_queue_safety_enqueue(q, in, 0u, 600u) == TX_QUEUE_ERR_ARGS);
    CHECK(tx_queue_safety_enqueue(q, in, TX_QUEUE_SAFETY_PAYLOAD_MAX + 1u,
                                  600u) == TX_QUEUE_ERR_OVERSIZE);
    fill_pattern(in, TX_QUEUE_SAFETY_PAYLOAD_MAX, 0x11u);
    CHECK(tx_queue_safety_enqueue(q, in, TX_QUEUE_SAFETY_PAYLOAD_MAX,
                                  600u) == TX_QUEUE_OK);
    CHECK(tx_queue_safety_dequeue(q, out, sizeof(out), &olen, &ot) ==
          TX_QUEUE_OK);
    CHECK(olen == TX_QUEUE_SAFETY_PAYLOAD_MAX);
    CHECK(tx_queue_safety_dequeue(q, out, sizeof(out), &olen, &ot) ==
          TX_QUEUE_ERR_EMPTY);
    CHECK(tx_queue_stats(q, 1100u, &st) == TX_QUEUE_OK);
    CHECK(st.rejected_invalid == 1u && st.rejected_oversize == 1u);
    CHECK(st.depth == 1u && st.bytes == 4u); /* regular lane untouched */
    CHECK(q_guard_ok() && g_guard_ok());
}

/* ---------------- invalid input never mutates queued bytes ---------------- */

static void test_invalid_no_mutation(void)
{
    tx_queue_t *q = q_new();
    tx_queue_stats_t st;
    uint8_t in[40];
    uint8_t out[40];
    size_t olen;
    uint64_t ot;
    tx_queue_prio_t op;

    g_new();
    CHECK(tx_queue_init(q, G.pool, 32u, 4u) == TX_QUEUE_OK);
    fill_pattern(in, 5u, 1u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 5u, 100u) ==
          TX_QUEUE_OK);
    fill_pattern(in, 6u, 2u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_CONTROL, in, 6u, 101u) ==
          TX_QUEUE_OK);
    fill_pattern(in, 8u, 0x5Au);
    CHECK(tx_queue_safety_enqueue(q, in, 8u, 50u) == TX_QUEUE_OK);

    pool_snapshot();
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 0u, 102u) ==
          TX_QUEUE_ERR_ARGS);
    CHECK(pool_unchanged());
    CHECK(tx_queue_enqueue(q, (tx_queue_prio_t)7, in, 4u, 102u) ==
          TX_QUEUE_ERR_ARGS);
    CHECK(pool_unchanged());
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, NULL, 4u, 102u) ==
          TX_QUEUE_ERR_NULL);
    CHECK(pool_unchanged());
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 33u, 102u) ==
          TX_QUEUE_ERR_OVERSIZE);
    CHECK(pool_unchanged());
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_CONTROL, in, 4u, 99u) ==
          TX_QUEUE_ERR_TIME);
    CHECK(pool_unchanged());
    CHECK(tx_queue_safety_enqueue(q, in, 8u, 49u) == TX_QUEUE_ERR_TIME);
    CHECK(pool_unchanged());

    CHECK(tx_queue_stats(q, 200u, &st) == TX_QUEUE_OK);
    CHECK(st.depth == 2u && st.bytes == 11u && st.safety_pending == true);
    CHECK(st.rejected_invalid == 3u && st.rejected_oversize == 1u);
    CHECK(st.rejected_time == 2u);
    CHECK(st.enqueued_total == 2u && st.dequeued_total == 0u);

    /* Everything queued before the rejected calls comes back byte-exact. */
    CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
          TX_QUEUE_OK);
    CHECK(olen == 6u && op == TX_QUEUE_PRIO_CONTROL && ot == 101u);
    CHECK(pattern_ok(out, olen, 2u));
    CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
          TX_QUEUE_OK);
    CHECK(olen == 5u && op == TX_QUEUE_PRIO_LIVE && ot == 100u);
    CHECK(pattern_ok(out, olen, 1u));
    CHECK(tx_queue_safety_dequeue(q, out, sizeof(out), &olen, &ot) ==
          TX_QUEUE_OK);
    CHECK(olen == 8u && ot == 50u && pattern_ok(out, olen, 0x5Au));
    CHECK(q_guard_ok() && g_guard_ok());
}

/* ---------------- monotonic time ---------------- */

static void test_time(void)
{
    tx_queue_t *q = q_new();
    tx_queue_stats_t st;
    uint8_t in[4];
    uint8_t out[4];
    size_t olen;
    uint64_t ot;
    tx_queue_prio_t op;

    g_new();
    CHECK(tx_queue_init(q, G.pool, 64u, 4u) == TX_QUEUE_OK);
    fill_pattern(in, 2u, 1u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 2u, 100u) ==
          TX_QUEUE_OK);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 2u, 99u) ==
          TX_QUEUE_ERR_TIME);
    /* Equal time is allowed; the rejected 99 did not move the watermark. */
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 2u, 100u) ==
          TX_QUEUE_OK);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 2u, 101u) ==
          TX_QUEUE_OK);
    /* now=100 is older than the newest pending record (101): ERR_TIME and
     * the output snapshot must stay untouched. */
    memset(&st, OUT_SENTINEL, sizeof(st));
    CHECK(tx_queue_stats(q, 100u, &st) == TX_QUEUE_ERR_TIME);
    {
        tx_queue_stats_t sentinel;
        memset(&sentinel, OUT_SENTINEL, sizeof(sentinel));
        CHECK_BYTES_EQ(&st, &sentinel, sizeof(st));
    }
    CHECK(tx_queue_stats(q, 101u, &st) == TX_QUEUE_OK);
    CHECK(st.rejected_time == 1u && st.depth == 3u);
    CHECK(st.oldest_age_ms == 1u); /* age still comes from the head (100) */
    CHECK(tx_queue_stats(q, 150u, &st) == TX_QUEUE_OK);
    CHECK(st.oldest_age_ms == 50u);

    /* stats now older than a queued record is inconsistent and leaves the
     * output snapshot untouched. */
    memset(&st, OUT_SENTINEL, sizeof(st));
    CHECK(tx_queue_stats(q, 99u, &st) == TX_QUEUE_ERR_TIME);
    {
        tx_queue_stats_t sentinel;
        memset(&sentinel, OUT_SENTINEL, sizeof(sentinel));
        CHECK_BYTES_EQ(&st, &sentinel, sizeof(st));
    }
    CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
          TX_QUEUE_OK);
    CHECK(ot == 100u);
    CHECK(tx_queue_stats(q, 100u, &st) == TX_QUEUE_ERR_TIME); /* tail 101 */
    CHECK(tx_queue_stats(q, 150u, &st) == TX_QUEUE_OK);
    CHECK(st.oldest_age_ms == 50u); /* next-oldest still 100 */
    CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
          TX_QUEUE_OK);
    CHECK(ot == 100u);
    CHECK(tx_queue_stats(q, 101u, &st) == TX_QUEUE_OK);
    CHECK(st.oldest_age_ms == 0u && st.depth == 1u);
    CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
          TX_QUEUE_OK);
    CHECK(ot == 101u);
    CHECK(tx_queue_stats(q, 150u, &st) == TX_QUEUE_OK);
    CHECK(st.oldest_age_ms == 0u && st.depth == 0u);
    /* Empty queue: any now is consistent. */
    CHECK(tx_queue_stats(q, 0u, &st) == TX_QUEUE_OK);
    CHECK(st.oldest_age_ms == 0u);

    /* Safety age participates in the same now-consistency check. */
    fill_pattern(in, 2u, 9u);
    CHECK(tx_queue_safety_enqueue(q, in, 2u, 200u) == TX_QUEUE_OK);
    CHECK(tx_queue_stats(q, 150u, &st) == TX_QUEUE_ERR_TIME);
    CHECK(tx_queue_stats(q, 200u, &st) == TX_QUEUE_OK);
    CHECK(st.safety_age_ms == 0u && st.oldest_age_ms == 0u);
    CHECK(tx_queue_stats(q, 260u, &st) == TX_QUEUE_OK);
    CHECK(st.safety_age_ms == 60u);
    CHECK(q_guard_ok() && g_guard_ok());
}

/* ---- stats now-check vs newest pending record (regression) ---- */

static void test_stats_newest_pending(void)
{
    tx_queue_t *q = q_new();
    tx_queue_stats_t st;
    tx_queue_stats_t sentinel;
    uint8_t in[4];
    uint8_t out[4];
    size_t olen;
    uint64_t ot;
    tx_queue_prio_t op;

    g_new();
    CHECK(tx_queue_init(q, G.pool, 64u, 4u) == TX_QUEUE_OK);
    fill_pattern(in, 2u, 1u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 2u, 100u) ==
          TX_QUEUE_OK);
    fill_pattern(in, 2u, 2u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_CONTROL, in, 2u, 101u) ==
          TX_QUEUE_OK);

    /* Coordinator probe: LIVE@100 then CONTROL@101. now=100 is older than
     * the newest pending record, so stats must fail and leave the output
     * snapshot untouched (the old head-only check wrongly returned OK). */
    memset(&st, OUT_SENTINEL, sizeof(st));
    memset(&sentinel, OUT_SENTINEL, sizeof(sentinel));
    CHECK(tx_queue_stats(q, 100u, &st) == TX_QUEUE_ERR_TIME);
    CHECK_BYTES_EQ(&st, &sentinel, sizeof(st));
    CHECK(tx_queue_stats(q, 101u, &st) == TX_QUEUE_OK);
    CHECK(st.depth == 2u && st.oldest_age_ms == 1u);

    /* Priority dequeue removes CONTROL@101; LIVE@100 remains. stats(100)
     * must now SUCCEED: the check follows pending records, not the
     * historical enqueue watermark (which is still 101). */
    CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
          TX_QUEUE_OK);
    CHECK(op == TX_QUEUE_PRIO_CONTROL && ot == 101u);
    CHECK(pattern_ok(out, olen, 2u));
    CHECK(tx_queue_stats(q, 100u, &st) == TX_QUEUE_OK);
    CHECK(st.depth == 1u && st.oldest_age_ms == 0u);
    memset(&st, OUT_SENTINEL, sizeof(st));
    CHECK(tx_queue_stats(q, 99u, &st) == TX_QUEUE_ERR_TIME);
    CHECK_BYTES_EQ(&st, &sentinel, sizeof(st));

    /* A pending safety record participates in the same now-check; once it
     * is drained, the older regular time is consistent again. */
    fill_pattern(in, 2u, 3u);
    CHECK(tx_queue_safety_enqueue(q, in, 2u, 200u) == TX_QUEUE_OK);
    memset(&st, OUT_SENTINEL, sizeof(st));
    CHECK(tx_queue_stats(q, 150u, &st) == TX_QUEUE_ERR_TIME);
    CHECK_BYTES_EQ(&st, &sentinel, sizeof(st));
    CHECK(tx_queue_safety_dequeue(q, out, sizeof(out), &olen, &ot) ==
          TX_QUEUE_OK);
    CHECK(ot == 200u);
    CHECK(tx_queue_stats(q, 100u, &st) == TX_QUEUE_OK);
    CHECK(st.depth == 1u && st.oldest_age_ms == 0u &&
          st.safety_pending == false);
    CHECK(q_guard_ok() && g_guard_ok());
}

/* ---------------- short caller output buffer ---------------- */

static void test_short_output(void)
{
    tx_queue_t *q = q_new();
    tx_queue_stats_t st;
    uint8_t in[8];
    uint8_t out[8];
    size_t olen;
    uint64_t ot;
    tx_queue_prio_t op;

    g_new();
    CHECK(tx_queue_init(q, G.pool, 64u, 4u) == TX_QUEUE_OK);
    fill_pattern(in, 8u, 9u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 8u, 5u) ==
          TX_QUEUE_OK);
    fill_pattern(in, 3u, 8u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_CONTROL, in, 3u, 6u) ==
          TX_QUEUE_OK);

    /* Winner is the 3-byte control record; a 2-byte buffer must not
     * consume or alter anything. */
    memset(out, OUT_SENTINEL, sizeof(out));
    olen = SIZE_MAX;
    ot = UINT64_MAX;
    op = (tx_queue_prio_t)99;
    pool_snapshot();
    CHECK(tx_queue_dequeue(q, out, 2u, &olen, &ot, &op) ==
          TX_QUEUE_ERR_SHORT_BUF);
    CHECK(olen == SIZE_MAX && ot == UINT64_MAX && op == (tx_queue_prio_t)99);
    CHECK(out[0] == OUT_SENTINEL && out[7] == OUT_SENTINEL);
    CHECK(pool_unchanged());
    CHECK(tx_queue_stats(q, 10u, &st) == TX_QUEUE_OK);
    CHECK(st.depth == 2u && st.bytes == 11u && st.dequeued_total == 0u);

    CHECK(tx_queue_dequeue(q, out, 3u, &olen, &ot, &op) == TX_QUEUE_OK);
    CHECK(olen == 3u && pattern_ok(out, olen, 8u));
    /* Exact-size and larger buffers both work for the 8-byte live record. */
    CHECK(tx_queue_dequeue(q, out, 7u, &olen, &ot, &op) ==
          TX_QUEUE_ERR_SHORT_BUF);
    CHECK(tx_queue_dequeue(q, out, 8u, &olen, &ot, &op) == TX_QUEUE_OK);
    CHECK(olen == 8u && pattern_ok(out, olen, 9u));
    memset(out, OUT_SENTINEL, sizeof(out));
    olen = SIZE_MAX;
    CHECK(tx_queue_dequeue(q, out, 0u, &olen, &ot, &op) ==
          TX_QUEUE_ERR_EMPTY);
    CHECK(olen == SIZE_MAX && out[0] == OUT_SENTINEL);
    CHECK(q_guard_ok() && g_guard_ok());
}

/* ---------------- equal bytes are distinct samples ---------------- */

static void test_duplicate_samples(void)
{
    tx_queue_t *q = q_new();
    tx_queue_stats_t st;
    static const uint8_t payload[3] = { 0xAAu, 0xBBu, 0xCCu };
    uint8_t out[3];
    size_t olen;
    uint64_t ot;
    tx_queue_prio_t op;
    unsigned i;
    static const uint64_t times[5] = { 10u, 11u, 12u, 13u, 13u };

    g_new();
    CHECK(tx_queue_init(q, G.pool, 64u, 8u) == TX_QUEUE_OK);
    for (i = 0u; i < 5u; i++) {
        CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, payload, 3u,
                               times[i]) == TX_QUEUE_OK);
    }
    CHECK(tx_queue_stats(q, 20u, &st) == TX_QUEUE_OK);
    CHECK(st.depth == 5u && st.bytes == 15u && st.enqueued_total == 5u);
    for (i = 0u; i < 5u; i++) {
        CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
              TX_QUEUE_OK);
        CHECK(olen == 3u && ot == times[i]);
        CHECK_BYTES_EQ(out, payload, 3u);
    }
    CHECK(tx_queue_stats(q, 20u, &st) == TX_QUEUE_OK);
    CHECK(st.depth == 0u && st.dequeued_total == 5u);
    CHECK(q_guard_ok() && g_guard_ok());
}

/* ---------------- capacity reuse and ring wrap ---------------- */

static void test_capacity_reuse(void)
{
    tx_queue_t *q = q_new();
    tx_queue_stats_t st;
    uint8_t in[8];
    uint8_t out[8];
    size_t olen;
    uint64_t ot;
    tx_queue_prio_t op;
    unsigned i;

    g_new();
    CHECK(tx_queue_init(q, G.pool, 8u, 2u) == TX_QUEUE_OK);
    for (i = 0u; i < 200u; i++) {
        size_t la = 1u + (i % 4u);
        size_t lb = 1u + ((i + 1u) % 4u);
        uint64_t t = 1000u + i * 3u;
        fill_pattern(in, la, (uint8_t)i);
        CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, la, t) ==
              TX_QUEUE_OK);
        fill_pattern(in, lb, (uint8_t)(i + 100u));
        CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, lb, t + 1u) ==
              TX_QUEUE_OK);
        CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
              TX_QUEUE_OK);
        CHECK(olen == la && ot == t && pattern_ok(out, olen, (uint8_t)i));
        CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
              TX_QUEUE_OK);
        CHECK(olen == lb && ot == t + 1u &&
              pattern_ok(out, olen, (uint8_t)(i + 100u)));
        if ((i % 32u) == 0u) {
            CHECK(q_guard_ok() && g_guard_ok());
        }
    }
    CHECK(tx_queue_stats(q, 5000u, &st) == TX_QUEUE_OK);
    CHECK(st.depth == 0u && st.bytes == 0u);
    CHECK(st.enqueued_total == 400u && st.dequeued_total == 400u);

    /* Non-head dequeue path: control wins from the middle/tail of the ring
     * while older live records stay queued, repeatedly across the wrap. */
    for (i = 0u; i < 200u; i++) {
        uint64_t t = 10000u + i * 4u;
        fill_pattern(in, 2u, (uint8_t)i);
        CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 2u, t) ==
              TX_QUEUE_OK);
        fill_pattern(in, 2u, (uint8_t)(i + 50u));
        CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 2u, t + 1u) ==
              TX_QUEUE_OK);
        /* record cap is 2: a control enqueue now must fail BUSY... */
        CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_CONTROL, in, 1u, t + 2u) ==
              TX_QUEUE_ERR_BUSY);
        /* ...so drain one live first, then admit the control behind one
         * remaining live record and dequeue it from a non-head position. */
        CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
              TX_QUEUE_OK);
        CHECK(ot == t);
        fill_pattern(in, 1u, (uint8_t)(i + 150u));
        CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_CONTROL, in, 1u, t + 2u) ==
              TX_QUEUE_OK);
        CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
              TX_QUEUE_OK);
        CHECK(olen == 1u && op == TX_QUEUE_PRIO_CONTROL && ot == t + 2u &&
              pattern_ok(out, olen, (uint8_t)(i + 150u)));
        CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
              TX_QUEUE_OK);
        CHECK(olen == 2u && ot == t + 1u &&
              pattern_ok(out, olen, (uint8_t)(i + 50u)));
    }

    /* Re-init clears everything and rebinds capacity to the same storage. */
    CHECK(tx_queue_init(q, G.pool, 16u, 3u) == TX_QUEUE_OK);
    CHECK(tx_queue_stats(q, 0u, &st) == TX_QUEUE_OK);
    CHECK(st.depth == 0u && st.enqueued_total == 0u &&
          st.rejected_busy_control == 0u);
    CHECK(st.record_cap == 3u && st.byte_cap == 16u);
    fill_pattern(in, 5u, 7u);
    CHECK(tx_queue_enqueue(q, TX_QUEUE_PRIO_LIVE, in, 5u, 1u) ==
          TX_QUEUE_OK);
    CHECK(tx_queue_dequeue(q, out, sizeof(out), &olen, &ot, &op) ==
          TX_QUEUE_OK);
    CHECK(olen == 5u && pattern_ok(out, olen, 7u));
    CHECK(q_guard_ok() && g_guard_ok());
}

/* ---------------- long mixed cycles vs reference model ---------------- */

typedef struct {
    size_t len;
    uint8_t prio;
    uint64_t t;
    uint8_t seed;
} model_rec_t;

typedef struct {
    model_rec_t rec[TX_QUEUE_MAX_RECORDS];
    size_t count;
    size_t bytes;
    size_t record_cap;
    size_t byte_cap;
    uint64_t last_t;
    bool has_t;
    bool saf_used;
    size_t saf_len;
    uint64_t saf_t;
    uint8_t saf_seed;
    uint64_t last_saf_t;
    bool has_saf_t;
    uint64_t enq_total;
    uint64_t deq_total;
    uint64_t saf_enq_total;
    uint64_t saf_deq_total;
    uint32_t rej_busy;
    uint32_t rej_live;
    uint32_t rej_saf;
    uint32_t rej_invalid;
    uint32_t rej_time;
    uint32_t rej_over;
} model_t;

static void model_reset(model_t *m, size_t record_cap, size_t byte_cap)
{
    memset(m, 0, sizeof(*m));
    m->record_cap = record_cap;
    m->byte_cap = byte_cap;
}

static tx_queue_status_t model_enqueue(model_t *m, uint8_t prio, size_t len,
                                       uint64_t t, uint8_t seed)
{
    if (len == 0u) {
        m->rej_invalid++;
        return TX_QUEUE_ERR_ARGS;
    }
    if (len > m->byte_cap) {
        m->rej_over++;
        return TX_QUEUE_ERR_OVERSIZE;
    }
    if (m->has_t && t < m->last_t) {
        m->rej_time++;
        return TX_QUEUE_ERR_TIME;
    }
    if (m->count == m->record_cap || len > m->byte_cap - m->bytes) {
        if (prio == (uint8_t)TX_QUEUE_PRIO_CONTROL) {
            m->rej_busy++;
            return TX_QUEUE_ERR_BUSY;
        }
        m->rej_live++;
        return TX_QUEUE_ERR_LIVE_FULL;
    }
    m->rec[m->count].len = len;
    m->rec[m->count].prio = prio;
    m->rec[m->count].t = t;
    m->rec[m->count].seed = seed;
    m->count++;
    m->bytes += len;
    m->last_t = t;
    m->has_t = true;
    m->enq_total++;
    return TX_QUEUE_OK;
}

static size_t model_winner(const model_t *m)
{
    size_t best = 0u;
    size_t i;
    for (i = 1u; i < m->count; i++) {
        if (m->rec[i].prio < m->rec[best].prio) {
            best = i;
        }
    }
    return best;
}

static tx_queue_status_t model_dequeue(model_t *m, size_t out_cap,
                                       model_rec_t *win)
{
    size_t best;
    size_t i;
    if (m->count == 0u) {
        return TX_QUEUE_ERR_EMPTY;
    }
    best = model_winner(m);
    if (out_cap < m->rec[best].len) {
        return TX_QUEUE_ERR_SHORT_BUF;
    }
    *win = m->rec[best];
    for (i = best; i + 1u < m->count; i++) {
        m->rec[i] = m->rec[i + 1u];
    }
    m->count--;
    m->bytes -= win->len;
    m->deq_total++;
    return TX_QUEUE_OK;
}

static tx_queue_status_t model_safety_enqueue(model_t *m, size_t len,
                                              uint64_t t, uint8_t seed)
{
    if (len == 0u) {
        m->rej_invalid++;
        return TX_QUEUE_ERR_ARGS;
    }
    if (len > TX_QUEUE_SAFETY_PAYLOAD_MAX) {
        m->rej_over++;
        return TX_QUEUE_ERR_OVERSIZE;
    }
    if (m->has_saf_t && t < m->last_saf_t) {
        m->rej_time++;
        return TX_QUEUE_ERR_TIME;
    }
    if (m->saf_used) {
        m->rej_saf++;
        return TX_QUEUE_ERR_SAFETY_BUSY;
    }
    m->saf_used = true;
    m->saf_len = len;
    m->saf_t = t;
    m->saf_seed = seed;
    m->last_saf_t = t;
    m->has_saf_t = true;
    m->saf_enq_total++;
    return TX_QUEUE_OK;
}

static tx_queue_status_t model_safety_dequeue(model_t *m, size_t out_cap,
                                              model_rec_t *win)
{
    if (!m->saf_used) {
        return TX_QUEUE_ERR_EMPTY;
    }
    if (out_cap < m->saf_len) {
        return TX_QUEUE_ERR_SHORT_BUF;
    }
    win->len = m->saf_len;
    win->prio = 0u;
    win->t = m->saf_t;
    win->seed = m->saf_seed;
    m->saf_used = false;
    m->saf_len = 0u;
    m->saf_deq_total++;
    return TX_QUEUE_OK;
}

static void compare_stats(const tx_queue_t *q, const model_t *m,
                          uint64_t now)
{
    tx_queue_stats_t st;
    CHECK(tx_queue_stats(q, now, &st) == TX_QUEUE_OK);
    CHECK(st.depth == m->count);
    CHECK(st.bytes == m->bytes);
    CHECK(st.record_cap == m->record_cap);
    CHECK(st.byte_cap == m->byte_cap);
    CHECK(st.safety_pending == m->saf_used);
    CHECK(st.oldest_age_ms == (m->count > 0u ? now - m->rec[0].t : 0u));
    CHECK(st.safety_age_ms == (m->saf_used ? now - m->saf_t : 0u));
    CHECK(st.enqueued_total == m->enq_total);
    CHECK(st.dequeued_total == m->deq_total);
    CHECK(st.safety_enqueued_total == m->saf_enq_total);
    CHECK(st.safety_dequeued_total == m->saf_deq_total);
    CHECK(st.rejected_busy_control == m->rej_busy);
    CHECK(st.rejected_full_live == m->rej_live);
    CHECK(st.rejected_safety_busy == m->rej_saf);
    CHECK(st.rejected_invalid == m->rej_invalid);
    CHECK(st.rejected_time == m->rej_time);
    CHECK(st.rejected_oversize == m->rej_over);
}

/* The pool must always equal the model payloads concatenated in order. */
static void check_pool_image(const model_t *m)
{
    static uint8_t image[POOL_MAX];
    size_t off = 0u;
    size_t i;
    for (i = 0u; i < m->count; i++) {
        fill_pattern(image + off, m->rec[i].len, m->rec[i].seed);
        off += m->rec[i].len;
    }
    CHECK(off == m->bytes);
    CHECK(memcmp(G.pool, image, m->bytes) == 0);
}

static void long_phase(size_t record_cap, size_t byte_cap, unsigned steps,
                       uint32_t rng_seed)
{
    tx_queue_t *q = q_new();
    model_t m;
    model_rec_t win;
    uint8_t in[512];
    uint8_t out[512];
    uint32_t rng = rng_seed;
    uint64_t clock = 1000u;
    unsigned step;

    g_new();
    CHECK(tx_queue_init(q, G.pool, byte_cap, record_cap) == TX_QUEUE_OK);
    model_reset(&m, record_cap, byte_cap);

    for (step = 0u; step < steps; step++) {
        unsigned op;
        tx_queue_status_t want;
        tx_queue_status_t got;
        size_t olen;
        uint64_t ot;
        tx_queue_prio_t oprio;
        size_t len;
        uint64_t t;
        uint8_t seed;
        size_t cap;

        rng = rng * 1664525u + 1013904223u;
        clock += (rng >> 16) % 7u; /* monotonic, sometimes stands still */
        op = (rng >> 8) % 100u;
        seed = (uint8_t)(rng >> 24);

        if (op < 60u) {
            /* regular enqueue: live 0..39, control 40..59 */
            tx_queue_prio_t prio =
                (op < 40u) ? TX_QUEUE_PRIO_LIVE : TX_QUEUE_PRIO_CONTROL;
            len = 1u + (rng >> 4) % 40u;
            if (((rng >> 13) % 25u) == 0u) {
                len = byte_cap + 1u; /* oversize probe */
            }
            t = clock;
            if (((rng >> 12) % 20u) == 0u && m.has_t && m.last_t > 0u) {
                t = m.last_t - 1u; /* backwards-time probe */
            }
            fill_pattern(in, len < sizeof(in) ? len : sizeof(in), seed);
            want = model_enqueue(&m, (uint8_t)prio, len, t, seed);
            pool_snapshot();
            got = tx_queue_enqueue(q, prio, in, len, t);
            CHECK(got == want);
            if (got != TX_QUEUE_OK) {
                CHECK(pool_unchanged());
            }
        } else if (op < 70u) {
            /* safety enqueue */
            len = 1u + (rng >> 4) % 80u; /* sometimes > 64: oversize */
            t = clock;
            if (((rng >> 12) % 17u) == 0u && m.has_saf_t &&
                m.last_saf_t > 0u) {
                t = m.last_saf_t - 1u;
            }
            fill_pattern(in, len < sizeof(in) ? len : sizeof(in), seed);
            want = model_safety_enqueue(&m, len, t, seed);
            pool_snapshot();
            got = tx_queue_safety_enqueue(q, in, len, t);
            CHECK(got == want);
            if (got != TX_QUEUE_OK) {
                CHECK(pool_unchanged());
            }
        } else if (op < 90u) {
            /* regular dequeue, occasionally with a too-small buffer */
            cap = sizeof(out);
            if (m.count > 0u && ((rng >> 5) % 8u) == 0u) {
                cap = m.rec[model_winner(&m)].len - 1u;
            }
            want = model_dequeue(&m, cap, &win);
            memset(out, OUT_SENTINEL, sizeof(out));
            olen = SIZE_MAX;
            ot = UINT64_MAX;
            oprio = (tx_queue_prio_t)99;
            pool_snapshot();
            got = tx_queue_dequeue(q, out, cap, &olen, &ot, &oprio);
            CHECK(got == want);
            if (got == TX_QUEUE_OK) {
                CHECK(olen == win.len);
                CHECK(ot == win.t);
                CHECK(oprio == (tx_queue_prio_t)win.prio);
                CHECK(pattern_ok(out, olen, win.seed));
            } else {
                CHECK(olen == SIZE_MAX && ot == UINT64_MAX);
                CHECK(oprio == (tx_queue_prio_t)99);
                CHECK(out[0] == OUT_SENTINEL);
                CHECK(pool_unchanged());
            }
        } else if (op < 95u) {
            /* safety dequeue, occasionally with a too-small buffer */
            cap = sizeof(out);
            if (m.saf_used && ((rng >> 5) % 6u) == 0u) {
                cap = m.saf_len - 1u;
            }
            want = model_safety_dequeue(&m, cap, &win);
            memset(out, OUT_SENTINEL, sizeof(out));
            olen = SIZE_MAX;
            ot = UINT64_MAX;
            got = tx_queue_safety_dequeue(q, out, cap, &olen, &ot);
            CHECK(got == want);
            if (got == TX_QUEUE_OK) {
                CHECK(olen == win.len);
                CHECK(ot == win.t);
                CHECK(pattern_ok(out, olen, win.seed));
            } else {
                CHECK(olen == SIZE_MAX && ot == UINT64_MAX);
                CHECK(out[0] == OUT_SENTINEL);
            }
        }
        /* op 95..99: stats-only step; every step validates the snapshot. */

        compare_stats(q, &m, clock + 1000u);
        check_pool_image(&m);
        if ((step % 256u) == 0u) {
            CHECK(q_guard_ok() && g_guard_ok());
        }
    }
    CHECK(q_guard_ok() && g_guard_ok());
    printf("long phase cap=%zu bytes=%zu steps=%u: depth=%zu enq=%llu "
           "deq=%llu busy=%u live_full=%u saf_busy=%u invalid=%u time=%u "
           "oversize=%u\n",
           record_cap, byte_cap, steps, m.count,
           (unsigned long long)m.enq_total, (unsigned long long)m.deq_total,
           m.rej_busy, m.rej_live, m.rej_saf, m.rej_invalid, m.rej_time,
           m.rej_over);
}

static void test_long_mixed(void)
{
    long_phase(16u, 512u, 20000u, 0x12345678u);
    long_phase(TX_QUEUE_DEFAULT_RECORDS, 4096u, 20000u, 0xDEADBEEFu);
}

/* ---------------- names and compile-time pins ---------------- */

static void test_names(void)
{
    CHECK(strcmp(tx_queue_status_str(TX_QUEUE_OK), "OK") == 0);
    CHECK(strcmp(tx_queue_status_str(TX_QUEUE_ERR_NULL), "ERR_NULL") == 0);
    CHECK(strcmp(tx_queue_status_str(TX_QUEUE_ERR_ARGS), "ERR_ARGS") == 0);
    CHECK(strcmp(tx_queue_status_str(TX_QUEUE_ERR_TIME), "ERR_TIME") == 0);
    CHECK(strcmp(tx_queue_status_str(TX_QUEUE_ERR_OVERSIZE),
                 "ERR_OVERSIZE") == 0);
    CHECK(strcmp(tx_queue_status_str(TX_QUEUE_ERR_BUSY), "ERR_BUSY") == 0);
    CHECK(strcmp(tx_queue_status_str(TX_QUEUE_ERR_LIVE_FULL),
                 "ERR_LIVE_FULL") == 0);
    CHECK(strcmp(tx_queue_status_str(TX_QUEUE_ERR_SAFETY_BUSY),
                 "ERR_SAFETY_BUSY") == 0);
    CHECK(strcmp(tx_queue_status_str(TX_QUEUE_ERR_EMPTY), "ERR_EMPTY") == 0);
    CHECK(strcmp(tx_queue_status_str(TX_QUEUE_ERR_SHORT_BUF),
                 "ERR_SHORT_BUF") == 0);
    CHECK(tx_queue_status_str((tx_queue_status_t)99) != NULL);
}

/* §9.3 bounds pinned at compile time (negative array size breaks drift). */
typedef char w3_max_records_ok[(TX_QUEUE_MAX_RECORDS == 128u) ? 1 : -1];
typedef char w3_default_ok[(TX_QUEUE_DEFAULT_RECORDS == 128u) ? 1 : -1];
typedef char w3_safety_max_ok[(TX_QUEUE_SAFETY_PAYLOAD_MAX == 64u) ? 1 : -1];

int main(void)
{
    test_init();
    test_fifo_live();
    test_priority();
    test_record_full();
    test_byte_full();
    test_safety_slot();
    test_invalid_no_mutation();
    test_time();
    test_stats_newest_pending();
    test_short_output();
    test_duplicate_samples();
    test_capacity_reuse();
    test_long_mixed();
    test_names();

    printf("sizeof(tx_queue_t)=%zu bytes, sizeof(tx_queue_rec_t)=%zu bytes "
           "(regular byte pool is caller-owned)\n",
           sizeof(tx_queue_t), sizeof(tx_queue_rec_t));
    printf("%d checks, %d failed\n", s_run, s_fail);
    if (s_fail == 0) {
        printf("TX_QUEUE HOST TESTS: PASS\n");
    }
    return s_fail == 0 ? 0 : 1;
}