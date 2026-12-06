/*
 * ota_worker - application OTA state machine (design §16.4).
 *
 * Cycle (WiFi + OTA config present only):
 *   1. drain persisted report queue (outcomes survive outages)
 *   2. GET manifest (identity + token; interval + jitter throttle)
 *   3. validate manifest against THIS device (chip/board/layout/schema/
 *      bootstrap/slot size/same-origin URL/newer/blocklist)
 *   4. stream download into the inactive slot (esp_ota_begin/write/end),
 *      full-file SHA256 + length
 *   5. verify digest/size/app descriptor (version + project name)
 *   6. persist SWITCHED, set_boot_partition, queue pending_verify, reboot
 * Deterministic failures durably block release_id+sha256 until explicit
 * ota.retry; network failures are silent retries.
 *
 * Report JSON matches packages/contracts OtaReport exactly.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "ota_worker.h"
#include "layout_detect.h"

#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "crc32.h"
#include "esp_app_desc.h"
#include "esp_err.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_ota_ops.h"
#include "esp_partition.h"
#include "esp_random.h"
#include "esp_task_wdt.h"
#include "esp_timer.h"
#include "fw_config.h"
#include "esp_log.h"
#include "maint_auth.h"
#include "maint_rpc.h"
#include "manifest.h"
#include "net_link.h"
#include "ota_state.h"
#include "psa/crypto.h"
#include "sdkconfig.h"

static const char *TAG = "ota_worker";

#define OTA_TASK_STACK   8192
#define DL_CHUNK         4096
#define HTTP_TIMEOUT_MS  10000
#define HTTP_DL_TIMEOUT_MS 15000
#define JITTER_MAX_MS    2000
#define MANIFEST_BUF_MAX 4096

typedef enum {
    DL_OK = 0,
    DL_FAIL_NETWORK,       /* transport-level; plain retry, no blocklist */
    DL_FAIL_DETERMINISTIC, /* content/flash/descriptor; blocklist + failed */
} dl_result_t;

typedef struct {
    TaskHandle_t task;
    volatile bool busy;
    volatile bool check_req;
    const fw_config_t *cfg;
    char device_id[CFG_GATEWAY_ID_MAX + 1];
    char layout[CFG_LAYOUT_MAX + 1];
    char cur_attempt_id[OTA_ATTEMPT_ID_MAX];
} worker_t;

static worker_t s_w;

static uint64_t now_ms(void)
{
    return (uint64_t)(esp_timer_get_time() / 1000);
}

bool ota_worker_busy(void)
{
    return s_w.busy;
}

bool ota_worker_check_requested(void)
{
    return s_w.check_req;
}

bool ota_worker_stacks_ok(uint32_t floor_words)
{
    if (s_w.task == NULL) {
        return false;
    }
    return (uint32_t)uxTaskGetStackHighWaterMark(s_w.task) >= floor_words;
}

void ota_worker_request_check(void)
{
    s_w.check_req = true;
}

/* ---------------- report building ---------------- */

/* Append src escaped into *pos..cap (quotes/backslashes/control chars). */
static int json_append_escaped(char *out, size_t cap, size_t *pos,
                               const char *src)
{
    for (const char *p = src != NULL ? src : ""; *p != '\0'; p++) {
        char c = *p;
        const char *rep = NULL;
        char buf[8];
        if (c == '"') {
            rep = "\\\"";
        } else if (c == '\\') {
            rep = "\\\\";
        } else if (c == '\n') {
            rep = "\\n";
        } else if (c == '\r') {
            rep = "\\r";
        } else if (c == '\t') {
            rep = "\\t";
        } else if ((unsigned char)c < 0x20) {
            snprintf(buf, sizeof(buf), "\\u%04x", (unsigned char)c);
            rep = buf;
        }
        size_t add = rep != NULL ? strlen(rep) : 1;
        if (*pos + add + 1 >= cap) {
            return -1;
        }
        if (rep != NULL) {
            memcpy(&out[*pos], rep, add);
        } else {
            out[(*pos)++] = c;
            continue;
        }
        *pos += add;
    }
    return 0;
}

/* json_kv: ,"key":"<escaped>" */
static int json_kv_escaped(char *out, size_t cap, size_t *pos, const char *key,
                           const char *val)
{
    int n = snprintf(&out[*pos], cap - *pos, ",\"%s\":\"", key);
    if (n < 0 || (size_t)n >= cap - *pos) {
        return -1;
    }
    *pos += (size_t)n;
    if (json_append_escaped(out, cap, pos, val) != 0) {
        return -1;
    }
    if (*pos + 2 >= cap) {
        return -1;
    }
    out[(*pos)++] = '"';
    return 0;
}

/* json_kv_raw: ,"key":<raw> (raw is trusted constant like null / "ota_0") */
static int json_kv_raw(char *out, size_t cap, size_t *pos, const char *key,
                       const char *raw)
{
    int n = snprintf(&out[*pos], cap - *pos, ",\"%s\":%s", key, raw);
    if (n < 0 || (size_t)n >= cap - *pos) {
        return -1;
    }
    *pos += (size_t)n;
    return 0;
}

static bool time_trusted_any(void)
{
    return net_link_time_trusted() || maint_rpc_time_set();
}

esp_err_t ota_worker_queue_report(const char *attempt_id, const char *release_id,
                                  const char *version, const char *status,
                                  const char *running_slot,
                                  const char *target_slot,
                                  const char *old_version, const char *code,
                                  const char *detail)
{
    char json[OTA_REPORT_MAX];
    size_t pos = 0;
    json[0] = '\0';
    char tsbuf[24];
    if (time_trusted_any()) {
        snprintf(tsbuf, sizeof(tsbuf), "%" PRIu64, now_ms());
    } else {
        snprintf(tsbuf, sizeof(tsbuf), "null");
    }

    int rc = 0;
    rc |= json_kv_escaped(json, sizeof(json), &pos, "attempt_id", attempt_id);
    rc |= json_kv_escaped(json, sizeof(json), &pos, "device_id", s_w.device_id);
    rc |= json_kv_escaped(json, sizeof(json), &pos, "release_id", release_id);
    rc |= json_kv_raw(json, sizeof(json), &pos, "artifact_type",
                      "\"application\"");
    rc |= json_kv_escaped(json, sizeof(json), &pos, "version", version);
    rc |= json_kv_escaped(json, sizeof(json), &pos, "status", status);
    rc |= json_kv_escaped(json, sizeof(json), &pos, "running_slot",
                          running_slot);
    rc |= json_kv_escaped(json, sizeof(json), &pos, "target_slot", target_slot);
    if (old_version != NULL) {
        rc |= json_kv_escaped(json, sizeof(json), &pos, "old_version",
                              old_version);
    } else {
        rc |= json_kv_raw(json, sizeof(json), &pos, "old_version", "null");
    }
    rc |= json_kv_escaped(json, sizeof(json), &pos, "boot_id", maint_boot_id());
    rc |= json_kv_raw(json, sizeof(json), &pos, "timestamp_ms", tsbuf);
    if (code != NULL) {
        rc |= json_kv_escaped(json, sizeof(json), &pos, "code", code);
    } else {
        rc |= json_kv_raw(json, sizeof(json), &pos, "code", "null");
    }
    if (detail != NULL) {
        rc |= json_kv_escaped(json, sizeof(json), &pos, "detail", detail);
    } else {
        rc |= json_kv_raw(json, sizeof(json), &pos, "detail", "null");
    }
    rc |= snprintf(&json[pos], sizeof(json) - pos, "}");
    if (rc < 0 || pos + 1 >= sizeof(json)) {
        return ESP_ERR_NO_MEM;
    }
    /* Each kv helper emits a leading comma, so json[] currently starts with
     * one. Overwrite it with '{' in place: the previous two-buffer prepend
     * copied that comma verbatim and queued {,"attempt_id"...} - invalid
     * JSON that every consumer rejects (fixed for T2-R2 #1). */
    json[0] = '{';
    return ota_state_report_enqueue(json, pos + 1);
}

/* ---------------- HTTP helpers ---------------- */

static bool http_status_ok(int s)
{
    return s >= 200 && s < 300;
}

static esp_http_client_handle_t http_to(const char *path_suffix)
{
    char url[CFG_BASE_URL_MAX + 320];
    int n = snprintf(url, sizeof(url), "%s%s", s_w.cfg->ota.base_url,
                     path_suffix);
    if (n < 0 || (size_t)n >= sizeof(url)) {
        return NULL;
    }
    /* 信任 CA 为空时拒绝建立 OTA 通道：esp-tls 在 cert_pem 为 NULL 时
     * 不做服务器证书校验，配置校验（fw_config）虽已要求 https + CA，
     * 这里仍按 fail-closed 处理，避免任何路径绕过校验后明文降级。 */
    if (s_w.cfg->ota.trust_ca_pem[0] == '\0') {
        return NULL;
    }
    esp_http_client_config_t hc = {
        .url = url,
        .cert_pem = s_w.cfg->ota.trust_ca_pem,
        .timeout_ms = HTTP_TIMEOUT_MS,
        .buffer_size = 2048,
        /* 3xx 一律视为失败：自动跟随重定向会把 X-Device-Token
         * 头一并带到跳转目标，造成设备凭据外泄。 */
        .disable_auto_redirect = true,
    };
    esp_http_client_handle_t cli = esp_http_client_init(&hc);
    if (cli != NULL) {
        esp_http_client_set_header(cli, "X-Device-Token",
                                   s_w.cfg->ota.device_token);
    }
    return cli;
}

int ota_worker_drain_reports(void)
{
    if (s_w.cfg == NULL || !s_w.cfg->ota_present || !net_link_wifi_got_ip()) {
        return -1;
    }
    int sent = 0;
    char payload[OTA_REPORT_MAX + 1];
    for (int i = 0; i < OTA_REPORT_CAP; i++) {
        size_t plen = 0;
        if (!ota_state_report_peek(payload, sizeof(payload) - 1, &plen)) {
            break;
        }
        payload[plen] = '\0';
        esp_http_client_handle_t cli = http_to("/device/v1/ota/reports");
        if (cli == NULL) {
            return -1;
        }
        esp_http_client_set_header(cli, "Content-Type", "application/json");
        esp_http_client_set_method(cli, HTTP_METHOD_POST);
        esp_http_client_set_post_field(cli, payload, (int)plen);
        esp_err_t err = esp_http_client_perform(cli);
        int status = esp_http_client_get_status_code(cli);
        esp_http_client_cleanup(cli);
        esp_task_wdt_reset();
        if (err == ESP_OK && http_status_ok(status)) {
            ota_state_report_pop();
            sent++;
            ESP_LOGI(TAG, "report sent (%d left)", ota_state_report_count());
            continue;
        }
        ESP_LOGW(TAG, "report post failed err=%d status=%d (kept)", err,
                 status);
        break; /* offline: retry next cycle */
    }
    return sent;
}

/* ---------------- manifest fetch ---------------- */

/* status_out: HTTP code, 0 when transport failed (network error signal).
 * Returns MANIFEST_OK with len 0 for 204 (no update). */
static manifest_err_t fetch_manifest(char *buf, size_t cap, size_t *len_out,
                                     int *status_out)
{
    char q[320];
    snprintf(q, sizeof(q),
             "/device/v1/ota/manifest?device_id=%s&artifact_type=application"
             "&current=%s&chip=esp32c3&board_id=%s&partition_layout=%s",
             s_w.device_id, esp_app_get_description()->version,
             CONFIG_FW_BOARD_ID, s_w.layout);
    esp_http_client_handle_t cli = http_to(q);
    if (cli == NULL) {
        *status_out = 0;
        return MANIFEST_ERR_FIELD;
    }
    esp_task_wdt_reset();
    esp_err_t err = esp_http_client_open(cli, -1);
    if (err != ESP_OK) {
        esp_http_client_cleanup(cli);
        *status_out = 0;
        return MANIFEST_ERR_JSON;
    }
    esp_http_client_fetch_headers(cli);
    int status = esp_http_client_get_status_code(cli);
    *status_out = status;
    if (status == 204) {
        esp_http_client_close(cli);
        esp_http_client_cleanup(cli);
        *len_out = 0;
        return MANIFEST_OK;
    }
    if (!http_status_ok(status)) {
        esp_http_client_close(cli);
        esp_http_client_cleanup(cli);
        return MANIFEST_ERR_JSON;
    }
    int read_len = 0;
    bool net_err = false;
    while (read_len < (int)cap - 1) {
        esp_task_wdt_reset();
        int r = esp_http_client_read(cli, &buf[read_len],
                                     (int)cap - 1 - read_len);
        if (r < 0) {
            net_err = true;
            break;
        }
        if (r == 0) {
            break; /* EOF */
        }
        read_len += r;
    }
    buf[read_len] = '\0';
    esp_http_client_close(cli);
    esp_http_client_cleanup(cli);
    if (net_err || read_len == 0) {
        return MANIFEST_ERR_JSON;
    }
    *len_out = (size_t)read_len;
    return MANIFEST_OK;
}

/* ---------------- download ---------------- */

static dl_result_t dl_run(const ota_manifest_t *m,
                          const esp_partition_t *target, char *err_code,
                          size_t err_cap)
{
    char url_path[MANIFEST_URL_MAX];
    snprintf(url_path, sizeof(url_path), "%s", m->files[0].url);

    esp_http_client_handle_t cli = http_to(url_path);
    if (cli == NULL) {
        snprintf(err_code, err_cap, "URL_BUILD");
        return DL_FAIL_DETERMINISTIC;
    }
    /* file URL carries its own longer timeout */
    esp_http_client_set_timeout_ms(cli, HTTP_DL_TIMEOUT_MS);
    esp_task_wdt_reset();
    esp_err_t err = esp_http_client_open(cli, -1);
    if (err != ESP_OK) {
        esp_http_client_cleanup(cli);
        snprintf(err_code, err_cap, "HTTP_CONNECT");
        return DL_FAIL_NETWORK;
    }
    esp_http_client_fetch_headers(cli);
    int status = esp_http_client_get_status_code(cli);
    if (status != 200) {
        esp_http_client_close(cli);
        esp_http_client_cleanup(cli);
        snprintf(err_code, err_cap, "HTTP_STATUS_%d", status);
        return (status >= 400 && status < 500 && status != 429)
                   ? DL_FAIL_DETERMINISTIC
                   : DL_FAIL_NETWORK;
    }

    esp_ota_handle_t handle = 0;
    err = esp_ota_begin(target, OTA_SIZE_UNKNOWN, &handle);
    if (err != ESP_OK) {
        esp_http_client_close(cli);
        esp_http_client_cleanup(cli);
        snprintf(err_code, err_cap, "OTA_BEGIN_%d", (int)err);
        return DL_FAIL_DETERMINISTIC; /* flash-space/state: deterministic */
    }

    psa_hash_operation_t sha = PSA_HASH_OPERATION_INIT;
    uint32_t total = 0;
    bool overflow = false;
    bool net_err = false;
    bool hash_err = false;
    if (psa_hash_setup(&sha, PSA_ALG_SHA_256) != PSA_SUCCESS) {
        esp_ota_abort(handle);
        esp_http_client_close(cli);
        esp_http_client_cleanup(cli);
        snprintf(err_code, err_cap, "SHA_INIT");
        return DL_FAIL_DETERMINISTIC;
    }

    uint8_t *chunk = heap_caps_malloc(DL_CHUNK, MALLOC_CAP_8BIT);
    if (chunk == NULL) {
        esp_ota_abort(handle);
        esp_http_client_close(cli);
        esp_http_client_cleanup(cli);
        snprintf(err_code, err_cap, "NO_MEM");
        return DL_FAIL_DETERMINISTIC;
    }

    int r;
    while ((r = esp_http_client_read(cli, (char *)chunk, DL_CHUNK)) > 0) {
        esp_task_wdt_reset(); /* keep TWDT fed during long writes */
        if (total + (uint32_t)r > m->files[0].size ||
            total + (uint32_t)r > target->size) {
            overflow = true;
            snprintf(err_code, err_cap, "SIZE_OVERFLOW");
            break;
        }
        esp_err_t werr = esp_ota_write(handle, chunk, (size_t)r);
        if (werr != ESP_OK) {
            snprintf(err_code, err_cap, "OTA_WRITE_%d", (int)werr);
            break;
        }
        if (psa_hash_update(&sha, chunk, (size_t)r) != PSA_SUCCESS) {
            snprintf(err_code, err_cap, "SHA_UPDATE");
            hash_err = true; /* keeps SHA_UPDATE distinct from size mismatch */
            break;
        }
        total += (uint32_t)r;
    }
    if (r < 0) {
        net_err = true;
    }
    bool size_ok = (total == m->files[0].size);
    free(chunk);
    esp_http_client_close(cli);
    esp_http_client_cleanup(cli);

    uint8_t digest[32];
    char sha_hex[65] = {0};
    size_t digest_len = 0;
    if (psa_hash_finish(&sha, digest, sizeof(digest), &digest_len)
            == PSA_SUCCESS &&
        digest_len == sizeof(digest)) {
        for (int i = 0; i < 32; i++) {
            snprintf(&sha_hex[i * 2], 3, "%02x", digest[i]);
        }
    } else {
        sha_hex[0] = '\0';
    }
    psa_hash_abort(&sha); /* no-op after a successful finish */

    if (net_err) {
        esp_ota_abort(handle);
        snprintf(err_code, err_cap, "NETWORK");
        return DL_FAIL_NETWORK;
    }
    if (hash_err) {
        esp_ota_abort(handle);
        /* err_code still carries SHA_UPDATE: report the hash failure, not
         * the size mismatch that necessarily follows it */
        return DL_FAIL_DETERMINISTIC;
    }
    if (overflow || !size_ok) {
        esp_ota_abort(handle);
        snprintf(err_code, err_cap, "SIZE_MISMATCH_%u", (unsigned)total);
        return DL_FAIL_DETERMINISTIC;
    }
    if (!manifest_sha_equal(sha_hex, m->files[0].sha256)) {
        esp_ota_abort(handle);
        snprintf(err_code, err_cap, "SHA_MISMATCH");
        return DL_FAIL_DETERMINISTIC;
    }
    esp_task_wdt_reset();
    esp_err_t end_err = esp_ota_end(handle);
    if (end_err != ESP_OK) {
        snprintf(err_code, err_cap, "OTA_END_%d", (int)end_err);
        return DL_FAIL_DETERMINISTIC;
    }

    /* app descriptor cross-check before allowing the boot switch */
    esp_app_desc_t desc;
    esp_err_t derr = esp_ota_get_partition_description(target, &desc);
    if (derr != ESP_OK) {
        snprintf(err_code, err_cap, "DESC_READ");
        return DL_FAIL_DETERMINISTIC;
    }
    if (strcmp(desc.version, m->version) != 0) {
        snprintf(err_code, err_cap, "DESC_VERSION");
        return DL_FAIL_DETERMINISTIC;
    }
    if (strcmp(desc.project_name,
               esp_app_get_description()->project_name) != 0) {
        snprintf(err_code, err_cap, "DESC_PROJECT");
        return DL_FAIL_DETERMINISTIC;
    }
    return DL_OK;
}

/* ---------------- cycle ---------------- */

static void run_check_cycle(void)
{
    static char mbuf[MANIFEST_BUF_MAX]; /* worker task only */
    size_t mlen = 0;
    int status = 0;
    manifest_err_t fe = fetch_manifest(mbuf, sizeof(mbuf), &mlen, &status);
    if (status == 0) {
        ESP_LOGW(TAG, "manifest transport failure");
        return;
    }
    if (fe == MANIFEST_OK && mlen == 0) {
        ESP_LOGI(TAG, "no update available (204)");
        return;
    }
    if (fe != MANIFEST_OK) {
        ESP_LOGW(TAG, "manifest fetch status=%d err=%s", status,
                 manifest_err_name(fe));
        return;
    }

    static mj_doc doc; /* 6.6KB arena, worker task only */
    static ota_manifest_t m;
    manifest_err_t pe = manifest_parse(mbuf, mlen, &doc, &m);
    if (pe != MANIFEST_OK) {
        ESP_LOGW(TAG, "manifest parse failed: %s", manifest_err_name(pe));
        return;
    }

    const esp_partition_t *running = esp_ota_get_running_partition();
    const esp_partition_t *target = esp_ota_get_next_update_partition(NULL);
    if (target == NULL) {
        ESP_LOGE(TAG, "no inactive slot available");
        return;
    }

    manifest_device_info_t dev = {
        .chip = "esp32c3",
        .board_id = CONFIG_FW_BOARD_ID,
        .partition_layout = s_w.layout,
        .running_version = esp_app_get_description()->version,
        .bootstrap_version = CONFIG_FW_BOOTSTRAP_VERSION,
        .config_schema = CFG_SCHEMA_VERSION,
        .slot_size = target->size,
    };
    manifest_err_t ve = manifest_validate(&m, &dev);
    if (ve != MANIFEST_OK) {
        ESP_LOGW(TAG, "manifest rejected: %s", manifest_err_name(ve));
        return;
    }
    if (!manifest_is_newer(&m, dev.running_version)) {
        ESP_LOGI(TAG, "manifest %s not newer than running %s", m.version,
                 dev.running_version);
        return;
    }
    if (ota_state_blocklist_hit(m.release_id, m.files[0].sha256)) {
        ESP_LOGW(TAG, "release %.48s blocked (needs explicit ota.retry)",
                 m.release_id);
        return;
    }

    /* attempt-record labels are compact (OTA_LABEL_MAX); an over-long
     * partition label would silently truncate rollback bookkeeping, so
     * reject it instead of recording a corrupted attempt */
    if (strlen(running->label) >= OTA_LABEL_MAX ||
        strlen(target->label) >= OTA_LABEL_MAX) {
        ESP_LOGE(TAG, "partition label too long for attempt record");
        return;
    }
    char old_label[OTA_LABEL_MAX];
    memcpy(old_label, running->label, strlen(running->label) + 1);
    esp_err_t ae = ota_state_begin_attempt(
        maint_boot_id(), (unsigned)fw_seq_next(), m.release_id, m.version,
        m.files[0].sha256, target->label, old_label,
        esp_app_get_description()->version, (uint64_t)time(NULL));
    if (ae != ESP_OK) {
        ESP_LOGE(TAG, "attempt persist failed %d - attempt aborted", ae);
        return;
    }
    ota_attempt_rec_t att;
    ota_state_get_attempt(&att);
    strlcpy(s_w.cur_attempt_id, att.attempt_id, sizeof(s_w.cur_attempt_id));

    s_w.busy = true;
    ota_worker_queue_report(s_w.cur_attempt_id, m.release_id, m.version,
                            "downloading", running->label, target->label,
                            esp_app_get_description()->version, NULL, NULL);
    ota_state_set_stage(OTA_STAGE_DOWNLOADING);
    ota_worker_drain_reports();

    char err_code[48] = "";
    dl_result_t r = dl_run(&m, target, err_code, sizeof(err_code));
    if (r == DL_OK) {
        ota_state_set_stage(OTA_STAGE_WRITTEN);
        /* durable SWITCHED record BEFORE the boot switch (design 16.4) */
        ota_state_set_stage(OTA_STAGE_SWITCHED);
        esp_err_t se = esp_ota_set_boot_partition(target);
        if (se != ESP_OK) {
            ESP_LOGE(TAG, "set_boot_partition failed %d", se);
            ota_worker_queue_report(s_w.cur_attempt_id, m.release_id,
                                    m.version, "failed", running->label,
                                    target->label,
                                    esp_app_get_description()->version,
                                    "SET_BOOT_FAILED", esp_err_to_name(se));
            ota_state_mark_failed_reported();
            ota_state_clear_attempt();
            s_w.busy = false;
            return;
        }
        ota_worker_queue_report(s_w.cur_attempt_id, m.release_id, m.version,
                                "pending_verify", running->label,
                                target->label,
                                esp_app_get_description()->version, NULL,
                                NULL);
        ota_worker_drain_reports();
        maint_rpc_eventf("w", "ota switched to %s v%s, rebooting",
                         target->label, m.version);
        ESP_LOGW(TAG, "switched to %s v%s, rebooting", target->label,
                 m.version);
        vTaskDelay(pdMS_TO_TICKS(500));
        esp_restart();
    } else if (r == DL_FAIL_DETERMINISTIC) {
        ESP_LOGE(TAG, "deterministic failure: %s (release blocked)", err_code);
        ota_state_set_stage(OTA_STAGE_FAILED);
        ota_state_blocklist_add(m.release_id, m.files[0].sha256);
        ota_worker_queue_report(s_w.cur_attempt_id, m.release_id, m.version,
                                "failed", running->label, target->label,
                                esp_app_get_description()->version, err_code,
                                "deterministic failure; blocked until retry");
        ota_state_mark_failed_reported();
        ota_state_clear_attempt();
        ota_worker_drain_reports();
        s_w.busy = false;
        return;
    } else {
        ESP_LOGW(TAG, "network failure: %s (will retry)", err_code);
        ota_state_clear_attempt();
        s_w.busy = false;
        return;
    }
}

static void ota_task(void *arg)
{
    (void)arg;
    esp_task_wdt_add(NULL);

    uint32_t jitter = (uint32_t)(esp_random() % JITTER_MAX_MS);
    uint64_t next_check = now_ms() + jitter;

    for (;;) {
        esp_task_wdt_reset();
        if (s_w.check_req) {
            s_w.check_req = false;
            next_check = now_ms();
        }
        if (now_ms() >= next_check && s_w.cfg != NULL && s_w.cfg->ota_present &&
            net_link_wifi_got_ip()) {
            ota_worker_drain_reports();
            run_check_cycle();
            uint32_t iv = s_w.cfg->ota.check_interval_ms;
            if (iv < 1000) {
                iv = 1000;
            }
            if (iv > 60000) {
                iv = 60000;
            }
            uint32_t j2 = (uint32_t)(esp_random() % JITTER_MAX_MS);
            next_check = now_ms() + iv + j2;
        }
        vTaskDelay(pdMS_TO_TICKS(250));
    }
}

esp_err_t ota_worker_start(const fw_config_t *cfg)
{
    if (s_w.task != NULL) {
        return ESP_ERR_INVALID_STATE;
    }
    memset(&s_w, 0, sizeof(s_w));
    s_w.cfg = cfg;
    if (cfg != NULL) {
        strlcpy(s_w.device_id, cfg->gateway_id, sizeof(s_w.device_id));
    }
    /* layout identity is a property of the RUNNING partition table
     * (runtime detection); a config blob may not claim a different one.
     * Unknown table -> "unknown": manifest validation rejects all updates. */
    const char *det = layout_detect_name();
    strlcpy(s_w.layout, det != NULL ? det : "unknown", sizeof(s_w.layout));
    if (xTaskCreate(&ota_task, "ota_worker", OTA_TASK_STACK, NULL,
                    tskIDLE_PRIORITY + 2, &s_w.task) != pdPASS) {
        return ESP_ERR_NO_MEM;
    }
    return ESP_OK;
}
