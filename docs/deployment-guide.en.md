# Deployment Guide

Language / 语言 · [简体中文](部署说明书.md) · **English**

Choose the **Windows local demo** to build and sign in to the console on one computer without devices. For shared access, choose the **Ubuntu split-VM deployment**. VM1 serves the web app over HTTPS and VM2 runs the console backend. Connect an existing OTA authority or install one on VM2. Acceptance checks are read-only. For device updates, see the [OTA Upgrade Manual](ota-upgrade-manual.en.md).

## 1. Prerequisites

- Get a complete checkout with the root `package.json`, `package-lock.json`, and the `apps/`, `packages/`, and `tools/` directories. Run npm commands from the repository root. Resolve installation, build, or check failures before moving on.
- Install Git, Node.js (`>=22.20.0` as required by the repository), npm, and Python 3 with `pip` and `venv`. On Windows, check your PATH with `node -v`, `npm.cmd -v`, and `python --version`. On Ubuntu, use `node -v`, `npm -v`, and `python3 --version`.
- `npm ci` installs the whole workspace, including the native `better-sqlite3` module. If a prebuilt binary for your Node version and architecture is unavailable, Windows needs Visual Studio C++ Build Tools with a Windows SDK and Python. Ubuntu needs `build-essential` and Python. Install dependencies on each OTA host.
- The Ubuntu split-VM setup also needs `sudo` access, systemd, nginx on VM1, curl, tar, SHA-256 tools, and secure file transfer. Prepare DNS, firewall rules, and HTTPS certificates. Replace `<...>` and `replace-with-release-id` with deployment values. Keep passwords, tokens, private keys, databases, and camera connection settings outside the checkout with access restricted to the relevant service.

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

## 3. Planning and packaging for Ubuntu split VMs

| From → To | Example address | Purpose |
| --- | --- | --- |
| Browser → VM1 | `https://<web-host>/` | nginx redirects `80` to `443`, serves static files, and proxies `/api/`. The browser uses the web certificate's trust chain. |
| VM1 → VM2 | `http://<vm2-private-ip>:5173` | Python console backend. This example uses an isolated network and a firewall rule allowing only VM1 to reach the port. |
| VM2 → OTA | `https://<ota-host>:8433` | Optional. Verify using the OTA CA. Allow the actual listening port from authorized clients. |
| VM2 → MQTT broker | `mqtts://<mqtt-host>:<mqtt-port>` | Configure for telemetry or device control. Start acceptance with an empty state directory. |

`server.py` serves HTTP. When the VM-to-VM link requires encryption, deploy a trusted TLS reverse proxy on VM2 and bind Python to loopback. Use the repository nginx template's HTTPS upstream on VM1. Set `proxy_ssl_name` to match the certificate, enable `proxy_ssl_server_name on` for DNS hostnames, and configure the CA file and `proxy_ssl_verify on`. The OTA service uses its own HTTPS trust chain.

Run the following in a clean checkout on the build machine. Package the source and `dist` from the same Git commit. Record the commit, release ID, and both SHA-256 hashes.

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run test:dist -w @revc/monitor-server

PACKAGE_DIR=$(mktemp -d)
git rev-parse HEAD
git archive --format=tar.gz --output="$PACKAGE_DIR/revc-code.tar.gz" HEAD LICENSE package.json package-lock.json tsconfig.base.json apps packages tools
install -m 0644 LICENSE apps/monitor-web/dist/LICENSE
tar -czf "$PACKAGE_DIR/revc-web-dist.tar.gz" -C apps/monitor-web dist
sha256sum "$PACKAGE_DIR/revc-code.tar.gz" "$PACKAGE_DIR/revc-web-dist.tar.gz"
printf 'Packages: %s\n' "$PACKAGE_DIR"
```

Transfer both archives to VM2 and the static archive to VM1 with SCP or an equivalent tool. On each receiving host, use a directory writable only by the deployment account. Check hashes and list archive contents first, then run the extraction commands from that directory. The static archive should contain only `dist/`. Stop if verification fails.

The source archive includes the bilingual license at its root. The static archive includes it at `dist/LICENSE`. Include the project license with standalone distributions of project firmware, tools, or YOLO deployment materials. Keep the license notices supplied with third-party components. [Project license](../LICENSE)

## 4. Install the console backend and optional OTA service on VM2

### 4.1 Install the code and Python environment

On first install, run `sudo adduser --system --group --no-create-home revc-console` to create the system user and group. Use a new release ID. `current` is the link for a first install. See Section 7 for upgrades.

```sh
RELEASE_ID='replace-with-release-id'
APP_RELEASE="/opt/revc-app/releases/$RELEASE_ID"
sudo install -d -m 0755 -o "$(id -un)" "$APP_RELEASE"
tar -xzf revc-code.tar.gz -C "$APP_RELEASE" --no-same-owner
tar -xzf revc-web-dist.tar.gz -C "$APP_RELEASE/apps/monitor-web" --no-same-owner
python3 -m venv "$APP_RELEASE/venv"
"$APP_RELEASE/venv/bin/python" -m pip install -r "$APP_RELEASE/apps/monitor-web/requirements.txt"
sudo install -d -m 0750 -o revc-console -g revc-console /var/lib/revc-console
sudo install -d -m 0750 -o root -g revc-console /etc/revc-console
sudo ln -s "$APP_RELEASE" /opt/revc-app/current
```

Create `/etc/revc-console/console.env`, owned by root with mode `0600`. systemd loads it before Python starts. Set the first four lines and add the remaining ones to connect OTA. For `CONSOLE_HOSTS`, use the browser-facing hostname forwarded by nginx without the scheme or port.

```ini
CONSOLE_BIND=<vm2-private-ip>
CONSOLE_PORT=5173
CONSOLE_HOSTS=<web-host>
CONSOLE_STATE_DIR=/var/lib/revc-console
OTA_BASE_URL=https://<ota-host>:8433
OTA_SERVICE_TOKEN_FILE=/etc/revc-console/service.token
OTA_CA_FILE=/etc/revc-console/ota-ca.crt
OTA_TIMEOUT_SECONDS=30
```

Use just the scheme, hostname, and port in `OTA_BASE_URL`. Grant `revc-console` read access to the token and CA files, including permission to traverse their parent directories. For site integration, store `sensors.json`, `devices.json`, and `rules.json` in the state directory. Relay profiles default to its `actuators/` subdirectory. Back up and preserve the state directory and permissions when reusing an existing deployment. Verify targets and actions before enabling rules against real devices.

### 4.2 Install the OTA authority on VM2 (optional)

If you have an OTA service, use its HTTPS address, CA, and authorized service token, then follow the read-only checks in Section 6. On first install, run `sudo adduser --system --group --no-create-home revc-ota` to create the system user and group. Create the configuration and data directories to match the templates.

```sh
sudo install -d -m 0750 -o root -g revc-ota /etc/revc-ota
sudo install -d -m 0750 -o revc-ota -g revc-ota /var/lib/revc-ota /var/lib/revc-ota/artifacts
```

Copy the templates to `/etc/revc-ota/` as `server.json` and `devices.json`. Remove `_comment` from both JSON files and use absolute paths. The service account needs write access to the parent of `db_path` and to `artifact_dir`, and read access to its configuration, tokens, registry, and TLS files. The service token needs at least 32 characters. Give each device a unique device token of at least 24 characters. Register the actual compatibility targets and partition layouts. [OTA service template](../config-templates/monitor-server.json) · [Device registry template](../config-templates/devices.json)

For direct TLS, set `listen_host` to a VM2 address reachable by authorized clients, `listen_port` to `8433`, and `public_url` to `https://<ota-host>:8433` with a hostname covered by the certificate and reachable by devices. Set `tls_cert_file` and `tls_key_file`. The template ports are examples. Match them to the actual endpoint. You can omit the optional `mqtt_config_file` for a first install.

Run `npm ci` from the full release directory on VM2. Keep development dependencies because the entry point below uses `tsx`. Use an authorized install account with write access to the directory. Install `node_modules` on the target host. Save this unit as `/etc/systemd/system/revc-ota.service` and replace `<absolute-node-path>`. Use `command -v node` to find the executable and verify that the service account can run it.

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

## 5. Install static files and nginx on VM1

```sh
RELEASE_ID='replace-with-release-id'
WEB_RELEASE="/opt/revc-web/releases/$RELEASE_ID"
sudo install -d -m 0755 "$WEB_RELEASE"
sudo tar -xzf revc-web-dist.tar.gz -C "$WEB_RELEASE" --no-same-owner
sudo ln -s "$WEB_RELEASE" /opt/revc-web/current
```

Use the [nginx configuration template](../deploy/vm/frontend/nginx-revc-web.conf) as a starting point. Save it to `/etc/nginx/sites-available/revc-web.conf`.

1. Replace the web hostname throughout the template with `<web-host>`, including `server_name`, the `308` redirect destination, and the forwarded `Host`. Set `root` to `/opt/revc-web/current/dist` and point the SSL directives to your certificate chain and private key.
2. For HTTP over the isolated network, replace the entire `location /api/` with the block below. If VM2 has an HTTPS reverse proxy, keep the template's HTTPS upstream and verification directives. Replace the upstream address, certificate name, and CA as described in Section 3.
3. Retain `404` for missing `/assets/` files, `no-store` for HTML, and the template's security headers. Enable the site on first install and resolve any duplicate `default_server` declarations. Run `nginx -t` before enabling or reloading the service.

```nginx
location /api/ {
    proxy_pass http://<vm2-private-ip>:5173;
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

`deploy/vm/frontend/serve.py` can run the lightweight status page independently and exposes `/api/backend-health`. Use the nginx site and Vue build above for the full console. See the [status page guide](../deploy/vm/frontend/README.en.md).

## 6. Ubuntu read-only acceptance checks

Run these commands from a terminal that can reach VM1. Use the separate web and OTA CAs for their respective services. The browser must also trust the web certificate issuer.

```sh
curl -sSI 'http://<web-host>/'
curl --cacert /path/to/web-ca.pem -sSI 'https://<web-host>/'
curl --cacert /path/to/web-ca.pem -si 'https://<web-host>/api/session'
curl --cacert /path/to/web-ca.pem -si 'https://<web-host>/api/dashboard'
```

- [ ] Expect `308`, `200`, `200` with `{"user":null}`, and `401`, in that order. Pick a JS and CSS URL from the actual home page and verify that each returns `200` and the expected content type.
- [ ] Check `systemctl is-active` and `systemctl is-enabled` on the corresponding VM for `nginx`, `revc-console.service`, and `revc-ota.service` if installed here. Direct connections to the console port from unauthorized sources should fail.
- [ ] Sign in and switch among overview, live monitoring, analytics, and system management. Check at phone width, refresh, use browser Back and Forward, and check new and already-open tabs. For empty state, verify that no devices are shown. With authorized test data, check readings and device status. Use a signed-out browser to check that protected views prompt for login.
- [ ] If OTA is connected, use its CA on VM2 to check `200` for health and `401` for the device manifest without a token. As an administrator in the browser, query `/api/ota/active` for a valid compatibility target. Use known IDs for read-only checks of `/api/ota/activations/<activation_id>` and `/api/ota/releases/<release_id>/reports`. On a new install, perform the checks for which records are available. An empty list or active result is valid when there is no matching record.

```sh
curl --cacert /path/to/ota-ca.pem -si 'https://<ota-host>:8433/healthz'
curl --cacert /path/to/ota-ca.pem -si 'https://<ota-host>:8433/device/v1/ota/manifest'
```

## 7. Upgrade and rollback

1. Record the live `current` targets, release hashes, and service settings. Back up the console state, private configuration, and systemd and nginx settings. If OTA is installed, also back up SQLite and the artifacts directory. Stop the relevant writers in a maintenance window and take a consistent snapshot of the database and artifacts. Copying an open SQLite main file can miss data from the WAL. Check that the backup restores in an isolated environment.
2. Extract the release, install dependencies, and run preliminary checks in a new release directory. Keep the previous release and the separate state directories. For a frontend-only update, switch `current` on VM1. For an update to both VMs, check the compatibility of the old and new APIs and state formats before switching both during the maintenance window. Retain applicable old hashed `assets/` for already-open tabs.
3. Switch `current` atomically via a temporary symlink in the same directory. This example is for VM1. Verify that the target contains `dist/index.html` and that the temporary link name is free. Use the same approach for `/opt/revc-app/current` on VM2 and restart affected backend services. Reload systemd configuration when unit files change.

   ```sh
   RELEASE_ID='replace-with-release-id'
   sudo ln -s "/opt/revc-web/releases/$RELEASE_ID" "/opt/revc-web/.next-$RELEASE_ID" &&
   sudo mv -Tf "/opt/revc-web/.next-$RELEASE_ID" /opt/revc-web/current
   sudo nginx -t && sudo systemctl reload nginx
   ```

4. Rerun the checks in Section 6. If the home page, sign-in, or APIs fail, pause the rollout and repoint each affected `current` link to its recorded target. Restore affected nginx or service settings, restart affected services, and retest. For a static-file failure, roll back VM1 only. If state formats are incompatible, stop writers and preserve the failed state before restoring related data from the same snapshot. Check the device impact separately because restoring OTA data can revert active pointers and reports.

## 8. Troubleshooting

| Symptom | First checks |
| --- | --- |
| `npm ci` fails at `better-sqlite3` | Check Node architecture and version, prebuilt binary download, the C++ toolchain, and Windows SDK. Reinstall for the target host. |
| Python exits during startup | Check the venv, `tools/relay.py`, `dist/index.html`, port availability, state-directory write access, and JSON format. On VM2 check `sudo journalctl -u revc-console.service -n 50 --no-pager`. |
| Home page works but switching views shows a blank page | Check the browser Network panel for missing hashed JS and CSS. Check `current` and caching. Confirm missing `/assets/` paths return `404`. Restore the matching static files from the previous release and retest. |
| `/api/session` returns `400` or the proxy returns `502/504` | For `400`, check `Host` and `CONSOLE_HOSTS`. For gateway errors, check the VM2 listener, firewall rules, upstream protocol, and certificate. |
| `401` or `403` | Check sign-in, cookies, permissions, same-origin Origin, write requests' `X-Console-CSRF` header, and admin two-step verification. |
| OTA `503` or TLS validation failure | Check the address, port, certificate SAN, CA, system clock, token file permissions, and OTA service logs. Repair the trust chain and retest. |
| No live readings or device controls are unavailable | This is expected with an empty configuration. For connected devices, check broker TLS, authorized topics, bindings, data freshness, and device reports. |

## YOLO lamp detection

For this optional component, use the [inference entry point](../deploy/vm/vision_yolo_gateway.py) on a GPU host. The runtime needs CUDA, PyTorch, Ultralytics, OpenCV, and NumPy. Confirm that the checkpoint matches the pinned SHA-256, detection task, and class list checked by the script. Use `--help` to see the arguments and configure `revc-vision-yolo.service` as an operator. Restrict access to VM2 and use mutual TLS.

Keep `preview-sources.json`, `lamp-inference.json`, and `lamp-inference-tls/{ca.pem,client.pem,client.key}` in the restricted vision state directory on VM2. Set `cameraId`, the HTTPS `endpoint`, checkpoint `sha256`, and `regions`. Start with `"regions": {}` and confirm live video. With a stable camera position, set `regions.lamp1` and `regions.lamp2` to two nonoverlapping normalized rectangles `[x1,y1,x2,y2]`. Save and restart the console backend. Recalibrate if the camera moves. Check both lamps on, each lamp on alone, both off, and stream loss. Verify that occluded or stale values display as unknown. For rollback, restore matching web and backend releases as in Section 7 and stop the GPU service enabled for this rollout.

## Related documents

- [Project User Guide](project-user-guide.en.md)
- [Project Design](project-design.en.md)
- [Monitoring web module](../apps/monitor-web/README.en.md)
- [OTA service module](../apps/monitor-server/README.en.md)
