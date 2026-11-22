# Deployment Guide

Language / 语言：**English** · [简体中文](部署说明书.md)

This guide is for operations personnel. It explains how to deploy the monitoring web frontend and backend to two Ubuntu virtual machines and connect the existing OTA service. Addresses, accounts, passwords, tokens, certificates, real topics, and device registrations use placeholders only; actual values must be stored in restricted runtime configuration.

## Current Dual-VM Deployment Verification

- The frontend VM uses nginx to host `apps/monitor-web/dist`; port `80` redirects to `443`, and `/api/` reverse-proxies only to the backend control port.
- Browser-side TLS uses a separate internal Web CA. This CA supports controlled-environment web certificate verification only; it is not a formal public CA and must not replace the OTA/MQTT device-trust CA.
- The backend OTA HTTPS health check uses the backend runtime MQTT/OTA CA: `curl --cacert <backend-ota-ca> https://<backend-host>:<healthz-port>/healthz`, expecting HTTP `200`.
- `package-lock.json` is synchronized with the local workspace. Run `npm ci` only from a release directory containing every workspace manifest; a partial workspace tree can fail installation.
- `nginx`, `revc-console.service`, and `revc-ota.service` are included in deployment acceptance. This verification performs no real OTA publishing, activation, device download, or C3 operation.

## 1. Deployment Target

Standard topology:

| Node | Component | External entry | Description |
| --- | --- | --- | --- |
| Frontend VM | nginx, `apps/monitor-web/dist` | `http(s)://<frontend-host>/` | Hosts static pages; `/api/` reverse-proxies to the backend |
| Backend VM | `revc-console.service` | `http://<backend-console-host>:<console-port>/` | Login, monitoring API, rules, and OTA page proxy |
| OTA service | `apps/monitor-server` | `https://<ota-host>:<ota-port>/` | Publishing, activation, device APIs, SQLite, and MQTT runtime |
| MQTT Broker | TLS Broker | `mqtts://<broker-host>:<broker-port>/` | Can be deployed independently or per the existing lab topology |

This deployment does not change the C3 firmware and performs no real publishing or activation.

## 2. Prerequisites

### 2.1 Hosts

- Two Ubuntu VMs that can reach each other.
- The frontend VM can reach the backend VM control port.
- The backend VM can reach the OTA service and the MQTT Broker.
- Open only necessary ports: frontend `80/443`; the backend control port only to the frontend; OTA and Broker ports only to authorized nodes.

### 2.2 Software

- Node.js `>=22.20.0`.
- Python 3 with venv.
- nginx.
- SQLite native extension matching the Node version.
- `tar`, `scp`, or an equivalent secure file transfer tool.

### 2.3 Runtime Data

Prepare, but do not commit to the repository:

- `.dev/actuators/`: relay bindings and restricted credentials.
- `.dev/monitor-web/sensors.json`: telemetry connection configuration.
- `.dev/monitor-web/rules.json`: rule persistence file.
- `console.env`: console and OTA adapter configuration.
- Service token, CA, certificate, and private key files.

File permissions should be restricted to the service account; private keys and tokens must not enter build artifacts, logs, or documents.

## 3. Build the Frontend

Run from the project root:

```sh
npm ci
npm run typecheck
npm run build -w @revc/monitor-web
```

The build output is located in `apps/monitor-web/dist`. Keep the following after building:

- `index.html`.
- JS, CSS, and static assets.
- Build files under `assets/`.

Do not copy `.dev`, tokens, private keys, databases, or raw logs to the frontend VM.

## 4. Deploy the Frontend VM

### 4.1 Publish Static Files

Publish `apps/monitor-web/dist` to:

```text
/opt/revc-web/dist
```

Confirm the directory is readable by the nginx user and contains no runtime configuration.

### 4.2 nginx Configuration

Create or update the site configuration:

```nginx
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;
    root /opt/revc-web/dist;

    location /api/ {
        proxy_pass http://<backend-console-host>:<console-port>;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location / {
        try_files $uri /index.html;
    }
}
```

Use HTTPS in production and redirect `80` to `443`. `proxy_pass` may only point to the backend control port; do not expose the OTA service token directly.

### 4.3 Verification

```sh
sudo nginx -t
sudo systemctl reload nginx
curl -fsS http://<frontend-host>/ >/dev/null
curl -sS -o /dev/null -w '%{http_code}\n' http://<frontend-host>/api/session
```

Expected:

- The home page and static assets return `200`.
- Accessing protected APIs without a session returns `401`.
- Direct access to the backend control port does not bypass the trusted-host restriction.

## 5. Deploy the Backend VM

### 5.1 Directory Structure

Recommended:

```text
/opt/revc-console/
  apps/monitor-web/
    server.py
    ota_proxy.py
    runtime.py
    dist/
  tools/relay.py
  .dev/
    actuators/
    monitor-web/
  venv/
  console.env
```

`venv/`, `.dev/`, and `console.env` do not enter the code package. Keep runtime data and credentials when upgrading code.

### 5.2 Python Environment

```sh
python3 -m venv /opt/revc-console/venv
/opt/revc-console/venv/bin/pip install -r /opt/revc-console/apps/monitor-web/requirements.txt
```

### 5.3 `console.env`

Use a restricted-permission file or systemd environment injection:

```text
CONSOLE_BIND=<backend-bind-address>
CONSOLE_PORT=<console-port>
CONSOLE_HOSTS=<frontend-host>
OTA_BASE_URL=https://<ota-host>:<ota-port>
OTA_SERVICE_TOKEN_FILE=/opt/revc-console/secrets/service.token
OTA_CA_FILE=/opt/revc-console/secrets/ota-ca.crt
OTA_TIMEOUT_SECONDS=30
```

`OTA_BASE_URL` must be a plain HTTP(S) origin. The browser cannot read `OTA_SERVICE_TOKEN_FILE`; the server reads that file only when requesting OTA APIs.

### 5.4 systemd

```ini
[Unit]
Description=RevC monitor console backend
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=<service-user>
WorkingDirectory=/opt/revc-console
EnvironmentFile=/opt/revc-console/console.env
ExecStart=/opt/revc-console/venv/bin/python -B -u apps/monitor-web/server.py
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

Enable and start:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now revc-console.service
sudo systemctl status revc-console.service
```

The service still defaults to binding a loopback address; when deployed separately, explicitly configure the bind address and trusted frontend hosts.

## 6. Connect the OTA Service

The OTA service runs `apps/monitor-server` and provides:

- Artifact upload and publishing.
- The active pointer.
- Activation records.
- Device OTA reports.
- SQLite storage.
- Optional MQTT ingestion.

Before deployment, save a consistent SQLite snapshot, runtime configuration, artifact directory, and previous release directory. After switching the service, verify:

```text
GET /healthz                         -> 200
GET /device/v1/ota/manifest          -> 401 unauthenticated
GET /api/ota/active                 -> 200 read-only query
GET /api/ota/reports                -> 200 read-only query
```

Actual paths and ports follow the configuration contract of `apps/monitor-server`. Do not place the service token in the frontend VM, URLs, or browser storage.

## 7. Upgrade Process

1. Run `npm ci`, `typecheck`, `build`, `test`, and `test:dist` in a separate release directory.
2. Back up SQLite, runtime configuration, the artifact directory, and the service unit.
3. Upload the new code to a temporary directory.
4. Verify the file manifest and hashes.
5. Replace only the code directory, keeping `.dev`, `venv`, certificates, and credentials.
6. Restart `revc-console.service` and the necessary OTA services.
7. Verify frontend assets, API status codes, service self-start, and read-only OTA queries.
8. Watch logs for error codes and sanitized summaries; do not record tokens, passwords, or full responses.

## 8. Rollback

1. Stop subsequent batches.
2. Restore the previous release directory and the corresponding service unit.
3. Check compatibility between the old code and the current SQLite schema.
4. Restore the pre-switch SQLite snapshot if necessary and record new writes during the switch window.
5. Restart services and retest the home page, static assets, API status codes, and read-only OTA queries.
6. Keep the rollback result and a sanitized audit summary.

### 8.1 Roll Back a Frontend-Only Release

1. Acquire the frontend deployment lock and run `nginx -t`.
2. Move the current static directory to a separate retained location and restore `dist.rollback-<release-id>` as `dist`. Keep the previous release's hashed assets available to existing browser tabs.
3. Reload Nginx. Check the HTTPS home page, entry JS/CSS, and `/api/session`, then switch between Platform Overview and Real-time Monitoring. Keep the backend, configuration, and database in place.

## 9. Security Configuration

- Use HTTPS in production and limit the control port to the frontend VM only.
- `CONSOLE_HOSTS` contains only the frontend reverse-proxy hosts.
- All tokens, passwords, certificates, and private keys use restricted-permission files.
- Do not write real addresses, accounts, credentials, device identifiers, release records, or raw logs into documents.
- OTA write operations require a login session, same-origin Origin, and CSRF.
- Do not perform App OTA across different `partition_layout`; do not use a merged full-chip image for application OTA.

## 10. Troubleshooting

| Symptom | Check |
| --- | --- |
| Home page 404 | nginx `root`, `try_files`, and build output |
| Static asset 404 | paths referenced by `index.html` and build hash |
| API 401 | login session, cookie, and session expiry |
| API 403 | `Host`, Origin, CSRF, and `CONSOLE_HOSTS` |
| API 502/504 | backend port, service status, reverse-proxy address, and timeout |
| OTA 503 | `OTA_BASE_URL`, token file permissions, CA, and upstream service |
| Page has data but switches are disabled | device freshness, bindings, and recent reports |
| OTA activated but not completed | query activation and device reports, wait for `applied` |

## 11. Deployment Acceptance Checklist

- [ ] The frontend VM nginx is started and enabled at boot.
- [ ] The frontend home page, JS, and CSS all return `200`.
- [ ] `/api/` correctly reverse-proxies to the backend.
- [ ] The backend `revc-console.service` is started and enabled at boot.
- [ ] The backend trusts only the frontend reverse-proxy hosts.
- [ ] Unauthenticated APIs return `401` and illegal write operations return `403`.
- [ ] OTA active, activation, and reports read-only queries are available.
- [ ] Tokens, passwords, and private keys have not entered the frontend, documents, or logs.
- [ ] SQLite, configuration, and the artifact directory are backed up.
- [ ] One code upgrade and one rollback drill have been completed.

### 11.1 Monitoring Web Regression Checklist

- [ ] Switch quickly among Platform Overview, Real-time Monitoring, Data Analysis, and System Management. Check direct links, Back and Forward, delayed responses, recovery from a one-off asset failure, and feedback on persistent failure.
- [ ] Confirm that the top of Real-time Monitoring has no device name or ID search. With sample data, check the empty device list, expired readings, the last snapshot during an outage, and automatic recovery. Use simulated command receipts to check waiting, success, failure, timeout, and mismatch.
- [ ] Check widths of 360, 390, 768, and 1440 pixels. At 390 pixels, switch pages, open and close device details, and verify that focus returns to the trigger.
- [ ] Open the rule chain from a light-level anomaly. Check the source, rules for the metric, trigger time, and device receipt. Test disjoint and overlapping threshold ranges.
- [ ] Verify that administrators can open OTA in System Management and that auditors and sub-users cannot see the workbench. Use simulated tasks to exercise preflight, storage, activation, and device application.
- [ ] Compare initial and lazy asset budgets, sample the first workspace switch, check the deployed static files, and verify that existing tabs continue working or recover automatically.

## 12. Related Documents

- [Project Overview](项目总体总结.md)
- [Project User Guide](项目使用说明书.md)
- [Project Design](项目设计文档.md)

## YOLO lamp detection

[中文版：YOLO 灯泡识别](部署说明书.md#yolo-灯泡识别)

The GPU host runs `deploy/vm/vision_yolo_gateway.py` under `revc-vision-yolo.service`. On startup it verifies the SHA-256 digest and loads the pinned YOLO11n checkpoint. The inference endpoint accepts mutually authenticated TLS requests from VM2 only. RTSP credentials are held in VM2's `preview-sources.json`. VM2 sends JPEG frames to the inference service.

The private `lamp-inference.json` and `lamp-inference-tls/` live in the VM2 vision data directory. The TLS directory contains `ca.pem`, `client.pem`, and `client.key`. Configure `cameraId`, an HTTPS `endpoint`, checkpoint `sha256`, and `regions`. Start with `"regions": {}` and confirm that live frames arrive in **Vision → Camera links**. Once both lamps are consistently visible, set `regions.lamp1` and `regions.lamp2` to their respective `[x1, y1, x2, y2]` rectangles. Use coordinates normalized from 0 to 1 across the entire frame. The two rectangles must not overlap. Restart `revc-console.service` after saving.

Each lamp requires three matching frames for confirmation. Missing, occluded, conflicting, or stale detections display **Unknown**. Confirmed on/off changes appear in the vision events list. For acceptance, check both lamps on, only lamp 1 on, only lamp 2 on, and both lamps off, then check the state after stream loss. Recalibrate when the camera angle changes.

To roll back, restore the previous VM1 `dist` and VM2 `apps/monitor-web`, restart `revc-console.service`, and stop `revc-vision-yolo.service` on the GPU host. Retain the checkpoint and private settings for a later restore.
