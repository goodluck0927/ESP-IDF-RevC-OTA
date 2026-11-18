/*
 * telemetry_delivery - bounded RAM replay cache and single-flight QoS 1
 * acknowledgment ownership implementation. See telemetry_delivery.h for
 * the full design contract (design §6.3/§9.3, workplan W3/W4).
 *
 * Layout invariants (mirroring the accepted tx_queue pattern):
 *   - occupied cache payloads sit contiguously in cache_pool[0..bytes_used)
 *     in ring order from head; store appends at bytes_used, removal
 *     compacts with one bounded memmove, so nothing ever fragments;
 *   - a pinned (in-flight) HISTORY entry is always the ring head / pool
 *     offset 0: pinning only happens to the oldest entry, eviction scans
 *     from the head and skips reserved entries, and the pin ends before
 *     anything older could appear ahead of it;
 *   - a DEFERRED history retry (preempted by pending selector traffic
 *     after a timeout/disconnect/negative PUBACK) keeps its entry
 *     reserved at the ring head while the in-flight slot serves the
 *     selector; the next history selection re-pins it and restores its
 *     preserved attempt counter, so no unconfirmed record moves or ages
 *     differently while deferred;
 *   - exactly one owner exists at any time (pin_state), so all ownership
 *     transitions are single, total state updates.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "telemetry_delivery.h"

#include <string.h>

const char *td_status_str(td_status_t st)
{
    switch (st) {
    case TD_OK:                  return "OK";
    case TD_ERR_NULL:            return "ERR_NULL";
    case TD_ERR_ARGS:            return "ERR_ARGS";
    case TD_ERR_TIME:            return "ERR_TIME";
    case TD_ERR_OVERSIZE:        return "ERR_OVERSIZE";
    case TD_ERR_CACHE_PROTECTED: return "ERR_CACHE_PROTECTED";
    case TD_ERR_EMPTY:           return "ERR_EMPTY";
    case TD_ERR_ROUND_EXHAUSTED: return "ERR_ROUND_EXHAUSTED";
    case TD_ERR_INFLIGHT_BUSY:   return "ERR_INFLIGHT_BUSY";
    case TD_ERR_INFLIGHT_OVERSIZE: return "ERR_INFLIGHT_OVERSIZE";
    case TD_ERR_NOT_SELECTED:    return "ERR_NOT_SELECTED";
    case TD_ERR_NOT_SUBMITTED:   return "ERR_NOT_SUBMITTED";
    case TD_DISCONNECT_RETAINED: return "DISCONNECT_RETAINED";
    case TD_DISCONNECT_NOOP:     return "DISCONNECT_NOOP";
    case TD_ACK_CONFIRMED:       return "ACK_CONFIRMED";
    case TD_ACK_NEGATIVE:        return "ACK_NEGATIVE";
    case TD_ACK_STALE:           return "ACK_STALE";
    case TD_ACK_UNMATCHED:       return "ACK_UNMATCHED";
    case TD_ACK_NO_INFLIGHT:     return "ACK_NO_INFLIGHT";
    case TD_TIMEOUT_RETAINED:    return "TIMEOUT_RETAINED";
    default:                     return "ERR_UNKNOWN";
    }
}

/* ---- internal helpers ---- */

static size_t ring_idx(const td_t *d, size_t pos)
{
    return (d->head + pos) % d->entry_cap;
}

/* First unreserved ring position from the head (oldest evictable), or
 * SIZE_MAX when every entry is protected by in-flight ownership. */
static size_t evict_pos(const td_t *d)
{
    size_t pos;
    for (pos = 0u; pos < d->count; pos++) {
        if (!d->ent[ring_idx(d, pos)].reserved) {
            return pos;
        }
    }
    return SIZE_MAX;
}

/* Ring position of the entry with this id, or SIZE_MAX. */
static size_t find_by_id(const td_t *d, uint64_t id)
{
    size_t pos;
    for (pos = 0u; pos < d->count; pos++) {
        if (d->ent[ring_idx(d, pos)].id == id) {
            return pos;
        }
    }
    return SIZE_MAX;
}

/* Remove the entry at ring position pos and compact the pool (one bounded
 * memmove) plus the metadata ring. pos must be a valid position. */
static void remove_at(td_t *d, size_t pos)
{
    size_t idx = ring_idx(d, pos);
    size_t len = d->ent[idx].len;
    size_t off = 0u;
    size_t i;

    for (i = 0u; i < pos; i++) {
        off += d->ent[ring_idx(d, i)].len;
    }
    memmove(d->cache_pool + off, d->cache_pool + off + len,
            d->bytes_used - off - len);
    if (pos == 0u) {
        d->head = (d->head + 1u) % d->entry_cap;
    } else {
        for (i = pos; i + 1u < d->count; i++) {
            d->ent[ring_idx(d, i)] = d->ent[ring_idx(d, i + 1u)];
        }
    }
    d->count--;
    d->bytes_used -= len;
}

static void pin_clear(td_t *d)
{
    d->pin_state = TD_SLOT_EMPTY;
    d->pin_kind = TD_KIND_REALTIME;
    d->pin_class = 0u;
    d->pin_attempt = 0u;
    d->live_len = 0u;
    d->pin_id = 0u;
    d->pin_generation = 0u;
    d->pin_packet_id = 0u;
    d->pin_select_ms = 0u;
    d->pin_submit_ms = 0u;
}

/* SUBMITTED -> SELECTED: the owner is retained byte-for-byte for a
 * transport re-send; only the attempt counter moves. */
static void pin_demote(td_t *d)
{
    d->pin_state = TD_SLOT_SELECTED;
    d->pin_attempt++;
    d->pin_generation = 0u;
    d->pin_packet_id = 0u;
    d->pin_submit_ms = 0u;
}

/* Fill a borrowed view for the currently pinned owner (state != EMPTY). */
static void pin_view(const td_t *d, td_msg_view_t *out)
{
    if (d->pin_kind == TD_KIND_REALTIME) {
        out->bytes = d->live_pool;
        out->len = d->live_len;
    } else {
        /* Invariant: the pinned history entry is the ring head, so its
         * payload starts at pool offset 0 (see the file header). */
        out->bytes = d->cache_pool;
        out->len = d->ent[d->head].len;
    }
    out->kind = d->pin_kind;
    out->class_tag = d->pin_class;
    out->attempt = d->pin_attempt;
    out->id = d->pin_id;
}

static void touch_activity(td_t *d, uint64_t now_ms)
{
    d->last_activity_ms = now_ms;
    d->has_activity = true;
}

/* Consult the injected selector and, when it yields a record, pin it as
 * the new REALTIME owner (the only kind that never yields priority: its
 * bytes were destructively extracted from the source). Sets *yielded and
 * fills *out on success; returns TD_OK with *yielded == false when the
 * selector is empty; on a refusal (oversize / contract-violating length)
 * nothing is pinned and the counters classify the outcome. */
static td_status_t try_pin_realtime(td_t *d, uint64_t now_ms,
                                    td_msg_view_t *out, bool *yielded)
{
    uint8_t class_tag = TD_CLASS_LIVE;
    size_t len = 0u;
    td_sel_result_t r;

    *yielded = false;
    if (d->pop_fn == NULL) {
        return TD_OK; /* history-only wiring: nothing to consult */
    }
    r = d->pop_fn(d->pop_user, d->live_pool, d->live_pool_size, &len,
                  &class_tag);
    if (r == TD_SEL_ERROR) {
        /* Source untouched by contract (short buffer): classify and keep
         * the record where it came from. */
        d->inflight_oversize++;
        return TD_ERR_INFLIGHT_OVERSIZE;
    }
    if (r == TD_SEL_POPPED) {
        if (len == 0u || len > d->live_pool_size) {
            /* Defensive: a trampoline must respect the contract. */
            d->rej_invalid++;
            return TD_ERR_ARGS;
        }
        d->pin_state = TD_SLOT_SELECTED;
        d->pin_kind = TD_KIND_REALTIME;
        d->pin_class = class_tag;
        d->pin_attempt = 1u;
        d->live_len = (uint32_t)len;
        d->pin_id = d->next_id;
        d->pin_select_ms = now_ms;
        d->next_id++;
        d->selects_total++;
        d->selector_selected_total++;
        touch_activity(d, now_ms);
        pin_view(d, out);
        *yielded = true;
    }
    return TD_OK; /* TD_SEL_EMPTY */
}

/* ---- public API ---- */

td_status_t td_init(td_t *d, const td_init_t *cfg)
{
    if (d == NULL || cfg == NULL) {
        return TD_ERR_NULL;
    }
    if (cfg->cache_pool == NULL || cfg->cache_pool_size == 0u ||
        cfg->entry_cap == 0u || cfg->entry_cap > TD_MAX_ENTRIES ||
        cfg->live_pool == NULL || cfg->live_pool_size == 0u) {
        return TD_ERR_ARGS;
    }
    memset(d, 0, sizeof(*d));
    d->cache_pool = cfg->cache_pool;
    d->cache_pool_size = cfg->cache_pool_size;
    d->entry_cap = cfg->entry_cap;
    d->live_pool = cfg->live_pool;
    d->live_pool_size = cfg->live_pool_size;
    d->pop_fn = cfg->selector.pop;
    d->pop_user = cfg->selector.user;
    d->replay_budget = TD_REPLAY_BATCH_MAX; /* init opens round #1 */
    d->next_id = 1u;                        /* 0 is the invalid id */
    return TD_OK;
}

td_status_t td_cache_store(td_t *d, const uint8_t *bytes, size_t len,
                           uint64_t enq_ms)
{
    size_t idx;

    if (d == NULL) {
        return TD_ERR_NULL;
    }
    if (bytes == NULL) {
        d->rej_invalid++;
        return TD_ERR_NULL;
    }
    if (len == 0u) {
        d->rej_invalid++;
        return TD_ERR_ARGS;
    }
    if (len > TD_ENTRY_MAX_BYTES || len > d->cache_pool_size) {
        d->rej_oversize++;
        return TD_ERR_OVERSIZE;
    }
    if (d->has_store_time && enq_ms < d->last_store_ms) {
        d->rej_time++;
        return TD_ERR_TIME;
    }

    /* Make room by evicting oldest UNRESERVED entries - but decide
     * FIRST whether that is even possible: a refusal must never mutate
     * the cache. Everything reserved (only the single pinned owner can
     * be) means an explicit refusal, never an eviction of the in-flight
     * record. */
    {
        size_t freeable = d->cache_pool_size - d->bytes_used;
        size_t unreserved = 0u;
        size_t pos;
        for (pos = 0u; pos < d->count; pos++) {
            if (!d->ent[ring_idx(d, pos)].reserved) {
                unreserved++;
                freeable += d->ent[ring_idx(d, pos)].len;
            }
        }
        if ((d->count == d->entry_cap && unreserved == 0u) ||
            len > freeable) {
            d->rej_protected++;
            return TD_ERR_CACHE_PROTECTED;
        }
    }
    while (d->count == d->entry_cap || len > d->cache_pool_size - d->bytes_used) {
        size_t victim = evict_pos(d);
        if (victim == SIZE_MAX) {
            /* Unreachable after the pre-check above; kept defensive. */
            d->rej_protected++;
            return TD_ERR_CACHE_PROTECTED;
        }
        remove_at(d, victim);
        d->evicted_oldest_total++;
    }

    idx = ring_idx(d, d->count);
    d->ent[idx].enq_ms = enq_ms;
    d->ent[idx].id = d->next_id;
    d->ent[idx].len = (uint32_t)len;
    d->ent[idx].reserved = false;
    memcpy(d->cache_pool + d->bytes_used, bytes, len);
    d->bytes_used += len;
    d->count++;
    d->last_store_ms = enq_ms;
    d->has_store_time = true;
    d->stored_total++;
    d->next_id++;
    return TD_OK;
}

td_status_t td_replay_round_open(td_t *d)
{
    if (d == NULL) {
        return TD_ERR_NULL;
    }
    d->replay_budget = TD_REPLAY_BATCH_MAX;
    d->replay_rounds_opened++;
    return TD_OK;
}

td_status_t td_select(td_t *d, uint64_t now_ms, td_msg_view_t *out)
{
    if (d == NULL || out == NULL) {
        return TD_ERR_NULL;
    }
    if (d->has_activity && now_ms < d->last_activity_ms) {
        d->rej_time++;
        return TD_ERR_TIME;
    }

    /* Single-flight gate: a submitted owner blocks every new selection
     * until it is confirmed, negatively confirmed, disconnected or timed
     * out by the wiring (§9.3: realtime/control then take priority). */
    if (d->pin_state == TD_SLOT_SUBMITTED) {
        d->busy_selects++;
        return TD_ERR_INFLIGHT_BUSY;
    }

    /* A demoted HISTORY retry (timeout/disconnect/negative PUBACK) must
     * yield to pending control/live traffic (§9.3: realtime takes
     * priority again once the in-flight wait is resolved): consult the
     * selector BEFORE re-offering it. On a successful pop the retry is
     * DEFERRED - its cache entry stays stored and reserved (eviction-
     * protected) with the original bytes and hand-off time, and the
     * preserved attempt counter keeps marking its later re-offer as a
     * retry. The consumed budget unit is NOT refunded and the eventual
     * re-selection consumes a NEW one (documented throttling under
     * control pressure). A consult refusal keeps the retry owned. */
    if (d->pin_state == TD_SLOT_SELECTED) {
        bool demoted_history =
            (d->pin_kind == TD_KIND_HISTORY && d->pin_attempt > 1u);
        if (demoted_history) {
            uint64_t saved_id = d->pin_id;
            uint32_t saved_attempt = d->pin_attempt;
            bool yielded = false;
            td_status_t st = try_pin_realtime(d, now_ms, out, &yielded);
            if (st != TD_OK) {
                return st; /* oversized/invalid consult; retry still owned */
            }
            if (yielded) {
                d->defer_id = saved_id;
                d->defer_attempt = saved_attempt;
                d->preempted_history_total++;
                return TD_OK; /* view filled by try_pin_realtime */
            }
            /* selector empty: fall through to the idempotent re-offer */
        }
        /* FRESH (never-submitted) selections and retained REALTIME
         * owners are re-offered idempotently: a selected record is never
         * silently lost (a fresh selection was made while the selector
         * was empty, so priority was already honored; realtime cannot go
         * back behind its destructive pop). attempt > 1 marks a retry
         * re-offer of a previously submitted (failed) owner. */
        if (d->pin_attempt > 1u) {
            d->reselects_total++;
        }
        d->selects_total++;
        d->pin_select_ms = now_ms;
        touch_activity(d, now_ms);
        pin_view(d, out);
        return TD_OK;
    }

    /* Priority 1: the injected selector (control before live is the
     * selector's own order, e.g. tx_queue_dequeue). */
    {
        bool yielded = false;
        td_status_t st = try_pin_realtime(d, now_ms, out, &yielded);
        if (st != TD_OK) {
            return st;
        }
        if (yielded) {
            return TD_OK;
        }
    }

    /* Priority 2: oldest pre-encoded replayed=true cache record, within
     * the per-round replay budget (§9.3: at most 4 per recovery batch).
     * The head may already be reserved when it is the DEFERRED retry:
     * re-pinning restores its preserved attempt counter. */
    if (d->count == 0u) {
        return TD_ERR_EMPTY;
    }
    if (d->replay_budget == 0u) {
        d->round_exhausted_hits++;
        return TD_ERR_ROUND_EXHAUSTED;
    }
    d->ent[d->head].reserved = true;
    d->pin_state = TD_SLOT_SELECTED;
    d->pin_kind = TD_KIND_HISTORY;
    d->pin_class = TD_CLASS_REPLAY;
    if (d->defer_id != 0u && d->ent[d->head].id == d->defer_id) {
        d->pin_attempt = d->defer_attempt; /* restore retry diagnostics */
        d->defer_id = 0u;
        d->reselects_total++; /* re-offer of an attempt > 1 owner */
    } else {
        d->pin_attempt = 1u;
    }
    d->pin_id = d->ent[d->head].id;
    d->pin_select_ms = now_ms;
    d->replay_budget--;
    d->selects_total++;
    d->history_selected_total++;
    touch_activity(d, now_ms);
    pin_view(d, out);
    return TD_OK;
}

td_status_t td_submit_send(td_t *d, uint16_t packet_id,
                           uint32_t generation, uint64_t now_ms)
{
    if (d == NULL) {
        return TD_ERR_NULL;
    }
    if (packet_id == 0u) {
        d->rej_invalid++;
        return TD_ERR_ARGS;
    }
    if (d->pin_state != TD_SLOT_SELECTED) {
        return TD_ERR_NOT_SELECTED;
    }
    if (d->has_activity && now_ms < d->last_activity_ms) {
        d->rej_time++;
        return TD_ERR_TIME;
    }
    d->pin_state = TD_SLOT_SUBMITTED;
    d->pin_generation = generation;
    d->pin_packet_id = packet_id;
    d->pin_submit_ms = now_ms;
    touch_activity(d, now_ms);
    d->submits_total++;
    return TD_OK;
}

td_status_t td_puback(td_t *d, uint32_t generation, uint16_t packet_id,
                      bool negative)
{
    size_t pos;

    if (d == NULL) {
        return TD_ERR_NULL;
    }
    if (packet_id == 0u) {
        d->rej_invalid++;
        return TD_ERR_ARGS;
    }
    if (d->pin_state != TD_SLOT_SUBMITTED) {
        d->acks_no_inflight++;
        return TD_ACK_NO_INFLIGHT;
    }
    if (generation != d->pin_generation) {
        d->acks_stale++;
        return TD_ACK_STALE;
    }
    if (packet_id != d->pin_packet_id) {
        d->acks_unmatched++;
        return TD_ACK_UNMATCHED;
    }
    if (negative) {
        pin_demote(d);
        d->acks_negative++;
        return TD_ACK_NEGATIVE;
    }

    /* Confirmed: release the owner and, for a history record, remove the
     * protected entry only now - after the real send was acknowledged. */
    d->acks_confirmed++;
    if (d->pin_kind == TD_KIND_HISTORY) {
        pos = find_by_id(d, d->pin_id);
        if (pos != SIZE_MAX) {
            remove_at(d, pos);
        }
        d->history_confirmed_total++;
    } else {
        d->selector_confirmed_total++;
    }
    pin_clear(d);
    return TD_ACK_CONFIRMED;
}

td_status_t td_on_disconnect(td_t *d, uint32_t generation)
{
    if (d == NULL) {
        return TD_ERR_NULL;
    }
    if (d->pin_state == TD_SLOT_SUBMITTED && generation == d->pin_generation) {
        pin_demote(d);
        d->disconnects_retained++;
        return TD_DISCONNECT_RETAINED;
    }
    return TD_DISCONNECT_NOOP;
}

td_status_t td_inflight_timeout(td_t *d)
{
    if (d == NULL) {
        return TD_ERR_NULL;
    }
    if (d->pin_state != TD_SLOT_SUBMITTED) {
        return TD_ERR_NOT_SUBMITTED;
    }
    pin_demote(d);
    d->timeouts_retained++;
    return TD_TIMEOUT_RETAINED;
}

td_status_t td_select_cancel(td_t *d)
{
    size_t pos;

    if (d == NULL) {
        return TD_ERR_NULL;
    }
    if (d->pin_state != TD_SLOT_SELECTED) {
        return TD_ERR_NOT_SELECTED;
    }
    if (d->pin_kind == TD_KIND_REALTIME) {
        /* The selector's pop was destructive: there is no back-store.
         * The owner stays retained until PUBACK or an explicit drop. */
        d->rej_invalid++;
        return TD_ERR_ARGS;
    }
    pos = find_by_id(d, d->pin_id);
    if (pos != SIZE_MAX) {
        d->ent[ring_idx(d, pos)].reserved = false;
    }
    pin_clear(d);
    d->cancels_total++;
    return TD_OK;
}

td_status_t td_inflight_drop(td_t *d)
{
    size_t pos;

    if (d == NULL) {
        return TD_ERR_NULL;
    }
    if (d->pin_state == TD_SLOT_EMPTY) {
        return TD_ERR_NOT_SELECTED;
    }
    if (d->pin_kind == TD_KIND_HISTORY) {
        pos = find_by_id(d, d->pin_id);
        if (pos != SIZE_MAX) {
            remove_at(d, pos);
        }
        d->history_dropped_total++;
    } else {
        d->selector_dropped_total++;
    }
    d->drops_total++;
    pin_clear(d);
    return TD_OK;
}

td_status_t td_stats(const td_t *d, uint64_t now_ms, td_stats_t *out)
{
    uint64_t oldest_age = 0u;
    uint64_t pin_age = 0u;
    uint64_t submit_age = 0u;

    if (d == NULL || out == NULL) {
        return TD_ERR_NULL;
    }
    if (d->count > 0u) {
        /* Accepted stores are timestamp-ordered, so the newest pending
         * entry is the ring tail; now must cover EVERY pending entry. */
        uint64_t newest = d->ent[ring_idx(d, d->count - 1u)].enq_ms;
        if (now_ms < newest) {
            return TD_ERR_TIME;
        }
        oldest_age = now_ms - d->ent[d->head].enq_ms;
    }
    if (d->pin_state != TD_SLOT_EMPTY) {
        if (now_ms < d->pin_select_ms) {
            return TD_ERR_TIME;
        }
        pin_age = now_ms - d->pin_select_ms;
        if (d->pin_state == TD_SLOT_SUBMITTED) {
            if (now_ms < d->pin_submit_ms) {
                return TD_ERR_TIME;
            }
            submit_age = now_ms - d->pin_submit_ms;
        }
    }

    memset(out, 0, sizeof(*out));
    out->cache_depth = d->count;
    out->cache_bytes = d->bytes_used;
    out->cache_entry_cap = d->entry_cap;
    out->cache_byte_cap = d->cache_pool_size;
    out->oldest_age_ms = oldest_age;
    out->stored_total = d->stored_total;
    out->evicted_oldest_total = d->evicted_oldest_total;
    out->rejected_invalid = d->rej_invalid;
    out->rejected_oversize = d->rej_oversize;
    out->rejected_time = d->rej_time;
    out->rejected_protected = d->rej_protected;
    out->replay_budget_left = d->replay_budget;
    out->replay_rounds_opened = d->replay_rounds_opened;
    out->inflight_state = d->pin_state;
    out->inflight_kind = d->pin_kind;
    out->inflight_class = d->pin_class;
    out->inflight_attempt = d->pin_attempt;
    out->inflight_id = d->pin_id;
    out->inflight_generation = d->pin_generation;
    out->inflight_packet_id = d->pin_packet_id;
    out->inflight_age_ms = pin_age;
    out->inflight_submit_age_ms = submit_age;
    out->history_deferred = (d->defer_id != 0u);
    out->history_deferred_attempt =
        (d->defer_id != 0u) ? d->defer_attempt : 0u;
    out->selects_total = d->selects_total;
    out->reselects_total = d->reselects_total;
    out->selector_selected_total = d->selector_selected_total;
    out->selector_confirmed_total = d->selector_confirmed_total;
    out->selector_dropped_total = d->selector_dropped_total;
    out->history_selected_total = d->history_selected_total;
    out->history_confirmed_total = d->history_confirmed_total;
    out->history_dropped_total = d->history_dropped_total;
    out->submits_total = d->submits_total;
    out->acks_confirmed = d->acks_confirmed;
    out->acks_negative = d->acks_negative;
    out->acks_stale = d->acks_stale;
    out->acks_unmatched = d->acks_unmatched;
    out->acks_no_inflight = d->acks_no_inflight;
    out->disconnects_retained = d->disconnects_retained;
    out->timeouts_retained = d->timeouts_retained;
    out->cancels_total = d->cancels_total;
    out->drops_total = d->drops_total;
    out->preempted_history_total = d->preempted_history_total;
    out->busy_selects = d->busy_selects;
    out->round_exhausted_hits = d->round_exhausted_hits;
    out->inflight_oversize = d->inflight_oversize;
    return TD_OK;
}
