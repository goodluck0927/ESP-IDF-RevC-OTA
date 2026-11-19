/* Serialized runtime test using a fake wire and the real codec and pipeline. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "gateway_mqtt_runtime_esp.h"

#define CHECK(condition) do { \
    if (!(condition)) { \
        fprintf(stderr, "line %d: %s\n", __LINE__, #condition); \
        exit(1); \
    } \
    ++checks; \
} while (0)

static unsigned checks;
static gateway_mqtt_event_t queued;
static bool wire_event_pending;
static unsigned opens, closes, subscribes, publishes;
static uint16_t next_pid;
static gateway_mqtt_publish_topic_t last_topic;
static uint8_t last_payload[GATEWAY_MQTT_PAYLOAD_MAX + 1u];
static size_t last_len;

esp_err_t gateway_mqtt_esp_open(gateway_mqtt_esp_t *wire,
                               const gateway_mqtt_esp_config_t *cfg,
                               uint32_t generation)
{
    (void)cfg;
    CHECK(generation > wire->generation);
    wire->generation = generation;
    next_pid = 1u;
    ++opens;
    return ESP_OK;
}

esp_err_t gateway_mqtt_esp_close(gateway_mqtt_esp_t *wire)
{
    wire->status_packet_id = 0u;
    wire->telemetry_count = 0u;
    wire_event_pending = false;
    ++closes;
    return ESP_OK;
}

esp_err_t gateway_mqtt_esp_subscribe(gateway_mqtt_esp_t *wire)
{
    (void)wire;
    ++subscribes;
    return ESP_OK;
}

esp_err_t gateway_mqtt_esp_publish(gateway_mqtt_esp_t *wire,
                                  gateway_mqtt_publish_topic_t topic,
                                  const uint8_t *bytes, size_t len, uint16_t *id)
{
    if (topic == GATEWAY_MQTT_STATUS_TOPIC) {
        CHECK(wire->status_packet_id == 0u);
    } else {
        CHECK(topic == GATEWAY_MQTT_TELEMETRY_TOPIC);
        CHECK(wire->telemetry_count < GATEWAY_MQTT_TELEMETRY_WINDOW_MAX);
    }
    CHECK(len <= GATEWAY_MQTT_PAYLOAD_MAX);
    last_topic = topic;
    last_len = len;
    memcpy(last_payload, bytes, len);
    last_payload[len] = 0u;
    *id = ++next_pid;
    if (topic == GATEWAY_MQTT_STATUS_TOPIC) {
        wire->status_packet_id = *id;
    } else {
        wire->telemetry_packet_ids[wire->telemetry_count++] = *id;
    }
    ++publishes;
    return ESP_OK;
}

bool gateway_mqtt_esp_take(gateway_mqtt_esp_t *wire, gateway_mqtt_event_t *event)
{
    if (!wire_event_pending) {
        return false;
    }
    *event = queued;
    if (queued.kind == GATEWAY_MQTT_PUBACK && queued.generation == wire->generation &&
        queued.packet_id == wire->status_packet_id) {
        wire->status_packet_id = 0u;
    } else if (queued.kind == GATEWAY_MQTT_PUBACK &&
               queued.generation == wire->generation) {
        size_t i;
        for (i = 0; i < wire->telemetry_count; ++i) {
            if (wire->telemetry_packet_ids[i] == queued.packet_id) {
                size_t j;
                for (j = i; j + 1u < wire->telemetry_count; ++j) {
                    wire->telemetry_packet_ids[j] =
                        wire->telemetry_packet_ids[j + 1u];
                }
                --wire->telemetry_count;
                break;
            }
        }
    }
    wire_event_pending = false;
    return true;
}

static void inject(gateway_mqtt_event_kind_t kind, uint32_t gen, uint16_t pid, uint8_t reason)
{
    CHECK(!wire_event_pending);
    queued = (gateway_mqtt_event_t){ .kind = kind, .generation = gen,
        .packet_id = pid, .reason_code = reason };
    wire_event_pending = true;
}

static void request(uint32_t gen, bool retained)
{
    static const char canonical[] = "{\"schema_version\":1,\"command_id\":\"12345678-1234-4234-9234-123456789abc\","
        "\"target_id\":\"gw-001\",\"target_boot_id\":null,\"command\":\"request_status\",\"params\":{},"
        "\"issued_at_ms\":1000,\"expires_at_ms\":4000,\"config_version\":null,\"lease_id\":null,\"source\":\"service\"}";
    inject(GATEWAY_MQTT_COMMAND, gen, 1u, 0u);
    queued.retained = retained;
    queued.len = sizeof canonical - 1u;
    memcpy(queued.bytes, canonical, queued.len);
}

static gateway_mqtt_runtime_esp_t runtime;
static telemetry_pipeline_t pipeline;
static uint8_t live[4096], replay[8192], inflight[1280];

static gateway_mqtt_runtime_state_t step(uint64_t now)
{
    const gateway_mqtt_diagnostics_t diag = { .wifi_rssi = -53, .free_heap = 45000 };
    return gateway_mqtt_runtime_step(&runtime, now, true, 1000u + now, &diag);
}

/* The wiring keeps eight telemetry owners in flight while leaving transport
 * capacity for the independent status lane. */
#define RUNTIME_TELEMETRY_WINDOW 8u

int main(void)
{
    td_stats_t stats;
    const telemetry_pipeline_config_t pipe_cfg = {
        .gateway_id = "gw-001", .boot_id = "0123456789abcdef", .profile_version = "1.0.0",
        .queue_pool = live, .queue_bytes = sizeof live, .queue_records = 16,
        .replay_pool = replay, .replay_bytes = sizeof replay, .replay_records = 32,
        .inflight_pool = inflight, .inflight_bytes = sizeof inflight,
    };
    const gateway_mqtt_runtime_config_t cfg = { .firmware_version = "0.1.0", .reset_reason = "TEST" };
    CHECK(telemetry_pipeline_init(&pipeline, &pipe_cfg));
    CHECK(gateway_mqtt_runtime_init(&runtime, &pipeline, &cfg));
    CHECK(step(0u) == GATEWAY_MQTT_CONNECTING);
    CHECK(opens == 1u && !pipeline.link_online && publishes == 0u);
    inject(GATEWAY_MQTT_CONNECTED, 1u, 0u, 0u);
    CHECK(step(1u) == GATEWAY_MQTT_SUBSCRIBING && subscribes == 1u);
    inject(GATEWAY_MQTT_SUBACK, 1u, 1u, 1u);
    CHECK(step(2u) == GATEWAY_MQTT_WAIT_CHALLENGE);
    CHECK(publishes == 1u && last_topic == GATEWAY_MQTT_STATUS_TOPIC);
    CHECK(strstr((const char *)last_payload, "reply_to") == NULL);
    CHECK(strstr((const char *)last_payload, "heartbeat") == NULL);
    inject(GATEWAY_MQTT_PUBACK, 1u, runtime.wire.status_packet_id, 0x10u);
    CHECK(step(3u) == GATEWAY_MQTT_WAIT_CHALLENGE && !pipeline.link_online);
    request(1u, true);
    CHECK(step(4u) == GATEWAY_MQTT_WAIT_CHALLENGE && publishes == 1u);
    request(1u, false);
    CHECK(step(5u) == GATEWAY_MQTT_WAIT_CHALLENGE && publishes == 2u);
    CHECK(strstr((const char *)last_payload, "12345678-1234-4234-9234-123456789abc") != NULL);
    CHECK(strstr((const char *)last_payload, "\"seq\":2") != NULL);
    inject(GATEWAY_MQTT_PUBACK, 1u, runtime.wire.status_packet_id, 0u);
    CHECK(step(6u) == GATEWAY_MQTT_READY && pipeline.link_online);
    CHECK(runtime.pump.cfg.inflight_window == RUNTIME_TELEMETRY_WINDOW);
    {
        uint8_t record[3];
        unsigned int i;
        for (i = 0u; i < RUNTIME_TELEMETRY_WINDOW; ++i) {
            record[0] = (uint8_t)i;
            record[1] = 0x5Au;
            record[2] = (uint8_t)~i;
            CHECK(tx_queue_enqueue(&pipeline.queue, TX_QUEUE_PRIO_LIVE,
                                   record, sizeof record, 6u) == TX_QUEUE_OK);
        }
        CHECK(step(7u) == GATEWAY_MQTT_READY);
        CHECK(publishes == 2u + RUNTIME_TELEMETRY_WINDOW);
        CHECK(last_topic == GATEWAY_MQTT_TELEMETRY_TOPIC);
        CHECK(runtime.wire.telemetry_count == RUNTIME_TELEMETRY_WINDOW);
        for (i = RUNTIME_TELEMETRY_WINDOW; i >= 1u; --i) {
            inject(GATEWAY_MQTT_PUBACK, 1u,
                   runtime.wire.telemetry_packet_ids[i - 1u], 0u);
            CHECK(step(8u) == GATEWAY_MQTT_READY);
        }
        CHECK(runtime.wire.telemetry_count == 0u);
        CHECK(td_stats(&pipeline.delivery, 8u, &stats) == TD_OK &&
              stats.cache_depth == 0u && stats.inflight_count == 0u);
    }
    CHECK(step(504u) == GATEWAY_MQTT_READY &&
          publishes == 2u + RUNTIME_TELEMETRY_WINDOW);
    CHECK(step(505u) == GATEWAY_MQTT_READY &&
          publishes == 3u + RUNTIME_TELEMETRY_WINDOW);
    CHECK(last_topic == GATEWAY_MQTT_STATUS_TOPIC);
    CHECK(strstr((const char *)last_payload, "\"seq\":3") != NULL);
    CHECK(strstr((const char *)last_payload, "\"heartbeat\":true") != NULL);
    CHECK(strstr((const char *)last_payload, "reply_to") == NULL);
    inject(GATEWAY_MQTT_PUBACK, 1u, runtime.wire.status_packet_id, 0u);
    CHECK(step(506u) == GATEWAY_MQTT_READY &&
          publishes == 3u + RUNTIME_TELEMETRY_WINDOW);
    CHECK(step(1004u) == GATEWAY_MQTT_READY &&
          publishes == 3u + RUNTIME_TELEMETRY_WINDOW);
    CHECK(step(1005u) == GATEWAY_MQTT_READY &&
          publishes == 4u + RUNTIME_TELEMETRY_WINDOW);
    CHECK(last_topic == GATEWAY_MQTT_STATUS_TOPIC);
    CHECK(strstr((const char *)last_payload, "\"seq\":4") != NULL);
    CHECK(step(1599u) == GATEWAY_MQTT_READY &&
          publishes == 4u + RUNTIME_TELEMETRY_WINDOW);

    const uint8_t record[] = { 42, 99 };
    CHECK(td_cache_store(&pipeline.delivery, record, sizeof record, 1599u) == TD_OK);
    inject(GATEWAY_MQTT_PUBACK, 1u, runtime.wire.status_packet_id, 0u);
    CHECK(step(1600u) == GATEWAY_MQTT_READY &&
          publishes == 5u + RUNTIME_TELEMETRY_WINDOW);
    CHECK(last_topic == GATEWAY_MQTT_TELEMETRY_TOPIC && last_len == sizeof record);
    CHECK(memcmp(last_payload, record, sizeof record) == 0);
    inject(GATEWAY_MQTT_PUBACK, 0u, runtime.wire.status_packet_id, 0u);
    CHECK(step(2100u) == GATEWAY_MQTT_READY &&
          publishes == 6u + RUNTIME_TELEMETRY_WINDOW);
    CHECK(last_topic == GATEWAY_MQTT_STATUS_TOPIC && runtime.status_id != 0u);
    CHECK(runtime.wire.telemetry_count == 1u);
    CHECK(tx_queue_enqueue(&pipeline.queue, TX_QUEUE_PRIO_LIVE, record,
                           sizeof record, 2101u) == TX_QUEUE_OK);
    CHECK(step(2101u) == GATEWAY_MQTT_READY &&
          publishes == 7u + RUNTIME_TELEMETRY_WINDOW);
    CHECK(last_topic == GATEWAY_MQTT_TELEMETRY_TOPIC &&
          runtime.status_id != 0u && runtime.wire.telemetry_count == 2u);
    inject(GATEWAY_MQTT_PUBACK, 1u, runtime.status_id, 0u);
    CHECK(step(4599u) == GATEWAY_MQTT_READY && pipeline.link_online && closes == 0u);
    CHECK(step(4600u) == GATEWAY_MQTT_WAIT_NETWORK && !pipeline.link_online && closes == 1u);
    CHECK(td_stats(&pipeline.delivery, 4600u, &stats) == TD_OK &&
          stats.cache_depth == 2u && stats.inflight_count == 0u);
    CHECK(step(5599u) == GATEWAY_MQTT_WAIT_NETWORK && opens == 1u);
    CHECK(step(5600u) == GATEWAY_MQTT_CONNECTING && opens == 2u);
    CHECK(runtime.generation == 2u && !pipeline.link_online);
    CHECK(gateway_mqtt_runtime_stop(&runtime, 5600u) == ESP_OK && closes == 2u);

    /* Status uses the same 3000 ms deadline: 2999 ms is still live, while
     * exactly 3000 ms retires the whole connection. */
    memset(&runtime, 0, sizeof runtime);
    memset(&pipeline, 0, sizeof pipeline);
    wire_event_pending = false;
    CHECK(telemetry_pipeline_init(&pipeline, &pipe_cfg));
    CHECK(gateway_mqtt_runtime_init(&runtime, &pipeline, &cfg));
    CHECK(step(0u) == GATEWAY_MQTT_CONNECTING);
    inject(GATEWAY_MQTT_CONNECTED, 1u, 0u, 0u);
    CHECK(step(1u) == GATEWAY_MQTT_SUBSCRIBING);
    inject(GATEWAY_MQTT_SUBACK, 1u, 1u, 1u);
    CHECK(step(2u) == GATEWAY_MQTT_WAIT_CHALLENGE);
    inject(GATEWAY_MQTT_PUBACK, 1u, runtime.wire.status_packet_id, 0x10u);
    CHECK(step(3u) == GATEWAY_MQTT_WAIT_CHALLENGE);
    request(1u, false);
    CHECK(step(5u) == GATEWAY_MQTT_WAIT_CHALLENGE);
    inject(GATEWAY_MQTT_PUBACK, 1u, runtime.wire.status_packet_id, 0u);
    CHECK(step(6u) == GATEWAY_MQTT_READY && pipeline.link_online);
    CHECK(step(505u) == GATEWAY_MQTT_READY && runtime.status_id != 0u);
    CHECK(step(3504u) == GATEWAY_MQTT_READY && pipeline.link_online);
    CHECK(step(3505u) == GATEWAY_MQTT_WAIT_NETWORK && !pipeline.link_online);
    printf("%u checks, 0 failed\n", checks);
    return 0;
}
