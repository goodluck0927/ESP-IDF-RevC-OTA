/*
 * maint_auth - maintenance key + HMAC challenge auth. See header.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "maint_auth.h"

#include <inttypes.h>
#include <stdio.h>
#include <string.h>

#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "nvs.h"
#include "psa/crypto.h"

static const char *TAG = "maint_auth";

#define NVS_NS_MAINT "maint"
#define NVS_KEY_MKEY "mkey"

static bool s_key_set = false;
static uint8_t s_key[MAINT_KEY_LEN];
static char s_key_id[9];      /* hex of sha256(key)[0..3] */
static char s_boot_id[MAINT_BOOT_ID_LEN + 1];
static char s_nonce_hex[MAINT_NONCE_HEX_LEN + 1];
static bool s_nonce_valid = false;
static int64_t s_nonce_expire_us = 0;
static int s_fail_count = 0;
static int64_t s_lockout_until_us = 0;
static bool s_authorized = false;
static uint64_t s_last_activity_ms = 0;
static char s_last_reason[32] = "init";

static void hex_encode(const uint8_t *data, size_t len, char *out)
{
    static const char hexd[] = "0123456789abcdef";
    for (size_t i = 0; i < len; i++) {
        out[i * 2] = hexd[data[i] >> 4];
        out[i * 2 + 1] = hexd[data[i] & 0xF];
    }
    out[len * 2] = '\0';
}

static int hex_decode_nibble(char c)
{
    if (c >= '0' && c <= '9') {
        return c - '0';
    }
    if (c >= 'a' && c <= 'f') {
        return c - 'a' + 10;
    }
    if (c >= 'A' && c <= 'F') {
        return c - 'A' + 10;
    }
    return -1;
}

static bool hex_decode(const char *s, size_t hex_len, uint8_t *out, size_t out_len)
{
    if (strlen(s) != hex_len || hex_len / 2 != out_len) {
        return false;
    }
    for (size_t i = 0; i < out_len; i++) {
        int hi = hex_decode_nibble(s[i * 2]);
        int lo = hex_decode_nibble(s[i * 2 + 1]);
        if (hi < 0 || lo < 0) {
            return false;
        }
        out[i] = (uint8_t)((hi << 4) | lo);
    }
    return true;
}

static bool hmac_hex_of(const uint8_t *key, size_t key_len, const char *msg,
                        uint8_t *out_bytes)
{
    psa_key_attributes_t attributes = PSA_KEY_ATTRIBUTES_INIT;
    psa_set_key_usage_flags(&attributes, PSA_KEY_USAGE_SIGN_MESSAGE);
    psa_set_key_algorithm(&attributes, PSA_ALG_HMAC(PSA_ALG_SHA_256));
    psa_set_key_type(&attributes, PSA_KEY_TYPE_HMAC);
    psa_set_key_bits(&attributes, PSA_BYTES_TO_BITS(key_len));
    mbedtls_svc_key_id_t key_id = MBEDTLS_SVC_KEY_ID_INIT;
    if (psa_import_key(&attributes, key, key_len, &key_id) != PSA_SUCCESS) {
        return false;
    }
    size_t mac_len = 0;
    psa_status_t st = psa_mac_compute(key_id, PSA_ALG_HMAC(PSA_ALG_SHA_256),
                                      (const uint8_t *)msg, strlen(msg),
                                      out_bytes, 32, &mac_len);
    psa_destroy_key(key_id);
    return st == PSA_SUCCESS && mac_len == 32;
}

esp_err_t maint_auth_init(void)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NS_MAINT, NVS_READONLY, &h);
    if (err == ESP_ERR_NVS_NOT_FOUND) {
        /* fresh device: no key, that is a legal factory state */
        s_key_set = false;
        s_key_id[0] = '\0';
    } else if (err != ESP_OK) {
        return err;
    } else {
        size_t len = sizeof(s_key);
        err = nvs_get_blob(h, NVS_KEY_MKEY, s_key, &len);
        nvs_close(h);
        if (err == ESP_ERR_NVS_NOT_FOUND) {
            s_key_set = false;
            s_key_id[0] = '\0';
        } else if (err != ESP_OK) {
            return err;
        } else if (len != MAINT_KEY_LEN) {
            /* corrupt entry: treat as unprovisioned but do NOT erase here;
             * first provision attempt will overwrite it atomically */
            s_key_set = false;
            s_key_id[0] = '\0';
            ESP_LOGE(TAG, "mkey wrong size %u", (unsigned)len);
        } else {
            s_key_set = true;
            uint8_t digest[32];
            size_t digest_len = 0;
            if (psa_hash_compute(PSA_ALG_SHA_256, s_key, sizeof(s_key),
                                 digest, sizeof(digest), &digest_len)
                    != PSA_SUCCESS ||
                digest_len != sizeof(digest)) {
                /* key material is intact (NVS readback ok) but the digest
                 * failed; an empty key_id is a safe, non-authenticating value */
                s_key_set = false;
                ESP_LOGE(TAG, "key_id digest failed");
                return ESP_FAIL;
            }
            hex_encode(digest, 4, s_key_id);
        }
    }
    uint8_t boot_random[MAINT_BOOT_ID_LEN / 2];
    esp_fill_random(boot_random, sizeof(boot_random));
    hex_encode(boot_random, sizeof(boot_random), s_boot_id);
    return ESP_OK;
}

bool maint_key_set(void)
{
    return s_key_set;
}

const char *maint_key_id(void)
{
    return s_key_id;
}

const char *maint_boot_id(void)
{
    return s_boot_id;
}

const char *maint_prov_err_name(maint_prov_err_t e)
{
    switch (e) {
    case MAINT_PROV_OK:
        return "ok";
    case MAINT_PROV_ALREADY:
        return "already_provisioned";
    case MAINT_PROV_PARAM:
        return "invalid_key_format";
    case MAINT_PROV_NVS:
        return "nvs_write_failed";
    case MAINT_PROV_INTERNAL:
        return "internal";
    default:
        return "unknown";
    }
}

maint_prov_err_t maint_provision_key(const char *key_hex)
{
    if (s_key_set) {
        return MAINT_PROV_ALREADY;
    }
    uint8_t new_key[MAINT_KEY_LEN];
    if (key_hex == NULL ||
        !hex_decode(key_hex, MAINT_KEY_HEX_LEN, new_key, MAINT_KEY_LEN)) {
        return MAINT_PROV_PARAM;
    }
    /* all-zero or all-0xFF keys rejected (typo'd inputs / erased flash) */
    bool all_same = true;
    for (int i = 1; i < MAINT_KEY_LEN; i++) {
        if (new_key[i] != new_key[0]) {
            all_same = false;
            break;
        }
    }
    if (all_same) {
        return MAINT_PROV_PARAM;
    }

    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NS_MAINT, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return MAINT_PROV_NVS;
    }
    err = nvs_set_blob(h, NVS_KEY_MKEY, new_key, MAINT_KEY_LEN);
    if (err == ESP_OK) {
        err = nvs_commit(h);
    }
    if (err != ESP_OK) {
        nvs_close(h);
        return MAINT_PROV_NVS;
    }
    /* readback verify BEFORE declaring success (coordinator req #2) */
    uint8_t verify[MAINT_KEY_LEN];
    size_t len = sizeof(verify);
    err = nvs_get_blob(h, NVS_KEY_MKEY, verify, &len);
    nvs_close(h);
    if (err != ESP_OK || len != MAINT_KEY_LEN ||
        memcmp(verify, new_key, MAINT_KEY_LEN) != 0) {
        /* rollback partial write so a retry starts clean */
        nvs_handle_t h2;
        if (nvs_open(NVS_NS_MAINT, NVS_READWRITE, &h2) == ESP_OK) {
            nvs_erase_key(h2, NVS_KEY_MKEY);
            nvs_commit(h2);
            nvs_close(h2);
        }
        ESP_LOGE(TAG, "provision readback verify failed");
        return MAINT_PROV_NVS;
    }
    memcpy(s_key, new_key, MAINT_KEY_LEN);
    s_key_set = true;
    uint8_t digest[32];
    size_t digest_len = 0;
    if (psa_hash_compute(PSA_ALG_SHA_256, s_key, sizeof(s_key), digest,
                         sizeof(digest), &digest_len) != PSA_SUCCESS ||
        digest_len != sizeof(digest)) {
        /* key IS provisioned in NVS; only the id digest failed. Keep the
         * key set but with an empty key_id so ops still log sanely. */
        s_key_id[0] = '\0';
        ESP_LOGE(TAG, "key_id digest failed post-provision");
        return MAINT_PROV_OK;
    }
    hex_encode(digest, 4, s_key_id);
    ESP_LOGI(TAG, "maintenance key provisioned, key_id=%s", s_key_id);
    return MAINT_PROV_OK;
}

esp_err_t maint_auth_new_nonce(char nonce_hex_out[MAINT_NONCE_HEX_LEN + 1])
{
    uint8_t nonce[MAINT_NONCE_LEN];
    esp_fill_random(nonce, sizeof(nonce));
    hex_encode(nonce, sizeof(nonce), s_nonce_hex);
    s_nonce_expire_us = esp_timer_get_time() + (int64_t)MAINT_NONCE_TTL_MS * 1000;
    s_nonce_valid = true;
    if (nonce_hex_out != NULL) {
        memcpy(nonce_hex_out, s_nonce_hex, MAINT_NONCE_HEX_LEN + 1);
    }
    return ESP_OK;
}

maint_auth_err_t maint_auth_verify(const char *hmac_hex, int *detail)
{
    if (detail != NULL) {
        *detail = 0;
    }
    if (!s_key_set) {
        return MAINT_AUTH_BAD_HMAC;
    }
    int64_t now = esp_timer_get_time();
    if (s_lockout_until_us > now) {
        if (detail != NULL) {
            *detail = (int)((s_lockout_until_us - now) / 1000);
        }
        return MAINT_AUTH_LOCKED;
    }
    /* consume the nonce unconditionally: single use (design §15.2) */
    bool had_nonce = s_nonce_valid;
    s_nonce_valid = false;
    if (!had_nonce || now > s_nonce_expire_us) {
        return MAINT_AUTH_NO_NONCE;
    }
    uint8_t expected[32];
    char msg[MAINT_NONCE_HEX_LEN + 1 + MAINT_BOOT_ID_LEN + 1];
    snprintf(msg, sizeof(msg), "%s:%s", s_nonce_hex, s_boot_id);
    if (!hmac_hex_of(s_key, sizeof(s_key), msg, expected)) {
        return MAINT_AUTH_BAD_HMAC;
    }
    uint8_t provided[32];
    if (hmac_hex == NULL ||
        !hex_decode(hmac_hex, MAINT_HMAC_HEX_LEN, provided, sizeof(provided))) {
        s_fail_count++;
        return MAINT_AUTH_BAD_HMAC;
    }
    /* constant-time compare */
    uint8_t diff = 0;
    for (size_t i = 0; i < sizeof(expected); i++) {
        diff |= (uint8_t)(expected[i] ^ provided[i]);
    }
    if (diff != 0) {
        s_fail_count++;
        ESP_LOGW(TAG, "auth fail %d/%d", s_fail_count, MAINT_AUTH_MAX_FAILS);
        if (s_fail_count >= MAINT_AUTH_MAX_FAILS) {
            s_lockout_until_us = now + (int64_t)MAINT_LOCKOUT_MS * 1000;
            s_fail_count = 0;
            ESP_LOGW(TAG, "lockout %d ms", MAINT_LOCKOUT_MS);
        }
        return MAINT_AUTH_BAD_HMAC;
    }
    s_fail_count = 0;
    s_authorized = true;
    s_last_activity_ms = (uint64_t)(now / 1000);
    snprintf(s_last_reason, sizeof(s_last_reason), "auth_ok");
    return MAINT_AUTH_OK;
}

bool maint_session_authorized(void)
{
    if (!s_authorized) {
        return false;
    }
    uint64_t now_ms = (uint64_t)(esp_timer_get_time() / 1000);
    if (now_ms - s_last_activity_ms > MAINT_SESSION_IDLE_MS) {
        maint_session_invalidate("idle_timeout");
        return false;
    }
    return true;
}

void maint_session_touch(void)
{
    s_last_activity_ms = (uint64_t)(esp_timer_get_time() / 1000);
}

void maint_session_invalidate(const char *reason)
{
    if (s_authorized && reason != NULL) {
        snprintf(s_last_reason, sizeof(s_last_reason), "%s", reason);
    }
    s_authorized = false;
    s_nonce_valid = false;
}

const char *maint_session_last_reason(void)
{
    return s_last_reason;
}

uint64_t maint_session_last_activity_ms(void)
{
    return s_last_activity_ms;
}
