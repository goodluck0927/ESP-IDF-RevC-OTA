/*
 * bus_admission - portable bounded startup/re-admission math and healthy
 * P95 window for the single-UART fast acquisition path (design
 * 系统设计文档.md §2, §5.1 and §9.2, docs/project-status.md). SCOPE: pure
 * arithmetic over caller-supplied numbers plus a per-endpoint ring of the
 * last 32 healthy valid-to-valid completion gaps. It PROPOSES admitted
 * periods and DETECTS sustained capacity overage; it never mutates the
 * scheduler, never enlarges an accepted interval by itself and never
 * touches UART, RTOS or Flash (all downstream).
 *
 * Portability contract (same family as bus_schedule/tx_queue): C17, no
 * ESP-IDF calls, no heap, no I/O, no waiting, no locks, no global mutable
 * state. All storage is caller-owned and fixed-capacity (at most
 * BUS_ADM_MAX_ENDPOINTS = 5 endpoints, design §4.3). Callers serialize
 * access. All math is uint64 and overflow-checked; on any error return the
 * caller's output/state is left untouched.
 *
 * ADMISSION MODEL (§2/§9.2). For each endpoint the caller supplies:
 *   - configured_interval_ms: the requested target period;
 *   - device_min_interval_ms: the device capability floor (caller's
 *     responsibility; NOTHING here infers a physical device limit);
 *   - occupation_us: the HEALTHY per-transaction bus occupation estimate in
 *     microseconds (line time at the configured baud plus inter-frame gaps
 *     plus reserved headroom for device processing/switching, §2/§5.1).
 * Globally the caller supplies a bus utilization limit in permille
 * (1..1000, i.e. reserved headroom is an INPUT) and a maximum admitted
 * period in ms. Occupation and the limit are inputs, not a throughput
 * guarantee: actual UART occupancy varies with real device behaviour, and
 * fail/timeout gaps must NEVER be used as healthy occupation estimates
 * (they measure faults, not the healthy line budget).
 *
 * Policy: floor each period at max(configured, device_min). If the floored
 * periods fit the budget, preserve them exactly. Otherwise raise EVERY
 * endpoint by the smallest common nonnegative ms increment delta such that
 * the conservative summed utilization fits the limit and no period exceeds
 * the caller maximum. A fixed common increment is the INITIAL policy
 * because it is deterministic, conservative and fair (it preserves the
 * relative ordering of endpoint periods and never starves one endpoint to
 * subsidize another); smarter per-endpoint optimization is future policy
 * work, not a contract change. Utilization is summed at ppm granularity
 * with PER-ENDPOINT CEILING rounding: util_ppm_i =
 * ceil(occupation_us_i * 1000 / period_ms_i); the sum must be <=
 * limit_permille * 1000. The monotone predicate is searched by binary
 * search over delta (bounded, ~32 evaluations). If even the maximum
 * allowed periods do not fit, or a floor already exceeds the maximum,
 * BUS_ADM_ERR_CAPACITY is returned with no mutation — the caller must
 * report the bottleneck, never silently drop endpoints (§2).
 *
 * HEALTHY WINDOW (§9.2). Each endpoint keeps a caller-owned ring of the
 * last BUS_ADM_WINDOW_CAP = 32 healthy valid-to-valid gaps in ms, consumed
 * from bus_sched_completion_t events produced by the accepted W3
 * bus_schedule core (read-only dependency):
 *   - valid, not recovered, gap present, window not degraded: append the
 *     gap (equal gaps are distinct samples);
 *   - failed completions: NEVER add a gap; they mark the window degraded
 *     (frozen baseline, 故障期间冻结健康基线);
 *   - recovered valid completions: RESET the window and EXCLUDE the
 *     recovery gap even though the event exposes it for telemetry
 *     (恢复先重置窗口); the first healthy gaps afterwards start a fresh
 *     window;
 *   - a first-ever valid completion (no gap) adds nothing.
 * Once the window is FULL, each healthy update computes the nearest-rank
 * P95 = the 31st of 32 sorted gaps (ceil(0.95*32) = 31). If P95 > the
 * admitted interval for a caller-specified positive number of CONSECUTIVE
 * healthy full-window updates, ONE capacity event is latched per sustained
 * run (bus_admission_observe reports it exactly once). A normal update
 * (P95 <= admitted) re-arms; recovery and explicit re-admission also
 * re-arm. A single timeout, dropped sample, disconnect or reconnect never
 * enlarges anything: this module only reports, the caller decides and then
 * calls bus_schedule_set_accepted_interval plus bus_admission_readmit.
 *
 * bus_admission_readmit(endpoint, admitted_ms) resets that endpoint's
 * window and installs the new admitted interval. The caller uses it when
 * it EXPLICITLY re-admits (e.g. after acting on a capacity event) or when
 * returning from maintenance/OTA: the old healthy baseline no longer
 * describes the new operating point, so the window restarts empty and the
 * event detector re-arms. It does not touch the scheduler.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_BUS_ADMISSION_H
#define FW_BUS_ADMISSION_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "bus_schedule.h" /* bus_sched_completion_t (read-only dependency) */

#ifdef __cplusplus
extern "C" {
#endif

#define BUS_ADM_MAX_ENDPOINTS 5u  /* five M1 endpoints (§4.3) */
#define BUS_ADM_WINDOW_CAP    32u /* last 32 healthy gaps (§9.2) */
#define BUS_ADM_P95_RANK      31u /* nearest-rank P95: ceil(0.95*32) */

/* ---- results ---- */

typedef enum {
    BUS_ADM_OK = 0,
    BUS_ADM_ERR_NULL,     /* required pointer argument was NULL */
    BUS_ADM_ERR_ARGS,     /* invalid capacity/argument value */
    BUS_ADM_ERR_CAPACITY, /* no policy-conforming proposal exists */
} bus_adm_status_t;

/* Stable human-readable name (never NULL). */
const char *bus_adm_status_str(bus_adm_status_t st);

/* ---- admission plan (pure startup/re-admission math) ---- */

typedef struct {
    uint32_t configured_interval_ms; /* requested target, > 0 */
    uint32_t device_min_interval_ms; /* caller-supplied device floor, > 0 */
    uint64_t occupation_us;          /* HEALTHY per-transaction bus occupation
                                      * estimate, > 0 and <= UINT64_MAX/1000;
                                      * never a fail/timeout gap */
} bus_adm_endpoint_t;

/* Per-endpoint proposal reasons (bit flags). */
#define BUS_ADM_REASON_DEVICE_FLOOR 0x01u /* configured was below device min */
#define BUS_ADM_REASON_BUS_BUDGET   0x02u /* raised by the common increment */
#define BUS_ADM_REASON_AT_MAX       0x04u /* reached the caller maximum */

typedef struct {
    size_t count;
    uint32_t accepted_interval_ms[BUS_ADM_MAX_ENDPOINTS]; /* proposed periods */
    uint8_t reasons[BUS_ADM_MAX_ENDPOINTS];               /* flags above */
    uint32_t increment_ms;      /* common delta added to every floor */
    uint64_t utilization_ppm;   /* conservative ceiling-rounded sum at the
                                 * proposal; always <= limit_ppm on OK */
    uint64_t limit_ppm;         /* limit_permille * 1000 */
} bus_admission_plan_t;

/* Compute a deterministic admission proposal for `count` (1..5) endpoints.
 * limit_permille must be 1..1000 and max_admitted_ms > 0.Floored periods
 * that fit are preserved (increment 0); otherwise the smallest common
 * nonnegative increment that fits both the budget and the maximum is
 * found by monotone binary search. BUS_ADM_ERR_CAPACITY when no
 * policy-conforming proposal exists (a floor exceeds the maximum, or even
 * maximum periods do not fit). NULL/invalid arguments return ERR_NULL /
 * ERR_ARGS. On ANY error *out is completely untouched. Pure function: no
 * state, no side effects. */
bus_adm_status_t bus_admission_plan(const bus_adm_endpoint_t *eps,
                                    size_t count, uint32_t limit_permille,
                                    uint32_t max_admitted_ms,
                                    bus_admission_plan_t *out);

/* ---- healthy P95 window and sustained-overage detector ---- */

typedef struct {
    uint64_t gaps[BUS_ADM_WINDOW_CAP]; /* ring of healthy gaps (ms) */
    size_t head;                       /* next ring write position */
    size_t count;                      /* 0..BUS_ADM_WINDOW_CAP */
    bool degraded;                     /* failure froze the baseline */
    uint32_t admitted_interval_ms;     /* current admitted period */
    uint32_t sustain_threshold;        /* consecutive overage updates needed */
    uint32_t overage_streak;           /* consecutive full-window overages;
                                        * SATURATES at UINT32_MAX, never wraps */
    bool event_pending;                /* one latched event per sustained run */
    uint64_t events_emitted;           /* lifetime capacity events (since init);
                                        * SATURATES at UINT64_MAX — newly
                                        * latched events are still reported
                                        * even when the counter is saturated */
    bool has_p95;                      /* a full-window P95 was computed */
    uint64_t last_p95_ms;              /* most recent full-window P95 */
} bus_adm_window_t;

/* Caller-owned detector state: one window per endpoint slot. */
typedef struct {
    size_t count;
    bus_adm_window_t ep[BUS_ADM_MAX_ENDPOINTS];
} bus_admission_t;

typedef struct {
    size_t count;               /* gaps currently in the window */
    bool full;                  /* count == BUS_ADM_WINDOW_CAP */
    bool degraded;
    uint32_t admitted_interval_ms;
    uint32_t sustain_threshold;
    uint32_t overage_streak;      /* saturates at UINT32_MAX */
    bool event_pending;
    uint64_t events_emitted;      /* saturates at UINT64_MAX */
    bool has_p95;
    uint64_t p95_ms;            /* 0 when has_p95 is false */
} bus_adm_window_stats_t;

/* Reset `a` and install `count` (0..5) endpoint windows, each with its
 * admitted interval (> 0) and the shared positive sustain_threshold.
 * admitted_ms may be NULL only when count == 0. Errors leave *a untouched.
 * Typically wired from bus_admission_plan().accepted_interval_ms. */
bus_adm_status_t bus_admission_init(bus_admission_t *a, size_t count,
                                    const uint32_t *admitted_ms,
                                    uint32_t sustain_threshold);

/* Consume ONE completion event from the accepted bus_schedule core.
 * ev->endpoint must be < count. Failed events freeze the window (degraded)
 * and never add gaps; recovered valid events reset the window and exclude
 * the recovery gap; healthy valid events with a gap append it and, once
 * the window is full, evaluate the nearest-rank P95 against the admitted
 * interval. When P95 stays above the admitted interval for
 * sustain_threshold consecutive healthy full-window updates, exactly ONE
 * capacity event is latched for that sustained run: *out_capacity_event
 * (optional, may be NULL) is set true on that update only. A normal update
 * (P95 <= admitted) clears the streak and re-arms. Errors leave *a and
 * *out_capacity_event untouched.
 *
 * Counter bounds: overage_streak is a saturating uint32 counter — once it
 * reaches UINT32_MAX further overage updates keep it at UINT32_MAX (it
 * never wraps back below the threshold, so a sustained run stays latched
 * and a threshold of UINT32_MAX itself can be met exactly). events_emitted
 * is a saturating uint64 lifetime counter: at UINT64_MAX it stops
 * incrementing, but each newly latched event is STILL reported through
 * *out_capacity_event. Normal updates, recovery and readmit reset the
 * streak to 0; events_emitted is only cleared by bus_admission_init. */
bus_adm_status_t bus_admission_observe(bus_admission_t *a,
                                       const bus_sched_completion_t *ev,
                                       bool *out_capacity_event);

/* Explicit re-admission / maintenance return for one endpoint: install
 * admitted_ms (> 0), reset the window (gaps, degraded flag, streak, latched
 * event) and re-arm the detector. The caller invokes this after it decides
 * to re-admit (and separately calls bus_schedule_set_accepted_interval) or
 * when returning from maintenance, because the old healthy baseline no
 * longer applies. Never mutates the scheduler. Errors leave *a untouched. */
bus_adm_status_t bus_admission_readmit(bus_admission_t *a, size_t endpoint,
                                       uint32_t admitted_ms);

/* Copy the current window snapshot for status reporting (§9.2/§9.3).
 * Errors leave *out untouched. */
bus_adm_status_t bus_admission_window_stats(const bus_admission_t *a,
                                            size_t endpoint,
                                            bus_adm_window_stats_t *out);

#ifdef __cplusplus
}
#endif

#endif /* FW_BUS_ADMISSION_H */