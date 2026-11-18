/*
 * tx_queue - portable bounded RAM send queue implementation.
 * See tx_queue.h for the design contract (§9.3, workplan W3).
 *
 * Layout invariant: occupied regular payloads are stored contiguously in
 * pool[0..bytes_used) in enqueue order, matching the metadata ring order
 * from head. Enqueue appends at bytes_used; dequeue copies the selected
 * record out and compacts the pool with one bounded memmove, so priority
 * selection never fragments the pool and no allocation is ever needed.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "tx_queue.h"

#include <string.h>

const char *tx_queue_status_str(tx_queue_status_t st)
{
    switch (st) {
    case TX_QUEUE_OK:              return "OK";
    case TX_QUEUE_ERR_NULL:        return "ERR_NULL";
    case TX_QUEUE_ERR_ARGS:        return "ERR_ARGS";
    case TX_QUEUE_ERR_TIME:        return "ERR_TIME";
    case TX_QUEUE_ERR_OVERSIZE:    return "ERR_OVERSIZE";
    case TX_QUEUE_ERR_BUSY:        return "ERR_BUSY";
    case TX_QUEUE_ERR_LIVE_FULL:   return "ERR_LIVE_FULL";
    case TX_QUEUE_ERR_SAFETY_BUSY: return "ERR_SAFETY_BUSY";
    case TX_QUEUE_ERR_EMPTY:       return "ERR_EMPTY";
    case TX_QUEUE_ERR_SHORT_BUF:   return "ERR_SHORT_BUF";
    default:                       return "ERR_UNKNOWN";
    }
}

tx_queue_status_t tx_queue_init(tx_queue_t *q, uint8_t *pool,
                                size_t pool_size, size_t record_cap)
{
    if (q == NULL) {
        return TX_QUEUE_ERR_NULL;
    }
    if (pool == NULL || pool_size == 0u || record_cap == 0u ||
        record_cap > TX_QUEUE_MAX_RECORDS) {
        return TX_QUEUE_ERR_ARGS;
    }
    memset(q, 0, sizeof(*q));
    q->pool = pool;
    q->byte_cap = pool_size;
    q->record_cap = record_cap;
    return TX_QUEUE_OK;
}

tx_queue_status_t tx_queue_enqueue(tx_queue_t *q, tx_queue_prio_t prio,
                                   const uint8_t *data, size_t len,
                                   uint64_t enq_ms)
{
    size_t idx;

    if (q == NULL) {
        return TX_QUEUE_ERR_NULL;
    }
    if (data == NULL) {
        q->rej_invalid++;
        return TX_QUEUE_ERR_NULL;
    }
    if (len == 0u ||
        (prio != TX_QUEUE_PRIO_CONTROL && prio != TX_QUEUE_PRIO_LIVE)) {
        q->rej_invalid++;
        return TX_QUEUE_ERR_ARGS;
    }
    if (len > q->byte_cap || len > UINT32_MAX) {
        q->rej_oversize++;
        return TX_QUEUE_ERR_OVERSIZE;
    }
    if (q->has_enq_time && enq_ms < q->last_enq_ms) {
        q->rej_time++;
        return TX_QUEUE_ERR_TIME;
    }
    if (q->count == q->record_cap || len > q->byte_cap - q->bytes_used) {
        if (prio == TX_QUEUE_PRIO_CONTROL) {
            q->rej_busy_control++;
            return TX_QUEUE_ERR_BUSY;
        }
        q->rej_full_live++;
        return TX_QUEUE_ERR_LIVE_FULL;
    }

    idx = (q->head + q->count) % q->record_cap;
    q->rec[idx].enq_ms = enq_ms;
    q->rec[idx].len = (uint32_t)len;
    q->rec[idx].prio = (uint8_t)prio;
    memcpy(q->pool + q->bytes_used, data, len);
    q->bytes_used += len;
    q->count++;
    q->last_enq_ms = enq_ms;
    q->has_enq_time = true;
    q->enqueued_total++;
    return TX_QUEUE_OK;
}

tx_queue_status_t tx_queue_dequeue(tx_queue_t *q, uint8_t *out,
                                   size_t out_cap, size_t *out_len,
                                   uint64_t *out_enq_ms,
                                   tx_queue_prio_t *out_prio)
{
    size_t best = 0u;      /* ring position of the winner, relative to head */
    size_t best_off = 0u;  /* payload offset of the winner in the pool */
    size_t off = 0u;
    size_t i;
    size_t idx;
    size_t len;
    uint64_t enq_ms;
    uint8_t prio;
    uint8_t best_prio;

    if (q == NULL) {
        return TX_QUEUE_ERR_NULL;
    }
    if (out == NULL || out_len == NULL) {
        return TX_QUEUE_ERR_NULL;
    }
    if (q->count == 0u) {
        return TX_QUEUE_ERR_EMPTY;
    }

    /* CONTROL before LIVE; strict '<' keeps the oldest record within the
     * winning class because the ring is scanned in enqueue order. */
    best_prio = q->rec[q->head].prio;
    for (i = 1u; i < q->count; i++) {
        off += q->rec[(q->head + i - 1u) % q->record_cap].len;
        idx = (q->head + i) % q->record_cap;
        if (q->rec[idx].prio < best_prio) {
            best = i;
            best_off = off;
            best_prio = q->rec[idx].prio;
        }
    }

    idx = (q->head + best) % q->record_cap;
    len = q->rec[idx].len;
    enq_ms = q->rec[idx].enq_ms;
    prio = q->rec[idx].prio;
    if (out_cap < len) {
        return TX_QUEUE_ERR_SHORT_BUF; /* record and outputs stay intact */
    }

    memcpy(out, q->pool + best_off, len);
    memmove(q->pool + best_off, q->pool + best_off + len,
            q->bytes_used - best_off - len);
    if (best == 0u) {
        q->head = (q->head + 1u) % q->record_cap;
    } else {
        for (i = best; i + 1u < q->count; i++) {
            q->rec[(q->head + i) % q->record_cap] =
                q->rec[(q->head + i + 1u) % q->record_cap];
        }
    }
    q->count--;
    q->bytes_used -= len;
    q->dequeued_total++;

    *out_len = len;
    if (out_enq_ms != NULL) {
        *out_enq_ms = enq_ms;
    }
    if (out_prio != NULL) {
        *out_prio = (tx_queue_prio_t)prio;
    }
    return TX_QUEUE_OK;
}

tx_queue_status_t tx_queue_safety_enqueue(tx_queue_t *q, const uint8_t *data,
                                          size_t len, uint64_t enq_ms)
{
    if (q == NULL) {
        return TX_QUEUE_ERR_NULL;
    }
    if (data == NULL) {
        q->rej_invalid++;
        return TX_QUEUE_ERR_NULL;
    }
    if (len == 0u) {
        q->rej_invalid++;
        return TX_QUEUE_ERR_ARGS;
    }
    if (len > TX_QUEUE_SAFETY_PAYLOAD_MAX) {
        q->rej_oversize++;
        return TX_QUEUE_ERR_OVERSIZE;
    }
    if (q->has_safety_time && enq_ms < q->last_safety_ms) {
        q->rej_time++;
        return TX_QUEUE_ERR_TIME;
    }
    if (q->safety_used) {
        q->rej_safety_busy++;
        return TX_QUEUE_ERR_SAFETY_BUSY; /* never overwrite the slot */
    }

    memcpy(q->safety_data, data, len);
    q->safety_len = (uint32_t)len;
    q->safety_used = true;
    q->safety_enq_ms = enq_ms;
    q->last_safety_ms = enq_ms;
    q->has_safety_time = true;
    q->safety_enqueued_total++;
    return TX_QUEUE_OK;
}

tx_queue_status_t tx_queue_safety_dequeue(tx_queue_t *q, uint8_t *out,
                                          size_t out_cap, size_t *out_len,
                                          uint64_t *out_enq_ms)
{
    size_t len;

    if (q == NULL) {
        return TX_QUEUE_ERR_NULL;
    }
    if (out == NULL || out_len == NULL) {
        return TX_QUEUE_ERR_NULL;
    }
    if (!q->safety_used) {
        return TX_QUEUE_ERR_EMPTY;
    }
    len = q->safety_len;
    if (out_cap < len) {
        return TX_QUEUE_ERR_SHORT_BUF;
    }

    memcpy(out, q->safety_data, len);
    q->safety_used = false;
    q->safety_len = 0u;
    q->safety_dequeued_total++;

    *out_len = len;
    if (out_enq_ms != NULL) {
        *out_enq_ms = q->safety_enq_ms;
    }
    return TX_QUEUE_OK;
}

tx_queue_status_t tx_queue_stats(const tx_queue_t *q, uint64_t now_ms,
                                 tx_queue_stats_t *out)
{
    uint64_t oldest_age = 0u;
    uint64_t safety_age = 0u;

    if (q == NULL || out == NULL) {
        return TX_QUEUE_ERR_NULL;
    }
    if (q->count > 0u) {
        /* Accepted regular records are timestamp-ordered, so the newest
         * pending one sits at the ring tail. now must cover EVERY pending
         * record, not just the oldest; the historical enqueue watermark is
         * deliberately not used, so stats at an older remaining time still
         * succeeds after a priority dequeue removed a newer record. */
        uint64_t newest =
            q->rec[(q->head + q->count - 1u) % q->record_cap].enq_ms;
        if (now_ms < newest) {
            return TX_QUEUE_ERR_TIME;
        }
        /* now >= newest >= oldest, so this subtraction cannot underflow. */
        oldest_age = now_ms - q->rec[q->head].enq_ms;
    }
    if (q->safety_used) {
        if (now_ms < q->safety_enq_ms) {
            return TX_QUEUE_ERR_TIME;
        }
        safety_age = now_ms - q->safety_enq_ms;
    }

    memset(out, 0, sizeof(*out));
    out->depth = q->count;
    out->bytes = q->bytes_used;
    out->record_cap = q->record_cap;
    out->byte_cap = q->byte_cap;
    out->safety_pending = q->safety_used;
    out->oldest_age_ms = oldest_age;
    out->safety_age_ms = safety_age;
    out->enqueued_total = q->enqueued_total;
    out->dequeued_total = q->dequeued_total;
    out->safety_enqueued_total = q->safety_enqueued_total;
    out->safety_dequeued_total = q->safety_dequeued_total;
    out->rejected_busy_control = q->rej_busy_control;
    out->rejected_full_live = q->rej_full_live;
    out->rejected_safety_busy = q->rej_safety_busy;
    out->rejected_invalid = q->rej_invalid;
    out->rejected_time = q->rej_time;
    out->rejected_oversize = q->rej_oversize;
    return TX_QUEUE_OK;
}