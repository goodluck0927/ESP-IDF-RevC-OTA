# Web Changelog

[简体中文](网页端版本升级记录.md)

This log records console releases, checks performed, and open validation items. Confirm the running build in the target environment. See the [firmware changelog](version-changelog.en.md) for device updates.

## December 3, 2026 · Technical documentation

Added architecture and operations guides and aligned the console state, separate history store, and OTA schema v3 instructions with source. This entry records the local documentation delivery. [Architecture](architecture.en.md) · [Operations](operations.en.md)

## December 1, 2026 · Documentation maintenance

Reviewed chart history, greenhouse strategies, streaming reconnect and OTA acceptance against source baseline `cfe7603`. Updated deployment queries and module notes and added an English documentation index. The November 27 entry records the release and verification from that date.

## November 27, 2026 · Phone/tablet drawer navigation and sensor history

- **Release identity (`5660e72`, merge baseline `52c252a`).** The feature commit was merged and pushed to remote `main` on GitCode. Theme colors, desktop layout, and in-page tabs remain unchanged. Phones and tablets hide the old horizontal top-level navigation and top-bar account button while retaining the brand area and the right-side workspace-navigation button.
- **Drawer navigation.** Real-time/Operations/Management are category titles only; concrete workspace modules are parents; page-level tabs are children. Parents are single-open, children appear below their parent with a slight stagger, and expansion changes container height and moves later groups. Deep links, focus capture, Escape-to-close, and 44 px touch targets are included.
- **Sensor history.** The console asynchronously writes accepted valid sensor samples to a dedicated PostgreSQL `sensor_history` table, deduplicated by message hash. If PostgreSQL is unavailable, page service and MQTT intake continue while the bounded writer retries and logs. The DSN remains in restricted runtime configuration; the repository contains no real connection string.
- **Verification.** The 482 frontend tests, frontend production build, and performance budgets passed; 90 console-backend tests passed. Production checks confirmed console availability, PostgreSQL writes, and TLSv1.3 between console and database. At the check time, `sensor_history` had 739 rows and 409 contained illuminance.
- **Still open.** Long-duration database recovery and sample gaps after a full queue, capacity growth, and an independent backup/restore rehearsal; sampling across more phone/tablet brands and browsers; live application of firmware 0.1.34. Complete four-state lamp detection field acceptance also remains open.

## November 24, 2026 · Relay control mode and lamp detection

- **Relay control (`8505576`, `582a692`).** Global Automation Control sits on the same row to the right of Relay Power. With automation off, authorized users can control relays with fresh reports, and relay rules pause dispatch. With automation on, the rule chain controls relays and the manual toggle and command API are disabled. Saving a mode change immediately cancels previous-mode commands still waiting to be handed to MQTT and stops waiting for their acknowledgments. Commands already handed to MQTT cannot be recalled. Check the device report.
- **Control verification.** All 478 frontend, 86 console backend, and 11 relay tests passed, as did six build performance checks. Browser checks with simulated devices at 1440 and 390 pixels confirmed that the switches share a row without horizontal overflow. Switching to automation while awaiting a manual acknowledgment stopped the wait and disabled manual control. The production console service was running, the home page and 68 static assets matched the release, and unauthenticated API checks passed. Physical operation remains for on-site acceptance.
- **Lamp detection (`b321a92`).** Production inference moved to main stream 101 with an inference input size of 1280 and recalibrated lamp positions. The UI can show reasons for unknown states, including missed detection, a position mismatch, conflicting detections, and occlusion. In both read-only production runs of eight frames, the first two awaited confirmation and the remaining six showed lamp 1 off and lamp 2 on. The signed-in page, both lamps off, lamp 1 only, both lamps on, occlusion, and camera angle changes still need on-site verification. The record covers the observed case. Four-state accuracy requires a separate, fully labeled dataset.

For operating steps, see the [Project User Guide](project-user-guide.en.md).

## November 23, 2026 · Reliability and accessibility update

- Source commit `b97ab28`. The release improves workspace navigation and browser history, responsive and keyboard-accessible charts, duplicate action handling by device or operation, camera reconnection, report exports, command palette shortcuts, and reduced motion support.
- Earlier related changes select individual sensor endpoints in rules, continue receiving telemetry during control waits, improve preference save feedback, and connect vision model code.
- The release record shows 477 frontend tests and all six build budgets passed. All 69 files matched the deployed manifest by SHA-256.
- A later site check confirmed that a signed-in user could play and switch both ways between main stream 101 and substream 102. Playback recovered about four seconds after a brief interruption. In the confirmed both-off case, eight substream frames yielded no valid bulb boxes and both lamps showed unknown. The both-off case failed that field check. The other three combinations had not yet been observed.

## November 21, 2026 · 0.2.0

- Release `workspace-20261121-r11`, build `0.2.0+3eae56e`. The previous release `workspace-20261121-r9` served as the rollback point for that deployment.
- Added or expanded monitoring and device details, scenes, rules, notifications, reports, operations, vision events, sites and regions, diagnostics, and recovery drills. Added seven themes, system light and dark mode, and large-screen rotation.
- The recorded checks included 550 passing Node workspace tests (212 frontend tests and three additional skips), 368 passing Python tests, and passing build budgets. Production checks covered HTTP-to-HTTPS redirects, assets, and the signed-out session API.
- The matching backend was still R9 at that time. Check the deployed version for preference synchronization, release-ID alignment, R10 observability and recovery exercises, and AI operations availability. Browser and field checks should also cover themes and viewport sizes, keyboard controls and reduced motion, pausing rotation, PWA updates and reconnection, video and vision alerts, and backup restoration in isolation.

## Add a release entry

Record the date and timezone, frontend and backend release IDs, changes, checked behavior, open scenarios, and rollback build. Keep real addresses, account details, credentials, and internal logs in restricted maintenance records.
