/* Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "telemetry_pipeline.h"

static td_sel_result_t pop_next(void *user, uint8_t *out, size_t cap,
                                size_t *out_len, uint8_t *out_class)
{
    tx_queue_t *queue = user;
    tx_queue_status_t result = tx_queue_safety_dequeue(queue, out, cap,
                                                       out_len, NULL);
    if (result == TX_QUEUE_OK) {
        *out_class = TELEMETRY_PIPELINE_CLASS_SAFETY;
        return TD_SEL_POPPED;
    }
    if (result != TX_QUEUE_ERR_EMPTY) {
        return TD_SEL_ERROR;
    }

    tx_queue_prio_t priority;
    result = tx_queue_dequeue(queue, out, cap, out_len, NULL, &priority);
    if (result == TX_QUEUE_OK) {
        *out_class = priority == TX_QUEUE_PRIO_CONTROL ? TD_CLASS_CONTROL
                                                      : TD_CLASS_LIVE;
        return TD_SEL_POPPED;
    }
    return result == TX_QUEUE_ERR_EMPTY ? TD_SEL_EMPTY : TD_SEL_ERROR;
}

static telemetry_capture_cache_result_t store_replay(void *user,
                                                       const uint8_t *data,
                                                       size_t len,
                                                       uint64_t captured_ms)
{
    td_status_t result = td_cache_store(user, data, len, captured_ms);
    if (result == TD_OK) {
        return TELEMETRY_CAPTURE_CACHE_OK;
    }
    return result == TD_ERR_CACHE_PROTECTED ? TELEMETRY_CAPTURE_CACHE_FULL
                                            : TELEMETRY_CAPTURE_CACHE_ERROR;
}

bool telemetry_pipeline_init(telemetry_pipeline_t *pipeline,
                             const telemetry_pipeline_config_t *config)
{
    if (pipeline == NULL || config == NULL ||
        config->gateway_id == NULL || config->gateway_id[0] == '\0' ||
        config->boot_id == NULL || config->boot_id[0] == '\0' ||
        config->profile_version == NULL || config->profile_version[0] == '\0' ||
        config->queue_pool == NULL || config->queue_bytes < TD_ENTRY_MAX_BYTES ||
        config->queue_records == 0u || config->queue_records > TX_QUEUE_MAX_RECORDS ||
        config->replay_pool == NULL || config->replay_bytes < TD_ENTRY_MAX_BYTES ||
        config->replay_records == 0u || config->replay_records > TD_MAX_ENTRIES ||
        config->inflight_pool == NULL || config->inflight_bytes < TD_ENTRY_MAX_BYTES) {
        return false;
    }

    const td_init_t delivery_config = {
        .cache_pool = config->replay_pool,
        .cache_pool_size = config->replay_bytes,
        .entry_cap = config->replay_records,
        .live_pool = config->inflight_pool,
        .live_pool_size = config->inflight_bytes,
        .selector = { .pop = pop_next, .user = &pipeline->queue },
    };
    const telemetry_capture_config_t capture_config = {
        .seq = &pipeline->seq,
        .gateway_id = config->gateway_id,
        .boot_id = config->boot_id,
        .profile_version = config->profile_version,
        .queue = &pipeline->queue,
        .link_online = &pipeline->link_online,
        .time_map = config->time_map,
        .time_ctx = config->time_ctx,
        .offline = store_replay,
        .offline_ctx = &pipeline->delivery,
    };
    pipeline->link_online = false;
    telemetry_seq_init(&pipeline->seq);
    return tx_queue_init(&pipeline->queue, config->queue_pool,
                         config->queue_bytes, config->queue_records) == TX_QUEUE_OK &&
           td_init(&pipeline->delivery, &delivery_config) == TD_OK &&
           telemetry_capture_init(&pipeline->capture, &capture_config) == TELEMETRY_CAPTURE_OK;
}
