# OTA Upgrade Operation Manual

Language: **English** · [简体中文](OTA升级操作手册.md)

This manual is for maintenance operators. It teaches you how to safely upgrade the ESP32-C3 RevC firmware through the web page and the publish commands, **without modifying C3 sources or manually wiring/flashing the device**. The upgrade happens entirely on the OTA page: after power-on, the device downloads, verifies, restarts, and runs the new version.

All addresses, accounts, device IDs, and tokens in this document are desensitized placeholders. Real credentials only live in the permission-protected configuration files on the backend server and are never stored in documents.

## 1. What OTA Upgrade Is

OTA (Over-the-Air) upgrade pushes new firmware to a running device:

```
new app.bin ——> publish ——> stored on server
        ——> activate ——> device downloads + verifies
        ——> restarts on new version ——> device reports applied
```

The upgrade **does not modify C3 sources and does not require manual wiring or flashing**. You only need a new firmware image `app.bin` and follow the web page steps.

## 2. The Four Stages of an Upgrade

A complete upgrade goes through four stages. **Each stage has an exact meaning; none can be skipped:**

| Stage | What happens | Completion sign |
| --- | --- | --- |
| 1. Publish/Store | Upload the new firmware to the OTA server | The page shows the release is stored; the device has **not** received the new version yet |
| 2. Activate | Move the active pointer from the old version to the new version | The page shows activation succeeded; the device now starts downloading the new version |
| 3. Device applies | Device downloads, verifies, restarts, runs the new version | The page shows `downloading → pending_verify → applied` |
| 4. Platform data recovers | Telemetry resumes after the upgrade | The dashboard shows the device's temperature, humidity, soil, and other sensor data again |

> Note: a successful `publish` does **not** mean the device upgraded; a successful `activate` does **not** mean the device is already running the new version. Only a device report of `applied` means the upgrade is truly complete.

## 3. Preparation

### 3.1 Materials

Prepare the following before upgrading:

- New firmware image `app.bin` (ESP-IDF application image)
- The `manifest.json` produced in the **same build** as `app.bin`
- The version number currently running on the device (visible via "Query current active version" on the OTA page)
- Confirm that any rollback target version has already been published on the server

### 3.2 Pre-Upgrade Checklist

Before clicking "Activate new version" on the page, confirm each item:

1. **Back up the current firmware**: if the current version is stable, keep its version number as the rollback target.
2. **Stable power**: **do not power off** during the upgrade. Run the upgrade in a maintenance window (nightly 22:00–03:00 recommended).
3. **Stable network**: confirm the device and the OTA server can reach each other, to avoid interruption mid-download.
4. **Rollback version checked**: know the current `active` version and have a rollback version ready.
5. **Operator recorded**: note who is performing this upgrade for traceability.

## 4. Full Web Page Procedure

Sign in as an administrator and open **System Management → OTA Upgrade** from the top navigation. The operation has five steps:

### 4.1 Upload firmware and publish

1. Prepare `app.bin` and its matching `manifest.json`.
2. Upload both files on the OTA page. The page validates them **locally** (no network, no impact on any device):
   - The image file name must be `app.bin`
   - The manifest file name should be `<release-id>.json`
   - Image size must match the size recorded in the manifest
   - Image SHA-256 must match the value recorded in the manifest
   - The image header must be a valid ESP image (magic 0xE9), the chip ID must match the target (ESP32-C3), the image must carry a hash, and the app descriptor version must match the manifest version
3. After all checks pass (green), click **Publish (store)**.

> Publishing only stores the firmware on the server; the device has not received the new version yet.

### 4.2 Query the current active version

1. Click **"Query current active version"**.
2. The system returns the version the `active` pointer currently points to, e.g. `0.1.32`.
3. Enter that version into the **"Current version"** field.

> If no version has ever been published, the system treats this as a first activation and the current version field is not required.

### 4.3 Activate the new version

1. Confirm the release is stored and the current `active` version is correct.
2. Click **"Activate new version"**.

Activation succeeding means: the platform moved the active pointer from the old version to the new version, so the device starts downloading.

> Do not refresh the page and do not change any parameters during activation, because this upgrade uses one fixed `activation_id`. If the response is lost, query with the **same** `activation_id`; **do not** use a new ID, otherwise it will conflict.

### 4.4 Wait for the device to apply

After activation, the device enters the upgrade flow. Watch the page in order:

1. `downloading`: the device is downloading the firmware
2. `pending_verify`: download finished, the device is verifying the image
3. `applied`: **the device finished upgrading and restarted**

Watch the device stage for `applied`. Only `applied` closes the upgrade loop.

> The device briefly restarts during the upgrade and telemetry may briefly pause; this is normal. After `applied`, reporting should resume.

### 4.5 Query the device report

1. Click **"Query device report"**.
2. Check the latest device report status:
   - `applied`: upgrade succeeded; the reported `version` should be the new version
   - `failed`: upgrade failed; see Section 6
   - `rolled_back`: the device rolled back automatically; inspect the logs

## 5. Post-Upgrade Confirmation

After the upgrade completes, check the dashboard:

- The device is back online
- Temperature, humidity, soil, CO2, and light sensor data is reporting again
- The OTA page's device report status is `applied`

If telemetry does not resume, see Section 6.

## 6. Troubleshooting

### 6.1 Activation failure or conflict

- **Cause**: the same `activation_id` was used with different parameters, or a new ID was used after a lost response.
- **Fix**: query the activation result with the **same** `activation_id` (click "Query activation result"); do not switch IDs.

### 6.2 Device never reports `applied`

- **Cause**: device offline, interrupted download, power loss, or firmware incompatible with the device.
- **Fix**: inspect the device report status and details on the OTA page; confirm the device is online and powered stably, then query the report again (wait 1–5 minutes). If needed, re-activate the **same** version.

### 6.3 Telemetry does not resume

- **Cause**: the device just finished upgrading and reporting takes a short time; or an interrupted upgrade left the device still mid-flow.
- **Fix**: wait for the device to report `applied`, then refresh the dashboard to check sensor data. If no data appears for a long time, check the device power and network.

### 6.4 Rolling back to an older version

Rollback is not a one-click web action. Do the following:

1. Coordinate with the maintenance operator and confirm the rollback target version (it must already be published).
2. Run the publish + activate flow again for the rollback target version.

> Before rollback, back up, confirm the target version is on the server, and verify the device is healthy.

## 7. Publishing via Command Line (Optional, Advanced)

Besides the web page, you can publish with the `revc-ota` command-line tool. It is suitable for scripting and batch operations. The CLI **only performs software publishing**; it does not flash devices.

### 7.1 The five CLI commands

Run these on the server or any machine that can reach the OTA backend. The order cannot be changed:

```bash
# 1. Build and validate the manifest
revc-ota pack \
  --image app.bin \
  --release-id <release-id> \
  --version <version> \
  --chip esp32c3 \
  --board-id revc-v1 \
  --partition-layout legacy-c3-4m-v1 \
  --out <release-id>.manifest.json

# 2. Publish firmware to the OTA server (store only, no activation)
revc-ota publish \
  --manifest <release-id>.manifest.json \
  --image app.bin \
  --base-url https://<ota-backend-host> \
  --token-file <service-token-file-path>

# 3. Activate the new version (use the same activation_id)
revc-ota activate \
  --release-id <release-id> \
  --activation-id <UUID> \
  --expected-active-version <current-version> \
  --chip esp32c3 \
  --board-id revc-v1 \
  --partition-layout legacy-c3-4m-v1 \
  --base-url https://<ota-backend-host> \
  --token-file <service-token-file-path>

# 4. Query the activation result
revc-ota status activation --activation-id <UUID> \
  --base-url https://<ota-backend-host> --token-file <service-token-file-path>

# 5. Query the current active version
revc-ota status active \
  --chip esp32c3 --board-id revc-v1 --partition-layout legacy-c3-4m-v1 \
  --base-url https://<ota-backend-host> --token-file <service-token-file-path>
```

### 7.2 Relationship between CLI and web page

- Both the web page and the CLI can **publish firmware and activate the pointer**; they use the same service path and do not interfere.
- The CLI **does not flash devices**; a successful activation does **not** mean the device upgraded.
- Either way, the upgrade loop is closed only by the device reporting `applied`.

## 8. Upgrade Records

Every version upgrade should be recorded in the [Version Changelog](version-changelog.en.md), logging the version, release date, changes, status, and operator to form a traceable version chain.

Every upgrade is automatically recorded by the platform:

- Operator and activation time
- The published `release_id` and version
- The version change before and after activation
- The device report stages `downloading → pending_verify → applied`

All publish, activate, and rollback actions are written to the audit log and visible on the OTA page.

## 9. Notes

- The upgrade **must be done through the OTA page; do not modify C3 sources or manually flash**.
- **One `activation_id` can only complete one activation**; to redo, start a new upgrade attempt.
- **Do not power off** during the upgrade; stable power is a prerequisite for success.
- A successful `publish` does not mean the device upgraded, and a successful `activate` does not mean the device is running the new version; **only a device report of `applied`** means the upgrade is complete.

