# ESP8266 Legacy Relay Patch

Languages: [中文](./README.md) | **English**

This directory supports maintenance of the legacy source. The patch changes `RELAY_STATUS_INTERVAL` in `src/main.cpp` from 5000 ms to 1000 ms and requires matching context around `lastRelayStatus` and the custom publish variables. Its only change is the reporting interval. See [fan-status-1s.patch](./fan-status-1s.patch).

In the controlled legacy source root, replace the patch path below with its absolute path. Run the second command only after the first succeeds. Follow the [ESP8266 relay project](../esp8266-relay/README.en.md) instructions for that separate implementation.

```sh
git apply --check --ignore-space-change /path/to/ESP-IDF-RevC-OTA/firmware/esp8266-legacy/fan-status-1s.patch
git apply --ignore-space-change /path/to/ESP-IDF-RevC-OTA/firmware/esp8266-legacy/fan-status-1s.patch
```

Review the diff to confirm the patch changes only the reporting interval. Build with the legacy project's toolchain, then check the approximately one-second online reporting interval and reconnect behavior with no load attached. Record build, reporting, and physical acceptance separately. Keep credentials and raw field records in the controlled environment.

## License

Copyright (c) 2026 不知名网友. All rights reserved. [LICENSE](../../LICENSE).
