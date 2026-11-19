/*
 * maint_rpc - USB Serial/JTAG framed maintenance RPC server (design §15.2).
 *
 * Ops (M0 subset): hello, auth, provision.key, status.get, config.get,
 * config.stage, config.commit, time.set, ota.status, ota.check, ota.retry,
 * reboot.
 *
 * Security model:
 *   - hello is open; every other op requires an authorized session except
 *     provision.key, which is open ONLY while no key is provisioned (and
 *     answers "already_provisioned" without leaking anything otherwise)
 *   - auth verifies HMAC-SHA256(key, "<nonce_hex>:<boot_id>") against the
 *     single-use nonce from hello (30 s TTL); 5 failures lock 60 s
 *   - session dies on USB disconnect (~150 ms confirmed) or 5 min idle
 *   - mutating ops are idempotent per request id + payload hash: responses
 *     (<=200 B) are replayed from a 64-entry RAM cache with a 10 min TTL
 *
 * Frames: see rpc_frame.h. Events are FLAG_EVENT frames; plain log text is
 * never mixed into the stream (design §15.2).
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_MAINT_RPC_H
#define FW_MAINT_RPC_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#ifdef ESP_PLATFORM
#include "esp_err.h"
#endif

#ifdef __cplusplus
extern "C" {
#endif

#define MAINT_RPC_BUS_STATS_RESPONSE_MAX 512u
#define MAINT_RPC_BUS_ENDPOINTS 5u
#define MAINT_RPC_BUS_CHANNELS 2u

typedef struct {
    bool has_percentiles;
    uint64_t total_samples;
    uint16_t retained_samples;
    uint64_t sum_ms;
    uint64_t p50_ms;
    uint64_t p95_ms;
    uint64_t max_ms;
    uint64_t last_ms;
    uint64_t last_start_ms;
    uint64_t last_complete_ms;
    uint64_t last_enqueue_ms;
    bool has_last;
    bool saturated;
    uint64_t anomalies;
} maint_rpc_timing_stats_t;

typedef struct {
    uint8_t channel;
    uint8_t addr;
    bool candidate;
    uint32_t configured_interval_ms;
    uint32_t accepted_interval_ms;
    uint64_t next_due_ms;
    uint32_t fail_streak;
    bool in_backoff;
    uint64_t samples;
    uint64_t invalids;
    uint64_t failures;
    uint64_t sink_full;
    size_t window_count;
    bool window_full;
    bool window_degraded;
    bool has_admission_p95;
    uint64_t admission_p95_ms;
    bool capacity_pending;
    uint64_t window_events;
    bool quarantine_hard;
    bool quarantine_active;
    maint_rpc_timing_stats_t read_to_enqueue;
} maint_rpc_bus_endpoint_t;

typedef struct {
    uint8_t channel;
    bool gate_closed;
    bool quarantine_hard;
    bool quarantine_active;
    uint64_t quarantine_until_ms;
    uint32_t recovery_ms;
    uint64_t busy_transactions;
    uint64_t busy_us;
    uint64_t last_busy_start_ms;
    uint64_t last_busy_complete_ms;
    bool has_busy;
    bool busy_saturated;
    uint32_t tx_ok;
    uint32_t tx_io_err;
    uint32_t tx_timeout;
    uint32_t rx_timeout;
    uint32_t rx_overflow;
    uint32_t framing_err;
    uint32_t frame_err;
    uint32_t io_err;
    uint32_t quarantine_rejects;
    uint32_t quarantines_set;
    uint32_t quiet_fail;
} maint_rpc_bus_channel_t;

/* Delivery (telemetry_delivery) mirror for the "delivery" page. Field
 * names and widths follow td_stats_t exactly; the owner task refreshes
 * this copy under the stats lock (see main.c). Counters are PER-BOOT
 * (accumulated since td_init at boot). P0 subset only: the 512 B page
 * budget caps a page at ~16 saturated u64 fields. */
typedef struct {
    /* cache */
    size_t cache_depth;
    size_t cache_bytes;
    size_t cache_byte_cap;
    /* in-flight owner */
    size_t inflight_count;
    size_t inflight_window;
    /* lane counters */
    uint64_t evicted_oldest_total;
    uint64_t drops_total;
    uint64_t acks_unmatched;
    uint64_t acks_no_inflight;
    uint64_t acks_stale;
    uint64_t disconnects_retained;
    uint64_t timeouts_retained;
    uint64_t timeout_generation_retained;
    uint32_t realtime_cache_refusals;
    uint32_t rejected_protected;
    uint32_t busy_selects;
} maint_rpc_delivery_stats_t;

/* Send-pump mirror for the "pump" page. Field names follow
 * gw_pump_stats_t; fail_cause widens the enum to u32 so this header
 * stays independent of gateway_send_pump.h. Counters are
 * PER-GENERATION (reset by every gw_pump_start); the authoritative ack
 * classification lives in the "delivery" page - same-named keys here
 * are the current generation's mirror, read them with "since". */
typedef struct {
    bool started;
    bool ready;
    bool fail_closed;
    bool retire_requested;
    uint32_t fail_cause;      /* gw_pump_fail_cause_t */
    uint32_t generation;
    uint64_t sends;
    uint64_t confirms;
    uint64_t negatives;
    uint64_t unmatched_acks;
    uint64_t no_inflight_acks;
    uint64_t stale_acks;
    uint64_t disconnects;
    uint64_t stale_disconnects;
    uint64_t timeouts;
    uint64_t refusals;
    uint32_t submit_errors;
    uint32_t oversized_selects;
} maint_rpc_pump_stats_t;

typedef struct {
    uint64_t now_ms;
    uint64_t steps;
    uint64_t capacity_events;
    unsigned int mailbox_full;
    unsigned int capture_dropped;
    uint64_t dropped_total;
    uint64_t live_enqueued;
    uint64_t live_full_handoffs;
    uint64_t link_offline_handoffs;
    uint64_t offline_enqueued;
    uint64_t offline_rejected_full;
    uint64_t offline_rejected_error;
    uint64_t offline_absent;
    uint64_t queue_errors;
    uint64_t encode_errors;
    uint64_t time_anomalies;
    maint_rpc_bus_endpoint_t ep[MAINT_RPC_BUS_ENDPOINTS];
    maint_rpc_bus_channel_t chan[MAINT_RPC_BUS_CHANNELS];
    maint_rpc_timing_stats_t read_to_enqueue;
    maint_rpc_delivery_stats_t delivery;
    maint_rpc_pump_stats_t pump;
} maint_rpc_bus_stats_t;

typedef bool (*maint_rpc_bus_stats_fn)(void *ctx,
                                       maint_rpc_bus_stats_t *out);

static inline const char *maint_rpc_bool(bool value)
{
    return value ? "true" : "false";
}

static inline int maint_rpc_format_bus_stats(
    const maint_rpc_bus_stats_t *stats, const char *page, char *out,
    size_t cap)
{
    if (stats == NULL || page == NULL || out == NULL || cap == 0u) {
        return -1;
    }
    if (strcmp(page, "summary") == 0) {
        return snprintf(
            out, cap,
            "{\"ok\":1,\"page\":\"summary\",\"now\":%llu,\"steps\":%llu,"
            "\"cap\":%llu,\"mbox_full\":%u,\"cap_drop\":%u,\"drop\":%llu,"
            "\"r2e\":{\"n\":%llu,\"kept\":%u,\"p50\":%llu,\"p95\":%llu,"
            "\"max\":%llu,\"last\":%llu,\"anom\":%llu,\"sat\":%s,"
            "\"def\":\"tx_call_to_mailbox\"},\"occupation_measured\":false}",
            (unsigned long long)stats->now_ms,
            (unsigned long long)stats->steps,
            (unsigned long long)stats->capacity_events,
            (unsigned)stats->mailbox_full,
            (unsigned)stats->capture_dropped,
            (unsigned long long)stats->dropped_total,
            (unsigned long long)stats->read_to_enqueue.total_samples,
            (unsigned)stats->read_to_enqueue.retained_samples,
            (unsigned long long)stats->read_to_enqueue.p50_ms,
            (unsigned long long)stats->read_to_enqueue.p95_ms,
            (unsigned long long)stats->read_to_enqueue.max_ms,
            (unsigned long long)stats->read_to_enqueue.last_ms,
            (unsigned long long)stats->read_to_enqueue.anomalies,
            maint_rpc_bool(stats->read_to_enqueue.saturated));
    }
    if (strncmp(page, "ep", 2u) == 0 && page[2u] >= '0' &&
        page[2u] < '5' && page[3u] == '\0') {
        const maint_rpc_bus_endpoint_t *ep =
            &stats->ep[(unsigned)(page[2u] - '0')];
        return snprintf(
            out, cap,
            "{\"ok\":1,\"page\":\"ep\",\"ep\":%u,\"ch\":%u,\"a\":%u,"
            "\"cand\":%s,\"cfg\":%lu,\"adm\":%lu,\"due\":%llu,\"s\":%llu,"
            "\"inv\":%llu,\"f\":%llu,\"fs\":%lu,\"bk\":%s,\"drop\":%llu,"
            "\"w\":{\"n\":%lu,\"full\":%s,\"deg\":%s,\"hp95\":%s,"
            "\"p95\":%llu,\"pend\":%s,\"ev\":%llu},"
            "\"q\":{\"hard\":%s,\"active\":%s},\"occupation_measured\":false}",
            (unsigned)(page[2u] - '0'), (unsigned)ep->channel,
            (unsigned)ep->addr, maint_rpc_bool(ep->candidate),
            (unsigned long)ep->configured_interval_ms,
            (unsigned long)ep->accepted_interval_ms,
            (unsigned long long)ep->next_due_ms,
            (unsigned long long)ep->samples,
            (unsigned long long)ep->invalids,
            (unsigned long long)ep->failures,
            (unsigned long)ep->fail_streak,
            maint_rpc_bool(ep->in_backoff),
            (unsigned long long)ep->sink_full,
            (unsigned long)ep->window_count,
            maint_rpc_bool(ep->window_full),
            maint_rpc_bool(ep->window_degraded),
            maint_rpc_bool(ep->has_admission_p95),
            (unsigned long long)ep->admission_p95_ms,
            maint_rpc_bool(ep->capacity_pending),
            (unsigned long long)ep->window_events,
            maint_rpc_bool(ep->quarantine_hard),
            maint_rpc_bool(ep->quarantine_active));
    }
    if (strncmp(page, "t", 1u) == 0 && page[1u] >= '0' &&
        page[1u] < '5' && page[2u] == '\0') {
        const maint_rpc_timing_stats_t *timing =
            &stats->ep[(unsigned)(page[1u] - '0')].read_to_enqueue;
        return snprintf(
            out, cap,
            "{\"ok\":1,\"page\":\"timing\",\"ep\":%u,\"def\":"
            "\"tx_call_to_mailbox\",\"n\":%llu,\"kept\":%u,\"sum\":%llu,"
            "\"p50\":%llu,\"p95\":%llu,\"max\":%llu,\"last\":%llu,"
            "\"start\":%llu,\"read\":%llu,\"mb\":%llu,\"anom\":%llu,"
            "\"sat\":%s}",
            (unsigned)(page[1u] - '0'),
            (unsigned long long)timing->total_samples,
            (unsigned)timing->retained_samples,
            (unsigned long long)timing->sum_ms,
            (unsigned long long)timing->p50_ms,
            (unsigned long long)timing->p95_ms,
            (unsigned long long)timing->max_ms,
            (unsigned long long)timing->last_ms,
            (unsigned long long)timing->last_start_ms,
            (unsigned long long)timing->last_complete_ms,
            (unsigned long long)timing->last_enqueue_ms,
            (unsigned long long)timing->anomalies,
            maint_rpc_bool(timing->saturated));
    }
    if ((page[0u] == 'c' && page[1u] == 'h' && page[2u] >= '2' &&
         page[2u] <= '3' && page[3u] == '\0')) {
        const maint_rpc_bus_channel_t *ch =
            &stats->chan[(unsigned)(page[2u] - '2')];
        return snprintf(
            out, cap,
            "{\"ok\":1,\"page\":\"channel\",\"ch\":%u,\"gate\":%s,"
            "\"q\":{\"hard\":%s,\"active\":%s,\"until\":%llu,"
            "\"recover_ms\":%lu},\"busy\":{\"n\":%llu,\"us\":%llu,"
            "\"start\":%llu,\"end\":%llu,\"sat\":%s},"
            "\"tx_ok\":%lu,\"tx_io\":%lu,\"tx_to\":%lu,\"rx_to\":%lu,"
            "\"rx_ov\":%lu,\"framing\":%lu,\"frame\":%lu,\"io\":%lu,"
            "\"q_rej\":%lu,\"q_set\":%lu,\"quiet\":%lu}",
            (unsigned)ch->channel, maint_rpc_bool(ch->gate_closed),
            maint_rpc_bool(ch->quarantine_hard),
            maint_rpc_bool(ch->quarantine_active),
            (unsigned long long)ch->quarantine_until_ms,
            (unsigned long)ch->recovery_ms,
            (unsigned long long)ch->busy_transactions,
            (unsigned long long)ch->busy_us,
            (unsigned long long)ch->last_busy_start_ms,
            (unsigned long long)ch->last_busy_complete_ms,
            maint_rpc_bool(ch->busy_saturated),
            (unsigned long)ch->tx_ok, (unsigned long)ch->tx_io_err,
            (unsigned long)ch->tx_timeout, (unsigned long)ch->rx_timeout,
            (unsigned long)ch->rx_overflow, (unsigned long)ch->framing_err,
            (unsigned long)ch->frame_err, (unsigned long)ch->io_err,
            (unsigned long)ch->quarantine_rejects,
            (unsigned long)ch->quarantines_set,
            (unsigned long)ch->quiet_fail);
    }
    if (strcmp(page, "capture") == 0) {
        return snprintf(
            out, cap,
            "{\"ok\":1,\"page\":\"capture\",\"live\":%llu,\"full\":%llu,"
            "\"offline\":%llu,\"replay\":%llu,\"cache_full\":%llu,"
            "\"cache_err\":%llu,\"cache_absent\":%llu,\"queue_err\":%llu,"
            "\"encode_err\":%llu,\"time_anom\":%llu,\"drop\":%llu}",
            (unsigned long long)stats->live_enqueued,
            (unsigned long long)stats->live_full_handoffs,
            (unsigned long long)stats->link_offline_handoffs,
            (unsigned long long)stats->offline_enqueued,
            (unsigned long long)stats->offline_rejected_full,
            (unsigned long long)stats->offline_rejected_error,
            (unsigned long long)stats->offline_absent,
            (unsigned long long)stats->queue_errors,
            (unsigned long long)stats->encode_errors,
            (unsigned long long)stats->time_anomalies,
            (unsigned long long)stats->dropped_total);
    }
    if (strcmp(page, "delivery") == 0) {
        const maint_rpc_delivery_stats_t *d = &stats->delivery;
        return snprintf(
            out, cap,
            "{\"ok\":1,\"page\":\"delivery\",\"since\":\"boot\","
            "\"depth\":%llu,\"bytes\":%llu,\"byte_cap\":%llu,"
            "\"inflight\":%llu,\"window\":%llu,\"evicted\":%llu,"
            "\"drops\":%llu,\"rt_refuse\":%lu,\"ack_unmatched\":%llu,"
            "\"ack_no_inflight\":%llu,\"ack_stale\":%llu,"
            "\"disconnects\":%llu,\"timeouts\":%llu,\"timeout_gen\":%llu,"
            "\"rej_protected\":%lu,\"busy_selects\":%lu}",
            (unsigned long long)d->cache_depth,
            (unsigned long long)d->cache_bytes,
            (unsigned long long)d->cache_byte_cap,
            (unsigned long long)d->inflight_count,
            (unsigned long long)d->inflight_window,
            (unsigned long long)d->evicted_oldest_total,
            (unsigned long long)d->drops_total,
            (unsigned long)d->realtime_cache_refusals,
            (unsigned long long)d->acks_unmatched,
            (unsigned long long)d->acks_no_inflight,
            (unsigned long long)d->acks_stale,
            (unsigned long long)d->disconnects_retained,
            (unsigned long long)d->timeouts_retained,
            (unsigned long long)d->timeout_generation_retained,
            (unsigned long)d->rejected_protected,
            (unsigned long)d->busy_selects);
    }
    if (strcmp(page, "pump") == 0) {
        const maint_rpc_pump_stats_t *p = &stats->pump;
        return snprintf(
            out, cap,
            "{\"ok\":1,\"page\":\"pump\",\"since\":\"start\","
            "\"started\":%s,\"ready\":%s,\"fail_closed\":%s,\"retire\":%s,"
            "\"cause\":%lu,\"gen\":%lu,\"sends\":%llu,\"confirms\":%llu,"
            "\"negatives\":%llu,\"ack_unmatched\":%llu,"
            "\"ack_no_inflight\":%llu,\"ack_stale\":%llu,"
            "\"disconnects\":%llu,\"stale_disc\":%llu,\"timeouts\":%llu,"
            "\"refusals\":%llu,\"submit_err\":%lu,\"oversized\":%lu}",
            maint_rpc_bool(p->started),
            maint_rpc_bool(p->ready),
            maint_rpc_bool(p->fail_closed),
            maint_rpc_bool(p->retire_requested),
            (unsigned long)p->fail_cause,
            (unsigned long)p->generation,
            (unsigned long long)p->sends,
            (unsigned long long)p->confirms,
            (unsigned long long)p->negatives,
            (unsigned long long)p->unmatched_acks,
            (unsigned long long)p->no_inflight_acks,
            (unsigned long long)p->stale_acks,
            (unsigned long long)p->disconnects,
            (unsigned long long)p->stale_disconnects,
            (unsigned long long)p->timeouts,
            (unsigned long long)p->refusals,
            (unsigned long)p->submit_errors,
            (unsigned long)p->oversized_selects);
    }
    return -1;
}

void maint_rpc_set_bus_stats_owner(void *ctx,
                                   maint_rpc_bus_stats_fn snapshot);

#ifdef ESP_PLATFORM
/* Start the RPC task (installs the USB Serial/JTAG driver). */
esp_err_t maint_rpc_start(void);

/* Heartbeat for selfcheck: task looped within the last 3 s. */
bool maint_rpc_alive(void);

/* Stack high-water check for the RPC task (floor in words). */
bool maint_rpc_stacks_ok(uint32_t floor_words);

/* Push an event into the recent-events ring and emit an event frame. */
void maint_rpc_eventf(const char *sev, const char *fmt, ...)
    __attribute__((format(printf, 2, 3)));

/* True when time was set via an authenticated time.set op (trusted enough
 * for report timestamps when SNTP is unavailable). */
bool maint_rpc_time_set(void);
#endif

#ifdef __cplusplus
}
#endif

#endif /* FW_MAINT_RPC_H */
