# ESP32-C3 RevC Firmware

Languages: [中文](./README.md) | **English**

This module contains the RevC ESP32-C3 gateway firmware: Modbus RTU acquisition, MQTT 5 telemetry, device status, USB maintenance RPC, application OTA, configuration storage, and startup rollback confirmation.

Related documents: [Project User Guide](../../docs/project-user-guide.en.md) · [Deployment Guide](../../docs/deployment-guide.en.md) · [Project Design](../../docs/project-design.en.md)

## Build Environment

- ESP-IDF 6.1.
- Target `esp32c3`, 4 MiB Flash.
- The default partition layout is `legacy-c3-4m-v1`; `partitions-revc.csv` provides the `revc-4m-v1` alternative.
- Runtime network, MQTT, and trust configuration is provisioned through USB maintenance RPC. Credentials and real endpoints are not stored in `sdkconfig` or source.

```sh
. "$IDF_PATH/export.sh"
idf.py -C firmware/c3 set-target esp32c3
idf.py -C firmware/c3 build
```

On Windows, use the ESP-IDF PowerShell environment and `Invoke-idfpy`. After building, verify the target chip, embedded version, and SHA-256 with image tooling. App OTA uses only the application image `esp32c3_ota.bin`.

## Layout

| Path | Purpose |
| --- | --- |
| `main/bus_*` | Modbus admission, scheduling, UART, and CRC |
| `main/sensor_profile.c` | Sensor drivers and range/correction semantics |
| `main/telemetry_*` | Capture, JSON, delivery, QoS, and send queue |
| `main/gateway_*` | MQTT 5 sessions, status wire format, and send pump |
| `main/ota_*`, `manifest.c` | OTA state machine, manifest, and reports |
| `main/maint_*`, `rpc_frame.c` | USB framed maintenance RPC |
| `host_tests/` | Host-side C17 tests and independent Node/Python checks |

## Partitions and OTA

| Layout | App slot | Notes |
| --- | ---: | --- |
| `legacy-c3-4m-v1` | 2031616 bytes | Baseline-compatible layout, no storage partition |
| `revc-4m-v1` | 1572864 bytes | Dual OTA slots and a storage partition |

Active pointers are not interchangeable across layouts. Never perform direct App OTA across layouts; migration requires a separate approved serial process. Never use a merged full-chip image, bootloader, or partition table as an App OTA artifact.

With bootloader rollback enabled, a newly booted application remains pending until it completes self-checks and confirms validity. An upgrade is complete only after the device downloads, verifies, restarts, and reports `applied`.

## Host Tests

PowerShell:

```powershell
python firmware/c3/host_tests/run_host_tests.ps1
```

Individual `firmware/c3/host_tests/*/run.cmd` scripts can also be run. Host tests prove portable C17 logic, wire formats, and failure-state machines. An ESP-IDF target build is build verification only and does not replace electrical, RS485, OTA, or long-term hardware acceptance.

## Security and Change Boundary

- Do not store Wi-Fi, MQTT, TLS, device-token, or private-key credentials in source, build directories, or documentation.
- Do not log complete credentials, device backups, or raw packet captures.
- Before release, verify partition layout, app-slot capacity, manifest size, and SHA-256.
- Source changes require host tests, target builds, and applicable hardware acceptance. Documentation-only changes do not alter firmware behavior.

## License

Copyright (c) 2026 不知名网页. All rights reserved. [Project license](../../LICENSE).
