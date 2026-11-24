# Deployment Guide

Language / 语言 · [简体中文](部署说明书.md) · **English**

Choose the **Windows local demo** to build and sign in to the console on one computer without devices. For shared access, choose the **Ubuntu team deployment**. The web host serves the web app over HTTPS and the monitoring service host runs the console backend. Connect an existing OTA authority or install one on the monitoring service host. Acceptance checks are read-only. For device updates, see the [OTA Upgrade Manual](ota-upgrade-manual.en.md).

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
Remove-Item Env:OTA_BASE_URL -ErrorAction SilentlyContinue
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
| Web host → Monitoring service host | `http://<monitor-private-ip>:5173` | Python console backend. This example uses an isolated network and a firewall rule allowing only the web host to reach the port. |
| Monitoring service host → OTA service host | `https://<ota-host>:8433` | Optional. Verify using the OTA CA. Allow the actual listening port from authorized clients. |
| OTA service host → Database host | `<db-host>:5432` | Optional PostgreSQL storage. Cross-host connections verify TLS and the server name. See the [migration and recovery runbook](postgresql-migration-plan.en.md). |
| Monitoring service host → GPU inference host | `https://<gpu-host>:8765/predict` | Optional lamp detection over mutual TLS. Camera RTSP settings reside on the monitoring service host. |
| C3 gateway and telemetry receivers → EMQX | `mqtts://<mqtt-host>:8883` | Telemetry and status requests. For relay connections on an isolated network, see [EMQX MQTT deployment](#emqx-mqtt-deployment). |

`server.py` serves HTTP. When the connection between the hosts requires encryption, deploy a trusted TLS reverse proxy on the monitoring service host and bind Python to loopback. Use the repository nginx template's HTTPS upstream on the web host. Set `proxy_ssl_name` to match the certificate, enable `proxy_ssl_server_name on` for DNS hostnames, and configure the CA file and `proxy_ssl_verify on`. The OTA service uses its own HTTPS trust chain. The example colocates the monitoring and OTA services. For separate hosts, follow Section 4.2 on the OTA service host and the other steps in Section 4 on the monitoring service host. Create `/opt/revc-app/current` separately on the OTA service host from the source archive and install its Node dependencies there. The OTA service only needs the source archive. Run the OTA and monitoring systemd commands in Section 4.3 on their respective hosts.

Run the following from the repository root in a fresh shell on the Ubuntu build host. The nginx template generated below replaces site-specific hosts in the checkout copy with reserved example names. Package the source and `dist` from the same Git commit. Record the commit, release ID, and both SHA-256 hashes.

```sh
set -eu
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
git show HEAD:deploy/hosts/frontend/nginx-revc-web.conf > "$PACKAGE_DIR/nginx-original.conf"
sed -E \
  -e 's@^([[:space:]]*(server_name|proxy_set_header Host) )[[:alnum:].:-]+;@\1web.example.invalid;@' \
  -e 's@^( +return 308 https://)[^/;$]+@\1web.example.invalid@' \
  -e 's@^( +proxy_pass https://)[^/;]+;@\1monitor.example.invalid:5173;@' \
  -e 's@^( +proxy_ssl_name )[^;]+;@\1monitor.example.invalid;@' \
  -e 's@^( +root )[^;]+;@\1/opt/revc-web/current/dist;@' \
  "$PACKAGE_DIR/nginx-original.conf" > "$PACKAGE_DIR/nginx-revc-web.conf"
rm "$PACKAGE_DIR/nginx-original.conf"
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
sha256sum "$PACKAGE_DIR/revc-code.tar.gz" "$PACKAGE_DIR/revc-web-dist.tar.gz"
printf 'Packages: %s\n' "$PACKAGE_DIR"
```

Transfer both archives to the monitoring service host, the static archive to the web host, and the source archive to a separate OTA service host if used with SCP or an equivalent tool. On each receiving host, use a directory writable only by the deployment account. Check hashes and list archive contents first, then run the extraction commands from that directory. The static archive contains `dist/` and `nginx-revc-web.conf`. The source archive includes the OTA and device registry templates under `config-templates/`. Stop if verification fails.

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

Create `/etc/revc-console/console.env`, owned by root with mode `0600`. systemd loads it before Python starts. Set the first four lines and add the remaining ones to connect OTA. For `CONSOLE_HOSTS`, use the browser-facing hostname forwarded by nginx without the scheme or port.

```ini
CONSOLE_BIND=<monitor-private-ip>
CONSOLE_PORT=5173
CONSOLE_HOSTS=<web-host>
CONSOLE_STATE_DIR=/var/lib/revc-console
OTA_BASE_URL=https://<ota-host>:8433
OTA_SERVICE_TOKEN_FILE=/etc/revc-console/service.token
OTA_CA_FILE=/etc/revc-console/ota-ca.crt
OTA_TIMEOUT_SECONDS=30
```

Use just the scheme, hostname, and port in `OTA_BASE_URL`. Grant `revc-console` read access to the token and CA files, including permission to traverse their parent directories. For site integration, store `sensors.json`, `devices.json`, and `rules.json` in the state directory. Relay profiles default to its `actuators/` subdirectory. Back up and preserve the state directory and permissions when reusing an existing deployment. Verify targets and actions before enabling rules against real devices.

### 4.2 Install the OTA service (optional)

If you have an OTA service, use its HTTPS address, CA, and authorized service token, then follow the read-only checks in Section 6. On first install, run `sudo adduser --system --group --no-create-home revc-ota` to create the system user and group. Create the configuration and data directories to match the templates.

```sh
sudo install -d -m 0750 -o root -g revc-ota /etc/revc-ota
sudo install -d -m 0750 -o revc-ota -g revc-ota /var/lib/revc-ota /var/lib/revc-ota/artifacts
```

Copy the templates to `/etc/revc-ota/` as `server.json` and `devices.json`. Remove `_comment` from both JSON files and use absolute paths. With SQLite, the service account needs write access to the parent of `db_path`. For a migrated PostgreSQL database, replace `db_path` with `postgres_url_file` and follow the [PostgreSQL migration plan](postgresql-migration-plan.en.md). Both backends require write access to `artifact_dir` and read access to service configuration, tokens, registry, and TLS files. The service token needs at least 32 characters. Give each device a unique device token of at least 24 characters. Register the actual compatibility targets and partition layouts. [OTA service template](../config-templates/monitor-server.json) · [Device registry template](../config-templates/devices.json)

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

```sh
sudo systemctl daemon-reload
# Run the next two lines only if you installed a local OTA service.
sudo systemctl enable --now revc-ota.service
sudo systemctl is-active revc-ota.service
sudo systemctl enable --now revc-console.service
sudo systemctl is-active revc-console.service
```

The first start creates `/var/lib/revc-console/admin.password` and later starts reuse it. Retrieve it through a restricted channel. After signing in, enable two-step verification in account settings.

## 5. Install static files and nginx on the web host

```sh
RELEASE_ID='replace-with-release-id'
WEB_RELEASE="/opt/revc-web/releases/$RELEASE_ID"
sudo install -d -m 0755 "$WEB_RELEASE"
sudo tar -xzf revc-web-dist.tar.gz -C "$WEB_RELEASE" --no-same-owner
sudo ln -s "$WEB_RELEASE" /opt/revc-web/current
```

Use `$WEB_RELEASE/nginx-revc-web.conf` from the static archive as a starting point. The [repository configuration](../deploy/hosts/frontend/nginx-revc-web.conf) is the input to the packaging step. Use the generated template in the archive. Save it to `/etc/nginx/sites-available/revc-web.conf`.

1. Replace `web.example.invalid` throughout the template with the web hostname, including `server_name`, the `308` redirect destination, and the forwarded `Host`. Set `root` to `/opt/revc-web/current/dist` and point the SSL directives to your certificate chain and private key.
2. For HTTP over the isolated network, replace the entire `location /api/` with the block below. If the monitoring service host has an HTTPS reverse proxy, keep the template's HTTPS upstream and verification directives. Replace `monitor.example.invalid` with the approved upstream hostname. Set the certificate name and CA as described in Section 3.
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

Run these commands from a terminal that can reach the web host. Use the separate web and OTA CAs for their respective services. The browser must also trust the web certificate issuer.

```sh
curl -sSI 'http://<web-host>/'
curl --cacert /path/to/web-ca.pem -sSI 'https://<web-host>/'
curl --cacert /path/to/web-ca.pem -si 'https://<web-host>/api/session'
curl --cacert /path/to/web-ca.pem -si 'https://<web-host>/api/dashboard'
```

- [ ] Expect `308`, `200`, `200` with `{"user":null}`, and `401`, in that order. Pick a JS and CSS URL from the actual home page and verify that each returns `200` and the expected content type.
- [ ] Check `systemctl is-active` and `systemctl is-enabled` on the corresponding host for `nginx`, `revc-console.service`, and `revc-ota.service` if installed here. Direct connections to the console port from unauthorized sources should fail.
- [ ] Sign in and switch among overview, live monitoring, analytics, and system management. Check at phone width, refresh, use browser Back and Forward, and check new and already-open tabs. For empty state, verify that no devices are shown. With authorized test data, check readings and device status. Use a signed-out browser to check that protected views prompt for login.
- [ ] If OTA is connected, use its CA on the monitoring service host to check `200` for health and `401` for the device manifest without a token. As an administrator in the browser, query `/api/ota/active` for a valid compatibility target. Use known IDs for read-only checks of `/api/ota/activations/<activation_id>` and `/api/ota/releases/<release_id>/reports`. On a new install, perform the checks for which records are available. An empty list or active result is valid when there is no matching record.

```sh
curl --cacert /path/to/ota-ca.pem -si 'https://<ota-host>:8433/healthz'
curl --cacert /path/to/ota-ca.pem -si 'https://<ota-host>:8433/device/v1/ota/manifest'
```

## 7. Upgrade and rollback

1. Record the live `current` targets, release hashes, and service settings. Back up the console state, private configuration, and systemd and nginx settings. If OTA is installed, also back up SQLite and the artifacts directory. Stop the relevant writers in a maintenance window and take a consistent snapshot of the database and artifacts. For PostgreSQL, follow the [migration and restore plan](postgresql-migration-plan.en.md). Copying an open SQLite main file can miss data from the WAL. Check that the backup restores in an isolated environment.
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
