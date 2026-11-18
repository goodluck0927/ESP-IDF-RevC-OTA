/* Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "gateway_mqtt_runtime_esp.h"

#define CONNECT_TIMEOUT_MS 5000u
#define SUBACK_TIMEOUT_MS 3000u
#define NO_CHALLENGE_TIMEOUT_MS 15000u
#define ANNOUNCEMENT_INTERVAL_MS 4000u
#define STATUS_HEARTBEAT_INTERVAL_MS 500u
#define STATUS_ACK_TIMEOUT_MS 2000u
#define CONNECTION_STABLE_MS 30000u

_Static_assert(GSW_REQUEST_MAX_BYTES <= GATEWAY_MQTT_COMMAND_MAX,
               "MQTT command buffer must fit the status request");
_Static_assert(GSW_STATUS_MAX_BYTES <= GATEWAY_MQTT_PAYLOAD_MAX,
               "MQTT payload buffer must fit the status response");
_Static_assert(TELEMETRY_JSON_MAX_BYTES <= GATEWAY_MQTT_PAYLOAD_MAX,
               "MQTT payload buffer must fit telemetry");

static const gw_pump_config_t send_config = {
    .ack_timeout_ms = 2000u,
    .retry_backoff_ms = 250u,
    .replay_round_interval_ms = 1000u,
    /* Eight owners sustain the measured ~10 msg/s demand while bounding how
     * many telemetry writes may precede a status heartbeat. */
    .inflight_window = 8u,
};

static const uint32_t backoff_ms[] = { 1000u, 2000u, 4000u, 8000u, 15000u };

/* Status has its own explicitly routed publication. The pipeline currently
 * has only a telemetry producer. Later control/health routes need their own
 * topic mapping before enabling producers on those lanes. */
static bool submit_telemetry(void *ctx, const uint8_t *data, size_t len,
                             const gw_pump_msg_info_t *msg, uint16_t *packet_id)
{
    gateway_mqtt_runtime_esp_t *runtime = ctx;
    if (msg->kind == TD_KIND_REALTIME && msg->class_tag != TD_CLASS_LIVE) {
        return false;
    }
    return gateway_mqtt_esp_publish(&runtime->wire, GATEWAY_MQTT_TELEMETRY_TOPIC,
                                    data, len, packet_id) == ESP_OK;
}

bool gateway_mqtt_runtime_init(gateway_mqtt_runtime_esp_t *runtime,
                               telemetry_pipeline_t *pipeline,
                               const gateway_mqtt_runtime_config_t *config)
{
    if (runtime == NULL || pipeline == NULL || config == NULL ||
        runtime->pipeline != NULL || !pipeline->capture.initialized ||
        config->firmware_version == NULL || config->reset_reason == NULL) {
        return false;
    }
    runtime->pipeline = pipeline;
    runtime->cfg = *config;
    runtime->state = GATEWAY_MQTT_WAIT_NETWORK;
    pipeline->link_online = false;
    return true;
}

static void pace_reconnect(gateway_mqtt_runtime_esp_t *runtime, uint64_t now_ms)
{
    const uint32_t delay = backoff_ms[runtime->backoff_index];
    runtime->reconnect_at_ms = now_ms > UINT64_MAX - delay ? UINT64_MAX : now_ms + delay;
    if ((size_t)runtime->backoff_index + 1u < sizeof backoff_ms / sizeof backoff_ms[0]) {
        ++runtime->backoff_index;
    }
}

esp_err_t gateway_mqtt_runtime_stop(gateway_mqtt_runtime_esp_t *runtime, uint64_t now_ms)
{
    if (runtime == NULL || runtime->pipeline == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    if (runtime->state == GATEWAY_MQTT_WAIT_NETWORK || runtime->state == GATEWAY_MQTT_EXHAUSTED) {
        return ESP_OK;
    }
    if (runtime->state != GATEWAY_MQTT_RETIRING) {
        (void)gw_pump_on_disconnect(&runtime->pump, runtime->generation);
        runtime->pipeline->link_online = false;
        runtime->pending_reply = false;
        runtime->status_id = 0u;
        runtime->announced = false;
        runtime->status_is_reply = false;
        runtime->state = GATEWAY_MQTT_RETIRING;
        pace_reconnect(runtime, now_ms);
    }
    const esp_err_t closed = gateway_mqtt_esp_close(&runtime->wire);
    if (closed == ESP_OK) {
        runtime->state = GATEWAY_MQTT_WAIT_NETWORK;
    }
    return closed;
}

static void open_session(gateway_mqtt_runtime_esp_t *runtime, uint64_t now_ms)
{
    if (runtime->generation == UINT32_MAX) {
        runtime->state = GATEWAY_MQTT_EXHAUSTED;
        return;
    }
    ++runtime->generation;
    const gw_pump_status_t bound = gw_pump_start(&runtime->pump, runtime->pipeline,
        &send_config, submit_telemetry, runtime, runtime->generation);
    if (bound != GW_PUMP_OK) {
        runtime->state = GATEWAY_MQTT_EXHAUSTED;
        return;
    }
    runtime->state = GATEWAY_MQTT_CONNECTING;
    runtime->phase_started_ms = now_ms;
    if (gateway_mqtt_esp_open(&runtime->wire, &runtime->cfg.wire, runtime->generation) != ESP_OK) {
        (void)gateway_mqtt_runtime_stop(runtime, now_ms);
    }
}

static uint64_t count_with_limit(uint64_t first, uint64_t second)
{
    if (first > GSW_JS_MAX || second > GSW_JS_MAX - first) {
        return GSW_JS_MAX;
    }
    return first + second;
}

static bool send_status(gateway_mqtt_runtime_esp_t *runtime, uint64_t now_ms,
                        uint64_t utc_ms, const gateway_mqtt_diagnostics_t *diagnostics, bool replying)
{
    telemetry_pipeline_t *pipeline = runtime->pipeline;
    tx_queue_stats_t queue;
    td_stats_t delivery;
    uint64_t sequence;
    if (tx_queue_stats(&pipeline->queue, now_ms, &queue) != TX_QUEUE_OK ||
        td_stats(&pipeline->delivery, now_ms, &delivery) != TD_OK ||
        !telemetry_seq_next(&pipeline->seq, &sequence)) {
        return false;
    }
    const gsw_status_input_t status = {
        .gateway_id = pipeline->capture.cfg.gateway_id,
        .boot_id = pipeline->capture.cfg.boot_id,
        .seq = sequence,
        .uptime_ms = now_ms,
        .clock_synced = true,
        .timestamp_ms = utc_ms,
        .wifi_rssi = diagnostics->wifi_rssi,
        .free_heap = diagnostics->free_heap,
        .firmware_version = runtime->cfg.firmware_version,
        .profile_version = pipeline->capture.cfg.profile_version,
        .read_failures = diagnostics->read_failures,
        .cache_depth = delivery.cache_depth,
        .dropped_samples = count_with_limit(
            count_with_limit(diagnostics->dropped_samples,
                             delivery.evicted_oldest_total),
            delivery.drops_total),
        .reset_reason = runtime->cfg.reset_reason,
        .queue_depth = queue.depth,
        .queue_oldest_age_ms = queue.oldest_age_ms,
        .has_reply_to = replying,
        .heartbeat = !replying && runtime->state == GATEWAY_MQTT_READY,
        .reply_to = replying ? runtime->pending.command_id : NULL,
    };
    size_t len;
    if (gsw_encode_status(&status, runtime->status_payload,
                          sizeof runtime->status_payload, &len) != GSW_OK ||
        gateway_mqtt_esp_publish(&runtime->wire, GATEWAY_MQTT_STATUS_TOPIC,
                                 (const uint8_t *)runtime->status_payload, len,
                                 &runtime->status_id) != ESP_OK) {
        return false;
    }
    runtime->status_sent_ms = now_ms;
    runtime->status_is_reply = replying;
    if (replying) {
        runtime->pending_reply = false;
    } else if (runtime->state == GATEWAY_MQTT_WAIT_CHALLENGE) {
        runtime->announced = true;
        runtime->announcement_sent_ms = now_ms;
    }
    return true;
}

static bool process_event(gateway_mqtt_runtime_esp_t *runtime, const gateway_mqtt_event_t *event,
                          uint64_t now_ms, uint64_t utc_ms)
{
    if (event->generation != runtime->generation) {
        return true;
    }
    switch (event->kind) {
    case GATEWAY_MQTT_CONNECTED:
        if (runtime->state != GATEWAY_MQTT_CONNECTING ||
            gateway_mqtt_esp_subscribe(&runtime->wire) != ESP_OK) {
            return false;
        }
        runtime->state = GATEWAY_MQTT_SUBSCRIBING;
        runtime->phase_started_ms = now_ms;
        return true;
    case GATEWAY_MQTT_SUBACK:
        if (runtime->state != GATEWAY_MQTT_SUBSCRIBING) {
            return false;
        }
        runtime->state = GATEWAY_MQTT_WAIT_CHALLENGE;
        runtime->phase_started_ms = now_ms;
        return true;
    case GATEWAY_MQTT_COMMAND:
        if (runtime->state != GATEWAY_MQTT_WAIT_CHALLENGE && runtime->state != GATEWAY_MQTT_READY) {
            return true;
        }
        /* The ESP transport delivers only the subscribed commands topic. */
        if (gsw_parse_request_status(event->bytes, event->len,
            runtime->pipeline->capture.cfg.gateway_id, NULL, NULL, event->retained,
            true, utc_ms, &runtime->pending) == GSW_OK) {
            runtime->pending_reply = true;
        }
        return true;
    case GATEWAY_MQTT_PUBACK:
        if (runtime->status_id != 0u && event->packet_id == runtime->status_id) {
            runtime->status_id = 0u;
            if (event->reason_code != 0u && (event->reason_code != 0x10u || runtime->status_is_reply)) {
                return false;
            }
            if (runtime->state == GATEWAY_MQTT_WAIT_CHALLENGE && runtime->status_is_reply) {
                if (gw_pump_ready(&runtime->pump, now_ms) != GW_PUMP_OK) {
                    return false;
                }
                runtime->state = GATEWAY_MQTT_READY;
                runtime->ready_since_ms = now_ms;
            }
            /* Rephase after a late status ACK so telemetry gets a turn even
             * when a single status occupied more than one heartbeat period. */
            if (runtime->state == GATEWAY_MQTT_READY &&
                now_ms - runtime->status_sent_ms >= STATUS_HEARTBEAT_INTERVAL_MS) {
                runtime->status_sent_ms = now_ms;
            }
        } else if (runtime->state == GATEWAY_MQTT_READY) {
            const gw_pump_status_t result = gw_pump_on_puback(&runtime->pump,
                event->generation, event->packet_id, event->reason_code >= 0x80u, now_ms);
            return result == GW_PUMP_ACK_CONFIRMED ||
                   result == GW_PUMP_ACK_NEGATIVE ||
                   result == GW_PUMP_ACK_STALE;
        }
        return true;
    case GATEWAY_MQTT_LOST:
        return false;
    }
    return false;
}

static bool phase_timed_out(const gateway_mqtt_runtime_esp_t *runtime, uint64_t now_ms)
{
    const uint64_t age = now_ms - runtime->phase_started_ms;
    return (runtime->state == GATEWAY_MQTT_CONNECTING && age >= CONNECT_TIMEOUT_MS) ||
           (runtime->state == GATEWAY_MQTT_SUBSCRIBING && age >= SUBACK_TIMEOUT_MS) ||
           (runtime->state == GATEWAY_MQTT_WAIT_CHALLENGE && age >= NO_CHALLENGE_TIMEOUT_MS) ||
           (runtime->status_id != 0u && now_ms - runtime->status_sent_ms >= STATUS_ACK_TIMEOUT_MS);
}

gateway_mqtt_runtime_state_t gateway_mqtt_runtime_step(
    gateway_mqtt_runtime_esp_t *runtime, uint64_t now_ms, bool network_ready,
    uint64_t utc_ms, const gateway_mqtt_diagnostics_t *diagnostics)
{
    if (runtime == NULL || runtime->pipeline == NULL) {
        return GATEWAY_MQTT_EXHAUSTED;
    }
    if (now_ms < runtime->last_step_ms) {
        (void)gateway_mqtt_runtime_stop(runtime, runtime->last_step_ms);
        return runtime->state;
    }
    runtime->last_step_ms = now_ms;
    if (runtime->state == GATEWAY_MQTT_RETIRING || !network_ready ||
        diagnostics == NULL || utc_ms > GSW_JS_MAX) {
        (void)gateway_mqtt_runtime_stop(runtime, now_ms);
        return runtime->state;
    }
    if (runtime->state == GATEWAY_MQTT_WAIT_NETWORK && now_ms >= runtime->reconnect_at_ms) {
        open_session(runtime, now_ms);
    }
    if (runtime->state == GATEWAY_MQTT_WAIT_NETWORK || runtime->state == GATEWAY_MQTT_EXHAUSTED ||
        runtime->state == GATEWAY_MQTT_RETIRING) {
        return runtime->state;
    }
    if (phase_timed_out(runtime, now_ms)) {
        (void)gateway_mqtt_runtime_stop(runtime, now_ms);
        return runtime->state;
    }
    gateway_mqtt_event_t event;
    for (size_t i = 0;
         i < GATEWAY_MQTT_ACK_EVENT_CAPACITY + GATEWAY_MQTT_EVENT_CAPACITY &&
         gateway_mqtt_esp_take(&runtime->wire, &event); ++i) {
        if (!process_event(runtime, &event, now_ms, utc_ms)) {
            (void)gateway_mqtt_runtime_stop(runtime, now_ms);
            return runtime->state;
        }
    }
    if (phase_timed_out(runtime, now_ms)) {
        (void)gateway_mqtt_runtime_stop(runtime, now_ms);
        return runtime->state;
    }
    if (runtime->pending_reply && utc_ms > runtime->pending.expires_at_ms) {
        runtime->pending_reply = false;
    }
    const bool announce = runtime->state == GATEWAY_MQTT_WAIT_CHALLENGE &&
                          (!runtime->announced || now_ms - runtime->announcement_sent_ms >= ANNOUNCEMENT_INTERVAL_MS);
    const bool heartbeat = runtime->state == GATEWAY_MQTT_READY &&
                           now_ms - runtime->status_sent_ms >= STATUS_HEARTBEAT_INTERVAL_MS;
    if (runtime->wire.status_packet_id == 0u &&
        (runtime->pending_reply || announce || heartbeat)) {
        if (!send_status(runtime, now_ms, utc_ms, diagnostics, runtime->pending_reply)) {
            (void)gateway_mqtt_runtime_stop(runtime, now_ms);
        }
        return runtime->state;
    }
    if (runtime->state == GATEWAY_MQTT_READY) {
        if (now_ms - runtime->ready_since_ms >= CONNECTION_STABLE_MS) {
            runtime->backoff_index = 0u;
        }
        for (size_t i = 0; i < GATEWAY_MQTT_TELEMETRY_WINDOW_MAX; ++i) {
            const gw_pump_status_t step = gw_pump_tick(&runtime->pump, now_ms);
            if (step == GW_PUMP_TIMEOUT_RETAINED || step == GW_PUMP_ERR_FAIL_CLOSED ||
                step == GW_PUMP_ERR_STATE || step == GW_PUMP_ERR_TIME) {
                (void)gateway_mqtt_runtime_stop(runtime, now_ms);
                break;
            }
            if (step != GW_PUMP_SENT) {
                break;
            }
        }
    }
    return runtime->state;
}
