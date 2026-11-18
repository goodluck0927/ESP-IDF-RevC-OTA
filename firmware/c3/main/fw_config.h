/*
 * fw_config - device configuration (design §17.1) with NVS A/B blob format.
 * Portable pack/unpack/validate core (host-testable). ESP-side NVS glue and
 * masked JSON live here too (guarded by FW_HOST_BUILD).
 *
 * Blob format (little-endian):
 *   magic "RCFG" | format_ver u8 (=1) | schema_version u16 | body_len u32 |
 *   crc32(body) u32 | body (UTF-8 JSON)
 * Stored twice in NVS namespace "cfg" (keys cfg_a/cfg_b) with a u8 pointer
 * key cfg_ptr. init never erases the namespace (design §9.4).
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_CONFIG_H
#define FW_CONFIG_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef FW_HOST_BUILD
#include "mini_json.h"
#endif

#ifdef __cplusplus
extern "C" {
#endif

#define CFG_FORMAT_VERSION   1
#define CFG_SCHEMA_VERSION   1
/* total fixed header: magic(4)+format(1)+schema(2)+body_len(4)+crc(4) */
#define CFG_BLOB_HEADER_LEN  15
#define CFG_BODY_MAX         2400
#define CFG_BLOB_MAX         (CFG_BLOB_HEADER_LEN + CFG_BODY_MAX)

#define CFG_GATEWAY_ID_MAX   48
#define CFG_BOARD_ID_MAX     32
#define CFG_LAYOUT_MAX       32
#define CFG_CHIP_MAX         16
#define CFG_SSID_MAX         32
#define CFG_PASS_MAX         64
#define CFG_NTP_SERVER_MAX   64
#define CFG_NTP_INTERVAL_MIN_MS 15000u /* lwip SNTP floor; lower gets clamped */
#define CFG_BASE_URL_MAX     128
#define CFG_TOKEN_MAX        64
#define CFG_MQTT_HOST_MAX    127
#define CFG_MQTT_ROOT_MAX    96
#define CFG_MQTT_LOGIN_MAX   64
#define CFG_MQTT_PASSWORD_MAX 128
#define CFG_CA_MAX           1800 /* PEM bytes; fits one RPC frame with room */

typedef struct {
    char ssid[CFG_SSID_MAX + 1];
    char password[CFG_PASS_MAX + 1];
} fw_wifi_cfg_t;

typedef struct {
    char server[CFG_NTP_SERVER_MAX + 1];
    uint16_t port; /* firmware only supports 123 (UDP); validated strictly */
    uint32_t interval_ms;
} fw_ntp_cfg_t;

typedef struct {
    char base_url[CFG_BASE_URL_MAX + 1];
    char device_token[CFG_TOKEN_MAX + 1];
    char trust_ca_pem[CFG_CA_MAX];
    uint32_t check_interval_ms;
} fw_ota_cfg_t;

typedef struct {
    char host[CFG_MQTT_HOST_MAX + 1];
    uint16_t port;
    char root[CFG_MQTT_ROOT_MAX + 1];
    char username[CFG_MQTT_LOGIN_MAX + 1];
    char password[CFG_MQTT_PASSWORD_MAX + 1];
    /* An explicit choice is required to share the configured OTA CA. */
    bool use_ota_ca;
    char trust_ca_pem[CFG_CA_MAX];
} fw_mqtt_cfg_t;

typedef struct {
    int schema_version;
    uint32_t revision; /* 0 = no committed config */
    char gateway_id[CFG_GATEWAY_ID_MAX + 1];
    char board_id[CFG_BOARD_ID_MAX + 1];
    char partition_layout[CFG_LAYOUT_MAX + 1];
    char chip_binding[CFG_CHIP_MAX + 1];
    bool wifi_present;
    fw_wifi_cfg_t wifi;
    bool ntp_present;
    fw_ntp_cfg_t ntp;
    bool ota_present;
    fw_ota_cfg_t ota;
    bool mqtt_present;
    fw_mqtt_cfg_t mqtt;
} fw_config_t;

/* Validation error codes; strings via fw_config_err_name. */
typedef enum {
    CFG_OK = 0,
    CFG_ERR_BAD_MAGIC,
    CFG_ERR_VERSION,
    CFG_ERR_CRC,
    CFG_ERR_JSON,
    CFG_ERR_SCHEMA,
    CFG_ERR_FIELD,
    CFG_ERR_GATEWAY_ID,
    CFG_ERR_BOARD,
    CFG_ERR_LAYOUT,
    CFG_ERR_CHIP,
    CFG_ERR_WIFI,
    CFG_ERR_NTP_SERVER,
    CFG_ERR_NTP_PORT, /* only UDP 123 is supported; others rejected */
    CFG_ERR_NTP_INTERVAL,
    CFG_ERR_OTA_URL,
    CFG_ERR_OTA_TOKEN,
    CFG_ERR_OTA_CA,
    CFG_ERR_OTA_INTERVAL,
    CFG_ERR_ENCODE,
    CFG_ERR_MQTT,
} fw_cfg_err_t;

const char *fw_config_err_name(fw_cfg_err_t e);

/* Pack config into blob (out cap >= CFG_BLOB_MAX). Builds JSON body. */
fw_cfg_err_t fw_config_pack(const fw_config_t *cfg, uint8_t *out, size_t cap,
                            size_t *out_len);

/* Wrap a caller-supplied JSON body (as sent by config.stage maintenance RPC)
 * into the blob envelope: RCFG header + crc32(body). The CRC window is the
 * body only - NOT the header - exactly what fw_config_unpack verifies. */
fw_cfg_err_t fw_config_wrap_raw_json(const char *body_json, size_t body_len,
                                     uint8_t *blob, size_t cap,
                                     size_t *out_len);

/* Unpack + CRC + JSON parse + schema checks. */
fw_cfg_err_t fw_config_unpack(const uint8_t *blob, size_t len, fw_config_t *out);

/* Structural + policy validation of an in-memory config.
 * expect_board/expect_layout come from the ACTUAL device (Kconfig + detected
 * partition table); NULL disables that one check (host tests only). */
fw_cfg_err_t fw_config_validate(const fw_config_t *cfg, const char *expect_board,
                                const char *expect_layout);

/* JSON serialization with secrets REMOVED (coordinator requirement #6):
 * wifi.password / ota.device_token -> only *_set booleans; trust_ca_pem ->
 * ca_set + ca_sha256 (public material). Returns false on truncation. */
bool fw_config_masked_json(const fw_config_t *cfg, char *out, size_t cap);

/* sha256 hex helper used for the CA fingerprint (portable wrapper over the
 * firmware's mbedtls or a host build's implementation). */
void fw_config_sha256_hex(const void *data, size_t len, char out_hex[65]);

/* Empty/unconfigured template (revision 0, all sections absent). */
void fw_config_default(fw_config_t *cfg);

#ifdef __cplusplus
}
#endif

#endif /* FW_CONFIG_H */
