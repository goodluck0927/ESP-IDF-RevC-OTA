/*
 * bus_schedule - implementation of the portable W3 polling scheduler core
 * (design §9.2 of 系统设计文档.md). See bus_schedule.h for the scope,
 * portability contract and policy; everything here is deterministic,
 * allocation-free and host-testable.
 *
 * Invariants held by every mutating path:
 *   I1  next_due > now_after_completion for the completed endpoint (no
 *       immediate re-issue, no catch-up burst, no same-due retry);
 *   I2  at most one in-flight transaction (select/complete handshake);
 *   I3  error returns mutate nothing — state and caller out-structs are
 *       left untouched (checked via sentinels in the host tests);
 *   I4  time only moves forward (last_now_ms), deadlines never wrap.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "bus_schedule.h"

/* Overflow-checked addition; false leaves *out untouched. */
static bool sched_add_u64(uint64_t a, uint64_t b, uint64_t *out)
{
    if (b > UINT64_MAX - a) {
        return false;
    }
    *out = a + b;
    return true;
}

/* Shared endpoint-config validation (init and set_accepted_interval).
 * Returns true when the (configured, device_min, accepted) triple is
 * relationally consistent; performs no device-capability guessing. The
 * admitted period is bounded below by BOTH the requested period and the
 * device minimum: admission may lengthen the period (bus budget) but may
 * never shorten it below the configured target or the device floor
 * (design §9.2; the W1 gateway-snapshot contract likewise rejects
 * accepted_interval_ms < sample_interval_ms). */
static bool sched_intervals_ok(uint32_t configured, uint32_t device_min,
                               uint32_t accepted)
{
    return configured != 0u && device_min != 0u && accepted != 0u &&
           accepted >= configured && accepted >= device_min;
}

const char *bus_sched_status_str(bus_sched_status_t st)
{
    switch (st) {
    case BUS_SCHED_OK:
        return "BUS_SCHED_OK";
    case BUS_SCHED_BUSY:
        return "BUS_SCHED_BUSY";
    case BUS_SCHED_ERR_NULL:
        return "BUS_SCHED_ERR_NULL";
    case BUS_SCHED_ERR_ARGS:
        return "BUS_SCHED_ERR_ARGS";
    case BUS_SCHED_ERR_STATE:
        return "BUS_SCHED_ERR_STATE";
    case BUS_SCHED_ERR_TIME:
        return "BUS_SCHED_ERR_TIME";
    case BUS_SCHED_ERR_OVERFLOW:
        return "BUS_SCHED_ERR_OVERFLOW";
    }
    return "BUS_SCHED_UNKNOWN";
}

bus_sched_status_t bus_schedule_init(bus_schedule_t *s,
                                     const bus_sched_endpoint_cfg_t *cfgs,
                                     size_t count, uint64_t now_ms)
{
    uint64_t next_due[BUS_SCHED_MAX_ENDPOINTS];

    if (s == NULL || (cfgs == NULL && count != 0u)) {
        return BUS_SCHED_ERR_NULL;
    }
    if (count > BUS_SCHED_MAX_ENDPOINTS) {
        return BUS_SCHED_ERR_ARGS;
    }

    /* Validate everything (and compute dues) before touching *s (I3). */
    for (size_t i = 0; i < count; i++) {
        const bus_sched_endpoint_cfg_t *c = &cfgs[i];

        if (c->channel < BUS_SCHED_CHANNEL_MIN ||
            c->channel > BUS_SCHED_CHANNEL_MAX ||
            c->addr < BUS_SCHED_ADDR_MIN || c->addr > BUS_SCHED_ADDR_MAX) {
            return BUS_SCHED_ERR_ARGS;
        }
        if (!sched_intervals_ok(c->configured_interval_ms,
                                c->device_min_interval_ms,
                                c->accepted_interval_ms)) {
            return BUS_SCHED_ERR_ARGS;
        }
        for (size_t j = 0; j < i; j++) { /* (channel,addr) unique */
            if (cfgs[j].channel == c->channel && cfgs[j].addr == c->addr) {
                return BUS_SCHED_ERR_ARGS;
            }
        }
        if (!sched_add_u64(now_ms, c->accepted_interval_ms, &next_due[i])) {
            return BUS_SCHED_ERR_OVERFLOW;
        }
    }

    /* Commit. */
    s->count = count;
    s->cursor = 0u;
    s->has_inflight = false;
    s->inflight_endpoint = 0u;
    s->inflight_due_ms = 0u;
    s->inflight_selected_ms = 0u;
    s->last_now_ms = now_ms;
    for (size_t ch = 0u; ch < BUS_SCHED_CHANNEL_MAX; ch++) {
        s->gate_ms[ch] = 0u; /* all channels open */
    }
    for (size_t i = 0u; i < count; i++) {
        bus_sched_endpoint_t *e = &s->ep[i];

        e->channel = cfgs[i].channel;
        e->addr = cfgs[i].addr;
        e->configured_interval_ms = cfgs[i].configured_interval_ms;
        e->device_min_interval_ms = cfgs[i].device_min_interval_ms;
        e->accepted_interval_ms = cfgs[i].accepted_interval_ms;
        e->next_due_ms = next_due[i];
        e->fail_streak = 0u;
        e->in_backoff = false;
        e->has_last_valid_ms = false;
        e->last_valid_ms = 0u;
        e->has_last_lag_ms = false;
        e->last_lag_ms = 0u;
        e->has_actual_interval_ms = false;
        e->last_actual_interval_ms = 0u;
    }
    return BUS_SCHED_OK;
}

bus_sched_status_t bus_schedule_select(bus_schedule_t *s, uint64_t now_ms,
                                       bus_sched_select_t *out)
{
    size_t best;
    unsigned int best_class = 0u;
    uint64_t best_due = 0u;

    if (s == NULL || out == NULL) {
        return BUS_SCHED_ERR_NULL;
    }
    best = s->count; /* == "none found" sentinel */
    if (now_ms < s->last_now_ms) {
        return BUS_SCHED_ERR_TIME;
    }
    if (s->has_inflight) {
        return BUS_SCHED_BUSY; /* one in-flight transaction only (I2) */
    }

    /* Rotating scan: candidates are visited starting at the cursor, so
     * among equal (class, due) the first visited wins and the cursor
     * advances past the winner -> deterministic round-robin tie-break.
     * Class 0 (healthy, streak == 0) always beats class 1 (failed/backoff
     * probes), so failed probes never postpone healthy work. */
    for (size_t i = 0u; i < s->count; i++) {
        size_t idx = (s->cursor + i) % s->count;
        const bus_sched_endpoint_t *e = &s->ep[idx];
        unsigned int cls;

        if (now_ms < e->next_due_ms) {
            continue;
        }
        if (now_ms < s->gate_ms[e->channel - BUS_SCHED_CHANNEL_MIN]) {
            continue; /* channel quarantined until its not-before gate */
        }
        cls = (e->fail_streak == 0u) ? 0u : 1u;
        if (best == s->count || cls < best_class ||
            (cls == best_class && e->next_due_ms < best_due)) {
            best = idx;
            best_class = cls;
            best_due = e->next_due_ms;
        }
    }

    if (best == s->count) {
        /* Idle: report the earliest instant any endpoint could become
         * eligible (its due AND its channel gate satisfied). */
        bool has_wake = false;
        uint64_t wake = 0u;

        for (size_t i = 0u; i < s->count; i++) {
            const bus_sched_endpoint_t *e = &s->ep[i];
            uint64_t t = e->next_due_ms;
            uint64_t g = s->gate_ms[e->channel - BUS_SCHED_CHANNEL_MIN];

            if (g > t) {
                t = g;
            }
            if (!has_wake || t < wake) {
                wake = t;
                has_wake = true;
            }
        }
        out->selected = false;
        out->endpoint = 0u;
        out->channel = 0u;
        out->addr = 0u;
        out->due_ms = 0u;
        out->lag_at_select_ms = 0u;
        out->has_next_wake_ms = has_wake;
        out->next_wake_ms = has_wake ? wake : 0u;
        s->last_now_ms = now_ms;
        return BUS_SCHED_OK;
    }

    s->cursor = (best + 1u) % s->count;
    s->has_inflight = true;
    s->inflight_endpoint = best;
    s->inflight_due_ms = best_due;
    s->inflight_selected_ms = now_ms;
    s->last_now_ms = now_ms;

    out->selected = true;
    out->endpoint = best;
    out->channel = s->ep[best].channel;
    out->addr = s->ep[best].addr;
    out->due_ms = best_due;
    out->lag_at_select_ms = now_ms - best_due; /* now >= due (eligibility) */
    out->has_next_wake_ms = false;
    out->next_wake_ms = 0u;
    return BUS_SCHED_OK;
}

bus_sched_status_t bus_schedule_complete(bus_schedule_t *s, uint64_t now_ms,
                                         bool valid,
                                         bus_sched_completion_t *out)
{
    bus_sched_endpoint_t *e;
    uint64_t due;
    uint64_t lag;
    uint64_t next_due;
    bool first_failure = false;
    bool recovered = false;
    bool entered_backoff = false;
    bool has_gap = false;
    uint64_t gap = 0u;
    uint32_t new_streak;

    if (s == NULL || out == NULL) {
        return BUS_SCHED_ERR_NULL;
    }
    if (!s->has_inflight) {
        return BUS_SCHED_ERR_STATE; /* nothing to complete */
    }
    if (now_ms < s->last_now_ms) {
        return BUS_SCHED_ERR_TIME;
    }

    e = &s->ep[s->inflight_endpoint];
    due = s->inflight_due_ms;
    /* now >= select-time >= due (eligibility + forward time), so the
     * subtraction cannot underflow. */
    lag = now_ms - due;

    if (valid) {
        /* Late when the transaction overran a full admitted period: then
         * missed windows are skipped and the period restarts from now
         * (no catch-up burst); otherwise the round stays phase-locked to
         * due + accepted. Both additions are checked (I4). */
        uint64_t base = ((now_ms - due) >= e->accepted_interval_ms) ? now_ms
                                                                    : due;

        recovered = (e->fail_streak != 0u);
        /* actual_interval_ms semantics (§9.2): the gap between consecutive
         * VALID completions is recorded per sample whenever a predecessor
         * exists — INCLUDING the recovery completion, whose gap spans the
         * fault (the last_valid baseline is frozen during faults, so
         * failures never fabricate or shorten it). The recovered flag is
         * what tells downstream P95 re-admission to reset the healthy
         * window and exclude this recovery gap; that logic is not here. */
        has_gap = e->has_last_valid_ms;
        gap = has_gap ? (now_ms - e->last_valid_ms) : 0u;
        if (!sched_add_u64(base, e->accepted_interval_ms, &next_due)) {
            return BUS_SCHED_ERR_OVERFLOW; /* no state change (I3) */
        }
        new_streak = 0u;
    } else {
        new_streak = e->fail_streak + 1u;
        first_failure = (e->fail_streak == 0u);
        entered_backoff = (new_streak == BUS_SCHED_FAIL_LIMIT);
        if (new_streak >= BUS_SCHED_FAIL_LIMIT) {
            /* Backoff: next probe deferred 5 s from NOW (repeated on every
             * further failed probe). */
            if (!sched_add_u64(now_ms, BUS_SCHED_BACKOFF_MS, &next_due)) {
                return BUS_SCHED_ERR_OVERFLOW;
            }
        } else {
            uint64_t base =
                ((now_ms - due) >= e->accepted_interval_ms) ? now_ms : due;

            if (!sched_add_u64(base, e->accepted_interval_ms, &next_due)) {
                return BUS_SCHED_ERR_OVERFLOW;
            }
        }
    }

    /* Commit. */
    e->fail_streak = new_streak;
    e->in_backoff = valid ? false : (new_streak >= BUS_SCHED_FAIL_LIMIT);
    e->next_due_ms = next_due;
    e->has_last_lag_ms = true;
    e->last_lag_ms = lag;
    if (valid) {
        e->has_last_valid_ms = true;
        e->last_valid_ms = now_ms;
        e->has_actual_interval_ms = has_gap;
        e->last_actual_interval_ms = gap;
    }

    s->has_inflight = false;
    s->inflight_endpoint = 0u;
    s->inflight_due_ms = 0u;
    s->inflight_selected_ms = 0u;
    s->last_now_ms = now_ms;

    out->endpoint = (size_t)(e - s->ep);
    out->channel = e->channel;
    out->addr = e->addr;
    out->valid = valid;
    out->due_ms = due;
    out->lag_ms = lag;
    out->next_due_ms = next_due;
    out->accepted_interval_ms = e->accepted_interval_ms;
    out->first_failure = first_failure;
    out->recovered = recovered;
    out->entered_backoff = entered_backoff;
    out->fail_streak = new_streak;
    out->in_backoff = e->in_backoff;
    out->has_gap_ms = has_gap;
    out->gap_ms = gap;
    return BUS_SCHED_OK;
}

bus_sched_status_t bus_schedule_set_channel_gate(bus_schedule_t *s,
                                                 uint8_t channel,
                                                 uint64_t not_before_ms)
{
    if (s == NULL) {
        return BUS_SCHED_ERR_NULL;
    }
    if (channel < BUS_SCHED_CHANNEL_MIN || channel > BUS_SCHED_CHANNEL_MAX) {
        return BUS_SCHED_ERR_ARGS;
    }
    s->gate_ms[channel - BUS_SCHED_CHANNEL_MIN] = not_before_ms;
    return BUS_SCHED_OK;
}

bus_sched_status_t bus_schedule_set_accepted_interval(bus_schedule_t *s,
                                                      size_t endpoint,
                                                      uint32_t accepted_ms)
{
    if (s == NULL) {
        return BUS_SCHED_ERR_NULL;
    }
    if (endpoint >= s->count) {
        return BUS_SCHED_ERR_ARGS;
    }
    if (!sched_intervals_ok(s->ep[endpoint].configured_interval_ms,
                            s->ep[endpoint].device_min_interval_ms,
                            accepted_ms)) {
        return BUS_SCHED_ERR_ARGS;
    }
    s->ep[endpoint].accepted_interval_ms = accepted_ms;
    return BUS_SCHED_OK;
}
