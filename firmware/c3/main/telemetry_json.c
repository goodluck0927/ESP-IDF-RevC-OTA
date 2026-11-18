/*
 * telemetry_json - bounded GatewayTelemetry JSON encoder implementation.
 * See telemetry_json.h for the design and output contract (§5.2/§6).
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "telemetry_json.h"

#include <string.h>

const char *telemetry_json_status_str(telemetry_json_status_t st)
{
    switch (st) {
    case TELEMETRY_JSON_OK:           return "OK";
    case TELEMETRY_JSON_ERR_NULL:     return "ERR_NULL";
    case TELEMETRY_JSON_ERR_META:     return "ERR_META";
    case TELEMETRY_JSON_ERR_SAMPLE:   return "ERR_SAMPLE";
    case TELEMETRY_JSON_ERR_CAPACITY: return "ERR_CAPACITY";
    default:                          return "ERR_UNKNOWN";
    }
}

/* ---- bounded writer: measure pass (dst == NULL) then write pass ---- */

typedef struct {
    char *dst;
    size_t cap;
    size_t len;
    bool overflow;
} tj_writer_t;

static void w_raw(tj_writer_t *w, const char *s, size_t n)
{
    if (w->overflow) {
        return;
    }
    if (w->dst != NULL) {
        if (n > w->cap - w->len) {
            w->overflow = true; /* unreachable after the capacity check */
            return;
        }
        memcpy(w->dst + w->len, s, n);
    }
    w->len += n;
}

static void w_lit(tj_writer_t *w, const char *s)
{
    w_raw(w, s, strlen(s));
}

static void w_ch(tj_writer_t *w, char c)
{
    w_raw(w, &c, 1u);
}

/* Locale-independent decimal (digit by digit; no stdio). */
static void w_u64(tj_writer_t *w, uint64_t v)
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

/* Fixed-tenth signed decimal with exactly one fraction digit:
 * -1 -> "-0.1", -102 -> "-10.2", 234 -> "23.4", 0 -> "0.0". */
static void w_x10(tj_writer_t *w, int32_t v)
{
    uint32_t a;
    if (v < 0) {
        w_ch(w, '-');
        a = (uint32_t)(-(int64_t)v);
    } else {
        a = (uint32_t)v;
    }
    w_u64(w, (uint64_t)(a / 10u));
    w_ch(w, '.');
    w_ch(w, (char)('0' + (int)(a % 10u)));
}

/* Quoted identifier string. Every input string is validated to a
 * JSON-safe charset, so no escapes are ever produced; the writer
 * defensively rejects unsafe characters anyway. */
static void w_qstr(tj_writer_t *w, const char *s)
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

static bool id_valid(const char *s)
{
    size_t i;
    size_t len;
    if (s == NULL) {
        return false;
    }
    len = strlen(s);
    if (len == 0u || len > 48u) {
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

static bool boot_valid(const char *s)
{
    size_t i;
    if (s == NULL || strlen(s) != TELEMETRY_JSON_BOOT_ID_LEN) {
        return false;
    }
    for (i = 0u; i < TELEMETRY_JSON_BOOT_ID_LEN; i++) {
        char c = s[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) {
            return false;
        }
    }
    return true;
}

/* Numeric identifier: 0 | [1-9][0-9]* with value <= 2^31-1. */
static bool num_ident(const char *b, size_t n, uint64_t *val)
{
    uint64_t v = 0u;
    size_t i;
    if (n == 0u || (n > 1u && b[0] == '0')) {
        return false;
    }
    for (i = 0u; i < n; i++) {
        if (b[i] < '0' || b[i] > '9') {
            return false;
        }
        v = v * 10u + (uint64_t)(b[i] - '0');
        if (v > 2147483647u) {
            return false;
        }
    }
    *val = v;
    return true;
}

/* Prerelease identifier: 0 | [1-9][0-9]* | [0-9]*[A-Za-z-][0-9A-Za-z-]* —
 * i.e. alnum+hyphen, no leading zeros when purely numeric. */
static bool prerel_ident(const char *b, size_t n)
{
    bool non_digit = false;
    size_t i;
    if (n == 0u) {
        return false;
    }
    for (i = 0u; i < n; i++) {
        char c = b[i];
        bool digit = (c >= '0' && c <= '9');
        bool alnum = digit || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
        if (!alnum && c != '-') {
            return false;
        }
        if (!digit) {
            non_digit = true;
        }
    }
    return non_digit || n == 1u || b[0] != '0';
}

/* Build identifier: [0-9A-Za-z-]+. */
static bool build_ident(const char *b, size_t n)
{
    size_t i;
    if (n == 0u) {
        return false;
    }
    for (i = 0u; i < n; i++) {
        char c = b[i];
        bool alnum = (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') ||
                     (c >= 'a' && c <= 'z');
        if (!alnum && c != '-') {
            return false;
        }
    }
    return true;
}

/* SemVer 2.0.0 subset of telemetry.ts expectSemVer: MAJOR.MINOR.PATCH with
 * optional -prerelease and +build, no leading zeros, <= 255 chars. */
static bool semver_valid(const char *s)
{
    size_t len;
    const char *p;
    size_t i;

    if (s == NULL) {
        return false;
    }
    len = strlen(s);
    p = s;

    if (len == 0u || len > 255u) {
        return false;
    }
    for (i = 0u; i < 3u; i++) {
        size_t run = 0u;
        uint64_t v;
        while (p[run] != '\0' && p[run] != '.' && p[run] != '-' &&
               p[run] != '+') {
            run++;
        }
        if (!num_ident(p, run, &v)) {
            return false;
        }
        p += run;
        if (i < 2u) {
            if (*p != '.') {
                return false;
            }
            p++;
        }
    }
    if (*p == '-') {
        p++;
        for (;;) {
            size_t run = 0u;
            while (p[run] != '\0' && p[run] != '.' && p[run] != '+') {
                run++;
            }
            if (!prerel_ident(p, run)) {
                return false;
            }
            p += run;
            if (*p != '.') {
                break;
            }
            p++;
        }
    }
    if (*p == '+') {
        p++;
        for (;;) {
            size_t run = 0u;
            while (p[run] != '\0' && p[run] != '.') {
                run++;
            }
            if (!build_ident(p, run)) {
                return false;
            }
            p += run;
            if (*p != '.') {
                break;
            }
            p++;
        }
    }
    return *p == '\0';
}

/* ---- fixed endpoint map (§4.3/§5.2; validated, never mutated) ---- */

typedef struct {
    uint8_t channel;         /* bus.port 1..3 */
    const char *connector;   /* J7/J9/J11 pairing */
    uint8_t addr;
    sensor_driver_id_t driver;
    bool candidate;
    const char *profile_id;  /* candidate provenance stays candidate */
    uint8_t fields;          /* expected SENSOR_FIELD_* mask */
    uint8_t reg_count;       /* expected raw word count */
} tj_ep_t;

static const tj_ep_t EPS[BUS_TASK_ENDPOINTS] = {
    { 2u, "J9", 1u, SENSOR_DRIVER_MT_LIGHT, false, "mt_light",
      SENSOR_FIELD_LIGHT, 1u },
    { 2u, "J9", 3u, SENSOR_DRIVER_MT_LIGHT, false, "mt_light",
      SENSOR_FIELD_LIGHT, 1u },
    { 3u, "J11", 2u, SENSOR_DRIVER_TASTEK_TH, false, "tastek_th",
      (uint8_t)(SENSOR_FIELD_TEMP | SENSOR_FIELD_HUMIDITY), 2u },
    { 3u, "J11", 1u, SENSOR_DRIVER_CO2_U16_CANDIDATE, true,
      "co2_u16_candidate", SENSOR_FIELD_CO2, 1u },
    { 3u, "J11", 4u, SENSOR_DRIVER_MT40_SOIL_CANDIDATE, true,
      "mt40_soil_candidate",
      (uint8_t)(SENSOR_FIELD_TEMP | SENSOR_FIELD_HUMIDITY), 2u }
};

static telemetry_json_status_t validate_meta(const telemetry_json_meta_t *m)
{
    if (!id_valid(m->gateway_id) || !boot_valid(m->boot_id) ||
        !semver_valid(m->profile_version)) {
        return TELEMETRY_JSON_ERR_META;
    }
    if (m->seq > TELEMETRY_JSON_JS_MAX) {
        return TELEMETRY_JSON_ERR_META;
    }
    if (m->clock_synced && m->timestamp_ms > TELEMETRY_JSON_JS_MAX) {
        return TELEMETRY_JSON_ERR_META;
    }
    return TELEMETRY_JSON_OK;
}

static telemetry_json_status_t validate_sample(const bus_task_sample_t *s,
                                               const tj_ep_t **out_ep)
{
    const tj_ep_t *ep;

    if (!s->sample.valid || s->sample.quality != SENSOR_OK) {
        return TELEMETRY_JSON_ERR_SAMPLE; /* only valid samples are encoded */
    }
    if (s->endpoint >= BUS_TASK_ENDPOINTS) {
        return TELEMETRY_JSON_ERR_SAMPLE;
    }
    ep = &EPS[s->endpoint];
    /* Fixed identity: never repaired, never inferred. */
    if (s->channel != ep->channel || s->addr != ep->addr ||
        s->driver != ep->driver) {
        return TELEMETRY_JSON_ERR_SAMPLE;
    }
    /* Candidate provenance must match the profile family exactly. */
    if (s->candidate != ep->candidate || s->sample.candidate != ep->candidate) {
        return TELEMETRY_JSON_ERR_SAMPLE;
    }
    if (s->sample.fields != ep->fields) {
        return TELEMETRY_JSON_ERR_SAMPLE;
    }
    if (s->raw_count != (size_t)ep->reg_count) {
        return TELEMETRY_JSON_ERR_SAMPLE;
    }
    if (s->accepted_interval_ms < TELEMETRY_JSON_INTERVAL_MIN_MS ||
        s->accepted_interval_ms > TELEMETRY_JSON_INTERVAL_MAX_MS) {
        return TELEMETRY_JSON_ERR_SAMPLE;
    }
    /* JS safe-integer bounds for every encoded integer. */
    if (s->captured_ms > TELEMETRY_JSON_JS_MAX ||
        s->schedule_lag_ms > TELEMETRY_JSON_JS_MAX ||
        (s->has_actual_interval_ms &&
         s->actual_interval_ms > TELEMETRY_JSON_JS_MAX)) {
        return TELEMETRY_JSON_ERR_SAMPLE;
    }
    *out_ep = ep;
    return TELEMETRY_JSON_OK;
}

/* ---- wire layout (§6.3 field order) ---- */

static void w_values_quality(tj_writer_t *w, const bus_task_sample_t *s)
{
    w_lit(w, "\"values\":{");
    switch (s->driver) {
    case SENSOR_DRIVER_MT_LIGHT:
        w_lit(w, "\"illuminance\":");
        w_u64(w, (uint64_t)s->sample.lux);
        w_lit(w, "},\"quality\":{\"illuminance\":\"good\"}");
        break;
    case SENSOR_DRIVER_TASTEK_TH:
        w_lit(w, "\"temperature\":");
        w_x10(w, (int32_t)s->sample.temp_c_x10);
        w_lit(w, ",\"humidity\":");
        w_x10(w, (int32_t)s->sample.rh_x10);
        w_lit(w, "},\"quality\":{\"temperature\":\"good\",\"humidity\":\"good\"}");
        break;
    case SENSOR_DRIVER_CO2_U16_CANDIDATE:
        w_lit(w, "\"co2\":");
        w_u64(w, (uint64_t)s->sample.co2_ppm);
        w_lit(w, "},\"quality\":{\"co2\":\"good\"}");
        break;
    default: /* MT40_SOIL_CANDIDATE */
        w_lit(w, "\"soil_temperature\":");
        w_x10(w, (int32_t)s->sample.temp_c_x10);
        w_lit(w, ",\"soil_moisture\":");
        w_x10(w, (int32_t)s->sample.rh_x10);
        w_lit(w,
              "},\"quality\":{\"soil_temperature\":\"good\","
              "\"soil_moisture\":\"good\"}");
        break;
    }
}

static void w_registers(tj_writer_t *w, const bus_task_sample_t *s)
{
    size_t i;
    w_lit(w, "\"registers\":[");
    for (i = 0u; i < s->raw_count; i++) {
        if (i > 0u) {
            w_ch(w, ',');
        }
        w_u64(w, (uint64_t)s->raw[i]);
    }
    w_ch(w, ']');
}

static void w_document(tj_writer_t *w, const telemetry_json_meta_t *m,
                       const bus_task_sample_t *s, const tj_ep_t *ep)
{
    w_lit(w, "{\"schema_version\":1,\"message_id\":\"");
    w_lit(w, m->gateway_id);
    w_ch(w, ':');
    w_lit(w, m->boot_id);
    w_ch(w, ':');
    w_u64(w, m->seq);
    w_lit(w, "\",\"source_id\":");
    w_qstr(w, m->gateway_id);
    w_lit(w, ",\"boot_id\":");
    w_qstr(w, m->boot_id);
    w_lit(w, ",\"seq\":");
    w_u64(w, m->seq);
    w_lit(w, ",\"timestamp_ms\":");
    if (m->clock_synced) {
        w_u64(w, m->timestamp_ms);
    } else {
        w_lit(w, "null");
    }
    w_lit(w, ",\"uptime_ms\":");
    w_u64(w, s->captured_ms); /* monotonic capture instant (§6.2) */
    w_lit(w, ",\"clock_synced\":");
    w_lit(w, m->clock_synced ? "true" : "false");
    w_lit(w, ",\"device_id\":\"");
    w_lit(w, m->gateway_id);
    w_lit(w, "/modbus/");
    w_u64(w, (uint64_t)ep->channel);
    w_lit(w, "/9600/");
    w_u64(w, (uint64_t)ep->addr);
    w_lit(w, "\",\"bus\":{\"port\":");
    w_u64(w, (uint64_t)ep->channel);
    w_lit(w, ",\"connector\":");
    w_qstr(w, ep->connector);
    w_lit(w, ",\"baudrate\":9600,\"address\":");
    w_u64(w, (uint64_t)ep->addr);
    w_lit(w, "},\"profile_id\":");
    w_qstr(w, ep->profile_id);
    w_lit(w, ",\"profile_version\":");
    w_qstr(w, m->profile_version);
    w_lit(w, ",\"sample_interval_ms\":");
    w_u64(w, (uint64_t)s->accepted_interval_ms);
    w_lit(w, ",\"actual_interval_ms\":");
    if (s->has_actual_interval_ms) {
        w_u64(w, s->actual_interval_ms);
    } else {
        w_lit(w, "null"); /* first sample has no predecessor gap */
    }
    w_lit(w, ",\"schedule_lag_ms\":");
    w_u64(w, s->schedule_lag_ms);
    w_ch(w, ',');
    w_values_quality(w, s);
    w_ch(w, ',');
    w_registers(w, s);
    w_lit(w, ",\"replayed\":");
    w_lit(w, m->replayed ? "true" : "false");
    w_ch(w, '}');
}

telemetry_json_status_t telemetry_json_encode(const telemetry_json_meta_t *meta,
                                              const bus_task_sample_t *sample,
                                              char *out, size_t out_cap,
                                              size_t *out_len)
{
    const tj_ep_t *ep = NULL;
    telemetry_json_status_t st;
    tj_writer_t w;

    if (meta == NULL || sample == NULL || out == NULL || out_len == NULL) {
        return TELEMETRY_JSON_ERR_NULL;
    }
    st = validate_meta(meta);
    if (st != TELEMETRY_JSON_OK) {
        return st;
    }
    st = validate_sample(sample, &ep);
    if (st != TELEMETRY_JSON_OK) {
        return st;
    }

    /* Measure pass: exact encoded length, buffer untouched. */
    w.dst = NULL;
    w.cap = 0u;
    w.len = 0u;
    w.overflow = false;
    w_document(&w, meta, sample, ep);
    if (w.overflow) {
        return TELEMETRY_JSON_ERR_META; /* unreachable: bounded validated input */
    }
    if (w.len > out_cap) {
        return TELEMETRY_JSON_ERR_CAPACITY;
    }

    /* Write pass: only runs when the whole document fits. */
    w.dst = out;
    w.cap = out_cap;
    w.len = 0u;
    w.overflow = false;
    w_document(&w, meta, sample, ep);
    if (w.overflow) {
        return TELEMETRY_JSON_ERR_CAPACITY; /* defensive */
    }
    *out_len = w.len;
    return TELEMETRY_JSON_OK;
}