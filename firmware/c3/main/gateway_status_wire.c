/*
 * gateway_status_wire - request_status wire contract implementation.
 * See gateway_status_wire.h for the design and canonical-subset notes.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "gateway_status_wire.h"

#include <string.h>

const char *gsw_status_str(gsw_status_t st)
{
    switch (st) {
    case GSW_OK:              return "OK";
    case GSW_ERR_NULL:        return "ERR_NULL";
    case GSW_ERR_ARGS:        return "ERR_ARGS";
    case GSW_ERR_SYNTAX:      return "ERR_SYNTAX";
    case GSW_ERR_SHAPE:       return "ERR_SHAPE";
    case GSW_ERR_DUPLICATE:   return "ERR_DUPLICATE";
    case GSW_ERR_UNKNOWN_KEY: return "ERR_UNKNOWN_KEY";
    case GSW_ERR_VALUE:       return "ERR_VALUE";
    case GSW_ERR_TARGET:      return "ERR_TARGET";
    case GSW_ERR_TIME:        return "ERR_TIME";
    case GSW_ERR_TOPIC:       return "ERR_TOPIC";
    case GSW_ERR_EXPIRED:     return "ERR_EXPIRED";
    case GSW_ERR_CAPACITY:    return "ERR_CAPACITY";
    default:                  return "ERR_UNKNOWN";
    }
}

/* ---- shared validation helpers ---- */

static bool hex_lower(char c)
{
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
}

/* Canonical RFC 9562 lowercase UUID: 8-4-4-4-12 hex, version 1-8,
 * variant 8/9/a/b (gateway-snapshots.ts UUID_PATTERN). */
static bool uuid_valid(const char *s, size_t n)
{
    static const size_t dash[4] = { 8u, 13u, 18u, 23u };
    size_t i;
    size_t hi;

    if (s == NULL || n != GSW_UUID_LEN) {
        return false;
    }
    hi = 0u;
    for (i = 0u; i < n; i++) {
        if (hi < 4u && i == dash[hi]) {
            if (s[i] != '-') {
                return false;
            }
            hi++;
            continue;
        }
        if (!hex_lower(s[i])) {
            return false;
        }
    }
    /* version nibble at offset 14: 1..8 */
    if (s[14] < '1' || s[14] > '8') {
        return false;
    }
    /* variant nibble at offset 19: 8/9/a/b */
    if (!(s[19] == '8' || s[19] == '9' || s[19] == 'a' || s[19] == 'b')) {
        return false;
    }
    return true;
}

/* §6.1 lowercase gateway id: ^[a-z0-9][a-z0-9-]{0,47}$ */
static bool gateway_id_valid(const char *s)
{
    size_t len;
    size_t i;
    if (s == NULL) {
        return false;
    }
    len = strlen(s);
    if (len == 0u || len > GSW_ID_MAX) {
        return false;
    }
    if (!((s[0] >= 'a' && s[0] <= 'z') || (s[0] >= '0' && s[0] <= '9'))) {
        return false;
    }
    for (i = 1u; i < len; i++) {
        char c = s[i];
        if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-')) {
            return false;
        }
    }
    return true;
}

/* ---- strict canonical-JSON scanner for the request envelope ----
 *
 * The scanner walks the delivered bytes once. It only accepts the
 * canonical compact subset documented in the header: no whitespace, no
 * escapes, literal tokens, plain decimals. Every key is matched against
 * the expected 12-key table in ANY order (JSON object order is not
 * guaranteed by contract), tracked in a seen-bitmask so a duplicate is
 * explicit and an unknown key is explicit.
 */

#define KEY_COUNT 12u

/* Bit assignments for the key table (index == bit). */
enum {
    K_SCHEMA_VERSION = 0,
    K_COMMAND_ID,
    K_TARGET_ID,
    K_TARGET_BOOT_ID,
    K_COMMAND,
    K_PARAMS,
    K_ISSUED_AT_MS,
    K_EXPIRES_AT_MS,
    K_CONFIG_VERSION,
    K_LEASE_ID,
    K_SOURCE,
    K_KEY_COUNT_ /* sentinel */
};
#define K_ALL ((1u << K_KEY_COUNT_) - 1u) /* 11 keys -> bits 0..10 */

static const char *const KEY_NAMES[K_KEY_COUNT_] = {
    "schema_version", "command_id", "target_id", "target_boot_id",
    "command", "params", "issued_at_ms", "expires_at_ms",
    "config_version", "lease_id", "source",
};

typedef struct {
    const uint8_t *p;
    size_t len;
    size_t pos;
} scan_t;

static bool scan_byte(scan_t *s, char c)
{
    if (s->pos >= s->len || s->p[s->pos] != (uint8_t)c) {
        return false;
    }
    s->pos++;
    return true;
}

static bool scan_lit(scan_t *s, const char *lit)
{
    size_t n = strlen(lit);
    if (s->len - s->pos < n ||
        memcmp(s->p + s->pos, lit, n) != 0) {
        return false;
    }
    s->pos += n;
    return true;
}

/* Scan a canonical string ("..."): NO escapes, only printable ASCII
 * 0x21..0xFF without '"' or '\' (canonical subset). Returns a view. */
static bool scan_string(scan_t *s, const char **out, size_t *out_len)
{
    size_t start;
    if (!scan_byte(s, '"')) {
        return false;
    }
    start = s->pos;
    while (s->pos < s->len) {
        uint8_t c = s->p[s->pos];
        if (c == '"') {
            *out = (const char *)(s->p + start);
            *out_len = s->pos - start;
            s->pos++;
            return true;
        }
        if (c < 0x20u || c == '\\') {
            return false; /* control or escape: not canonical */
        }
        s->pos++;
    }
    return false;
}

/* Scan a plain non-negative decimal integer (canonical subset: no
 * sign, no fraction, no exponent, no leading zeros except "0"). */
static bool scan_uint(scan_t *s, uint64_t *out)
{
    uint64_t v = 0u;
    size_t digits = 0u;

    if (s->pos >= s->len || s->p[s->pos] < '0' || s->p[s->pos] > '9') {
        return false;
    }
    if (s->p[s->pos] == '0') {
        s->pos++;
        *out = 0u;
        return true; /* canonical single zero */
    }
    while (s->pos < s->len && s->p[s->pos] >= '0' && s->p[s->pos] <= '9') {
        uint8_t d = (uint8_t)(s->p[s->pos] - '0');
        if (v > GSW_JS_MAX) {
            return false; /* refuses anything beyond the safe range */
        }
        v = v * 10u + (uint64_t)d;
        if (v > GSW_JS_MAX) {
            return false;
        }
        s->pos++;
        digits++;
    }
    if (digits == 0u) {
        return false;
    }
    *out = v;
    return true;
}

gsw_status_t gsw_parse_request_status(const uint8_t *payload, size_t len,
                                      const char *gateway_id,
                                      const char *expected_commands_topic,
                                      const char *delivered_topic,
                                      bool retained,
                                      bool has_trusted_utc,
                                      uint64_t utc_now_ms,
                                      gsw_request_t *out)
{
    scan_t sc;
    gsw_request_t req; /* staged: *out untouched until GSW_OK */
    uint32_t seen = 0u;
    bool have_issued = false;
    bool have_expires = false;
    uint64_t issued = 0u;
    uint64_t expires = 0u;
    char cmd_id[GSW_UUID_LEN + 1u];

    if (payload == NULL || gateway_id == NULL || out == NULL) {
        return GSW_ERR_NULL;
    }
    if (!gateway_id_valid(gateway_id)) {
        return GSW_ERR_ARGS;
    }

    /* Delivery ownership: exact commands topic (byte-for-byte when the
     * caller supplies both topic strings), never a retained delivery. */
    if ((expected_commands_topic == NULL) != (delivered_topic == NULL)) {
        return GSW_ERR_NULL;
    }
    if (retained) {
        return GSW_ERR_TOPIC;
    }
    if (expected_commands_topic != NULL) {
        size_t el = strlen(expected_commands_topic);
        size_t dl = strlen(delivered_topic);
        if (el == 0u || el >= GSW_TOPIC_MAX) {
            return GSW_ERR_ARGS;
        }
        if (el != dl || memcmp(expected_commands_topic, delivered_topic,
                               el) != 0) {
            return GSW_ERR_TOPIC;
        }
    }

    if (len == 0u || len > GSW_REQUEST_MAX_BYTES) {
        return GSW_ERR_SYNTAX;
    }

    /* --- scan the canonical compact object --- */
    sc.p = payload;
    sc.len = len;
    sc.pos = 0u;

    if (!scan_byte(&sc, '{')) {
        return GSW_ERR_SYNTAX;
    }
    if (scan_byte(&sc, '}')) { /* empty object: wrong shape */
        return GSW_ERR_SHAPE;
    }
    for (;;) {
        const char *key;
        size_t key_len;
        unsigned k;

        /* key */
        if (!scan_string(&sc, &key, &key_len)) {
            return GSW_ERR_SYNTAX;
        }
        for (k = 0u; k < K_KEY_COUNT_; k++) {
            if (key_len == strlen(KEY_NAMES[k]) &&
                memcmp(key, KEY_NAMES[k], key_len) == 0) {
                break;
            }
        }
        if (k == K_KEY_COUNT_) {
            return GSW_ERR_UNKNOWN_KEY;
        }
        if ((seen & (1u << k)) != 0u) {
            return GSW_ERR_DUPLICATE;
        }
        seen |= 1u << k;

        if (!scan_byte(&sc, ':')) {
            return GSW_ERR_SYNTAX;
        }

        switch (k) {
        case K_SCHEMA_VERSION: {
            uint64_t v;
            if (!scan_uint(&sc, &v) || v != 1u) {
                return GSW_ERR_VALUE;
            }
            break;
        }
        case K_COMMAND_ID: {
            const char *v;
            size_t n;
            if (!scan_string(&sc, &v, &n)) {
                return GSW_ERR_SYNTAX;
            }
            if (n != GSW_UUID_LEN || !uuid_valid(v, n)) {
                return GSW_ERR_VALUE;
            }
            memcpy(cmd_id, v, GSW_UUID_LEN);
            cmd_id[GSW_UUID_LEN] = '\0';
            break;
        }
        case K_TARGET_ID: {
            const char *v;
            size_t n;
            if (!scan_string(&sc, &v, &n)) {
                return GSW_ERR_SYNTAX;
            }
            if (n != strlen(gateway_id) || memcmp(v, gateway_id, n) != 0) {
                return GSW_ERR_TARGET;
            }
            break;
        }
        case K_TARGET_BOOT_ID:
            if (!scan_lit(&sc, "null")) {
                return GSW_ERR_VALUE; /* non-null boot target refused */
            }
            break;
        case K_COMMAND: {
            static const char CMD[] = "request_status";
            const char *v;
            size_t n;
            if (!scan_string(&sc, &v, &n)) {
                return GSW_ERR_SYNTAX;
            }
            if (n != sizeof(CMD) - 1u ||
                memcmp(v, CMD, sizeof(CMD) - 1u) != 0) {
                return GSW_ERR_VALUE;
            }
            break;
        }
        case K_PARAMS:
            if (!scan_lit(&sc, "{}")) {
                return GSW_ERR_VALUE; /* non-empty params refused */
            }
            break;
        case K_ISSUED_AT_MS:
            if (!scan_uint(&sc, &issued)) {
                return GSW_ERR_SYNTAX;
            }
            have_issued = true;
            break;
        case K_EXPIRES_AT_MS:
            if (!scan_uint(&sc, &expires)) {
                return GSW_ERR_SYNTAX;
            }
            have_expires = true;
            break;
        case K_CONFIG_VERSION:
            if (!scan_lit(&sc, "null")) {
                return GSW_ERR_VALUE;
            }
            break;
        case K_LEASE_ID:
            if (!scan_lit(&sc, "null")) {
                return GSW_ERR_VALUE;
            }
            break;
        default: /* K_SOURCE */
            if (!scan_lit(&sc, "\"service\"")) {
                return GSW_ERR_VALUE;
            }
            break;
        }

        if (scan_byte(&sc, ',')) {
            continue;
        }
        if (scan_byte(&sc, '}')) {
            break;
        }
        return GSW_ERR_SYNTAX;
    }
    if (sc.pos != sc.len) {
        return GSW_ERR_SYNTAX; /* trailing garbage */
    }

    /* --- shape and cross-field validation --- */
    if (seen != K_ALL) {
        return GSW_ERR_SHAPE; /* one or more required keys missing */
    }
    if (!have_issued || !have_expires) {
        return GSW_ERR_SHAPE; /* unreachable (bitmask proved them) */
    }
    if (expires < issued) {
        return GSW_ERR_TIME;
    }
    if (expires - issued != (uint64_t)GSW_CHALLENGE_WINDOW_MS) {
        return GSW_ERR_TIME; /* canonical envelope: exact 3000 ms */
    }

    /* Optional trusted-UTC expiry enforcement (see header). */
    if (has_trusted_utc) {
        if (utc_now_ms > GSW_JS_MAX) {
            return GSW_ERR_ARGS;
        }
        if (utc_now_ms > expires) {
            return GSW_ERR_EXPIRED;
        }
    }

    memcpy(req.command_id, cmd_id, GSW_UUID_LEN + 1u);
    req.issued_at_ms = issued;
    req.expires_at_ms = expires;
    *out = req;
    return GSW_OK;
}

/* ---- bounded writer (measure then write; see telemetry_json) ---- */

typedef struct {
    char *dst;
    size_t cap;
    size_t len;
    bool overflow;
} gw_writer_t;

static void w_raw(gw_writer_t *w, const char *s, size_t n)
{
    if (w->overflow) {
        return;
    }
    if (w->dst != NULL) {
        if (n > w->cap - w->len) {
            w->overflow = true; /* unreachable after the cap check */
            return;
        }
        memcpy(w->dst + w->len, s, n);
    }
    w->len += n;
}

static void w_lit(gw_writer_t *w, const char *s)
{
    w_raw(w, s, strlen(s));
}

static void w_ch(gw_writer_t *w, char c)
{
    w_raw(w, &c, 1u);
}

static void w_u64(gw_writer_t *w, uint64_t v)
{
    char digits[20];
    size_t n = 0u;
    do {
        digits[n++] = (char)('0' + (int)(v % 10u));
        v /= 10u;
    } while (v != 0u);
    while (n > 0u) {
        n--;
        w_ch(w, digits[n]);
    }
}

/* Quoted string; the input is pre-validated JSON-safe (defensive
 * refusal of any control/quote/backslash byte). */
static void w_qstr(gw_writer_t *w, const char *s)
{
    const char *p;
    w_ch(w, '"');
    for (p = s; *p != '\0'; p++) {
        unsigned char c = (unsigned char)*p;
        if (c < 0x20u || c == '"' || c == '\\') {
            w->overflow = true; /* cannot happen after validation */
            return;
        }
        w_ch(w, *p);
    }
    w_ch(w, '"');
}

/* ---- input validation ---- */

/* SemVer 2.0.0 subset (semver.ts): MAJOR.MINOR.PATCH[-pre][+build],
 * core <= 2^31-1, <= 255 chars, no leading zeros. */
static bool semver_valid(const char *s)
{
    size_t len;
    size_t i;
    if (s == NULL) {
        return false;
    }
    len = strlen(s);
    if (len == 0u || len > GSW_SEMVER_MAX) {
        return false;
    }
    /* three dot-separated core groups first */
    for (i = 0u; i < 3u; i++) {
        size_t run = 0u;
        while (s[run] != '\0' && s[run] != '.' && s[run] != '-' &&
               s[run] != '+') {
            if (s[run] < '0' || s[run] > '9') {
                return false;
            }
            run++;
        }
        if (run == 0u || (run > 1u && s[0] == '0')) {
            return false; /* empty or leading-zero group */
        }
        if (run > 10u) {
            return false; /* > 10 digits cannot stay <= 2^31-1 */
        }
        {
            uint64_t v = 0u;
            size_t j;
            for (j = 0u; j < run; j++) {
                v = v * 10u + (uint64_t)(s[j] - '0');
            }
            if (v > 2147483647u) {
                return false;
            }
        }
        s += run;
        if (i < 2u) {
            if (*s != '.') {
                return false;
            }
            s++;
        } else if (*s != '\0' && *s != '-' && *s != '+') {
            return false; /* junk right after the patch group */
        }
    }
    /* optional prerelease / build: charset check only (bounded) */
    for (; *s != '\0'; s++) {
        char c = *s;
        bool alnum = (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') ||
                     (c >= 'a' && c <= 'z');
        if (!alnum && c != '-' && c != '+' && c != '.') {
            return false;
        }
    }
    return true;
}

/* Bounded code token (reader().token in gateway-snapshots.ts). */
static bool token_valid(const char *s)
{
    size_t len;
    size_t i;
    if (s == NULL) {
        return false;
    }
    len = strlen(s);
    if (len == 0u || len > GSW_TOKEN_MAX) {
        return false;
    }
    for (i = 0u; i < len; i++) {
        char c = s[i];
        bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
                  (c >= '0' && c <= '9') || c == '_' || c == '-';
        if (!ok) {
            return false;
        }
    }
    return true;
}

static bool boot_id_valid(const char *s)
{
    size_t i;
    if (s == NULL || strlen(s) != GSW_BOOT_ID_LEN) {
        return false;
    }
    for (i = 0u; i < GSW_BOOT_ID_LEN; i++) {
        if (!hex_lower(s[i])) {
            return false;
        }
    }
    return true;
}

/* ---- status document ---- */

static void w_document(gw_writer_t *w, const gsw_status_input_t *in)
{
    w_lit(w, "{\"schema_version\":1,\"message_id\":\"");
    w_lit(w, in->gateway_id);
    w_ch(w, ':');
    w_lit(w, in->boot_id);
    w_ch(w, ':');
    w_u64(w, in->seq);
    w_lit(w, "\",\"source_id\":");
    w_qstr(w, in->gateway_id);
    w_lit(w, ",\"boot_id\":");
    w_qstr(w, in->boot_id);
    w_lit(w, ",\"seq\":");
    w_u64(w, in->seq);
    w_lit(w, ",\"timestamp_ms\":");
    if (in->clock_synced) {
        w_u64(w, in->timestamp_ms);
    } else {
        w_lit(w, "null");
    }
    w_lit(w, ",\"uptime_ms\":");
    w_u64(w, in->uptime_ms);
    w_lit(w, ",\"clock_synced\":");
    w_lit(w, in->clock_synced ? "true" : "false");
    if (in->has_reply_to) {
        w_lit(w, ",\"reply_to\":");
        w_qstr(w, in->reply_to);
    } else if (in->heartbeat) {
        w_lit(w, ",\"heartbeat\":true");
    }
    w_lit(w, ",\"online\":true");
    w_lit(w, ",\"wifi_rssi\":");
    if (in->wifi_rssi == 1) {
        w_lit(w, "null"); /* unknown sentinel */
    } else {
        w_ch(w, '-');
        w_u64(w, (uint64_t)(-(int64_t)in->wifi_rssi));
    }
    w_lit(w, ",\"free_heap\":");
    w_u64(w, in->free_heap);
    w_lit(w, ",\"firmware_version\":");
    w_qstr(w, in->firmware_version);
    w_lit(w, ",\"profile_version\":");
    w_qstr(w, in->profile_version);
    w_lit(w, ",\"read_failures\":");
    w_u64(w, in->read_failures);
    w_lit(w, ",\"cache_depth\":");
    w_u64(w, in->cache_depth);
    w_lit(w, ",\"dropped_samples\":");
    w_u64(w, in->dropped_samples);
    w_lit(w, ",\"reset_reason\":");
    w_qstr(w, in->reset_reason);
    w_lit(w, ",\"queue_depth\":");
    w_u64(w, in->queue_depth);
    w_lit(w, ",\"queue_oldest_age_ms\":");
    w_u64(w, in->queue_oldest_age_ms);
    w_lit(w, ",\"devices\":[]}");
}

gsw_status_t gsw_encode_status(const gsw_status_input_t *in, char *out,
                               size_t out_cap, size_t *out_len)
{
    gw_writer_t w;

    if (in == NULL || out == NULL || out_len == NULL) {
        return GSW_ERR_NULL;
    }
    if (!gateway_id_valid(in->gateway_id) || !boot_id_valid(in->boot_id)) {
        return GSW_ERR_VALUE;
    }
    if (!semver_valid(in->firmware_version) ||
        !semver_valid(in->profile_version)) {
        return GSW_ERR_VALUE;
    }
    if (!token_valid(in->reset_reason)) {
        return GSW_ERR_VALUE;
    }
    if (in->has_reply_to && (in->heartbeat || in->reply_to == NULL ||
        !uuid_valid(in->reply_to, strlen(in->reply_to)))) {
        return GSW_ERR_VALUE;
    }
    if (in->seq > GSW_JS_MAX || in->uptime_ms > GSW_JS_MAX ||
        in->timestamp_ms > GSW_JS_MAX || in->free_heap > GSW_JS_MAX ||
        in->read_failures > GSW_JS_MAX || in->cache_depth > GSW_JS_MAX ||
        in->dropped_samples > GSW_JS_MAX || in->queue_depth > GSW_JS_MAX ||
        in->queue_oldest_age_ms > GSW_JS_MAX) {
        return GSW_ERR_VALUE;
    }
    if (!(in->wifi_rssi >= -127 && in->wifi_rssi <= 0) &&
        in->wifi_rssi != 1) {
        return GSW_ERR_VALUE;
    }

    /* Measure pass. */
    w.dst = NULL;
    w.cap = 0u;
    w.len = 0u;
    w.overflow = false;
    w_document(&w, in);
    if (w.overflow) {
        return GSW_ERR_VALUE; /* unreachable: validated bounded input */
    }
    if (w.len > out_cap) {
        return GSW_ERR_CAPACITY;
    }

    /* Write pass. */
    w.dst = out;
    w.cap = out_cap;
    w.len = 0u;
    w.overflow = false;
    w_document(&w, in);
    if (w.overflow) {
        return GSW_ERR_CAPACITY; /* defensive */
    }
    *out_len = w.len;
    return GSW_OK;
}
