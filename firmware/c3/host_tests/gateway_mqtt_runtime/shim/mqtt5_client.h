#pragma once

#include "mqtt_client.h"

typedef struct {
    int receive_maximum;
    int maximum_packet_size;
} esp_mqtt5_connection_property_config_t;

typedef struct {
    int retain_as_published_flag;
    int retain_handle;
} esp_mqtt5_subscribe_property_config_t;

esp_err_t esp_mqtt5_client_set_connect_property(
    esp_mqtt_client_handle_t client,
    const esp_mqtt5_connection_property_config_t *properties);
esp_err_t esp_mqtt5_client_set_subscribe_property(
    esp_mqtt_client_handle_t client,
    const esp_mqtt5_subscribe_property_config_t *properties);
