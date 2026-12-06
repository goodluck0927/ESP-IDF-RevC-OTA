# Project User Guide

[简体中文](项目使用说明书.md)

Start by signing in and checking a reading in Live Monitoring. Device control, rule editing, and firmware updates require the appropriate permissions. The bold Chinese labels below match the repository UI. An older deployment may use different labels.

For network checks, database recovery, and firmware releases, start with the [operations and acceptance guide](operations.en.md). Use this guide for the console workflow.

## 0. Navigate on phones and tablets

Phones and tablets no longer show in-page horizontal tabs or the old top-bar account button. The top bar keeps the brand name and a navigation button on the right.

1. Select the top-right navigation button to open the workspace drawer.
2. Category names such as **实时**, **运营**, and **管理** are visual sections, not buttons.
3. Select a workspace module parent. Its child entries expand below it; only one parent is expanded at a time, and later sections move as the container grows.
4. Choose a child entry to open a page feature. Closing the drawer or pressing `Esc` restores focus to the page. Account controls are inside the drawer.
5. Desktops keep the persistent sidebar and in-page navigation.

## 1. Sign in and find a device

1. Ask your administrator for the console's HTTPS address, account, and initial password. Open that address in your browser.
2. Sign in. If the console asks you to change your password, follow the prompt and sign in again.
3. Open **实时监控 → 设备总览** (Live Monitoring → Device Overview). Find the device or sensor by name. Check its reading, last update time, and connection status.
4. A changing timestamp means the platform is receiving updates. If the data is stale, timed out, missing, or disconnected, note the device name, reading, and last update time. Treat missing data as unknown.
5. Visit **实时监控 → 运行提醒** for connection, reading, and control warnings. The bell opens notifications. On phones and tablets, sign out from the account menu inside the drawer.

The sidebar or drawer shows enabled features you have permission to use. Ask an administrator to check your permissions, device ownership, and feature settings if a menu or device is missing. The OTA menu is for administrators only.

## 2. Switch a lamp or fan

Open **实时监控 → 设备总览** (Live Monitoring → Device Overview) and find the **继电器控制** (Relay Control) card. **自动化控制** (Automation Control) is on the same row to the right of **继电器电源** (Relay Power), including on narrow screens. Users with system management permission can change the mode for all relays. The setting survives restarts. Once saved, the new mode takes effect immediately, cancels previous-mode commands still waiting to be handed to MQTT, and stops waiting for their acknowledgments. Commands already handed to MQTT cannot be recalled and may still execute. Check the latest device report and confirm the physical action on site.

- **Off** allows manual control of devices you have permission to operate that have reported recently. Automation rules pause relay commands, and sensor readings continue to update.
- **On** disables all manual device switches. Open **自动化中心 → 规则链** to configure and enable relay rules. Commands are sent when a new sensor reading meets a rule’s conditions.

1. Confirm that operating the load is safe. In **继电器控制**, check that automation is off. Use **目标设备** to select a lamp or fan that has reported recently.
2. Use **继电器电源** to switch the device. Keep the same target selected and wait for a result before operating it again.
3. On success, check the reported state. If someone is on site, ask them to verify that the physical load changed. The acknowledgment comes from the device. The attached load can still lose power or fail.
4. On timeout or failure, open **实时监控 → 操作记录**. Check the target, time, acknowledgment, and current state before retrying. Check power, networking, and the messaging connection if the device is offline.

To register a relay, a maintainer opens **实时监控 → 设备管理 → 登记新设备**. Use the approved installation details for the device ID, display name, MQTT broker address and port, dedicated channel, device identifier, client ID, board MAC, login, GPIO pin, and active level. Confirm GPIO and active level with the hardware owner. Set the region and position from the installation record. Click **添加设备** and wait for a valid report before testing controls. Keep operational records redacted and enter credentials only in the authorized form.

For broker installation, listeners, and topic permissions, see [EMQX MQTT deployment](deployment-guide.en.md#emqx-mqtt-deployment).

## 3. Inspect trends and export reports

1. Open **实时监控 → 历史曲线** for roughly the last ten minutes of readings collected during the current service run.
2. Open **数据分析 → 趋势与异常** (Trends and Anomalies) and select the time range and metric. The range changes the time axis. The charts use the samples in the console’s in-memory window. Blank regions indicate missing samples.
3. For an anomaly, check the source endpoint and time. If the page links to rules for that metric, follow the link and verify the threshold, target, and previous acknowledgments.
4. Open **数据分析 → 报表中心**, choose a time range and report contents, and export using an available format. Open the downloaded file and check the range, columns, and sample coverage.

With a PostgreSQL sensor history database configured, maintainers can query persisted samples in `sensor_history`. The current console trend UI does not read that table. Page service and live ingestion continue during a database outage. The writer retries with a bounded in-memory queue. Saturation or a service restart can lose samples that have yet to be stored.

## 4. Create an automation rule

This example demonstrates the form with “turn on lamp 1 when one light sensor reads under 200 lx.” Use an approved threshold for your installation.

1. Open **自动化中心** (Automation) and select **规则链**. In the new rule form, choose **条件字段** (condition field). If two light endpoints are available, select the intended endpoint and verify the source shown below the form.
2. Choose `<`, enter the threshold in the unit shown, select **目标设备** (target), and pick **执行动作** (action). Read the resulting sentence back before proceeding.
3. Click **加入待应用更改** to stage the rule. Review the pending additions, removals, changes to enabled status, and order. Click **应用更改** to save. Resolve conflicts before applying changes, especially when overlapping thresholds can switch the same device both on and off.
4. Use **模拟测试** on a controlled test target and review the simulation timeline. After saving the rule, check that **自动化控制** is on as described in Section 2. Then check **自动触发记录** and the relay acknowledgment. To pause a rule, toggle its enabled state and apply the change.

Scenes group several actions. Check each target and action before the first test. For schedules and notifications, check the saved configuration and subsequent records in the relevant screen.

## 5. Find other everyday features

| Task | Where to go and what to check |
| --- | --- |
| Review sites and regions | **平台总览**. Select a site or region you can access and verify the scope of the comparison and device list. |
| Review energy, water, and health | **运营与维护 → 能耗与用水 / 设备健康度**. Usage figures are estimates based on runtime and configured ratings. Check coverage. Health reflects signals such as connectivity and acknowledgments. Calibration records save references and factors while ingestion continues to use raw readings. |
| Simulate greenhouse strategies and manage work orders | **运营与维护 → 温室策略 / 运维工单**. The strategy tab saves drafts, checks conflicts, simulates actions and publishes versions. Simulation previews actions. The current implementation has no background scheduler for greenhouse strategies. Maintainers can roll back a published version through the permission-protected API. Track work orders by assignee, route and status. |
| Scan, take photos, and inspect a site | **现场作业**. Open the intended task or route, use **扫码记录** to check in against it, follow the required checkpoints, and enter a reason for skips. Attach evidence in **现场照片**, then review **巡检报告**. |
| Check live video and detection events | **视觉智能 → 摄像头链路 / 视觉事件**. Check live video and inference separately using the steps below. Review the original frame and timestamp before confirming an event or marking a false or missed detection. |
| Manage users and permissions | **用户管理** shows subordinate users, roles, and device ownership. **我的账户** lets you change your password or revoke a session. |
| Check logs, settings, and themes | **系统管理** opens settings, role, and audit tabs according to your privileges. Confirm the save message when changing a theme. Operators coordinate recovery drills, actual recovery, and bulk control with the site lead. |
| Update C3 firmware | Administrators use **系统管理 → OTA 升级**. Follow the dedicated manual to prepare the application image and manifest, verify the target, and check device reports. [OTA Upgrade Manual](ota-upgrade-manual.en.md) |

### Check the camera and lamp detection

1. In **视觉智能 → 摄像头链路 → 实时监控画面** (Vision → Camera Links → Live View), select a registered stream and check that frames continue to refresh. Main stream 101 is H.264 at 1920×1080 and 25 FPS. Substream 102 is H.264 at 704×576 and 25 FPS. Changing the preview changes the stream you see. Inference uses its own configured stream.
2. In **灯泡识别** (Lamp Detection), check the camera, model version, inference message, and **最近画面** (Latest Frame), then compare both lamp states by number. The model detects lamps across the frame. Calibrated lamp positions assign device numbers. A state is confirmed after three consecutive consistent detections. A stale frame, missed detection, occlusion, conflicting detections, or a calibration mismatch should show **未知** (Unknown). Treat Unknown as unconfirmed.
3. During field acceptance, record both off, lamp 1 only, lamp 2 only, and both on separately. For each case, match the physical lamps, latest frame, and displayed states at the same time. Also check occlusion and stream loss. Operate relays only with site authorization. Follow Section 2 to verify device reports and restore the initial state afterwards. Keep records redacted.

4. If preview drops, keep it open and watch the reconnect indicator. Confirm preview recovery after new frames arrive and continue refreshing. A `401`, `403`, or `404` stops this retry loop. Check account access or stream configuration. Check inference recovery separately using the latest frame and inference status.

See the [Web Changelog](web-changelog.en.md) for prior evidence and pending cases.

## 6. Change your password and set up two-step verification

- In **我的账户** (My Account), enter your current password and the new password twice. The new password must have at least eight characters and both entries must match. Follow the prompt to sign in again after the change succeeds.
- Administrators set up two-step verification before writing settings, controlling devices, or running OTA. Open **我的账户 → 两步验证** and click **开启两步验证**. Add the displayed secret to your phone authenticator and store your one-time recovery codes offline. Enter the six-digit code and click **确认并开启**. Once enabled, the next sign-in asks for a code.
- In **我的账户 → 登录会话**, distinguish the current session from other sessions, then revoke the session for a device you no longer trust. Revoking your current session signs you out.

## 7. Troubleshoot common problems

| Symptom | First check | When to escalate |
| --- | --- | --- |
| Page or sign-in fails | Check the console address, network, and account. Sign in again if your session expired. | The correct address still produces a certificate or connection error, or the account is disabled. |
| A menu, device, or control is missing | Check your account, site filter, and intended device. Reload once. | Ask an administrator to check permissions, ownership, and feature settings if it is still missing. |
| A reading or chart stopped updating | Check the last update, warnings, and other endpoints on the same gateway. | Several endpoints fail or valid updates do not resume. |
| Control mode is unavailable | Both control modes are paused. Ask a system manager to confirm that switching is safe and click **恢复手动控制** (Restore Manual Control) to save the mode. | Control is still unavailable after saving, or there is no recent valid device report. |
| Control timed out and state is unknown | Stop clicking, review the operation record, and confirm the physical state. | Acknowledgments keep failing, the device is offline, or its report disagrees with the physical load. |
| Live video works but detections are absent | Check the latest live frame, inference state, and whether the camera moved. | The model is stopped, the camera moved, or repeated occlusions and misdetections need review. |
| A phone or tablet feature is missing | Open the right drawer and expand the workspace parent; category names are not buttons. | The drawer cannot open, or an authorized entry is missing after checking permissions. |
| History is absent while live values update | Check the time range and endpoint filters, then ask about PostgreSQL history availability. | The database stays unavailable, rows are missing after recovery, or reports disagree with live readings. |
| A workspace fails to load | Check the network and use the on-screen retry control. | Record the screen, time, and error, then ask an operator to check the deployed frontend and backend. |

A useful incident report includes the time and timezone, screen, redacted device label, expected result, and actual result. Redact addresses, account details, QR codes, and device identifiers in screenshots.

For a local demo or service installation, see the [Deployment Guide](deployment-guide.en.md).
