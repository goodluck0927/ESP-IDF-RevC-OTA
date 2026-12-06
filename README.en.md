# ESP-IDF-RevC-OTA

[简体中文](README.md) · [LICENSE](LICENSE)

The All-Domain IoT Device Monitoring and Remote Control System (RevC) serves industrial, campus, municipal-road, warehouse, laboratory, greenhouse, and custom sites. The system organizes objects as site → area → device and supports sensor readings, device status, history charts, alerts, field inspections, relay control, automation rules, camera lamp-state verification, and OTA publication. The baseline gateway collects data over RS485/Modbus RTU and reports through EMQX; the control side uses ESP8266 actuators; release and activation records can be stored in SQLite or PostgreSQL.

"All-domain" means the same inspection, monitoring, control, and OTA workflow can be reused across industries. It does not imply that every device protocol or industry-specific algorithm is built in. Before adding industrial equipment, campus assets, or municipal-road facilities, confirm Modbus registers or conversion contracts, control-target permissions, visual-recognition targets, topics and credentials, alarm thresholds, and on-site acceptance criteria.

Phones and tablets use the workspace drawer. When sensor history is configured, the console writes valid samples asynchronously to PostgreSQL. Web charts use a rolling in-memory window. Consult the architecture for current source behavior and operations records for deployed versions.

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
| Browse all documentation and maintenance rules | [Documentation Index](docs/README.en.md) |

See [system architecture](docs/architecture.en.md) for diagrams and source entry points, and [operations, acceptance, and recovery](docs/operations.en.md) for release checks.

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
- Publication stores a candidate release and activation updates the active pointer. Accept each upgrade only after receiving an `applied` report for the target version and checking fresh, valid telemetry.
- App OTA must match the chip, board, and partition layout. Never use a merged full-flash image.

## License

Copyright (c) 2026 不知名网友. All rights reserved. Access and use are limited to members of the Zhiyun Workshop (智云工坊) at Tianjin Electronic Information College (天津电子信息学院) for internal communication, research, and learning. Prior written permission is required to copy, modify, distribute, publish, sublicense, or disclose all or part of the software to any third party outside the workshop.

Third-party components retain their applicable licenses. See the [LICENSE](LICENSE) for the full terms.
