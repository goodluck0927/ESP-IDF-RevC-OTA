/*
 * main - app_main boot orchestration (design §9.1 order).
 *
 *   1. safe GPIO: all RS-485 DE outputs low (never glitch the field bus)
 *   2. NVS init - NO erase fallback on failure (design §9.4); degraded but
 *      maintainable boot instead
 *   3. OTA attempt state, A/B config store, runtime layout detection,
 *      maintenance key load, boot_id
 *   4. USB maintenance RPC task (works even factory-fresh/unconfigured)
 *   5. OTA worker task (idles until WiFi+config exist)
 *   6. pending-image confirmation BEFORE any network init (§9.1, §16.4):
 *      rollback detection on the old slot / local selftest on the new slot
 *   7. informational selfcheck, then async WiFi + SNTP start
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include <stdbool.h>
#include <string.h>

#include "board_gpio.h"
#include "config_store.h"
#include "confirm_policy.h"
#include "esp_app_desc.h"
#include "esp_err.h"
#include "esp_ota_ops.h"
#include "esp_partition.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "layout_detect.h"
#include "esp_log.h"
#include "maint_auth.h"
#include "maint_rpc.h"
#include "net_link.h"
#include "nvs_flash.h"
#include "ota_state.h"
#include "ota_worker.h"
#include "selfcheck.h"

#ifdef CONFIG_FW_M1_ACQUISITION
#include <stdlib.h>
#include "driver/uart.h"
#include "esp_timer.h"
#include "telemetry_pipeline.h"
#ifdef REVC_MQTT_ENABLED
#include <limits.h>
#include <stdio.h>
#include <sys/time.h>
#include "esp_heap_caps.h"
#include "esp_system.h"
#include "esp_wifi.h"
#include "gateway_mqtt_runtime_esp.h"
#endif
#endif

static const char *TAG = "main";

/* The committed config lives for the whole runtime; the OTA worker keeps
 * this pointer. Config changes go through stage+commit+reboot, so the
 * pointer never mutates under the worker. */
static fw_config_t s_cfg;

/* Booted on the OLD slot while the persisted attempt says we switched to
 * the other one: the bootloader (or watchdog rollback path) rejected the
 * new image. Durable outcome: rolled_back report + release blocklist. */
static void handle_rollback(const ota_attempt_rec_t *att,
                            const esp_partition_t *running)
{
    ESP_LOGE(TAG, "rollback detected: attempt %s target=%s, running on %s",
             att->attempt_id, att->target_label, running->label);
    ota_state_set_stage(OTA_STAGE_ROLLED_BACK);
    /* the release failed at runtime: durably suppress until explicit
     * ota.retry (design §16.4) */
    ota_state_blocklist_add(att->release_id, att->sha256);
    ota_worker_queue_report(att->attempt_id, att->release_id, att->version,
                            "rolled_back", running->label, att->target_label,
                            att->old_version, "ROLLBACK", NULL);
    ota_state_mark_failed_reported();
    ota_state_clear_attempt();
    maint_rpc_eventf("e", "rollback to %s v%s; release %s blocked",
                     running->label, att->old_version, att->release_id);
}

#ifdef CONFIG_FW_M1_ACQUISITION
#define M1_LIVE_BYTES 4096u
#define M1_REPLAY_BYTES 8192u
#define M1_REPLAY_RECORDS 32u
#define M1_BUS_STACK_BYTES 4096u

typedef struct {
    telemetry_pipeline_t pipeline;
    bus_task_t bus;
    bus_task_esp_t worker;
    uint8_t live[M1_LIVE_BYTES];
    uint8_t replay[M1_REPLAY_BYTES];
    uint8_t inflight[TELEMETRY_JSON_MAX_BYTES];
#ifdef REVC_MQTT_ENABLED
    gateway_mqtt_runtime_esp_t mqtt;
    telemetry_clock_linear_t clock;
    QueueHandle_t samples;
    StaticQueue_t samples_queue;
    uint8_t samples_bytes[8u * sizeof(bus_task_sample_t)];
    atomic_uint mailbox_full;
    atomic_uint last_read_failures;
    char commands[GATEWAY_MQTT_TOPIC_MAX + 1u];
    char status[GATEWAY_MQTT_TOPIC_MAX + 1u];
    char telemetry[GATEWAY_MQTT_TOPIC_MAX + 1u];
#endif
} m1_acquisition_t;

#ifdef REVC_MQTT_ENABLED
static bool m1_mqtt_init(m1_acquisition_t *m1, const fw_config_t *config)
{
    if (!config->mqtt_present) {
        return false;
    }
    const fw_mqtt_cfg_t *mqtt = &config->mqtt;
    const int cmd_len = snprintf(m1->commands, sizeof m1->commands, "%s/v1/gateways/%s/commands",
                                 mqtt->root, config->gateway_id);
    const int status_len = snprintf(m1->status, sizeof m1->status, "%s/v1/gateways/%s/status",
                                    mqtt->root, config->gateway_id);
    const int telemetry_len = snprintf(m1->telemetry, sizeof m1->telemetry, "%s/v1/gateways/%s/telemetry",
                                       mqtt->root, config->gateway_id);
    if (cmd_len <= 0 || status_len <= 0 || telemetry_len <= 0 ||
        (size_t)cmd_len >= sizeof m1->commands || (size_t)status_len >= sizeof m1->status ||
        (size_t)telemetry_len >= sizeof m1->telemetry) {
        return false;
    }
    const gateway_mqtt_runtime_config_t wire = {
        .wire = {
            .hostname = mqtt->host, .port = mqtt->port, .client_id = config->gateway_id,
            .ca_pem = mqtt->use_ota_ca ? config->ota.trust_ca_pem : mqtt->trust_ca_pem,
            .username = mqtt->username, .password = mqtt->password,
            .command_topic = m1->commands, .status_topic = m1->status, .telemetry_topic = m1->telemetry,
        },
        .reset_reason = esp_reset_reason() == ESP_RST_POWERON ? "poweron" : "other",
        .firmware_version = esp_app_get_description()->version,
    };
    if (!gateway_mqtt_runtime_init(&m1->mqtt, &m1->pipeline, &wire)) {
        return false;
    }
    atomic_init(&m1->mailbox_full, 0u);
    atomic_init(&m1->last_read_failures, 0u);
    m1->samples = xQueueCreateStatic(8u, sizeof(bus_task_sample_t), m1->samples_bytes,
                                     &m1->samples_queue);
    if (m1->samples == NULL) {
        return false;
    }
    telemetry_clock_linear_init(&m1->clock);
    m1->pipeline.capture.cfg.time_map = telemetry_clock_linear_map;
    m1->pipeline.capture.cfg.time_ctx = &m1->clock;
    return true;
}

static bus_task_sink_result_t m1_sample_mailbox(void *ctx, const bus_task_sample_t *sample)
{
    m1_acquisition_t *m1 = ctx;
    unsigned int failures = 0u;
    for (size_t i = 0; i < BUS_TASK_ENDPOINTS; ++i) {
        const uint64_t count = m1->bus.ep[i].failures;
        if (count >= UINT_MAX - failures) {
            failures = UINT_MAX;
            break;
        }
        failures += (unsigned int)count;
    }
    atomic_store_explicit(&m1->last_read_failures, failures, memory_order_relaxed);
    if (xQueueSend(m1->samples, sample, 0u) == pdTRUE) {
        return BUS_TASK_SINK_OK;
    }
    const unsigned int full = atomic_load_explicit(&m1->mailbox_full, memory_order_relaxed);
    if (full < UINT_MAX) {
        atomic_store_explicit(&m1->mailbox_full, full + 1u, memory_order_relaxed);
    }
    return BUS_TASK_SINK_FULL;
}

static void m1_run_mqtt(m1_acquisition_t *m1)
{
    uint64_t dropped = 0u;
    for (;;) {
        bus_task_sample_t sample;
        const bool have_sample = xQueueReceive(m1->samples, &sample, pdMS_TO_TICKS(10u)) == pdTRUE;
        const uint64_t now = (uint64_t)(esp_timer_get_time() / 1000);
        struct timeval utc = {0};
        const bool trusted = net_link_time_trusted() && gettimeofday(&utc, NULL) == 0 && utc.tv_sec >= 0;
        const uint64_t utc_ms = trusted ? (uint64_t)utc.tv_sec * 1000u + (uint64_t)utc.tv_usec / 1000u : 0u;
        uint64_t mapped;
        /* A fresh sync anchor never gives a pre-sync sample a UTC stamp. */
        if (!trusted) {
            telemetry_clock_linear_init(&m1->clock);
        } else if (!telemetry_clock_linear_map(&m1->clock, now, &mapped)) {
            telemetry_clock_linear_sync(&m1->clock, now, utc_ms);
        }
        wifi_ap_record_t ap;
        const bool wifi = net_link_wifi_got_ip();
        const int wifi_rssi = wifi && esp_wifi_sta_get_ap_info(&ap) == ESP_OK ? ap.rssi : 1;
        const gateway_mqtt_diagnostics_t diag = {
            .wifi_rssi = wifi_rssi, .free_heap = heap_caps_get_free_size(MALLOC_CAP_8BIT),
            .read_failures = atomic_load_explicit(&m1->last_read_failures, memory_order_relaxed),
            .dropped_samples = dropped + atomic_load_explicit(&m1->mailbox_full, memory_order_relaxed),
        };
        (void)gateway_mqtt_runtime_step(&m1->mqtt, now, wifi && trusted, utc_ms, &diag);
        if (have_sample && telemetry_capture_sink(&m1->pipeline.capture, &sample) != BUS_TASK_SINK_OK &&
            dropped < GSW_JS_MAX - UINT_MAX) {
            ++dropped;
        }
    }
}
#endif

static m1_acquisition_t *m1_acquisition_start(const fw_config_t *config)
{
    const char *boot_id = maint_boot_id();
    if (strlen(boot_id) != TELEMETRY_JSON_BOOT_ID_LEN) {
        ESP_LOGW(TAG, "M1 acquisition unavailable: missing boot identity");
        return NULL;
    }
    if (uart_is_driver_installed(UART_NUM_1)) {
        ESP_LOGW(TAG, "M1 acquisition skipped because UART1 is already active");
        return NULL;
    }
    /* Reserve the fixed working set only after local OTA confirmation. */
    m1_acquisition_t *m1 = calloc(1u, sizeof(*m1));
    if (m1 == NULL) {
        ESP_LOGW(TAG, "M1 acquisition skipped due to memory pressure");
        return NULL;
    }
    const telemetry_pipeline_config_t cfg = {
        .gateway_id = config->gateway_id,
        .boot_id = boot_id,
        .profile_version = "1.0.0",
        .queue_pool = m1->live,
        .queue_bytes = sizeof m1->live,
        .queue_records = TX_QUEUE_DEFAULT_RECORDS,
        .replay_pool = m1->replay,
        .replay_bytes = sizeof m1->replay,
        .replay_records = M1_REPLAY_RECORDS,
        .inflight_pool = m1->inflight,
        .inflight_bytes = sizeof m1->inflight,
    };
    if (!telemetry_pipeline_init(&m1->pipeline, &cfg)) {
        free(m1);
        ESP_LOGW(TAG, "M1 acquisition queue setup failed");
        return NULL;
    }

    const bus_uart_status_t uart = bus_uart_esp_board_setup();
    if (uart != BUS_UART_OK) {
        if (uart_is_driver_installed(UART_NUM_1)) {
            (void)uart_driver_delete(UART_NUM_1);
        }
        free(m1);
        ESP_LOGW(TAG, "M1 UART setup failed with %s", bus_uart_status_str(uart));
        return NULL;
    }
    const bus_uart_ops_t ops = bus_uart_esp_default_ops();
    const bus_task_config_t bus_cfg = bus_task_config_default();
    bus_task_sink_fn sink = telemetry_capture_sink;
    void *sink_ctx = &m1->pipeline.capture;
#ifdef REVC_MQTT_ENABLED
    if (m1_mqtt_init(m1, config)) {
        sink = m1_sample_mailbox;
        sink_ctx = m1;
    }
#endif
    bus_task_status_t result = bus_task_init(&m1->bus, &bus_cfg, &ops,
        sink, sink_ctx,
        (uint64_t)(esp_timer_get_time() / 1000));
    if (result == BUS_TASK_OK) {
        result = bus_task_esp_start(&m1->worker, &m1->bus,
                                    tskIDLE_PRIORITY + 1u, M1_BUS_STACK_BYTES);
    }
    if (result != BUS_TASK_OK) {
        (void)uart_driver_delete(UART_NUM_1);
        free(m1);
        ESP_LOGW(TAG, "M1 acquisition startup failed with %s", bus_task_status_str(result));
        return NULL;
    }
    /* The acquisition worker owns the allocation for the lifetime of this boot. */
    ESP_LOGI(TAG, "M1 read-only acquisition started with RAM replay");
    return m1;
}
#endif

void app_main(void)
{
    /* 1. field-bus safety first: DE pins low before any other driver */
    board_gpio_safe_init();

    /* 2. NVS: never erase on init failure (design §9.4). A full/incompatible
     * NVS partition boots DEGRADED: maintenance RPC still works (RAM state),
     * config/OTA state is unavailable until resolved via maintenance. */
    esp_err_t nvs_err = nvs_flash_init();
    if (nvs_err != ESP_OK) {
        ESP_LOGE(TAG, "nvs_flash_init failed: %s - degraded boot (no erase "
                      "fallback per design 9.4)", esp_err_to_name(nvs_err));
    }

    /* 3. durable state + identity */
    if (nvs_err == ESP_OK) {
        ota_state_init();
        config_store_init();
        layout_detect_init();
        maint_auth_init();
    }
    ESP_LOGI(TAG, "boot: fw=%s board=%s layout=%s nvs=%s",
             esp_app_get_description()->version, CONFIG_FW_BOARD_ID,
             layout_detect_name() != NULL ? layout_detect_name() : "unknown",
             esp_err_to_name(nvs_err));

    bool has_cfg = false;
#ifdef CONFIG_FW_M1_ACQUISITION
    bool m1_local_ready = false;
#endif
    if (nvs_err == ESP_OK) {
        config_store_load(&s_cfg, &has_cfg);
        if (has_cfg) {
            ESP_LOGI(TAG, "config rev=%u gateway=%s", s_cfg.revision,
                     s_cfg.gateway_id);
        } else {
            ESP_LOGW(TAG, "no committed config: factory/maintenance boot");
        }
    }

    /* 4. USB maintenance RPC - available in every boot shape, including
     * unconfigured and degraded (default boot stays maintainable and never
     * contacts any example network) */
    maint_rpc_start();

    /* 5. OTA worker (no-op until WiFi+config; queue reports needs its
     * device_id filled, so start it before the confirmation step) */
    ota_worker_start(nvs_err == ESP_OK && has_cfg ? &s_cfg : NULL);

    /* 6. pending-image confirmation BEFORE network init (design §9.1, §16.4):
     * this must not wait for AP/NTP/broker. */
    const esp_partition_t *running = esp_ota_get_running_partition();
    esp_ota_img_states_t img_state = ESP_OTA_IMG_UNDEFINED;
    bool have_state =
        esp_ota_get_state_partition(running, &img_state) == ESP_OK;

    ota_attempt_rec_t att;
    memset(&att, 0, sizeof(att));
    ota_state_get_attempt(&att);
    bool has_att = att.stage != OTA_STAGE_NONE && att.attempt_id[0] != '\0';

    if (nvs_err == ESP_OK && has_att &&
        strcmp(running->label, att.target_label) != 0 &&
        att.stage >= OTA_STAGE_SWITCHED) {
        /* old slot + switched record = rollback already happened */
        handle_rollback(&att, running);
    } else if (have_state && img_state == ESP_OTA_IMG_PENDING_VERIFY) {
        /* new image awaiting local confirmation; local selftest only */
        selfcheck_result_t sc =
            selfcheck_run(nvs_err == ESP_OK && has_cfg ? &s_cfg : NULL);
        selfcheck_log(&sc);
        esp_err_t ce = ESP_OK;
        confirm_action_t action =
            confirm_policy_decide(sc.all_ok, sc.all_ok ? (int)ESP_OK : 0);
        if (action == CONFIRM_CONFIRMED) {
            ce = esp_ota_mark_app_valid_cancel_rollback();
            if (ce != ESP_OK) {
                /* the durable mark failed: do NOT advance the stage and do
                 * NOT report "applied" (T2-R1 #4) */
                action = CONFIRM_MARK_FAILED;
            }
        }
        if (action == CONFIRM_CONFIRMED) {
#ifdef CONFIG_FW_M1_ACQUISITION
            m1_local_ready = true;
#endif
            ESP_LOGI(TAG, "new image %s CONFIRMED (cancel_rollback=%s)",
                     has_att ? att.version : esp_app_get_description()->version,
                     esp_err_to_name(ce));
            if (has_att) {
                ota_state_set_stage(OTA_STAGE_CONFIRMED);
                ota_worker_queue_report(att.attempt_id, att.release_id,
                                        att.version, "applied", running->label,
                                        att.target_label, att.old_version,
                                        NULL, NULL);
                maint_rpc_eventf("i", "update to %s applied+confirmed",
                                 att.version);
            }
        } else if (action == CONFIRM_MARK_FAILED) {
            /* Keep the recoverable state: the image stays PENDING_VERIFY so
             * the bootloader rolls back on the next boot and the attempt
             * record stays at SWITCHED, so the next boot's rollback handling
             * still fires. Report the truth instead of "applied". */
            ESP_LOGE(TAG, "cancel_rollback FAILED (%s) - image stays pending, "
                     "will roll back on next boot",
                     esp_err_to_name(ce));
            maint_rpc_eventf("e", "confirm failed (%s): image stays pending",
                             esp_err_to_name(ce));
            if (has_att) {
                ota_worker_queue_report(att.attempt_id, att.release_id,
                                        att.version, "failed", running->label,
                                        att.target_label, att.old_version,
                                        "CONFIRM_FAILED",
                                        "cancel_rollback failed; image remains "
                                        "pending-verify and will roll back");
            }
        } else {
            /* local failure: mark invalid; bootloader rolls back on reboot */
            maint_rpc_eventf("e", "selftest failed on new image: rollback");
            ESP_LOGE(TAG, "selftest FAILED on pending image - rollback");
            esp_ota_mark_app_invalid_rollback_and_reboot();
            /* never reached on success; defensive hang */
            for (;;) {
                vTaskDelay(portMAX_DELAY);
            }
        }
    }

    /* 7. informational selfcheck on the normal boot path; failures log but
     * do not reboot-loop (maintenance access takes priority) */
    if (!(nvs_err == ESP_OK && has_att &&
          strcmp(running->label, att.target_label) != 0 &&
          att.stage >= OTA_STAGE_SWITCHED) &&
        !(have_state && img_state == ESP_OTA_IMG_PENDING_VERIFY)) {
        if (nvs_err == ESP_OK) {
            selfcheck_result_t sc = selfcheck_run(has_cfg ? &s_cfg : NULL);
            selfcheck_log(&sc);
#ifdef CONFIG_FW_M1_ACQUISITION
            m1_local_ready = sc.all_ok;
#endif
            if (!sc.all_ok) {
                maint_rpc_eventf("w", "selfcheck reported failures");
            }
        }
    }

    /* 8. network: async, strictly after the pending-image decision */
    net_link_start(nvs_err == ESP_OK && has_cfg ? &s_cfg : NULL);

#ifdef CONFIG_FW_M1_ACQUISITION
    m1_acquisition_t *m1 = m1_local_ready && has_cfg ? m1_acquisition_start(&s_cfg) : NULL;
    if (m1 != NULL) {
#ifdef REVC_MQTT_ENABLED
        if (m1->samples != NULL) {
            m1_run_mqtt(m1);
        }
#endif
        /* Keep the bus wrapper's owner valid for the acquisition lifetime. */
        for (;;) {
            vTaskSuspend(NULL);
        }
    }
#endif

    /* app_main returns; workers/RPC tasks carry the runtime. */
}
