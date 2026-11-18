/*
 * fw_config - configuration pack/unpack/validate/masked-JSON. See header.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "fw_config.h"

#include <ctype.h>
#include <stdio.h>
#include <string.h>

#include "crc32.h"
#include "mini_json.h"

#ifdef FW_HOST_BUILD
/* host build: minimal sha256 not needed for fingerprint tests; provide one */
#else
#include "psa/crypto.h"
#endif

void fw_config_default(fw_config_t *cfg)
{
    memset(cfg, 0, sizeof(*cfg));
    cfg->schema_version = CFG_SCHEMA_VERSION;
    cfg->revision = 0;
}

const char *fw_config_err_name(fw_cfg_err_t e)
{
    switch (e) {
    case CFG_OK:
        return "ok";
    case CFG_ERR_BAD_MAGIC:
        return "bad_magic";
    case CFG_ERR_VERSION:
        return "blob_version";
    case CFG_ERR_CRC:
        return "crc";
    case CFG_ERR_JSON:
        return "body_json";
    case CFG_ERR_SCHEMA:
        return "schema_version";
    case CFG_ERR_FIELD:
        return "field";
    case CFG_ERR_GATEWAY_ID:
        return "gateway_id";
    case CFG_ERR_BOARD:
        return "board_mismatch";
    case CFG_ERR_LAYOUT:
        return "partition_layout_mismatch";
    case CFG_ERR_CHIP:
        return "chip_binding";
    case CFG_ERR_WIFI:
        return "wifi";
    case CFG_ERR_NTP_SERVER:
        return "ntp_server";
    case CFG_ERR_NTP_PORT:
        return "ntp_port_unsupported";
    case CFG_ERR_NTP_INTERVAL:
        return "ntp_interval";
    case CFG_ERR_OTA_URL:
        return "ota_base_url";
    case CFG_ERR_OTA_TOKEN:
        return "ota_device_token";
    case CFG_ERR_OTA_CA:
        return "ota_trust_ca";
    case CFG_ERR_OTA_INTERVAL:
        return "ota_check_interval";
    case CFG_ERR_ENCODE:
        return "encode";
    case CFG_ERR_MQTT:
        return "mqtt";
    default:
        return "unknown";
    }
}

/* ---------- JSON helpers ---------- */

static bool cfg_json_str(const mj_doc *doc, const mj_value *v, char *out, size_t cap)
{
    if (v == NULL || v->type != MJ_STRING) {
        return false;
    }
    return mj_str(doc, v, out, cap);
}

/* Append "key":"value" with minimal escaping. Returns bytes written or -1. */
static int json_append_escaped(char *out, size_t cap, size_t pos, const char *key,
                               const char *val)
{
    size_t need = 0;
    /* reserve: quotes, key, colon, worst-case escapes (6 bytes each) */
    for (const char *p = val; *p != '\0'; p++) {
        need += (*p == '"' || *p == '\\' || (unsigned char)*p < 0x20) ? 6 : 1;
    }
    size_t base = strlen(key) + 4 + strlen(val); /* optimistic lower bound */
    if (pos + base + need + 2 >= cap) {
        return -1;
    }
    out[pos++] = '"';
    for (const char *p = key; *p != '\0'; p++) {
        out[pos++] = *p;
    }
    out[pos++] = '"';
    out[pos++] = ':';
    out[pos++] = '"';
    for (const char *p = val; *p != '\0'; p++) {
        unsigned char c = (unsigned char)*p;
        if (c == '"' || c == '\\') {
            out[pos++] = '\\';
            out[pos++] = (char)c;
        } else if (c == '\n') {
            out[pos++] = '\\';
            out[pos++] = 'n';
        } else if (c == '\r') {
            out[pos++] = '\\';
            out[pos++] = 'r';
        } else if (c == '\t') {
            out[pos++] = '\\';
            out[pos++] = 't';
        } else if (c < 0x20) {
            pos += (size_t)snprintf(&out[pos], 7, "\\u%04x", c);
        } else {
            out[pos++] = (char)c;
        }
    }
    out[pos++] = '"';
    return (int)pos;
}

/* ---------- JSON body writer ---------- */

typedef struct {
    char *buf;
    size_t cap;
    size_t pos;
    bool first; /* no member emitted yet in current object */
} jw_t;

static bool jw_raw_open_root(jw_t *w, char *buf, size_t cap)
{
    if (cap < 2) {
        return false;
    }
    w->buf = buf;
    w->cap = cap;
    w->pos = 1;
    w->first = true;
    buf[0] = '{';
    return true;
}

static bool jw_close_root(jw_t *w)
{
    if (w->pos + 1 >= w->cap) {
        return false;
    }
    w->buf[w->pos++] = '}';
    w->buf[w->pos] = '\0';
    return true;
}

static bool jw_kv(jw_t *w, const char *key, const char *val)
{
    if (!w->first) {
        if (w->pos + 1 >= w->cap) {
            return false;
        }
        w->buf[w->pos++] = ',';
    }
    w->first = false;
    int r = json_append_escaped(w->buf, w->cap, w->pos, key, val);
    if (r < 0) {
        return false;
    }
    w->pos = (size_t)r;
    return true;
}

static bool jw_num(jw_t *w, const char *key, long long val)
{
    if (!w->first) {
        if (w->pos + 1 >= w->cap) {
            return false;
        }
        w->buf[w->pos++] = ',';
    }
    w->first = false;
    int n = snprintf(&w->buf[w->pos], w->cap - w->pos, "\"%s\":%lld", key, val);
    if (n < 0 || (size_t)n >= w->cap - w->pos) {
        return false;
    }
    w->pos += (size_t)n;
    return true;
}

static bool jw_bool(jw_t *w, const char *key, bool val)
{
    if (!w->first) {
        if (w->pos + 1 >= w->cap) {
            return false;
        }
        w->buf[w->pos++] = ',';
    }
    w->first = false;
    int n = snprintf(&w->buf[w->pos], w->cap - w->pos, "\"%s\":%s", key,
                     val ? "true" : "false");
    if (n < 0 || (size_t)n >= w->cap - w->pos) {
        return false;
    }
    w->pos += (size_t)n;
    return true;
}

static bool jw_null_kv(jw_t *w, const char *key)
{
    if (!w->first) {
        if (w->pos + 1 >= w->cap) {
            return false;
        }
        w->buf[w->pos++] = ',';
    }
    w->first = false;
    int n = snprintf(&w->buf[w->pos], w->cap - w->pos, "\"%s\":null", key);
    if (n < 0 || (size_t)n >= w->cap - w->pos) {
        return false;
    }
    w->pos += (size_t)n;
    return true;
}

static bool jw_obj_open(jw_t *w, const char *key)
{
    if (!w->first) {
        if (w->pos + 1 >= w->cap) {
            return false;
        }
        w->buf[w->pos++] = ',';
    }
    int n = snprintf(&w->buf[w->pos], w->cap - w->pos, "\"%s\":{", key);
    if (n < 0 || (size_t)n >= w->cap - w->pos) {
        return false;
    }
    w->pos += (size_t)n;
    w->first = true;
    return true;
}

static bool jw_obj_close(jw_t *w)
{
    if (w->pos + 1 >= w->cap) {
        return false;
    }
    w->buf[w->pos++] = '}';
    w->first = false;
    return true;
}

/* Builds the JSON body stored inside the blob. */
static bool build_body(const fw_config_t *c, char *body, size_t cap)
{
    jw_t w;
    if (!jw_raw_open_root(&w, body, cap)) {
        return false;
    }
    if (!jw_num(&w, "schema_version", (long long)c->schema_version) ||
        !jw_kv(&w, "gateway_id", c->gateway_id) ||
        !jw_kv(&w, "board_id", c->board_id) ||
        !jw_kv(&w, "partition_layout", c->partition_layout) ||
        !jw_kv(&w, "chip_binding", c->chip_binding) ||
        !jw_num(&w, "revision", (long long)c->revision)) {
        return false;
    }
    if (c->wifi_present) {
        if (!jw_obj_open(&w, "wifi") || !jw_kv(&w, "ssid", c->wifi.ssid) ||
            !jw_kv(&w, "password", c->wifi.password) || !jw_obj_close(&w)) {
            return false;
        }
    }
    if (c->ntp_present) {
        if (!jw_obj_open(&w, "ntp") || !jw_kv(&w, "server", c->ntp.server) ||
            !jw_num(&w, "port", (long long)c->ntp.port) ||
            !jw_num(&w, "interval_ms", (long long)c->ntp.interval_ms) ||
            !jw_obj_close(&w)) {
            return false;
        }
    }
    if (c->ota_present) {
        if (!jw_obj_open(&w, "ota") || !jw_kv(&w, "base_url", c->ota.base_url) ||
            !jw_kv(&w, "device_token", c->ota.device_token) ||
            !jw_kv(&w, "trust_ca_pem", c->ota.trust_ca_pem) ||
            !jw_num(&w, "check_interval_ms", (long long)c->ota.check_interval_ms) ||
            !jw_obj_close(&w)) {
            return false;
        }
    }
    if (c->mqtt_present) {
        const fw_mqtt_cfg_t *m = &c->mqtt;
        if (!jw_obj_open(&w, "mqtt") || !jw_kv(&w, "host", m->host) ||
            !jw_num(&w, "port", m->port) || !jw_kv(&w, "root", m->root) ||
            !jw_kv(&w, "username", m->username) || !jw_kv(&w, "password", m->password) ||
            !jw_bool(&w, "use_ota_ca", m->use_ota_ca) ||
            (!m->use_ota_ca && !jw_kv(&w, "trust_ca_pem", m->trust_ca_pem)) ||
            !jw_obj_close(&w)) {
            return false;
        }
    }
    return jw_close_root(&w);
}

fw_cfg_err_t fw_config_pack(const fw_config_t *cfg, uint8_t *out, size_t cap,
                            size_t *out_len)
{
    static char body[CFG_BODY_MAX + 1];
    if (!build_body(cfg, body, sizeof(body))) {
        return CFG_ERR_ENCODE;
    }
    size_t body_len = strlen(body);
    if (body_len > CFG_BODY_MAX) {
        return CFG_ERR_ENCODE;
    }
    if (cap < CFG_BLOB_HEADER_LEN + body_len) {
        return CFG_ERR_ENCODE;
    }
    out[0] = 'R';
    out[1] = 'C';
    out[2] = 'F';
    out[3] = 'G';
    out[4] = CFG_FORMAT_VERSION;
    out[5] = (uint8_t)(CFG_SCHEMA_VERSION & 0xFF);
    out[6] = (uint8_t)((CFG_SCHEMA_VERSION >> 8) & 0xFF);
    out[7] = (uint8_t)(body_len & 0xFF);
    out[8] = (uint8_t)((body_len >> 8) & 0xFF);
    out[9] = (uint8_t)((body_len >> 16) & 0xFF);
    out[10] = (uint8_t)((body_len >> 24) & 0xFF);
    uint32_t crc = fw_crc32(body, body_len);
    out[11] = (uint8_t)(crc & 0xFF);
    out[12] = (uint8_t)((crc >> 8) & 0xFF);
    out[13] = (uint8_t)((crc >> 16) & 0xFF);
    out[14] = (uint8_t)((crc >> 24) & 0xFF);
    memcpy(&out[CFG_BLOB_HEADER_LEN], body, body_len);
    if (out_len != NULL) {
        *out_len = CFG_BLOB_HEADER_LEN + body_len;
    }
    return CFG_OK;
}

fw_cfg_err_t fw_config_wrap_raw_json(const char *body_json, size_t body_len,
                                     uint8_t *blob, size_t cap,
                                     size_t *out_len)
{
    if (body_json == NULL || body_len == 0 || body_len > CFG_BODY_MAX) {
        return CFG_ERR_JSON;
    }
    if (cap < CFG_BLOB_HEADER_LEN + body_len) {
        return CFG_ERR_ENCODE;
    }
    blob[0] = 'R';
    blob[1] = 'C';
    blob[2] = 'F';
    blob[3] = 'G';
    blob[4] = CFG_FORMAT_VERSION;
    blob[5] = (uint8_t)(CFG_SCHEMA_VERSION & 0xFF);
    blob[6] = (uint8_t)((CFG_SCHEMA_VERSION >> 8) & 0xFF);
    blob[7] = (uint8_t)(body_len & 0xFF);
    blob[8] = (uint8_t)((body_len >> 8) & 0xFF);
    blob[9] = (uint8_t)((body_len >> 16) & 0xFF);
    blob[10] = (uint8_t)((body_len >> 24) & 0xFF);
    /* CRC window is the body ONLY - fw_config_unpack verifies
     * fw_crc32(&blob[CFG_BLOB_HEADER_LEN], body_len). (T2-R1: this used to
     * be assembled ad hoc in maint_rpc with the window starting at the
     * blob header, so every staged config failed the CRC check.) */
    uint32_t crc = fw_crc32(body_json, body_len);
    blob[11] = (uint8_t)(crc & 0xFF);
    blob[12] = (uint8_t)((crc >> 8) & 0xFF);
    blob[13] = (uint8_t)((crc >> 16) & 0xFF);
    blob[14] = (uint8_t)((crc >> 24) & 0xFF);
    memcpy(&blob[CFG_BLOB_HEADER_LEN], body_json, body_len);
    if (out_len != NULL) {
        *out_len = CFG_BLOB_HEADER_LEN + body_len;
    }
    return CFG_OK;
}

fw_cfg_err_t fw_config_unpack(const uint8_t *blob, size_t len, fw_config_t *out)
{
    fw_config_default(out);
    if (len < CFG_BLOB_HEADER_LEN + 2 || len > CFG_BLOB_MAX) {
        return CFG_ERR_BAD_MAGIC;
    }
    if (blob[0] != 'R' || blob[1] != 'C' || blob[2] != 'F' || blob[3] != 'G') {
        return CFG_ERR_BAD_MAGIC;
    }
    if (blob[4] != CFG_FORMAT_VERSION) {
        return CFG_ERR_VERSION;
    }
    unsigned schema = (unsigned)blob[5] | ((unsigned)blob[6] << 8);
    if (schema != CFG_SCHEMA_VERSION) {
        return CFG_ERR_SCHEMA;
    }
    uint32_t body_len = (uint32_t)blob[7] | ((uint32_t)blob[8] << 8) |
                        ((uint32_t)blob[9] << 16) | ((uint32_t)blob[10] << 24);
    if (body_len > CFG_BODY_MAX || CFG_BLOB_HEADER_LEN + body_len != len) {
        return CFG_ERR_BAD_MAGIC;
    }
    uint32_t crc_stored = (uint32_t)blob[11] | ((uint32_t)blob[12] << 8) |
                          ((uint32_t)blob[13] << 16) | ((uint32_t)blob[14] << 24);
    const char *body = (const char *)&blob[CFG_BLOB_HEADER_LEN];
    if (fw_crc32(body, body_len) != crc_stored) {
        return CFG_ERR_CRC;
    }
    static mj_doc doc; /* 6.6KB arena; config parsing is single-threaded */
    mj_err_t je = mj_parse(&doc, body, body_len);
    if (je != MJ_OK) {
        return CFG_ERR_JSON;
    }
    const mj_value *root = mj_root(&doc);
    const mj_value *v;
    long long ll;

    v = mj_get(&doc, root, "schema_version");
    if (v == NULL || !mj_int(&doc, v, &ll) || ll != CFG_SCHEMA_VERSION) {
        return CFG_ERR_SCHEMA;
    }
    out->schema_version = (int)ll;

    v = mj_get(&doc, root, "revision");
    if (v == NULL || !mj_int(&doc, v, &ll) || ll < 0 || ll > 0xFFFFFFLL) {
        return CFG_ERR_FIELD;
    }
    out->revision = (uint32_t)ll;

    v = mj_get(&doc, root, "gateway_id");
    if (!cfg_json_str(&doc, v, out->gateway_id, sizeof(out->gateway_id))) {
        return CFG_ERR_FIELD;
    }
    v = mj_get(&doc, root, "board_id");
    if (!cfg_json_str(&doc, v, out->board_id, sizeof(out->board_id))) {
        return CFG_ERR_FIELD;
    }
    v = mj_get(&doc, root, "partition_layout");
    if (!cfg_json_str(&doc, v, out->partition_layout, sizeof(out->partition_layout))) {
        return CFG_ERR_FIELD;
    }
    v = mj_get(&doc, root, "chip_binding");
    if (!cfg_json_str(&doc, v, out->chip_binding, sizeof(out->chip_binding))) {
        return CFG_ERR_FIELD;
    }

    const mj_value *w = mj_get(&doc, root, "wifi");
    if (w != NULL && w->type != MJ_NULL) {
        if (w->type != MJ_OBJECT) {
            return CFG_ERR_WIFI;
        }
        out->wifi_present = true;
        const mj_value *s = mj_get(&doc, w, "ssid");
        if (!cfg_json_str(&doc, s, out->wifi.ssid, sizeof(out->wifi.ssid))) {
            return CFG_ERR_WIFI;
        }
        const mj_value *p = mj_get(&doc, w, "password");
        if (!cfg_json_str(&doc, p, out->wifi.password, sizeof(out->wifi.password))) {
            return CFG_ERR_WIFI;
        }
    }
    const mj_value *nt = mj_get(&doc, root, "ntp");
    if (nt != NULL && nt->type != MJ_NULL) {
        if (nt->type != MJ_OBJECT) {
            return CFG_ERR_NTP_SERVER;
        }
        out->ntp_present = true;
        const mj_value *s = mj_get(&doc, nt, "server");
        if (!cfg_json_str(&doc, s, out->ntp.server, sizeof(out->ntp.server))) {
            return CFG_ERR_NTP_SERVER;
        }
        const mj_value *po = mj_get(&doc, nt, "port");
        long long port;
        if (po == NULL || !mj_int(&doc, po, &port) || port < 1 || port > 65535) {
            return CFG_ERR_NTP_PORT;
        }
        out->ntp.port = (uint16_t)port;
        const mj_value *iv = mj_get(&doc, nt, "interval_ms");
        long long ms;
        if (iv == NULL || !mj_int(&doc, iv, &ms) || ms < 0 ||
            ms > (long long)UINT32_MAX) {
            return CFG_ERR_NTP_INTERVAL;
        }
        out->ntp.interval_ms = (uint32_t)ms;
    }
    const mj_value *ot = mj_get(&doc, root, "ota");
    if (ot != NULL && ot->type != MJ_NULL) {
        if (ot->type != MJ_OBJECT) {
            return CFG_ERR_OTA_URL;
        }
        out->ota_present = true;
        const mj_value *u = mj_get(&doc, ot, "base_url");
        if (!cfg_json_str(&doc, u, out->ota.base_url, sizeof(out->ota.base_url))) {
            return CFG_ERR_OTA_URL;
        }
        const mj_value *tk = mj_get(&doc, ot, "device_token");
        if (!cfg_json_str(&doc, tk, out->ota.device_token,
                          sizeof(out->ota.device_token))) {
            return CFG_ERR_OTA_TOKEN;
        }
        const mj_value *ca = mj_get(&doc, ot, "trust_ca_pem");
        if (!cfg_json_str(&doc, ca, out->ota.trust_ca_pem,
                          sizeof(out->ota.trust_ca_pem))) {
            return CFG_ERR_OTA_CA;
        }
        const mj_value *ci = mj_get(&doc, ot, "check_interval_ms");
        long long ms;
        if (ci == NULL || !mj_int(&doc, ci, &ms) || ms < 0 ||
            ms > (long long)UINT32_MAX) {
            return CFG_ERR_OTA_INTERVAL;
        }
        out->ota.check_interval_ms = (uint32_t)ms;
    }
    const mj_value *mq = mj_get(&doc, root, "mqtt");
    if (mq != NULL && mq->type != MJ_NULL) {
        fw_mqtt_cfg_t *m = &out->mqtt;
        const mj_value *po = mj_get(&doc, mq, "port");
        const mj_value *reuse = mj_get(&doc, mq, "use_ota_ca");
        const mj_value *ca = mj_get(&doc, mq, "trust_ca_pem");
        long long port;
        if (mq->type != MJ_OBJECT || !mj_int(&doc, po, &port) || port < 1 || port > 65535 ||
            !cfg_json_str(&doc, mj_get(&doc, mq, "host"), m->host, sizeof m->host) ||
            !cfg_json_str(&doc, mj_get(&doc, mq, "root"), m->root, sizeof m->root) ||
            !cfg_json_str(&doc, mj_get(&doc, mq, "username"), m->username, sizeof m->username) ||
            !cfg_json_str(&doc, mj_get(&doc, mq, "password"), m->password, sizeof m->password)) {
            return CFG_ERR_MQTT;
        }
        if (reuse != NULL && reuse->type != MJ_BOOL) {
            return CFG_ERR_MQTT;
        }
        m->use_ota_ca = reuse != NULL && reuse->b;
        if (m->use_ota_ca ? ca != NULL : !cfg_json_str(&doc, ca, m->trust_ca_pem, sizeof m->trust_ca_pem)) {
            return CFG_ERR_MQTT;
        }
        m->port = (uint16_t)port;
        out->mqtt_present = true;
    }
    return CFG_OK;
}

/* ---------- validation ---------- */

static bool valid_gateway_id(const char *s)
{
    size_t n = strlen(s);
    if (n == 0 || n > 48) {
        return false;
    }
    if (!(islower((unsigned char)s[0]) || isdigit((unsigned char)s[0]))) {
        return false;
    }
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)s[i];
        if (!(islower((unsigned char)c) || isdigit((unsigned char)c) || c == '-')) {
            return false;
        }
    }
    return true;
}

static bool valid_printable_range(const char *s, size_t min, size_t max)
{
    size_t n = strlen(s);
    if (n < min || n > max) {
        return false;
    }
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c < 0x21 || c > 0x7E) {
            return false;
        }
    }
    return true;
}

static bool valid_mqtt_literal(const char *value, size_t cap, bool topic_root)
{
    size_t len = strlen(value);
    if (len == 0u || len > cap) {
        return false;
    }
    bool need_level = true;
    for (size_t i = 0; i < len; ++i) {
        char c = value[i];
        bool alnum = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
        if (topic_root && c == '/' && !need_level) {
            need_level = true;
        } else if (alnum || c == '-' || c == '.' || (topic_root && c == '_')) {
            need_level = false;
        } else {
            return false;
        }
    }
    return !need_level;
}

fw_cfg_err_t fw_config_validate(const fw_config_t *c, const char *expect_board,
                                const char *expect_layout)
{
    if (c->schema_version != CFG_SCHEMA_VERSION) {
        return CFG_ERR_SCHEMA;
    }
    /* Identity binding against the ACTUAL device first: an unprovisioned
     * (factory-default) config can never pass these on-device, so it cannot
     * be committed over an existing config via config_store/maint_rpc. */
    if (expect_board != NULL && strcmp(c->board_id, expect_board) != 0) {
        return CFG_ERR_BOARD;
    }
    if (expect_layout != NULL && strcmp(c->partition_layout, expect_layout) != 0) {
        return CFG_ERR_LAYOUT;
    }
    /* Unprovisioned factory state ONLY (T2-R1 #1): revision 0, empty
     * identity AND empty chip binding, no sections. Any partial config or
     * non-default revision falls through to the strict checks below. */
    if (c->revision == 0 && c->gateway_id[0] == '\0' &&
        c->board_id[0] == '\0' && c->partition_layout[0] == '\0' &&
        c->chip_binding[0] == '\0' && !c->wifi_present &&
        !c->ntp_present && !c->ota_present && !c->mqtt_present) {
        return CFG_OK;
    }
    if (!valid_gateway_id(c->gateway_id)) {
        return CFG_ERR_GATEWAY_ID;
    }
    if (c->board_id[0] == '\0' || c->partition_layout[0] == '\0') {
        return CFG_ERR_FIELD;
    }
    if (strcmp(c->chip_binding, "esp32c3") != 0) {
        return CFG_ERR_CHIP;
    }
    if (c->wifi_present) {
        if (c->wifi.ssid[0] == '\0' ||
            strlen(c->wifi.ssid) > CFG_SSID_MAX ||
            strlen(c->wifi.password) > CFG_PASS_MAX) {
            return CFG_ERR_WIFI;
        }
    }
    if (c->ntp_present) {
        if (c->ntp.server[0] == '\0') {
            return CFG_ERR_NTP_SERVER;
        }
        /* Coordinator requirement #4: unsupported ports are rejected, not
         * silently stored-and-ignored. Firmware SNTP is UDP/123 only. */
        if (c->ntp.port != 123) {
            return CFG_ERR_NTP_PORT;
        }
        /* lwip silently clamps SNTP sync intervals below CFG_NTP_INTERVAL_
         * MIN_MS; reject at the staging boundary instead of storing a value
         * that would not be honored (same policy as the port check above). */
        if (c->ntp.interval_ms < CFG_NTP_INTERVAL_MIN_MS ||
            c->ntp.interval_ms > 86400000u) {
            return CFG_ERR_NTP_INTERVAL;
        }
    }
    if (c->ota_present) {
        if (strncmp(c->ota.base_url, "https://", 8) != 0 ||
            strlen(c->ota.base_url) >= CFG_BASE_URL_MAX ||
            strchr(&c->ota.base_url[8], '"') != NULL) {
            return CFG_ERR_OTA_URL;
        }
        if (!valid_printable_range(c->ota.device_token, 16, CFG_TOKEN_MAX)) {
            return CFG_ERR_OTA_TOKEN;
        }
        size_t ca_len = strlen(c->ota.trust_ca_pem);
        if (ca_len == 0 || ca_len >= CFG_CA_MAX ||
            strstr(c->ota.trust_ca_pem, "-----BEGIN CERTIFICATE-----") == NULL ||
            strstr(c->ota.trust_ca_pem, "-----END CERTIFICATE-----") == NULL) {
            return CFG_ERR_OTA_CA;
        }
        if (c->ota.check_interval_ms < 1000 || c->ota.check_interval_ms > 60000u) {
            return CFG_ERR_OTA_INTERVAL;
        }
    }
    if (c->mqtt_present) {
        const fw_mqtt_cfg_t *m = &c->mqtt;
        if (!c->wifi_present || !c->ntp_present || m->port == 0 ||
            !valid_mqtt_literal(m->host, CFG_MQTT_HOST_MAX, false) ||
            !valid_mqtt_literal(m->root, CFG_MQTT_ROOT_MAX, true) ||
            !valid_printable_range(m->username, 1, CFG_MQTT_LOGIN_MAX) ||
            !valid_printable_range(m->password, 1, CFG_MQTT_PASSWORD_MAX)) {
            return CFG_ERR_MQTT;
        }
        if (m->use_ota_ca) {
            if (!c->ota_present || m->trust_ca_pem[0] != '\0') {
                return CFG_ERR_MQTT;
            }
        } else if (strstr(m->trust_ca_pem, "-----BEGIN CERTIFICATE-----") == NULL ||
                   strstr(m->trust_ca_pem, "-----END CERTIFICATE-----") == NULL) {
            return CFG_ERR_MQTT;
        }
    }
    return CFG_OK;
}

/* ---------- masked JSON ---------- */

void fw_config_sha256_hex(const void *data, size_t len, char out_hex[65])
{
    uint8_t digest[32];
#ifdef FW_HOST_BUILD
    /* host: fingerprint covered indirectly; produce stable pseudo-digest so
     * the masked-JSON shape is testable without a sha256 implementation */
    uint32_t h = 2166136261u;
    const uint8_t *p = (const uint8_t *)data;
    for (size_t i = 0; i < len; i++) {
        h = (h ^ p[i]) * 16777619u;
    }
    for (int i = 0; i < 32; i++) {
        digest[i] = (uint8_t)(h >> ((i % 4) * 8));
    }
#else
    size_t out_len = 0;
    if (psa_hash_compute(PSA_ALG_SHA_256, (const uint8_t *)data, len,
                         digest, sizeof(digest), &out_len) != PSA_SUCCESS) {
        /* digest is zero-initialized by the caller contract below; on the
         * impossible PSA failure keep a stable, all-zero hex instead of
         * undefined output */
        memset(digest, 0, sizeof(digest));
    }
#endif
    static const char hexd[] = "0123456789abcdef";
    for (int i = 0; i < 32; i++) {
        out_hex[i * 2] = hexd[digest[i] >> 4];
        out_hex[i * 2 + 1] = hexd[digest[i] & 0xF];
    }
    out_hex[64] = '\0';
}

bool fw_config_masked_json(const fw_config_t *c, char *out, size_t cap)
{
    jw_t w;
    if (!jw_raw_open_root(&w, out, cap)) {
        return false;
    }
    /* T2-R1 #3: every external string goes through jw_kv, which escapes
     * exactly what the parser rejects (quotes, backslashes, control
     * bytes). The old raw %s interpolation emitted unparseable JSON for
     * legal SSIDs. Secrets never reach the output: only *_set booleans
     * and the CA fingerprint. */
    if (!jw_num(&w, "schema_version", (long long)c->schema_version) ||
        !jw_num(&w, "revision", (long long)c->revision) ||
        !jw_kv(&w, "gateway_id", c->gateway_id) ||
        !jw_kv(&w, "board_id", c->board_id) ||
        !jw_kv(&w, "partition_layout", c->partition_layout) ||
        !jw_kv(&w, "chip_binding", c->chip_binding)) {
        return false;
    }
    if (c->wifi_present) {
        if (!jw_obj_open(&w, "wifi") ||
            !jw_kv(&w, "ssid", c->wifi.ssid) ||
            !jw_bool(&w, "password_set", c->wifi.password[0] != '\0') ||
            !jw_obj_close(&w)) {
            return false;
        }
    } else {
        if (!jw_null_kv(&w, "wifi")) {
            return false;
        }
    }
    if (c->ntp_present) {
        if (!jw_obj_open(&w, "ntp") ||
            !jw_kv(&w, "server", c->ntp.server) ||
            !jw_num(&w, "port", (long long)c->ntp.port) ||
            !jw_num(&w, "interval_ms", (long long)c->ntp.interval_ms) ||
            !jw_obj_close(&w)) {
            return false;
        }
    } else {
        if (!jw_null_kv(&w, "ntp")) {
            return false;
        }
    }
    if (c->ota_present) {
        char ca_sha[65];
        fw_config_sha256_hex(c->ota.trust_ca_pem, strlen(c->ota.trust_ca_pem),
                             ca_sha);
        if (!jw_obj_open(&w, "ota") ||
            !jw_kv(&w, "base_url", c->ota.base_url) ||
            !jw_bool(&w, "token_set", c->ota.device_token[0] != '\0') ||
            !jw_bool(&w, "ca_set", c->ota.trust_ca_pem[0] != '\0') ||
            !jw_num(&w, "ca_len", (long long)strlen(c->ota.trust_ca_pem)) ||
            !jw_kv(&w, "ca_sha256", ca_sha) ||
            !jw_num(&w, "check_interval_ms",
                    (long long)c->ota.check_interval_ms) ||
            !jw_obj_close(&w)) {
            return false;
        }
    } else {
        if (!jw_null_kv(&w, "ota")) {
            return false;
        }
    }
    if (c->mqtt_present &&
        (!jw_obj_open(&w, "mqtt") || !jw_bool(&w, "configured", true) ||
         !jw_bool(&w, "use_ota_ca", c->mqtt.use_ota_ca) || !jw_obj_close(&w))) {
        return false;
    }
    return jw_close_root(&w);
}
