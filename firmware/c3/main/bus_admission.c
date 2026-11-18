/*
 * bus_admission - portable admission math and healthy P95 window.
 * See bus_admission.h for the design contract (§2/§5.1/§9.2, workplan W3).
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "bus_admission.h"

#include <string.h>

const char *bus_adm_status_str(bus_adm_status_t st)
{
    switch (st) {
    case BUS_ADM_OK:           return "OK";
    case BUS_ADM_ERR_NULL:     return "ERR_NULL";
    case BUS_ADM_ERR_ARGS:     return "ERR_ARGS";
    case BUS_ADM_ERR_CAPACITY: return "ERR_CAPACITY";
    default:                   return "ERR_UNKNOWN";
    }
}

/* ---- admission plan ---- */

/* Conservative per-endpoint utilization at ppm granularity:
 * ceil(occupation_us * 1000 / period_ms). numerators[i] = occ_us * 1000 is
 * precomputed and overflow-checked by the caller. The sum saturates: any
 * uint64 overflow or any partial sum above the limit means "does not fit"
 * (the limit is at most 1e6 ppm, far below the wrap point). */
static bool periods_fit(const uint32_t *periods, const uint64_t *numerators,
                        size_t count, uint64_t limit_ppm, uint64_t *out_sum)
{
    uint64_t sum = 0u;
    size_t i;

    for (i = 0u; i < count; i++) {
        uint64_t num = numerators[i];
        uint64_t util = num / periods[i] + ((num % periods[i]) != 0u ? 1u : 0u);
        if (util > UINT64_MAX - sum) {
            return false; /* wrapped sum could never satisfy the limit */
        }
        sum += util;
        if (sum > limit_ppm) {
            return false;
        }
    }
    if (out_sum != NULL) {
        *out_sum = sum;
    }
    return true;
}

bus_adm_status_t bus_admission_plan(const bus_adm_endpoint_t *eps,
                                    size_t count, uint32_t limit_permille,
                                    uint32_t max_admitted_ms,
                                    bus_admission_plan_t *out)
{
    uint32_t floors[BUS_ADM_MAX_ENDPOINTS];
    uint32_t periods[BUS_ADM_MAX_ENDPOINTS];
    uint64_t numerators[BUS_ADM_MAX_ENDPOINTS];
    uint64_t limit_ppm;
    uint64_t sum = 0u;
    uint32_t max_floor = 0u;
    uint32_t max_delta;
    uint32_t delta;
    size_t i;

    if (eps == NULL || out == NULL) {
        return BUS_ADM_ERR_NULL;
    }
    if (count == 0u || count > BUS_ADM_MAX_ENDPOINTS ||
        limit_permille == 0u || limit_permille > 1000u ||
        max_admitted_ms == 0u) {
        return BUS_ADM_ERR_ARGS;
    }
    for (i = 0u; i < count; i++) {
        uint32_t floor_ms;
        if (eps[i].configured_interval_ms == 0u ||
            eps[i].device_min_interval_ms == 0u ||
            eps[i].occupation_us == 0u ||
            eps[i].occupation_us > UINT64_MAX / 1000u) {
            return BUS_ADM_ERR_ARGS;
        }
        floor_ms = (eps[i].configured_interval_ms > eps[i].device_min_interval_ms)
                       ? eps[i].configured_interval_ms
                       : eps[i].device_min_interval_ms;
        if (floor_ms > max_admitted_ms) {
            return BUS_ADM_ERR_CAPACITY; /* can never conform, no mutation */
        }
        floors[i] = floor_ms;
        numerators[i] = eps[i].occupation_us * 1000u;
        if (floor_ms > max_floor) {
            max_floor = floor_ms;
        }
    }

    limit_ppm = (uint64_t)limit_permille * 1000u;
    max_delta = max_admitted_ms - max_floor;

    if (periods_fit(floors, numerators, count, limit_ppm, &sum)) {
        delta = 0u; /* floored periods fit: preserve them exactly */
    } else {
        uint32_t lo;
        uint32_t hi;
        for (i = 0u; i < count; i++) {
            periods[i] = floors[i] + max_delta;
        }
        if (!periods_fit(periods, numerators, count, limit_ppm, NULL)) {
            return BUS_ADM_ERR_CAPACITY; /* even maximum periods do not fit */
        }
        /* Monotone predicate: utilization never increases with delta.
         * Binary search the smallest fitting delta in [0, max_delta]. */
        lo = 0u;
        hi = max_delta;
        while (lo < hi) {
            uint32_t mid = lo + (hi - lo) / 2u;
            for (i = 0u; i < count; i++) {
                periods[i] = floors[i] + mid;
            }
            if (periods_fit(periods, numerators, count, limit_ppm, NULL)) {
                hi = mid;
            } else {
                lo = mid + 1u;
            }
        }
        delta = lo;
        for (i = 0u; i < count; i++) {
            periods[i] = floors[i] + delta;
        }
        (void)periods_fit(periods, numerators, count, limit_ppm, &sum);
    }

    memset(out, 0, sizeof(*out));
    out->count = count;
    out->increment_ms = delta;
    out->utilization_ppm = sum;
    out->limit_ppm = limit_ppm;
    for (i = 0u; i < count; i++) {
        uint32_t accepted = floors[i] + delta;
        uint8_t reasons = 0u;
        out->accepted_interval_ms[i] = accepted;
        if (eps[i].device_min_interval_ms > eps[i].configured_interval_ms) {
            reasons |= BUS_ADM_REASON_DEVICE_FLOOR;
        }
        if (delta > 0u) {
            reasons |= BUS_ADM_REASON_BUS_BUDGET;
        }
        if (accepted == max_admitted_ms) {
            reasons |= BUS_ADM_REASON_AT_MAX;
        }
        out->reasons[i] = reasons;
    }
    return BUS_ADM_OK;
}

/* ---- healthy P95 window ---- */

/* Clear the healthy baseline and re-arm the detector; the admitted
 * interval, threshold and lifetime event counter are kept. */
static void window_reset(bus_adm_window_t *w)
{
    w->head = 0u;
    w->count = 0u;
    w->degraded = false;
    w->overage_streak = 0u;
    w->event_pending = false;
    w->has_p95 = false;
    w->last_p95_ms = 0u;
}

/* Nearest-rank P95 of a FULL window: the 31st of 32 sorted gaps. A bounded
 * insertion sort on a scratch copy keeps the ring itself untouched. */
static uint64_t window_p95(const bus_adm_window_t *w)
{
    uint64_t tmp[BUS_ADM_WINDOW_CAP];
    size_t i;

    memcpy(tmp, w->gaps, sizeof(tmp));
    for (i = 1u; i < BUS_ADM_WINDOW_CAP; i++) {
        uint64_t v = tmp[i];
        size_t j = i;
        while (j > 0u && tmp[j - 1u] > v) {
            tmp[j] = tmp[j - 1u];
            j--;
        }
        tmp[j] = v;
    }
    return tmp[BUS_ADM_P95_RANK - 1u];
}

bus_adm_status_t bus_admission_init(bus_admission_t *a, size_t count,
                                    const uint32_t *admitted_ms,
                                    uint32_t sustain_threshold)
{
    size_t i;

    if (a == NULL || (count > 0u && admitted_ms == NULL)) {
        return BUS_ADM_ERR_NULL;
    }
    if (count > BUS_ADM_MAX_ENDPOINTS || sustain_threshold == 0u) {
        return BUS_ADM_ERR_ARGS;
    }
    for (i = 0u; i < count; i++) {
        if (admitted_ms[i] == 0u) {
            return BUS_ADM_ERR_ARGS;
        }
    }
    memset(a, 0, sizeof(*a));
    a->count = count;
    for (i = 0u; i < count; i++) {
        a->ep[i].admitted_interval_ms = admitted_ms[i];
        a->ep[i].sustain_threshold = sustain_threshold;
    }
    return BUS_ADM_OK;
}

bus_adm_status_t bus_admission_observe(bus_admission_t *a,
                                       const bus_sched_completion_t *ev,
                                       bool *out_capacity_event)
{
    bus_adm_window_t *w;
    bool latched = false;

    if (a == NULL || ev == NULL) {
        return BUS_ADM_ERR_NULL;
    }
    if (ev->endpoint >= a->count) {
        return BUS_ADM_ERR_ARGS;
    }
    w = &a->ep[ev->endpoint];

    if (!ev->valid) {
        /* Failures never add gaps; they freeze the healthy baseline until
         * a recovery reset (or an explicit caller reset). */
        w->degraded = true;
    } else if (ev->recovered) {
        /* Recovery resets the window and EXCLUDES the recovery gap even
         * though the event exposes it for telemetry (§9.2). */
        window_reset(w);
    } else if (!w->degraded && ev->has_gap_ms) {
        w->gaps[w->head] = ev->gap_ms;
        w->head = (w->head + 1u) % BUS_ADM_WINDOW_CAP;
        if (w->count < BUS_ADM_WINDOW_CAP) {
            w->count++;
        }
        if (w->count == BUS_ADM_WINDOW_CAP) {
            uint64_t p95 = window_p95(w);
            w->has_p95 = true;
            w->last_p95_ms = p95;
            if (p95 > (uint64_t)w->admitted_interval_ms) {
                /* Saturating counters: a long sustained run must never
                 * wrap the streak back below the threshold. */
                if (w->overage_streak < UINT32_MAX) {
                    w->overage_streak++;
                }
                if (w->overage_streak >= w->sustain_threshold &&
                    !w->event_pending) {
                    w->event_pending = true; /* one event per sustained run */
                    if (w->events_emitted < UINT64_MAX) {
                        w->events_emitted++;
                    }
                    latched = true; /* still reported at counter saturation */
                }
            } else {
                w->overage_streak = 0u; /* normal update re-arms */
                w->event_pending = false;
            }
        }
    }
    /* else: first-ever valid (no gap) or a degraded window — add nothing. */

    if (out_capacity_event != NULL) {
        *out_capacity_event = latched;
    }
    return BUS_ADM_OK;
}

bus_adm_status_t bus_admission_readmit(bus_admission_t *a, size_t endpoint,
                                       uint32_t admitted_ms)
{
    if (a == NULL) {
        return BUS_ADM_ERR_NULL;
    }
    if (endpoint >= a->count || admitted_ms == 0u) {
        return BUS_ADM_ERR_ARGS;
    }
    a->ep[endpoint].admitted_interval_ms = admitted_ms;
    window_reset(&a->ep[endpoint]);
    return BUS_ADM_OK;
}

bus_adm_status_t bus_admission_window_stats(const bus_admission_t *a,
                                            size_t endpoint,
                                            bus_adm_window_stats_t *out)
{
    const bus_adm_window_t *w;

    if (a == NULL || out == NULL) {
        return BUS_ADM_ERR_NULL;
    }
    if (endpoint >= a->count) {
        return BUS_ADM_ERR_ARGS;
    }
    w = &a->ep[endpoint];
    memset(out, 0, sizeof(*out));
    out->count = w->count;
    out->full = (w->count == BUS_ADM_WINDOW_CAP);
    out->degraded = w->degraded;
    out->admitted_interval_ms = w->admitted_interval_ms;
    out->sustain_threshold = w->sustain_threshold;
    out->overage_streak = w->overage_streak;
    out->event_pending = w->event_pending;
    out->events_emitted = w->events_emitted;
    out->has_p95 = w->has_p95;
    out->p95_ms = w->has_p95 ? w->last_p95_ms : 0u;
    return BUS_ADM_OK;
}