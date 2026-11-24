# ESP-IDF-RevC-OTA

[简体中文](README.md) · [LICENSE](LICENSE)

RevC monitors and controls smart-agriculture equipment. The ESP32-C3 collects RS485 sensor data and reports through EMQX. Use the web console to view telemetry, control ESP8266 actuators, manage automation rules, and publish C3 firmware.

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
| Migrate SQLite data or back up and restore PostgreSQL | [PostgreSQL Migration Plan](docs/postgresql-migration-plan.en.md) |
| Look up versions and deployment records | [C3 Firmware Changelog](docs/version-changelog.en.md) · [Web Changelog](docs/web-changelog.en.md) |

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

## Service responsibilities

- The web host serves static files through nginx and proxies `/api/`. The monitoring host runs `revc-console` for sign-in, device control, rules, and web OTA requests.
- The OTA service stores images and release records, manages the active version, and receives device reports. It supports SQLite and PostgreSQL and can run on a separate host.
- EMQX routes device messages. When vision is enabled, the GPU host runs the YOLO inference service.

## Development

Use Node.js `>=22.20.0`. The native SQLite extension must match the active Node.js major version.

```sh
npm ci
npm run typecheck
npm run build
npm test
```

The deployment guide covers local startup and an installation with separate web and monitoring hosts. [Deployment Guide](docs/deployment-guide.en.md)

## Security Boundaries

- Do not place passwords, tokens, private keys, real addresses, device identifiers, complete firmware, or raw logs in the repository or documentation.
- The browser neither reads nor stores the service token; write operations require a login session, same-origin requests, and CSRF protection.
- Publishing only stores a candidate release, while activation only moves the active pointer. A device upgrade is complete only after the device reports `applied`.
- App OTA must match the chip, board, and partition layout. Never use a merged full-flash image.

## License

Copyright (c) 2026 不知名网友. All rights reserved. Access and use are limited to members of the Zhiyun Workshop (智云工坊) at Tianjin Electronic Information College (天津电子信息学院) for internal communication, research, and learning. Prior written permission is required to copy, modify, distribute, publish, sublicense, or disclose all or part of the software to any third party outside the workshop.

Third-party components retain their applicable licenses. See the [LICENSE](LICENSE) for the full terms.
