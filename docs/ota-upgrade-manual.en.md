# OTA Upgrade Manual

Languages: [中文](OTA升级操作手册.md) | **English**

Sign in to the monitoring web app as an administrator and open **System Management → OTA Upgrade** (**系统管理 → OTA 升级**). This workflow is for application firmware on deployed ESP32-C3 devices.

The 2026-11-27 releases `5660e72` / `52c252a` delivered frontend and console-history changes and did not include a new firmware version. Firmware 0.1.34 remains local candidate material without live application acceptance. Before operating, confirm the boundary from the [Firmware Version History](version-changelog.en.md) and the current active query. See the [documentation index](README.md) for related entries.

Before the test window, confirm the device has an IP address, trusts its current time, and has a CA that validates the OTA service certificate. Use USB `status.get` to inspect the clock during troubleshooting. [C3 OTA notes](../firmware/c3/README.en.md) · [OTA sequence](architecture.en.md#c3-ota)

## Prepare the Upgrade Window

1. Obtain the application image `app.bin` and its release manifest from the same build. Verify the embedded version, file size, SHA-256, chip, board, partition layout, and configuration schema. A legacy layout example is `esp32c3 / revc-v1 / legacy-c3-4m-v1 / application`. Use a serial migration to change layouts. App OTA accepts a single application image. [C3 build instructions](../firmware/c3/README.en.md)
2. List the devices and their current running versions in the restricted operations record. Verify them from device status, maintenance readback, or the corresponding application reports. The candidate version must be newer than each device's running version.
3. Set a reboot window and observation period, check power, OTA networking, and MQTT, back up configuration, and prepare a verified recovery image and on-site serial access. **The first-batch percentage is for planning.** Activation affects the entire compatibility target on that service. Use an isolated OTA service scope to test one unit. List all potentially affected devices before production activation.

## Publish and Activate in the Web App

| Step | Action | Pass condition |
| --- | --- | --- |
| Preflight | In **Artifact Preflight** (**工件预检**), choose the **application image** (**应用镜像**) and **release manifest** (**发布 manifest**). | Chip, embedded version, size, SHA-256, and slot checks pass, and the target matches the plan. |
| Publish | Click **Publish to OTA Backend** (**发布到 OTA 后端**) and confirm the prompt. | **Publish Result** (**发布结果**) shows the release is newly stored or already exists, and the release ID matches the candidate. |
| Read the baseline | Click **Query Current Active** (**查询当前 active**) and check its result against **Current Active Version** (**当前 active 版本**). Use **First Activation** (**这是首次激活**) only when the service returns `ACTIVE_NOT_FOUND` and the page selects it. Pause on any other lookup failure. | The current version is known for the compare-and-swap (CAS) precondition, or the service has confirmed a first activation. |
| Activate | Fill in the window, first-batch percentage, observation time, recovery version, and confirmations under **Rollout and Rollback Preparation** (**灰度与回滚准备**). Keep the `activation_id` and click **Activate Published Release** (**激活已发布版本**). | **Query Activation Record** (**查询激活记录**) confirms the operation. Query current active again to check version and release ID. Devices check for the target in a later poll. |

## Verify Each Device

1. Keep the current manifest loaded with preflight passed. Under **Upgrade Status** (**升级状态语义**), enter one enrolled device ID in **Acceptance Device ID** (**验收设备 ID**), then click **Query Device Reports** (**查询设备报告**). Confirm the query covers this release and device. Each query returns up to the 200 most recent rows. Leave the field empty only for a release overview.
2. Use the server-received time (UTC) to identify the latest report for this window. Record device ID, version, attempt ID, status, and time. Record the device attempt ID separately from the activation ID. If the latest time is tied and report order is uncertain, use the device attempt and boot records to investigate and keep the device pending confirmation.
3. Once the device reports `applied` for the intended version, confirm that fresh, valid, expected telemetry resumes in **Real-time Monitoring** (**实时监控**). Record application and telemetry for each device. Close the window when all planned devices pass. Copy one row per device into the restricted record.

| Device | Previous version | Target version | Attempt ID | Report status and received time (UTC) | Telemetry recovery time and result | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| `<enrolled device>` | `<previous version>` | `<target version>` | `<attempt ID>` | `<status and time>` | `<time and result>` | `<passed / pending / failed>` |

`downloading` and `pending_verify` are in progress. Mark missing or ambiguous reports and missing telemetry recovery as pending confirmation. Halt the rollout for `failed` or `rolled_back`.

## Troubleshooting and Recovery

| Symptom | What to do |
| --- | --- |
| Preflight or publish fails | Check that the files match. If the release ID is already bound to different content, have the maintainer issue a new artifact. |
| Activation times out, disconnects, or has an unparseable response | Query the original `activation_id` and read current active. Pause submissions while the outcome is unknown. |
| `ACTIVATION_VERSION_CONFLICT` | Check the original activation record and current active to understand the conflict. Once you confirm the attempt had no effect and the operation is still needed, pick **Start New Attempt** (**开始新尝试**) with a fresh ID and the current baseline. |
| `ACTIVATION_ID_CONFLICT` | Pause and check which parameters were bound to the original ID. |
| No device report, `failed`, or `rolled_back` | Keep the device powered and verify network, maintenance logs, running version, and valid telemetry. After device rollback, check the server pointer separately. |

An administrator can use the OTA CLI to restore active to a stored, verified release for the same compatibility target. Check the recovery operation's activation record and current pointer. Devices already running a newer version need a higher-version repair image or approved on-site serial recovery. Recheck every device afterward. [OTA CLI query and rollback commands](../tools/ota-cli/README.en.md)

Keep the compatibility target, release ID, activation ID, affected scope, window, and per-device results in a restricted record. See the [Firmware Version History](version-changelog.en.md) and the [Project User Guide](project-user-guide.en.md).

Sanitization requirement: do not store real IP addresses, accounts, passwords, tokens, device private keys, raw logs, or full original messages. Keep only the versions, IDs, statuses, UTC times, and conclusions needed for the decision. Record an undetermined result as pending rather than changing it to passed.
