# ESP8266 Legacy Relay Patch

Languages: [中文](./README.md) | **English**

This directory stores only a minimal patch for legacy ESP8266 relay source. It reproduces an older status-report cadence and is not a standalone firmware project.

Related documents: [Project User Guide](../../docs/project-user-guide.en.md) · [Deployment Guide](../../docs/deployment-guide.en.md) · [Project Design](../../docs/project-design.en.md)

## Files

| File | Purpose |
| --- | --- |
| `fan-status-1s.patch` | Changes the legacy relay status interval from 5000 ms to 1000 ms |

The patch context requires `src/main.cpp` to contain `lastRelayStatus`, `RELAY_STATUS_INTERVAL`, and adjacent custom-publish variables. The target source must match that context.

## Usage Boundary

```sh
git apply --check firmware/esp8266-legacy/fan-status-1s.patch
git apply firmware/esp8266-legacy/fan-status-1s.patch
```

Run these commands in the legacy source tree containing the matching `src/main.cpp`. Do not apply this patch directly to `firmware/esp8266-relay`; their structures and MQTT semantics differ.

## Verification

- Compare the status-period configuration before and after applying.
- Use no-load serial/MQTT tests to confirm the one-second cadence and reconnect behavior without blocking the main loop.
- Do not record Wi-Fi or MQTT passwords, device identifiers, or raw logs.

This patch changes reporting cadence only; it adds no authentication, hardware protection, or load-acceptance capability.

## License

Copyright (c) 2026 不知名网页. All rights reserved. [Project license](../../LICENSE).
