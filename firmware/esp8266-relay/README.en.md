# ESP8266 Single-Relay MQTT Firmware

Languages: [中文](./README.md) | **English**

This firmware targets ESP-01-style GPIO0 relay boards. GPIO0 is active-low and the firmware initializes the output to off. Verify the board, wiring, and power supply before connecting a load.

Related documents: [Project Design](../../docs/project-design.en.md) · [Deployment Guide](../../docs/deployment-guide.en.md) · [Documentation Index](../../docs/README.md). The module is unchanged by the 2026-11-27 frontend release, which does not replace physical load acceptance for this board.

## Build and Flash

Use PlatformIO from the repository root. Run the copy command only for initial setup, then fill in the local `src/config.h` before building. Keep Wi-Fi and MQTT credentials local, and assign each board its own `MQTT_CLIENT_ID`, `DEVICE_ID`, and exact `DEVICE_CHANNEL`. Keep `RELAY_PIN 0` and define `RELAY_ACTIVE_LOW`. Git ignores `config.h`. Disconnect the load and replace `COMx` with the confirmed download port before uploading.

```powershell
if (-not (Test-Path firmware/esp8266-relay/src/config.h)) {
    Copy-Item firmware/esp8266-relay/src/config.example.h firmware/esp8266-relay/src/config.h
}
pio run -d firmware/esp8266-relay -e esp01_1m
pio run -d firmware/esp8266-relay -e esp01_1m -t upload --upload-port COMx
```

See [platformio.ini](./platformio.ini) for the target, dependency versions, and baud rate, and [config.example.h](./src/config.example.h) for the settings. The firmware uses plaintext MQTT and connects only to the isolated legacy-device listener, never the production C3 TLS listener. See the [Deployment Guide](../../docs/deployment-guide.en.md) for listener and topic permissions.

Before flashing, keep a usable old binary, verify stable power, and record the download port and board identity. Disconnect the load while flashing. If the new firmware cannot boot, join the network, or respond on serial, stop the load test, flash the old binary again, and retain only a sanitized serial summary of the failure.

## Operation and Acceptance

- MQTT sends and receives on the board's exact topic. The board accepts only `on` and `off`. Commands must match `kind=command`, `target_device_id`, and the current `session`, and carry a 32-character lowercase hexadecimal `command_id` and the next sequence number. An exact repeat of the last command only resends the status with `reply_to`. The session and sequence reset on reconnect.
- The board sends status on connection and about once per second while online. A `kind=status` payload includes device, session, sequence, state, and GPIO level. The 115200-baud serial console accepts newline-delimited `status`, `on`, and `off`. The read-only `status` command emits diagnostics on serial. A successful `publish()` confirms only the local write.
- Start with an isolated low-voltage load and check power-on off, switching, duplicate commands, reconnect, and topic isolation. Compare reports with the physical output and record build, serial and MQTT checks, and field load acceptance separately. See [main.cpp](./src/main.cpp).

Replay matching checks sequence, command ID, and action after validating session and target. A matching replay only republishes the status and leaves GPIO unchanged. [Relay sequence](../../docs/architecture.en.md#relay-control)

## Troubleshooting and Rollback

| Symptom | Check first | Boundary |
| --- | --- | --- |
| Serial download fails | Download cable, power, GPIO0 boot state, serial port | Use a known cable/port; do not change the pin definition to work around wiring |
| Wi-Fi or MQTT does not connect | Local SSID, credentials, broker address, and client ID in `config.h` | Keep credentials local; never commit them or paste them into a ticket |
| A page command has no effect | Topic, target, session, sequence and reply | Check the latest report and serial `status`. An exact replay of the last accepted command in the same session resends its report. Use the current session’s next sequence only for a confirmed new operation. |
| `publish()` succeeds but the load does not act | Relay wiring, current capacity, actual GPIO level, relay sound | A local publish does not prove broker delivery or physical action |
| Another board receives traffic | That board's `DEVICE_CHANNEL` and listener ACL | Disconnect the load, fix the isolated listener or topic, and retest |

Firmware rollback requires reflashing the old version over serial; MQTT cannot restore it remotely. After a failed load test, disconnect the load and return to the isolated low-voltage procedure.

## License

Copyright (c) 2026 不知名网友. All rights reserved. [LICENSE](../../LICENSE).
