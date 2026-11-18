/* Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_GATEWAY_MQTT_ESP_H
#define FW_GATEWAY_MQTT_ESP_H

#include <stdatomic.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "mqtt_client.h"

#define GATEWAY_MQTT_COMMAND_MAX 1024u
#define GATEWAY_MQTT_PAYLOAD_MAX 1280u
#define GATEWAY_MQTT_EVENT_CAPACITY 4u
#define GATEWAY_MQTT_TOPIC_MAX 192u
/* A22 produces 25 live samples/s. Sixteen owners cover a 640 ms scheduling
 * and TLS round-trip quantum without making queue storage unbounded. The old
 * one-ID gate coupled status and telemetry, leaving the 500 ms lane waiting
 * for every telemetry PUBACK and throttling both routes to about 0.5 Hz. */
#define GATEWAY_MQTT_TELEMETRY_WINDOW_MAX 16u
#define GATEWAY_MQTT_ACK_EVENT_CAPACITY \
    (GATEWAY_MQTT_TELEMETRY_WINDOW_MAX + 1u)

typedef enum {
    GATEWAY_MQTT_CONNECTED,
    GATEWAY_MQTT_SUBACK,
    GATEWAY_MQTT_COMMAND,
    GATEWAY_MQTT_PUBACK,
    GATEWAY_MQTT_LOST,
} gateway_mqtt_event_kind_t;

typedef struct {
    gateway_mqtt_event_kind_t kind;
    uint32_t generation;
    uint16_t packet_id;
    uint8_t reason_code;
    bool retained;
    size_t len;
    uint8_t bytes[GATEWAY_MQTT_COMMAND_MAX];
} gateway_mqtt_event_t;

typedef struct {
    uint32_t generation;
    uint16_t packet_id;
    uint8_t reason_code;
} gateway_mqtt_ack_event_t;

typedef struct {
    const char *hostname;
    uint16_t port;
    const char *client_id;
    const char *ca_pem;
    const char *username;
    const char *password;
    const char *client_cert_pem;
    const char *client_key_pem;
    const char *command_topic;
    const char *status_topic;
    const char *telemetry_topic;
} gateway_mqtt_esp_config_t;

typedef enum {
    GATEWAY_MQTT_STATUS_TOPIC,
    GATEWAY_MQTT_TELEMETRY_TOPIC,
} gateway_mqtt_publish_topic_t;

/* Zero-init cold state. This object and referenced config strings must remain
 * at fixed addresses until close. One owner task calls all public operations.
 * SDK callbacks copy into a bounded queue and latch failures without waiting. */
typedef struct {
    esp_mqtt_client_handle_t client;
    QueueHandle_t events;
    StaticQueue_t event_queue;
    uint8_t event_storage[GATEWAY_MQTT_EVENT_CAPACITY * sizeof(gateway_mqtt_event_t)];
    portMUX_TYPE ack_lock;
    atomic_bool lost;
    bool reported_loss;
    bool connected;
    bool subscribed;
    uint32_t generation;
    uint16_t subscribe_id;
    uint16_t last_packet_id;
    uint16_t status_packet_id;
    uint16_t telemetry_packet_ids[GATEWAY_MQTT_TELEMETRY_WINDOW_MAX];
    size_t telemetry_count;
    gateway_mqtt_ack_event_t ack_events[GATEWAY_MQTT_ACK_EVENT_CAPACITY];
    size_t ack_head;
    size_t ack_count;
    const char *command_topic;
    const char *status_topic;
    const char *telemetry_topic;
} gateway_mqtt_esp_t;

/* Open a new TLS-only MQTT 5 session with one explicit authentication method
 * and PEM CA validation with hostname checks. Only call once Wi-Fi and TLS
 * time are usable. Each generation owns a fresh client/outbox. Incremental
 * packet IDs are required and the connection retires before wrap. */
esp_err_t gateway_mqtt_esp_open(gateway_mqtt_esp_t *wire,
                               const gateway_mqtt_esp_config_t *cfg,
                               uint32_t generation);

/* On CONNECTED, submit exactly one commands subscription with QoS 1 and RAP.
 * Take SUBACK before making application traffic ready. Only granted QoS 1 is
 * accepted. A failure poisons the session. */
esp_err_t gateway_mqtt_esp_subscribe(gateway_mqtt_esp_t *wire);

/* One QoS 1 non-retained publication in the SDK outbox. On success the SDK
 * copied the payload and packet_id is valid. On failure output is untouched.
 * Call the pipeline separately under its serialized owner. */
esp_err_t gateway_mqtt_esp_publish(gateway_mqtt_esp_t *wire,
                                  gateway_mqtt_publish_topic_t topic,
                                  const uint8_t *bytes, size_t len,
                                  uint16_t *packet_id);

/* Nonblocking. A fault (including mailbox overflow) supersedes queued ACKs.
 * On LOST the owner retires this generation and closes it before reopening.
 * SDK automatically acknowledges incoming packets. The supported command is
 * read-only status. The service can issue a fresh challenge on reconnect. */
bool gateway_mqtt_esp_take(gateway_mqtt_esp_t *wire, gateway_mqtt_event_t *event);

/* Owner only, never from the SDK callback. A successful close joins the SDK
 * task and destroys the old outbox so late events cannot enter a new session. */
esp_err_t gateway_mqtt_esp_close(gateway_mqtt_esp_t *wire);

#endif
