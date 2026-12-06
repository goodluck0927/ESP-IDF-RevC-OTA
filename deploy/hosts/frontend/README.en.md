# Lightweight Web Status Page

Languages: [中文](./README.md) | **English**

This module provides an optional status page and backend health proxy. It serves only static HTML, CSS, JavaScript, and `GET /api/backend-health`, making it suitable for pre-deployment checks or a minimal status panel.

Related documents: [Project User Guide](../../../docs/project-user-guide.en.md) · [Deployment Guide](../../../docs/deployment-guide.en.md) · [Project Design](../../../docs/project-design.en.md)

Current boundary: this status page is not the primary console released on 2026-11-27. If users expect login, devices, history charts, or OTA pages, install the `apps/monitor-web` build output as described in the Deployment Guide. This page only verifies that frontend files are reachable and that the console backend reports health.

## Relationship to the Main Console

- The primary console uses `apps/monitor-web/dist` and nginx for login, device management, rule chains, and OTA pages.
- This module is not the primary console and accepts no login, device command, rule, or OTA upload.
- Use it alone for frontend/backend health checks; deploy `apps/monitor-web` for full functionality.

The health probe covers the OTA response and its database probe. Check Flask sessions, MQTT, artifact downloads, and field devices separately. [Operations checks](../../../docs/operations.en.md)

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Status-page structure |
| `style.css` | Page styling |
| `status.js` | Requests only `/api/backend-health` |
| `serve.py` | Standard-library HTTP server and HTTPS health proxy |

## Run

```sh
python3 deploy/hosts/frontend/serve.py \
  --listen 127.0.0.1 \
  --port 8080 \
  --backend-host ota.example.invalid \
  --backend-port 8433 \
  --ca /secure/path/ota-ca.crt
```

Run from the repository root. Replace `ota.example.invalid` with the OTA service hostname covered by its certificate and set the actual port and CA path. Open `http://127.0.0.1:8080/` on the web host. The proxy checks HTTPS `/healthz`, expects `200` with `data.status` equal to `ok`, and uses a two-second timeout.

## Responses

| Path | Success | Failure |
| --- | --- | --- |
| `/`, `/style.css`, `/status.js` | 200 static asset | 404 |
| `/api/backend-health` | 200 `{"status":"ok"}` | 503 `{"status":"unavailable"}` |

Responses include `no-store`, `nosniff`, and a strict CSP. The service logs no request body, proxies no arbitrary path, and accepts no upload or command.

## Deployment Recommendations

- Run `serve.py` under systemd or another controlled process manager on the web host.
- Bind only to required interfaces and allow only the frontend port through the firewall.
- Store the CA file under restricted permissions and never commit it.
- Use `curl -i http://127.0.0.1:8080/api/backend-health` to verify the proxy. Exercise `503` with an unreachable test endpoint in an isolated status-page instance.

## Pre-deployment Checks and Rollback

- Before deployment, confirm that the web host can reach the OTA service certificate hostname and port, the CA covers that hostname, and the status-page port does not conflict with the main console.
- If a browser shows this page instead of the main console, verify what nginx or the process manager actually serves; full business requires `apps/monitor-web/dist`.
- If `/api/backend-health` returns `503`, check service logs, the OTA health endpoint, firewall rules, and the certificate chain. The page waits 10 seconds after each check. The proxy timeout is 2 seconds and the browser timeout is 5.5 seconds.
- Record sanitized times, listen addresses, and response codes before rollback. Stop this status-page process and restore the previous static root or service configuration; do not delete the controlled CA file.

## Troubleshooting

| Symptom | Likely cause | Action |
| --- | --- | --- |
| The page does not open | Wrong listen address, firewall block, or port conflict | Run `curl` on the web host and check listen/process state |
| The page opens but says unavailable | OTA service unreachable, certificate/hostname mismatch, or unexpected response body | Check `/healthz`, CA coverage, and `data.status` |
| Login or business pages appear | The primary console is deployed, not this module | Verify the deployment target; do not treat this module as the primary console |
| Static assets return 404 | Missing files or changed paths | Confirm the module directory is complete and restart the process |

## License

Copyright (c) 2026 不知名网友. All rights reserved. [LICENSE](../../../LICENSE).
