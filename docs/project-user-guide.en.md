# Project User Guide

Language / 语言：**English** · [简体中文](项目使用说明书.md)

This guide is for operators and maintainers. It explains how to use the monitoring web page to view devices, operate relays, configure rules, and perform an OTA upgrade. All addresses, accounts, credentials, device identifiers, and release information are placeholders or synthetic examples; real values must stay in restricted configuration in the deployment environment.

## 1. Scope

This project includes:

- Five RS485 acquisition endpoints.
- Three independent relay targets: lamp 1, lamp 2, and the fan.
- The monitoring web page, backend APIs, OTA adapter layer, and OTA release service.

“Online” in the web page means a valid status has been received recently. It does not mean device power, load, or physical action has been confirmed on site.

## 2. Getting Started

### 2.1 Open the Page

Use the entry provided by operations:

```text
http(s)://<frontend-host>/
```

Use HTTPS in production. Sign in with the management account provided by the deployment. The password is generated during deployment and stored in a restricted file; it is not passed in documentation, screenshots, or tickets.

### 2.2 Sign-in State

- After refreshing the page, a valid session can continue viewing.
- After signing out, the page returns to the login page and protected APIs return `401`.
- The browser does not store the service token and does not display OTA service credentials.

## 3. Device Overview

The device overview shows per device:

- The latest reading or switch state.
- Online, stale, reporting timeout, or not connected.
- Arrival interval, `p95GapMs`, session changes, and clock rollbacks.
- The latest operation acknowledgement and operation record.

### 3.1 Relay Operation

1. In Device Management, select lamp 1, lamp 2, or the fan.
2. Confirm the device is online and its reporting is fresh.
3. Click “On” or “Off”.
4. Wait for the board acknowledgement; only an acknowledgement matching the current command ID counts as confirmation.
5. Physical load still requires on-site verification; the web acknowledgement only confirms the logical output path.

If the device has no valid status beyond the freshness threshold, the switch button is disabled and the card shows “reporting timeout” or “awaiting confirmation”. Do not click repeatedly.

### 3.2 History Charts

- Select an endpoint and metric.
- Select a 1-, 5-, or 10-minute range.
- Review value, unit, receive time, and quality.
- After exporting CSV, reconcile by receive time, endpoint, metric, value, and unit.

The history window is a short rolling window of the monitoring service; it re-accumulates after a service restart. Long-term history is based on records in the database.

## 4. Device Management

Device management is used to search and view registered devices. Do not paste device passwords, MQTT passwords, or private keys into the web page.

When maintaining device bindings, confirm:

- Device ID, client ID, and topics do not overlap.
- Roles match the physical devices.
- Recent acknowledgements from the target board match the operation target.
- For any board replacement, complete backup, independent binding, and no-load verification first.

## 5. Rule Chain

The rule chain can save simple sensor threshold rules, for example:

```text
When CO2 > <threshold>, set <relay role> to on
```

After a rule is saved, the server persists it. Only samples with `quality=good` and valid values participate in evaluation. Before triggering an action, the system still checks:

- Rule source and target permissions.
- Target binding.
- Target device online status and recent acknowledgements.
- Per-device command lock.

Rule action success, timeout, and failure are all recorded as acknowledgements. Physical rule triggering, mode leases, cooldown, and conflict arbitration have not all been accepted yet, so do not treat the rule chain as a closed-loop safety interlock.

### 5.1 Shadow Rule Validation

The rule shadow evaluator calculates leases, held conditions, cooldowns, and conflict outcomes only; it sends no relay or firmware commands. Use it for tests and rehearsals, and never treat synthetic actions as device acknowledgements. Real automation acceptance still requires device protocols, mode leases, and field safety conditions.

## 6. OTA Web Operations

For the full OTA upgrade procedure, troubleshooting, and CLI publishing, see the [OTA Upgrade Operation Manual](ota-upgrade-manual.en.md).

OTA has four stages:

1. **Local preflight**: inspect `app.bin` and the manifest in browser memory.
2. **Publish and store**: upload the candidate artifact to the OTA backend without changing the device target.
3. **Activate pointer**: move the `active` pointer of a compatible target to the candidate version.
4. **Device application**: the device downloads, verifies, restarts, and reports `applied`.

`publish` succeeding does not mean the device received the file; `activate` succeeding does not mean the device is running the new version.

### 6.1 Prepare Artifacts

Prepare:

- Application image `app.bin`.
- A manifest generated from the same build as the image.
- The current `active` version or confirmation that it was never activated.
- A known rollback version with its `app.bin` and manifest.

Confirm `chip`, `board_id`, and `partition_layout` match exactly. App OTA across partition layouts is not allowed.

### 6.2 Manifest Requirements

The manifest is strict JSON and only allows:

```text
schema_version, release_id, artifact_type, version,
chip, board_id, partition_layout,
config_schema_min, config_schema_max,
min_bootstrap_version, files
```

`files` may contain only one `app.bin`, and its `size` and `sha256` must match the real image. Generate it with `revc-ota pack` to avoid manual entry.

### 6.3 Local Preflight

1. On the OTA page, select `app.bin`.
2. Select the matching manifest.
3. Wait for all checks to pass.

Preflight checks at least:

- Strict manifest fields and types.
- Chip, board type, partition layout, and version.
- ESP application image header and application descriptor.
- Whether the image descriptor version equals the manifest version.
- Image size, manifest size, and SHA-256.
- Hash markers required for application OTA.

Stop if any check fails; do not upload.

### 6.4 Query Active

1. Enter a pure service origin.
2. Query the current active version.
3. Use the returned version as `expected_active_version`.
4. Only mark first activation after confirming the compatible target has never been activated.

Do not fill in the active version from memory. It prevents concurrent operations from overwriting another operator's activation.

### 6.5 Canary and Rollback Checks

Fill in the upgrade window, first-batch ratio, observation time, and rollback version, and confirm:

- Configuration and device inventory have been saved.
- First-batch devices have stable power and can tolerate a restart.
- Network and MQTT links are stable.
- Old version artifacts can be republished.
- CAS, conflict, and stop conditions have been confirmed.

### 6.6 Publish

Click “Publish to OTA backend” and record it as “stored, not activated”. Different content under the same `release_id` must conflict and must not be silently overwritten.

### 6.7 Activate

Keep `activation_id` unchanged, confirm `expected_active_version`, then activate. Activation only moves the active pointer.

### 6.8 Query Activation and Device Reports

Query the activation record and confirm:

- `activation_id` matches this operation.
- Compatibility target, release ID, and version match.
- Status is `activated` or `already_active`.

Device status meanings:

| Status | Meaning | Complete |
| --- | --- | --- |
| `downloading` | Downloading | No |
| `pending_verify` | Waiting for verification or restart | No |
| `applied` | New firmware is actually running | Yes |
| `failed` | Upgrade failed | No |
| `rolled_back` | Rolled back to the old version | No |

An upgrade can only be recorded as complete after the same target device reports `applied`.

### 6.1 Four-Stage Safety State

- Local preflight is offline; a failure stops upload.
- Successful publishing means only that the candidate artifact is stored; verify that the response `release_id` matches the current artifact.
- Activation freezes the `activation_id` once started. Timeout, disconnection, and conflicts may only query the same ID; change it only after explicitly starting a new attempt.
- Query active before entering or confirming `expected_active_version`; activation is disabled when that lookup fails.
- Reports use an explicit `latest` or verifiable timestamps. Only `applied` means the device applied the release. An empty report list only means no report yet.

## 7. Conflicts and Exceptions

### `ACTIVATION_VERSION_CONFLICT`

- The current active version does not match `expected_active_version`.
- The pointer did not move.
- Query the latest active version and re-evaluate the canary.
- To continue, start a new attempt and generate a new `activation_id`.

### `ACTIVATION_ID_CONFLICT`

- The same ID was used for different content.
- Stop immediately and audit.
- Do not silently change the ID or overwrite the original record.

### Timeout or Disconnection

- Mark the result as unknown.
- Query using the same `activation_id`.
- Do not resubmit activation before the result is known.

### `failed` or `rolled_back`

- Treat them as terminal states.
- Stop expanding the canary.
- Check power, network, image compatibility, slot space, and device logs.
- Start a new release attempt after fixing the cause.

## 8. Rollback

1. Stop subsequent batches.
2. Confirm the current active version and device status.
3. Select a verified old version artifact.
4. If the old version is not stored, publish it first.
5. Create a new `activation_id`.
6. Set `expected_active_version` to the current failed version.
7. Activate the old version.
8. Query the activation record and wait for device reports.
9. Confirm rollback completion after the device reports `applied`.

Rollback also requires canary rollout and observation.

## 9. Command-Line Fallback

The page can generate audit or fallback commands. Commands only use placeholders:

```text
<service-origin>
<token-file>
<release-id>
<version>
<activation-id>
<current-version>
<chip>
<board-id>
<partition-layout>
```

Standard order:

```text
revc-ota pack
revc-ota publish
revc-ota activate
revc-ota status activation
revc-ota status active
```

`<token-file>` may only be a service credential file path, never the token itself. Executing the command cannot replace the device `applied` report.

## 10. Troubleshooting

| Symptom | Check first | Action |
| --- | --- | --- |
| Page cannot sign in | Entry, HTTPS, account status, backend service | Use the operations entry; do not bypass login |
| API returns 401 | Whether the session expired | Sign in again |
| API returns 403 | Origin, CSRF, or permissions | Operate from the proper page; do not forge requests |
| Relay cannot operate | Freshness, binding, online status | Wait for valid reporting or check the device |
| OTA preflight fails | Image, manifest, layout, size, hash | Rebuild matching artifacts |
| Publish conflict | Whether the release ID matches the content | Do not overwrite; start a new release attempt |
| Activation result unknown | Whether the activation ID is kept consistent | Only query; do not resubmit |
| Device not upgraded | Whether `applied` was received | Wait for the report; check device download and verification |

## 11. Security Boundaries

- Do not paste passwords, tokens, private keys, or complete firmware into pages, commands, screenshots, audit files, or tickets.
- Do not embed accounts or passwords in URLs.
- Do not describe “uploaded” as a successful device upgrade.
- Do not describe “activated” as a completed device upgrade.
- Do not automatically retry after a CAS conflict.
- Do not repeatedly submit activation while the result is unknown.
- Do not expand the canary after `failed` or `rolled_back`.

## 12. Completion Checklist

- [ ] Chip, board type, and partition layout are confirmed.
- [ ] An application image is selected, not a merged full-chip image.
- [ ] The manifest and image come from the same build.
- [ ] The current active version is recorded.
- [ ] A rollback version is saved.
- [ ] First-batch ratio and observation time are set.
- [ ] Activation is performed separately after publishing.
- [ ] On timeout, only the same `activation_id` is queried.
- [ ] Only `applied` records upgrade completion.
- [ ] The audit summary contains no token, password, private key, or firmware bytes.
