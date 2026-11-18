/* Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "gateway_send_pump.h"

const char *gw_pump_status_str(gw_pump_status_t st)
{
    switch (st) {
    case GW_PUMP_OK:                 return "GW_PUMP_OK";
    case GW_PUMP_ERR_NULL:           return "GW_PUMP_ERR_NULL";
    case GW_PUMP_ERR_ARGS:           return "GW_PUMP_ERR_ARGS";
    case GW_PUMP_ERR_STATE:          return "GW_PUMP_ERR_STATE";
    case GW_PUMP_ERR_NOT_READY:      return "GW_PUMP_ERR_NOT_READY";
    case GW_PUMP_ERR_TIME:           return "GW_PUMP_ERR_TIME";
    case GW_PUMP_ERR_FAIL_CLOSED:    return "GW_PUMP_ERR_FAIL_CLOSED";
    case GW_PUMP_SENT:               return "GW_PUMP_SENT";
    case GW_PUMP_WAITING:            return "GW_PUMP_WAITING";
    case GW_PUMP_TIMEOUT_RETAINED:   return "GW_PUMP_TIMEOUT_RETAINED";
    case GW_PUMP_REFUSED:            return "GW_PUMP_REFUSED";
    case GW_PUMP_PACED:              return "GW_PUMP_PACED";
    case GW_PUMP_OVERSIZED:          return "GW_PUMP_OVERSIZED";
    case GW_PUMP_IDLE:               return "GW_PUMP_IDLE";
    case GW_PUMP_ACK_CONFIRMED:      return "GW_PUMP_ACK_CONFIRMED";
    case GW_PUMP_ACK_NEGATIVE:       return "GW_PUMP_ACK_NEGATIVE";
    case GW_PUMP_ACK_STALE:          return "GW_PUMP_ACK_STALE";
    case GW_PUMP_ACK_UNMATCHED:      return "GW_PUMP_ACK_UNMATCHED";
    case GW_PUMP_ACK_NO_INFLIGHT:    return "GW_PUMP_ACK_NO_INFLIGHT";
    case GW_PUMP_DISCONNECT_RETAINED: return "GW_PUMP_DISCONNECT_RETAINED";
    case GW_PUMP_DISCONNECT_OFFLINE: return "GW_PUMP_DISCONNECT_OFFLINE";
    case GW_PUMP_DISCONNECT_STALE:   return "GW_PUMP_DISCONNECT_STALE";
    }
    return "GW_PUMP_UNKNOWN";
}

/* ---- small internal helpers (all state is pump-owned; td stays
 * authoritative for delivery state) ---- */

/* Validate and advance the caller time watermark. */
static gw_pump_status_t pump_time_check(gw_pump_t *pump, uint64_t now_ms)
{
    if (pump->has_now && now_ms < pump->last_now_ms) {
        return GW_PUMP_ERR_TIME;
    }
    pump->has_now = true;
    pump->last_now_ms = now_ms;
    return GW_PUMP_OK;
}

static void pump_pace(gw_pump_t *pump, uint64_t now_ms)
{
    pump->paced = true;
    pump->pace_until_ms = now_ms + pump->cfg.retry_backoff_ms;
}

static size_t pump_inflight_index(const gw_pump_t *pump, uint32_t generation,
                                  uint16_t packet_id)
{
    size_t i;
    for (i = 0u; i < pump->inflight_count; ++i) {
        if (pump->inflight[i].generation == generation &&
            pump->inflight[i].packet_id == packet_id) {
            return i;
        }
    }
    return SIZE_MAX;
}

static void pump_inflight_remove(gw_pump_t *pump, size_t index)
{
    size_t i;
    for (i = index; i + 1u < pump->inflight_count; ++i) {
        pump->inflight[i] = pump->inflight[i + 1u];
    }
    pump->inflight_count--;
}

static bool pump_inflight_expired(const gw_pump_t *pump, uint64_t now_ms)
{
    return pump->inflight_count != 0u &&
           now_ms - pump->inflight[0].submitted_ms >=
               pump->cfg.ack_timeout_ms;
}

/* Resolve an expired bounded PUBACK wait: retain the owner (td demotes it
 * with original bytes/identity/hand-off time, attempt++), then RETIRE the
 * generation - no further send may happen on it, whatever packet id the
 * transport would assign next. Returns td_inflight_timeout()'s result. */
static td_status_t pump_resolve_timeout(gw_pump_t *pump)
{
    size_t retained = 0u;
    const td_status_t r = pump->inflight_window > 1u
        ? td_inflight_timeout_generation(&pump->pipeline->delivery,
                                         pump->generation, &retained)
        : td_inflight_timeout(&pump->pipeline->delivery);

    pump->submitted = false;
    pump->timeouts += retained != 0u ? retained : 1u;
    pump->inflight_count = 0u;
    if (r != TD_TIMEOUT_RETAINED) {
        pump->fail_closed = true;
        pump->retire_requested = true;
        pump->fail_cause = GW_PUMP_FAIL_TD_STATE;
        pump->submit_errors++;
        return r;
    }
    /* Go offline and retire the generation: acquisition switches to the
     * cache lane, and only a fresh gw_pump_start() with a strictly greater
     * generation may send again (old-generation PUBACKs stay stale). */
    pump->ready = false;
    pump->pipeline->link_online = false;
    pump->fail_closed = true;
    pump->retire_requested = true;
    pump->fail_cause = GW_PUMP_FAIL_ACK_TIMEOUT;
    return r;
}

/* ---- public API ---- */

gw_pump_status_t gw_pump_start(gw_pump_t *pump, telemetry_pipeline_t *pipeline,
                              const gw_pump_config_t *config,
                              gw_pump_submit_fn submit, void *submit_ctx,
                              uint32_t generation)
{
    if (pump == NULL || pipeline == NULL || config == NULL || submit == NULL) {
        return GW_PUMP_ERR_NULL;
    }
    if (generation == 0u ||
        (pump->ever_started && generation <= pump->highest_generation) ||
        config->ack_timeout_ms == 0u || config->retry_backoff_ms == 0u ||
        config->replay_round_interval_ms == 0u ||
        config->inflight_window > TD_INFLIGHT_WINDOW_MAX) {
        return GW_PUMP_ERR_ARGS;
    }
    if (config->inflight_window == 0u &&
        td_set_inflight_window(&pipeline->delivery, 1u) != TD_OK) {
        return GW_PUMP_ERR_STATE;
    }
    if (config->inflight_window != 0u &&
        td_set_inflight_window(&pipeline->delivery,
                               config->inflight_window) != TD_OK) {
        return GW_PUMP_ERR_STATE;
    }

    pump->pipeline = pipeline;
    pump->submit_fn = submit;
    pump->submit_ctx = submit_ctx;
    pump->cfg = *config;
    pump->started = true;
    pump->ever_started = true;
    pump->ready = false;
    pump->fail_closed = false;
    pump->retire_requested = false;
    pump->fail_cause = GW_PUMP_FAIL_NONE;
    pump->generation = generation;
    pump->highest_generation = generation;
    pump->submitted = false;
    pump->submitted_generation = 0u;
    pump->submitted_packet_id = 0u;
    pump->submitted_ms = 0u;
    pump->last_packet_id = 0u;
    pump->inflight_window =
        config->inflight_window == 0u ? 1u : config->inflight_window;
    pump->inflight_count = 0u;
    pump->paced = false;
    pump->pace_until_ms = 0u;
    pump->has_round_time = false;
    pump->last_round_ms = 0u;
    pump->has_now = false;
    pump->last_now_ms = 0u;
    pump->ticks = 0u;
    pump->ready_count = 0u;
    pump->sends = 0u;
    pump->refusals = 0u;
    pump->cancels_on_refusal = 0u;
    pump->timeouts = 0u;
    pump->confirms = 0u;
    pump->negatives = 0u;
    pump->stale_acks = 0u;
    pump->unmatched_acks = 0u;
    pump->no_inflight_acks = 0u;
    pump->disconnects = 0u;
    pump->stale_disconnects = 0u;
    pump->rounds_opened = 0u;
    pump->round_holds = 0u;
    pump->paced_holds = 0u;
    pump->busy_selects = 0u;
    pump->oversized_selects = 0u;
    pump->invalid_submits = 0u;
    pump->submit_errors = 0u;

    /* A new connection starts unproven: acquisition goes offline until the
     * caller green-lights (the capture bridge reads this word). The
     * pipeline's delivery state - cache and any retained owner - survives. */
    pipeline->link_online = false;
    return GW_PUMP_OK;
}

gw_pump_status_t gw_pump_ready(gw_pump_t *pump, uint64_t now_ms)
{
    gw_pump_status_t st;
    if (pump == NULL) {
        return GW_PUMP_ERR_NULL;
    }
    if (!pump->started) {
        return GW_PUMP_ERR_STATE;
    }
    if (pump->fail_closed) {
        return GW_PUMP_ERR_FAIL_CLOSED;
    }
    st = pump_time_check(pump, now_ms);
    if (st != GW_PUMP_OK) {
        return st;
    }
    pump->ready = true;
    pump->ready_count++;
    pump->pipeline->link_online = true;
    /* The replay round window opens at the green-light; td_init() already
     * opened the first round, so the first TD_REPLAY_BATCH_MAX history
     * sends are available immediately and the next round waits a full
     * interval. */
    pump->has_round_time = true;
    pump->last_round_ms = now_ms;
    /* New connection: no leftover retry pacing. */
    pump->paced = false;
    pump->pace_until_ms = 0u;
    return GW_PUMP_OK;
}

gw_pump_status_t gw_pump_tick(gw_pump_t *pump, uint64_t now_ms)
{
    td_msg_view_t view = {0};
    unsigned int attempt;
    gw_pump_status_t st;

    if (pump == NULL) {
        return GW_PUMP_ERR_NULL;
    }
    if (!pump->started) {
        return GW_PUMP_ERR_STATE;
    }
    st = pump_time_check(pump, now_ms);
    if (st != GW_PUMP_OK) {
        return st;
    }
    if (pump->fail_closed) {
        return GW_PUMP_ERR_FAIL_CLOSED;
    }
    if (!pump->ready) {
        return GW_PUMP_ERR_NOT_READY;
    }
    pump->ticks++;

    /* 1. Resolve the oldest bounded PUBACK wait first. The oldest owner
     *    defines the fail-close deadline; a full window merely reports
     *    WAITING and never admits unbounded telemetry. */
    if (pump_inflight_expired(pump, now_ms)) {
        const td_status_t r = pump_resolve_timeout(pump);
        if (r != TD_TIMEOUT_RETAINED) {
            return GW_PUMP_ERR_FAIL_CLOSED;
        }
        return GW_PUMP_TIMEOUT_RETAINED;
    }
    if (pump->inflight_count >= pump->inflight_window) {
        return GW_PUMP_WAITING;
    }
    if (pump->inflight_window == 1u && pump->submitted) {
        if (now_ms - pump->submitted_ms >= pump->cfg.ack_timeout_ms) {
            const td_status_t r = pump_resolve_timeout(pump);
            if (r != TD_TIMEOUT_RETAINED) {
                return GW_PUMP_ERR_FAIL_CLOSED; /* td/owner desync */
            }
            return GW_PUMP_TIMEOUT_RETAINED;
        }
        return GW_PUMP_WAITING;
    }

    /* 2. Retry pacing window (set by refusal / negative PUBACK / timeout /
     *    oversize): do not hammer the transport. */
    if (pump->paced && now_ms < pump->pace_until_ms) {
        pump->paced_holds++;
        return GW_PUMP_PACED;
    }
    pump->paced = false;

    /* 3. One select -> submit cycle (a second attempt only after this tick
     *    itself opened a due replay round). */
    for (attempt = 0u; attempt < 2u; attempt++) {
        const td_status_t r =
            td_select(&pump->pipeline->delivery, now_ms, &view);
        if (r == TD_ERR_ROUND_EXHAUSTED) {
            if (pump->has_round_time &&
                now_ms - pump->last_round_ms >=
                    pump->cfg.replay_round_interval_ms &&
                td_replay_round_open(&pump->pipeline->delivery) == TD_OK) {
                pump->last_round_ms = now_ms;
                pump->rounds_opened++;
                continue; /* re-select with the fresh budget */
            }
            pump->round_holds++;
            return GW_PUMP_PACED;
        }
        if (r == TD_ERR_EMPTY) {
            return GW_PUMP_IDLE;
        }
        if (r == TD_ERR_INFLIGHT_OVERSIZE) {
            /* Selector record cannot fit the realtime retention pool; the
             * source queue record stays untouched. Pace to avoid a hot
             * loop; the wiring must size inflight_pool. */
            pump->oversized_selects++;
            pump_pace(pump, now_ms);
            return GW_PUMP_OVERSIZED;
        }
        if (r == TD_ERR_INFLIGHT_BUSY) {
            if (pump->inflight_count < pump->inflight_window) {
                pump->busy_selects++;
                return GW_PUMP_ERR_STATE;
            }
            return GW_PUMP_WAITING;
        }
        if (r == TD_ERR_CACHE_PROTECTED) {
            /* Every evictable cache byte is gone while protected owners fill
             * the window. The selector was not popped; retain and pace rather
             * than pretending a publication was accepted. */
            pump->round_holds++;
            pump_pace(pump, now_ms);
            return GW_PUMP_PACED;
        }
        if (r == TD_ERR_TIME) {
            return GW_PUMP_ERR_TIME;
        }
        if (r != TD_OK) {
            return GW_PUMP_ERR_STATE;
        }

        /* A borrowed view is held: submit it synchronously. */
        {
            gw_pump_msg_info_t info = {0};
            uint16_t packet_id = 0u;
            bool accepted;

            info.kind = view.kind;
            info.class_tag = view.class_tag;
            info.attempt = view.attempt;
            info.id = view.id;

            accepted = pump->submit_fn(pump->submit_ctx, view.bytes, view.len,
                                       &info, &packet_id);
            if (accepted && packet_id == 0u) {
                /* Contract violation: claims published but no valid packet
                 * id. Ownership would be ambiguous - fail closed. */
                pump->invalid_submits++;
                pump->fail_closed = true;
                pump->retire_requested = true;
                pump->fail_cause = GW_PUMP_FAIL_INVALID_PID;
                return GW_PUMP_ERR_FAIL_CLOSED;
            }
            if (accepted && pump->last_packet_id != 0u &&
                packet_id <= pump->last_packet_id) {
                pump->invalid_submits++;
                pump->fail_closed = true;
                pump->retire_requested = true;
                pump->fail_cause = GW_PUMP_FAIL_INVALID_PID;
                return GW_PUMP_ERR_FAIL_CLOSED;
            }
            if (!accepted) {
                /* Refusal: never consume the extract. A NEVER-SENT history
                 * extract (attempt 1) goes back to the cache; a refused
                 * history RETRY (attempt > 1) stays pinned with its
                 * eviction protection, hand-off time and preserved
                 * attempt, exactly like realtime bytes. */
                if (view.kind == TD_KIND_HISTORY && view.attempt == 1u) {
                    const td_status_t c =
                        td_select_cancel(&pump->pipeline->delivery);
                    if (c != TD_OK) {
                        pump->fail_closed = true;
                        pump->retire_requested = true;
                        pump->fail_cause = GW_PUMP_FAIL_TD_STATE;
                        pump->submit_errors++;
                        return GW_PUMP_ERR_FAIL_CLOSED;
                    }
                    pump->cancels_on_refusal++;
                }
                pump->refusals++;
                pump_pace(pump, now_ms);
                return GW_PUMP_REFUSED;
            }
            {
                const td_status_t s = td_submit_send(
                    &pump->pipeline->delivery, packet_id, pump->generation,
                    now_ms);
                if (s != TD_OK) {
                    /* Real publish succeeded but bookkeeping failed: fail
                     * closed and request retirement. */
                    pump->submit_errors++;
                    pump->fail_closed = true;
                    pump->retire_requested = true;
                    pump->fail_cause = GW_PUMP_FAIL_SUBMIT;
                    return GW_PUMP_ERR_FAIL_CLOSED;
                }
            }
            pump->submitted = true;
            pump->submitted_generation = pump->generation;
            pump->submitted_packet_id = packet_id;
            pump->submitted_ms = now_ms;
            pump->last_packet_id = packet_id;
            if (pump->inflight_window > 1u) {
                pump->inflight[pump->inflight_count].generation =
                    pump->generation;
                pump->inflight[pump->inflight_count].packet_id = packet_id;
                pump->inflight[pump->inflight_count].submitted_ms = now_ms;
                pump->inflight_count++;
            }
            pump->sends++;
            return GW_PUMP_SENT;
        }
    }
    return GW_PUMP_ERR_STATE; /* unreachable: every loop path returns */
}

gw_pump_status_t gw_pump_on_puback(gw_pump_t *pump, uint32_t generation,
                                   uint16_t packet_id, bool negative,
                                   uint64_t now_ms)
{
    td_status_t r;
    gw_pump_status_t st;

    if (pump == NULL) {
        return GW_PUMP_ERR_NULL;
    }
    if (!pump->started) {
        return GW_PUMP_ERR_STATE;
    }
    st = pump_time_check(pump, now_ms);
    if (st != GW_PUMP_OK) {
        return st;
    }
    if (packet_id == 0u) {
        return GW_PUMP_ERR_ARGS;
    }

    /* The bounded PUBACK wait is applied at the FIRST PUBACK handled at or
     * after its deadline (>= : equality counts as expired), BEFORE
     * td_puback(): the owner is retained, the generation goes offline, and
     * this PUBACK then classifies against nothing-submitted. */
    if (pump_inflight_expired(pump, now_ms) ||
        (pump->inflight_window == 1u && pump->submitted &&
         now_ms - pump->submitted_ms >= pump->cfg.ack_timeout_ms)) {
        (void)pump_resolve_timeout(pump);
    }
    {
        const size_t index = pump_inflight_index(pump, generation, packet_id);
        if (index != SIZE_MAX &&
            pump->inflight_count != 0u &&
            now_ms - pump->inflight[index].submitted_ms >=
                pump->cfg.ack_timeout_ms) {
            (void)pump_resolve_timeout(pump);
        }
    }

    r = td_puback(&pump->pipeline->delivery, generation, packet_id, negative);
    switch (r) {
    case TD_ACK_CONFIRMED:
        pump->submitted = false;
        {
            const size_t index =
                pump_inflight_index(pump, generation, packet_id);
            if (index != SIZE_MAX) {
                pump_inflight_remove(pump, index);
            }
        }
        pump->confirms++;
        return GW_PUMP_ACK_CONFIRMED;
    case TD_ACK_NEGATIVE:
        /* Retained owner (td demoted it); pace the retry. */
        pump->submitted = false;
        {
            const size_t index =
                pump_inflight_index(pump, generation, packet_id);
            if (index != SIZE_MAX) {
                pump_inflight_remove(pump, index);
            }
        }
        pump->negatives++;
        pump_pace(pump, now_ms);
        return GW_PUMP_ACK_NEGATIVE;
    case TD_ACK_STALE:
        pump->stale_acks++;
        return GW_PUMP_ACK_STALE;
    case TD_ACK_UNMATCHED:
        pump->unmatched_acks++;
        if (generation == pump->generation) {
            pump->fail_closed = true;
            pump->retire_requested = true;
            pump->fail_cause = GW_PUMP_FAIL_ACK_TIMEOUT;
        }
        return GW_PUMP_ACK_UNMATCHED;
    case TD_ACK_NO_INFLIGHT:
        pump->no_inflight_acks++;
        if (generation == pump->generation) {
            pump->fail_closed = true;
            pump->retire_requested = true;
            pump->fail_cause = GW_PUMP_FAIL_ACK_TIMEOUT;
        }
        return GW_PUMP_ACK_NO_INFLIGHT;
    case TD_ERR_ARGS:
        return GW_PUMP_ERR_ARGS;
    default:
        return GW_PUMP_ERR_STATE;
    }
}

gw_pump_status_t gw_pump_on_disconnect(gw_pump_t *pump, uint32_t generation)
{
    td_status_t r;

    if (pump == NULL) {
        return GW_PUMP_ERR_NULL;
    }
    if (!pump->started) {
        return GW_PUMP_ERR_STATE;
    }
    r = td_on_disconnect(&pump->pipeline->delivery, generation);
    if (generation != pump->generation) {
        /* Stale callback: cannot clear the current connection's state. td
         * classified it NOOP (no submitted owner of that generation). */
        pump->stale_disconnects++;
        return GW_PUMP_DISCONNECT_STALE;
    }
    /* Current connection lost: all losses clear readiness and the
     * acquisition link word; td demoted any submitted owner to a retained
     * re-send (old packet ids became stale). */
    pump->ready = false;
    pump->pipeline->link_online = false;
    pump->submitted = false;
    pump->inflight_count = 0u;
    pump->disconnects++;
    return r == TD_DISCONNECT_RETAINED ? GW_PUMP_DISCONNECT_RETAINED
                                       : GW_PUMP_DISCONNECT_OFFLINE;
}

gw_pump_status_t gw_pump_stats(const gw_pump_t *pump, uint64_t now_ms,
                               gw_pump_stats_t *out)
{
    if (pump == NULL || out == NULL) {
        return GW_PUMP_ERR_NULL;
    }
    if (!pump->started) {
        return GW_PUMP_ERR_STATE;
    }
    if (pump->has_now && now_ms < pump->last_now_ms) {
        return GW_PUMP_ERR_TIME;
    }

    out->started = pump->started;
    out->ready = pump->ready;
    out->fail_closed = pump->fail_closed;
    out->retire_requested = pump->retire_requested;
    out->fail_cause = pump->fail_cause;
    out->generation = pump->generation;
    out->submitted = pump->submitted;
    out->submitted_generation = pump->submitted_generation;
    out->submitted_packet_id = pump->submitted_packet_id;
    out->submitted_ms = pump->submitted_ms;
    out->submitted_age_ms = pump->submitted ? now_ms - pump->submitted_ms : 0u;
    out->ack_deadline_ms =
        pump->submitted ? pump->submitted_ms + pump->cfg.ack_timeout_ms : 0u;
    out->inflight_window = pump->inflight_window;
    out->inflight_count = pump->inflight_count;
    out->paced = pump->paced;
    out->pace_until_ms = pump->pace_until_ms;
    out->pace_remaining_ms = (pump->paced && pump->pace_until_ms > now_ms)
                                 ? pump->pace_until_ms - now_ms
                                 : 0u;
    out->has_round_time = pump->has_round_time;
    out->last_round_ms = pump->last_round_ms;
    out->ticks = pump->ticks;
    out->ready_count = pump->ready_count;
    out->sends = pump->sends;
    out->refusals = pump->refusals;
    out->cancels_on_refusal = pump->cancels_on_refusal;
    out->timeouts = pump->timeouts;
    out->confirms = pump->confirms;
    out->negatives = pump->negatives;
    out->stale_acks = pump->stale_acks;
    out->unmatched_acks = pump->unmatched_acks;
    out->no_inflight_acks = pump->no_inflight_acks;
    out->disconnects = pump->disconnects;
    out->stale_disconnects = pump->stale_disconnects;
    out->rounds_opened = pump->rounds_opened;
    out->round_holds = pump->round_holds;
    out->paced_holds = pump->paced_holds;
    out->busy_selects = pump->busy_selects;
    out->oversized_selects = pump->oversized_selects;
    out->invalid_submits = pump->invalid_submits;
    out->submit_errors = pump->submit_errors;
    return GW_PUMP_OK;
}
