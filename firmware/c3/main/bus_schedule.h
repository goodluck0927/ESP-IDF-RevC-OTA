/*
 * bus_schedule - portable per-endpoint polling scheduler core for the
 * single-UART fast acquisition path (design §9.2 of 系统设计文档.md,
 * docs/project-status.md). SCOPE: a pure timing / failure-state machine
 * over caller-supplied monotonic milliseconds. It decides WHICH configured
 * endpoint the bus serves next, WHEN the next wake is, and tracks per-
 * endpoint schedule lag, valid-completion gaps and failure/backoff state.
 *
 * It is NOT the ESP-IDF bus task and deliberately has no opinion about
 * anything physical or platform-side. DOWNSTREAM (owned elsewhere, NOT
 * here):
 *   - admission calculation: combining configured interval, device minimum
 *     and bus budget into accepted_interval_ms, and P95 re-admission over
 *     the healthy window (§9.2) — this core only RECEIVES accepted values
 *     via init / bus_schedule_set_accepted_interval;
 *   - UART framing, DE control, response timeouts and quarantine
 *     enforcement (§4.2/§5.1) — including choosing the physical duration
 *     of any quarantine and deciding when to set the channel gate;
 *   - FreeRTOS bus_task wiring, the tx queue and message publication.
 *
 * Portability contract (same family as modbus_rtu/sensor_profile): C17,
 * no ESP-IDF calls, no allocation, no I/O, no global mutable state, no
 * dependence on the parallel W3 queue work. All state is caller-owned in
 * one fixed-capacity bus_schedule_t (at most BUS_SCHED_MAX_ENDPOINTS
 * endpoint slots). Time is a uint64_t monotonic millisecond count that the
 * CALLER supplies; the core never reads a clock and never guesses.
 *
 * Identity: each endpoint slot is keyed by (channel, address) with channel
 * 1..3 (J7/J9/J11, design §4.2) and address 1..247. The pair must be
 * unique; the SAME station address on two different channels is a valid,
 * fully independent configuration (workplan A02).
 *
 * Intervals: every endpoint carries three caller-supplied periods —
 * configured_interval_ms (target from device config), device_min_interval_ms
 * (device capability floor, caller's responsibility) and
 * accepted_interval_ms (the admitted operating period that this core
 * actually schedules at). The core performs NO device-capability guessing:
 * it never invents, clamps or repairs a bound; its only relational check is
 * accepted >= max(configured_interval_ms, device_min_interval_ms) —
 * admission may lengthen the period (e.g. bus budget) but never shorten it
 * below the requested target or the device floor (design §9.2; the W1
 * gateway-snapshot contract likewise rejects accepted_interval_ms <
 * sample_interval_ms).
 *
 * Scheduling policy (§9.2):
 *   - due-first: an endpoint is eligible when now >= its next_due AND
 *     now >= the not-before gate of its channel;
 *   - healthy-first: endpoints with no failure streak are preferred over
 *     endpoints that have failed (probe or 5 s backoff), so a failed probe
 *     never postpones healthy work and the diagnostic budget cannot
 *     swallow the bus;
 *   - earliest due first, with a rotating deterministic tie-break for
 *     equal dues (fair round-robin, testable);
 *   - one in-flight transaction: exactly one select must be completed
 *     (success or failure) before the next select; a transaction is
 *     completed exactly once — no same-transaction retries;
 *   - no catch-up bursts: after a completion the next due is
 *     due + accepted when the transaction finished inside its period, or
 *     now + accepted when it overran a full period — missed windows are
 *     skipped and collapsed, never made up; next_due is always > now.
 *
 * Failure handling (§9.2): a failed completion never retries in place;
 * the NEXT probe is deferred by the normal accepted period. After
 * BUS_SCHED_FAIL_LIMIT consecutive failures the endpoint enters 5 s
 * backoff (next probe at now + BUS_SCHED_BACKOFF_MS, repeated after every
 * further failed probe). A valid completion recovers the endpoint: the
 * streak is cleared and the event carries recovered=true. Gap reporting
 * follows actual_interval_ms (§9.2): the gap between consecutive valid
 * completions is reported for EVERY valid completion that has a valid
 * predecessor — including the recovery completion, whose gap spans the
 * fault (valid@1010, failure@2010, recovery@3010 reports gap 2000 ms);
 * only a first-ever valid completion has no gap. The last_valid baseline
 * is frozen during faults (failures never touch it). Downstream P95
 * re-admission must reset the healthy window at recovery and exclude the
 * recovered-marked gap (故障期间冻结健康基线，恢复先重置窗口); that P95
 * logic is downstream and out of scope here.
 *
 * Time safety: every time-taking operation rejects now < the last observed
 * now with BUS_SCHED_ERR_TIME, and every deadline addition is overflow-
 * checked and rejected with BUS_SCHED_ERR_OVERFLOW — arithmetic never
 * wraps. On any error return the scheduler state (and the caller's out
 * struct) is left untouched.
 *
 * Channel not-before gate: bus_schedule_set_channel_gate installs a
 * caller-chosen absolute time before which NO endpoint of that one channel
 * may be selected (other channels are unaffected). It exists so a caller
 * that owns response timeouts can quarantine a channel — e.g. after a
 * timeout — while the rest of the bus keeps running. DISCLAIMER: this core
 * does NOT claim the gate identifies late RTU bytes (bytes alone cannot be
 * attributed to a transaction — see modbus_rtu.h) and it does NOT choose
 * the physical quarantine duration; both the reason and the duration are
 * caller policy enforced downstream.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_BUS_SCHEDULE_H
#define FW_BUS_SCHEDULE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ---- fixed capacities and policy constants (design §9.2/§4.2/§4.3) ---- */

#define BUS_SCHED_MAX_ENDPOINTS 5u    /* five M1 endpoints (§4.3) */
#define BUS_SCHED_CHANNEL_MIN   1u    /* channel 1..3 == J7/J9/J11 (§4.2) */
#define BUS_SCHED_CHANNEL_MAX   3u
#define BUS_SCHED_ADDR_MIN      1u    /* station addresses 1..247 */
#define BUS_SCHED_ADDR_MAX      247u
#define BUS_SCHED_FAIL_LIMIT    3u    /* consecutive failures -> backoff */
#define BUS_SCHED_BACKOFF_MS    5000u /* backoff defer after FAIL_LIMIT */

/* ---- results ---- */

typedef enum {
    BUS_SCHED_OK = 0,       /* operation succeeded (see out struct) */
    BUS_SCHED_BUSY,         /* select: a transaction is already in flight */
    BUS_SCHED_ERR_NULL,     /* required pointer argument was NULL */
    BUS_SCHED_ERR_ARGS,     /* bad endpoint config / index / channel */
    BUS_SCHED_ERR_STATE,    /* complete without a selected transaction */
    BUS_SCHED_ERR_TIME,     /* now went backwards vs the last observed now */
    BUS_SCHED_ERR_OVERFLOW, /* a deadline computation would wrap uint64 */
} bus_sched_status_t;

/* Stable human-readable name (never NULL). */
const char *bus_sched_status_str(bus_sched_status_t st);

/* ---- configuration (per endpoint, all intervals in ms, none guessed) ---- */

typedef struct {
    uint8_t channel;                /* 1..3 (J7/J9/J11) */
    uint8_t addr;                   /* 1..247; (channel,addr) must be unique,
                                       same addr on another channel is valid */
    uint32_t configured_interval_ms; /* target period from configuration */
    uint32_t device_min_interval_ms; /* device capability floor (caller-supplied) */
    uint32_t accepted_interval_ms;   /* admitted period actually scheduled;
                                       must be >= device_min_interval_ms */
} bus_sched_endpoint_cfg_t;

/* Per-endpoint state. Core-written; callers may READ fields for status
 * reporting (§9.3 wants next_due/actual/accepted/lag per endpoint) but
 * must only mutate them through the API. */
typedef struct {
    /* fixed identity/config */
    uint8_t channel;
    uint8_t addr;
    uint32_t configured_interval_ms;
    uint32_t device_min_interval_ms;
    uint32_t accepted_interval_ms;
    /* dynamic scheduling/health state */
    uint64_t next_due_ms;        /* next monotonic ms this endpoint is due */
    uint32_t fail_streak;        /* consecutive failed completions */
    bool in_backoff;             /* streak reached BUS_SCHED_FAIL_LIMIT */
    bool has_last_valid_ms;      /* a valid completion was recorded */
    uint64_t last_valid_ms;      /* completion time of last valid read */
    bool has_last_lag_ms;        /* any completion recorded so far */
    uint64_t last_lag_ms;        /* lag of the most recent completion */
    bool has_actual_interval_ms; /* a gap between two valids recorded */
    uint64_t last_actual_interval_ms; /* last valid-to-valid completion gap
                                       * (recovery gaps included; P95
                                       * exclusion is downstream) */
} bus_sched_endpoint_t;

/* Caller-owned scheduler state; embed BUS_SCHED_MAX_ENDPOINTS slots. */
typedef struct {
    size_t count;
    bus_sched_endpoint_t ep[BUS_SCHED_MAX_ENDPOINTS];
    uint64_t gate_ms[BUS_SCHED_CHANNEL_MAX]; /* index channel-1; 0 = open */
    size_t cursor;                /* rotating tie-break position */
    bool has_inflight;            /* one transaction selected, not completed */
    size_t inflight_endpoint;
    uint64_t inflight_due_ms;     /* scheduled due being served */
    uint64_t inflight_selected_ms;
    uint64_t last_now_ms;         /* max time observed; backwards check */
} bus_schedule_t;

/* ---- select result ---- */

typedef struct {
    bool selected;          /* true: issue this transaction now */
    size_t endpoint;        /* slot index (selected) */
    uint8_t channel;        /* 1..3 (selected) */
    uint8_t addr;           /* 1..247 (selected) */
    uint64_t due_ms;        /* scheduled due served (selected) */
    uint64_t lag_at_select_ms; /* now - due at selection (selected) */
    bool has_next_wake_ms;  /* !selected: any endpoint configured? */
    uint64_t next_wake_ms;  /* !selected: earliest possible eligibility,
                             * considering per-channel gates */
} bus_sched_select_t;

/* ---- completion event (one per completed transaction) ---- */

typedef struct {
    size_t endpoint;
    uint8_t channel;
    uint8_t addr;
    bool valid;             /* echo of the ok argument */
    uint64_t due_ms;        /* due this transaction served */
    uint64_t lag_ms;        /* schedule lag: now - due (per event) */
    uint64_t next_due_ms;   /* endpoint's new next_due */
    uint32_t accepted_interval_ms; /* admitted period in force */
    bool first_failure;     /* streak transitioned 0 -> 1 (§9.2: publish
                             * health event immediately, before backoff) */
    bool recovered;         /* valid completion after >= 1 failure */
    bool entered_backoff;   /* streak reached FAIL_LIMIT this event */
    uint32_t fail_streak;   /* streak AFTER the event */
    bool in_backoff;        /* backoff state AFTER the event */
    bool has_gap_ms;        /* valid completions: gap to the previous valid
                             * completion (actual_interval_ms, recorded per
                             * sample). Absent ONLY on a first-ever valid;
                             * present on recovery completions, where
                             * recovered=true lets downstream P95 reset the
                             * healthy window and exclude this gap */
    uint64_t gap_ms;        /* now - last_valid (valid completions only) */
} bus_sched_completion_t;

/* ---- operations ---- */

/* Reset s and install `count` endpoints from cfgs (slot order is kept as
 * the caller's endpoint index). count may be 0 (permanently idle). Every
 * endpoint becomes due now + its accepted interval. All channel gates open
 * (0). Errors (NULL, count > MAX, bad channel/addr, zero interval,
 * accepted below max(configured, device_min), duplicate (channel,addr),
 * now+accepted overflow) leave *s completely untouched. */
bus_sched_status_t bus_schedule_init(bus_schedule_t *s,
                                     const bus_sched_endpoint_cfg_t *cfgs,
                                     size_t count, uint64_t now_ms);

/* Select the next eligible transaction at now. BUS_SCHED_OK with
 * out->selected == true: the transaction described by out is in flight
 * and MUST be completed (once) via bus_schedule_complete. BUS_SCHED_OK
 * with out->selected == false: nothing eligible; sleep until
 * out->next_wake_ms (has_next_wake_ms false when no endpoints exist).
 * BUS_SCHED_BUSY when a transaction is already in flight (out untouched).
 * Selection prefers healthy (streak == 0) over failed endpoints, then the
 * earliest next_due, with a rotating deterministic tie-break among equal
 * dues. Backwards now -> BUS_SCHED_ERR_TIME, no state change. */
bus_sched_status_t bus_schedule_select(bus_schedule_t *s, uint64_t now_ms,
                                       bus_sched_select_t *out);

/* Complete the in-flight transaction exactly once. valid == true records
 * a valid read completion (gap/lag/baseline handling above); valid ==
 * false records a failure (streak, defer, backoff). Either way the
 * endpoint is rescheduled (never re-issuing the same due) and the event is
 * reported through out. Requires a prior select (else BUS_SCHED_ERR_STATE)
 * and now >= the last observed now (else BUS_SCHED_ERR_TIME). If the new
 * next_due would wrap, returns BUS_SCHED_ERR_OVERFLOW with NO state change
 * (the transaction stays in flight; reinitialization is then required).
 * out is filled only on success. */
bus_sched_status_t bus_schedule_complete(bus_schedule_t *s, uint64_t now_ms,
                                         bool valid,
                                         bus_sched_completion_t *out);

/* Quarantine gate: no endpoint on `channel` (1..3) may be selected before
 * not_before_ms; other channels are unaffected. The value is an absolute
 * threshold, not a clock reading, so it is not backwards-checked (a past
 * value simply reopens the channel). Why and for how long is caller
 * policy; this core claims nothing about late RTU bytes and chooses no
 * physical duration. */
bus_sched_status_t bus_schedule_set_channel_gate(bus_schedule_t *s,
                                                 uint8_t channel,
                                                 uint64_t not_before_ms);

/* Downstream re-admission hook: replace the admitted period of endpoint
 * `endpoint` (affects every future next_due computation; the current
 * next_due is left as-is). Validated like init: > 0 and >= max(the
 * endpoint's configured interval, device_min_interval_ms). The P95/
 * admission DECISION is downstream. */
bus_sched_status_t bus_schedule_set_accepted_interval(bus_schedule_t *s,
                                                      size_t endpoint,
                                                      uint32_t accepted_ms);

#ifdef __cplusplus
}
#endif

#endif /* FW_BUS_SCHEDULE_H */
