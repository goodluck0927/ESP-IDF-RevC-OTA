/*
 * net_link - WiFi STA + SNTP. See header.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "net_link.h"

#include <string.h>
#include <time.h>

#include "esp_event.h"
#include "esp_netif_sntp.h"
#include "esp_netif.h"
#include "esp_sntp.h"
#include "esp_wifi.h"
#include "esp_log.h"
#include "maint_rpc.h"
#include "nvs_flash.h"

static const char *TAG = "net_link";

static bool s_got_ip;
static bool s_time_trusted;
static bool s_started;
static bool s_sntp_ready;
static int s_wifi_retries;

static void on_wifi_event(void *arg, esp_event_base_t base, int32_t id,
                          void *data)
{
    (void)arg;
    (void)base;
    if (id == WIFI_EVENT_STA_START) {
        ESP_LOGI(TAG, "wifi sta started");
        esp_wifi_connect();
    } else if (id == WIFI_EVENT_STA_CONNECTED) {
        s_wifi_retries = 0;
    } else if (id == WIFI_EVENT_STA_DISCONNECTED) {
        const wifi_event_sta_disconnected_t *ev = data;
        ESP_LOGW(TAG, "wifi disconnected reason=%d", ev->reason);
        maint_rpc_eventf("w", "wifi disconnected reason=%d", ev->reason);
        if (s_wifi_retries++ < 8) {
            esp_wifi_connect();
        }
    }
}

static void on_got_ip(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    ip_event_got_ip_t *ev = (ip_event_got_ip_t *)data;
    ESP_LOGI(TAG, "got ip " IPSTR, IP2STR(&ev->ip_info.ip));
    s_got_ip = true;
    if (s_sntp_ready) {
        esp_err_t serr = esp_netif_sntp_start();
        ESP_LOGI(TAG, "sntp start: %s", esp_err_to_name(serr));
    }
}

static void on_time_sync(struct timeval *tv)
{
    (void)tv;
    s_time_trusted = true;
    ESP_LOGI(TAG, "time trusted via SNTP");
}

esp_err_t net_link_start(const fw_config_t *cfg)
{
    if (s_started) {
        return ESP_ERR_INVALID_STATE;
    }
    if (cfg == NULL || !cfg->wifi_present || !cfg->ntp_present) {
        ESP_LOGW(TAG,
                 "offline boot: wifi_present=%d ntp_present=%d (maintainable, "
                 "no example networks contacted)",
                 cfg != NULL ? (int)cfg->wifi_present : -1,
                 cfg != NULL ? (int)cfg->ntp_present : -1);
        return ESP_OK; /* not an error: deliberately offline */
    }
    s_started = true;

    esp_err_t err = esp_netif_init();
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
        return err;
    }
    err = esp_event_loop_create_default();
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
        return err;
    }
    esp_netif_create_default_wifi_sta();
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID,
                                               &on_wifi_event, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP,
                                               &on_got_ip, NULL));

    wifi_init_config_t wicfg = WIFI_INIT_CONFIG_DEFAULT();
    err = esp_wifi_init(&wicfg);
    if (err != ESP_OK) {
        return err;
    }
    err = esp_wifi_set_mode(WIFI_MODE_STA);
    if (err != ESP_OK) {
        return err;
    }
    wifi_config_t wc;
    memset(&wc, 0, sizeof(wc));
    strlcpy((char *)wc.sta.ssid, cfg->wifi.ssid, sizeof(wc.sta.ssid));
    strlcpy((char *)wc.sta.password, cfg->wifi.password,
            sizeof(wc.sta.password));
    /* 接入安全基线：拒绝 WEP/Open/WPA，允许 WPA2 与 WPA3；
     * PMF capable=true 让支持 802.11w 的网络启用受保护管理帧
     * （抵御解除认证/欺骗攻击），required=false 保持与不支持的
     * WPA2 路由器兼容。 */
    wc.sta.threshold.authmode = WIFI_AUTH_WPA2_WPA3_PSK;
    wc.sta.pmf_cfg.capable = true;
    wc.sta.pmf_cfg.required = false;
    err = esp_wifi_set_config(WIFI_IF_STA, &wc);
    if (err != ESP_OK) {
        return err;
    }
    err = esp_wifi_set_ps(WIFI_PS_NONE);
    if (err != ESP_OK) {
        return err;
    }
    err = esp_wifi_start();
    if (err != ESP_OK) {
        return err;
    }
    ESP_LOGI(TAG, "wifi sta connecting ssid_set=yes");

    esp_sntp_config_t sc = ESP_NETIF_SNTP_DEFAULT_CONFIG(cfg->ntp.server);
    sc.sync_cb = &on_time_sync;
    sc.start = false; /* started from on_got_ip once we have an address */
    err = esp_netif_sntp_init(&sc);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "sntp init failed %d (wifi-only, time untrusted)", err);
        return ESP_OK; /* wifi still useful for OTA without trusted time */
    }
    /* v6.1: esp_sntp_config_t lost its interval_ms member; the lwip-level
     * setter applies before the deferred esp_netif_sntp_start() above.
     * Staged configs are validated against CFG_NTP_INTERVAL_MIN_MS, but a
     * config committed by older firmware may carry a smaller value; lwip
     * would clamp it silently, so enforce and log it explicitly here. */
    uint32_t ntp_interval = cfg->ntp.interval_ms;
    if (ntp_interval < CFG_NTP_INTERVAL_MIN_MS) {
        ESP_LOGW(TAG, "ntp interval_ms=%u below minimum, enforcing %u",
                 (unsigned)ntp_interval, (unsigned)CFG_NTP_INTERVAL_MIN_MS);
        ntp_interval = CFG_NTP_INTERVAL_MIN_MS;
    }
    esp_sntp_set_sync_interval(ntp_interval);
    s_sntp_ready = true;
    return ESP_OK;
}

bool net_link_wifi_got_ip(void)
{
    return s_got_ip;
}

bool net_link_time_trusted(void)
{
    return s_time_trusted;
}

void net_link_time_invalidate(void)
{
    s_time_trusted = false;
}

uint64_t net_link_epoch_s(void)
{
    if (!s_time_trusted) {
        return 0;
    }
    return (uint64_t)time(NULL);
}
