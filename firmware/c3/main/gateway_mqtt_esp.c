/* Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "gateway_mqtt_esp.h"

#include <string.h>

#include "mqtt5_client.h"

#if !defined(CONFIG_MQTT_PROTOCOL_5) || !defined(CONFIG_MQTT_MSG_ID_INCREMENTAL)
#error MQTT wire requires MQTT 5 and incremental MQTT packet identifiers
#endif

#define MQTT_WIRE_BUFFER_BYTES 2048
#define MQTT_WIRE_IO_TIMEOUT_MS 2000
#define MQTT_WIRE_RETRANSMIT_MS 10000

_Static_assert(MQTT_WIRE_BUFFER_BYTES > GATEWAY_MQTT_PAYLOAD_MAX + GATEWAY_MQTT_TOPIC_MAX + 16u,
               "A maximum-size gateway publication must fit the output buffer");

static bool alnum_ascii(char c)
{
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
           (c >= '0' && c <= '9');
}

static bool identifier(const char *text, size_t max, bool allow_slash, bool allow_underscore)
{
    if (text == NULL || text[0] == '\0') {
        return false;
    }
    for (size_t i = 0; i <= max; ++i) {
        const char c = text[i];
        if (c == '\0') {
            return true;
        }
        if (!(alnum_ascii(c) || c == '-' || c == '.' ||
              (allow_slash && c == '/') || (allow_underscore && c == '_'))) {
            return false;
        }
    }
    return false;
}

static bool has_text(const char *text)
{
    return text != NULL && text[0] != '\0';
}

static bool config_valid(const gateway_mqtt_esp_config_t *cfg)
{
    if (cfg == NULL || cfg->port == 0u || !has_text(cfg->ca_pem) ||
        !identifier(cfg->hostname, 253u, false, false) ||
        !identifier(cfg->client_id, 128u, false, true) ||
        !identifier(cfg->command_topic, GATEWAY_MQTT_TOPIC_MAX, true, true) ||
        !identifier(cfg->status_topic, GATEWAY_MQTT_TOPIC_MAX, true, true) ||
        !identifier(cfg->telemetry_topic, GATEWAY_MQTT_TOPIC_MAX, true, true) ||
        strcmp(cfg->command_topic, cfg->status_topic) == 0 ||
        strcmp(cfg->command_topic, cfg->telemetry_topic) == 0 ||
        strcmp(cfg->status_topic, cfg->telemetry_topic) == 0) {
        return false;
    }
    if (cfg->username != NULL || cfg->password != NULL) {
        return has_text(cfg->username) && has_text(cfg->password) &&
               cfg->client_cert_pem == NULL && cfg->client_key_pem == NULL;
    }
    return has_text(cfg->client_cert_pem) && has_text(cfg->client_key_pem);
}

static void poison(gateway_mqtt_esp_t *wire)
{
    atomic_store_explicit(&wire->lost, true, memory_order_release);
}

static bool lost(const gateway_mqtt_esp_t *wire)
{
    return atomic_load_explicit(&wire->lost, memory_order_acquire);
}

static bool valid_pid(int id)
{
    return id > 0 && id <= (int)UINT16_MAX;
}

static bool complete_command(const gateway_mqtt_esp_t *wire, esp_mqtt_event_handle_t event)
{
    const size_t topic_len = strlen(wire->command_topic);
    return event->current_data_offset == 0 && event->qos == 1 &&
           event->topic != NULL && event->topic_len == (int)topic_len &&
           memcmp(event->topic, wire->command_topic, topic_len) == 0 &&
           event->data != NULL && event->data_len > 0 &&
           event->data_len == event->total_data_len &&
           event->data_len <= (int)GATEWAY_MQTT_COMMAND_MAX;
}

static void on_event(void *ctx, esp_event_base_t base, int32_t id, void *data)
{
    (void)base;
    gateway_mqtt_esp_t *wire = ctx;
    esp_mqtt_event_handle_t event = data;
    if (event == NULL || event->client != wire->client || lost(wire)) {
        return;
    }

    gateway_mqtt_event_t out = { .generation = wire->generation };
    switch (id) {
    case MQTT_EVENT_CONNECTED:
        if (event->protocol_ver != MQTT_PROTOCOL_V_5) {
            poison(wire);
            return;
        }
        out.kind = GATEWAY_MQTT_CONNECTED;
        break;
    case MQTT_EVENT_SUBSCRIBED:
    case MQTT_EVENT_PUBLISHED:
        if (!valid_pid(event->msg_id) || (unsigned int)event->reason_code > UINT8_MAX) {
            poison(wire);
            return;
        }
        out.kind = id == MQTT_EVENT_SUBSCRIBED ? GATEWAY_MQTT_SUBACK : GATEWAY_MQTT_PUBACK;
        out.packet_id = (uint16_t)event->msg_id;
        out.reason_code = (uint8_t)event->reason_code;
        break;
    case MQTT_EVENT_DATA:
        if (!complete_command(wire, event)) {
            return;
        }
        out.kind = GATEWAY_MQTT_COMMAND;
        out.retained = event->retain;
        out.len = (size_t)event->data_len;
        memcpy(out.bytes, event->data, out.len);
        break;
    case MQTT_EVENT_DISCONNECTED:
    case MQTT_EVENT_ERROR:
    case MQTT_EVENT_DELETED:
        poison(wire);
        return;
    default:
        return;
    }
    if (xQueueSend(wire->events, &out, 0u) != pdTRUE) {
        poison(wire);
    }
}

esp_err_t gateway_mqtt_esp_open(gateway_mqtt_esp_t *wire,
                               const gateway_mqtt_esp_config_t *cfg,
                               uint32_t generation)
{
    if (wire == NULL || !config_valid(cfg) || generation == 0u) {
        return ESP_ERR_INVALID_ARG;
    }
    if (wire->client != NULL || generation <= wire->generation) {
        return ESP_ERR_INVALID_STATE;
    }
    const esp_mqtt_client_config_t mqtt = {
        .broker.address.hostname = cfg->hostname,
        .broker.address.transport = MQTT_TRANSPORT_OVER_SSL,
        .broker.address.port = cfg->port,
        .broker.verification.certificate = cfg->ca_pem,
        .credentials.client_id = cfg->client_id,
        .credentials.username = cfg->username,
        .credentials.authentication.password = cfg->password,
        .credentials.authentication.certificate = cfg->client_cert_pem,
        .credentials.authentication.key = cfg->client_key_pem,
        .session.keepalive = 15,
        .session.protocol_ver = MQTT_PROTOCOL_V_5,
        .session.message_retransmit_timeout = MQTT_WIRE_RETRANSMIT_MS,
        .network.disable_auto_reconnect = true,
        .network.timeout_ms = MQTT_WIRE_IO_TIMEOUT_MS,
        .buffer.size = MQTT_WIRE_BUFFER_BYTES,
        .outbox.limit = MQTT_WIRE_BUFFER_BYTES,
    };
    wire->events = xQueueCreateStatic(GATEWAY_MQTT_EVENT_CAPACITY, sizeof(gateway_mqtt_event_t),
                                      wire->event_storage, &wire->event_queue);
    if (wire->events == NULL) {
        return ESP_ERR_NO_MEM;
    }
    atomic_init(&wire->lost, false);
    wire->reported_loss = false;
    wire->connected = false;
    wire->subscribed = false;
    wire->subscribe_id = 0u;
    wire->publish_id = 0u;
    wire->last_packet_id = 0u;
    wire->generation = generation;
    wire->command_topic = cfg->command_topic;
    wire->status_topic = cfg->status_topic;
    wire->telemetry_topic = cfg->telemetry_topic;
    wire->client = esp_mqtt_client_init(&mqtt);
    if (wire->client == NULL) {
        (void)gateway_mqtt_esp_close(wire);
        return ESP_ERR_NO_MEM;
    }
    const esp_mqtt5_connection_property_config_t properties = {
        .receive_maximum = 1u,
        .maximum_packet_size = MQTT_WIRE_BUFFER_BYTES,
    };
    esp_err_t result = esp_mqtt5_client_set_connect_property(wire->client, &properties);
    if (result == ESP_OK) {
        result = esp_mqtt_client_register_event(wire->client, ESP_EVENT_ANY_ID, on_event, wire);
    }
    if (result == ESP_OK) {
        result = esp_mqtt_client_start(wire->client);
    }
    if (result != ESP_OK) {
        (void)gateway_mqtt_esp_close(wire);
    }
    return result;
}

esp_err_t gateway_mqtt_esp_subscribe(gateway_mqtt_esp_t *wire)
{
    if (wire == NULL || wire->client == NULL || !wire->connected ||
        wire->subscribe_id != 0u || lost(wire)) {
        return ESP_ERR_INVALID_STATE;
    }
    const esp_mqtt5_subscribe_property_config_t options = {
        .retain_as_published_flag = true,
        .retain_handle = 0u,
    };
    const esp_err_t result = esp_mqtt5_client_set_subscribe_property(wire->client, &options);
    if (result != ESP_OK) {
        poison(wire);
        return result;
    }
    const int id = esp_mqtt_client_subscribe_single(wire->client, wire->command_topic, 1);
    if (!valid_pid(id)) {
        poison(wire);
        return ESP_FAIL;
    }
    wire->subscribe_id = (uint16_t)id;
    wire->last_packet_id = (uint16_t)id;
    return ESP_OK;
}

esp_err_t gateway_mqtt_esp_publish(gateway_mqtt_esp_t *wire,
                                  gateway_mqtt_publish_topic_t topic,
                                  const uint8_t *bytes, size_t len, uint16_t *packet_id)
{
    if (bytes == NULL || len == 0u || len > GATEWAY_MQTT_PAYLOAD_MAX || packet_id == NULL ||
        (topic != GATEWAY_MQTT_STATUS_TOPIC && topic != GATEWAY_MQTT_TELEMETRY_TOPIC)) {
        return ESP_ERR_INVALID_ARG;
    }
    if (wire == NULL || wire->client == NULL || !wire->subscribed ||
        wire->publish_id != 0u || lost(wire)) {
        return ESP_ERR_INVALID_STATE;
    }
    if (wire->last_packet_id == UINT16_MAX) {
        poison(wire);
        return ESP_ERR_INVALID_STATE;
    }
    const char *name = topic == GATEWAY_MQTT_STATUS_TOPIC ? wire->status_topic : wire->telemetry_topic;
    const int id = esp_mqtt_client_enqueue(wire->client, name, (const char *)bytes, (int)len, 1, 0, true);
    if (!valid_pid(id)) {
        return ESP_FAIL;
    }
    if (id <= (int)wire->last_packet_id) {
        poison(wire);
        return ESP_ERR_INVALID_STATE;
    }
    wire->last_packet_id = (uint16_t)id;
    wire->publish_id = (uint16_t)id;
    *packet_id = (uint16_t)id;
    return ESP_OK;
}

static bool take_loss(gateway_mqtt_esp_t *wire, gateway_mqtt_event_t *event)
{
    if (wire->reported_loss) {
        return false;
    }
    wire->connected = false;
    wire->subscribed = false;
    wire->reported_loss = true;
    *event = (gateway_mqtt_event_t){ .kind = GATEWAY_MQTT_LOST, .generation = wire->generation };
    return true;
}

bool gateway_mqtt_esp_take(gateway_mqtt_esp_t *wire, gateway_mqtt_event_t *event)
{
    if (wire == NULL || event == NULL || wire->events == NULL) {
        return false;
    }
    if (lost(wire)) {
        return take_loss(wire, event);
    }
    gateway_mqtt_event_t next;
    if (xQueueReceive(wire->events, &next, 0u) != pdTRUE) {
        return false;
    }
    if (lost(wire)) {
        return take_loss(wire, event);
    }
    if (next.kind == GATEWAY_MQTT_CONNECTED) {
        if (wire->connected) {
            poison(wire);
            return take_loss(wire, event);
        }
        wire->connected = true;
    } else if (next.kind == GATEWAY_MQTT_SUBACK) {
        if (next.packet_id != wire->subscribe_id || next.reason_code != 1u || wire->subscribed) {
            poison(wire);
            return take_loss(wire, event);
        }
        wire->subscribed = true;
    } else if (next.kind == GATEWAY_MQTT_PUBACK && next.packet_id == wire->publish_id) {
        wire->publish_id = 0u;
    }
    *event = next;
    return true;
}

esp_err_t gateway_mqtt_esp_close(gateway_mqtt_esp_t *wire)
{
    if (wire == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    if (wire->client != NULL) {
        poison(wire);
        const esp_err_t result = esp_mqtt_client_destroy(wire->client);
        if (result != ESP_OK) {
            return result;
        }
        wire->client = NULL;
    }
    if (wire->events != NULL) {
        vQueueDelete(wire->events);
        wire->events = NULL;
    }
    return ESP_OK;
}
