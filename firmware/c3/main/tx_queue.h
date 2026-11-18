/*
 * tx_queue - portable bounded RAM send queue (design 系统设计文档.md §9.3,
 * docs/project-status.md). Scope: the real-time send queue only. It holds
 * opaque copied records in two priority classes (control/ACK/health first,
 * live samples second, FIFO within each class) plus ONE independent bounded
 * safety slot that never consumes regular record or byte capacity.
 *
 * Portability contract: C17, no ESP-IDF includes, no heap, no I/O, no
 * waiting, no locks and no global mutable state. All storage is caller-owned:
 * the caller provides the tx_queue_t object and the regular byte pool, and
 * serializes every call (single-owner or externally locked). Every operation
 * is a bounded memory update; the worst case is one memmove of at most
 * byte_cap bytes plus a scan of at most record_cap metadata entries.
 *
 * Capacity is explicit: record_cap is 1..TX_QUEUE_MAX_RECORDS (default
 * TX_QUEUE_DEFAULT_RECORDS = 128) and byte_cap is the caller-configured
 * positive size of the byte pool. A record is admitted only if BOTH bounds
 * still fit; equal payload bytes are distinct samples (no dedup, each
 * enqueue keeps its own monotonic enqueue time).
 *
 * Full-queue policy (§9.3): control/ACK/health enqueue returns ERR_BUSY;
 * live-sample enqueue returns ERR_LIVE_FULL so the caller can hand the
 * sample to the bounded offline cache (downstream W3/W4 work). Nothing is
 * ever silently discarded or overwritten. An occupied safety slot returns
 * ERR_SAFETY_BUSY; actuator decisions are NOT made here.
 *
 * Rejection policy: invalid capacity/arguments, non-monotonic enqueue time
 * and oversized records are rejected without touching queued bytes or
 * metadata. Regular and safety enqueue times are independent monotonic
 * (non-decreasing) domains; equal timestamps are allowed.
 *
 * Downstream (NOT implemented here): offline replay cache and its lane,
 * MQTT PUBACK ownership/retry, enqueue-latency measurement, RTOS task and
 * Flash wiring. This module alone does not satisfy design A22.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_TX_QUEUE_H
#define FW_TX_QUEUE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Regular queue hard bounds (§9.3: default 128 records, never more). A
 * deployment with a smaller byte pool may lower the maximum/default for every
 * translation unit; host tests keep the portable defaults. */
#ifndef TX_QUEUE_MAX_RECORDS
#define TX_QUEUE_MAX_RECORDS     128u
#endif
#ifndef TX_QUEUE_DEFAULT_RECORDS
#define TX_QUEUE_DEFAULT_RECORDS 128u
#endif

/* Independent safety slot payload bound (safety-stop results are small). */
#define TX_QUEUE_SAFETY_PAYLOAD_MAX 64u

/* Priority classes. CONTROL covers ACK/control/lease/health-change events;
 * LIVE covers real-time samples. Historical replay is a downstream lane and
 * is intentionally not accepted here. Lower value dequeues first. */
typedef enum {
    TX_QUEUE_PRIO_CONTROL = 0,
    TX_QUEUE_PRIO_LIVE = 1,
} tx_queue_prio_t;

typedef enum {
    TX_QUEUE_OK = 0,
    TX_QUEUE_ERR_NULL,       /* required pointer argument was NULL */
    TX_QUEUE_ERR_ARGS,       /* invalid capacity, priority or zero length */
    TX_QUEUE_ERR_TIME,       /* enqueue time went backwards (or stats now) */
    TX_QUEUE_ERR_OVERSIZE,   /* record can never fit the byte capacity */
    TX_QUEUE_ERR_BUSY,       /* control enqueue: regular queue full */
    TX_QUEUE_ERR_LIVE_FULL,  /* live enqueue: full; hand off to offline cache */
    TX_QUEUE_ERR_SAFETY_BUSY,/* independent safety slot already occupied */
    TX_QUEUE_ERR_EMPTY,      /* dequeue: nothing queued in that lane */
    TX_QUEUE_ERR_SHORT_BUF,  /* dequeue: caller buffer too small; data intact */
} tx_queue_status_t;

/* Human-readable name of a result (never NULL; stable spelling). */
const char *tx_queue_status_str(tx_queue_status_t st);

/* One queued regular record's metadata. Payload bytes live contiguously in
 * the caller pool in enqueue order; the queue compacts the pool on dequeue
 * so no offsets need to be stored. */
typedef struct {
    uint64_t enq_ms; /* monotonic enqueue time supplied by the caller */
    uint32_t len;    /* payload length in bytes */
    uint8_t prio;    /* tx_queue_prio_t */
} tx_queue_rec_t;

/* Caller-owned queue object. Declare it statically or inside another
 * caller-owned structure; never allocate it inside this module. The byte
 * pool handed to tx_queue_init() is exclusively owned by the queue until
 * re-init; its contents between bytes_used and byte_cap are scratch. */
typedef struct {
    uint8_t *pool;               /* caller-owned regular payload storage */
    size_t byte_cap;             /* positive byte bound == pool size */
    size_t record_cap;           /* 1..TX_QUEUE_MAX_RECORDS */
    tx_queue_rec_t rec[TX_QUEUE_MAX_RECORDS]; /* metadata ring */
    size_t head;                 /* ring index of the oldest record */
    size_t count;                /* queued regular records */
    size_t bytes_used;           /* queued regular payload bytes */
    uint64_t last_enq_ms;        /* last accepted regular enqueue time */
    bool has_enq_time;
    uint8_t safety_data[TX_QUEUE_SAFETY_PAYLOAD_MAX]; /* independent slot */
    uint32_t safety_len;
    bool safety_used;
    uint64_t safety_enq_ms;
    uint64_t last_safety_ms;     /* last accepted safety enqueue time */
    bool has_safety_time;
    uint64_t enqueued_total;     /* accepted regular enqueues since init */
    uint64_t dequeued_total;     /* successful regular dequeues since init */
    uint64_t safety_enqueued_total;
    uint64_t safety_dequeued_total;
    uint32_t rej_busy_control;   /* control enqueues rejected: full */
    uint32_t rej_full_live;      /* live enqueues rejected: full */
    uint32_t rej_safety_busy;    /* safety enqueues rejected: slot occupied */
    uint32_t rej_invalid;        /* NULL data / zero length / bad priority */
    uint32_t rej_time;           /* backwards enqueue time (either lane) */
    uint32_t rej_oversize;       /* record larger than its byte bound */
} tx_queue_t;

/* Observable snapshot. Ages are computed against a caller-supplied monotonic
 * now_ms; an empty lane reports age 0. Rejection counters are since init. */
typedef struct {
    size_t depth;                /* regular records queued */
    size_t bytes;                /* regular payload bytes queued */
    size_t record_cap;
    size_t byte_cap;
    bool safety_pending;
    uint64_t oldest_age_ms;      /* now - oldest regular enqueue time */
    uint64_t safety_age_ms;      /* now - safety enqueue time (0 if empty) */
    uint64_t enqueued_total;
    uint64_t dequeued_total;
    uint64_t safety_enqueued_total;
    uint64_t safety_dequeued_total;
    uint32_t rejected_busy_control;
    uint32_t rejected_full_live;
    uint32_t rejected_safety_busy;
    uint32_t rejected_invalid;
    uint32_t rejected_time;
    uint32_t rejected_oversize;
} tx_queue_stats_t;

/* Initialize (or re-initialize, clearing everything) a caller-owned queue.
 * pool must be non-NULL with pool_size > 0 (the explicit positive byte
 * bound); record_cap must be 1..TX_QUEUE_MAX_RECORDS. Use
 * TX_QUEUE_DEFAULT_RECORDS for the §9.3 default. On rejection *q is not
 * touched. The pool contents are undefined until written by enqueue. */
tx_queue_status_t tx_queue_init(tx_queue_t *q, uint8_t *pool,
                                size_t pool_size, size_t record_cap);

/* Copy one opaque record into the regular queue. Validation order:
 * NULL/zero-length/invalid priority -> oversize (len > byte_cap or
 * > UINT32_MAX) -> backwards time -> record/byte saturation. On saturation
 * CONTROL returns TX_QUEUE_ERR_BUSY and LIVE returns TX_QUEUE_ERR_LIVE_FULL
 * (caller must hand the sample to offline storage; it is not stored here).
 * Equal payload bytes are distinct samples. Any rejection leaves queued
 * bytes, metadata and totals untouched and bumps only the matching
 * rejection counter. */
tx_queue_status_t tx_queue_enqueue(tx_queue_t *q, tx_queue_prio_t prio,
                                   const uint8_t *data, size_t len,
                                   uint64_t enq_ms);

/* Remove the highest-priority oldest record (CONTROL before LIVE, FIFO
 * within each class) and copy it into the caller buffer. out and out_len
 * are required; out_enq_ms and out_prio may be NULL to skip those outputs.
 * ERR_EMPTY when nothing is queued; ERR_SHORT_BUF when out_cap < record
 * length — in both cases the record and all outputs stay intact. */
tx_queue_status_t tx_queue_dequeue(tx_queue_t *q, uint8_t *out,
                                   size_t out_cap, size_t *out_len,
                                   uint64_t *out_enq_ms,
                                   tx_queue_prio_t *out_prio);

/* Copy one safety record into the independent bounded slot. It never
 * consumes regular record or byte capacity and is never overwritten: an
 * occupied slot returns TX_QUEUE_ERR_SAFETY_BUSY. len must be
 * 1..TX_QUEUE_SAFETY_PAYLOAD_MAX. Safety enqueue times are monotonic within
 * their own domain, independent of regular enqueue times. No actuator
 * decision is made here; the caller owns the safety semantics. */
tx_queue_status_t tx_queue_safety_enqueue(tx_queue_t *q, const uint8_t *data,
                                          size_t len, uint64_t enq_ms);

/* Copy the pending safety record out and free the slot. Same buffer rules
 * as tx_queue_dequeue; out_enq_ms may be NULL. ERR_EMPTY when no safety
 * record is pending. */
tx_queue_status_t tx_queue_safety_dequeue(tx_queue_t *q, uint8_t *out,
                                          size_t out_cap, size_t *out_len,
                                          uint64_t *out_enq_ms);

/* Fill *out with the current snapshot. now_ms must be >= the enqueue time
 * of every currently pending record: it is checked against the NEWEST
 * pending regular record (accepted regular records are timestamp-ordered,
 * so that is the ring tail) and against the pending safety record. Ages
 * are computed from the oldest regular record (ring head). The historical
 * enqueue watermark is NOT used: after a priority dequeue removes a newer
 * record, stats at the remaining older enqueue time succeeds. On
 * inconsistency TX_QUEUE_ERR_TIME is returned and *out is untouched.
 * q/out NULL returns TX_QUEUE_ERR_NULL. */
tx_queue_status_t tx_queue_stats(const tx_queue_t *q, uint64_t now_ms,
                                 tx_queue_stats_t *out);

#ifdef __cplusplus
}
#endif

#endif /* FW_TX_QUEUE_H */
