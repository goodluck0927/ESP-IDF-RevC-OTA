# RevC OTA Backend

Languages: [中文](./README.md) | **English**

`@revc/monitor-server` is the Fastify OTA authority, with SQLite or PostgreSQL for metadata and a separate directory for artifact files. It stores application images, manages releases and the active pointer, records activations, serves device manifests and files, accepts OTA reports, and can ingest MQTT 5 gateway status and telemetry.

Related documents: [Project User Guide](../../docs/project-user-guide.en.md) · [Deployment Guide](../../docs/deployment-guide.en.md) · [Project Design](../../docs/project-design.en.md) · [Documentation Index](../../docs/README.md)

## Capabilities

- Strictly validates release manifests, application images, compatibility targets, and activation conditions.
- Re-publishing identical content under one `release_id` is idempotent; different content returns a conflict and is never silently overwritten.
- CAS prevents concurrent activation from overwriting the current active version.
- Stores device reports for `downloading`, `pending_verify`, `applied`, `failed`, and `rolled_back`.
- Supports TLS, service tokens, device tokens, a device registry, and optional MQTT 5 ingestion.

## Layout

| Path | Purpose |
| --- | --- |
| `src/app.ts` | HTTP routes and application assembly |
| `src/releases.ts`, `src/activation.ts` | Publishing, activation, and CAS |
| `src/artifacts.ts`, `src/esp-image.ts` | Artifact storage and ESP application-image validation |
| `src/device-api.ts` | Device manifest, file, and report APIs |
| `src/gateway-*.ts` | MQTT sessions, telemetry, and gateway status |
| `test/` | Unit, contract, HTTPS, database, and failure-scenario tests |
| `scripts/dist-smoke.mjs` | Built-output smoke test |

## Configuration

Copy `config-templates/monitor-server.json` and `config-templates/devices.json` into a restricted directory outside the repository, remove `_comment`, and replace every placeholder. All configured paths must be absolute, and production `public_url` must use HTTPS.

Sensitive files include service tokens, device tokens, TLS private keys, and the database. Never commit them or write them to logs.

Production configuration selects exactly one backend. Use `db_path` for SQLite, or `postgres_url_file` for an already migrated PostgreSQL database. The value is the absolute path to a restricted URL file. Local `--dev` uses SQLite by default and can select PostgreSQL with `REVC_OTA_POSTGRES_URL_FILE`. See the [PostgreSQL setup and recovery](../../docs/deployment-guide.en.md#postgresql).

## Run

From the repository root, install dependencies with `npm ci`. Use one start command per environment.

```sh
# Local development, loopback only
npm run dev:ota
```

```sh
# Configured service on the OTA service host
npm run start:ota -- --config /absolute/path/to/monitor-server.json
```

Production uses Node.js `>=22.20.0` and TLS. Keep development dependencies because `start:ota` runs through `tsx`. See systemd, rollback and MQTT.js setup in the deployment guide. [Deployment Guide](../../docs/deployment-guide.en.md)

When `mqtt_config_file` is configured, install MQTT.js on the OTA host. For OTA-only startup, use the workspace dependencies described above. The OTA database uses schema v3. Initialize or migrate PostgreSQL before starting the service. `retention_days` defaults to 90 and accepts integers from 1 to 36500. It applies to OTA reports and gateway telemetry messages. [Architecture and storage](../../docs/architecture.en.md#telemetry-and-storage)

## HTTP API

| Endpoint | Purpose |
| --- | --- |
| `GET /healthz` | Checks the OTA service and its database with `SELECT 1`. Verify MQTT, artifact downloads and the web UI separately. |
| `POST /internal/v1/ota/releases` | Publish manifest and image |
| `POST /internal/v1/ota/releases/:release_id/activate` | Activate |
| `GET /internal/v1/ota/activations/:activation_id` | Query activation result |
| `GET /internal/v1/ota/releases/:release_id/reports` | Query device reports |
| `GET /internal/v1/ota/active` | Query active |
| `GET /device/v1/ota/manifest` | Device manifest retrieval |
| `GET /device/v1/ota/files/:release_id/:filename` | Device image download |
| `POST /device/v1/ota/reports` | Device OTA status reporting |

`/internal/v1/ota/*` uses the service token; device APIs use separate device tokens. Browsers must not call internal APIs directly and should use the server-side adapter in `apps/monitor-web`.

## Tests

```sh
npm run typecheck -w @revc/monitor-server
npm run test -w @revc/monitor-server
npm run test:dist -w @revc/monitor-server
```

Publishing, activation, and device application are separate stages. Only an `applied` device report completes an upgrade.

Current boundary: this service may use SQLite or PostgreSQL for OTA metadata. Production console sensor history is a separate PostgreSQL database written by `apps/monitor-web/runtime.py`; do not share connection strings or accounts between them. Follow Deployment Guide Section 9 for OTA database migration, backup, and recovery, and Section 4.1 for sensor history checks. Firmware 0.1.34 has not been accepted on a live device and must not be marked upgraded because of the 2026-11-27 frontend release.

## License

Copyright (c) 2026 不知名网友. All rights reserved. [LICENSE](../../LICENSE).
