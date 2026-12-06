# RevC Monitoring Web

Languages: [中文](./README.md) | **English**

`@revc/monitor-web` is the authenticated RevC gateway console. It displays acquisition endpoints and relay state, provides history charts, device management, rule chains, and an application-OTA interface for local preflight, publishing, activation, and status queries.

Trend charts use the console’s in-memory window. With PostgreSQL configured, persisted samples are available for operations queries. After a restart, the chart starts with fresh samples. Queue saturation can lose samples that have yet to be stored.

Related documents: [Project User Guide](../../docs/project-user-guide.en.md) · [Deployment Guide](../../docs/deployment-guide.en.md) · [Project Design](../../docs/project-design.en.md) · [Documentation Index](../../docs/README.md)

See the [Web Changelog](../../docs/web-changelog.en.md) for releases and remaining verification.

Flask checks permissions and object scope on protected routes. Write requests require same-origin Origin and CSRF checks. The release build generates the performance report. [System architecture](../../docs/architecture.en.md) · [Performance budget report](performance-budget.md)

## Source entry points

| File | Responsibility |
| --- | --- |
| `src/workspaces.js` | Top-level navigation and entry permissions. See the user guide for operating steps |
| `src/components/ui/WorkspaceDrawer.vue`, `src/workspace-route.js` | Phone/tablet right-side drawer, category/parent/child hierarchy, and deep links |
| `src/views/Dashboard.vue`, `src/views/RuleChain.vue` | Live monitoring, relay control, endpoint rules, and staged edits |
| `src/views/VisionView.vue`, `lamp_inference.py` | Live video and inference status, lamp identity binding, and state tracking |
| `src/views/OtaUpgrade.vue`, `src/ota/` | Image preflight, publication, activation, and device reports |
| `server.py`, `runtime.py`, `automation_control.py` | Flask sessions and APIs, telemetry and rules, control mode, dispatch permits, and sensor-history writes |
| `ota_proxy.py` | Adapter between the console and OTA services |

## Dependencies and Build

- Node.js `>=22.20.0`.
- Python 3 plus Flask, Paho MQTT, and `psycopg[binary]` from `apps/monitor-web/requirements.txt`. PostgreSQL configuration may be omitted for a local demo without sensor history.
- Install and build from the repository root:

```sh
npm ci
npm run build -w @revc/monitor-web
python -m pip install -r apps/monitor-web/requirements.txt
```

## Local Run

```sh
python apps/monitor-web/server.py
```

This is the Flask entry point. Before starting, configure separate state and device directories as shown in the [Windows local demo](../../docs/deployment-guide.en.md#2-windows-local-demo) and check that the demo will not load site configuration. Flask listens on loopback `127.0.0.1:5173` by default and serves the build in `dist/` and the API. The deployment guide covers initial sign-in, read-only checks, and configuration for the web host and console host.

## API Boundary

| Endpoint | Purpose |
| --- | --- |
| `GET /api/session` | Query login state |
| `POST /api/login`, `POST /api/logout` | Create and end sessions |
| `GET /api/dashboard` | Read monitoring overview |
| `GET/POST /api/rules`, `PATCH/DELETE /api/rules/:id` | Manage rules |
| `PUT /api/automation-control` | Persist global control mode with system management permission |
| `POST /api/devices/:role/command` | Request a relay action in manual mode |
| `POST /api/ota/releases` | Upload manifest and application image |
| `POST /api/ota/releases/:release_id/activate` | Activate a published release |
| `GET /api/ota/active`, `/api/ota/activations/:id`, `/api/ota/releases/:id/reports` | Query active, activation, and device-report state |

Signed-in writes require a trusted Host, same-origin Origin and valid CSRF. Login and two-step challenges use their own checks. Administrators must complete two-step setup for protected writes. OTA reads and writes require an administrator. The server reads the service token from a restricted file.

## Development checks

The build regenerates `performance-budget.md` and `performance-budget.json`. It checks initial JS, CSS, images, total first load and the largest async chunk. The aggregate async size is reported as a metric.

Run these commands from the repository root. The web build includes CSS processing and performance-budget checks.

```sh
npm run test -w @revc/monitor-web
python -m unittest discover -s tests -p "test_monitor_web.py"
python -m unittest discover -s tests -p "test_lamp_inference.py"
python -m unittest discover -s tests -p "test_rule_shadow.py"
npm run build -w @revc/monitor-web
```

For workspace-wide checks, also run `npm run typecheck` and `npm run build`. For browser checks, use isolated local state and follow the user guide to check switch alignment on wide and narrow screens, mode changes, rule and vision entry points, phone/tablet drawer hierarchy, and unchanged desktop layout. The Python shadow evaluator covers leases, held conditions, cooldowns, and arbitration between opposite actions with synthetic results. See the Web Changelog for field acceptance records.

Current delivery boundary: on 2026-11-27, 482 frontend tests, the production build, and performance budgets passed, as did 90 console-backend tests. Production PostgreSQL writes and the TLSv1.3 link were checked. Long-duration database recovery, sample gaps after a full queue, capacity growth, independent backup/restore, and broader mobile-browser sampling remain open.

Sensor history is written asynchronously to PostgreSQL `sensor_history` by `SensorHistoryStore` in `runtime.py`, using a bounded queue and `message_hash` deduplication. `CONSOLE_HISTORY_DSN_FILE` points to a restricted connection file. Database failures are logged and retried without blocking MQTT intake or page service. To troubleshoot, check service logs, `sensor_history` row counts, endpoint distribution, and the PostgreSQL connection; never paste the DSN into documentation or tickets.

Stop the upload if OTA preflight fails. Publication stores the candidate and activation updates the active pointer. Check the target version’s `applied` report and valid telemetry for each device. Query the original `activation_id` after a timeout or conflict. See the [OTA Upgrade Manual](../../docs/ota-upgrade-manual.en.md).

## License

Copyright (c) 2026 不知名网友. All rights reserved. [LICENSE](../../LICENSE).
