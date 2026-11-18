/* Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_GATEWAY_MQTT_RUNTIME_ESP_H
#define FW_GATEWAY_MQTT_RUNTIME_ESP_H

#include "gateway_mqtt_esp.h"
#include "gateway_send_pump.h"
#include "gateway_status_wire.h"

typedef enum {
    GATEWAY_MQTT_WAIT_NETWORK,
    GATEWAY_MQTT_CONNECTING,
    GATEWAY_MQTT_SUBSCRIBING,
    GATEWAY_MQTT_WAIT_CHALLENGE,
    GATEWAY_MQTT_READY,
    GATEWAY_MQTT_RETIRING,
    GATEWAY_MQTT_EXHAUSTED,
} gateway_mqtt_runtime_state_t;

typedef struct {
    gateway_mqtt_esp_config_t wire;
    const char *reset_reason;
    const char *firmware_version;
} gateway_mqtt_runtime_config_t;

typedef struct {
    int32_t wifi_rssi;
    uint64_t free_heap;
    uint64_t read_failures;
    uint64_t dropped_samples;
} gateway_mqtt_diagnostics_t;

/* Fresh, zeroed storage. The runtime and sample capture must share one owner
 * task. Use a separate bounded mailbox between the UART owner and this task.
 * Caller-owned config strings and the initialized pipeline must stay valid. */
typedef struct {
    gateway_mqtt_esp_t wire;
    gw_pump_t pump;
    telemetry_pipeline_t *pipeline;
    gateway_mqtt_runtime_config_t cfg;
    gateway_mqtt_runtime_state_t state;
    uint32_t generation;
    uint8_t backoff_index;
    uint64_t reconnect_at_ms;
    uint64_t phase_started_ms;
    uint64_t ready_since_ms;
    uint64_t last_step_ms;
    uint64_t status_sent_ms;
    uint64_t announcement_sent_ms;
    gsw_request_t pending;
    bool pending_reply;
    bool announced;
    bool status_is_reply;
    uint16_t status_id;
    char status_payload[GSW_STATUS_MAX_BYTES];
} gateway_mqtt_runtime_esp_t;

bool gateway_mqtt_runtime_init(gateway_mqtt_runtime_esp_t *runtime,
                               telemetry_pipeline_t *pipeline,
                               const gateway_mqtt_runtime_config_t *config);

/* One owner-side step. now_ms is monotonic uptime, utc_ms is trusted UTC only
 * when network_ready is true. Run steps even while offline. Status replies
 * share the capture sequence and precede new telemetry submissions. After
 * confirmation, send a status snapshot every 500 ms when the wire is free.
 * A busy wire coalesces missed periods into one snapshot. A late status ACK
 * rephases the period to leave room for telemetry. Network teardown may block
 * until the SDK task stops, so keep it off the UART task. */
gateway_mqtt_runtime_state_t gateway_mqtt_runtime_step(
    gateway_mqtt_runtime_esp_t *runtime, uint64_t now_ms, bool network_ready,
    uint64_t utc_ms, const gateway_mqtt_diagnostics_t *diagnostics);

/* Quiesce and retire the owned transport. If SDK teardown fails, retry stop
 * with the same live object. Later steps can reopen after the backoff. */
esp_err_t gateway_mqtt_runtime_stop(gateway_mqtt_runtime_esp_t *runtime, uint64_t now_ms);

#endif
