/* Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include <stdio.h>
#include <string.h>

#include "telemetry_pipeline.h"

#define CHECK(expr) do { if (!(expr)) { \
    fprintf(stderr, "line %d: %s\n", __LINE__, #expr); return 1; \
} } while (0)

static telemetry_pipeline_t pipeline;
static uint8_t queue_pool[TELEMETRY_JSON_MAX_BYTES];
static uint8_t replay_pool[2u * TELEMETRY_JSON_MAX_BYTES];
static uint8_t inflight_pool[TELEMETRY_JSON_MAX_BYTES];

static bool contains(const td_msg_view_t *message, const char *text)
{
    const size_t len = strlen(text);
    for (size_t i = 0u; len <= message->len && i <= message->len - len; i++) {
        if (memcmp(message->bytes + i, text, len) == 0) {
            return true;
        }
    }
    return false;
}

int main(void)
{
    telemetry_pipeline_config_t config = {
        .gateway_id = "synthetic-w4-gw",
        .boot_id = "0123456789abcdef",
        .profile_version = "1.0.0",
        .queue_pool = queue_pool,
        .queue_bytes = sizeof(queue_pool),
        .queue_records = 2u,
        .replay_pool = replay_pool,
        .replay_bytes = sizeof(replay_pool),
        .replay_records = 2u,
        .inflight_pool = inflight_pool,
        .inflight_bytes = sizeof(inflight_pool),
    };
    bus_task_sample_t sample = {
        .endpoint = 0u, .channel = 2u, .addr = 1u,
        .driver = SENSOR_DRIVER_MT_LIGHT, .seq = 50u,
        .captured_ms = 100u, .completed_ms = 101u,
        .accepted_interval_ms = 200u, .raw = { 500u }, .raw_count = 1u,
        .sample = { .valid = true, .quality = SENSOR_OK,
                    .fields = SENSOR_FIELD_LIGHT, .lux = 500u },
    };
    td_msg_view_t message;
    td_stats_t stats;
    uint64_t status_seq;
    uint8_t history[TELEMETRY_JSON_MAX_BYTES];
    size_t history_len;
    const uint8_t control[] = "control";
    const uint8_t safety[] = "safety";

    CHECK(telemetry_pipeline_init(&pipeline, &config));
    CHECK(!pipeline.link_online);
    CHECK(telemetry_capture_sink(&pipeline.capture, &sample) == BUS_TASK_SINK_OK);
    CHECK(telemetry_seq_next(&pipeline.seq, &status_seq) && status_seq == 2u);
    CHECK(td_select(&pipeline.delivery, 102u, &message) == TD_OK);
    CHECK(message.class_tag == TD_CLASS_REPLAY);
    CHECK(contains(&message, "\"seq\":1,") && contains(&message, "\"uptime_ms\":100,"));
    CHECK(contains(&message, "\"replayed\":true") && contains(&message, "\"timestamp_ms\":null"));
    history_len = message.len;
    CHECK(history_len <= sizeof history);
    memcpy(history, message.bytes, history_len);
    CHECK(td_submit_send(&pipeline.delivery, 7u, 1u, 102u) == TD_OK);

    pipeline.link_online = true;
    sample.captured_ms = 200u;
    sample.completed_ms = 201u;
    CHECK(telemetry_capture_sink(&pipeline.capture, &sample) == BUS_TASK_SINK_OK);
    CHECK(tx_queue_enqueue(&pipeline.queue, TX_QUEUE_PRIO_CONTROL, control,
                           sizeof(control), 202u) == TX_QUEUE_OK);
    CHECK(tx_queue_safety_enqueue(&pipeline.queue, safety, sizeof(safety), 203u) == TX_QUEUE_OK);
    sample.captured_ms = 203u;
    sample.completed_ms = 204u;
    CHECK(telemetry_capture_sink(&pipeline.capture, &sample) == BUS_TASK_SINK_OK);
    CHECK(pipeline.capture.stats.live_full_handoffs == 1u);
    CHECK(td_select(&pipeline.delivery, 204u, &message) == TD_ERR_INFLIGHT_BUSY);
    CHECK(td_inflight_timeout(&pipeline.delivery) == TD_TIMEOUT_RETAINED);
    CHECK(td_stats(&pipeline.delivery, 204u, &stats) == TD_OK && stats.cache_depth == 2u);

    CHECK(td_select(&pipeline.delivery, 204u, &message) == TD_OK);
    CHECK(message.class_tag == TELEMETRY_PIPELINE_CLASS_SAFETY &&
          message.len == sizeof safety && memcmp(message.bytes, safety, sizeof safety) == 0);
    CHECK(td_submit_send(&pipeline.delivery, 7u, 2u, 204u) == TD_OK);
    CHECK(td_puback(&pipeline.delivery, 1u, 7u, false) == TD_ACK_STALE);
    CHECK(td_puback(&pipeline.delivery, 2u, 7u, false) == TD_ACK_CONFIRMED);

    CHECK(td_select(&pipeline.delivery, 205u, &message) == TD_OK);
    CHECK(message.class_tag == TD_CLASS_CONTROL && message.len == sizeof control &&
          memcmp(message.bytes, control, sizeof control) == 0);
    CHECK(td_submit_send(&pipeline.delivery, 8u, 2u, 205u) == TD_OK);
    CHECK(td_puback(&pipeline.delivery, 2u, 8u, false) == TD_ACK_CONFIRMED);

    CHECK(td_select(&pipeline.delivery, 206u, &message) == TD_OK);
    CHECK(message.class_tag == TD_CLASS_LIVE && contains(&message, "\"seq\":3,") &&
          contains(&message, "\"uptime_ms\":200,") && contains(&message, "\"replayed\":false"));
    CHECK(td_submit_send(&pipeline.delivery, 9u, 2u, 206u) == TD_OK);
    CHECK(td_puback(&pipeline.delivery, 2u, 9u, false) == TD_ACK_CONFIRMED);

    CHECK(td_select(&pipeline.delivery, 207u, &message) == TD_OK);
    CHECK(message.class_tag == TD_CLASS_REPLAY && contains(&message, "\"seq\":1,") &&
          contains(&message, "\"uptime_ms\":100,") && contains(&message, "\"replayed\":true"));
    CHECK(message.len == history_len && memcmp(message.bytes, history, history_len) == 0);
    CHECK(td_submit_send(&pipeline.delivery, 10u, 2u, 207u) == TD_OK);
    CHECK(td_puback(&pipeline.delivery, 2u, 10u, true) == TD_ACK_NEGATIVE);
    CHECK(td_stats(&pipeline.delivery, 207u, &stats) == TD_OK && stats.cache_depth == 2u);
    CHECK(td_select(&pipeline.delivery, 208u, &message) == TD_OK);
    CHECK(contains(&message, "\"uptime_ms\":100,"));
    CHECK(td_submit_send(&pipeline.delivery, 11u, 2u, 208u) == TD_OK);
    CHECK(td_puback(&pipeline.delivery, 2u, 11u, false) == TD_ACK_CONFIRMED);
    CHECK(td_stats(&pipeline.delivery, 208u, &stats) == TD_OK && stats.cache_depth == 1u);
    CHECK(td_select(&pipeline.delivery, 209u, &message) == TD_OK);
    CHECK(message.class_tag == TD_CLASS_REPLAY && contains(&message, "\"seq\":4,") &&
          contains(&message, "\"uptime_ms\":203,") && contains(&message, "\"replayed\":true"));
    CHECK(td_submit_send(&pipeline.delivery, 12u, 2u, 209u) == TD_OK);
    CHECK(td_puback(&pipeline.delivery, 2u, 12u, false) == TD_ACK_CONFIRMED);
    CHECK(td_stats(&pipeline.delivery, 209u, &stats) == TD_OK && stats.cache_depth == 0u);

    puts("Telemetry pipeline integration passed (synthetic samples and ACK events)");
    return 0;
}
