/*
 * selfcheck - local-only boot verification. See header.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "selfcheck.h"

#include <string.h>

#include "esp_flash.h"
#include "esp_heap_caps.h"
#include "esp_ota_ops.h"
#include "esp_log.h"
#include "maint_rpc.h"
#include "nvs.h"
#include "ota_worker.h"
#include "sdkconfig.h"

static const char *TAG = "selfcheck";

#define HEAP_FLOOR_BYTES (64 * 1024)
#define STACK_FLOOR_WORDS 256 /* 1 KiB high-water floor */

static bool check_nvs_rw(void)
{
    const char *ns = "selfchk";
    nvs_handle_t h;
    if (nvs_open(ns, NVS_READWRITE, &h) != ESP_OK) {
        return false;
    }
    /* idempotent probe: write then verify the same value */
    const uint8_t val = 0xA5;
    esp_err_t err = nvs_set_u8(h, "probe", val);
    if (err == ESP_OK) {
        err = nvs_commit(h);
    }
    uint8_t back = 0;
    if (err == ESP_OK) {
        err = nvs_get_u8(h, "probe", &back);
    }
    nvs_close(h);
    return err == ESP_OK && back == val;
}

static bool check_config_crc(const fw_config_t *cfg)
{
    /* committed config was CRC-checked at unpack; presence check only here */
    if (cfg == NULL) {
        return true; /* factory-unconfigured is a valid local state */
    }
    return cfg->gateway_id[0] != '\0';
}

static bool check_heap(void)
{
    size_t free_heap = heap_caps_get_free_size(MALLOC_CAP_DEFAULT);
    ESP_LOGI(TAG, "free heap %u", (unsigned)free_heap);
    return free_heap >= HEAP_FLOOR_BYTES;
}

static bool check_slots(void)
{
    const esp_partition_t *slots[2] = {
        esp_partition_find_first(ESP_PARTITION_TYPE_APP,
                                 ESP_PARTITION_SUBTYPE_APP_OTA_0, NULL),
        esp_partition_find_first(ESP_PARTITION_TYPE_APP,
                                 ESP_PARTITION_SUBTYPE_APP_OTA_1, NULL),
    };
    for (int i = 0; i < 2; i++) {
        if (slots[i] == NULL) {
            ESP_LOGE(TAG, "ota_%d slot missing", i);
            return false;
        }
        uint8_t hdr[32];
        if (esp_partition_read(slots[i], 0, hdr, sizeof(hdr)) != ESP_OK) {
            return false;
        }
        if (hdr[0] != 0xE9) {
            ESP_LOGE(TAG, "ota_%d bad magic 0x%02x", i, hdr[0]);
            return false;
        }
        /* chip_id: bytes 12..13 little-endian; ESP32-C3 = 5 */
        uint16_t chip_id = (uint16_t)(hdr[12] | (hdr[13] << 8));
        if (chip_id != 5) {
            ESP_LOGE(TAG, "ota_%d chip_id %u != 5 (esp32c3)", i, chip_id);
            return false;
        }
    }
    return true;
}

static bool check_partitions_fit(void)
{
    esp_partition_iterator_t it = esp_partition_find(
        ESP_PARTITION_TYPE_ANY, ESP_PARTITION_SUBTYPE_ANY, NULL);
    if (it == NULL) {
        return false;
    }
    size_t flash_size = 0;
    {
        uint32_t chip_size = 0;
        if (esp_flash_get_size(NULL, &chip_size) != ESP_OK || chip_size == 0) {
            esp_partition_iterator_release(it);
            return false;
        }
        flash_size = (size_t)chip_size;
    }
    bool ok = true;
    for (; it != NULL; it = esp_partition_next(it)) {
        const esp_partition_t *p = esp_partition_get(it);
        if ((uint64_t)p->address + p->size > flash_size) {
            ESP_LOGE(TAG, "partition %s beyond flash (%u+%u > %u)", p->label,
                     (unsigned)p->address, (unsigned)p->size,
                     (unsigned)flash_size);
            ok = false;
        }
    }
    esp_partition_iterator_release(it); /* NULL after loop: allowed no-op */
    return ok;
}

static bool check_maint_alive(void)
{
    return maint_rpc_alive();
}

static bool check_stacks(void)
{
    /* min over the tasks we own, sampled via their registered HWM snapshot */
    return maint_rpc_stacks_ok(STACK_FLOOR_WORDS) &&
           ota_worker_stacks_ok(STACK_FLOOR_WORDS);
}

selfcheck_result_t selfcheck_run(const fw_config_t *cfg)
{
    selfcheck_result_t r;
    memset(&r, 0, sizeof(r));
    r.nvs_rw = check_nvs_rw();
    r.config_crc = check_config_crc(cfg);
    r.heap_ok = check_heap();
    r.slots_ok = check_slots();
    r.parts_ok = check_partitions_fit();
    r.maint_alive = check_maint_alive();
    r.stacks_ok = check_stacks();
    r.all_ok = r.nvs_rw && r.config_crc && r.heap_ok && r.slots_ok &&
               r.parts_ok && r.maint_alive && r.stacks_ok;
    return r;
}

void selfcheck_log(const selfcheck_result_t *r)
{
    ESP_LOGI(TAG,
             "verdict=%s nvs=%d cfg=%d heap=%d slots=%d parts=%d maint=%d "
             "stacks=%d",
             r->all_ok ? "pass" : "fail", r->nvs_rw, r->config_crc, r->heap_ok,
             r->slots_ok, r->parts_ok, r->maint_alive, r->stacks_ok);
}
