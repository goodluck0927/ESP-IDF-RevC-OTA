# Web Changelog

[简体中文](网页端版本升级记录.md)

This log records console releases, checks performed, and open validation items. Confirm the running build in the target environment. See the [firmware changelog](version-changelog.en.md) for device updates.

## November 23, 2026 · Reliability and accessibility update

- Source commit `b97ab28`. The release improves workspace navigation and browser history, responsive and keyboard-accessible charts, duplicate action handling by device or operation, camera reconnection, report exports, command palette shortcuts, and reduced motion support.
- Earlier related changes select individual sensor endpoints in rules, continue receiving telemetry during control waits, improve preference save feedback, and connect vision model code.
- The release record shows 477 frontend tests and all six build budgets passed. All 69 files matched the deployed manifest by SHA-256.
- A later site check confirmed that a signed-in user could play and switch both ways between main stream 101 and substream 102. Playback recovered about four seconds after a brief interruption. In the confirmed both-off case, eight substream frames yielded no valid bulb boxes and both lamps showed unknown. The both-off case failed field acceptance. The lamp 1 only, lamp 2 only, and both-on cases still need field evidence.

## November 21, 2026 · 0.2.0

- Release `workspace-20261121-r11`, build `0.2.0+3eae56e`. The previous release `workspace-20261121-r9` served as the rollback point for that deployment.
- Added or expanded monitoring and device details, scenes, rules, notifications, reports, operations, vision events, sites and regions, diagnostics, and recovery drills. Added seven themes, system light and dark mode, and large-screen rotation.
- The recorded checks included 550 passing Node workspace tests (212 frontend tests and three additional skips), 368 passing Python tests, and passing build budgets. Production checks covered HTTP-to-HTTPS redirects, assets, and the signed-out session API.
- The matching backend was still R9 at that time. Check the deployed version for preference synchronization, release-ID alignment, R10 observability and recovery exercises, and AI operations availability. Browser and field checks should also cover themes and viewport sizes, keyboard controls and reduced motion, pausing rotation, PWA updates and reconnection, video and vision alerts, and backup restoration in isolation.

## Add a release entry

Record the date and timezone, frontend and backend release IDs, changes, checked behavior, open scenarios, and rollback build. Keep real addresses, account details, credentials, and internal logs in restricted maintenance records.
