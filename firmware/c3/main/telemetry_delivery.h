/*
 * telemetry_delivery - portable bounded RAM replay cache and single-flight
 * MQTT 5 QoS 1 acknowledgment ownership (design 系统设计文档.md §6.3/§9.3,
 * docs/project-status.md, spec REVC-M1-W4-QOS-REPLAY).
 *
 * SCOPE: two cooperating halves that the network wiring drives in one
 * serialized loop.
 *
 *   1. Bounded offline replay cache. Fixed entry count, explicit byte cap,
 *      caller-owned storage. It stores the acquisition bridge's PRE-ENCODED
 *      replayed=true immutable JSON records (bytes + length; the payload was
 *      produced by telemetry_json_encode and is opaque here - this module
 *      never parses, re-encodes or mutates record bytes). When full it
 *      evicts the oldest entry NOT protected by in-flight ownership, counts
 *      the eviction, and explicitly refuses (TD_ERR_CACHE_PROTECTED) when
 *      only the protected entry could make room. No heap, no disk, no
 *      blocking I/O, no SDK MQTT outbox. The current partition table has no
 *      storage partition, so RAM-only acceptance deliberately excludes any
 *      persistence across reboot.
 *
 *   2. Single in-flight acknowledgment ownership. Exactly one message is
 *      owned at a time: either a REALTIME record whose bytes were extracted
 *      (copied) out of the injected selector's source queue, or a HISTORY
 *      record that stays pinned (protected) inside the cache. The owner is
 *      retained until a successful MQTT 5 PUBACK arrives whose connection
 *      generation matches the submit-time generation AND whose packet
 *      identifier is non-zero and matches the submitted one. Sending is
 *      accepted to be different from confirmation: negative PUBACK,
 *      disconnect, timeout, stale generation, duplicate/late PUBACK and
 *      packet-id reuse all have the explicit classifications documented
 *      below. Offline retry re-offers the ORIGINAL acquisition content and
 *      message identity; the wiring layer maps stack events, manages
 *      connection generations and owns every active retry pacing decision -
 *      this module only classifies outcomes and keeps observability
 *      counters. No esp-mqtt outbox is used or required.
 *
 * PORTABILITY CONTRACT: C17, no ESP-IDF includes, no heap, no I/O, no
 * waiting, no locks, no global mutable state. All storage is caller-owned
 * (the td_t object, the cache byte pool and the realtime retention pool);
 * the caller serializes EVERY call (single owner task or external lock).
 * Every operation is a bounded memory update: worst case one memmove of at
 * most cache_pool_size bytes, one scan of at most entry_cap metadata
 * entries, or one memcpy of at most TD_ENTRY_MAX_BYTES bytes.
 *
 * CALLING CONVENTIONS (the wiring loop):
 *
 *   td_init()            bind caller storage + the optional selector.
 *   td_cache_store()     acquisition bridge hands over one replayed=true
 *                        encoded record (also usable while a message is
 *                        in flight; eviction then skips the pinned entry).
 *   td_select()          choose the NEXT message to publish. Returns a
 *                        BORROWED view (see borrowing rules). Selection
 *                        order: (a) the injected selector first - it owns
 *                        the control-before-realtime order, e.g. a
 *                        trampoline over tx_queue_dequeue() already yields
 *                        CONTROL before LIVE and never touches the
 *                        independent safety slot; (b) then, only when the
 *                        selector is empty, the OLDEST unreserved cache
 *                        entry, consuming one unit of the per-round replay
 *                        budget (TD_REPLAY_BATCH_MAX = 4); (c) while a
 *                        message is SUBMITTED (awaiting PUBACK) selection
 *                        is refused with TD_ERR_INFLIGHT_BUSY - new
 *                        realtime/control traffic waits for any in-flight
 *                        confirmation, timeout or disconnect, then takes
 *                        priority again: a demoted HISTORY retry (attempt
 *                        > 1 after timeout/disconnect/negative PUBACK) is
 *                        PREEMPTED by pending selector traffic - the
 *                        retry is deferred (stays cached, protected from
 *                        eviction, original bytes and hand-off time, retry
 *                        attempt preserved) and the control/live record is
 *                        selected; the deferred entry is the first history
 *                        record re-selected once the selector is idle;
 *                        (d) a FRESH (never-submitted) selection and a
 *                        retained REALTIME owner are re-yielded
 *                        idempotently, never silently lost (a fresh
 *                        selection was made while the selector was empty,
 *                        so priority was already honored; realtime cannot
 *                        go back behind its destructive pop).
 *
 *                        PREEMPTION ACCOUNTING (explicit): deferring a
 *                        history retry does NOT refund its consumed budget
 *                        unit; every re-selection of the deferred entry
 *                        consumes a NEW unit of the current round (heavy
 *                        control traffic therefore throttles replay until
 *                        td_replay_round_open(), by design per §9.3 让位
 *                        于实时队列). The preserved attempt counter keeps
 *                        marking the retry, and EVERY re-offer of an
 *                        attempt > 1 owner - idempotent re-yield or
 *                        deferred re-pin - counts in reselects_total;
 *                        stats expose history_deferred /
 *                        history_deferred_attempt /
 *                        preempted_history_total; no other diagnostics
 *                        change.
 *   td_submit_send()     the caller actually published the borrowed view
 *                        with QoS 1; hand over the non-zero packet id the
 *                        stack assigned and the current connection
 *                        generation. SELECTED -> SUBMITTED.
 *   td_puback()          a QoS 1 PUBACK arrived; the caller passes its
 *                        generation, packet id and whether the reason code
 *                        is negative (>= 0x80). Classification:
 *                        TD_ACK_CONFIRMED (match, positive: owner released,
 *                        pinned cache entry removed after this real send),
 *                        TD_ACK_NEGATIVE (match, negative: retained for
 *                        retry), TD_ACK_STALE (generation differs from the
 *                        submitted one: ignored + counted), TD_ACK_UNMATCHED
 *                        (same generation, different packet id: ignored +
 *                        counted), TD_ACK_NO_INFLIGHT (nothing submitted:
 *                        duplicate/late: ignored + counted). PACKET-ID
 *                        REUSE: matching is against the CURRENTLY submitted
 *                        (generation, packet id). If a retained owner was
 *                        re-sent and the stack reused the old packet-id
 *                        value, a late PUBACK for the earlier attempt still
 *                        confirms - correct, because both attempts published
 *                        identical bytes and the PUBACK proves broker
 *                        receipt of exactly those bytes on that connection.
 *   td_on_disconnect()   the connection of the given generation was lost.
 *                        If the submitted owner belongs to that generation
 *                        it is demoted to SELECTED (retained, attempt
 *                        count incremented) for transport re-send; any
 *                        later PUBACK carrying the old generation is stale.
 *   td_inflight_timeout() the wiring's bounded wait for the PUBACK expired.
 *                        SUBMITTED -> SELECTED (retained, attempt++). The
 *                        wiring decides WHEN; this call only classifies.
 *   td_select_cancel()   give a SELECTED (never submitted) HISTORY
 *                        selection back to the cache without sending: the
 *                        entry stays stored with its original hand-off
 *                        time, unreserved and selectable again. The replay
 *                        budget is NOT refunded (it counts selections).
 *                        A REALTIME selection cannot be canceled - the
 *                        selector's pop is destructive and there is no
 *                        back-store; it stays retained until PUBACK or an
 *                        explicit drop (TD_ERR_ARGS).
 *   td_inflight_drop()   the wiring's policy explicitly abandons the
 *                        in-flight message (too old, shutdown, ...): a
 *                        pinned cache entry is REMOVED and counted
 *                        separately from capacity eviction; a realtime
 *                        record is discarded and counted. Never silent.
 *   td_replay_round_open() allow a new batch of up to
 *                        TD_REPLAY_BATCH_MAX history selections (§9.3:
 *                        recover at most 4 per batch, then yield; init
 *                        opens the first round).
 *
 * BORROWING RULES: td_select() returns pointers INTO the module-managed
 * pools (the pinned cache entry or the realtime retention buffer). The
 * borrow is valid only until the NEXT call on this object that can mutate
 * it (any td_select/td_cache_store/td_submit_send/td_puback/
 * td_select_cancel/td_inflight_drop/td_init). The intended wiring runs
 * select -> MQTT publish -> submit back-to-back in one serialized task and
 * re-queries td_select() after every state change instead of caching views.
 *
 * TRANSPORT RE-SEND vs PRE-ENCODED HISTORY (§6.3 replay identity): retrying
 * a retained REALTIME owner re-publishes the exact immutable bytes that were
 * extracted from the source queue; it is a transport re-send of one live
 * message, NOT a cache replay record, and the capture metadata inside those
 * bytes (message_id, seq, timestamps, values) is untouched because the bytes
 * are copied verbatim. A HISTORY owner is a pre-encoded replayed=true cache
 * record; its stored hand-off time (enq_ms) and bytes are never rewritten
 * on any retry, re-selection or cancel - "禁止更新其采集时间". The module
 * never deletes a history record before an actual send confirmed by PUBACK,
 * an explicit wiring drop, or the mandated full-cache oldest-unprotected
 * eviction.
 *
 * TIME DOMAINS (both caller-supplied monotonic milliseconds, usually
 * esp_timer_get_time()/1000): cache hand-off times must be non-decreasing
 * across td_cache_store() calls; select/submit times must be non-decreasing
 * across td_select()/td_submit_send() calls. td_stats() requires now >= the
 * NEWEST pending cache hand-off time and >= the current owner's select and
 * submit times, so reported ages can never underflow.
 *
 * MEMORY: sizeof(td_t) is fixed (~12.5 KiB at the default 512-entry
 * metadata ring) plus the two caller pools. §9.3 defaults: 512 entries and
 * at most 256 KiB of cache pool bytes; the realtime retention pool should
 * be at least TD_ENTRY_MAX_BYTES so no selector record is refused.
 *
 * Downstream (NOT implemented here): esp-mqtt event mapping, connection
 * generation management, retry pacing/backoff, topic/QoS plumbing, RTOS
 * task wiring, Flash-backed persistence.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_TELEMETRY_DELIVERY_H
#define FW_TELEMETRY_DELIVERY_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "telemetry_json.h" /* TD_ENTRY_MAX_BYTES == TELEMETRY_JSON_MAX_BYTES;
                             * the chain is portable (ESP_PLATFORM-guarded). */

#ifdef __cplusplus
extern "C" {
#endif

/* §9.3 offline cache bounds: default 512 entries, never more. Embedders with
 * a smaller replay-record bound may override this compile-time maximum (and
 * the matching default) for every translation unit in the deployment. */
#ifndef TD_MAX_ENTRIES
#define TD_MAX_ENTRIES     512u
#endif
#ifndef TD_DEFAULT_ENTRIES
#define TD_DEFAULT_ENTRIES 512u
#endif

/* §9.3: at most 4 replay records per recovery round/batch. */
#define TD_REPLAY_BATCH_MAX 4u

/* Bounded concurrent QoS 1 owners. Sixteen covers a 500 ms scheduling
 * quantum plus margin at A22's 25 live samples/s (16 / 25 = 640 ms) while
 * keeping ownership metadata small. Existing safety-serialized callers keep
 * the default of one until they explicitly opt into the wider window. */
#define TD_INFLIGHT_WINDOW_MAX 16u
#define TD_INFLIGHT_WINDOW_DEFAULT 1u

/* Per-entry byte bound: one pre-encoded replayed=true telemetry record. */
#define TD_ENTRY_MAX_BYTES TELEMETRY_JSON_MAX_BYTES

/* Recommended selector class tags (selector-defined; passed through and
 * only mirrored into views/stats for the wiring's topic/QoS choices). */
#define TD_CLASS_CONTROL 0u /* e.g. tx_queue TX_QUEUE_PRIO_CONTROL */
#define TD_CLASS_LIVE    1u /* e.g. tx_queue TX_QUEUE_PRIO_LIVE */
#define TD_CLASS_REPLAY  2u /* history lane (set by this module) */

typedef enum {
    TD_OK = 0,
    TD_ERR_NULL,            /* required pointer argument was NULL */
    TD_ERR_ARGS,            /* bad capacity, zero length, packet id 0,
                             * cancel of a realtime selection, ... */
    TD_ERR_TIME,            /* caller time went backwards / stats now too
                             * old; state and outputs untouched */
    TD_ERR_OVERSIZE,        /* store: len > TD_ENTRY_MAX_BYTES or larger
                             * than the whole cache pool */
    TD_ERR_CACHE_PROTECTED, /* store: full and only the in-flight-protected
                             * entry could make room; nothing stored */
    TD_ERR_EMPTY,           /* select: selector empty AND no history record
                             * is selectable right now */
    TD_ERR_ROUND_EXHAUSTED, /* select: history is available but the 4-per-
                             * round replay budget is spent (open a round) */
    TD_ERR_INFLIGHT_BUSY,   /* select: a message is SUBMITTED awaiting its
                             * PUBACK (resolve it or time it out first) */
    TD_ERR_INFLIGHT_OVERSIZE, /* select: the selector's record exceeds the
                             * realtime retention pool; source untouched */
    TD_ERR_NOT_SELECTED,    /* submit/cancel/drop: no selection is held */
    TD_ERR_NOT_SUBMITTED,   /* timeout: nothing is awaiting a PUBACK */
    TD_DISCONNECT_RETAINED, /* disconnect matched the submitted generation;
                             * owner demoted and retained for re-send */
    TD_DISCONNECT_NOOP,     /* disconnect did not match any submission */
    TD_ACK_CONFIRMED,       /* PUBACK matched (generation, packet id) and
                             * was positive; owner released */
    TD_ACK_NEGATIVE,        /* PUBACK matched but reason >= 0x80; retained */
    TD_ACK_STALE,           /* PUBACK for a different generation; ignored */
    TD_ACK_UNMATCHED,       /* PUBACK packet id differs; ignored */
    TD_ACK_NO_INFLIGHT,     /* PUBACK with nothing submitted (duplicate or
                             * late); ignored */
    TD_TIMEOUT_RETAINED,    /* bounded wait expired: owner retained */
} td_status_t;

/* Stable human-readable name (never NULL). */
const char *td_status_str(td_status_t st);

/* ---- injected selection interface (the realtime/control lane) ---- */

typedef enum {
    TD_SEL_POPPED = 0,  /* one record copied into out[0..cap); *out_len and
                         * *out_class set (class tag selector-defined) */
    TD_SEL_EMPTY,       /* no realtime/control record pending */
    TD_SEL_ERROR,       /* a record was pending but did not fit cap: the
                         * source must remain UNTOUCHED (e.g. map
                         * tx_queue_dequeue() ERR_SHORT_BUF here); the
                         * module reports TD_ERR_INFLIGHT_OVERSIZE */
} td_sel_result_t;

/* Pop the next realtime/control record (control-first order is the
 * selector's own policy). The trampoline owns the source queue. */
typedef td_sel_result_t (*td_pop_fn)(void *user, uint8_t *out, size_t cap,
                                     size_t *out_len, uint8_t *out_class);

typedef struct {
    td_pop_fn pop; /* NULL -> history-only delivery (replay drains) */
    void *user;
} td_selector_t;

/* ---- kinds and the single in-flight slot ---- */

typedef enum {
    TD_KIND_REALTIME = 0, /* bytes extracted from the selector's source */
    TD_KIND_HISTORY = 1,  /* pre-encoded replayed=true cache record */
} td_kind_t;

typedef enum {
    TD_SLOT_EMPTY = 0,    /* no owner; selection possible */
    TD_SLOT_SELECTED,     /* owner pinned, not yet submitted (fresh select,
                           * failure demotion or idempotent re-yield) */
    TD_SLOT_SUBMITTED,    /* published; awaiting the matching PUBACK */
} td_slot_state_t;

/* Borrowed, read-only view of the current selection (see BORROWING RULES).
 * attempt is 1 for the first offer of this owner and increments on every
 * negative-ack/disconnect/timeout demotion, so the wiring can flag
 * transport re-sends. id is the module's stable message identity counter
 * (cache hand-off id or realtime pin id). */
typedef struct {
    const uint8_t *bytes; /* borrowed; NOT NUL-terminated */
    size_t len;
    td_kind_t kind;
    uint8_t class_tag;    /* selector tag, or TD_CLASS_REPLAY for history */
    uint32_t attempt;
    uint64_t id;
} td_msg_view_t;

/* One cache entry's metadata (payload bytes sit contiguously in the pool). */
typedef struct {
    uint64_t enq_ms; /* bridge hand-off (capture-path) time; immutable */
    uint64_t id;     /* monotonic identity, assigned at store */
    uint64_t selected_ms; /* realtime staging/retry hand-off watermark */
    uint32_t len;
    uint32_t attempt;
    td_kind_t kind;  /* HISTORY for cache input; REALTIME for staged live data */
    uint8_t class_tag; /* selector class, or TD_CLASS_REPLAY for history */
    bool retry;      /* demoted after negative PUBACK/loss: protected */
    bool reserved;   /* selected/submitted/retrying: never evicted */
} td_ent_t;

/* PID-keyed QoS 1 owner metadata. Payload bytes remain in the bounded cache
 * pool, so this ring grows only with control state, not payload copies. */
typedef struct {
    td_slot_state_t state;
    td_kind_t kind;
    uint8_t class_tag;
    uint32_t attempt;
    uint64_t id;
    uint32_t generation;
    uint16_t packet_id;
    uint64_t selected_ms;
    uint64_t submitted_ms;
} td_inflight_slot_t;

/* Caller-owned delivery object. Storage layout mirrors tx_queue: occupied
 * cache payloads are contiguous in pool[0..bytes_used) in ring order. */
typedef struct {
    /* cache */
    uint8_t *cache_pool;
    size_t cache_pool_size;
    size_t entry_cap;               /* 1..TD_MAX_ENTRIES */
    td_ent_t ent[TD_MAX_ENTRIES];   /* metadata ring */
    size_t head;
    size_t count;
    size_t bytes_used;
    uint64_t last_store_ms;         /* cache time-domain watermark */
    bool has_store_time;
    /* realtime retention pool (extracted selector bytes) */
    uint8_t *live_pool;
    size_t live_pool_size;
    /* injected selector */
    td_pop_fn pop_fn;
    void *pop_user;
    /* current SELECTED owner (one at a time until its transport submit) */
    td_slot_state_t pin_state;
    td_kind_t pin_kind;
    uint8_t pin_class;
    uint32_t pin_attempt;
    uint32_t live_len;              /* REALTIME: bytes in live_pool */
    uint64_t pin_id;                /* cache entry id or realtime pin id */
    uint32_t pin_generation;        /* SUBMITTED only */
    uint16_t pin_packet_id;         /* SUBMITTED only; non-zero */
    uint64_t pin_select_ms;
    uint64_t pin_submit_ms;
    /* bounded SUBMITTED owner ring; live pumps can widen it from one */
    size_t inflight_window;
    size_t inflight_count;
    td_inflight_slot_t inflight[TD_INFLIGHT_WINDOW_MAX];
    /* preempted history retry: the entry stays cached and reserved while
     * the in-flight slot serves selector traffic; at most one exists (the
     * deferred entry is always the ring head, so the next history
     * selection re-pins it) */
    uint64_t defer_id;          /* 0 = none */
    uint32_t defer_attempt;     /* preserved retry diagnostics */
    /* replay round budget (§9.3) */
    uint32_t replay_budget;
    /* delivery time-domain watermark (select/submit) */
    uint64_t last_activity_ms;
    bool has_activity;
    /* identity source */
    uint64_t next_id;
    /* counters (since init) */
    uint64_t stored_total;
    uint64_t evicted_oldest_total;  /* capacity drops = dropped_samples */
    uint64_t selects_total;
    uint64_t reselects_total;       /* re-offers of attempt > 1 owners */
    uint64_t selector_selected_total;
    uint64_t selector_confirmed_total;
    uint64_t selector_dropped_total;
    uint64_t history_selected_total;
    uint64_t history_confirmed_total;
    uint64_t history_dropped_total; /* explicit policy drops */
    uint64_t submits_total;
    uint64_t acks_confirmed;
    uint64_t acks_negative;
    uint64_t acks_stale;
    uint64_t acks_unmatched;
    uint64_t acks_no_inflight;
    uint64_t disconnects_retained;
    uint64_t timeouts_retained;
    uint64_t timeout_generation_retained;
    uint64_t cancels_total;
    uint64_t drops_total;
    uint64_t preempted_history_total; /* demoted retries yielded to the
                                       * selector (deferred, not lost) */
    uint64_t replay_rounds_opened;
    uint32_t rej_invalid;           /* NULL data / zero length / pid 0 / ... */
    uint32_t rej_oversize;
    uint32_t rej_time;
    uint32_t rej_protected;         /* store refused: only pinned room left */
    uint32_t realtime_cache_refusals; /* selector untouched; protected cache full */
    uint32_t busy_selects;          /* selects refused: awaiting PUBACK */
    uint32_t round_exhausted_hits;  /* selects refused: budget spent */
    uint32_t inflight_oversize;     /* selects refused: live pool too small */
} td_t;

/* Observable snapshot. Ages are computed against the caller-supplied
 * monotonic now_ms; absent things report 0. */
typedef struct {
    /* cache */
    size_t cache_depth;
    size_t cache_bytes;
    size_t cache_entry_cap;
    size_t cache_byte_cap;
    uint64_t oldest_age_ms;      /* now - oldest pending hand-off time */
    uint64_t stored_total;
    uint64_t evicted_oldest_total;
    uint32_t rejected_invalid;
    uint32_t rejected_oversize;
    uint32_t rejected_time;
    uint32_t rejected_protected;
    uint32_t realtime_cache_refusals;
    /* replay pacing */
    uint32_t replay_budget_left; /* history selections left this round */
    uint64_t replay_rounds_opened;
    /* in-flight owner */
    td_slot_state_t inflight_state;
    td_kind_t inflight_kind;
    uint8_t inflight_class;
    uint32_t inflight_attempt;
    uint64_t inflight_id;
    uint32_t inflight_generation; /* SUBMITTED only */
    uint16_t inflight_packet_id;  /* SUBMITTED only */
    uint64_t inflight_age_ms;     /* now - pin select time */
    uint64_t inflight_submit_age_ms; /* now - submit time (0 if unset) */
    size_t inflight_count;
    size_t inflight_window;
    bool history_deferred;        /* a preempted retry waits protected */
    uint32_t history_deferred_attempt; /* its preserved attempt counter */
    /* lane counters */
    uint64_t selects_total;
    uint64_t reselects_total;
    uint64_t selector_selected_total;
    uint64_t selector_confirmed_total;
    uint64_t selector_dropped_total;
    uint64_t history_selected_total;
    uint64_t history_confirmed_total;
    uint64_t history_dropped_total;
    uint64_t submits_total;
    uint64_t acks_confirmed;
    uint64_t acks_negative;
    uint64_t acks_stale;
    uint64_t acks_unmatched;
    uint64_t acks_no_inflight;
    uint64_t disconnects_retained;
    uint64_t timeouts_retained;
    uint64_t timeout_generation_retained;
    uint64_t cancels_total;
    uint64_t drops_total;
    uint64_t preempted_history_total;
    uint32_t busy_selects;
    uint32_t round_exhausted_hits;
    uint32_t inflight_oversize;
} td_stats_t;

/* Init configuration: all storage is caller-owned and exclusively bound to
 * this object until the next td_init(). cache_pool_size is the explicit
 * byte cap (§9.3 guidance: <= 256 KiB); entry_cap is 1..TD_MAX_ENTRIES
 * (TD_DEFAULT_ENTRIES = 512). live_pool must hold the largest selector
 * record (guidance: >= TD_ENTRY_MAX_BYTES). selector.pop == NULL selects
 * history-only mode. On rejection *d is not touched. */
typedef struct {
    uint8_t *cache_pool;
    size_t cache_pool_size;
    size_t entry_cap;
    uint8_t *live_pool;
    size_t live_pool_size;
    td_selector_t selector;
} td_init_t;

/* Initialize (or re-initialize, clearing everything incl. counters and the
 * first replay round budget). See td_init_t for validation. */
td_status_t td_init(td_t *d, const td_init_t *cfg);

/* Store one pre-encoded replayed=true record (bridge hand-off; opaque
 * immutable bytes). Validation order: NULL -> zero length -> oversize
 * (> TD_ENTRY_MAX_BYTES or > cache_pool_size) -> backwards time -> make
 * room by evicting oldest UNRESERVED entries. Refusal TD_ERR_CACHE_PROTECTED
 * means only the in-flight-protected entry could make room. Any rejection
 * leaves the cache and counters-of-acceptance untouched and bumps only the
 * matching rejection counter. Equal bytes are distinct records (no dedup). */
td_status_t td_cache_store(td_t *d, const uint8_t *bytes, size_t len,
                           uint64_t enq_ms);

/* Open a new replay round: allow up to TD_REPLAY_BATCH_MAX fresh history
 * selections. Init opens the first round (not counted here). */
td_status_t td_replay_round_open(td_t *d);

/* Choose the next message to publish (see CALLING CONVENTIONS for the
 * order, the single-flight gate and retry preemption). Fills *out with a
 * borrowed view. TD_ERR_EMPTY / TD_ERR_ROUND_EXHAUSTED /
 * TD_ERR_INFLIGHT_BUSY / TD_ERR_INFLIGHT_OVERSIZE classify every refusal;
 * on refusal *out is untouched and nothing NEW is pinned or consumed (an
 * already-owned retry stays owned, including across a preemption consult
 * that failed on an oversized selector record). */
td_status_t td_select(td_t *d, uint64_t now_ms, td_msg_view_t *out);

/* The borrowed view was actually published with QoS 1: record the stack
 * assigned non-zero packet id and the current connection generation.
 * SELECTED -> SUBMITTED. Retrying a retained owner re-submits with a fresh
 * packet id (and generation, if reconnected); the bytes and identity stay
 * those of the pinned owner. */
td_status_t td_submit_send(td_t *d, uint16_t packet_id,
                           uint32_t generation, uint64_t now_ms);

/* Classify one arrived PUBACK (see CALLING CONVENTIONS). negative == true
 * for MQTT 5 reason code >= 0x80. Never mutates anything unless the result
 * is TD_ACK_CONFIRMED (owner released, pinned entry removed) or
 * TD_ACK_NEGATIVE (owner demoted to SELECTED, attempt++). */
td_status_t td_puback(td_t *d, uint32_t generation, uint16_t packet_id,
                      bool negative);

/* The connection of `generation` was lost. TD_DISCONNECT_RETAINED when a
 * submitted owner belonged to it (demoted for transport re-send; old
 * packet ids become stale), else TD_DISCONNECT_NOOP (a merely SELECTED
 * owner needs no demotion - it was never sent). */
td_status_t td_on_disconnect(td_t *d, uint32_t generation);

/* The wiring's bounded PUBACK wait expired: SUBMITTED -> SELECTED,
 * retained, attempt++. The wiring owns the wait duration and any re-send
 * pacing. */
td_status_t td_inflight_timeout(td_t *d);

/* Fail-close path for a wider window: retain every SUBMITTED owner from the
 * named generation after its bounded wait expires. Returns TD_TIMEOUT_RETAINED
 * when at least one owner was retained. */
td_status_t td_inflight_timeout_generation(td_t *d, uint32_t generation,
                                           size_t *retained_count);

/* Set the bounded owner limit (1..TD_INFLIGHT_WINDOW_MAX), only while no
 * owner is SELECTED or SUBMITTED. */
td_status_t td_set_inflight_window(td_t *d, size_t window);

/* Return a never-submitted HISTORY selection to the cache (unreserved,
 * stored, selectable again; hand-off time and budget unchanged). A
 * REALTIME selection cannot go back (destructive pop): TD_ERR_ARGS, the
 * owner stays retained. */
td_status_t td_select_cancel(td_t *d);

/* Explicitly abandon the in-flight owner (wiring policy). Removes a pinned
 * cache entry (counted as a policy drop, separate from capacity eviction)
 * or discards the realtime record; always counted, never silent. Valid in
 * SELECTED and SUBMITTED states. */
td_status_t td_inflight_drop(td_t *d);

/* Fill *out with the snapshot (see td_stats_t). now_ms must be >= every
 * pending cache hand-off time and the owner's select/submit times; on
 * TD_ERR_TIME *out is untouched. */
td_status_t td_stats(const td_t *d, uint64_t now_ms, td_stats_t *out);

#ifdef __cplusplus
}
#endif

#endif /* FW_TELEMETRY_DELIVERY_H */
