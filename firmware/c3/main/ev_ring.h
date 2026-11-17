/*
 * ev_ring - bounded event ring shared between tasks.
 *
 * T2-R1 #5: the maintenance event ring is written by several tasks
 * (main, ota_worker, the RPC task) and read by the RPC task for both the
 * status snapshot and event-frame transmission. Every access here is a
 * BOUNDED memory update guarded by caller-supplied lock callbacks, so no
 * path ever blocks or formats while holding the lock.
 *
 * Concurrency design (single-owner queue):
 *   - producers call ev_ring_produce() from any task (under the lock);
 *   - exactly ONE consumer (the RPC task) calls ev_ring_take_for_send()
 *     and owns all downstream formatting/USB work OUTSIDE the lock;
 *   - the ring doubles as the last-EV_RING_CAP retention buffer for
 *     status.get: sending an event does not remove it from history.
 *
 * Sequence numbers are uint16_t and wrap; pending/overwritten bookkeeping
 * uses modular arithmetic throughout. Portable: no ESP-IDF includes.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_EV_RING_H
#define FW_EV_RING_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define EV_RING_CAP 16
#define EV_TEXT_MAX 96
#define EV_SEV_MAX  8

typedef struct {
    char text[EV_TEXT_MAX];
    char sev[EV_SEV_MAX];
    uint64_t t_ms; /* producer timestamp (ms since boot) */
    uint16_t seq;  /* 1-based, wraps at 65536 */
} ev_event_t;

typedef struct {
    char text[EV_RING_CAP][EV_TEXT_MAX];
    char sev[EV_RING_CAP][EV_SEV_MAX];
    uint64_t t_ms[EV_RING_CAP];
    uint16_t seq_of[EV_RING_CAP]; /* seq stored in slot (guard) */
    uint16_t head_seq;            /* seq the next produce() takes; starts 1 */
    uint16_t send_seq;            /* seq of the next event still to send */
    uint8_t filled;               /* occupied slots, <= EV_RING_CAP */
    uint32_t dropped;   /* pending events lost to ring overwrite */
    uint32_t tx_failed; /* events consumed but their TX failed */
    /* lock callbacks: set once in init; every function below is a bounded
     * critical section. NULL = no locking (single-threaded host tests). */
    void (*lock_enter)(void *arg);
    void (*lock_exit)(void *arg);
    void *lock_arg;
} ev_ring_t;

/* lock_enter/lock_exit may be NULL (unlocked, single-threaded use). */
void ev_ring_init(ev_ring_t *r, void (*lock_enter)(void *),
                  void (*lock_exit)(void *), void *lock_arg);

/* Producer side, any task, never blocks: copy text/sev and bump cursors.
 * text/sev are truncated to EV_TEXT_MAX/EV_SEV_MAX like the old ring.
 * Returns the sequence number assigned to the event. */
uint16_t ev_ring_produce(ev_ring_t *r, const char *text, const char *sev,
                          uint64_t t_ms);

/* Consumer side (single owner). Copies the next unsent event and advances
 * the send cursor - the event is CONSUMED either way; if the caller's
 * transmission fails it must call ev_ring_note_tx_failed() for accounting.
 * Returns false when nothing is pending. */
bool ev_ring_take_for_send(ev_ring_t *r, ev_event_t *out);

/* Number of unsent events still retained (0..EV_RING_CAP). */
int ev_ring_pending(const ev_ring_t *r);

void ev_ring_note_tx_failed(ev_ring_t *r);

/* Copy up to `max` most recent events, newest first. Returns the count. */
int ev_ring_snapshot_newest_first(ev_ring_t *r, ev_event_t *out, int max);

void ev_ring_stats(const ev_ring_t *r, uint32_t *dropped,
                   uint32_t *tx_failed);

#endif /* FW_EV_RING_H */
