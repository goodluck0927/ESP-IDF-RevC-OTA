/*
 * layout_detect - see header.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "layout_detect.h"

#include <string.h>

#include "esp_err.h"
#include "esp_partition.h"

#define LEGACY_NAME "legacy-c3-4m-v1"
#define REVC_NAME   "revc-4m-v1"

/* Exact (offset,size) of the partitions each layout must have. */
typedef struct {
    const char *label;
    uint32_t offset;
    uint32_t size;
    uint8_t type;
    uint32_t subtype;
} part_probe_t;

/* legacy-c3-4m-v1 reference table (reference project partitions.csv) */
static const part_probe_t LEGACY_PROBES[] = {
    { "nvs", 0x9000, 0x6000, ESP_PARTITION_TYPE_DATA,
      ESP_PARTITION_SUBTYPE_DATA_NVS },
    { "phy_init", 0xf000, 0x1000, ESP_PARTITION_TYPE_DATA,
      ESP_PARTITION_SUBTYPE_DATA_PHY },
    { "otadata", 0x10000, 0x2000, ESP_PARTITION_TYPE_DATA,
      ESP_PARTITION_SUBTYPE_DATA_OTA },
    { "ota_0", 0x20000, 0x1f0000, ESP_PARTITION_TYPE_APP,
      ESP_PARTITION_SUBTYPE_APP_OTA_0 },
    { "ota_1", 0x210000, 0x1f0000, ESP_PARTITION_TYPE_APP,
      ESP_PARTITION_SUBTYPE_APP_OTA_1 },
};

/* revc-4m-v1 (design 16.1): slots 1.5 MiB + storage; requires an explicit
 * serial migration - it is never reached via application OTA. */
static const part_probe_t REVC_PROBES[] = {
    { "nvs", 0x9000, 0x6000, ESP_PARTITION_TYPE_DATA,
      ESP_PARTITION_SUBTYPE_DATA_NVS },
    { "otadata", 0xf000, 0x2000, ESP_PARTITION_TYPE_DATA,
      ESP_PARTITION_SUBTYPE_DATA_OTA },
    { "phy_init", 0x11000, 0x1000, ESP_PARTITION_TYPE_DATA,
      ESP_PARTITION_SUBTYPE_DATA_PHY },
    { "ota_0", 0x20000, 0x180000, ESP_PARTITION_TYPE_APP,
      ESP_PARTITION_SUBTYPE_APP_OTA_0 },
    { "ota_1", 0x1a0000, 0x180000, ESP_PARTITION_TYPE_APP,
      ESP_PARTITION_SUBTYPE_APP_OTA_1 },
    { "storage", 0x320000, 0xe0000, ESP_PARTITION_TYPE_DATA,
      ESP_PARTITION_SUBTYPE_DATA_NVS },
};

static bool probe_matches(const esp_partition_t *p, const part_probe_t *q)
{
    if (p == NULL) {
        return false;
    }
    return strcmp(p->label, q->label) == 0 && p->address == q->offset &&
           p->size == q->size && p->type == q->type &&
           p->subtype == q->subtype;
}

static bool table_matches(const part_probe_t *probes, size_t n)
{
    /* every probe must find its exact partition; the running table may not
     * contain any unknown partition either (strict identity) */
    size_t total_parts = 0;
    const size_t KNOWN_EXTRA = 0;
    for (size_t i = 0; i < n; i++) {
        const esp_partition_iterator_t it = esp_partition_find(
            probes[i].type, probes[i].subtype, probes[i].label);
        if (it == NULL) {
            esp_partition_iterator_release(it);
            return false;
        }
        const esp_partition_t *p = esp_partition_get(it);
        if (!probe_matches(p, &probes[i])) {
            esp_partition_iterator_release(it);
            return false;
        }
        esp_partition_iterator_release(it);
    }
    /* count total data+app partitions; anything beyond the probes (except
     * NVS-internal ones like coredump in legacy) makes the table unknown */
    const esp_partition_iterator_t it =
        esp_partition_find(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_ANY,
                           NULL);
    const esp_partition_iterator_t ita =
        esp_partition_find(ESP_PARTITION_TYPE_APP, ESP_PARTITION_SUBTYPE_ANY,
                           NULL);
    for (const esp_partition_iterator_t j = it; j != NULL;
         j = esp_partition_next(j)) {
        total_parts++;
    }
    for (const esp_partition_iterator_t j = ita; j != NULL;
         j = esp_partition_next(j)) {
        total_parts++;
    }
    esp_partition_iterator_release(it);
    esp_partition_iterator_release(ita);
    /* +1 in legacy for the missing "otadata"? no: counts include all.
     * Allow at most the probes plus the coredump partition (a storage-less
     * device still ships one). */
    if (total_parts != n && total_parts != n + KNOWN_EXTRA + 1) {
        return false;
    }
    return true;
}

static const char *s_layout;

const char *layout_detect_name(void)
{
    return s_layout;
}

bool layout_detect_known(void)
{
    return s_layout != NULL;
}

void layout_detect_init(void)
{
    if (table_matches(LEGACY_PROBES, sizeof(LEGACY_PROBES) /
                                         sizeof(LEGACY_PROBES[0]))) {
        s_layout = LEGACY_NAME;
    } else if (table_matches(REVC_PROBES,
                             sizeof(REVC_PROBES) / sizeof(REVC_PROBES[0]))) {
        s_layout = REVC_NAME;
    } else {
        s_layout = NULL;
    }
}
