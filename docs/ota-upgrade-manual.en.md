# OTA Upgrade Manual

[简体中文](OTA升级操作手册.md)

Over-the-air (OTA) updates let a deployed ESP32-C3 download and install firmware. Sign in as an administrator and open **系统管理 → OTA 升级** (System Management → OTA Upgrade). Read the preparation and recovery steps before starting.

## 1. Prepare the files and confirm the scope

- Obtain `app.bin` and its manifest JSON from the maintainer. The manifest records the target, version, size, and SHA-256 checksum. Use files from the same build. Select an application image. A merged, full-flash image is unsuitable for this workflow.
- Check the chip, board, partition layout, and artifact type against the device. A common legacy example is `esp32c3 / revc-v1 / legacy-c3-4m-v1 / application`. Ask the hardware maintainer to handle a layout change separately.
- Record the **server's current active version** and the **version actually running on the device**. Active is the version offered to the compatibility target. Verify the running version from trusted device status, a matching application report, or an approved maintenance record. The candidate must have a higher version than the running firmware.
- Start with one device you can reach physically. Check stable power, networking, and an acceptable reboot window. **The first-batch percentage is a planning field. The activation request applies to a compatibility target.** Use an isolated OTA environment for a single-device test, or account for every matching device before activating on a shared service.
- Retain verified recovery artifacts and configuration. Arrange on-site help if recovery could require serial access. Keep power and networking available throughout the update.

## 2. Run the update in the console

| Step | What to do | What to verify |
| --- | --- | --- |
| 1. Preflight | Select `app.bin` and the manifest in **工件预检**. Review the name, size, SHA-256, chip, version, and slot checks. | The checks pass and match the target you planned. If they fail, obtain the correct files from the same build. |
| 2. Publish | Click **发布到 OTA 后端**, read the prompt, and confirm. | The console reports that the matching release ID was stored. Activation is still pending. |
| 3. Read the baseline | Click **查询当前 active** and compare its result with **当前 active 版本**. Stop if lookup fails. The page selects **这是首次激活** only when the service returns `ACTIVE_NOT_FOUND` for this target. | The current pointer, or its confirmed absence, is recorded. |
| 4. Activate | Complete **灰度与回滚准备**, record the `activation_id` for tracking, and click **激活已发布版本**. | The activation record points to the intended release. The device may wait for its next poll before downloading. |
| 5. Verify the device | Under **升级状态语义**, enter the registered ID in **验收设备 ID** and click **查询设备报告**. Check each target’s newest report by server receipt time in UTC. Match the version and attempt ID to the maintenance record. | Each intended device reports `applied` for the new version and sends fresh telemetry. |

`downloading` indicates an in-progress download. `pending_verify` means a reboot has been scheduled and firmware confirmation is pending. `applied` is the device's confirmation. Leaving the device ID blank shows up to 200 recent reports across the release. Query the exact ID of each device to verify it. Reports carry a device attempt ID. Check the activation separately using **查询激活记录**. Stop expanding the rollout on `failed` or `rolled_back`. Mark missing reports as pending. If several reports share the newest receipt time, use the attempt records to resolve their order before accepting the device.

## 3. Handle failures and recover

| Symptom | Response |
| --- | --- |
| Preflight fails or the release ID conflicts | Repeat preflight with the correct pair. Ask the maintainer to issue a new artifact if the ID belongs to different content. |
| Activation times out, disconnects, or reports a conflict | Use the original `activation_id` with **查询激活记录**, then read active again. Keep that ID and avoid resubmitting while the result is unknown. |
| `ACTIVATION_VERSION_CONFLICT` | Read active and find out what moved the pointer. After confirming this attempt had no effect and the rollout should continue, use **开始新尝试** with a new ID and the latest baseline. |
| `ACTIVATION_ID_CONFLICT` | Pause and retain the original ID and redacted record. Have the administrator verify the parameters associated with that ID. |
| No report or `failed` | Keep power connected. Check wiring, OTA network access, running version, report timestamp and phase, and local maintenance logs before arranging another attempt. |
| The device reports `rolled_back` | Verify its running version and fresh telemetry after the device-side rollback. Have the administrator review the server's active pointer separately. |

Verify recovery of the server pointer and recovery of each device separately. Stop further batches, identify the active release and running versions, and account for affected devices. An administrator can repoint the service to a known-good stored release using the OTA CLI: read `status active` first and treat the returned version as the CAS baseline, then run `activate` with the stored release ID, a **fresh activation ID**, that baseline, and the same compatibility target; finish by re-checking `status activation` and `status active`. The [CLI instructions](../tools/ota-cli/README.en.md) provide copy-ready query and rollback commands. When an activation's result is unknown (timeout, disconnect, or unparsable response), converge by querying the same activation_id only; generate a new ID only when intentionally repointing during rollback. Devices compare the offered version with their running version and generally will not install an older image over OTA, so the rollback only affects devices that have not upgraded or that rolled back. A maintainer can prepare a higher-version recovery build or use the approved on-site serial recovery procedure. Verify versions, device reports, and telemetry afterward.

## 4. Record the outcome and use the CLI if needed

Record the version, release ID, activation ID, affected scope, start and end times, per-device outcomes, and telemetry checks in the restricted maintenance record. Use redacted information in shared changelogs. See the [OTA CLI documentation](../tools/ota-cli/README.en.md) for authorized command-line operations, including copy-ready `status active` and `status activation` queries and the full rollback procedure for repointing to a stored image. Use a restricted token file path for service credentials.

See the [firmware changelog](version-changelog.en.md) for update history and the [Project User Guide](project-user-guide.en.md) for daily monitoring.
