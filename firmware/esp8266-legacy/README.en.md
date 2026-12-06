# ESP8266 Legacy Relay Patch

Languages: [中文](./README.md) | **English**

This directory supports maintenance of the legacy source. The patch changes `RELAY_STATUS_INTERVAL` in `src/main.cpp` from 5000 ms to 1000 ms and requires matching context around `lastRelayStatus` and the custom publish variables. Its only change is the reporting interval. See [fan-status-1s.patch](./fan-status-1s.patch).

Related documents: [ESP8266 relay project](../esp8266-relay/README.en.md) · [Project Design](../../docs/project-design.en.md) · [Documentation Index](../../docs/README.md). This patch is unrelated to the 2026-11-27 frontend release. It is not delivered until the legacy build, no-load reporting, and physical checks are complete.

In the controlled legacy source root, replace the patch path below with its absolute path. Run the second command only after the first succeeds. Follow the [ESP8266 relay project](../esp8266-relay/README.en.md) instructions for that separate implementation.

```sh
git apply --check --ignore-space-change /path/to/ESP-IDF-RevC-OTA/firmware/esp8266-legacy/fan-status-1s.patch
git apply --ignore-space-change /path/to/ESP-IDF-RevC-OTA/firmware/esp8266-legacy/fan-status-1s.patch
```

Review the diff to confirm the patch changes only the reporting interval. Build with the legacy project's toolchain, then check the approximately one-second online reporting interval and reconnect behavior with no load attached. Record build, reporting, and physical acceptance separately. Keep credentials and raw field records in the controlled environment.

Record the legacy source version, the reporting interval before and after the patch, and the hardware result. See the [architecture](../../docs/architecture.en.md#relay-control) for the current deployment and device reports.

## Troubleshooting and Rollback

- If `git apply --check` fails, verify the legacy project version and the `main.cpp` context; do not edit unrelated code to force the patch.
- If the build fails, confirm that dependencies, board target, and upload port match the legacy project; this repository does not define that toolchain.
- If the interval is unchanged, use serial logs to confirm the new binary was flashed, the board reconnected, and the running `main.cpp` is the modified file.
- Reconnect the load only after no-load checks pass. On any load anomaly, cut power and use the legacy project's controlled process to restore the old version.

When the patch has just been applied and no other changes are mixed in, reverse it in the same controlled source root and review the diff again. For production or field boards, rollback means reflashing the previously verified firmware over serial.

```sh
git apply --reverse --check --ignore-space-change /path/to/ESP-IDF-RevC-OTA/firmware/esp8266-legacy/fan-status-1s.patch
git apply --reverse --ignore-space-change /path/to/ESP-IDF-RevC-OTA/firmware/esp8266-legacy/fan-status-1s.patch
```

## License

Copyright (c) 2026 不知名网友. All rights reserved. [LICENSE](../../LICENSE).
