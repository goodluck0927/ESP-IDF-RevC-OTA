# ESP8266 Single-Channel MQTT Relay Firmware

Languages: [中文](./README.md) | **English**

This module is a single-board, single-topic MQTT manual-relay firmware. Each board subscribes to its exact topic, accepts JSON commands, drives the GPIO0 relay, and publishes status with GPIO level and network/MQTT diagnostics.

Related documents: [Project User Guide](../../docs/project-user-guide.en.md) · [Deployment Guide](../../docs/deployment-guide.en.md) · [Project Design](../../docs/project-design.en.md)

## Hardware Boundary

- Target: ESP8266/ESP-01-class GPIO0 relay modules.
- The firmware statically requires `RELAY_PIN == 0`; do not use it for boards with another pin.
- The default is active-low drive; `RELAY_ACTIVE_LOW` preserves the current board semantics.
- Startup state is off. Operate real loads only after wiring, load type, and power are confirmed.

## Configuration

Copy `src/config.example.h` to a local build configuration and replace all placeholders:

- Wi-Fi SSID and password.
- MQTT host, port, username, and password.
- Unique MQTT client ID, device ID, and exact `DEVICE_CHANNEL`.
- Relay GPIO and active level.

Never commit real configuration or passwords. Every board must use a unique client ID, device ID, and topic.

## Build and Flash

```sh
pio run -d firmware/esp8266-relay
pio run -d firmware/esp8266-relay -t upload
```

Disconnect the load before flashing and confirm the supply and serial adapter match the board. The module contains `platformio.ini`, `src/main.cpp`, and a configuration template; it contains no real configuration.

## MQTT Behavior

- Subscribes to and publishes on the same `DEVICE_CHANNEL`.
- Commands must be JSON with `kind=command`, matching `target_device_id` and the current `session`.
- Supports `on`, `off`, and `status`; status includes `kind=status`, device ID, GPIO level, on/off state, and diagnostic counters.
- A true return from MQTT `publish()` means only that the local socket accepted the write, not that the Broker acknowledged it or the physical relay moved.

## Verification and Limits

1. Use an isolated low-voltage load for power-off, on/off, repeated-status, and reconnect tests.
2. Confirm the target topic does not overlap another board.
3. Record both local acknowledgements and physical output; do not treat a status message as proof of load state.

This module has no host unit-test suite. Validation consists of PlatformIO compilation, no-load switching tests, and loaded acceptance. Do not describe experimental results as fleet acceptance.

## License

Copyright (c) 2026 不知名网页. All rights reserved. [Project license](../../LICENSE).
