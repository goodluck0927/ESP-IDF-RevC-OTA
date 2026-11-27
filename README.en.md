# ESP-IDF-RevC-OTA

[简体中文](README.md) · [LICENSE](LICENSE)

The All-Domain IoT Device Monitoring and Remote Control System (RevC) supports workshops, warehouses, campuses, laboratories, greenhouses, and custom sites. An ESP32-C3 gateway collects readings over RS485 and reports them through EMQX. The web console shows readings, device status, and trends, controls ESP8266 actuators, manages automation rules, and publishes C3 firmware; an optional YOLO service recognizes lamp states from camera frames. Release and activation records can be stored in SQLite or PostgreSQL.

Current feature baseline: the 2026-11-27 feature commit `5660e72` was introduced into GitCode `main` by merge commit `52c252a`. Phones and tablets use a right-side collapsible drawer; page tabs are merged into child entries. The console persists valid sensor samples asynchronously to PostgreSQL history storage, while page service and MQTT ingestion continue if the database is unavailable. Later documentation revisions do not change that functional conclusion.

## Start here

| What you need to do | Read |
| --- | --- |
| Sign in, read sensors, switch a device, or create a rule | [Project User Guide](docs/project-user-guide.en.md) |
| Try the console locally or deploy and update the web and console services | [Deployment Guide](docs/deployment-guide.en.md) |
| Install EMQX, configure access, and connect gateways | [EMQX MQTT deployment](docs/deployment-guide.en.md#emqx-mqtt-deployment) |
| Deploy YOLO, configure bulb detection, and verify it on site | [YOLO lamp detection](docs/deployment-guide.en.md#yolo-lamp-detection) |
| Update ESP32-C3 firmware remotely | [OTA Upgrade Manual](docs/ota-upgrade-manual.en.md) |
| Review components, verified behavior, and remaining work | [Project Overview](docs/project-overview.en.md) |
| Look up hardware, protocols, and engineering acceptance criteria | [Project Design](docs/project-design.en.md) |
| Migrate SQLite data or back up and restore PostgreSQL | [PostgreSQL setup and recovery](docs/deployment-guide.en.md#postgresql) |
| Look up versions and deployment records | [C3 Firmware Changelog](docs/version-changelog.en.md) · [Web Changelog](docs/web-changelog.en.md) |
| Browse all documentation and maintenance rules | [Documentation Index](docs/README.md) |

## Module Documentation

| Module | Documentation |
| --- | --- |
| Monitoring web application | [中文](apps/monitor-web/README.md) · [English](apps/monitor-web/README.en.md) |
| Monitoring and OTA backend | [中文](apps/monitor-server/README.md) · [English](apps/monitor-server/README.en.md) |
| Shared contracts | [中文](packages/contracts/README.md) · [English](packages/contracts/README.en.md) |
| OTA release CLI | [中文](tools/ota-cli/README.md) · [English](tools/ota-cli/README.en.md) |
| Modbus simulator | [中文](tools/modbus-simulator/README.md) · [English](tools/modbus-simulator/README.en.md) |
| C3 firmware | [中文](firmware/c3/README.md) · [English](firmware/c3/README.en.md) |
| ESP8266 relay firmware | [中文](firmware/esp8266-relay/README.md) · [English](firmware/esp8266-relay/README.en.md) |
| Legacy ESP8266 firmware | [中文](firmware/esp8266-legacy/README.md) · [English](firmware/esp8266-legacy/README.en.md) |
| Web host deployment component | [中文](deploy/hosts/frontend/README.md) · [English](deploy/hosts/frontend/README.en.md) |

## System connections

| Connection | Responsibility |
| --- | --- |
| Browser → web host → monitoring service | nginx serves the Vue application over HTTPS and proxies `/api/` to `revc-console`. The console handles sign-in, device control and rules. |
| RS485 sensors → ESP32-C3 → EMQX | The C3 reads Modbus RTU sensors and reports status and telemetry over MQTT. |
| `revc-console` ↔ EMQX ↔ ESP8266 relays | Commands and device reports use dedicated device topics. The global Automation Control switch selects the source for relay commands. |
| Browser or release CLI → OTA service ← C3 | The web console proxies administrator requests. Devices download firmware and report results over HTTPS. OTA release records and gateway telemetry can use SQLite or PostgreSQL. |
| Camera → monitoring service → GPU inference service | The monitoring service reads the stream and provides live video. Optional YOLO inference classifies lamps from selected frames. |

Desktop users keep the persistent sidebar. On phones and tablets, the top-bar button opens the drawer, where workspace modules are parents and page tabs are children.

## Development

Use Node.js `>=22.20.0`. The native SQLite extension must match the active Node.js major version.

```sh
npm ci
npm run typecheck
npm run build
npm test
```

The deployment guide covers local startup and an installation with separate web and monitoring hosts. [Deployment Guide](docs/deployment-guide.en.md)

Focused verification:

```sh
npm run test -w @revc/monitor-web
npm run build -w @revc/monitor-web
python -m unittest discover -s tests -p test_monitor_web.py
```

## Security Boundaries

- Do not place passwords, tokens, private keys, real addresses, device identifiers, complete firmware, or raw logs in the repository or documentation.
- The browser neither reads nor stores the service token; write operations require a login session, same-origin requests, and CSRF protection.
- Publishing only stores a candidate release, while activation only moves the active pointer. A device upgrade is complete only after the device reports `applied`.
- App OTA must match the chip, board, and partition layout. Never use a merged full-flash image.

## License

Copyright (c) 2026 不知名网友. All rights reserved. Access and use are limited to members of the Zhiyun Workshop (智云工坊) at Tianjin Electronic Information College (天津电子信息学院) for internal communication, research, and learning. Prior written permission is required to copy, modify, distribute, publish, sublicense, or disclose all or part of the software to any third party outside the workshop.

Third-party components retain their applicable licenses. See the [LICENSE](LICENSE) for the full terms.
