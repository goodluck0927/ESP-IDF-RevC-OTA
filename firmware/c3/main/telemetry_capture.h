/*
 * telemetry_capture - W4 acquisition bridge from bus_task samples into
 * the real-time send path (design 系统设计文档.md §6.2/§6.3/§9.2/§9.3,
 * docs/project-status.md). SCOPE: a portable C17 bridge that
 *
 *   1. hands out the GLOBAL boot sequence for every device-produced
 *      message of ONE gateway boot (caller-owned shared telemetry_seq_t;
 *      later status/inventory builders reuse telemetry_seq_next() on the
 *      SAME state so every message interleaves one strictly increasing
 *      sequence — no wraparound, no duplicates, bounded by the JS
 *      safe-integer range);
 *   2. resolves trusted UTC per sample by mapping the sample's monotonic
 *      captured_ms through a caller-injected mapping callback; with no
 *      trusted clock the record carries timestamp_ms null and
 *      clock_synced=false. Offline handoff keeps the ORIGINAL capture
 *      instant and its mapped UTC — the current time is never
 *      substituted (§9.3 不把离线时间替换成当前时间);
 *   3. encodes each valid sample with the ACCEPTED telemetry_json
 *      encoder into a module-provided fixed-size buffer (no heap, no
 *      disk, no waiting, no networking), and
 *   4. copies the record through the ACCEPTED tx_queue LIVE lane at the
 *      caller's monotonic completed_ms (the same timebase bus_task
 *      supplied; the queue's own monotonic contract then spans every
 *      lane). When the live lane refuses with TX_QUEUE_ERR_LIVE_FULL or
 *      the caller reports the link offline, the SAME allocated seq and
 *      capture metadata are re-encoded with replayed=true and handed to
 *      an injected bounded offline-cache callback together with the
 *      ORIGINAL captured_ms.
 *
 * NOT SCOPE: the offline cache itself (§9.3 persistence, drop-oldest and
 * replay pacing), MQTT/PUBACK ownership, NVS/Flash, and any RTOS task or
 * startup wiring. The cache callback receives BORROWED bytes and must
 * copy them immediately and return a typed result without waiting.
 *
 * OWNERSHIP & SERIALIZATION (external contract):
 *   - every telemetry_capture_t, the shared telemetry_seq_t, the
 *     tx_queue_t and all configuration pointers are caller-owned and
 *     must outlive the bridge until re-init;
 *   - all calls on one capture instance (and every allocation from its
 *     shared sequence, including status/inventory builders possibly on
 *     another task) must be externally serialized: same owner task, or
 *     one caller lock covering the capture instance AND the shared
 *     sequence (cross-task handoff must happen through that lock);
 *   - link_online is read once per sample through a caller-owned word;
 *     the connection layer may update it between serialized calls;
 *   - the sink is bounded and nonblocking: it calls only the encoder,
 *     the queue and the injected callbacks.
 *
 * RESULT & SIDE-EFFECT DECLARATION (original interface codes):
 *   telemetry_capture_sink() maps, per sample:
 *   - BUS_TASK_SINK_OK — TX_QUEUE_OK on the LIVE lane, or the offline
 *     cache returned CACHE_OK (counted live_enqueued/offline_enqueued);
 *     exactly one global seq was consumed.
 *   - BUS_TASK_SINK_FULL — the live lane returned
 *     TX_QUEUE_ERR_LIVE_FULL and the cache refused CACHE_FULL, or an
 *     offline handoff was required but no cache is injected
 *     (offline_absent). The queue rejection stays visible in the
 *     queue's own rej_full_live counter.
 *   - BUS_TASK_SINK_ERROR — every anomaly, each counted in its OWN
 *     class and NEVER reported as offline success: telemetry_json
 *     ERR_META (encode_meta_errors) / ERR_SAMPLE (encode_sample_errors)
 *     / anything else (encode_other_errors), tx_queue
 *     ERR_TIME/ERR_NULL/ERR_ARGS/ERR_OVERSIZE (queue_errors), cache
 *     CACHE_ERROR (offline_rejected_error), global sequence exhausted
 *     at 2^53-1 (seq_exhausted; the allocator never wraps), and
 *     NULL/uninitialized inputs (input_errors; uncountable when no
 *     state exists). A sample refused after allocation keeps its
 *     consumed seq — values are never reused, so no duplicate
 *     message_id can ever appear.
 *
 * OBSERVABILITY: telemetry_capture_stats() snapshots the delivery
 * counters plus labeled composition/period estimates (completed_ms minus
 * captured_ms at bridge entry, and the gap between consecutive sink
 * invocations). These are NOT read-to-enqueue latency; the W3 20 ms
 * sample-to-queue budget (workplan A22) is not claimed here.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_TELEMETRY_CAPTURE_H
#define FW_TELEMETRY_CAPTURE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "bus_task.h"       /* bus_task_sample_t / sink result codes */
#include "telemetry_json.h" /* accepted encoder + JS safe bound */
#include "tx_queue.h"       /* accepted live queue */

#ifdef __cplusplus
extern "C" {
#endif

/* ---- global boot sequence (shared by every message of one boot) ---- */

/* Caller-owned shared state for ONE gateway boot. Publish the struct in
 * the header so hosts and target code embed it where the boot owns it;
 * every allocation must be externally serialized (see above). */
typedef struct {
    uint64_t next;      /* next seq to hand out; 1 after init */
    uint64_t allocated; /* successful allocations since init */
} telemetry_seq_t;

/* Reset the shared sequence to its first value (1). */
void telemetry_seq_init(telemetry_seq_t *s);

/* REUSABLE global sequence allocation, also for later status/inventory
 * message builders of the same boot. On success *out receives a value
 * in 1..2^53-1, strictly increasing per state, and the state advances.
 * Returns false WITHOUT any mutation when the arguments are NULL, the
 * state looks uninitialized (next == 0) or the JS safe-integer range is
 * exhausted — the sequence NEVER wraps and values are never reused. */
bool telemetry_seq_next(telemetry_seq_t *s, uint64_t *out);

/* ---- trusted UTC time mapping (captured_ms -> UTC milliseconds) ---- */

/* Caller-injected mapping. Return true and write *utc_ms_out (<= JS
 * safe-integer bound; larger results are refused by the encoder and
 * classified as encode_meta_errors) when the capture instant has a
 * trusted UTC; return false when it must be reported as unsynced. */
typedef bool (*telemetry_time_map_fn)(void *ctx, uint64_t captured_ms,
                                      uint64_t *utc_ms_out);

/* Reusable linear mapping a caller may install via time_map =
 * telemetry_clock_linear_map, time_ctx = &telemetry_clock_linear_t:
 * trusted only after an explicit sync anchor; pre-sync captures map to
 * false (they were captured while the device had no trusted clock and
 * are NEVER back-dated), and arithmetic that would exceed the JS
 * safe-integer bound maps to false instead of wrapping. */
typedef struct {
    bool trusted;          /* false until an anchor is set */
    uint64_t sync_uptime_ms; /* monotonic instant of the anchor */
    uint64_t sync_utc_ms;    /* trusted UTC at that instant */
} telemetry_clock_linear_t;

void telemetry_clock_linear_init(telemetry_clock_linear_t *c);
void telemetry_clock_linear_sync(telemetry_clock_linear_t *c,
                                 uint64_t uptime_ms, uint64_t utc_ms);
bool telemetry_clock_linear_map(void *ctx, uint64_t captured_ms,
                                uint64_t *utc_ms_out);

/* ---- injected bounded offline cache ---- */

typedef enum {
    TELEMETRY_CAPTURE_CACHE_OK = 0, /* payload accepted (copied) */
    TELEMETRY_CAPTURE_CACHE_FULL,   /* bounded cache full (caller policy
                                     * decides drop-oldest; refused here) */
    TELEMETRY_CAPTURE_CACHE_ERROR,  /* diagnostic refusal */
} telemetry_capture_cache_result_t;

/* The callback receives the completed replayed=true record as BORROWED
 * scratch bytes valid ONLY for the duration of the call: copy them
 * immediately, never store the pointer, never wait on disk/network.
 * captured_ms is the ORIGINAL monotonic capture instant (never replaced
 * by the current time). */
typedef telemetry_capture_cache_result_t (*telemetry_capture_cache_fn)(
    void *ctx, const uint8_t *payload, size_t len, uint64_t captured_ms);

/* ---- bridge results (init/stats level) ---- */

typedef enum {
    TELEMETRY_CAPTURE_OK = 0,
    TELEMETRY_CAPTURE_ERR_NULL,  /* required pointer was NULL */
    TELEMETRY_CAPTURE_ERR_ARGS,  /* invalid configuration */
    TELEMETRY_CAPTURE_ERR_STATE, /* not initialized */
} telemetry_capture_status_t;

const char *telemetry_capture_status_str(telemetry_capture_status_t st);

/* ---- configuration (all pointers caller-owned, must outlive tc) ---- */

typedef struct {
    telemetry_seq_t *seq;      /* REQUIRED shared boot sequence */
    const char *gateway_id;    /* REQUIRED; deep-validated per encode */
    const char *boot_id;       /* REQUIRED; deep-validated per encode */
    const char *profile_version; /* REQUIRED; deep-validated per encode */
    tx_queue_t *queue;         /* REQUIRED live queue (LIVE lane) */
    const bool *link_online;   /* OPTIONAL; NULL = link assumed online */
    telemetry_time_map_fn time_map; /* OPTIONAL; NULL = never synced */
    void *time_ctx;
    telemetry_capture_cache_fn offline; /* OPTIONAL; needed for handoff */
    void *offline_ctx;
} telemetry_capture_config_t;

/* ---- bounded measured timing reservoir ---- */

/* Exact nearest-rank P50/P95 from the most recent retained observations.
 * Values and sums are saturated at the JavaScript safe-integer bound;
 * backward stamps and duration overflow are counted, never wrapped. */
#define TELEMETRY_TIMING_WINDOW 16u
#define TELEMETRY_TIMING_JS_MAX 9007199254740991ULL

typedef struct {
    uint64_t samples[TELEMETRY_TIMING_WINDOW];
    uint16_t retained;
    uint16_t head;
    uint64_t total_samples;
    uint64_t sum_ms;
    uint64_t max_ms;
    uint64_t last_ms;
    uint64_t last_start_ms;
    uint64_t last_complete_ms;
    uint64_t last_enqueue_ms;
    bool has_last;
    bool saturated;
    uint64_t anomalies;
} telemetry_timing_window_t;

typedef struct {
    uint64_t total_samples;
    uint16_t retained_samples;
    uint64_t sum_ms;
    uint64_t max_ms;
    uint64_t last_ms;
    uint64_t last_start_ms;
    uint64_t last_complete_ms;
    uint64_t last_enqueue_ms;
    bool has_last;
    bool has_percentiles;
    uint64_t p50_ms;
    uint64_t p95_ms;
    bool saturated;
    uint64_t anomalies;
} telemetry_timing_stats_t;

void telemetry_timing_init(telemetry_timing_window_t *timing);
bool telemetry_timing_observe(telemetry_timing_window_t *timing,
                              uint64_t transaction_start_ms,
                              uint64_t transaction_complete_ms,
                              uint64_t enqueue_complete_ms);
bool telemetry_timing_stats(const telemetry_timing_window_t *timing,
                            telemetry_timing_stats_t *out);

/* ---- observability snapshot (all counters since init) ---- */

typedef struct {
    uint64_t live_enqueued;        /* tx_queue LIVE accepts */
    uint64_t live_full_handoffs;   /* LIVE_FULL -> offline handoff */
    uint64_t link_offline_handoffs;/* link offline -> handoff, queue skipped */
    uint64_t offline_enqueued;     /* cache CACHE_OK */
    uint64_t offline_rejected_full;   /* cache FULL -> SINK_FULL */
    uint64_t offline_rejected_error;  /* cache ERROR -> SINK_ERROR */
    uint64_t offline_absent;       /* handoff needed, no cache injected */
    uint64_t queue_errors;         /* tx_queue anomalies -> SINK_ERROR */
    uint64_t encode_meta_errors;   /* telemetry_json ERR_META */
    uint64_t encode_sample_errors; /* telemetry_json ERR_SAMPLE */
    uint64_t encode_other_errors;  /* defensive NULL/CAPACITY class */
    uint64_t seq_exhausted;        /* sequence at 2^53-1; never wraps */
    uint64_t input_errors;         /* NULL sample to the sink */
    uint64_t time_anomalies;       /* completed<captured or step backwards */
    /* Labeled HOST/COMPOSITION ESTIMATES (see header top): completed_ms
     * minus captured_ms is NOT read-to-enqueue latency and is never
     * reported under that name. */
    uint64_t composition_samples;
    uint64_t composition_sum_ms;
    uint64_t composition_max_ms;
    uint64_t last_composition_ms;
    bool has_last_composition;
    uint64_t last_completed_ms;
    bool has_last_completed;
    uint64_t last_gap_ms;      /* consecutive sink invocations */
    bool has_last_gap;
} telemetry_capture_stats_t;

/* ---- caller-owned bridge state ---- */

typedef struct {
    telemetry_capture_config_t cfg;
    telemetry_capture_stats_t stats;
    char enc[TELEMETRY_JSON_MAX_BYTES]; /* module-provided fixed scratch
                                         * buffer; borrowed by callbacks
                                         * only for the call duration */
    size_t enc_len;
    bool initialized;
} telemetry_capture_t;

/* Validate the configuration (pointers non-NULL, identity strings
 * non-empty; charset depth stays with the encoder per encode) and reset
 * all counters. No queue, cache or clock action runs here. On any error
 * *tc is completely untouched. Re-init is allowed and clears stats. */
telemetry_capture_status_t telemetry_capture_init(
    telemetry_capture_t *tc, const telemetry_capture_config_t *cfg);

/* The acquisition bridge, directly assignable to bus_task_sink_fn:
 *   bus_task_init(..., telemetry_capture_sink, tc, now);
 * Behavior, side effects and error classification per the header top;
 * bounded and nonblocking, never calls back into bus_task. */
bus_task_sink_result_t telemetry_capture_sink(void *ctx,
                                              const bus_task_sample_t *s);

telemetry_capture_status_t telemetry_capture_stats(
    const telemetry_capture_t *tc, telemetry_capture_stats_t *out);

#ifdef __cplusplus
}
#endif

#endif /* FW_TELEMETRY_CAPTURE_H */
