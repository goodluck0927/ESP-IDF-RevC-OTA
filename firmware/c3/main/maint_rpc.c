/*
 * maint_rpc - maintenance RPC over USB Serial/JTAG. See header.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "maint_rpc.h"

#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#include "driver/usb_serial_jtag.h"
#include "config_store.h"
#include "crc32.h"
#include "esp_app_desc.h"
#include "esp_system.h" /* esp_reset_reason() */
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "fw_config.h"
#include "layout_detect.h"
#include "esp_log.h"
#include "mbedtls/x509_crt.h"
#include "maint_auth.h"
#include "mini_json.h"
#include "net_link.h"
#include "nvs.h"
#include "ota_state.h"
#include "ota_worker.h"
#include "rpc_frame.h"
#include "sdkconfig.h"
#include <sys/time.h>

static const char *TAG = "maint_rpc";

/* ---------------- tuning ---------------- */
#define RPC_TASK_STACK 6144
#define RPC_RX_BUF     512
#define TX_TIMEOUT_MS  500
#define REPLAY_TTL_MS  (10u * 60u * 1000u)
#define REPLAY_RESP_MAX 200
#define REPLAY_CAP     64
#define EV_RING_CAP    16
#define EV_TEXT_MAX    96
#define ID_MAX         40

/* ---------------- state ---------------- */
typedef struct {
    uint64_t key;
    uint32_t tick_ms;
    uint16_t len;
    uint8_t flags;
    uint8_t resp[REPLAY_RESP_MAX];
} replay_ent_t;

static replay_ent_t s_replay[REPLAY_CAP];
static uint8_t s_replay_n;

static char s_ev_ring[EV_RING_CAP][EV_TEXT_MAX];
static uint8_t s_ev_head;
static uint8_t s_ev_count;
static uint16_t s_ev_seq;

static rpc_decoder_t s_dec;
static TaskHandle_t s_task;
static portMUX_TYPE s_tx_mux = portMUX_INITIALIZER_UNLOCKED;
static int64_t s_last_loop_ms;
static bool s_time_set_maint;
static bool s_started;

static uint64_t now_ms(void)
{
    return (uint64_t)(esp_timer_get_time() / 1000);
}

/* ---------------- tx ---------------- */

static int tx_frame(uint8_t flags, const uint8_t *payload, size_t len)
{
    uint8_t frame[RPC_MAX_FRAME];
    size_t flen = 0;
    if (rpc_frame_encode(frame, sizeof(frame), flags, payload, len, &flen) != 0) {
        return -1;
    }
    portENTER_CRITICAL(&s_tx_mux);
    size_t sent = 0;
    while (sent < flen) {
        int n = usb_serial_jtag_write_bytes(&frame[sent], flen - sent,
                                            pdMS_TO_TICKS(TX_TIMEOUT_MS));
        if (n <= 0) {
            break;
        }
        sent += (size_t)n;
    }
    portEXIT_CRITICAL(&s_tx_mux);
    return sent == flen ? 0 : -1;
}

void maint_rpc_eventf(const char *sev, const char *fmt, ...)
{
    char text[EV_TEXT_MAX];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(text, sizeof(text), fmt, ap);
    va_end(ap);

    /* ring store (plain text) */
    s_ev_seq++;
    s_ev_ring[s_ev_head][0] = '\0';
    strncat(s_ev_ring[s_ev_head], text, EV_TEXT_MAX - 1);
    s_ev_head = (uint8_t)((s_ev_head + 1) % EV_RING_CAP);
    if (s_ev_count < EV_RING_CAP) {
        s_ev_count++;
    }

    ESP_LOGI(TAG, "ev[%s] %s", sev != NULL ? sev : "i", text);

    /* event frame: JSON body */
    char body[EV_TEXT_MAX + 80];
    int blen = snprintf(body, sizeof(body),
                        "{\"ev\":\"%s\",\"sev\":\"%s\",\"t\":%llu,\"seq\":%u}",
                        text, sev != NULL ? sev : "i",
                        (unsigned long long)now_ms(), s_ev_seq);
    if (blen > 0) {
        tx_frame(RPC_FLAG_EVENT, (const uint8_t *)body, (size_t)blen);
    }
}

/* ---------------- JSON helpers ---------------- */

/* Escape a string into out (adds quotes). Returns bytes written or -1. */
static int json_esc(char *out, size_t cap, const char *s)
{
    size_t pos = 0;
    if (cap < 2) {
        return -1;
    }
    out[pos++] = '"';
    for (const char *p = s; *p != '\0'; p++) {
        char c = *p;
        const char *rep = NULL;
        char buf[8];
        switch (c) {
        case '"':
            rep = "\\\"";
            break;
        case '\\':
            rep = "\\\\";
            break;
        case '\n':
            rep = "\\n";
            break;
        case '\r':
            rep = "\\r";
            break;
        case '\t':
            rep = "\\t";
            break;
        default:
            if ((unsigned char)c < 0x20) {
                snprintf(buf, sizeof(buf), "\\u%04x", c);
                rep = buf;
            }
            break;
        }
        if (rep != NULL) {
            size_t rl = strlen(rep);
            if (pos + rl + 2 > cap) {
                return -1;
            }
            memcpy(&out[pos], rep, rl);
            pos += rl;
        } else {
            if (pos + 3 > cap) {
                return -1;
            }
            out[pos++] = c;
        }
    }
    out[pos++] = '"';
    out[pos] = '\0';
    return (int)pos;
}

/* ---------------- replay cache ---------------- */

static uint64_t fnv1a64(const uint8_t *data, size_t len, uint64_t seed)
{
    uint64_t h = seed;
    for (size_t i = 0; i < len; i++) {
        h ^= data[i];
        h *= 0x100000001b3ull;
    }
    return h;
}

static bool op_is_mutating(const char *op)
{
    return strcmp(op, "provision.key") == 0 || strcmp(op, "config.stage") == 0 ||
           strcmp(op, "config.commit") == 0 || strcmp(op, "time.set") == 0 ||
           strcmp(op, "ota.check") == 0 || strcmp(op, "ota.retry") == 0 ||
           strcmp(op, "reboot") == 0;
}

/* returns response + flags when a fresh cached entry exists */
static bool replay_lookup(const char *id, const uint8_t *payload, size_t plen,
                          uint8_t *resp, size_t *rlen, uint8_t *flags)
{
    if (id[0] == '\0') {
        return false; /* idempotency requires a request id */
    }
    uint64_t key = fnv1a64((const uint8_t *)id, strlen(id), 0xcbf29ce484222325ull);
    key = fnv1a64(payload, plen, key);
    uint32_t now = (uint32_t)now_ms();
    for (uint8_t i = 0; i < s_replay_n; i++) {
        replay_ent_t *e = &s_replay[i];
        uint32_t age = now - e->tick_ms; /* wraps safely on u32 */
        if (e->key == key && age <= REPLAY_TTL_MS) {
            memcpy(resp, e->resp, e->len);
            *rlen = e->len;
            *flags = e->flags;
            return true;
        }
    }
    return false;
}

static void replay_store(const char *id, const uint8_t *payload, size_t plen,
                         const uint8_t *resp, size_t rlen, uint8_t flags)
{
    if (id[0] == '\0' || rlen == 0 || rlen > REPLAY_RESP_MAX) {
        return;
    }
    uint64_t key = fnv1a64((const uint8_t *)id, strlen(id), 0xcbf29ce484222325ull);
    key = fnv1a64(payload, plen, key);
    replay_ent_t *slot = NULL;
    uint32_t now = (uint32_t)now_ms();
    for (uint8_t i = 0; i < s_replay_n; i++) {
        uint32_t age = now - s_replay[i].tick_ms;
        if (s_replay[i].key == key || age > REPLAY_TTL_MS) {
            slot = &s_replay[i]; /* reuse expired / same-key */
            break;
        }
    }
    if (slot == NULL) {
        if (s_replay_n < REPLAY_CAP) {
            slot = &s_replay[s_replay_n++];
        } else {
            slot = &s_replay[0]; /* full: drop oldest slot */
        }
    }
    slot->key = key;
    slot->tick_ms = now;
    slot->len = (uint16_t)rlen;
    slot->flags = flags;
    memcpy(slot->resp, resp, rlen);
}

/* ---------------- config helpers ---------------- */

/* Wrap raw config JSON into the blob envelope so fw_config_unpack can
 * parse + CRC-check it (the CLI sends the canonical JSON body). */
static fw_cfg_err_t wrap_and_unpack(const char *body, size_t body_len,
                                    fw_config_t *out)
{
    static uint8_t blob[CFG_BLOB_MAX]; /* ~2.4KB static, single-task use */
    if (body_len == 0 || body_len > CFG_BODY_MAX) {
        return CFG_ERR_JSON;
    }
    memcpy(&blob[CFG_BLOB_HEADER_LEN], body, body_len);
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
    uint32_t crc = fw_crc32(blob, body_len);
    blob[11] = (uint8_t)(crc & 0xFF);
    blob[12] = (uint8_t)((crc >> 8) & 0xFF);
    blob[13] = (uint8_t)((crc >> 16) & 0xFF);
    blob[14] = (uint8_t)((crc >> 24) & 0xFF);
    return fw_config_unpack(blob, CFG_BLOB_HEADER_LEN + body_len, out);
}

/* Structural CA check via mbedtls (coordinator requirement #5). */
static bool ca_pem_parses(const char *pem)
{
    mbedtls_x509_crt crt;
    mbedtls_x509_crt_init(&crt);
    int ret = mbedtls_x509_crt_parse(&crt, (const unsigned char *)pem,
                                     strlen(pem) + 1);
    mbedtls_x509_crt_free(&crt);
    return ret == 0;
}

/* ---------------- op handlers ---------------- */

/* Build compact response. resp cap 512 for handlers; replay only keeps 200. */

static int h_hello(char *resp, size_t cap)
{
    char nonce[MAINT_NONCE_HEX_LEN + 1];
    nonce[0] = '\0';
    maint_auth_new_nonce(nonce);
    fw_config_t cfg;
    bool has = false;
    config_store_load(&cfg, &has);
    char id_esc[80];
    json_esc(id_esc, sizeof(id_esc), maint_key_id());
    static const char *caps[] = {
        "hello",         "auth",       "provision.key", "status.get",
        "config.get",    "config.stage", "config.commit", "time.set",
        "ota.status",    "ota.check",  "ota.retry",     "reboot",
    };
    char caps_json[320];
    size_t pos = 0;
    caps_json[pos++] = '[';
    for (size_t i = 0; i < sizeof(caps) / sizeof(caps[0]); i++) {
        int w = snprintf(&caps_json[pos], sizeof(caps_json) - pos, "%s\"%s\"",
                         i > 0 ? "," : "", caps[i]);
        if (w < 0 || (size_t)w >= sizeof(caps_json) - pos) {
            break;
        }
        pos += (size_t)w;
    }
    if (pos < sizeof(caps_json) - 1) {
        caps_json[pos++] = ']';
    }
    caps_json[pos] = '\0';
    return snprintf(resp, cap,
                    "{\"ok\":1,\"proto\":1,\"chip\":\"%s\",\"board\":\"%s\","
                    "\"layout\":\"%s\",\"fw\":\"%s\",\"boot_id\":\"%s\","
                    "\"cfg_rev\":%u,\"cfg_schema\":%d,\"key_set\":%s,"
                    "\"key_id\":%s,\"profile_bundle\":false,\"nonce\":\"%s\","
                    "\"caps\":%s}",
                    CONFIG_FW_CHIP_ID, CONFIG_FW_BOARD_ID,
                    layout_detect_name() != NULL ? layout_detect_name()
                                                 : "unknown",
                    esp_app_get_description()->version, maint_boot_id(),
                    (unsigned)(has ? cfg.revision : 0u), CFG_SCHEMA_VERSION,
                    maint_key_set() ? "true" : "false", id_esc,
                    nonce, caps_json);
}

static int h_auth(const mj_doc *doc, const mj_value *p, char *resp, size_t cap)
{
    const mj_value *hm = mj_get(doc, p, "hmac");
    char hmac[MAINT_HMAC_HEX_LEN + 1];
    if (hm == NULL || hm->type != MJ_STRING) {
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"param\"}");
    }
    size_t hl = mj_str_len(doc, hm);
    if (hl != MAINT_HMAC_HEX_LEN) {
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"param\"}");
    }
    mj_str(doc, hm, hmac, sizeof(hmac));
    int detail = 0;
    maint_auth_err_t r = maint_auth_verify(hmac, &detail);
    switch (r) {
    case MAINT_AUTH_OK:
        maint_session_touch();
        maint_rpc_eventf("i", "auth ok");
        return snprintf(resp, cap, "{\"ok\":1}");
    case MAINT_AUTH_NO_NONCE:
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"no_nonce\"}");
    case MAINT_AUTH_LOCKED:
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"locked\",\"ms\":%d}",
                        detail);
    default:
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"bad_hmac\"}");
    }
}

static int h_provision_key(const mj_doc *doc, const mj_value *p, char *resp,
                           size_t cap)
{
    if (maint_key_set()) {
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"already_provisioned\"}");
    }
    const mj_value *kv = mj_get(doc, p, "key");
    char key_hex[MAINT_KEY_HEX_LEN + 1];
    if (kv == NULL || kv->type != MJ_STRING) {
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"param\"}");
    }
    if (mj_str_len(doc, kv) != MAINT_KEY_HEX_LEN) {
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"param\"}");
    }
    mj_str(doc, kv, key_hex, sizeof(key_hex));
    maint_prov_err_t r = maint_provision_key(key_hex);
    memset(key_hex, 0, sizeof(key_hex)); /* scrub stack copy */
    switch (r) {
    case MAINT_PROV_OK:
        maint_rpc_eventf("w", "maintenance key provisioned");
        return snprintf(resp, cap, "{\"ok\":1,\"key_id\":\"%s\"}",
                        maint_key_id());
    case MAINT_PROV_ALREADY:
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"already_provisioned\"}");
    case MAINT_PROV_PARAM:
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"param\"}");
    case MAINT_PROV_NVS:
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"nvs\"}");
    default:
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"internal\"}");
    }
}

static int h_status(char *resp, size_t cap)
{
    ota_attempt_rec_t att;
    ota_state_get_attempt(&att);
    size_t free_heap = esp_get_free_heap_size();
    size_t min_heap = esp_get_minimum_free_heap_size();
    int pos = snprintf(resp, cap,
                       "{\"ok\":1,\"uptime_ms\":%llu,\"fw\":\"%s\","
                       "\"reset\":%d,\"free_heap\":%u,\"min_heap\":%u,"
                       "\"wifi\":%s,\"sntp\":%s,\"maint_time\":%s,"
                       "\"boot_id\":\"%s\",\"ota_stage\":\"%s\","
                       "\"reports\":%d,\"blk\":%d,\"events\":[",
                       (unsigned long long)now_ms(),
                       esp_app_get_description()->version,
                       (int)esp_reset_reason(), (unsigned)free_heap,
                       (unsigned)min_heap,
                       net_link_wifi_got_ip() ? "true" : "false",
                       net_link_time_trusted() ? "true" : "false",
                       s_time_set_maint ? "true" : "false", maint_boot_id(),
                       ota_state_stage_name((ota_stage_t)att.stage),
                       ota_state_report_count(),
                       /* blocklist count */ ota_state_blocklist_count());
    if (pos < 0 || (size_t)pos >= cap) {
        return pos;
    }
    /* recent events, oldest first */
    int first = 1;
    for (uint8_t i = 0; i < s_ev_count; i++) {
        uint8_t idx = (uint8_t)((s_ev_head + EV_RING_CAP - 1 - i) % EV_RING_CAP);
        const char *txt = s_ev_ring[idx];
        char esc[EV_TEXT_MAX * 2 + 4];
        if (json_esc(esc, sizeof(esc), txt) < 0) {
            continue;
        }
        int w = snprintf(&resp[pos], cap - pos, "%s%s", first ? "" : ",", esc);
        if (w < 0 || (size_t)w >= cap - pos) {
            break;
        }
        pos += (size_t)w;
        first = 0;
    }
    int w = snprintf(&resp[pos], cap - pos, "]}");
    if (w > 0) {
        pos += (size_t)w;
    }
    return pos;
}

static int h_config_get(char *resp, size_t cap)
{
    fw_config_t cfg;
    bool has = false;
    config_store_load(&cfg, &has);
    if (!has) {
        return snprintf(resp, cap, "{\"ok\":1,\"cfg\":null}");
    }
    char masked[1024];
    if (!fw_config_masked_json(&cfg, masked, sizeof(masked))) {
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"internal\"}");
    }
    int pos = snprintf(resp, cap, "{\"ok\":1,\"cfg\":");
    if (pos < 0 || (size_t)pos >= cap) {
        return pos;
    }
    size_t ml = strlen(masked);
    if ((size_t)pos + ml + 2 >= cap) {
        return -1;
    }
    memcpy(&resp[pos], masked, ml);
    pos += (int)ml;
    resp[pos++] = '}';
    resp[pos] = '\0';
    return pos;
}

static int h_config_stage(const mj_doc *doc, const mj_value *p, char *resp,
                          size_t cap)
{
    const mj_value *bv = mj_get(doc, p, "blob");
    if (bv == NULL || bv->type != MJ_STRING) {
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"param\"}");
    }
    size_t body_len = mj_str_len(doc, bv);
    const char *body = mj_str_ptr(doc, bv);
    fw_config_t cfg;
    fw_cfg_err_t ue = wrap_and_unpack(body, body_len, &cfg);
    if (ue != CFG_OK) {
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"cfg_%s\"}",
                        fw_config_err_name(ue));
    }
    fw_cfg_err_t ve = fw_config_validate(&cfg, CONFIG_FW_BOARD_ID,
                                         layout_detect_name());
    if (ve != CFG_OK) {
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"cfg_%s\"}",
                        fw_config_err_name(ve));
    }
    if (cfg.ota_present && cfg.ota.trust_ca_pem[0] != '\0' &&
        !ca_pem_parses(cfg.ota.trust_ca_pem)) {
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"cfg_%s\"}",
                        fw_config_err_name(CFG_ERR_OTA_CA));
    }
    fw_cfg_err_t se = config_store_stage(&cfg);
    if (se != CFG_OK) {
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"cfg_%s\"}",
                        fw_config_err_name(se));
    }
    uint32_t srev = 0;
    config_store_staged(&srev);
    maint_rpc_eventf("i", "config staged rev=%u", (unsigned)cfg.revision);
    return snprintf(resp, cap, "{\"ok\":1,\"rev\":%u,\"reboot_required\":1}",
                    (unsigned)cfg.revision);
}

static int h_config_commit(char *resp, size_t cap)
{
    uint32_t srev = 0;
    if (!config_store_staged(&srev)) {
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"no_stage\"}");
    }
    fw_cfg_err_t ce = config_store_commit();
    if (ce != CFG_OK) {
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"cfg_%s\"}",
                        fw_config_err_name(ce));
    }
    maint_rpc_eventf("w", "config committed rev=%u (reboot to apply)",
                     (unsigned)srev);
    return snprintf(resp, cap, "{\"ok\":1,\"rev\":%u,\"reboot_required\":1}",
                    (unsigned)srev);
}

static int h_time_set(const mj_doc *doc, const mj_value *p, char *resp,
                      size_t cap)
{
    const mj_value *ms = mj_get(doc, p, "epoch_ms");
    const mj_value *sv = mj_get(doc, p, "epoch_s");
    long long v = -1;
    bool is_ms = false;
    if (ms != NULL && mj_int(doc, ms, &v)) {
        is_ms = true;
    } else if (sv != NULL && mj_int(doc, sv, &v)) {
        is_ms = false;
    } else {
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"param\"}");
    }
    if (v < 1700000000LL * (is_ms ? 1000 : 1) ||
        v > 4102444800LL * (is_ms ? 1000 : 1)) {
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"range\"}");
    }
    struct timeval tv;
    tv.tv_sec = (time_t)(is_ms ? v / 1000 : v);
    tv.tv_usec = 0;
    if (settimeofday(&tv, NULL) != 0) {
        return snprintf(resp, cap, "{\"ok\":0,\"e\":\"internal\"}");
    }
    s_time_set_maint = true;
    maint_rpc_eventf("i", "time set via maintenance");
    return snprintf(resp, cap, "{\"ok\":1}");
}

static int h_ota_status(char *resp, size_t cap)
{
    ota_attempt_rec_t att;
    ota_state_get_attempt(&att);
    return snprintf(resp, cap,
                    "{\"ok\":1,\"attempt\":%s,\"stage\":\"%s\",\"blk\":%d,"
                    "\"reports\":%d,\"worker_busy\":%s,\"checking\":%s}",
                    att.attempt_id[0] != '\0' ? "true" : "false",
                    ota_state_stage_name((ota_stage_t)att.stage),
                    ota_state_blocklist_count(),
                    ota_state_report_count(),
                    ota_worker_busy() ? "true" : "false",
                    ota_worker_check_requested() ? "true" : "false");
}

static int h_ota_check(char *resp, size_t cap)
{
    ota_worker_request_check();
    return snprintf(resp, cap, "{\"ok\":1}");
}

static int h_ota_retry(char *resp, size_t cap)
{
    ota_state_retry_clear();
    ota_worker_request_check();
    maint_rpc_eventf("w", "blocklist cleared by explicit retry");
    return snprintf(resp, cap, "{\"ok\":1}");
}

/* reboot handled inline (respond first, restart after TX flush) */

/* ---------------- dispatcher ---------------- */

static void handle_frame(const uint8_t *payload, size_t plen)
{
    static mj_doc doc; /* arena, RPC task only */
    char resp[512];
    char id[ID_MAX + 1] = "";

    mj_err_t je = mj_parse(&doc, (const char *)payload, plen);
    if (je != MJ_OK) {
        int n = snprintf(resp, sizeof(resp), "{\"ok\":0,\"e\":\"json\",\"d\":\"%s\"}",
                         mj_err_name(je));
        tx_frame(RPC_FLAG_RESPONSE | RPC_FLAG_ERROR, (const uint8_t *)resp,
                 (size_t)n);
        return;
    }
    const mj_value *root = mj_root(&doc);
    const mj_value *opv = mj_get(&doc, root, "op");
    char op[24];
    if (opv == NULL || opv->type != MJ_STRING ||
        mj_str_len(&doc, opv) >= sizeof(op)) {
        tx_frame(RPC_FLAG_RESPONSE | RPC_FLAG_ERROR,
                 (const uint8_t *)"{\"ok\":0,\"e\":\"param\"}", 22);
        return;
    }
    mj_str(&doc, opv, op, sizeof(op));
    const mj_value *idv = mj_get(&doc, root, "id");
    if (idv != NULL && idv->type == MJ_STRING) {
        mj_str(&doc, idv, id, sizeof(id)); /* truncates safely */
    }
    const mj_value *p = mj_get(&doc, root, "p");
    if (p == NULL || p->type != MJ_OBJECT) {
        p = NULL;
    }

    /* session idle expiry */
    if (maint_session_authorized()) {
        uint64_t idle = now_ms() - maint_session_last_activity_ms();
        if (idle > MAINT_SESSION_IDLE_MS) {
            maint_session_invalidate("idle_timeout");
        }
    }

    /* mutating ops: replay cache first (idempotency per request id+hash) */
    uint8_t cached[REPLAY_RESP_MAX];
    size_t clen = 0;
    uint8_t cflags = 0;
    bool mutating = op_is_mutating(op);
    if (mutating && replay_lookup(id, payload, plen, cached, &clen, &cflags)) {
        tx_frame(cflags, cached, clen);
        return;
    }

    /* auth policy */
    bool open_op = strcmp(op, "hello") == 0 || strcmp(op, "auth") == 0 ||
                   strcmp(op, "provision.key") == 0;
    if (!open_op && !maint_session_authorized()) {
        int n = snprintf(resp, sizeof(resp), "{\"ok\":0,\"e\":\"unauthorized\"}");
        tx_frame(RPC_FLAG_RESPONSE | RPC_FLAG_ERROR, (const uint8_t *)resp,
                 (size_t)n);
        return;
    }

    int n = -1;
    uint8_t err = 0;
    if (strcmp(op, "hello") == 0) {
        n = h_hello(resp, sizeof(resp));
    } else if (strcmp(op, "auth") == 0) {
        n = h_auth(&doc, p, resp, sizeof(resp));
    } else if (strcmp(op, "provision.key") == 0) {
        n = h_provision_key(&doc, p, resp, sizeof(resp));
    } else if (strcmp(op, "status.get") == 0) {
        n = h_status(resp, sizeof(resp));
    } else if (strcmp(op, "config.get") == 0) {
        n = h_config_get(resp, sizeof(resp));
    } else if (strcmp(op, "config.stage") == 0) {
        n = h_config_stage(&doc, p, resp, sizeof(resp));
    } else if (strcmp(op, "config.commit") == 0) {
        n = h_config_commit(resp, sizeof(resp));
    } else if (strcmp(op, "time.set") == 0) {
        n = h_time_set(&doc, p, resp, sizeof(resp));
    } else if (strcmp(op, "ota.status") == 0) {
        n = h_ota_status(resp, sizeof(resp));
    } else if (strcmp(op, "ota.check") == 0) {
        n = h_ota_check(resp, sizeof(resp));
    } else if (strcmp(op, "ota.retry") == 0) {
        n = h_ota_retry(resp, sizeof(resp));
    } else if (strcmp(op, "reboot") == 0) {
        n = snprintf(resp, sizeof(resp), "{\"ok\":1}");
    } else {
        n = snprintf(resp, sizeof(resp), "{\"ok\":0,\"e\":\"unknown_op\"}");
    }
    err = strncmp(resp, "{\"ok\":0", 7) == 0 ? 1 : 0;

    if (n < 0 || (size_t)n >= sizeof(resp)) {
        n = snprintf(resp, sizeof(resp), "{\"ok\":0,\"e\":\"internal\"}");
        err = 1;
    }

    uint8_t fl = RPC_FLAG_RESPONSE | (err ? RPC_FLAG_ERROR : 0);
    if (mutating) {
        /* only cache success for reboot (avoid double-execution confusion);
         * all mutating ops cache their reply per design 15.2 */
        replay_store(id, payload, plen, (const uint8_t *)resp, (size_t)n, fl);
    }
    tx_frame(fl, (const uint8_t *)resp, (size_t)n);

    if (strcmp(op, "reboot") == 0 && !err) {
        maint_rpc_eventf("w", "reboot requested via maintenance");
        usb_serial_jtag_wait_tx_done(pdMS_TO_TICKS(TX_TIMEOUT_MS));
        vTaskDelay(pdMS_TO_TICKS(100));
        esp_restart();
    }
    if (!err && maint_session_authorized() && strcmp(op, "auth") != 0) {
        maint_session_touch();
    }
}

static int on_frame_cb(void *ud, uint8_t flags, const uint8_t *payload,
                       size_t len)
{
    (void)ud;
    if ((flags & RPC_FLAG_MASK) != 0) {
        return 0; /* only accept client requests; never answer our own frames */
    }
    handle_frame(payload, len);
    return 0;
}

/* ---------------- task ---------------- */

static void rpc_task(void *arg)
{
    (void)arg;
    usb_serial_jtag_driver_config_t cfg = {
        .tx_buffer_size = 2048,
        .rx_buffer_size = 2048,
    };
    esp_err_t err = usb_serial_jtag_driver_install(&cfg);
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
        ESP_LOGE(TAG, "usj driver install failed %d", err);
        vTaskDelete(NULL);
        return;
    }
    ESP_LOGI(TAG, "maintenance RPC ready (USB Serial/JTAG)");
    maint_rpc_eventf("i", "rpc ready");

    uint8_t rbuf[RPC_RX_BUF];
    int disconnect_misses = 0;
    for (;;) {
        s_last_loop_ms = esp_timer_get_time() / 1000;
        int n = usb_serial_jtag_read_bytes(rbuf, sizeof(rbuf),
                                           pdMS_TO_TICKS(50));
        if (n > 0) {
            rpc_decoder_feed(&s_dec, rbuf, (size_t)n, &on_frame_cb, NULL);
        }
        /* USB disconnect: 3 consecutive misses ~150ms */
        if (!usb_serial_jtag_is_connected()) {
            if (++disconnect_misses >= 3) {
                if (maint_session_authorized()) {
                    maint_session_invalidate("usb_disconnect");
                }
                disconnect_misses = 3; /* clamp */
                rpc_decoder_reset(&s_dec);
            }
        } else {
            disconnect_misses = 0;
        }
        vTaskDelay(pdMS_TO_TICKS(10));
    }
}

/* ---------------- public ---------------- */

esp_err_t maint_rpc_start(void)
{
    if (s_started) {
        return ESP_ERR_INVALID_STATE;
    }
    s_started = true;
    rpc_decoder_reset(&s_dec);
    memset(s_replay, 0, sizeof(s_replay));
    s_replay_n = 0;
    s_ev_head = 0;
    s_ev_count = 0;
    s_ev_seq = 0;
    if (xTaskCreate(&rpc_task, "maint_rpc", RPC_TASK_STACK, NULL,
                    tskIDLE_PRIORITY + 3, &s_task) != pdPASS) {
        return ESP_ERR_NO_MEM;
    }
    return ESP_OK;
}

bool maint_rpc_alive(void)
{
    int64_t age = esp_timer_get_time() / 1000 - s_last_loop_ms;
    return s_last_loop_ms != 0 && age >= 0 && age < 3000;
}

bool maint_rpc_stacks_ok(uint32_t floor_words)
{
    if (s_task == NULL) {
        return false;
    }
    UBaseType_t hwm = uxTaskGetStackHighWaterMark(s_task);
    return (uint32_t)hwm >= floor_words;
}

bool maint_rpc_time_set(void)
{
    return s_time_set_maint;
}
