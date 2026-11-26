# RevC Monitoring Web

Languages: [中文](./README.md) | **English**

`@revc/monitor-web` is the authenticated RevC gateway console. It displays acquisition endpoints and relay state, provides history charts, device management, rule chains, and an application-OTA interface for local preflight, publishing, activation, and status queries.

Related documents: [Project User Guide](../../docs/project-user-guide.en.md) · [Deployment Guide](../../docs/deployment-guide.en.md) · [Project Design](../../docs/project-design.en.md)

See the [Web Changelog](../../docs/web-changelog.en.md) for releases and remaining verification.

## Source entry points

| File | Responsibility |
| --- | --- |
| `src/workspaces.js` | Top-level navigation and entry permissions. See the user guide for operating steps |
| `src/views/Dashboard.vue`, `src/views/RuleChain.vue` | Live monitoring, relay control, endpoint rules, and staged edits |
| `src/views/VisionView.vue`, `lamp_inference.py` | Live video and inference status, lamp identity binding, and state tracking |
| `src/views/OtaUpgrade.vue`, `src/ota/` | Image preflight, publication, activation, and device reports |
| `server.py`, `runtime.py`, `automation_control.py` | Flask sessions and APIs, telemetry and rules, control mode and dispatch permits |
| `ota_proxy.py` | Adapter between the console and OTA services |

## Dependencies and Build

- Node.js `>=22.20.0`.
- Python 3 plus Flask and Paho MQTT from `apps/monitor-web/requirements.txt`.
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

Write operations require a login session, same-origin request, valid CSRF header, and trusted Host. The browser never reads or stores the service token; only the server reads the token file.

## Development checks

Run these commands from the repository root. The web build includes CSS processing and performance-budget checks.

```sh
npm run test -w @revc/monitor-web
python -m unittest discover -s tests -p "test_monitor_web.py"
python -m unittest discover -s tests -p "test_lamp_inference.py"
python -m unittest discover -s tests -p "test_rule_shadow.py"
npm run build -w @revc/monitor-web
```

For workspace-wide checks, also run `npm run typecheck` and `npm run build`. For browser checks, use isolated local state and follow the user guide to check switch alignment on wide and narrow screens, mode changes, and the rule and vision entry points. The Python shadow evaluator covers leases, held conditions, cooldowns, and arbitration between opposite actions with synthetic results. See the Web Changelog for field acceptance records.

Stop before upload if OTA preflight fails. Publication stores the candidate, activation moves the active pointer, and the device's `applied` report confirms the upgrade. After a timeout or conflict, query using the original `activation_id`. See the [OTA Upgrade Manual](../../docs/ota-upgrade-manual.en.md).

## License

Copyright (c) 2026 不知名网友. All rights reserved. [LICENSE](../../LICENSE).
