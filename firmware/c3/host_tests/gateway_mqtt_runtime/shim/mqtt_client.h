#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef int esp_err_t;
typedef void *esp_mqtt_client_handle_t;
typedef const char *esp_event_base_t;

#define ESP_OK 0
#define ESP_FAIL (-1)
#define ESP_ERR_INVALID_ARG 0x102
#define ESP_ERR_INVALID_STATE 0x103
#define ESP_ERR_NO_MEM 0x101
#define ESP_EVENT_ANY_ID -1

typedef enum {
    MQTT_EVENT_DATA = 0,
    MQTT_EVENT_CONNECTED = 1,
    MQTT_EVENT_DISCONNECTED = 2,
    MQTT_EVENT_SUBSCRIBED = 3,
    MQTT_EVENT_UNSUBSCRIBED = 4,
    MQTT_EVENT_PUBLISHED = 5,
    MQTT_EVENT_DELETED = 6,
    MQTT_EVENT_ERROR = 7,
} esp_mqtt_event_id_t;

typedef struct {
    esp_mqtt_event_id_t event_id;
    esp_mqtt_client_handle_t client;
    char *data;
    int data_len;
    int total_data_len;
    int current_data_offset;
    char *topic;
    int topic_len;
    int msg_id;
    int qos;
    bool retain;
    int reason_code;
    int protocol_ver;
} esp_mqtt_event_t;
typedef esp_mqtt_event_t *esp_mqtt_event_handle_t;

typedef void (*esp_event_handler_t)(void *ctx, esp_event_base_t base,
                                    int32_t id, void *data);

typedef struct {
    struct {
        struct {
            const char *hostname;
            int port;
            int transport;
        } address;
        struct {
            const char *certificate;
        } verification;
    } broker;
    struct {
        const char *client_id;
        const char *username;
        struct {
            const char *password;
            const char *certificate;
            const char *key;
        } authentication;
    } credentials;
    struct {
        int keepalive;
        int protocol_ver;
        int message_retransmit_timeout;
    } session;
    struct {
        bool disable_auto_reconnect;
        int timeout_ms;
    } network;
    struct {
        int size;
    } buffer;
    struct {
        int limit;
    } outbox;
} esp_mqtt_client_config_t;

typedef enum {
    MQTT_TRANSPORT_OVER_SSL = 2,
} esp_mqtt_transport_t;

#define MQTT_PROTOCOL_V_5 5

esp_mqtt_client_handle_t esp_mqtt_client_init(
    const esp_mqtt_client_config_t *config);
esp_err_t esp_mqtt_client_register_event(
    esp_mqtt_client_handle_t client, int event_id,
    esp_event_handler_t handler, void *ctx);
esp_err_t esp_mqtt_client_start(esp_mqtt_client_handle_t client);
esp_err_t esp_mqtt_client_destroy(esp_mqtt_client_handle_t client);
int esp_mqtt_client_subscribe_single(esp_mqtt_client_handle_t client,
                                     const char *topic, int qos);
int esp_mqtt_client_enqueue(esp_mqtt_client_handle_t client,
                            const char *topic, const char *data, int len,
                            int qos, int retain, bool store);
