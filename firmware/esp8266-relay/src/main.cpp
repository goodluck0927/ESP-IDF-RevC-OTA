#include <Arduino.h>
#include <ArduinoJson.h>
#include <ESP8266WiFi.h>
#include <PubSubClient.h>
#include <time.h>
extern "C" {
#include <osapi.h>
}
#include "config.h"

namespace {
WiFiClient network;
PubSubClient mqtt(network);
constexpr uint32_t reportInterval = 1000;
constexpr uint32_t retryInterval = 5000;
constexpr int offLevel = HIGH;  // The three enrolled ESP-01 relay boards are active low.
static_assert(RELAY_PIN == 0, "This build is for the enrolled GPIO0 relay module.");
#ifndef RELAY_ACTIVE_LOW
#error Verify the physical relay polarity before building.
#endif
char session[17] = {};
uint32_t sequence = 0;
char lastCommand[33] = {};
bool lastCommandOn = false;
uint32_t lastStatus = 0;
uint32_t lastAttempt = 0;
bool triedMqtt = false;

// Bounded delivery diagnostics: counters only, no SSID/host/credential material.
// mqtt.publish() returning true only means the packet was written to the local
// socket; it is never treated as a broker acknowledgement.
uint32_t bootTag = 0;          // Stable for one power cycle, independent of the MQTT session.
uint32_t mqttConnects = 0;     // Successful MQTT CONNECT handshakes since boot.
uint32_t publishAttempts = 0;  // Status publish calls that reached mqtt.publish().
uint32_t publishFailed = 0;    // Those publish calls the local socket write refused.
uint32_t payloadOverflow = 0;  // Status documents dropped for exceeding the 512-byte buffer.
uint32_t maxLoopGap = 0;       // Worst stall of one loop() iteration, including blocking connect.
int8_t lastRssi = 0;

void diagFields(JsonObject diag) {
  char tag[9];
  snprintf(tag, sizeof(tag), "%08lx", bootTag);
  diag["boot"] = tag;
  diag["wifi_rssi"] = lastRssi;      // Sampled while connected; 0/31 means not associated.
  diag["mqtt_ok"] = mqttConnects;
  diag["pub"] = publishAttempts;
  diag["pub_err"] = publishFailed;   // Local write failures only, not broker ACK state.
  diag["ovf"] = payloadOverflow;
  diag["maxgap_ms"] = maxLoopGap;
  diag["mqtt_state"] = static_cast<int>(mqtt.state());
}

void outputFields(JsonObject fields) {
  fields["gpio"] = RELAY_PIN;
  fields["level"] = digitalRead(RELAY_PIN);
  fields["active_low"] = true;
}

void describe(JsonDocument& doc) {
  doc["device_id"] = DEVICE_ID;
  doc["session"] = session;
  doc["seq"] = sequence;
  doc["state"] = digitalRead(RELAY_PIN) == offLevel ? "off" : "on";
  doc["auto_mode"] = false;
}

void publishStatus(const char* reply = nullptr) {
  if (!mqtt.connected()) return;
  JsonDocument doc;
  describe(doc);
  doc["kind"] = "status";
  doc["timestamp"] = time(nullptr);
  doc["uptime_ms"] = millis();
  if (reply) doc["reply_to"] = reply;
  outputFields(doc["output"].to<JsonObject>());
  char payload[512];
  if (measureJson(doc) >= sizeof(payload)) {
    ++payloadOverflow;  // Would exhaust the publish buffer; counted, never truncated on air.
    return;
  }
  const auto size = serializeJson(doc, payload, sizeof(payload));
  lastStatus = millis();
  ++publishAttempts;
  if (!mqtt.publish(DEVICE_CHANNEL, reinterpret_cast<const uint8_t*>(payload), size, false)) ++publishFailed;
}

bool isCommandId(const char* id) {
  if (!id || strlen(id) != 32) return false;
  for (size_t i = 0; i < 32; ++i) {
    if (!(id[i] >= '0' && id[i] <= '9') && !(id[i] >= 'a' && id[i] <= 'f')) return false;
  }
  return true;
}

void receive(char* topic, byte* payload, unsigned int length) {
  if (strcmp(topic, DEVICE_CHANNEL) || length > 768) return;
  JsonDocument doc;
  if (deserializeJson(doc, static_cast<const byte*>(payload), length)) return;
  if (doc["kind"] != "command" || doc["target_device_id"] != DEVICE_ID || doc["session"] != session) return;
  const char* id = doc["command_id"];
  if (!isCommandId(id) || !doc["seq"].is<uint32_t>()) return;
  const bool on = doc["command"] == "on";
  if (!on && doc["command"] != "off") return;
  const uint32_t next = doc["seq"];
  if (sequence != 0 && next == sequence && strcmp(lastCommand, id) == 0 && lastCommandOn == on) {
    publishStatus(lastCommand);
    return;
  }
  if (sequence == UINT32_MAX || next != sequence + 1 || strcmp(lastCommand, id) == 0) return;
  sequence = next;
  memcpy(lastCommand, id, sizeof(lastCommand));
  lastCommandOn = on;
  digitalWrite(RELAY_PIN, on ? LOW : offLevel);
  publishStatus(lastCommand);
}

void serialStatus() {
  JsonDocument doc;
  describe(doc);
  doc["event"] = "gpio_output";
  outputFields(doc.as<JsonObject>());
  diagFields(doc["diag"].to<JsonObject>());
  Serial.println();
  serializeJson(doc, Serial);
  Serial.println();
}

void checkSerial() {
  static char text[12];
  static size_t used = 0;
  static bool invalid = false;
  while (Serial.available()) {
    const char c = static_cast<char>(Serial.read());
    if (c != '\n' && c != '\r') {
      if (c && used < sizeof(text) - 1) text[used++] = c;
      else invalid = true;
      continue;
    }
    text[used] = '\0';
    if (!invalid && used) {
      if (!strcmp(text, "status")) serialStatus();
      else if (!strcmp(text, "off") || !strcmp(text, "on")) {
        digitalWrite(RELAY_PIN, !strcmp(text, "off") ? offLevel : LOW);
        serialStatus();
        publishStatus();
      }
    }
    used = 0;
    invalid = false;
  }
}

void connectChannel() {
  lastAttempt = millis();
  triedMqtt = true;
  if (!mqtt.connect(MQTT_CLIENT_ID, MQTT_USER, MQTT_PASS)) return;
  ++mqttConnects;
  snprintf(session, sizeof(session), "%08lx%08lx", os_random(), os_random());
  sequence = 0;
  lastCommand[0] = '\0';
  if (!mqtt.subscribe(DEVICE_CHANNEL, 1)) {
    mqtt.disconnect();
    return;
  }
  publishStatus();
}
} // namespace

void setup() {
  digitalWrite(RELAY_PIN, offLevel);
  pinMode(RELAY_PIN, OUTPUT);
  bootTag = os_random();
  Serial.begin(115200);
  serialStatus();
  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.config(IPAddress(0U), IPAddress(0U), IPAddress(0U));
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  configTime(0, 0, "ntp.aliyun.com", "pool.ntp.org");
  network.setTimeout(1000);
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(receive);
  mqtt.setBufferSize(1024);
  mqtt.setSocketTimeout(1);
}

void loop() {
  const uint32_t loopStart = millis();
  checkSerial();
  if (WiFi.status() == WL_CONNECTED) {
    lastRssi = WiFi.RSSI();
    if (!mqtt.connected() && (!triedMqtt || millis() - lastAttempt >= retryInterval)) connectChannel();
    mqtt.loop();
    if (mqtt.connected() && millis() - lastStatus >= reportInterval) publishStatus();
  }
  delay(1);
  const uint32_t gap = millis() - loopStart;
  if (gap > maxLoopGap) maxLoopGap = gap;
}
