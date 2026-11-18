/*
 * gateway_send_pump - W4 QoS 1 MQTT send coordinator over the accepted
 * telemetry_pipeline_t and telemetry_delivery API (design 系统设计文档.md
 * §6.3/§9.3, docs/project-status.md, spec REVC-M1-W4-C3-MQTT-PUMP).
 *
 * SCOPE: the synchronous, serialized owner-side pump that drives ONE
 * connection's publish loop. It composes the REAL pipeline (never a copy):
 * every send is selected through td_select() on pipeline->delivery (which
 * already enforces safety-slot -> CONTROL -> LIVE -> history priority, the
 * deferred-retry preemption and the single-flight gate), handed to an
 * injected synchronous transport submit callback, and confirmed through
 * td_submit_send()/td_puback(). This module adds exactly what the wiring
 * layer owns per the delivery contract: connection generations, the
 * ready/offline gate for pipeline->link_online, the bounded PUBACK wait
 * (whose expiry retires the whole generation), retry pacing after
 * refusal / negative PUBACK, and replay round pacing in TIME (at most
 * TD_REPLAY_BATCH_MAX history sends per configured round interval, §9.3
 * 每批最多补发4条并让位于实时队列).
 *
 * NOT SCOPE (coordinator/wiring owns): TLS, connect/SUBACK and command
 * subscriptions, status/challenge RESPONSE traffic (it bypasses this pump
 * on its own lane), the real reconnect procedure and task serialization,
 * and any QoS transport handling beyond QoS 1 PUBACK (PUBREC/PUBCOMP/QoS 2
 * exchanges, flow-control windows). The adapter layer schedules RAW MQTT
 * events to the owner task; this module never sleeps, allocates, locks or
 * touches the network.
 *
 * PORTABILITY CONTRACT: C17, no ESP-IDF includes, no heap, no I/O, no
 * waiting, no locks, no global mutable state. All storage is caller-owned
 * (the gw_pump_t object; the bound telemetry_pipeline_t and its pools stay
 * caller-owned and must outlive the binding). ONE owner serializes every
 * call on one pump (and the whole pipeline): the submit callback is invoked
 * synchronously from gw_pump_tick() ONLY, and it MUST NOT call back into
 * this module before tick returns (no re-entrancy) - the adapter queues
 * raw events and the owner drains them as separate gw_pump_on_puback() /
 * gw_pump_on_disconnect() calls.
 *
 * A zeroed gw_pump_t reads as "not started" (every entry point refuses
 * with GW_PUMP_ERR_STATE until gw_pump_start()).
 *
 * CALLING CONVENTIONS (the serialized wiring loop):
 *
 *   gw_pump_start()      bind pump -> pipeline -> submit callback for ONE
 *                        connection. generation must be NON-ZERO and
 *                        STRICTLY INCREASING across every start of this
 *                        pump object (the reconnect ladder). Resets all
 *                        pump bookkeeping and counters, clears fail-closed
 *                        state, forces the pump offline and CLEARS
 *                        pipeline->link_online (a new connection starts
 *                        unproven). The pipeline's cache and any retained
 *                        owner SURVIVE a start (reconnect keeps history).
 *   gw_pump_ready()      the caller green-lights the connection (its own
 *                        transport lifecycle + challenge/status gate
 *                        passed). Sets ready, sets pipeline->link_online
 *                        (the capture bridge switches to the live lane),
 *                        opens the replay-round time window at now_ms and
 *                        clears leftover pacing. Idempotent per
 *                        connection; re-calling it restarts the round
 *                        window. Before the green-light every gw_pump_tick
 *                        refuses with GW_PUMP_ERR_NOT_READY and NO submit
 *                        callback runs.
 *   gw_pump_tick()       one dispatch step (call in a loop from the owner
 *                        task): resolve the bounded PUBACK wait, then run
 *                        one select -> submit cycle. Outcomes below.
 *   gw_pump_on_puback()  the adapter decoded a QoS 1 PUBACK (generation =
 *                        the connection it arrived on, packet id, reason
 *                        >= 0x80 -> negative). If the bounded PUBACK wait
 *                        is already expired when the PUBACK is FIRST
 *                        handled, the timeout resolves BEFORE td_puback()
 *                        runs (see TIMEOUT & LATE-ACK SAFETY) and the
 *                        PUBACK then classifies no-inflight. Otherwise the
 *                        classification passes through 1:1; a CONFIRMED or
 *                        NEGATIVE result clears the pump's in-flight
 *                        mirror; STALE / UNMATCHED / NO_INFLIGHT leave
 *                        pump state untouched.
 *   gw_pump_on_disconnect()  the connection of `generation` was lost. If
 *                        it is the CURRENT generation the pump goes
 *                        offline: ready cleared, pipeline->link_online
 *                        cleared, in-flight mirror cleared (td demotes a
 *                        submitted owner to a retained re-send). A STALE
 *                        callback (old generation) NEVER clears current
 *                        state. Recovery is a fresh gw_pump_start() with a
 *                        higher generation + gw_pump_ready().
 *
 * TICK OUTCOMES:
 *   GW_PUMP_SENT      one QoS 1 publish accepted by the transport and
 *                     recorded SUBMITTED; the bounded PUBACK wait started.
 *   GW_PUMP_WAITING   a publish is SUBMITTED and the bounded wait has not
 *                     expired; nothing else to do this step.
 *   GW_PUMP_TIMEOUT_RETAINED  the bounded wait expired: td_inflight_timeout()
 *                     retained the owner AND the pump retired the
 *                     generation - ready and pipeline->link_online were
 *                     cleared and every further tick/ready on this
 *                     generation refuses with GW_PUMP_ERR_FAIL_CLOSED
 *                     until a fresh gw_pump_start() supplies a strictly
 *                     greater generation (acquisition runs offline through
 *                     the cache lane meanwhile).
 *   GW_PUMP_REFUSED   the transport submit callback refused: a NEVER-SENT
 *                     history extract (attempt 1) went back to the cache
 *                     (td_select_cancel), while a refused history RETRY
 *                     (attempt > 1) stayed pinned with its eviction
 *                     protection, hand-off time and preserved attempt,
 *                     exactly like realtime bytes; retry paced. NO extract
 *                     is ever consumed (lost) by a refusal.
 *   GW_PUMP_PACED     work is pending but a pacing window holds it (retry
 *                     backoff after refusal/negative/timeout, or the
 *                     replay round interval with the 4-per-round budget
 *                     spent).
 *   GW_PUMP_OVERSIZED the selector's next record exceeds the pipeline's
 *                     realtime retention pool (TD_ERR_INFLIGHT_OVERSIZE):
 *                     the source queue record is UNTOUCHED; the wiring
 *                     must size inflight_pool >= TD_ENTRY_MAX_BYTES.
 *                     Paced to avoid a hot loop; surfaced in stats.
 *   GW_PUMP_IDLE     nothing selectable (selector empty, no history, no
 *                    retained owner).
 *
 * TIMEOUT & LATE-ACK SAFETY (a timed-out generation refuses all further
 * sends, whatever packet id the SDK would assign next):
 *   - the bounded PUBACK wait expires when now_ms >= submitted_ms +
 *     ack_timeout_ms (EQUALITY COUNTS as expired); it is applied at the
 *     first tick at/after that deadline AND at the first PUBACK handled
 *     at/after it - the timeout always resolves BEFORE td_puback() runs;
 *   - resolving the timeout demotes and retains the owner
 *     (td_inflight_timeout: original bytes, identity and hand-off time,
 *     attempt++), clears ready and pipeline->link_online, and RETIRES the
 *     generation: every later tick/ready refuses with
 *     GW_PUMP_ERR_FAIL_CLOSED until a fresh gw_pump_start() supplies a
 *     strictly greater generation;
 *   - a PUBACK first handled at/after the deadline therefore classifies
 *     TD_ACK_NO_INFLIGHT (nothing is submitted once the wait expired),
 *     and since no new submission can ever exist on the retired
 *     generation, a late ACK can never confirm a new owner at ANY packet
 *     id; after the reconnect the old generation's PUBACKs are stale by
 *     generation, so a re-used packet id value cannot collide either;
 *   - the fail-closed path also covers "real publish succeeded but
 *     td_submit_send failed" and "accepted callback reported packet
 *     id 0": ownership would be ambiguous, so the pump stops and
 *     requests retirement instead of guessing.
 *
 * TIME DOMAINS: one caller-supplied monotonic millisecond clock for
 * gw_pump_ready/tick/on_puback/stats; times must be non-decreasing across
 * those calls on one pump (GW_PUMP_ERR_TIME otherwise, state untouched).
 * The pipeline's separate cache-handoff and select/submit watermarks stay
 * owned by td; keep capture/queue timestamps coherent with the same boot
 * clock. Configuration (ack_timeout_ms, retry_backoff_ms,
 * replay_round_interval_ms) must all be non-zero.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_GATEWAY_SEND_PUMP_H
#define FW_GATEWAY_SEND_PUMP_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "telemetry_pipeline.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    GW_PUMP_OK = 0,
    GW_PUMP_ERR_NULL,        /* required pointer argument was NULL */
    GW_PUMP_ERR_ARGS,        /* zero/non-increasing generation, zero config
                              * field, zero PUBACK packet id, ... */
    GW_PUMP_ERR_STATE,       /* not started, or a desync the caller must not
                              * paper over (td refused a step as inconsistent) */
    GW_PUMP_ERR_NOT_READY,   /* tick before the caller green-light or after a
                              * loss: no select, no submit callback */
    GW_PUMP_ERR_TIME,        /* caller time went backwards; state untouched */
    GW_PUMP_ERR_FAIL_CLOSED, /* this generation is finished (bounded PUBACK
                              * wait expired, submit bookkeeping failure,
                              * invalid packet id): retire the connection
                              * with a fresh gw_pump_start() */
    /* tick outcomes */
    GW_PUMP_SENT,            /* one QoS 1 publish submitted; wait started */
    GW_PUMP_WAITING,         /* submitted; bounded PUBACK wait not expired */
    GW_PUMP_TIMEOUT_RETAINED,/* bounded wait expired; owner retained, the
                              * generation retired (offline, fresh start
                              * required before any further send) */
    GW_PUMP_REFUSED,         /* transport refused; bytes preserved; paced */
    GW_PUMP_PACED,           /* pending work held by a pacing window */
    GW_PUMP_OVERSIZED,       /* selector record > realtime pool; untouched */
    GW_PUMP_IDLE,            /* nothing selectable */
    /* PUBACK outcomes (td classifications pass through) */
    GW_PUMP_ACK_CONFIRMED,
    GW_PUMP_ACK_NEGATIVE,
    GW_PUMP_ACK_STALE,
    GW_PUMP_ACK_UNMATCHED,
    GW_PUMP_ACK_NO_INFLIGHT,
    /* disconnect outcomes */
    GW_PUMP_DISCONNECT_RETAINED, /* current generation lost; a submitted
                                  * owner was demoted for re-send */
    GW_PUMP_DISCONNECT_OFFLINE,  /* current generation lost; no owner was
                                  * submitted (pump went offline) */
    GW_PUMP_DISCONNECT_STALE,    /* old-generation callback; state untouched */
} gw_pump_status_t;

/* Stable human-readable name (never NULL). */
const char *gw_pump_status_str(gw_pump_status_t st);

/* Fail-closed causes surfaced through gw_pump_stats_t. */
typedef enum {
    GW_PUMP_FAIL_NONE = 0,
    GW_PUMP_FAIL_ACK_TIMEOUT,  /* bounded PUBACK wait expired: generation
                                * retired, fresh start required */
    GW_PUMP_FAIL_SUBMIT,      /* td_submit_send refused after a real publish */
    GW_PUMP_FAIL_INVALID_PID, /* accepted callback reported packet id 0 */
    GW_PUMP_FAIL_TD_STATE,    /* td refused a timeout/cancellation step */
} gw_pump_fail_cause_t;

/* Read-only message info handed to the submit callback with the borrowed
 * bytes (the td_msg_view_t fields the transport needs for topic/QoS
 * choice). attempt > 1 marks a transport re-send of a retained owner. */
typedef struct {
    td_kind_t kind;      /* TD_KIND_REALTIME (extracted) / TD_KIND_HISTORY */
    uint8_t class_tag;   /* TD_CLASS_* or the selector's tag (safety = 3) */
    uint32_t attempt;    /* 1 = first offer; > 1 = transport re-send */
    uint64_t id;         /* td's stable message identity */
} gw_pump_msg_info_t;

/* Synchronous, non-reentrant QoS 1 transport submit. Called ONLY from
 * gw_pump_tick(). Copy/consume the borrowed bytes BEFORE returning (they
 * point into td-owned pools valid only until the next td call). Return
 * true with *packet_id set to the NON-ZERO packet id the stack assigned
 * when the PUBLISH was placed on the wire; return false to refuse (no
 * publish happened). The callback MUST NOT call any gw_pump_* function
 * before tick returns - queue raw events and drain them as separate
 * gw_pump_on_puback()/gw_pump_on_disconnect() calls from the owner. */
typedef bool (*gw_pump_submit_fn)(void *ctx, const uint8_t *bytes, size_t len,
                                  const gw_pump_msg_info_t *msg,
                                  uint16_t *packet_id);

/* All fields must be non-zero. */
typedef struct {
    uint32_t ack_timeout_ms;         /* bounded PUBACK wait driving timeout */
    uint32_t retry_backoff_ms;       /* pace after refusal/negative/timeout */
    uint32_t replay_round_interval_ms; /* >= 1 replay round (<= 4 history
                                        * sends) may open per this interval */
    uint32_t inflight_window;         /* 0 or 1 keeps the legacy single owner;
                                       * otherwise <= TD_INFLIGHT_WINDOW_MAX */
} gw_pump_config_t;

/* Caller-owned pump object. Bind to one pipeline per connection; a fresh
 * gw_pump_start() may rebind. All fields are private. */
typedef struct {
    /* binding */
    telemetry_pipeline_t *pipeline;
    gw_pump_submit_fn submit_fn;
    void *submit_ctx;
    gw_pump_config_t cfg;
    /* connection state */
    bool started;
    bool ever_started;      /* remembers the generation ladder */
    bool ready;
    bool fail_closed;
    bool retire_requested;
    gw_pump_fail_cause_t fail_cause;
    uint32_t generation;    /* current connection generation (non-zero) */
    uint32_t highest_generation;
    /* in-flight mirror of td owners (authoritative state stays in td) */
    bool submitted;
    uint32_t submitted_generation;
    uint16_t submitted_packet_id;
    uint64_t submitted_ms;
    uint16_t last_packet_id;
    uint32_t inflight_window;
    uint32_t inflight_count;
    struct {
        uint32_t generation;
        uint16_t packet_id;
        uint64_t submitted_ms;
    } inflight[TD_INFLIGHT_WINDOW_MAX];
    /* retry pacing */
    bool paced;
    uint64_t pace_until_ms;
    /* replay round time window */
    bool has_round_time;
    uint64_t last_round_ms;
    /* caller time watermark */
    bool has_now;
    uint64_t last_now_ms;
    /* counters since gw_pump_start */
    uint64_t ticks;
    uint64_t ready_count;
    uint64_t sends;
    uint64_t refusals;
    uint64_t cancels_on_refusal;
    uint64_t timeouts;
    uint64_t confirms;
    uint64_t negatives;
    uint64_t stale_acks;
    uint64_t unmatched_acks;
    uint64_t no_inflight_acks;
    uint64_t disconnects;
    uint64_t stale_disconnects;
    uint64_t rounds_opened;
    uint64_t round_holds;
    uint64_t paced_holds;
    uint32_t busy_selects;
    uint32_t oversized_selects;
    uint32_t invalid_submits;
    uint32_t submit_errors;
} gw_pump_t;

/* Observable snapshot (counters since gw_pump_start). */
typedef struct {
    bool started;
    bool ready;
    bool fail_closed;
    bool retire_requested;
    gw_pump_fail_cause_t fail_cause;
    uint32_t generation;
    /* in-flight mirror */
    bool submitted;
    uint32_t submitted_generation;
    uint16_t submitted_packet_id;
    uint64_t submitted_ms;
    uint64_t submitted_age_ms;  /* now - submitted_ms (0 when not submitted) */
    uint64_t ack_deadline_ms;   /* submitted_ms + ack_timeout_ms (0 else) */
    uint32_t inflight_window;
    uint32_t inflight_count;
    /* pacing */
    bool paced;
    uint64_t pace_until_ms;
    uint64_t pace_remaining_ms; /* max(0, pace_until - now) */
    /* replay window */
    bool has_round_time;
    uint64_t last_round_ms;
    /* counters */
    uint64_t ticks;
    uint64_t ready_count;
    uint64_t sends;
    uint64_t refusals;
    uint64_t cancels_on_refusal;
    uint64_t timeouts;
    uint64_t confirms;
    uint64_t negatives;
    uint64_t stale_acks;
    uint64_t unmatched_acks;
    uint64_t no_inflight_acks;
    uint64_t disconnects;
    uint64_t stale_disconnects;
    uint64_t rounds_opened;
    uint64_t round_holds;
    uint64_t paced_holds;
    uint32_t busy_selects;
    uint32_t oversized_selects;
    uint32_t invalid_submits;
    uint32_t submit_errors;
} gw_pump_stats_t;

/* Bind one connection. pipeline, cfg and submit must be valid; generation
 * non-zero and strictly greater than every generation ever started on this
 * pump object. Resets bookkeeping/counters, clears fail-closed, forces
 * offline (ready = false, pipeline->link_online = false) and leaves the
 * pipeline's delivery state (cache, retained owners) untouched. On any
 * rejection the pump is not touched. */
gw_pump_status_t gw_pump_start(gw_pump_t *pump, telemetry_pipeline_t *pipeline,
                              const gw_pump_config_t *config,
                              gw_pump_submit_fn submit, void *submit_ctx,
                              uint32_t generation);

/* Caller green-light (transport up, challenge/status gate passed): the pump
 * goes ready, pipeline->link_online is set, the replay round window opens
 * at now_ms and leftover pacing clears. GW_PUMP_ERR_FAIL_CLOSED when the
 * pump already failed closed (retire via gw_pump_start first). */
gw_pump_status_t gw_pump_ready(gw_pump_t *pump, uint64_t now_ms);

/* One serialized dispatch step; see TICK OUTCOMES. Never selects or calls
 * the submit callback before the green-light or after a loss. */
gw_pump_status_t gw_pump_tick(gw_pump_t *pump, uint64_t now_ms);

/* Adapter-delivered QoS 1 PUBACK (negative = reason code >= 0x80). If the
 * bounded wait is already expired when this PUBACK is first handled (now_ms
 * >= submitted_ms + ack_timeout_ms - equality counts), the timeout resolves
 * BEFORE td_puback(): the owner is retained, the generation goes offline,
 * and this PUBACK then classifies no-inflight. Otherwise classifications
 * pass through from td; CONFIRMED/NEGATIVE clear the in-flight mirror,
 * NEGATIVE additionally paces the retry. */
gw_pump_status_t gw_pump_on_puback(gw_pump_t *pump, uint32_t generation,
                                   uint16_t packet_id, bool negative,
                                   uint64_t now_ms);

/* Adapter-delivered connection loss of `generation`. Current generation:
 * offline (ready and pipeline->link_online cleared, mirror cleared, td
 * demotes any submitted owner). Old generation: stale, nothing changes. */
gw_pump_status_t gw_pump_on_disconnect(gw_pump_t *pump, uint32_t generation);

/* Snapshot (see gw_pump_stats_t). now_ms must not predate the last
 * caller-supplied time. */
gw_pump_status_t gw_pump_stats(const gw_pump_t *pump, uint64_t now_ms,
                               gw_pump_stats_t *out);

#ifdef __cplusplus
}
#endif

#endif /* FW_GATEWAY_SEND_PUMP_H */
