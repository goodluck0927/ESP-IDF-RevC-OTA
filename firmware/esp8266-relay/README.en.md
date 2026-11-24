# ESP8266 Single-Relay MQTT Firmware

Languages: [中文](./README.md) | **English**

This firmware targets ESP-01-style GPIO0 relay boards. GPIO0 is active-low and the firmware initializes the output to off. Verify the board, wiring, and power supply before connecting a load.

## Build and Flash

Use PlatformIO from the repository root. Run the copy command only for initial setup, then fill in the local `src/config.h` before building. Keep Wi-Fi and MQTT credentials local, and assign each board its own `MQTT_CLIENT_ID`, `DEVICE_ID`, and exact `DEVICE_CHANNEL`. Keep `RELAY_PIN 0` and define `RELAY_ACTIVE_LOW`. Git ignores `config.h`. Disconnect the load and replace `COMx` with the confirmed download port before uploading.

```powershell
if (-not (Test-Path firmware/esp8266-relay/src/config.h)) {
    Copy-Item firmware/esp8266-relay/src/config.example.h firmware/esp8266-relay/src/config.h
}
pio run -d firmware/esp8266-relay -e esp01_1m
pio run -d firmware/esp8266-relay -e esp01_1m -t upload --upload-port COMx
```

See [platformio.ini](./platformio.ini) for the target, dependency versions, and baud rate, and [config.example.h](./src/config.example.h) for the settings. The firmware uses plaintext MQTT and connects only to the isolated legacy-device listener. See the [Deployment Guide](../../docs/deployment-guide.en.md) for listener and topic permissions.

## Operation and Acceptance

- MQTT sends and receives on the board's exact topic. The board accepts only `on` and `off`. Commands must match `kind=command`, `target_device_id`, and the current `session`, and carry a 32-character lowercase hexadecimal `command_id` and the next sequence number. An exact repeat of the last command only resends the status with `reply_to`. The session and sequence reset on reconnect.
- The board sends status on connection and about once per second while online. A `kind=status` payload includes device, session, sequence, state, and GPIO level. The 115200-baud serial console accepts newline-delimited `status`, `on`, and `off`. The read-only `status` command emits diagnostics on serial. A successful `publish()` confirms only the local write.
- Start with an isolated low-voltage load and check power-on off, switching, duplicate commands, reconnect, and topic isolation. Compare reports with the physical output and record build, serial and MQTT checks, and field load acceptance separately. See [main.cpp](./src/main.cpp).

## License

Copyright (c) 2026 不知名网友. All rights reserved. [LICENSE](../../LICENSE).
