# VM Lightweight Frontend Status Page

Languages: [中文](./README.md) | **English**

This module provides an optional VM status page and backend health proxy. It serves only static HTML, CSS, JavaScript, and `GET /api/backend-health`, making it suitable for pre-deployment checks or a minimal status panel.

Related documents: [Project User Guide](../../../docs/project-user-guide.en.md) · [Deployment Guide](../../../docs/deployment-guide.en.md) · [Project Design](../../../docs/project-design.en.md)

## Relationship to the Main Console

- The primary console uses `apps/monitor-web/dist` and nginx for login, device management, rule chains, and OTA pages.
- This module is not the primary console and accepts no login, device command, rule, or OTA upload.
- Use it alone for frontend/backend health checks; deploy `apps/monitor-web` for full functionality.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Status-page structure |
| `style.css` | Page styling |
| `status.js` | Requests only `/api/backend-health` |
| `serve.py` | Standard-library HTTP server and HTTPS health proxy |

## Run

```sh
python3 deploy/vm/frontend/serve.py \
  --listen <frontend-bind-address> \
  --port 8080 \
  --backend-host <backend-host> \
  --backend-port 8433 \
  --ca /secure/path/ca.crt
```

All values are placeholders. The service makes only an HTTPS request to `/healthz` on the specified backend, validates TLS with the explicit CA, and uses a two-second timeout.

## Responses

| Path | Success | Failure |
| --- | --- | --- |
| `/`, `/style.css`, `/status.js` | 200 static asset | 404 |
| `/api/backend-health` | 200 `{"status":"ok"}` | 503 `{"status":"unavailable"}` |

Responses include `no-store`, `nosniff`, and a strict CSP. The service logs no request body, proxies no arbitrary path, and accepts no upload or command.

## Deployment Recommendations

- Run `serve.py` under systemd or another controlled process manager on the VM.
- Bind only to required interfaces and allow only the frontend port through the firewall.
- Store the CA file under restricted permissions and never commit it.
- Verify that stopping the backend returns 503, restoring it returns 200, and all page assets return 200.

## License

Copyright (c) 2026 不知名网页. All rights reserved. [Project license](../../../LICENSE).
