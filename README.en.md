# ESP-IDF-RevC-OTA

[简体中文](README.md) · [Web changelog](docs/web-changelog.en.md)

The All-Domain IoT Device Monitoring and Remote Control System (RevC) supports workshops, warehouses, campuses, laboratories, greenhouses, and custom sites. An ESP32-C3 gateway collects readings over RS485 and reports them through MQTT. Authorized users can view readings, device status, and trends, operate connected relays, and set automation rules. The repository includes firmware, a web console, an OTA backend, a release CLI, and deployment tooling for separate frontend and backend Ubuntu virtual machines. Administrators can check firmware files, publish a candidate, activate it for a compatibility target, and query activation records and device reports.

## Start here

| What you need to do | Read |
| --- | --- |
| Sign in, read sensors, switch a device, or create a rule | [Project User Guide](docs/project-user-guide.en.md) |
| Try the console locally or deploy and update the two VMs | [Deployment Guide](docs/deployment-guide.en.md) |
| Update ESP32-C3 firmware remotely | [OTA Upgrade Manual](docs/ota-upgrade-manual.en.md) |
| Review components, verified behavior, and remaining work | [Project Overview](docs/project-overview.en.md) |
| Look up hardware, protocols, and engineering acceptance criteria | [Project Design](docs/project-design.en.md) |
| Review the planned SQLite-to-PostgreSQL migration | [PostgreSQL Migration Plan](docs/postgresql-migration-plan.en.md) |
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
| VM frontend deployment component | [中文](deploy/vm/frontend/README.md) · [English](deploy/vm/frontend/README.en.md) |

## Features

- The C3 endpoint acquires RS485 sensor data and publishes status and telemetry over MQTT 5.
- The monitoring web application displays device status, history, relay controls, operation records, and rule chains.
- The OTA page preflights `app.bin` and the manifest in the browser, then publishes and activates through a server-side proxy.
- The OTA backend stores candidate images, maintains active pointers, receives device reports, and exposes query APIs.
- `revc-ota` provides packaging, publishing, activation, and status-query commands.
- The frontend VM uses nginx to host the web application and reverse-proxy `/api/`; the backend VM runs `revc-console` and the OTA service.

## Development

Use Node.js `>=22.20.0`. The native SQLite extension must match the active Node.js major version.

```sh
npm ci
npm run typecheck
npm run build
npm test
```

See the [Project User Guide](docs/project-user-guide.en.md) for local startup and the [Deployment Guide](docs/deployment-guide.en.md) for the two-VM deployment.

## Security Boundaries

- Do not place passwords, tokens, private keys, real addresses, device identifiers, complete firmware, or raw logs in the repository or documentation.
- The browser neither reads nor stores the service token; write operations require a login session, same-origin requests, and CSRF protection.
- Publishing only stores a candidate release, while activation only moves the active pointer. A device upgrade is complete only after the device reports `applied`.
- App OTA must match the chip, board, and partition layout. Never use a merged full-flash image.
