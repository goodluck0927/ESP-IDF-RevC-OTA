/*
 * config_store - A/B config storage. See header.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "config_store.h"

#include <string.h>

#include "crc32.h"
#include "esp_err.h"
#include "layout_detect.h"
#include "esp_log.h"
#include "nvs.h"

static const char *TAG = "cfg_store";

#define CFG_NS     "cfg"
#define KEY_A      "cfg_a"
#define KEY_B      "cfg_b"
#define KEY_PTR    "cfg_ptr"

#define PTR_NONE 0u
#define PTR_A    1u
#define PTR_B    2u

static uint8_t s_ptr = PTR_NONE;
static bool s_init;

static esp_err_t ptr_load(void)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open(CFG_NS, NVS_READONLY, &h);
    if (err != ESP_OK) {
        return err;
    }
    uint8_t p = PTR_NONE;
    err = nvs_get_u8(h, KEY_PTR, &p);
    nvs_close(h);
    if (err == ESP_OK && p <= PTR_B) {
        s_ptr = p;
    }
    return ESP_OK;
}

static const char *slot_key(uint8_t p)
{
    return p == PTR_A ? KEY_A : KEY_B;
}

/* Read a slot and validate its blob. Returns esp_err / fw_cfg err. */
static esp_err_t slot_read(uint8_t p, fw_config_t *out, fw_cfg_err_t *cerr)
{
    if (p != PTR_A && p != PTR_B) {
        return ESP_ERR_INVALID_ARG;
    }
    nvs_handle_t h;
    esp_err_t err = nvs_open(CFG_NS, NVS_READONLY, &h);
    if (err != ESP_OK) {
        return err;
    }
    uint8_t blob[CFG_BLOB_MAX];
    size_t len = sizeof(blob);
    err = nvs_get_blob(h, slot_key(p), blob, &len);
    nvs_close(h);
    if (err != ESP_OK) {
        return err;
    }
    *cerr = fw_config_unpack(blob, len, out);
    return *cerr == CFG_OK ? ESP_OK : ESP_ERR_INVALID_CRC;
}

esp_err_t config_store_init(void)
{
    ptr_load();
    s_init = true;
    if (s_ptr != PTR_NONE) {
        fw_config_t probe;
        fw_cfg_err_t ce;
        esp_err_t err = slot_read(s_ptr, &probe, &ce);
        if (err != ESP_OK) {
            /* primary commit slot damaged: fall back to the other slot */
            uint8_t other = (s_ptr == PTR_A) ? PTR_B : PTR_A;
            fw_config_t alt;
            fw_cfg_err_t ace;
            esp_err_t err2 = slot_read(other, &alt, &ace);
            if (err2 == ESP_OK) {
                ESP_LOGW(TAG, "slot %s unreadable, recovered from %s",
                         slot_key(s_ptr), slot_key(other));
                s_ptr = other; /* RAM only; next commit rewrites properly */
            } else {
                ESP_LOGE(TAG, "both config slots unreadable (ptr=%u)", s_ptr);
            }
        }
    }
    return ESP_OK;
}

uint32_t config_store_committed_revision(void)
{
    fw_config_t cfg;
    bool has;
    if (config_store_load(&cfg, &has) != ESP_OK) {
        return 0;
    }
    return has ? cfg.revision : 0;
}

esp_err_t config_store_load(fw_config_t *out, bool *has)
{
    if (has != NULL) {
        *has = false;
    }
    if (s_ptr == PTR_NONE) {
        return ESP_OK;
    }
    fw_cfg_err_t ce;
    esp_err_t err = slot_read(s_ptr, out, &ce);
    if (err == ESP_OK) {
        if (has != NULL) {
            *has = true;
        }
        return ESP_OK;
    }
    /* try the sibling slot before declaring no config */
    uint8_t other = (s_ptr == PTR_A) ? PTR_B : PTR_A;
    fw_cfg_err_t ce2;
    err = slot_read(other, out, &ce2);
    if (err == ESP_OK) {
        if (has != NULL) {
            *has = true;
        }
    }
    return ESP_OK; /* "no config" is not an I/O error */
}

static uint8_t inactive_slot(void)
{
    if (s_ptr == PTR_A) {
        return PTR_B;
    }
    if (s_ptr == PTR_B) {
        return PTR_A;
    }
    return PTR_A; /* first ever stage goes to A */
}

fw_cfg_err_t config_store_stage(const fw_config_t *cfg)
{
    if (!s_init) {
        return CFG_ERR_VERSION;
    }
    uint32_t cur = config_store_committed_revision();
    if (cfg->revision <= cur) {
        return CFG_ERR_FIELD; /* revision must strictly increase */
    }
    uint8_t blob[CFG_BLOB_MAX];
    size_t blob_len = 0;
    fw_cfg_err_t pe = fw_config_pack(cfg, blob, sizeof(blob), &blob_len);
    if (pe != CFG_OK) {
        return pe;
    }
    nvs_handle_t h;
    esp_err_t err = nvs_open(CFG_NS, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return CFG_ERR_ENCODE;
    }
    err = nvs_set_blob(h, slot_key(inactive_slot()), blob, blob_len);
    if (err == ESP_OK) {
        err = nvs_commit(h);
    }
    nvs_close(h);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "stage write failed %d", err);
        return CFG_ERR_ENCODE;
    }
    ESP_LOGI(TAG, "staged rev=%u into %s", cfg->revision,
             slot_key(inactive_slot()));
    return CFG_OK;
}

bool config_store_staged(uint32_t *staged_rev_out)
{
    uint8_t stage_slot = inactive_slot();
    if (s_ptr != PTR_NONE && stage_slot == s_ptr) {
        return false;
    }
    nvs_handle_t h;
    if (nvs_open(CFG_NS, NVS_READONLY, &h) != ESP_OK) {
        return false;
    }
    uint8_t blob[CFG_BLOB_MAX];
    size_t len = sizeof(blob);
    esp_err_t err = nvs_get_blob(h, slot_key(stage_slot), blob, &len);
    nvs_close(h);
    if (err != ESP_OK) {
        return false;
    }
    fw_config_t probe;
    if (fw_config_unpack(blob, len, &probe) != CFG_OK) {
        return false;
    }
    /* "staged" means it is NOT the committed one */
    if (probe.revision == config_store_committed_revision() &&
        s_ptr != PTR_NONE) {
        return false;
    }
    if (staged_rev_out != NULL) {
        *staged_rev_out = probe.revision;
    }
    return true;
}

fw_cfg_err_t config_store_commit(void)
{
    uint8_t stage_slot = inactive_slot();
    fw_config_t cfg;
    fw_cfg_err_t ce;
    esp_err_t err = slot_read(stage_slot, &cfg, &ce);
    if (err != ESP_OK) {
        return ce != CFG_OK ? ce : CFG_ERR_BAD_MAGIC;
    }
    uint32_t cur = config_store_committed_revision();
    if (cfg.revision <= cur) {
        return CFG_ERR_FIELD;
    }
    fw_cfg_err_t ve = fw_config_validate(&cfg, CONFIG_FW_BOARD_ID,
                                         layout_detect_name());
    if (ve != CFG_OK) {
        return ve;
    }
    nvs_handle_t h;
    err = nvs_open(CFG_NS, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return CFG_ERR_ENCODE;
    }
    err = nvs_set_u8(h, KEY_PTR, stage_slot);
    if (err == ESP_OK) {
        err = nvs_commit(h);
    }
    nvs_close(h);
    if (err != ESP_OK) {
        return CFG_ERR_ENCODE;
    }
    s_ptr = stage_slot;
    ESP_LOGI(TAG, "committed rev=%u slot=%s", cfg.revision, slot_key(s_ptr));
    return CFG_OK;
}

esp_err_t config_store_discard_stage(void)
{
    /* erase of an uncommitted staged slot is allowed (it was never
     * committed; design §9.4 forbids erase of the COMMIT area fallback,
     * not explicit staging cleanup) */
    nvs_handle_t h;
    esp_err_t err = nvs_open(CFG_NS, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    nvs_erase_key(h, slot_key(inactive_slot()));
    err = nvs_commit(h);
    nvs_close(h);
    return err;
}
