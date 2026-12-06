# Deployment Guide

Language / 语言 · [简体中文](部署说明书.md) · **English**

Choose the **Windows local demo** to build and sign in to the console on one computer without devices. For shared access, choose the **Ubuntu team deployment**. The web host serves the web app over HTTPS and the monitoring service host runs the console backend. Connect an existing OTA authority or install one on the monitoring service host. Start with the read-only acceptance checks. For device updates, see the [OTA Upgrade Manual](ota-upgrade-manual.en.md).

The November 27, 2026 feature release added the phone and tablet workspace drawer and sensor history writes. Use Section 6 to verify the page, static assets and services after deployment. Where the separate history store is enabled, verify PostgreSQL writes using Section 4.1.

## Deployment order

| Situation | Follow these steps |
| --- | --- |
| Local trial | [Prerequisites](#1-prerequisites) → [Windows local demo](#2-windows-local-demo) → [User guide](project-user-guide.en.md) |
| First Ubuntu installation | [Hosts and release packages](#3-plan-the-ubuntu-hosts-and-build-the-release-packages) → [Monitoring and OTA services](#4-install-the-monitoring-service-and-optional-ota-service) → [Web files and nginx](#5-install-static-files-and-nginx-on-the-web-host) → [Read-only acceptance](#6-ubuntu-read-only-acceptance-checks) |
| Connect devices | [EMQX](#emqx-mqtt-deployment) → [C3 build and flash](../firmware/c3/README.en.md) → [Relay firmware and connection](../firmware/esp8266-relay/README.en.md) → [Register devices and rules](project-user-guide.en.md) |
| Add a database or vision service | [PostgreSQL initialization and recovery](#postgresql) · [YOLO deployment, calibration and four-state checks](#yolo-lamp-detection) |
| Maintain a live installation | [Upgrade and rollback](#7-upgrade-and-rollback) · [Troubleshooting](#8-troubleshooting) · [Firmware OTA](ota-upgrade-manual.en.md) |

Prepare the selected database before starting the OTA service in Section 4.3. Before connecting devices, verify DNS, network access, and certificate trust from each service host. Follow the dedicated acceptance steps for relay operation and firmware updates.

## 1. Prerequisites

- Get a complete checkout with the root `package.json`, `package-lock.json`, and the `apps/`, `packages/`, and `tools/` directories. Run npm commands from the repository root. Resolve installation, build, or check failures before moving on.
- Install Git, Node.js (`>=22.20.0` as required by the repository), npm, and Python 3 with `pip` and `venv`. On Windows, check your PATH with `node -v`, `npm.cmd -v`, and `python --version`. On Ubuntu, use `node -v`, `npm -v`, and `python3 --version`.
- `npm ci` installs the whole workspace, including the native `better-sqlite3` module. If a prebuilt binary for your Node version and architecture is unavailable, Windows needs Visual Studio C++ Build Tools with a Windows SDK and Python. Ubuntu needs `build-essential` and Python. Install dependencies on each OTA host.
- The Ubuntu team deployment also needs `sudo` access, systemd, nginx on the web host, curl, tar, SHA-256 tools, and secure file transfer. Prepare DNS, firewall rules, and HTTPS certificates. Replace `<...>` and `replace-with-release-id` with deployment values. Keep passwords, tokens, private keys, databases, and camera connection settings outside the checkout with access restricted to the relevant service.

## 2. Windows local demo

Open PowerShell at the root of a fresh checkout. Leave device configuration empty to see the console's empty device state. The commands create a separate temporary directory for this run. Use a free loopback port. The example uses `5173`.

```powershell
npm.cmd ci
npm.cmd run build -w @revc/monitor-web

$demo = Join-Path $env:TEMP ('revc-console-demo-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $demo | Out-Null
python -m venv "$demo\venv"
& "$demo\venv\Scripts\python.exe" -m pip install -r apps/monitor-web/requirements.txt

if (Test-Path -LiteralPath 'console.env') { throw 'Use a clean checkout without console.env for the demo.' }
$env:CONSOLE_STATE_DIR = Join-Path $demo 'state'
$env:ACTUATOR_PROFILE_DIR = Join-Path $demo 'actuators'
$env:CONSOLE_BIND = '127.0.0.1'
$env:CONSOLE_PORT = '5173'
$env:CONSOLE_HOSTS = '127.0.0.1,localhost'
# Clear external service settings inherited by this demo process.
Remove-Item Env:OTA_BASE_URL, Env:CONSOLE_HISTORY_DSN_FILE, Env:CONSOLE_HISTORY_DSN -ErrorAction SilentlyContinue
Write-Host (Join-Path $env:CONSOLE_STATE_DIR 'admin.password')
& "$demo\venv\Scripts\python.exe" -B -u apps/monitor-web/server.py
```

1. Open `http://127.0.0.1:5173/`. Sign in as `admin` using the `admin.password` file at the printed path. Read the password on the local machine only.
2. Run these read-only checks from a second PowerShell window. `/api/session` should return `200` with `{"user":null}`. `/api/dashboard` should return `401` without a cookie. After signing in through the browser, open the overview and live monitoring.

   ```powershell
   curl.exe -i http://127.0.0.1:5173/api/session
   curl.exe -i http://127.0.0.1:5173/api/dashboard
   ```

3. For the OTA CLI demo, run `npm.cmd run ota:demo` from the root. It packs, publishes, activates, and queries a synthetic image using temporary SQLite storage and its own loopback service. The expected CAS conflict appears as `409` and the script exits successfully. The demo runs independently of the web console.
4. Stop the console with `Ctrl+C` and close the demo shell to clear the environment variables set for this run.

## 3. Plan the Ubuntu hosts and build the release packages

| From → To | Example address | Purpose |
| --- | --- | --- |
| Browser → Web host | `https://<web-host>/` | nginx redirects `80` to `443`, serves static files, and proxies `/api/`. The browser uses the web certificate's trust chain. |
| Web host → Monitoring service host | `https://<monitor-host>:5443` | Use nginx on the monitoring host to terminate TLS. Python listens on `127.0.0.1:5173`. The firewall allows only the web host to reach the monitoring TLS port. |
| Monitoring service host → OTA service host | `https://<ota-host>:8433` | Optional. Verify using the OTA CA. Allow the actual listening port from authorized clients. |
| OTA service host → Database host | `<db-host>:5432` | Optional PostgreSQL storage. Cross-host connections verify TLS and the server name. See the [PostgreSQL setup and recovery](#postgresql). |
| Monitoring service host → GPU inference host | `https://<gpu-host>:8765/predict` | Optional lamp detection over mutual TLS. Camera RTSP settings reside on the monitoring service host. |
| C3 gateway and telemetry receivers → EMQX | `mqtts://<mqtt-host>:8883` | Telemetry and status requests. For relay connections on an isolated network, see [EMQX MQTT deployment](#emqx-mqtt-deployment). |

The web host verifies the monitoring host certificate. The certificate must cover the upstream hostname configured on the web host. Retain HTTP between hosts only for an existing isolated deployment with restricted inbound access.

Run the following from the repository root in a fresh shell on the Ubuntu build host. Use a clean checkout of the intended commit if the initial status check detects local changes. The repository nginx template uses reserved example hostnames. Package that template and set the actual hostnames during deployment. Package the source and `dist` from the same Git commit. Record the commit, release ID, and both SHA-256 hashes.

```sh
set -eu
test -z "$(git status --porcelain)"
npm ci
npm run typecheck
npm test
npm run build
npm run test:dist -w @revc/monitor-server

PACKAGE_DIR=$(mktemp -d)
git rev-parse HEAD
git archive --format=tar.gz --output="$PACKAGE_DIR/revc-code.tar.gz" HEAD -- \
  LICENSE package.json package-lock.json tsconfig.base.json apps packages tools config-templates deploy/hosts \
  ':(exclude)deploy/hosts/frontend/nginx-revc-web.conf'
git show HEAD:deploy/hosts/frontend/nginx-revc-web.conf > "$PACKAGE_DIR/nginx-revc-web.conf"
if grep -Eq '([0-9]{1,3}\.){3}[0-9]{1,3}' "$PACKAGE_DIR/nginx-revc-web.conf"; then
  exit 1
fi
install -m 0644 LICENSE apps/monitor-web/dist/LICENSE
tar -czf "$PACKAGE_DIR/revc-web-dist.tar.gz" -C "$PWD/apps/monitor-web" dist \
  -C "$PACKAGE_DIR" nginx-revc-web.conf
(
  tar -tzf "$PACKAGE_DIR/revc-code.tar.gz" > "$PACKAGE_DIR/revc-code.contents" || exit 1
  tar -tzf "$PACKAGE_DIR/revc-web-dist.tar.gz" > "$PACKAGE_DIR/revc-web-dist.contents" || exit 1
  for member in LICENSE config-templates/monitor-server.json config-templates/devices.json; do
    grep -Fx "$member" "$PACKAGE_DIR/revc-code.contents" || exit 1
  done
  for member in dist/index.html dist/LICENSE nginx-revc-web.conf; do
    grep -Fx "$member" "$PACKAGE_DIR/revc-web-dist.contents" || exit 1
  done
) || exit 1
(
  cd "$PACKAGE_DIR"
  for archive in revc-code.tar.gz revc-web-dist.tar.gz; do
    sha256sum "$archive" > "$archive.sha256"
    sha256sum -c "$archive.sha256"
  done
) || exit 1
printf 'Packages: %s\n' "$PACKAGE_DIR"
```

Transfer both archives to the monitoring service host, the static archive to the web host, and the source archive to a separate OTA service host if used with SCP or an equivalent tool. On each receiving host, use a directory writable only by the deployment account. Check hashes and list archive contents first, then run the extraction commands from that directory. The static archive contains `dist/` and `nginx-revc-web.conf`. The source archive includes the OTA and device registry templates under `config-templates/`. Stop if verification fails.

Transfer each archive with its matching `.sha256` file. In the restricted receiving directory, run the checks for the packages that host received.

```sh
sha256sum -c revc-code.tar.gz.sha256
sha256sum -c revc-web-dist.tar.gz.sha256
```

The source archive includes the bilingual license at its root. The static archive includes it at `dist/LICENSE`. Include the project license with standalone distributions of project firmware, tools, or YOLO deployment materials. Keep the license notices supplied with third-party components. [LICENSE](../LICENSE)

## 4. Install the monitoring service and optional OTA service

### 4.1 Install the code and Python environment

On first install, run `sudo adduser --system --group --no-create-home revc-console` to create the system user and group. Use a new release ID. `current` is the link for a first install. See Section 7 for upgrades.

```sh
RELEASE_ID='replace-with-release-id'
APP_RELEASE="/opt/revc-app/releases/$RELEASE_ID"
sudo install -d -m 0755 -o "$(id -un)" "$APP_RELEASE"
tar -xzf revc-code.tar.gz -C "$APP_RELEASE" --no-same-owner
tar -xzf revc-web-dist.tar.gz -C "$APP_RELEASE/apps/monitor-web" --no-same-owner dist
python3 -m venv "$APP_RELEASE/venv"
"$APP_RELEASE/venv/bin/python" -m pip install -r "$APP_RELEASE/apps/monitor-web/requirements.txt"
sudo install -d -m 0750 -o revc-console -g revc-console /var/lib/revc-console
sudo install -d -m 0750 -o root -g revc-console /etc/revc-console
sudo ln -s "$APP_RELEASE" /opt/revc-app/current
```

Create `/etc/revc-console/console.env`, owned by root with mode `0600`. systemd loads it before starting Python. Set `CONSOLE_HOSTS` to the browser-facing hostname that nginx forwards, without a scheme or port. Configure history and OTA as needed.

```ini
CONSOLE_BIND=127.0.0.1
CONSOLE_PORT=5173
CONSOLE_HOSTS=<web-host>
CONSOLE_TRUST_PROXY_HEADERS=1
CONSOLE_COOKIE_SECURE=1
CONSOLE_STATE_DIR=/var/lib/revc-console
CONSOLE_HISTORY_DSN_FILE=/var/lib/revc-console/history.url
OTA_BASE_URL=https://<ota-host>:8433
OTA_SERVICE_TOKEN_FILE=/etc/revc-console/service.token
OTA_CA_FILE=/etc/revc-console/ota-ca.crt
OTA_TIMEOUT_SECONDS=30
```

Both settings default to `0`, and only the value `1` enables either setting. The `1/1` values above are recommended for a verified TLS reverse proxy. Enable `CONSOLE_TRUST_PROXY_HEADERS` only after confirming that the trusted proxy is the only path to Python and overwrites `X-Forwarded-Proto`. The default Origin check uses the protocol received by Python. `CONSOLE_COOKIE_SECURE=1` adds `Secure` when issuing or clearing session and two-factor challenge cookies. A trusted `https` header also enables `Secure`. Keep both defaults for direct local HTTP.

Use just the scheme, hostname, and port in `OTA_BASE_URL`. Grant `revc-console` read access to the token and CA files, including permission to traverse their parent directories. For site integration, store `sensors.json`, `devices.json`, and `rules.json` in the state directory. Relay profiles default to its `actuators/` subdirectory. Back up and preserve the state directory and permissions when reusing an existing deployment. Verify targets and actions before enabling rules against real devices.

Configure, verify and back up the sensor history database separately from the OTA database in Section 9. Store the history connection string in `history.url` (mode `0600`, readable by `revc-console`) and point `CONSOLE_HISTORY_DSN_FILE` to it. Give the writer a dedicated database or schema and the rights to create tables and insert rows there. The console creates `sensor_history` on its first batch of valid samples. Run these checks on the database host with an authorized account and replace `your_console_history_db` with the deployment’s database name. For remote queries, use a separate read-only role and a restricted connection configuration.

```sh
console_history_db=your_console_history_db
sudo -u postgres psql -d "$console_history_db" -P pager=off \
  -c 'SELECT endpoint, received_at, illuminance FROM sensor_history ORDER BY id DESC LIMIT 20;' \
  -c 'SELECT endpoint, count(*), max(received_at) FROM sensor_history GROUP BY endpoint ORDER BY endpoint;'
```

During valid sampling, compare live console updates with the advancing latest receipt time for each enabled endpoint. If the table is missing, first check that valid samples arrive, then inspect writer logs, connectivity, TLS and permissions. MQTT intake and the page continue during database outages. Failed batches are requeued when space is available in the 4,096-item in-memory queue. Saturation or a restart can leave permanent gaps. After recovery, check the latest receipt times and row counts by endpoint and record any gaps. The trend UI reads the in-memory window. Maintainers query longer periods in the database.
### 4.2 Install the OTA service (optional)

If you have an OTA service, use its HTTPS address, CA, and authorized service token, then follow the read-only checks in Section 6. On first install, run `sudo adduser --system --group --no-create-home revc-ota` to create the system user and group. Create the configuration and data directories to match the templates.

```sh
sudo install -d -m 0750 -o root -g revc-ota /etc/revc-ota
sudo install -d -m 0750 -o revc-ota -g revc-ota /var/lib/revc-ota /var/lib/revc-ota/artifacts
```

On a dedicated OTA host, unpack the source archive into a new release directory and create `current` on the first installation. Continue with the OTA configuration and unit in this section. On a host that already has the monitoring service, reuse the release created in 4.1.

```sh
set -eu
RELEASE_ID='replace-with-release-id'
APP_RELEASE="/opt/revc-app/releases/$RELEASE_ID"
sudo install -d -m 0755 -o "$(id -un)" "$APP_RELEASE"
tar -xzf revc-code.tar.gz -C "$APP_RELEASE" --no-same-owner
sudo ln -s "$APP_RELEASE" /opt/revc-app/current
```

Copy the templates to `/etc/revc-ota/` as `server.json` and `devices.json`. Remove `_comment` from both JSON files and use absolute paths. With SQLite, the service account needs write access to the parent of `db_path`. For a migrated PostgreSQL database, replace `db_path` with `postgres_url_file` and follow the [PostgreSQL setup and recovery](#postgresql). Both backends require write access to `artifact_dir` and read access to service configuration, tokens, registry, and TLS files. The service token needs at least 32 characters. Give each device a unique device token of at least 24 characters. Register the actual compatibility targets and partition layouts. [OTA service template](../config-templates/monitor-server.json) · [Device registry template](../config-templates/devices.json)

Create `service_token_file` with one strong random token. Grant `root:revc-ota` read access and mode `0640` on the OTA host. Install the same token in `OTA_SERVICE_TOKEN_FILE` on the monitoring service host with the monitoring service group and mode `0640`. Keep device tokens separate and provision each one through the C3 maintenance flow. Grant the OTA account access to the registry and TLS files and check directory traversal permissions. [C3 configuration](../firmware/c3/README.en.md)

For direct TLS, set `listen_host` to an address on the OTA service host reachable by authorized clients, `listen_port` to `8433`, and `public_url` to `https://<ota-host>:8433` with a hostname covered by the certificate and reachable by devices. Set `tls_cert_file` and `tls_key_file`. The template ports are examples. Match them to the actual endpoint. You can omit the optional `mqtt_config_file` for a first install.

Run `npm ci` from the full release directory on the OTA service host. Keep development dependencies because the entry point below uses `tsx`. Use an authorized install account with write access to the directory. Install `node_modules` on the target host. Save this unit as `/etc/systemd/system/revc-ota.service` and replace `<absolute-node-path>`. Use `command -v node` to find the executable and verify that the service account can run it.

```ini
[Unit]
Description=RevC OTA service
Wants=network-online.target
After=network-online.target

[Service]
User=revc-ota
WorkingDirectory=/opt/revc-app/current
ExecStart=<absolute-node-path> --import tsx apps/monitor-server/src/start.ts --config /etc/revc-ota/server.json
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

### 4.3 Register and start the console backend

Save this unit as `/etc/systemd/system/revc-console.service`.

```ini
[Unit]
Description=RevC monitor console
Wants=network-online.target
After=network-online.target

[Service]
User=revc-console
WorkingDirectory=/opt/revc-app/current
EnvironmentFile=/etc/revc-console/console.env
ExecStart=/opt/revc-app/current/venv/bin/python -B -u apps/monitor-web/server.py
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

On the OTA service host, run the following for a new installation after the selected database is ready. For migration or recovery, use the PostgreSQL read and write gates.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now revc-ota.service
sudo systemctl is-active revc-ota.service
```

On the monitoring service host, start the console backend.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now revc-console.service
sudo systemctl is-active revc-console.service
```

The first start creates `/var/lib/revc-console/admin.password` and later starts reuse it. Retrieve it through a restricted channel. After signing in, enable two-step verification in account settings.

### 4.4 Terminate TLS on the monitoring service host

Use `CONSOLE_BIND=127.0.0.1`, `CONSOLE_PORT=5173`, and both security settings at `1` as shown in Section 4.1. For an existing service, run `sudo systemctl restart revc-console.service` during the maintenance window. Use `sudo ss -ltnp 'sport = :5173'` to confirm that Python listens only on loopback.

Install the nginx site from the [repository template](../deploy/hosts/monitor/nginx-revc-console.conf). Place the monitoring host certificate chain `monitor-fullchain.pem` and private key `monitor-key.pem` in the current directory. Replace the three sample values with your private addresses and certificate hostname. Run these commands on the monitoring host when enabling the site for the first time. Allow inbound `5443/tcp` from the web host only.

```sh
MONITOR_PRIVATE_IP=192.0.2.10
WEB_PRIVATE_IP=192.0.2.20
MONITOR_NAME=monitor.example.invalid
sudo install -d -m 0750 /etc/nginx/revc-console-tls
sudo install -m 0644 ./monitor-fullchain.pem /etc/nginx/revc-console-tls/server.crt
sudo install -m 0600 ./monitor-key.pem /etc/nginx/revc-console-tls/server.key
sed -e "s/192\.0\.2\.10/$MONITOR_PRIVATE_IP/g" \
    -e "s/192\.0\.2\.20/$WEB_PRIVATE_IP/g" \
    -e "s/monitor\.example\.invalid/$MONITOR_NAME/g" \
    /opt/revc-app/current/deploy/hosts/monitor/nginx-revc-console.conf \
  | sudo tee /etc/nginx/sites-available/revc-console-tls.conf >/dev/null
sudo ln -s /etc/nginx/sites-available/revc-console-tls.conf /etc/nginx/sites-enabled/revc-console-tls.conf
sudo nginx -t && sudo systemctl enable --now nginx && sudo systemctl reload nginx
```

Before applying the web host configuration in Section 5, install the monitoring service CA on the web host as `/etc/nginx/revc-console-ca.crt`. Run this check from the web host. The anonymous session endpoint should return `{"user":null}`.

```sh
MONITOR_NAME=monitor.example.invalid
WEB_NAME=web.example.invalid
curl --fail --cacert /etc/nginx/revc-console-ca.crt \
  -H "Host: $WEB_NAME" "https://$MONITOR_NAME:5443/api/session"
```

## 5. Install static files and nginx on the web host

```sh
RELEASE_ID='replace-with-release-id'
WEB_RELEASE="/opt/revc-web/releases/$RELEASE_ID"
sudo install -d -m 0755 "$WEB_RELEASE"
sudo tar -xzf revc-web-dist.tar.gz -C "$WEB_RELEASE" --no-same-owner
sudo ln -s "$WEB_RELEASE" /opt/revc-web/current
```

Use `$WEB_RELEASE/nginx-revc-web.conf` from the static archive as a starting point. The archive contains the [repository template](../deploy/hosts/frontend/nginx-revc-web.conf), which uses example hostnames. Save it to `/etc/nginx/sites-available/revc-web.conf`.

1. Replace `web.example.invalid` throughout the template with the web hostname, including `server_name`, the `308` redirect destination, and the forwarded `Host`. Set `root` to `/opt/revc-web/current/dist` and point the SSL directives to your certificate chain and private key.
2. When using the TLS example in Section 4.4, keep the HTTPS and verification directives. Set the `proxy_pass` upstream port to `5443` and use the name on the monitoring certificate for both `proxy_pass` and `proxy_ssl_name`. For an existing isolated HTTP deployment, use the `location /api/` block below, set `CONSOLE_BIND` to the monitoring host’s private IP, and verify that only the web host can reach `5173/tcp` before enabling proxy header trust.
3. Retain `404` for missing `/assets/` files, `no-store` for HTML, and the template's security headers. Enable the site on first install and resolve any duplicate `default_server` declarations. Run `nginx -t` before enabling or reloading the service.

```nginx
location /api/ {
    proxy_pass http://<monitor-private-ip>:5173;
    proxy_set_header Host <web-host>;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_read_timeout 45s;
    proxy_cookie_flags revc_console secure;
}
```

```sh
sudo ln -s /etc/nginx/sites-available/revc-web.conf /etc/nginx/sites-enabled/revc-web.conf
sudo nginx -t && sudo systemctl enable --now nginx && sudo systemctl reload nginx
```

`deploy/hosts/frontend/serve.py` can run the lightweight status page independently and exposes `/api/backend-health`. Use the nginx site and Vue build above for the full console. See the [status page guide](../deploy/hosts/frontend/README.en.md).

## 6. Ubuntu read-only acceptance checks

Run these commands from a terminal that can reach the web host. Use the separate web and OTA CAs for their respective services. The browser must also trust the web certificate issuer. If an old entry times out, check the web VM’s current IP and DNS record, then confirm that the certificate covers the current hostname or IP.

```sh
curl -sSI 'http://<web-host>/'
curl --cacert /path/to/web-ca.pem -sSI 'https://<web-host>/'
curl --cacert /path/to/web-ca.pem -si 'https://<web-host>/api/session'
curl --cacert /path/to/web-ca.pem -si 'https://<web-host>/api/dashboard'
```

- [ ] Expect a `308` or `301` redirect to the current HTTPS entry, followed by `200`, `200` with `{"user":null}`, and `401`. Pick a JS and CSS URL from the actual home page and verify that each returns `200` and the expected content type.
- [ ] Check `systemctl is-active` and `systemctl is-enabled` on the corresponding host for `nginx`, `revc-console.service`, and `revc-ota.service` if installed here. Direct connections to the console port from unauthorized sources should fail.
- [ ] Sign in over HTTPS with an authorized test account. In the browser developer tools Network panel, verify that the login response `Set-Cookie` includes `Secure`. With two-factor authentication enabled, check the challenge cookie after password login and the session cookie after verification. Record only the attributes checked.
- [ ] Sign in and switch among overview, live monitoring, analytics, and system management. Check at phone width, refresh, use browser Back and Forward, and check new and already-open tabs. For empty state, verify that no devices are shown. With authorized test data, check readings and device status. Use a signed-out browser to check that protected views prompt for login.
- [ ] If OTA is connected, use its CA on the monitoring service host to check `200` for health and `401` for the device manifest without a token. As an administrator in the browser, query `/api/ota/active` for a valid compatibility target. Use known IDs for read-only checks of `/api/ota/activations/<activation_id>` and `/api/ota/releases/<release_id>/reports`. On a new install, perform the checks for which records are available. An empty list or active result is valid when there is no matching record.

```sh
curl --cacert /path/to/ota-ca.pem -si 'https://<ota-host>:8433/healthz'
curl --cacert /path/to/ota-ca.pem -si 'https://<ota-host>:8433/device/v1/ota/manifest'
```

## 7. Upgrade and rollback

1. Record the live `current` targets, release hashes, and service settings. Back up the console state, private configuration, and systemd and nginx settings. If OTA is installed, also back up SQLite and the artifacts directory. Stop the relevant writers in a maintenance window and take a consistent snapshot of the database and artifacts. For PostgreSQL, follow the [PostgreSQL setup and recovery](#postgresql). Copying an open SQLite main file can miss data from the WAL. Check that the backup restores in an isolated environment.
2. Extract the release, install dependencies, and run preliminary checks in a new release directory. Keep the previous release and the separate state directories. For a frontend-only update, switch `current` on the web host. For an update to both hosts, check the compatibility of the old and new APIs and state formats before switching both during the maintenance window. Retain applicable old hashed `assets/` for already-open tabs.
3. Switch `current` atomically via a temporary symlink in the same directory. This example is for the web host. Verify that the target contains `dist/index.html` and that the temporary link name is free. Use the same approach for `/opt/revc-app/current` on the monitoring service host and restart affected backend services. Reload systemd configuration when unit files change.

   ```sh
   RELEASE_ID='replace-with-release-id'
   sudo ln -s "/opt/revc-web/releases/$RELEASE_ID" "/opt/revc-web/.next-$RELEASE_ID" &&
   sudo mv -Tf "/opt/revc-web/.next-$RELEASE_ID" /opt/revc-web/current &&
   sudo nginx -t && sudo systemctl reload nginx
   ```

4. Rerun the checks in Section 6. If the home page, sign-in, or APIs fail, pause the rollout and repoint each affected `current` link to its recorded target. Restore affected nginx or service settings, restart affected services, and retest. For a static-file failure, roll back the web host only. If state formats are incompatible, stop writers and preserve the failed state before restoring related data from the same snapshot. A database restore can revert active pointers and reports. Follow the PostgreSQL runbook for the write gate and keep the failed database and artifacts available for reconciliation.

## 8. Troubleshooting

| Symptom | First checks |
| --- | --- |
| `npm ci` fails at `better-sqlite3` | Check Node architecture and version, prebuilt binary download, the C++ toolchain, and Windows SDK. Reinstall for the target host. |
| Python exits during startup | Check the venv, `tools/relay.py`, `dist/index.html`, port availability, state-directory write access, and JSON format. On the monitoring service host check `sudo journalctl -u revc-console.service -n 50 --no-pager`. |
| Home page works but switching views shows a blank page | Check the browser Network panel for missing hashed JS and CSS. Check `current` and caching. Confirm missing `/assets/` paths return `404`. Restore the matching static files from the previous release and retest. |
| `/api/session` returns `400` or the proxy returns `502/504` | For `400`, check `Host` and `CONSOLE_HOSTS`. For gateway errors, check the listener on the monitoring service host, firewall rules, upstream protocol, and certificate. |
| `401` or `403` | Check sign-in, cookies, permissions, same-origin Origin, write requests' `X-Console-CSRF` header, and admin two-step verification. |
| OTA `503` or TLS validation failure | Check the address, port, certificate SAN, CA, system clock, token file permissions, and OTA service logs. Repair the trust chain and retest. |
| No live readings or device controls are unavailable | This is expected with an empty configuration. For connected devices, check broker TLS, authorized topics, bindings, data freshness, and device reports. |

## PostgreSQL

This section covers the database behind `monitor-server`. Console accounts, rules and camera settings stay in `CONSOLE_STATE_DIR`. The OTA images stay in `artifact_dir`, which must be backed up at the same freeze point as the database. Keep exactly one writable OTA service instance during a migration or recovery.

| Situation | Procedure |
| --- | --- |
| New installation using SQLite | Keep `db_path` and follow [Install the optional OTA service](#42-install-the-ota-service-optional). The service initializes SQLite on startup. |
| New installation using PostgreSQL | Prepare the database roles and an empty UTF-8 target in 9.1. Initialize it with an empty SQLite v3 snapshot in 9.2, grant runtime access in 9.3, and verify the service in 9.6. |
| Existing SQLite service | Complete 9.1–9.3, then reopen traffic using 9.6. Record the freeze and first-write times. |
| Existing PostgreSQL schema v2 | Back up the deployment and rehearse the [v3 schema upgrade](#93a-upgrade-an-existing-postgresql-v2-database). |
| Existing PostgreSQL service | Use 9.5 for backup and restore. Use 9.4 to choose evidence-preserving rollback steps if cutover fails. |

### 9.1 Ubuntu prerequisites and roles

On a fresh Ubuntu database host, install the distribution PostgreSQL package. For an existing instance, continue with configuration and connection checks. Locate the active configuration files and back them up before editing.

```sh
sudo apt update
sudo apt install postgresql
sudo systemctl enable --now postgresql
sudo -u postgres psql -d postgres -X -c 'SHOW config_file' -c 'SHOW hba_file'
```

Set the private listening address and TLS in the instance's `postgresql.conf`. Install the certificate chain and private key with permissions that let the database process read them. Replace the example address and paths.

```ini
listen_addresses = 'localhost,<db-private-ip>'
ssl = on
ssl_cert_file = '/secure/path/postgres-server.crt'
ssl_key_file = '/secure/path/postgres-server.key'
```

Authorize the actual databases, roles and client addresses in `pg_hba.conf`. Place the rules before any broader matching rules. Add separate rules for the recovery database and restrict network access and the firewall to these clients.

```text
hostssl revc_ota revc_runtime <ota-host-address>/32 scram-sha-256
hostssl revc_ota revc_owner   <maintenance-host-address>/32 scram-sha-256
```

Use `/128` for a single IPv6 address. Restart the active instance in the maintenance window after changing its listening address, then follow the role and connection checks below. Use the same address in both rules if the authorized maintenance tools run on the OTA host.

- **Database host.** Enable PostgreSQL TLS and limit network access to the OTA service host and authorized import and backup hosts. Configure `hostssl` and SCRAM authentication in `pg_hba.conf` for the relevant sources, databases, and roles. Issue a certificate that covers the connection hostname and install the full certificate chain. Verify DNS, connectivity, certificate trust, and hostname matching from the actual client hosts first.
- **OTA service host.** Run `npm ci` in the full release directory at `/opt/revc-app/current` with the Node.js and npm versions required by the repository. Keep `tsx` and verify that `better-sqlite3` loads on the host. Prepare `sqlite3`, the PostgreSQL client tools, GNU `tar`, and `sha256sum`. Use a `pg_dump` major version at least as new as the source server, use the matching `pg_restore` version, and restore to the same server major version or a compatible version tested in rehearsal.
- **Separate identities.** `revc_owner` owns the database and handles import, backup, restore, and grants. `revc_runtime` is the application login. It needs neither superuser or database-creation privileges nor membership in the owner role. Run the role creation example as an administrator on the database host and enter each role's password at the prompt. For existing roles, verify attributes and memberships before reuse.

```sh
sudo -u postgres psql -d postgres -X -v ON_ERROR_STOP=1 <<'SQL'
SET password_encryption TO 'scram-sha-256';
CREATE ROLE revc_owner LOGIN;
CREATE ROLE revc_runtime LOGIN;
\password revc_owner
\password revc_runtime
SQL
```

Create a dedicated empty UTF-8 database on the database host. The example uses `revc_ota` for import. For recovery, set `revc_db` to `revc_ota_recovery` and run this database creation block again. A fresh database lets the importer check the target and avoids overwriting an existing database during restore.

```sh
set -eu
revc_db=revc_ota
sudo -u postgres psql -d postgres -X -v ON_ERROR_STOP=1 -v revc_db="$revc_db" <<'SQL'
CREATE DATABASE :"revc_db" OWNER revc_owner ENCODING 'UTF8' TEMPLATE template0;
REVOKE ALL ON DATABASE :"revc_db" FROM PUBLIC;
SQL
sudo -u postgres psql -d "$revc_db" -X -v ON_ERROR_STOP=1 \
  -c 'REVOKE CREATE ON SCHEMA public FROM PUBLIC'
```

- **Node.js connection files.** Prepare the owner file at `/etc/revc-ota/private/postgres-owner.url` and the runtime file at `/etc/revc-ota/postgres-app.url`. Each file contains one `postgresql://<user>:<encoded-password>@<db-host>:5432/<database>` URL with percent-encoded special characters in credentials. Leave out query parameters and fragments. Restrict the owner file to the import operator and the runtime file to authorized maintainers and the OTA service account. Example permissions are `0600` and `root:revc-ota 0640`, respectively. Restrict parent directories as well. Use only file paths in commands and tickets.
- **CA and libpq.** Node.js verifies certificates for cross-host PostgreSQL connections and uses the local connection policy for loopback addresses. Use a DNS name that matches the certificate for cross-host URLs. If using a private CA, keep its PEM file readable by the Node.js account and under the control of a trusted maintainer. The account running `psql`, `pg_dump`, and `pg_restore` also needs a private `~/.pg_service.conf` and a `0600` password file. Define `revc-import-owner`, `revc-source-owner`, and `revc-restore-owner` with `host`, `port`, `dbname`, `user`, `sslmode=verify-full`, `sslrootcert`, and `passfile`. Point them at the prepared import database, frozen PostgreSQL source, and new recovery database respectively. Add password file entries for the actual connections. Start with `psql --dbname='service=revc-import-owner' -X -c '\conninfo'` under the applicable account to check the target and TLS. Verify libpq connectivity, the cross-host Node.js import, and startup under the runtime role separately.

### 9.2 Decision before stopping writes and Ubuntu import

The importer requires a SQLite v3 snapshot. For a v2 source, retain the original frozen snapshot and migrate a separate copy with this release’s `openDatabase`, using the fresh-install example below with the copy’s path. Check `PRAGMA user_version` returns `3` and run the integrity checks on the migrated copy before import.

- **Proceed to the maintenance window** once a representative snapshot import, restore, and application startup have been rehearsed, measured durations meet the window and recovery objectives, and disk can hold the snapshot, artifacts, and new database. Check network access, TLS for both clients, roles, and CA paths in advance. Identify writes through the web proxy, direct device connections, maintenance scripts, background services, and MQTT. Prepare a way to block each path and reconcile or replay its backlog. For in-flight OTA, wait for a terminal status or record the devices, attempt IDs, and report retry limits. Keep the old service writable and reschedule if a critical prerequisite fails.
- **Confirm that writes are frozen.** Record the UTC freeze time, last verifiable report and telemetry positions, and pending replay range. Block writes through the proxy and direct device endpoint. Stop independent writers and OTA MQTT consumption, drain accepted writes, stop the old `revc-ota.service`, and verify that no other process can update the database or artifacts. If a writer is found during checks, finish fencing it and take a new snapshot and artifact backup.

Run this Bash example on the OTA service host as an operator authorized to read SQLite, the artifacts, and the owner URL file. Create `/var/backups/revc-ota` in advance with write access restricted to the operator. Substitute the actual `db_path` and `artifact_dir` and prepare the release and dependencies using the deployment guide. The SQLite CLI `.backup` creates a standalone snapshot that includes committed WAL data. Also keep the frozen service settings and release version in the restricted backup, and confirm that the import database and snapshot belong to the same cutover.

```sh
set -eu
umask 077
revc_source=/var/lib/revc-ota/ota.sqlite3
revc_artifacts=/var/lib/revc-ota/artifacts
revc_owner_url=/etc/revc-ota/private/postgres-owner.url
revc_snapshot_dir=$(mktemp -d /var/backups/revc-ota/sqlite.XXXXXXXX)
revc_snapshot="$revc_snapshot_dir/ota-final.sqlite3"
test -r "$revc_source"
test -r "$revc_owner_url"
sqlite3 -batch -bail -readonly "$revc_source" ".backup '$revc_snapshot'"
revc_integrity=$(sqlite3 -batch -bail -readonly "$revc_snapshot" 'PRAGMA integrity_check;')
revc_fk_errors=$(sqlite3 -batch -bail -readonly "$revc_snapshot" 'PRAGMA foreign_key_check;')
test "$revc_integrity" = ok
test -z "$revc_fk_errors"
tar -C "$(dirname "$revc_artifacts")" -czf "$revc_snapshot_dir/artifacts.tar.gz" "$(basename "$revc_artifacts")"
(cd "$revc_snapshot_dir" && sha256sum ota-final.sqlite3 artifacts.tar.gz > SHA256SUMS)
printf 'Snapshot and artifact backup: %s\n' "$revc_snapshot_dir"
cd /opt/revc-app/current
# Private CA only. Omit this export when the Node.js default trust store suffices.
export NODE_EXTRA_CA_CERTS=/etc/revc-ota/postgres-ca.pem
node --import tsx apps/monitor-server/scripts/migrate-sqlite-to-postgres.mjs \
  "$revc_snapshot" "$revc_owner_url" > "$revc_snapshot_dir/import-report.json"
cat "$revc_snapshot_dir/import-report.json"
```

The report includes the schema version, counts and SHA-256 values for the seven tables, and `nextAuditId`. Check the exit status and report. Record elapsed time for import, reconciliation, and artifact backup. If the result is uncertain, check the target state first. Retry only against a fresh dedicated database and retain the frozen snapshot and failure evidence.

For a fresh installation with no existing data or writers, run this from `/opt/revc-app/current` instead of taking the frozen source backup above. Use the owner URL file prepared in 9.1. For a private CA set `NODE_EXTRA_CA_CERTS` before the import as shown above. `openDatabase` creates and closes a new SQLite schema-v3 snapshot. After import step 9.3 grants the runtime role access.

```sh
set -eu
umask 077
revc_init=$(mktemp -d)
node --import tsx --input-type=module -e '
  import { openDatabase } from "./apps/monitor-server/src/db.ts";
  openDatabase(process.argv[1]).close();
' "$revc_init/empty.sqlite3"
node --import tsx apps/monitor-server/scripts/migrate-sqlite-to-postgres.mjs \
  "$revc_init/empty.sqlite3" /etc/revc-ota/private/postgres-owner.url
```

#### Local Windows rehearsal

On a Windows development machine, run `npm ci` from the repository root. Prepare a SQLite v3 snapshot and separate owner and runtime URL files, each pointing to the same disposable target database with its respective role.

```powershell
$revcSnapshot = (Resolve-Path -LiteralPath 'C:\revc-backup\ota-final.sqlite3' -ErrorAction Stop).Path
$revcOwnerUrl = (Resolve-Path -LiteralPath 'C:\revc-private\postgres-owner.url' -ErrorAction Stop).Path
node --import tsx apps/monitor-server/scripts/migrate-sqlite-to-postgres.mjs "$revcSnapshot" "$revcOwnerUrl"
if ($LASTEXITCODE -ne 0) { throw 'SQLite to PostgreSQL import failed' }
```

Apply the runtime grants in 9.3 before starting the local service.

```powershell
$revcAppUrl = (Resolve-Path -LiteralPath 'C:\revc-private\postgres-app.url' -ErrorAction Stop).Path
$env:REVC_OTA_POSTGRES_URL_FILE = $revcAppUrl
try {
    npm run dev:ota
    if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL development server failed' }
} finally {
    Remove-Item Env:REVC_OTA_POSTGRES_URL_FILE
}
```

### 9.3 Grants and production configuration

Have the target database owner apply these grants after import or restore and offline reconciliation. Use `revc-import-owner` for import and set `revc_target_service` to `revc-restore-owner` for recovery. Verify which database the libpq service name points to before running the block. Substitute the runtime role name in the SQL if it differs.

```sh
set -eu
revc_target_service=revc-import-owner
psql --dbname="service=$revc_target_service" -X -v ON_ERROR_STOP=1 --single-transaction -f - <<'SQL'
SELECT current_database() AS revc_target_db \gset
GRANT CONNECT ON DATABASE :"revc_target_db" TO revc_runtime;
GRANT USAGE ON SCHEMA public TO revc_runtime;
GRANT SELECT ON public.revc_schema_version TO revc_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ota_releases, public.ota_active,
  public.ota_activations, public.ota_reports, public.audits,
  public.telemetry_messages, public.device_latest TO revc_runtime;
GRANT USAGE, SELECT ON SEQUENCE public.audits_id_seq TO revc_runtime;
SQL
```

In `/etc/revc-ota/server.json` on the OTA service host, replace `db_path` with `"postgres_url_file": "/etc/revc-ota/postgres-app.url"`. Configure exactly one backend. Keep the existing `artifact_dir` for the initial cutover and verify read/write access for the OTA service account. Retain the production HTTPS, service token, and device registry settings. If the database uses a private CA, add this environment setting in a systemd drop-in for `revc-ota.service`. Run `sudo systemctl daemon-reload` and use the controlled startup or restart in Section 9.6 so Node.js reads the CA at process startup.

```ini
[Service]
Environment=NODE_EXTRA_CA_CERTS=/etc/revc-ota/postgres-ca.pem
```

### 9.3a Upgrade an existing PostgreSQL v2 database

This release requires schema v3. Rehearse the upgrade on an isolated restore of the same deployment. Keep the pre-upgrade database and artifact backups from one freeze point. Before migration, fence OTA writers and polling as in Section 9.2 and verify that the owner connection points to the cloud or host database scheduled for maintenance and that `public.revc_schema_version` reports `2`.

Apply [`POSTGRES_SCHEMA_V3`](../apps/monitor-server/src/postgres-schema.ts) from the release you intend to deploy, as the database owner in one transaction with stop-on-error enabled. Reconcile row counts, verify the `ota_reports` key `(device_id, attempt_id, status)` and its receive-time index, and check that the schema version is `3`. Confirm runtime role grants and check releases, reports and telemetry according to Section 9.6 before reopening normal traffic. For a rollback, use compatible application and data versions and follow Section 9.4 to protect writes after cutover.

The existing PostgreSQL v2-to-v3 upgrade remains pending field rehearsal.

### 9.4 Rollback decision

| PostgreSQL state after the freeze | Action |
| --- | --- |
| Write paths stayed closed and the database contains only imported records | Stop the new service. Restore the old release, SQLite configuration, frozen snapshot, and matching artifacts. Keep the originals and restore writable copies. Reopen traffic using Section 9.6. |
| PostgreSQL accepted a new release, activation, report, telemetry sample, or audit write, or the state is uncertain | Keep writes frozen. Preserve the current PostgreSQL database with artifacts from the same freeze point. Restore to a fresh database using Section 9.5, then reopen traffic using Section 9.6. If rolling back the application version, use a build that supports the restored PostgreSQL schema. |

After any write path or MQTT consumption is enabled, assume new writes may exist until the evidence confirms otherwise. Use PostgreSQL backups for production recovery. The current importer provides no PostgreSQL-to-SQLite recovery procedure.

### 9.5 PostgreSQL backup and restore

Repeat the fencing and drain steps in Section 9.2 and keep the sole writing instance stopped. Run the following on the OTA service host under an operator with access to the backup directory, the artifacts, and the owner connection settings. Confirm that `revc-source-owner` points at the frozen source. Set the actual `artifact_dir` in the example and carry its basename through the restore step. Capture the database archive and artifacts at the same freeze point. Keep the backup, matching service settings, release version, and freeze position in restricted storage.

```sh
set -eu
umask 077
sudo systemctl stop revc-ota.service
revc_artifacts=/var/lib/revc-ota/artifacts
revc_backup=$(mktemp -d /var/backups/revc-ota/postgres.XXXXXXXX)
printf 'Backup directory: %s\n' "$revc_backup"
cat > "$revc_backup/reconcile.sql" <<'SQL'
SELECT 'schema_version', version FROM public.revc_schema_version WHERE singleton = 1;
SELECT 'ota_releases', count(*) FROM public.ota_releases;
SELECT 'ota_active', count(*) FROM public.ota_active;
SELECT 'ota_activations', count(*) FROM public.ota_activations;
SELECT 'ota_reports', count(*) FROM public.ota_reports;
SELECT 'audits', count(*) FROM public.audits;
SELECT 'telemetry_messages', count(*) FROM public.telemetry_messages;
SELECT 'device_latest', count(*) FROM public.device_latest;
SELECT 'audit_max_id', coalesce(max(id)::text, '(none)') FROM public.audits;
SELECT 'audit_sequence', last_value, is_called FROM public.audits_id_seq;
SQL
psql --dbname='service=revc-source-owner' -X -v ON_ERROR_STOP=1 -At \
  -f "$revc_backup/reconcile.sql" > "$revc_backup/source-check.txt"
pg_dump --dbname='service=revc-source-owner' --format=custom --no-acl \
  --file="$revc_backup/ota.pgcustom"
pg_restore --list "$revc_backup/ota.pgcustom" > "$revc_backup/ota.contents"
tar -C "$(dirname "$revc_artifacts")" -czf "$revc_backup/artifacts.tar.gz" "$(basename "$revc_artifacts")"
(cd "$revc_backup" && sha256sum ota.pgcustom ota.contents artifacts.tar.gz reconcile.sql source-check.txt > SHA256SUMS)
```

Confirm that `revc-restore-owner` points at the fresh `revc_ota_recovery` database from Section 9.1 and that its server major version is compatible. Set `revc_backup` to the actual backup directory. Run as an operator allowed to create a new directory under `/var/lib/revc-ota`. Retain the source database and artifacts. If the original `artifact_dir` ended in a name other than `artifacts`, set `revc_artifact_leaf` to that final directory name as recorded by `tar -tzf` in the backup.

```sh
set -eu
umask 077
revc_backup=/var/backups/revc-ota/postgres.REPLACE_ME
(cd "$revc_backup" && sha256sum -c SHA256SUMS)
revc_artifact_leaf=artifacts
revc_restore_root=$(mktemp -d /var/lib/revc-ota/recovery.XXXXXXXX)
pg_restore --dbname='service=revc-restore-owner' --no-owner --no-acl \
  --exit-on-error --single-transaction "$revc_backup/ota.pgcustom"
psql --dbname='service=revc-restore-owner' -X -v ON_ERROR_STOP=1 -At \
  -f "$revc_backup/reconcile.sql" > "$revc_restore_root/restored-check.txt"
cmp "$revc_backup/source-check.txt" "$revc_restore_root/restored-check.txt"
tar --no-same-owner -xzf "$revc_backup/artifacts.tar.gz" -C "$revc_restore_root"
test -d "$revc_restore_root/$revc_artifact_leaf"
printf 'Recovered artifacts: %s/%s\n' "$revc_restore_root" "$revc_artifact_leaf"
```

Expect `cmp` to produce no output and return 0. This verifies the schema version, seven table counts, maximum audit ID, and audit sequence `last_value` and `is_called`. Preserve the sequence state for the next audit insert. Then compare active targets and release IDs, recent device reports, per-device latest state, and historical samples. Check the size and SHA-256 of `artifact_dir/<release_id>/<filename>` against each manifest. Give the OTA service account the required directory traversal and artifact read/write access. After reconciliation, apply the grants in Section 9.3 and point the runtime URL file and `artifact_dir` at the recovered pair. If the frozen source is inaccessible, use the last tested matching database and artifact backup with an accepted recovery point, and record the recovery point, data gap, and data that can actually be replayed.

### 9.6 Read and write gates for cutover or recovery

1. **Read-only checks.** Keep write methods blocked at the web proxy and direct OTA endpoint, including publish, activate, and `POST /device/v1/ota/reports`. Keep normal device polling fenced so devices cannot start an upgrade while reports are blocked. Keep a private copy of the full configuration. Temporarily remove `mqtt_config_file` from the `server.json` used by the unit and start the sole instance with `sudo systemctl start revc-ota.service`. From authorized test clients, verify TLS, `GET /healthz` returning `200`, allowed and rejected requests, active and manifest behavior by compatibility target, downloaded file hashes, existing reports, latest telemetry, and history. Check telemetry through its existing service endpoints. If read checks fail, keep writes frozen and follow Section 9.4.
2. **Controlled writes.** Record the UTC time the first gate opens and confirm exactly one writable instance. Allow HTTP writes only for an isolated test target first. Verify publish, activate, report persistence, and retry deduplication. Restore `mqtt_config_file` and restart the same instance with `sudo systemctl restart revc-ota.service`, using the approved MQTT client ID. Verify that new or authorized replayed messages are acknowledged after database commit. Check the oldest backlog and the latest sample, and record any gap that cannot be replayed. Count these test writes in the rollback decision.
3. **Normal traffic.** Reopen normal device reads and reports and administrator writes after the controlled tests and service metrics pass. During the observation window, check error rates, ACK latency, backlog, active pointers, and latest samples. If a critical check fails, re-fence the relevant writers, preserve evidence, and follow Section 9.4.

### Production acceptance

On November 24, 2026, the local development service switched to PostgreSQL. An isolated rehearsal verified the import, runtime grants, service startup, and backup and restore to a second empty database.

On November 27, 2026, production checks confirmed that the console was available, valid sensor samples were written to PostgreSQL, and the console-to-database link used TLSv1.3. At the check time, `sensor_history` contained 739 rows, of which 409 included illuminance. This software regression included 482 frontend tests, the frontend production build, and 90 console-backend tests. Long-duration database recovery, capacity growth, and a separate backup/restore rehearsal remain incomplete, and live application of firmware 0.1.34 has not been accepted.

During reconciliation, verify release manifests and file digests, active targets, activation IDs, device reports, latest samples, telemetry history, and the audit sequence. After reopening traffic, check service errors, MQTT acknowledgment latency, and the observed backlog.

Measure the final snapshot, import, reconciliation, service recovery, and rollback times on representative data before scheduling production. Production capacity, live MQTT, restore timing and cross-host TLS still need acceptance.

This document records no real IP addresses, accounts, passwords, DSNs, or raw logs. Store them only in restricted runtime configuration on the corresponding hosts, and sanitize acceptance records before archiving them.

## EMQX MQTT deployment

EMQX routes C3 gateway telemetry, status requests, and relay messages. Devices download firmware manifests and images and report update results over the OTA HTTPS API.

### 1. Install EMQX and configure listeners

1. Download the Ubuntu package for the MQTT broker host's operating system and architecture. Record the installed version and check its license. Verify the package and place it in the current directory as `emqx.deb` for this example. For an existing installation, start with the listener checks.

```sh
sudo apt install ./emqx.deb
sudo systemctl enable --now emqx
systemctl is-active emqx
```

2. Open the Dashboard from the management network. Its default port is `18083`. Follow the first-login prompt to set the administrator password. Use firewall rules to limit Dashboard access to administrators. Configure authentication and authorization before onboarding clients.
3. Open Management → Listeners in the Dashboard. Edit the default SSL listener or add one. The example uses `8883`. Install the server certificate chain and private key. Use a hostname covered by the certificate SAN. Clients verify the server using the issuing CA and authenticate using their own MQTT usernames and passwords. Install the CA on the C3 gateway and telemetry clients, and synchronize the clocks.
4. Disable unused listeners. Current ESP8266 relay firmware and the console relay connection use plaintext TCP. For these clients, bind the TCP listener, such as `1883`, to its isolated device-network address and allow only enrolled relays and the monitoring service host through the firewall. Give these connections dedicated accounts and topics. Switching the relay path to TLS requires support on both sides.

### 2. Create accounts and authorize exact topics

In Access Control → Authentication, create a password authenticator using the built-in database and use usernames as user IDs. Assign separate MQTT accounts to C3 gateways, services, and relays. Use ordinary user accounts for devices and a unique client ID per connection. Manage Dashboard administrator credentials separately.

In Access Control → Authorization, set the no-match policy to deny and remove broad allow rules. To use the example below, select the file authorizer and edit its rules. Substitute site values for the topic root, gateway ID, and dedicated relay channel. These are the routes used by the current C3 integration.

| Client | Publishes | Subscribes |
| --- | --- | --- |
| C3 gateway | `<root>/v1/gateways/<gateway_id>/status`, `<root>/v1/gateways/<gateway_id>/telemetry` | `<root>/v1/gateways/<gateway_id>/commands` |
| OTA service telemetry receiver | `<root>/v1/gateways/<gateway_id>/commands` for status requests | `<root>/v1/gateways/<gateway_id>/status`, `<root>/v1/gateways/<gateway_id>/telemetry` |
| Console sensor subscriber | None | Exact `topic` in `sensors.json` |
| Single-topic relay and console | Relay publishes status and console publishes commands to that device's dedicated channel | Both subscribe to the same dedicated channel |

This EMQX file authorization example covers one gateway and one telemetry receiver. Add other authorized accounts and their exact topics before the final deny rule. On a shared instance, merge the existing access list and verify the complete policy in an isolated environment before switching.

```erlang
{allow, {username, "revc-c3-example"}, publish, [{eq, "example/revc/v1/gateways/gw-example/status"}, {eq, "example/revc/v1/gateways/gw-example/telemetry"}]}.
{allow, {username, "revc-c3-example"}, subscribe, [{eq, "example/revc/v1/gateways/gw-example/commands"}]}.
{allow, {username, "revc-ingest-example"}, subscribe, [{eq, "example/revc/v1/gateways/gw-example/status"}, {eq, "example/revc/v1/gateways/gw-example/telemetry"}]}.
{allow, {username, "revc-ingest-example"}, publish, [{eq, "example/revc/v1/gateways/gw-example/commands"}]}.
{deny, all}.
```

### 3. Connect RevC clients

1. **C3 gateway.** Use the existing USB maintenance process to set the top-level `gateway_id` and the `mqtt` fields `host`, `port`, `root`, `username` and `password`. Provide `trust_ca_pem`. When the same trusted CA covers OTA and the MQTT broker, set `use_ota_ca: true` and omit `trust_ca_pem`. The gateway uses `gateway_id` as its client ID.
2. **OTA service host.** Save the example below in a restricted location such as `/etc/revc/mqtt/runtime.json`. Add `"mqtt_config_file": "/etc/revc/mqtt/runtime.json"` to `server.json`. Replace the account, topic root, CA path, and registry values. Match `enrollments` to the deployed gateway, device, profile version, and sampling interval. Store the password in `password_file`. Verify the service account can read the JSON, CA, and password file. Install and verify MQTT.js before restarting `revc-ota.service`.


On the OTA service host, run these commands as the deployment account after `npm ci`. The separate prefix keeps MQTT.js available across code releases.

```sh
sudo install -d -m 0755 -o "$(id -un)" /opt/revc-ota-mqtt
npm install --prefix /opt/revc-ota-mqtt --save-exact --omit=dev --ignore-scripts mqtt@5.16.1
cd /opt/revc-app/current
sudo -u revc-ota env NODE_PATH=/opt/revc-ota-mqtt/node_modules node --import tsx --input-type=module -e \
  'import { resolveMqttJsConnect } from "./apps/monitor-server/src/gateway-mqtt-runtime.ts"; console.log(typeof resolveMqttJsConnect())'
```

Run `sudo systemctl edit revc-ota.service` and add the following drop-in. Use the same Node executable as `ExecStart` for the resolver check. After it prints `function`, run `sudo systemctl daemon-reload` and `sudo systemctl restart revc-ota.service`, then check `systemctl is-active revc-ota.service`.

```ini
[Service]
Environment=NODE_PATH=/opt/revc-ota-mqtt/node_modules
```

```json
{
  "broker_url": "mqtts://mqtt.example.invalid:8883",
  "client_id": "revc-ingest-example",
  "root": "example/revc",
  "ca_file": "/etc/revc/mqtt/ca.pem",
  "username": "revc-ingest-example",
  "password_file": "/etc/revc/mqtt/ingest.password",
  "gateways": [
    {
      "gateway_id": "gw-example",
      "enrollments": [
        {
          "gateway_id": "gw-example",
          "device_id": "gw-example/modbus/rs485-1/9600/1",
          "profile_id": "example-sensor",
          "profile_version": "1.0.0",
          "accepted_interval_ms": 1000,
          "status": "accepted"
        }
      ]
    }
  ]
}
```

3. **Monitoring service host.** For a standalone sensor publisher, configure `sensors.json` in the console state directory with `host`, `port`, `topic`, `source`, `username`, `password_file` and `ca_file`. Restart `revc-console.service`. Check the publisher's payload format and source identity before onboarding it.
4. **ESP8266 relays.** Authorize the exact `DEVICE_CHANNEL` from each firmware configuration. Sign in to the console and open 「实时监控 → 设备管理 → 登记新设备」 (Live Monitoring → Device Management → Register New Device). Enter the MQTT address, port, dedicated channel, and board details. Use a dedicated console account and separate board credentials. For legacy profiles, authorize their separate status, automatic mode, and control topics according to the site's existing configuration.

### 4. Verify and roll back

Verify TLS from an authorized client terminal. Substitute the broker hostname and CA path. Expect successful certificate and hostname verification.

```sh
openssl s_client -connect mqtt.example.invalid:8883 \
  -servername mqtt.example.invalid -verify_hostname mqtt.example.invalid \
  -verify_return_error -CAfile /path/to/mqtt-ca.pem </dev/null
```

- In an isolated environment, create publisher and subscriber connections in MQTTX. Give each its own test account and unique client ID. Enter the hostname and `8883`, enable TLS, and import the CA. Subscribe to the authorized exact test topic, publish one QoS 1 test message, and check that it arrives. Test absent and invalid credentials, cross-device publish and subscribe denial, and wildcard subscription denial on the relevant listeners.
- Use the EMQX Dashboard to verify client connections. Check the project's telemetry query or console for new device samples. For relays, first confirm fresh reports, then compare the authorized control test with the target device and its physical state.
- If authentication works and messages are missing, check authorization, root, device ID, duplicate client IDs, and publisher and subscriber roles. After MQTT acknowledgment, verify the new telemetry or device response.
- Before changing the broker, back up its version, configuration, and authentication and authorization data. To roll back, restore the previous working listener, access rules, and application settings. Recheck TLS, exact topics, and fresh messages after clients reconnect.

[EMQX website](https://www.emqx.com/zh) · [Ubuntu installation](https://docs.emqx.com/en/emqx/latest/get-started/deploy/install-ubuntu.html) · [TLS](https://docs.emqx.com/en/emqx/latest/guides/network/emqx-mqtt-tls.html) · [Built-in database authentication](https://docs.emqx.com/en/emqx/latest/guides/access-control/authn/mnesia.html) · [Authorization](https://docs.emqx.com/en/emqx/latest/guides/access-control/authz/authz.html) · [ACL file](https://docs.emqx.com/en/emqx/latest/guides/access-control/authz/file.html)

## Mosquitto TLS certificate maintenance

Mosquitto is a separate MQTT broker. In a two-host deployment it can run on the web host alongside nginx, while the monitoring service on the backend host subscribes to C3 telemetry. Confirm the actual broker host and listener from the deployment configuration before servicing it.

1. From the monitoring host, verify the MQTT listener using the configured CA and the broker identity used by clients. Check the expiration of the served certificate and the trusted CA separately. If C3 sets `mqtt.use_ota_ca`, check both MQTT and OTA endpoints before changing the shared trust material.
2. Before replacing a broker certificate, back up the current certificate and preserve its ownership and permissions. Verify that the candidate has the required DNS or IP SANs, matches the broker private key, and chains to the chosen CA. If the CA changes, install and test overlapping trust on C3 and the monitoring service before switching the broker. Check OTA separately if its trust is shared.
3. Activate the certificate using the broker's supported reload procedure. From the monitoring host, verify the served certificate, reconnect to MQTT, and check fresh, non-retained and non-replayed C3 telemetry. Verify valid temperature, humidity, and both illuminance readings when those sensors are installed. If activation fails, restore the previous certificate if it is still valid and verify the listener again.
4. Schedule certificate expiration checks and send their alerts to the operator. Test automatic certificate issuance, reload, and post-reload verification separately. Plan CA replacement while the current CA is still valid and the clients can be updated. Store signing keys and site-specific recovery materials outside the repository.

## YOLO lamp detection

The monitoring service host takes frames from the camera selected in `lamp-inference.json` and calls the YOLO gateway over mutual TLS. Install `ffmpeg` on the monitoring service host and confirm `ffmpeg -version` under the console service account. The first-installation example uses the substream. The field trial below used the main stream. The GPU inference host performs detection. The monitoring service host combines the detections with the configured lamp regions and displays both lamp states.

### 1. Check the local deployment bundle

Open `artifacts/yolo-server/2026-11-24/` from the project root. The bundle is based on the GPU service observed on November 24, 2026. Git ignores this directory. Transfer it separately through a private channel.

| File | Purpose |
| --- | --- |
| `gateway.py` | Entry point captured from the GPU service on November 24, 2026 |
| `yolo11n-revc-38646f5f.pt` | Original production checkpoint, 14,475,749 bytes |
| `requirements-linux-x86_64-cu128.txt` | Pinned production inference dependencies |
| `revc-vision-yolo.service`, `gateway.env.example` | Redacted systemd user service and network settings templates |
| `lamp-inference.json.example`, `preview-sources.json.example` | Monitoring service host configuration examples |
| `SHA256SUMS` | Bundle integrity manifest |

The checkpoint SHA-256 is `38646f5f461e86c369c84c659046d52e91f8dfd73cd903fcd580b7aa736022e4`. Use the same digest in the GPU service, the console configuration and file verification. Load the checkpoint only after verifying its source and digest. The bundle pins the captured entry point. The main-stream trial uses the newer [repository entry point](../deploy/hosts/vision_yolo_gateway.py), which adds `--imgsz` and `--verify-emission`. The recorded runtime uses Ubuntu 24.04 x86_64, Python 3.12 and PyTorch CUDA 12.8, with an RTX 3090 on the verified host.

### 2. Install the GPU service

Copy the bundle into a private directory on the GPU inference host. Run the commands from that directory as the intended service user. On an existing installation, back up the GPU unit, configuration, entry point and checkpoint before copying files. Keep the previous release available for rollback. An administrator can perform the apt and linger steps.

```bash
set -eu
sha256sum -c SHA256SUMS
nvidia-smi
sudo apt-get install python3.12-venv libgl1 libglib2.0-0t64
base="$HOME/.local/share/revc-vision-yolo"
install -d -m 0700 "$base" "$base/tls" "$base/ultralytics"
install -m 0600 gateway.py yolo11n-revc-38646f5f.pt "$base/"
python3.12 -m venv "$base/.venv"
pyp="$base/.venv/bin/python"
"$pyp" -m pip install --index-url https://download.pytorch.org/whl/cu128 torch==2.10.0 torchvision==0.25.0
"$pyp" -m pip install -r requirements-linux-x86_64-cu128.txt
"$pyp" -m pip check
"$pyp" -c 'import cv2, numpy, torch, torchvision, ultralytics; print(torch.__version__, torchvision.__version__, torch.version.cuda); assert torch.cuda.is_available() and torch.version.cuda == "12.8"'
"$pyp" "$base/gateway.py" --help
```

1. Install the GPU-side `ca.pem`, `server.pem` and `server.key` in `$base/tls/`. On the monitoring service host, install the CA and the client certificate and key as `ca.pem`, `client.pem` and `client.key`. Both peers verify certificates. The server certificate SAN must match the endpoint hostname or IP used on the monitoring service host. Restrict each private key to its service account.
2. Copy `gateway.env.example` to `$base/gateway.env` with mode `0600`. Set `YOLO_BIND` to the GPU inference host's private IPv4 and `YOLO_PEER` to the source IPv4 the GPU inference host sees from the monitoring service host. Limit firewall access to private TCP port 8765 to the monitoring service host.
3. Install and start the user service.

```bash
install -D -m 0644 revc-vision-yolo.service "$HOME/.config/systemd/user/revc-vision-yolo.service"
sudo loginctl enable-linger "$(id -un)"
systemctl --user daemon-reload
systemctl --user enable --now revc-vision-yolo.service
systemctl --user is-active revc-vision-yolo.service
journalctl --user -u revc-vision-yolo.service -n 50 --no-pager
```

Expect `active` and `Pinned YOLO detector ready on CUDA` in the journal. To update a running service, prepare the matching endpoint and digest on the monitoring service host, then run `systemctl --user restart revc-vision-yolo.service`.

### 3. Connect the monitoring service host and calibrate the lamps

1. Open `r7/vision/` under the console state directory on the monitoring service host. The example deployment uses `/var/lib/revc-console/r7/vision/`. Back up existing settings. Merge the sample into `preview-sources.json`, using the registered substream camera ID as the key. Fill in the RTSP URL privately on the monitoring service host and keep existing mappings and restrictive permissions.
2. Create `lamp-inference.json` from the sample. Use the same substream ID for `cameraId`. Set `endpoint` to `https://<host>:8765/predict` with a host covered by the server certificate SAN. Use the bundle's checkpoint digest for `sha256`. Put the monitoring service host certificates and key in `lamp-inference-tls/` and make them readable by the console service account.
3. From the vision state directory on the monitoring service host, send a test JPEG and replace the example endpoint. Keep certificate verification enabled. Expect the checkpoint digest, image dimensions, inference time and a `detections` array.

```bash
curl --fail-with-body --max-time 10 \
  --cacert lamp-inference-tls/ca.pem --cert lamp-inference-tls/client.pem \
  --key lamp-inference-tls/client.key -H 'Content-Type: image/jpeg' \
  --data-binary @test.jpg https://gpu.example.invalid:8765/predict
```

4. For a first installation, set `"regions": {}` and run `sudo systemctl restart revc-console.service`. Sign in and open 「视觉智能 → 摄像头链路 → 实时监控画面」 (Vision → Camera links → Live monitoring). Select the registered substream or click 「预览」 (Preview). The 「灯泡识别」 panel should indicate that inference is connected and lamp positions need calibration. Use 「关闭画面」 to close the feed. Switching preview streams leaves the inference camera selection in place.
5. Secure the camera position and confirm physical lamp numbering. Draw a box around each lamp in the inference substream and set `regions.lamp1` and `regions.lamp2`. Each box uses `[x1, y1, x2, y2]`. Divide horizontal coordinates by the image width and vertical coordinates by its height, with the origin at the upper left. The two normalized boxes must be separate. For example, `[70, 58, 211, 230]` in a 704×576 frame is approximately `[0.10, 0.10, 0.30, 0.40]`. Save and restart the console service. Recalibrate if the camera moves, the stream is cropped or the lamps are repositioned.

### Main-stream lamp detection trial

For the documented Hikvision camera, stream 101 is H.264 at 1920×1080 and 25 FPS. Stream 102 is H.264 at 704×576 and 25 FPS. If the substream plays while both lamps stay unknown, try the registered main stream 101 with inference input size 1280 in an isolated trial. Back up the GPU entry point, systemd unit and console lamp configuration. Install the updated gateway from this repository in the trial release and record its SHA-256 separately. Append `--imgsz 1280` to the existing `ExecStart` arguments, reload the unit and restart the GPU service. Keep the captured bundle unchanged so its manifest remains verifiable. Use the JPEG request above to confirm that the response reports `inputSize` as 1280.

Set `cameraId` in `lamp-inference.json` to the registered main stream. Set `"inputSize": 1280` and `"frameSize": [1920, 1080]`. Recalibrate both regions using a main-stream frame. Switch on one lamp at a time to confirm its physical ID. The model searches the entire image, and the regions assign detections to device IDs. Reusing substream coordinates can assign detections to the wrong lamp. Restart the console service and check all four lamp combinations. If the frame dimensions change, the page reports a calibration mismatch and both states become unknown.

For calibrated downward-facing white LED bulbs, add `--verify-emission` to the GPU service arguments after checking illuminated and unlit samples from the site. This option checks for a concentrated bright core inside a detected bulb and compares it with the surrounding pixels. It can correct an incorrect off label. A frame with no lamp detection still yields an unknown state.

The console accepts the higher-scoring box when on and off detections overlap closely and their scores differ clearly. Separate conflicting boxes, close scores and occlusion still yield unknown states with a reason shown on the page.

### 4. Operate and verify

Check 「实时识别」 (Live inference), 「最近画面」 (Latest frame) and both lamp states in the lamp detection panel. Review connection health under 「连接诊断与录像策略」. Recording buttons change policy. A state requires three consecutive matching detections. Occlusion, missed detections, low confidence, conflicting results and stale frames yield an unknown state.

At the site, check both off, lamp 1 only, lamp 2 only and both on. Record the frame timestamp, physical state and web state for each condition. For an authorized manual relay test, open 「实时监控 → 继电器控制」. Confirm 「自动化控制」 is off and 「目标设备」 has a fresh report. Use 「继电器电源」 and wait for a fresh 「设备回报」 before checking the lamp and its detected state. Restore the initial state afterward. Verify that occlusion and stream loss produce unknown states.

| Symptom | Check |
| --- | --- |
| No video | Camera registration and enabled state, substream, FFmpeg, network and account visibility |
| Video works, inference unavailable | GPU user service journal, TCP 8765, firewall, source IPv4, certificate SAN, certificates and model digest |
| Inference connected, lamp states stay unknown | Lamp boxes in the inference substream, frame time, occlusion and confidence |
| UI shows 「已停用」 (Disabled) | Camera enabled state and rollout state of the external checkpoint model |

For rollback, restore the matching GPU unit, entry point, checkpoint and the console configuration. Reload and restart the affected services and verify the stream and checkpoint digest. On a first-installation rollback, restore the earlier console configuration and disable the new GPU service.

Record the camera display and the physical lamp states at the same time. Keep a redacted result for each combination.

| Physical state | Expected console display | Field evidence |
| --- | --- | --- |
| Both off | Lamp 1 off and lamp 2 off | Eight frames yielded no valid boxes. Both lamps showed unknown. Failed. |
| Lamp 1 on only | Lamp 1 on and lamp 2 off | Pending capture |
| Lamp 2 on only | Lamp 1 off and lamp 2 on | On November 24, 2026, two production main-stream checks each confirmed both states in six consecutive frames after the initial confirmation window. |
| Both on | Both lamps on | Pending capture |

After each switch, wait for a new device report and at least three successful inference frames. Record the frame time, lamp states, boxes, and confidence. Missing, occluded, conflicting, and stale observations should show unknown. The production entry point, checkpoint integrity, and isolated GPU JPEG inference were verified. A complete deployment on a new host awaits acceptance.

## Related documents

- [Project User Guide](project-user-guide.en.md)
- [Project Design](project-design.en.md)
- [Monitoring web module](../apps/monitor-web/README.en.md)
- [OTA service module](../apps/monitor-server/README.en.md)
