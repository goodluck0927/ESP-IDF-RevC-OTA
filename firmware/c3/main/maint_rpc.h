/*
 * maint_rpc - USB Serial/JTAG framed maintenance RPC server (design §15.2).
 *
 * Ops (M0 subset): hello, auth, provision.key, status.get, config.get,
 * config.stage, config.commit, time.set, ota.status, ota.check, ota.retry,
 * reboot.
 *
 * Security model:
 *   - hello is open; every other op requires an authorized session except
 *     provision.key, which is open ONLY while no key is provisioned (and
 *     answers "already_provisioned" without leaking anything otherwise)
 *   - auth verifies HMAC-SHA256(key, "<nonce_hex>:<boot_id>") against the
 *     single-use nonce from hello (30 s TTL); 5 failures lock 60 s
 *   - session dies on USB disconnect (~150 ms confirmed) or 5 min idle
 *   - mutating ops are idempotent per request id + payload hash: responses
 *     (<=200 B) are replayed from a 64-entry RAM cache with a 10 min TTL
 *
 * Frames: see rpc_frame.h. Events are FLAG_EVENT frames; plain log text is
 * never mixed into the stream (design §15.2).
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_MAINT_RPC_H
#define FW_MAINT_RPC_H

#include <stdbool.h>
#include <stdint.h>

#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Start the RPC task (installs the USB Serial/JTAG driver). */
esp_err_t maint_rpc_start(void);

/* Heartbeat for selfcheck: task looped within the last 3 s. */
bool maint_rpc_alive(void);

/* Stack high-water check for the RPC task (floor in words). */
bool maint_rpc_stacks_ok(uint32_t floor_words);

/* Push an event into the recent-events ring and emit an event frame. */
void maint_rpc_eventf(const char *sev, const char *fmt, ...)
    __attribute__((format(printf, 2, 3)));

/* True when time was set via an authenticated time.set op (trusted enough
 * for report timestamps when SNTP is unavailable). */
bool maint_rpc_time_set(void);

#ifdef __cplusplus
}
#endif

#endif /* FW_MAINT_RPC_H */
