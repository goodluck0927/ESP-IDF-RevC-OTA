/*
 * telemetry_capture - acquisition bridge implementation.
 * See telemetry_capture.h for the design and result contract (§6.2/§6.3/
 * §9.2/§9.3, docs/project-status.md).
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "telemetry_capture.h"

#include <string.h>

const char *telemetry_capture_status_str(telemetry_capture_status_t st)
{
    switch (st) {
    case TELEMETRY_CAPTURE_OK:          return "OK";
    case TELEMETRY_CAPTURE_ERR_NULL:    return "ERR_NULL";
    case TELEMETRY_CAPTURE_ERR_ARGS:    return "ERR_ARGS";
    case TELEMETRY_CAPTURE_ERR_STATE:   return "ERR_STATE";
    default:                            return "ERR_UNKNOWN";
    }
}

/* ---- global boot sequence ---- */

void telemetry_seq_init(telemetry_seq_t *s)
{
    if (s == NULL) {
        return;
    }
    s->next = 1u;
    s->allocated = 0u;
}

bool telemetry_seq_next(telemetry_seq_t *s, uint64_t *out)
{
    if (s == NULL || out == NULL) {
        return false;
    }
    if (s->next == 0u) {
        return false; /* uninitialized: never hand out garbage */
    }
    if (s->next > TELEMETRY_JSON_JS_MAX) {
        return false; /* exhausted at 2^53-1; NO wraparound */
    }
    *out = s->next;
    s->next++;
    s->allocated++;
    return true;
}

/* ---- reusable linear UTC mapping ---- */

void telemetry_clock_linear_init(telemetry_clock_linear_t *c)
{
    if (c == NULL) {
        return;
    }
    memset(c, 0, sizeof(*c));
}

void telemetry_clock_linear_sync(telemetry_clock_linear_t *c,
                                 uint64_t uptime_ms, uint64_t utc_ms)
{
    if (c == NULL) {
        return;
    }
    c->trusted = true;
    c->sync_uptime_ms = uptime_ms;
    c->sync_utc_ms = utc_ms;
}

bool telemetry_clock_linear_map(void *ctx, uint64_t captured_ms,
                                uint64_t *utc_ms_out)
{
    telemetry_clock_linear_t *c = ctx;
    uint64_t delta;
    uint64_t utc;

    if (ctx == NULL || utc_ms_out == NULL) {
        return false;
    }
    /* Pre-anchor captures were taken without a trusted clock: they stay
     * unsynced forever (never back-dated, §6.2/§9.3). */
    if (!c->trusted || captured_ms < c->sync_uptime_ms) {
        return false;
    }
    /* Fail-closed representability: prove the anchor and the sum stay
     * within the JS safe-integer range BEFORE any addition, so an
     * out-of-range anchor or delta can never wrap into a plausible
     * small UTC value. */
    if (c->sync_utc_ms > TELEMETRY_JSON_JS_MAX) {
        return false; /* anchor itself out of range */
    }
    delta = captured_ms - c->sync_uptime_ms;
    if (delta > TELEMETRY_JSON_JS_MAX ||
        c->sync_utc_ms > TELEMETRY_JSON_JS_MAX - delta) {
        return false; /* sum would exceed the bound: refuse, no wrap */
    }
    utc = c->sync_utc_ms + delta;
    *utc_ms_out = utc;
    return true;
}

/* ---- init / observability ---- */

static bool cfg_valid(const telemetry_capture_config_t *c)
{
    return c->seq != NULL && c->queue != NULL && c->gateway_id != NULL &&
           c->boot_id != NULL && c->profile_version != NULL &&
           c->gateway_id[0] != '\0' && c->boot_id[0] != '\0' &&
           c->profile_version[0] != '\0';
}

telemetry_capture_status_t telemetry_capture_init(
    telemetry_capture_t *tc, const telemetry_capture_config_t *cfg)
{
    if (tc == NULL || cfg == NULL) {
        return TELEMETRY_CAPTURE_ERR_NULL;
    }
    if (!cfg_valid(cfg)) {
        return TELEMETRY_CAPTURE_ERR_ARGS;
    }
    memset(&tc->stats, 0, sizeof(tc->stats));
    tc->cfg = *cfg;
    tc->enc_len = 0u;
    tc->initialized = true;
    return TELEMETRY_CAPTURE_OK;
}

telemetry_capture_status_t telemetry_capture_stats(
    const telemetry_capture_t *tc, telemetry_capture_stats_t *out)
{
    if (tc == NULL || out == NULL) {
        return TELEMETRY_CAPTURE_ERR_NULL;
    }
    if (!tc->initialized) {
        return TELEMETRY_CAPTURE_ERR_STATE;
    }
    *out = tc->stats;
    return TELEMETRY_CAPTURE_OK;
}

/* ---- bridge core (serialized by contract; no reentrancy needed) ---- */

/* Encode one record for sample s with the global seq allocated by the
 * caller. On success tc->enc holds exactly tc->enc_len bytes. */
static telemetry_json_status_t encode_record(telemetry_capture_t *tc,
                                             const bus_task_sample_t *s,
                                             uint64_t seq,
                                             bool clock_synced,
                                             uint64_t utc_ms, bool replayed)
{
    telemetry_json_meta_t m;

    memset(&m, 0, sizeof(m));
    m.gateway_id = tc->cfg.gateway_id;
    m.boot_id = tc->cfg.boot_id;
    m.seq = seq;
    m.profile_version = tc->cfg.profile_version;
    m.clock_synced = clock_synced;
    m.timestamp_ms = utc_ms; /* read by the encoder only when synced */
    m.replayed = replayed;
    return telemetry_json_encode(&m, s, tc->enc, sizeof(tc->enc),
                                 &tc->enc_len);
}

/* Hand the CURRENT tc->enc record (replayed=true) to the injected
 * bounded cache with the ORIGINAL captured_ms. Never waits: the
 * callback copies immediately and returns a typed result. */
static bus_task_sink_result_t offline_handoff(telemetry_capture_t *tc,
                                              uint64_t captured_ms)
{
    telemetry_capture_cache_result_t r;

    if (tc->cfg.offline == NULL) {
        tc->stats.offline_absent++;
        return BUS_TASK_SINK_FULL;
    }
    r = tc->cfg.offline(tc->cfg.offline_ctx, (const uint8_t *)tc->enc,
                        tc->enc_len, captured_ms);
    if (r == TELEMETRY_CAPTURE_CACHE_OK) {
        tc->stats.offline_enqueued++;
        return BUS_TASK_SINK_OK;
    }
    if (r == TELEMETRY_CAPTURE_CACHE_FULL) {
        tc->stats.offline_rejected_full++;
        return BUS_TASK_SINK_FULL;
    }
    tc->stats.offline_rejected_error++;
    return BUS_TASK_SINK_ERROR;
}

/* Encodes the replayed=true variant of an ALREADY allocated capture
 * (same seq and capture metadata — only the flag changes) and hands it
 * to the offline cache. Any encoder failure here is classified exactly
 * like the online path (the encoder is pure: a replayed re-encode of an
 * already accepted sample+meta is deterministically accepted again, so
 * this path is purely defensive for LIVE_FULL and first-attempt for
 * link-offline). */
static bus_task_sink_result_t offline_encode_and_handoff(
    telemetry_capture_t *tc, const bus_task_sample_t *s, uint64_t seq,
    bool clock_synced, uint64_t utc_ms, uint64_t captured_ms)
{
    telemetry_json_status_t st;

    st = encode_record(tc, s, seq, clock_synced, utc_ms, true);
    if (st == TELEMETRY_JSON_OK) {
        return offline_handoff(tc, captured_ms);
    }
    if (st == TELEMETRY_JSON_ERR_META) {
        tc->stats.encode_meta_errors++;
    } else if (st == TELEMETRY_JSON_ERR_SAMPLE) {
        tc->stats.encode_sample_errors++;
    } else {
        tc->stats.encode_other_errors++;
    }
    return BUS_TASK_SINK_ERROR;
}

bus_task_sink_result_t telemetry_capture_sink(void *ctx,
                                              const bus_task_sample_t *s)
{
    telemetry_capture_t *tc = ctx;
    telemetry_json_status_t st;
    tx_queue_status_t qst;
    uint64_t seq = 0u;
    uint64_t utc_ms = 0u;
    bool clock_synced;
    uint64_t latency;
    uint64_t queue_at;

    if (tc == NULL || s == NULL) {
        if (tc != NULL) {
            tc->stats.input_errors++;
        }
        return BUS_TASK_SINK_ERROR;
    }
    if (!tc->initialized) {
        tc->stats.input_errors++;
        return BUS_TASK_SINK_ERROR;
    }

    /* Labeled composition-estimate observability (not the W3 budget). */
    if (s->completed_ms >= s->captured_ms) {
        latency = s->completed_ms - s->captured_ms;
        tc->stats.latency_samples++;
        tc->stats.latency_sum_ms += latency;
        if (latency > tc->stats.latency_max_ms) {
            tc->stats.latency_max_ms = latency;
        }
        tc->stats.last_latency_ms = latency;
        tc->stats.has_last_latency = true;
    } else {
        tc->stats.time_anomalies++;
    }
    if (tc->stats.has_last_completed &&
        s->completed_ms < tc->stats.last_completed_ms) {
        tc->stats.time_anomalies++; /* sink timebase stepped backwards */
    } else if (tc->stats.has_last_completed) {
        tc->stats.last_gap_ms = s->completed_ms - tc->stats.last_completed_ms;
        tc->stats.has_last_gap = true;
    }
    tc->stats.last_completed_ms = s->completed_ms;
    tc->stats.has_last_completed = true;

    /* One shared global seq per capture (status/inventory interleave
     * through telemetry_seq_next on the SAME state). */
    if (!telemetry_seq_next(tc->cfg.seq, &seq)) {
        if (tc->cfg.seq->next > TELEMETRY_JSON_JS_MAX) {
            tc->stats.seq_exhausted++; /* never wraps, never reused */
        } else {
            tc->stats.input_errors++;
        }
        return BUS_TASK_SINK_ERROR;
    }

    clock_synced = false;
    if (tc->cfg.time_map != NULL) {
        clock_synced = tc->cfg.time_map(tc->cfg.time_ctx, s->captured_ms,
                                        &utc_ms);
    }
    if (!clock_synced) {
        utc_ms = 0u; /* encoder writes timestamp_ms null */
    }

    /* Online path: same live record through the real queue. The queue's
     * monotonic timebase is the SAME caller timebase that produced
     * captured/completed_ms; equal or advancing values are accepted. */
    if (tc->cfg.link_online == NULL || *tc->cfg.link_online) {
        st = encode_record(tc, s, seq, clock_synced, utc_ms, false);
        if (st != TELEMETRY_JSON_OK) {
            if (st == TELEMETRY_JSON_ERR_META) {
                tc->stats.encode_meta_errors++;
            } else if (st == TELEMETRY_JSON_ERR_SAMPLE) {
                tc->stats.encode_sample_errors++;
            } else {
                tc->stats.encode_other_errors++;
            }
            return BUS_TASK_SINK_ERROR; /* seq consumed, never reused */
        }
        queue_at = s->completed_ms;
        qst = tx_queue_enqueue(tc->cfg.queue, TX_QUEUE_PRIO_LIVE,
                               (const uint8_t *)tc->enc, tc->enc_len,
                               queue_at);
        if (qst == TX_QUEUE_OK) {
            tc->stats.live_enqueued++;
            return BUS_TASK_SINK_OK;
        }
        if (qst == TX_QUEUE_ERR_LIVE_FULL) {
            tc->stats.live_full_handoffs++;
            return offline_encode_and_handoff(tc, s, seq, clock_synced,
                                              utc_ms, s->captured_ms);
        }
        tc->stats.queue_errors++; /* ERR_TIME/NULL/ARGS/OVERSIZE: real
                                   * anomalies, never offline success */
        return BUS_TASK_SINK_ERROR;
    }

    /* Caller-reported offline: skip the queue, keep the ORIGINAL capture
     * instant and its mapped UTC, mark replayed=true. */
    tc->stats.link_offline_handoffs++;
    return offline_encode_and_handoff(tc, s, seq, clock_synced, utc_ms,
                                      s->captured_ms);
}
