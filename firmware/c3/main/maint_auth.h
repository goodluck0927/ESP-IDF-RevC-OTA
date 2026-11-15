/*
 * maint_auth - maintenance key provisioning, nonce/HMAC-SHA256 challenge
 * auth, rate limiting and single-use nonce state (design §15.2).
 *
 * NVS namespace "maint": key "mkey" = 32 raw key bytes.
 * key_id = hex(SHA256(mkey)[0..3]) — never derived from key material bytes.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_MAINT_AUTH_H
#define FW_MAINT_AUTH_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

#define MAINT_KEY_LEN        32
#define MAINT_KEY_HEX_LEN    64
#define MAINT_NONCE_LEN      8
#define MAINT_NONCE_HEX_LEN  16
#define MAINT_BOOT_ID_LEN    16
#define MAINT_HMAC_HEX_LEN   64
#define MAINT_AUTH_MAX_FAILS 5
#define MAINT_LOCKOUT_MS     60000
#define MAINT_NONCE_TTL_MS   30000
#define MAINT_SESSION_IDLE_MS 300000

typedef enum {
    MAINT_PROV_OK = 0,
    MAINT_PROV_ALREADY,      /* a key is already set; never overwritable */
    MAINT_PROV_PARAM,        /* key_hex malformed */
    MAINT_PROV_NVS,          /* write or readback verify failed */
    MAINT_PROV_INTERNAL,
} maint_prov_err_t;

const char *maint_prov_err_name(maint_prov_err_t e);

/* Load key from NVS (if any) and derive boot_id. Call once from main after
 * nvs_flash_init, before the RPC task starts. Returns esp_err_t. */
esp_err_t maint_auth_init(void);

bool maint_key_set(void);

/* key_id (8 hex chars). Empty string when no key provisioned. */
const char *maint_key_id(void);

/* Provision the first key. Writes NVS mkey and READS IT BACK to verify
 * before reporting success; on verify failure the partial write is erased
 * so a retry can start clean (coordinator requirement #2).
 * Does NOT create config; CLI uses auth + config.stage + config.commit. */
maint_prov_err_t maint_provision_key(const char *key_hex);

/* Generate a fresh hello nonce (single-use, TTL 30 s). */
esp_err_t maint_auth_new_nonce(char nonce_hex_out[MAINT_NONCE_HEX_LEN + 1]);

/* Verify an auth attempt against the outstanding nonce and boot_id.
 * Consumes the nonce on ANY outcome (single use). Applies fail-count
 * lockout. On success authorizes the session. */
typedef enum {
    MAINT_AUTH_OK = 0,
    MAINT_AUTH_NO_NONCE,     /* no outstanding nonce (expired/used/never) */
    MAINT_AUTH_LOCKED,       /* fail lockout active (remaining ms in *detail) */
    MAINT_AUTH_BAD_HMAC,
} maint_auth_err_t;

maint_auth_err_t maint_auth_verify(const char *hmac_hex, int *detail);

/* Session state; activity_ms refreshed by the RPC layer per valid request. */
bool maint_session_authorized(void);
void maint_session_touch(void);
void maint_session_invalidate(const char *reason);
const char *maint_session_last_reason(void);
uint64_t maint_session_last_activity_ms(void);

/* boot_id (16 hex chars), regenerated every boot from TRNG. */
const char *maint_boot_id(void);

#ifdef __cplusplus
}
#endif

#endif /* FW_MAINT_AUTH_H */
