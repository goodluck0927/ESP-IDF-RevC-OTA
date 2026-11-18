/* Shared, caller-owned W4 acquisition and delivery state.
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_TELEMETRY_PIPELINE_H
#define FW_TELEMETRY_PIPELINE_H

#include "telemetry_capture.h"
#include "telemetry_delivery.h"

/* Selector tag for the independent tx_queue safety slot. */
#define TELEMETRY_PIPELINE_CLASS_SAFETY 3u

typedef struct {
    const char *gateway_id;
    const char *boot_id;
    const char *profile_version;
    telemetry_time_map_fn time_map;
    void *time_ctx;
    uint8_t *queue_pool;
    size_t queue_bytes;
    size_t queue_records;
    uint8_t *replay_pool;
    size_t replay_bytes;
    size_t replay_records;
    uint8_t *inflight_pool;
    size_t inflight_bytes;
} telemetry_pipeline_config_t;

/* Bind telemetry_capture_sink to &capture in bus_task_init. Set link_online
 * based on MQTT session readiness. Use delivery for select and PUBACK and
 * seq for status/inventory. One owner serializes all operations and copies
 * selected payloads before giving them to another task. State, strings and
 * the three disjoint pools must outlive use and stay at fixed addresses. */
typedef struct {
    bool link_online;
    telemetry_seq_t seq;
    tx_queue_t queue;
    telemetry_capture_t capture;
    td_t delivery;
} telemetry_pipeline_t;

/* Start offline. Each byte pool must hold at least one maximum-size record.
 * Call only with quiescent state. Invalid arguments leave it untouched. */
bool telemetry_pipeline_init(telemetry_pipeline_t *pipeline,
                             const telemetry_pipeline_config_t *config);

#endif
