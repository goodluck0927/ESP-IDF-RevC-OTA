/*
 * ev_ring - bounded event ring implementation. See header.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "ev_ring.h"

#include <string.h>

/* Slot index for a seq (CAP is a power of two). */
#define EV_IDX(seq) ((uint8_t)((seq) & (EV_RING_CAP - 1)))

/* bounded copy; producers may truncate like the old ring did */
static void copy_bounded(char *dst, const char *src, size_t cap)
{
    size_t i = 0;
    if (src != NULL) {
        while (i + 1 < cap && src[i] != '\0') {
            dst[i] = src[i];
            i++;
        }
    }
    dst[i] = '\0';
}

/* Unsent events still retained: modular distance send..head.
 * Invariant: pending <= EV_RING_CAP (the overwrite path below advances
 * send_seq whenever it would exceed it). */
static int ev_pending(const ev_ring_t *r)
{
    return (int)(uint16_t)(r->head_seq - r->send_seq);
}

void ev_ring_init(ev_ring_t *r, void (*lock_enter)(void *),
                  void (*lock_exit)(void *), void *lock_arg)
{
    memset(r, 0, sizeof(*r));
    r->lock_enter = lock_enter;
    r->lock_exit = lock_exit;
    r->lock_arg = lock_arg;
    /* seq 0 is a valid wrapped value; occupancy is tracked by `filled`
     * and slot ownership by seq_of[slot] == expected seq. */
    r->head_seq = 1;
    r->send_seq = 1;
}

uint16_t ev_ring_produce(ev_ring_t *r, const char *text, const char *sev,
                          uint64_t t_ms)
{
    if (r->lock_enter != NULL) {
        r->lock_enter(r->lock_arg);
    }

    uint16_t seq = r->head_seq;
    uint8_t idx = EV_IDX(seq);
    if (r->filled == EV_RING_CAP) {
        /* Overwrites the oldest retained slot. If that event was still
         * pending for send it can only be the exact oldest pending one
         * (pending == CAP); account for it and advance the send cursor so
         * take_for_send never reads an overwritten slot. */
        if (ev_pending(r) == EV_RING_CAP) {
            r->dropped++;
            r->send_seq = (uint16_t)(r->send_seq + 1);
        }
    } else {
        r->filled++;
    }
    r->seq_of[idx] = seq;
    copy_bounded(r->text[idx], text, EV_TEXT_MAX);
    copy_bounded(r->sev[idx], sev, EV_SEV_MAX);
    r->t_ms[idx] = t_ms;
    r->head_seq = (uint16_t)(seq + 1);

    if (r->lock_exit != NULL) {
        r->lock_exit(r->lock_arg);
    }
    return seq;
}

bool ev_ring_take_for_send(ev_ring_t *r, ev_event_t *out)
{
    if (r->lock_enter != NULL) {
        r->lock_enter(r->lock_arg);
    }

    bool got = false;
    if (ev_pending(r) > 0) {
        uint8_t idx = EV_IDX(r->send_seq);
        if (r->seq_of[idx] == r->send_seq && r->filled > 0) {
            if (out != NULL) {
                strcpy(out->text, r->text[idx]);
                strcpy(out->sev, r->sev[idx]);
                out->t_ms = r->t_ms[idx];
                out->seq = r->send_seq;
            }
            r->send_seq = (uint16_t)(r->send_seq + 1);
            got = true;
        }
    }

    if (r->lock_exit != NULL) {
        r->lock_exit(r->lock_arg);
    }
    return got;
}

int ev_ring_pending(const ev_ring_t *r)
{
    return ev_pending(r);
}

void ev_ring_note_tx_failed(ev_ring_t *r)
{
    if (r->lock_enter != NULL) {
        r->lock_enter(r->lock_arg);
    }
    r->tx_failed++;
    if (r->lock_exit != NULL) {
        r->lock_exit(r->lock_arg);
    }
}

int ev_ring_snapshot_newest_first(ev_ring_t *r, ev_event_t *out, int max)
{
    if (r->lock_enter != NULL) {
        r->lock_enter(r->lock_arg);
    }

    int n = 0;
    int count = r->filled;
    if (count > max) {
        count = max;
    }
    for (int i = 0; i < count; i++) {
        uint16_t seq = (uint16_t)(r->head_seq - 1 - (uint16_t)i);
        uint8_t idx = EV_IDX(seq);
        if (r->seq_of[idx] != seq) {
            break; /* defensive: slot no longer holds this event */
        }
        out[n].t_ms = r->t_ms[idx];
        out[n].seq = seq;
        strcpy(out[n].text, r->text[idx]);
        strcpy(out[n].sev, r->sev[idx]);
        n++;
    }

    if (r->lock_exit != NULL) {
        r->lock_exit(r->lock_arg);
    }
    return n;
}

void ev_ring_stats(const ev_ring_t *r, uint32_t *dropped,
                   uint32_t *tx_failed)
{
    if (dropped != NULL) {
        *dropped = r->dropped;
    }
    if (tx_failed != NULL) {
        *tx_failed = r->tx_failed;
    }
}
