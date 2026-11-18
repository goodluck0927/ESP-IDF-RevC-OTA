#include <stdio.h>
#include <string.h>

#include "gateway_mqtt_esp.h"
#include "mqtt5_client.h"

#define CHECK(condition) do { \
    if (!(condition)) { \
        fprintf(stderr, "line %d: %s\n", __LINE__, #condition); \
        return 1; \
    } \
    ++checks; \
} while (0)

static unsigned checks;
static esp_mqtt_client_handle_t fake_client;
static esp_event_handler_t fake_handler;
static void *fake_handler_ctx;
static int fake_next_pid = 1;
static int fake_receive_maximum;
static unsigned queued_events;
static gateway_mqtt_event_t queue_item;

QueueHandle_t xQueueCreateStatic(size_t length, size_t item_size,
                                 uint8_t *storage, StaticQueue_t *queue)
{
    static StaticQueue_t live_queue;
    (void)length;
    (void)item_size;
    (void)storage;
    (void)queue;
    queued_events = 0u;
    return (QueueHandle_t)&live_queue;
}

int xQueueSend(QueueHandle_t queue, const void *item, unsigned ticks)
{
    (void)queue;
    (void)ticks;
    if (queued_events != 0u) {
        return 0;
    }
    memcpy(&queue_item, item, sizeof queue_item);
    queued_events++;
    return pdTRUE;
}

int xQueueReceive(QueueHandle_t queue, void *item, unsigned ticks)
{
    (void)queue;
    (void)ticks;
    if (queued_events == 0u) {
        return 0;
    }
    memcpy(item, &queue_item, sizeof queue_item);
    queued_events--;
    return pdTRUE;
}

void vQueueDelete(QueueHandle_t queue)
{
    (void)queue;
}

esp_mqtt_client_handle_t esp_mqtt_client_init(
    const esp_mqtt_client_config_t *config)
{
    (void)config;
    return fake_client;
}

esp_err_t esp_mqtt_client_register_event(
    esp_mqtt_client_handle_t client, int event_id,
    esp_event_handler_t handler, void *ctx)
{
    (void)event_id;
    if (client != fake_client) {
        return ESP_FAIL;
    }
    fake_handler = handler;
    fake_handler_ctx = ctx;
    return ESP_OK;
}

esp_err_t esp_mqtt_client_start(esp_mqtt_client_handle_t client)
{
    return client == fake_client ? ESP_OK : ESP_FAIL;
}

esp_err_t esp_mqtt_client_destroy(esp_mqtt_client_handle_t client)
{
    return client == fake_client ? ESP_OK : ESP_FAIL;
}

int esp_mqtt_client_subscribe_single(esp_mqtt_client_handle_t client,
                                     const char *topic, int qos)
{
    (void)topic;
    (void)qos;
    return client == fake_client ? fake_next_pid++ : -1;
}

int esp_mqtt_client_enqueue(esp_mqtt_client_handle_t client,
                            const char *topic, const char *data, int len,
                            int qos, int retain, bool store)
{
    (void)topic;
    (void)data;
    (void)len;
    (void)qos;
    (void)retain;
    (void)store;
    return client == fake_client ? fake_next_pid++ : -1;
}

esp_err_t esp_mqtt5_client_set_connect_property(
    esp_mqtt_client_handle_t client,
    const esp_mqtt5_connection_property_config_t *properties)
{
    if (client != fake_client || properties == NULL) {
        return ESP_FAIL;
    }
    fake_receive_maximum = properties->receive_maximum;
    return ESP_OK;
}

esp_err_t esp_mqtt5_client_set_subscribe_property(
    esp_mqtt_client_handle_t client,
    const esp_mqtt5_subscribe_property_config_t *properties)
{
    return client == fake_client && properties != NULL ? ESP_OK : ESP_FAIL;
}

static void fire_puback(gateway_mqtt_esp_t *wire, uint16_t packet_id)
{
    esp_mqtt_event_t event = {
        .event_id = MQTT_EVENT_PUBLISHED,
        .client = wire->client,
        .msg_id = packet_id,
        .reason_code = 0,
    };
    fake_handler(fake_handler_ctx, "MQTT_EVENTS", MQTT_EVENT_PUBLISHED, &event);
}

static gateway_mqtt_esp_config_t valid_config(void)
{
    return (gateway_mqtt_esp_config_t){
        .hostname = "broker.example",
        .port = 8883u,
        .client_id = "gw-test",
        .ca_pem = "ca",
        .username = "gateway",
        .password = "test",
        .command_topic = "lab/gw/command",
        .status_topic = "lab/gw/status",
        .telemetry_topic = "lab/gw/telemetry",
    };
}

int main(void)
{
    static gateway_mqtt_esp_t wire;
    gateway_mqtt_esp_config_t cfg = valid_config();
    gateway_mqtt_event_t event;
    uint8_t payload[] = { 1u, 2u, 3u };
    uint16_t packet_id = 0u;
    unsigned int i;

    fake_client = (esp_mqtt_client_handle_t)&fake_client;
    fake_next_pid = 1;
    CHECK(gateway_mqtt_esp_open(&wire, &cfg, 1u) == ESP_OK);
    CHECK(fake_receive_maximum == GATEWAY_MQTT_TELEMETRY_WINDOW_MAX);
    wire.connected = true;
    wire.subscribed = true;
    CHECK(gateway_mqtt_esp_publish(&wire, GATEWAY_MQTT_STATUS_TOPIC,
                                   payload, sizeof payload, &packet_id) == ESP_OK);
    CHECK(packet_id == 1u && wire.status_packet_id == 1u);
    for (i = 0u; i < GATEWAY_MQTT_TELEMETRY_WINDOW_MAX; ++i) {
        CHECK(gateway_mqtt_esp_publish(&wire, GATEWAY_MQTT_TELEMETRY_TOPIC,
                                       payload, sizeof payload,
                                       &packet_id) == ESP_OK);
        CHECK(packet_id == (uint16_t)(2u + i));
    }
    CHECK(wire.telemetry_count == GATEWAY_MQTT_TELEMETRY_WINDOW_MAX);

    for (i = 0u; i < GATEWAY_MQTT_ACK_EVENT_CAPACITY; ++i) {
        fire_puback(&wire, (uint16_t)(1u + i));
    }
    CHECK(queued_events == 0u);
    CHECK(wire.ack_count == GATEWAY_MQTT_ACK_EVENT_CAPACITY);
    CHECK(wire.status_packet_id == 0u && wire.telemetry_count == 0u);
    for (i = 0u; i < GATEWAY_MQTT_ACK_EVENT_CAPACITY; ++i) {
        CHECK(gateway_mqtt_esp_take(&wire, &event));
        CHECK(event.kind == GATEWAY_MQTT_PUBACK &&
              event.generation == 1u &&
              event.packet_id == (uint16_t)(1u + i) &&
              event.reason_code == 0u);
    }
    CHECK(wire.ack_count == 0u);

    fire_puback(&wire, 1u);
    CHECK(gateway_mqtt_esp_take(&wire, &event) &&
          event.kind == GATEWAY_MQTT_LOST && event.generation == 1u);
    CHECK(gateway_mqtt_esp_close(&wire) == ESP_OK);

    memset(&wire, 0, sizeof wire);
    fake_next_pid = 1;
    cfg = valid_config();
    CHECK(gateway_mqtt_esp_open(&wire, &cfg, 2u) == ESP_OK);
    wire.connected = true;
    wire.subscribed = true;
    wire.last_packet_id = UINT16_MAX;
    CHECK(gateway_mqtt_esp_publish(&wire, GATEWAY_MQTT_TELEMETRY_TOPIC,
                                   payload, sizeof payload,
                                   &packet_id) == ESP_ERR_INVALID_STATE);
    CHECK(gateway_mqtt_esp_take(&wire, &event) &&
          event.kind == GATEWAY_MQTT_LOST && event.generation == 2u);
    CHECK(gateway_mqtt_esp_close(&wire) == ESP_OK);

    printf("%u checks, 0 failed; ack_event=%zu wire_delta_hint=metadata_only\n",
           checks, sizeof(gateway_mqtt_ack_event_t));
    return 0;
}
