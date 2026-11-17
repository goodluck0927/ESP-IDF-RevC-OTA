/*
 * ota_state - durable attempt metadata / blocklist / report queue. See header.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "ota_state.h"

#include <inttypes.h>
#include <stdio.h>
#include <string.h>

#include "crc32.h"
#include "esp_err.h"
#include "esp_log.h"
#include "nvs.h"

static const char *TAG = "ota_state";

#define NVS_NS_OTA "ota"
#define KEY_ATTEMPT "attempt"
#define KEY_BLK_CNT "blkcnt"
#define KEY_REP_HD  "rephd"

typedef struct {
    uint8_t head;
    uint8_t count;
    uint32_t seq;
} rep_hdr_t;

static ota_attempt_rec_t s_attempt;

/* Pre-expansion attempt-record layout (release 48 / version 24 buffers).
 * Kept as an exact separate type so durable records written by earlier
 * firmware keep their meaning after the field-limit expansion (T2-R2 #5:
 * never silently drop durable state on a format change). */
typedef struct {
    char attempt_id[40];
    char release_id[48];
    char version[24];
    char sha256[65];
    char target_label[8];
    char old_label[8];
    char old_version[24];
    uint8_t stage;
    uint8_t reported_failed;
    uint64_t started_epoch_s;
} ota_attempt_rec_v1_t;
#define OTA_ATTEMPT_REC_V1_SIZE sizeof(ota_attempt_rec_v1_t)

static uint32_t crc_le(const uint8_t *p)
{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) |
           ((uint32_t)p[3] << 24);
}

static uint32_t rec_crc(const void *body, size_t len)
{
    return fw_crc32(body, len);
}

esp_err_t ota_state_init(void)
{
    memset(&s_attempt, 0, sizeof(s_attempt));
    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NS_OTA, NVS_READONLY, &h);
    if (err == ESP_ERR_NVS_NOT_FOUND) {
        return ESP_OK; /* fresh namespace: no attempt, no queue */
    }
    if (err != ESP_OK) {
        return err;
    }
    /* attempt record: blob = magic 'RATT' + struct + crc32 u32. Two layouts
     * are possible: the current struct or the pre-expansion v1 (release 48 /
     * version 24). Both are accepted; a valid v1 record is migrated field by
     * field so an in-flight OTA attempt survives a firmware update. Only a
     * record that matches NEITHER layout (or fails its CRC) is dropped, and
     * that is logged, counted as one corrupt read - never silent. */
    uint8_t buf[8 + sizeof(ota_attempt_rec_t)];
    size_t len = sizeof(buf);
    err = nvs_get_blob(h, KEY_ATTEMPT, buf, &len);
    if (err == ESP_OK && len == sizeof(buf) && memcmp(buf, "RATT", 4) == 0 &&
        rec_crc(&buf[4], sizeof(ota_attempt_rec_t)) ==
            crc_le(&buf[4 + sizeof(ota_attempt_rec_t)])) {
        memcpy(&s_attempt, &buf[4], sizeof(s_attempt));
        ESP_LOGI(TAG, "attempt resume: %s stage=%d rel=%s", s_attempt.attempt_id,
                 s_attempt.stage, s_attempt.release_id);
    } else if (err == ESP_OK && len == 8 + OTA_ATTEMPT_REC_V1_SIZE) {
        uint8_t v1buf[8 + OTA_ATTEMPT_REC_V1_SIZE];
        size_t v1len = sizeof(v1buf);
        if (nvs_get_blob(h, KEY_ATTEMPT, v1buf, &v1len) == ESP_OK &&
            v1len == sizeof(v1buf) && memcmp(v1buf, "RATT", 4) == 0 &&
            rec_crc(&v1buf[4], OTA_ATTEMPT_REC_V1_SIZE) ==
                crc_le(&v1buf[4 + OTA_ATTEMPT_REC_V1_SIZE])) {
            ota_attempt_rec_v1_t v1;
            memcpy(&v1, &v1buf[4], sizeof(v1));
            memset(&s_attempt, 0, sizeof(s_attempt));
            memcpy(s_attempt.attempt_id, v1.attempt_id, sizeof(v1.attempt_id));
            memcpy(s_attempt.release_id, v1.release_id, sizeof(v1.release_id));
            memcpy(s_attempt.version, v1.version, sizeof(v1.version));
            memcpy(s_attempt.sha256, v1.sha256, sizeof(v1.sha256));
            memcpy(s_attempt.target_label, v1.target_label,
                   sizeof(v1.target_label));
            memcpy(s_attempt.old_label, v1.old_label, sizeof(v1.old_label));
            memcpy(s_attempt.old_version, v1.old_version,
                   sizeof(v1.old_version));
            s_attempt.stage = v1.stage;
            s_attempt.reported_failed = v1.reported_failed;
            s_attempt.started_epoch_s = v1.started_epoch_s;
            ESP_LOGW(TAG,
                     "attempt record migrated from v1 layout: %s stage=%d "
                     "rel=%s",
                     s_attempt.attempt_id, s_attempt.stage,
                     s_attempt.release_id);
        } else {
            ESP_LOGW(TAG, "attempt record corrupt, ignored");
        }
    } else if (err == ESP_OK) {
        ESP_LOGW(TAG, "attempt record corrupt, ignored");
    }
    nvs_close(h);
    return ESP_OK;
}

void ota_state_get_attempt(ota_attempt_rec_t *out)
{
    *out = s_attempt;
}

const char *ota_state_stage_name(ota_stage_t st)
{
    switch (st) {
    case OTA_STAGE_NONE:
        return "none";
    case OTA_STAGE_DOWNLOADING:
        return "downloading";
    case OTA_STAGE_DOWNLOADED:
        return "downloaded";
    case OTA_STAGE_WRITTEN:
        return "written";
    case OTA_STAGE_SWITCHED:
        return "switched";
    case OTA_STAGE_CONFIRMED:
        return "confirmed";
    case OTA_STAGE_ROLLED_BACK:
        return "rolled_back";
    case OTA_STAGE_FAILED:
        return "failed";
    default:
        return "unknown";
    }
}

/* write attempt blob with magic+crc; NVS opened by caller */
static esp_err_t attempt_write(nvs_handle_t h)
{
    uint8_t buf[sizeof(ota_attempt_rec_t) + 8];
    memcpy(buf, "RATT", 4);
    memcpy(&buf[4], &s_attempt, sizeof(s_attempt));
    uint32_t crc = rec_crc(&buf[4], sizeof(ota_attempt_rec_t));
    size_t off = 4 + sizeof(s_attempt);
    buf[off] = (uint8_t)(crc & 0xFF);
    buf[off + 1] = (uint8_t)((crc >> 8) & 0xFF);
    buf[off + 2] = (uint8_t)((crc >> 16) & 0xFF);
    buf[off + 3] = (uint8_t)((crc >> 24) & 0xFF);
    esp_err_t err = nvs_set_blob(h, KEY_ATTEMPT, buf, sizeof(buf));
    if (err == ESP_OK) {
        err = nvs_commit(h);
    }
    return err;
}

/* T2-R2 #1: an input that would not fit its record field is a hard error -
 * a silently truncated attempt id / release / version would corrupt the
 * durable trail and desync it from the report JSON. Callers pass
 * manifest-validated strings (release <= 127, version <= 255, sha 64 hex,
 * labels <= 7, boot_id exactly 16 hex), so this only fires on misuse. */
static bool str_fits(const char *s, size_t cap)
{
    return s != NULL && strlen(s) < cap;
}

esp_err_t ota_state_begin_attempt(const char *boot_id, unsigned seq,
                                  const char *release_id, const char *version,
                                  const char *sha256, const char *target_label,
                                  const char *old_label, const char *old_version,
                                  uint64_t epoch_s)
{
    if (!str_fits(boot_id, 17) || /* "%.16s-%03u" needs <= 16 + '-' + 3 */
        !str_fits(release_id, sizeof(s_attempt.release_id)) ||
        !str_fits(version, sizeof(s_attempt.version)) ||
        !str_fits(sha256, sizeof(s_attempt.sha256)) ||
        !str_fits(target_label, sizeof(s_attempt.target_label)) ||
        !str_fits(old_label, sizeof(s_attempt.old_label)) ||
        !str_fits(old_version, sizeof(s_attempt.old_version))) {
        return ESP_ERR_INVALID_SIZE;
    }
    memset(&s_attempt, 0, sizeof(s_attempt));
    snprintf(s_attempt.attempt_id, sizeof(s_attempt.attempt_id), "%.16s-%03u",
             boot_id, seq % 1000u);
    snprintf(s_attempt.release_id, sizeof(s_attempt.release_id), "%s", release_id);
    snprintf(s_attempt.version, sizeof(s_attempt.version), "%s", version);
    snprintf(s_attempt.sha256, sizeof(s_attempt.sha256), "%s", sha256);
    snprintf(s_attempt.target_label, sizeof(s_attempt.target_label), "%s",
             target_label);
    snprintf(s_attempt.old_label, sizeof(s_attempt.old_label), "%s", old_label);
    snprintf(s_attempt.old_version, sizeof(s_attempt.old_version), "%s",
             old_version);
    s_attempt.stage = OTA_STAGE_DOWNLOADING;
    s_attempt.reported_failed = 0;
    s_attempt.started_epoch_s = epoch_s;
    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NS_OTA, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    err = attempt_write(h);
    nvs_close(h);
    return err;
}

esp_err_t ota_state_set_stage(ota_stage_t stage)
{
    if (s_attempt.stage == (uint8_t)stage) {
        return ESP_OK;
    }
    s_attempt.stage = (uint8_t)stage;
    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NS_OTA, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    err = attempt_write(h);
    nvs_close(h);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "stage persist failed %d (stage=%d)", err, stage);
    }
    return err;
}

esp_err_t ota_state_mark_failed_reported(void)
{
    s_attempt.reported_failed = 1;
    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NS_OTA, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    err = attempt_write(h);
    nvs_close(h);
    return err;
}

esp_err_t ota_state_clear_attempt(void)
{
    memset(&s_attempt, 0, sizeof(s_attempt));
    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NS_OTA, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    err = nvs_erase_key(h, KEY_ATTEMPT);
    if (err == ESP_ERR_NVS_NOT_FOUND) {
        err = ESP_OK;
    }
    if (err == ESP_OK) {
        err = nvs_commit(h);
    }
    nvs_close(h);
    return err;
}

/* ---------- blocklist ---------- */

esp_err_t ota_state_blocklist_add(const char *release_id, const char *sha256)
{
    /* fail closed rather than silently truncating the "%s|%s" blob
     * (T2-R2 #1); callers pass manifest-validated release/sha strings */
    if (!str_fits(release_id, OTA_RELEASE_MAX) ||
        !str_fits(sha256, OTA_SHA_MAX)) {
        return ESP_ERR_INVALID_SIZE;
    }
    if (ota_state_blocklist_hit(release_id, sha256)) {
        return ESP_OK;
    }
    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NS_OTA, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    uint8_t cnt = 0;
    nvs_get_u8(h, KEY_BLK_CNT, &cnt);
    if (cnt >= OTA_BLOCKLIST_CAP) {
        /* full: overwrite round-robin by total count */
        uint8_t victim = (uint8_t)(cnt % OTA_BLOCKLIST_CAP);
        char key[8];
        snprintf(key, sizeof(key), "blk%u", (unsigned)victim);
        char blob[OTA_RELEASE_MAX + OTA_SHA_MAX + 2];
        snprintf(blob, sizeof(blob), "%s|%s", release_id, sha256);
        err = nvs_set_blob(h, key, blob, strlen(blob) + 1);
        cnt++;
        nvs_set_u8(h, KEY_BLK_CNT, cnt);
        if (err == ESP_OK) {
            err = nvs_commit(h);
        }
        nvs_close(h);
        return err;
    }
    char key[8];
    snprintf(key, sizeof(key), "blk%u", (unsigned)cnt);
    char blob[OTA_RELEASE_MAX + OTA_SHA_MAX + 2];
    snprintf(blob, sizeof(blob), "%s|%s", release_id, sha256);
    err = nvs_set_blob(h, key, blob, strlen(blob) + 1);
    cnt++;
    nvs_set_u8(h, KEY_BLK_CNT, cnt);
    if (err == ESP_OK) {
        err = nvs_commit(h);
    }
    nvs_close(h);
    ESP_LOGW(TAG, "blocklist add rel=%s (n=%u)", release_id, cnt);
    return err;
}

bool ota_state_blocklist_hit(const char *release_id, const char *sha256)
{
    nvs_handle_t h;
    if (nvs_open(NVS_NS_OTA, NVS_READONLY, &h) != ESP_OK) {
        return false;
    }
    uint8_t cnt = 0;
    nvs_get_u8(h, KEY_BLK_CNT, &cnt);
    bool hit = false;
    for (uint8_t i = 0; i < cnt && i < OTA_BLOCKLIST_CAP; i++) {
        char key[8];
        char blob[OTA_RELEASE_MAX + OTA_SHA_MAX + 2];
        size_t len = sizeof(blob);
        snprintf(key, sizeof(key), "blk%u", (unsigned)i);
        if (nvs_get_blob(h, key, blob, &len) != ESP_OK) {
            continue;
        }
        blob[sizeof(blob) - 1] = '\0';
        char *sep = strchr(blob, '|');
        if (sep == NULL) {
            continue;
        }
        *sep = '\0';
        if (strcmp(blob, release_id) == 0 &&
            strcmp(sep + 1, sha256) == 0) {
            hit = true;
            break;
        }
    }
    nvs_close(h);
    return hit;
}

int ota_state_blocklist_count(void)
{
    nvs_handle_t h;
    if (nvs_open(NVS_NS_OTA, NVS_READONLY, &h) != ESP_OK) {
        return 0;
    }
    uint8_t cnt = 0;
    nvs_get_u8(h, KEY_BLK_CNT, &cnt);
    nvs_close(h);
    return cnt;
}

esp_err_t ota_state_retry_clear(void)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NS_OTA, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    for (uint8_t i = 0; i < OTA_BLOCKLIST_CAP; i++) {
        char key[8];
        snprintf(key, sizeof(key), "blk%u", (unsigned)i);
        nvs_erase_key(h, key); /* NOT_FOUND tolerable */
    }
    nvs_set_u8(h, KEY_BLK_CNT, 0);
    err = nvs_commit(h);
    nvs_close(h);
    ESP_LOGW(TAG, "blocklist cleared by explicit retry");
    return err;
}

/* ---------- report queue ---------- */

static esp_err_t rep_hdr_read(nvs_handle_t h, rep_hdr_t *hd)
{
    hd->head = 0;
    hd->count = 0;
    hd->seq = 0;
    /* accept any record at least the current 6-byte header so a future
     * extension (longer header) cannot strand the queue on downgrade;
     * extra bytes are ignored, the layout stays prefix-compatible */
    uint8_t buf[8];
    size_t len = sizeof(buf);
    if (nvs_get_blob(h, KEY_REP_HD, buf, &len) == ESP_OK && len >= 6) {
        hd->head = buf[0];
        hd->count = buf[1];
        hd->seq = (uint32_t)buf[2] | ((uint32_t)buf[3] << 8) |
                  ((uint32_t)buf[4] << 16) | ((uint32_t)buf[5] << 24);
    }
    return ESP_OK;
}

static esp_err_t rep_hdr_write(nvs_handle_t h, const rep_hdr_t *hd)
{
    uint8_t buf[6];
    buf[0] = hd->head;
    buf[1] = hd->count;
    buf[2] = (uint8_t)(hd->seq & 0xFF);
    buf[3] = (uint8_t)((hd->seq >> 8) & 0xFF);
    buf[4] = (uint8_t)((hd->seq >> 16) & 0xFF);
    buf[5] = (uint8_t)((hd->seq >> 24) & 0xFF);
    esp_err_t err = nvs_set_blob(h, KEY_REP_HD, buf, sizeof(buf));
    if (err == ESP_OK) {
        err = nvs_commit(h);
    }
    return err;
}

unsigned fw_seq_next(void)
{
    /* per-boot monotonic; stored alongside report queue to keep NVS churn low */
    nvs_handle_t h;
    rep_hdr_t hd;
    unsigned ret;
    if (nvs_open(NVS_NS_OTA, NVS_READWRITE, &h) != ESP_OK) {
        return 1;
    }
    rep_hdr_read(h, &hd);
    hd.seq++;
    ret = hd.seq;
    rep_hdr_write(h, &hd); /* commit inside */
    nvs_close(h);
    return ret;
}

esp_err_t ota_state_report_enqueue(const char *json, size_t len)
{
    if (len == 0 || len > OTA_REPORT_MAX) {
        return ESP_ERR_INVALID_SIZE;
    }
    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NS_OTA, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    rep_hdr_t hd;
    rep_hdr_read(h, &hd);
    if (hd.count >= OTA_REPORT_CAP) {
        nvs_close(h);
        return ESP_ERR_NO_MEM; /* queue full: head must be drained first */
    }
    uint8_t slot = (uint8_t)((hd.head + hd.count) % OTA_REPORT_CAP);
    char key[8];
    snprintf(key, sizeof(key), "rep%u", (unsigned)slot);
    err = nvs_set_blob(h, key, json, len);
    if (err == ESP_OK) {
        hd.count++;
        err = rep_hdr_write(h, &hd);
    }
    nvs_close(h);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "report enqueue failed %d", err);
    }
    return err;
}

bool ota_state_report_peek(char *out, size_t cap, size_t *len_out)
{
    nvs_handle_t h;
    if (nvs_open(NVS_NS_OTA, NVS_READONLY, &h) != ESP_OK) {
        return false;
    }
    rep_hdr_t hd;
    rep_hdr_read(h, &hd);
    if (hd.count == 0) {
        nvs_close(h);
        return false;
    }
    char key[8];
    snprintf(key, sizeof(key), "rep%u", (unsigned)hd.head);
    size_t len = cap;
    esp_err_t err = nvs_get_blob(h, key, out, &len);
    nvs_close(h);
    if (err != ESP_OK) {
        return false;
    }
    if (len_out != NULL) {
        *len_out = len;
    }
    return true;
}

esp_err_t ota_state_report_pop(void)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NS_OTA, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    rep_hdr_t hd;
    rep_hdr_read(h, &hd);
    if (hd.count == 0) {
        nvs_close(h);
        return ESP_OK;
    }
    char key[8];
    snprintf(key, sizeof(key), "rep%u", (unsigned)hd.head);
    nvs_erase_key(h, key);
    hd.head = (uint8_t)((hd.head + 1) % OTA_REPORT_CAP);
    hd.count--;
    err = rep_hdr_write(h, &hd);
    nvs_close(h);
    return err;
}

int ota_state_report_count(void)
{
    nvs_handle_t h;
    if (nvs_open(NVS_NS_OTA, NVS_READONLY, &h) != ESP_OK) {
        return 0;
    }
    rep_hdr_t hd;
    rep_hdr_read(h, &hd);
    nvs_close(h);
    return hd.count;
}
