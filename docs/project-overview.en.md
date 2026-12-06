# Project Overview

Language / 语言：**English** · [简体中文](项目总体总结.md)

This document is the long-term overall conclusion for the ESP-IDF-RevC-OTA project. It describes system capabilities, architecture boundaries, milestones, acceptance status, risks, and future direction. It is not a step-by-step development log and contains no real addresses, accounts, passwords, tokens, device identifiers, release records, firmware bytes, or raw logs.

## At a glance

The C3 gateway sends sensor readings to the backend for the web console to display. The console also persists valid samples asynchronously to a PostgreSQL history database. It accepts manual or rule commands according to the current control mode and displays the relay report. Live video and inference have separate connection and readiness states. A standalone OTA service distributes firmware.

The repository also includes site views, notifications, reports, scenes and rules, energy estimates, inspections, cameras, and account management. Desktop navigation remains unchanged; phones and tablets use a right-side drawer in which workspace modules are parents and page tabs are children. Deployment records are in the [web changelog](web-changelog.en.md) and [firmware changelog](version-changelog.en.md). The OTA backend supports SQLite and PostgreSQL, and the console uses a dedicated PostgreSQL history database.

## 1. Current Conclusion

The All-Domain IoT Device Monitoring and Remote Control System supports data acquisition, monitoring, field inspection, device control, and OTA updates for industrial and warehouse sites, campuses and buildings, municipal roads, laboratories, greenhouses, and custom sites. Each site can configure its own areas and devices.

The cross-domain applicability comes from the common site → area → device model, sensor history, alerts, inspection tickets, rules, permission auditing, and OTA workflow—not from built-in support for every industry device. The current baseline is five RS485 endpoints, three relay controls, web inspection features, and optional lamp-state detection. New industry devices still require protocol mapping, control permissions, security configuration, and on-site acceptance.

- The ESP32-C3 gateway acquires data from five endpoints through RS485 and reports status and telemetry over MQTT with TLS.
- Three ESP8266 relay boards correspond to lamp 1, lamp 2, and the fan, using independent topics for commands and status reports.
- The monitoring web page provides login, device overview, history charts, device management, rules, operation records, and the OTA upgrade page.
- The trend UI uses the server’s in-memory window. With a sensor history database configured, maintainers can query stored samples separately. Queue saturation or a process restart can leave gaps.
- The OTA backend supports candidate-artifact storage, active-pointer activation, activation-record queries, and device-report queries.
- The web host uses nginx to reach the console host. The OTA service, database, and GPU inference have separate deployment roles.
- Publication stores the candidate artifact. Activation updates the active pointer. Check the target version’s `applied` report and valid telemetry for each device.

The current priorities for closure are real RS485 raw-frame evidence, full on-site acceptance for all five endpoints, relay operation under load, shared 5 V power stability, rule triggering on physical devices, long-term operation, and production TLS acceptance across service links.

## 2. System Composition

| Component | Responsibility | Current form |
| --- | --- | --- |
| ESP32-C3 firmware | RS485 acquisition, MQTT telemetry, status reporting, application OTA | ESP-IDF 6.1, dual application partitions and boot rollback |
| ESP8266 relay firmware | Per-board, per-topic manual switching, status reporting, safe shutdown | Three independent boards, manual-off by default after power-on |
| `apps/monitor-web` | Login, monitoring, rule chain, operation records, and the OTA page | Vue/Vite frontend, Flask local API, and OTA proxy |
| `apps/monitor-server` | OTA publishing, activation, device APIs, and MQTT ingestion | Fastify/TypeScript with SQLite and PostgreSQL support |
| `packages/contracts` | MQTT, HTTP, manifest, report, and status contracts | TypeScript types and pure runtime validators |
| `tools/ota-cli` | Artifact packing, publishing, activation, and status queries | Release-side CLI |
| `tools/modbus-simulator` | Deterministic five-endpoint Modbus RTU simulation and vectors | Zero-dependency Node ES module |
| Web host / console host | Static web files and nginx reverse proxy / business APIs and device access | Ubuntu deployment roles |
| OTA service host / database host / GPU inference host | OTA publication and device reports / PostgreSQL persistence / camera inference | Independently configured service links |

## 3. Delivered Capabilities

### 3.1 Acquisition and Messaging

- The five acquisition endpoints cover illuminance, air temperature and humidity, CO₂, and soil temperature and humidity.
- The C3 side includes Modbus scheduling, malformed-frame isolation, acquisition caching, delivery queueing, and MQTT status mapping.
- Status and telemetry include identity, time, quality, and source information, allowing real-time, replayed, and stale data to be distinguished.
- Diagnostic counters separate acquisition-side drops from delivery-cache eviction.

### 3.2 Relay Control

- Lamp 1, lamp 2, and the fan use independent device identities and MQTT topics.
- Manual commands match board acknowledgements by target, session, sequence number, and command ID.
- Repeated commands are handled idempotently; wrong targets and stale commands must not change the output.
- Both the web console and the CLI can query status. Manual switching in the console requires a recent valid report and global Automation Control turned off. See the [Project User Guide](project-user-guide.en.md).

### 3.3 Monitoring Web Page

- The device overview shows relay and acquisition endpoints with latest readings, online status, reporting cadence, and operation acknowledgements.
- Data Analysis shows trends by endpoint, metric, and time range. Export reports from the Report Center.
- The rule chain persists thresholds and source endpoints. New matching samples can trigger rules and record acknowledgments while global Automation Control is on.
- Vision shows live video and lamp inference separately. Unknown lamp states can show a reason such as missed detection, conflicting detections, or a calibration mismatch.
- The OTA page supports local `app.bin`/manifest preflight, publishing, activation, active queries, activation queries, and device-report queries.
- On phones and tablets, the brand bar retains only the workspace-navigation control. Opening the right drawer shows category titles, workspace-module parents, and page-tab children; a parent expands as a single-open group, its children are slightly staggered, and the drawer height moves subsequent groups. Desktop layout and theme colors remain unchanged.

### 3.4 OTA

- The manifest strictly validates version, chip, board type, partition layout, image size, and SHA-256.
- Publishing only stores the candidate artifact and does not change the device target.
- Activation only moves the active pointer for a matching compatibility target.
- Activation requests use a fixed `activation_id` and CAS condition; on timeout or conflict, the operation converges through queries and does not automatically change the ID.
- Device status clearly distinguishes `downloading`, `pending_verify`, `applied`, `failed`, and `rolled_back`.

## 4. Key Milestones

| Stage | Result | Boundary |
| --- | --- | --- |
| M0 application OTA | Packing, publishing, activation, status queries, and physical `applied` convergence are working | This does not mean all field metrics have been accepted |
| M1 gateway acquisition | C3 acquisition, MQTT 5, caching, diagnostics, and physical telemetry chain are running | Performance, long-term stability, and read-failure remediation still need follow-up |
| M1 real upgrade convergence | One cross-version upgrade completed on a real C3, with stage-by-stage device reports ending in `applied`, after which the platform resumed that device's live telemetry | One success does not mean fleet upgrades, long-term operation, or rollback drills are accepted |
| M2 relays | Three ESP8266 boards have completed independent topics, no-load switching, and web acknowledgement validation | Three-channel load, shared power, and rule triggering still need on-site acceptance |
| Monitoring console | Login, overview, history, device management, rule chain, and OTA page are delivered | Verify account policy and TLS for each deployment environment |
| Web host and console host | nginx and the console service can run separately | Addresses, credentials, and real topics are stored only in restricted runtime configuration |
| 2026-11-27 console history | Valid sensor samples are persisted asynchronously to a dedicated PostgreSQL history database while page service and MQTT intake continue | Long-duration database recovery, capacity growth, and independent backup/restore drills are not yet complete |
| 2026-11-27 mobile navigation | The 482-test web regression and production build passed, including the new phone/tablet workspace drawer | Sampling across more phone/tablet brands and browsers is still pending |

## 5. Acceptance Status

### 5.1 Verified

| Scope | Existing evidence |
| --- | --- |
| Software regression | Host tests for Node, TypeScript, Python, contracts, OTA CLI, monitor-server, and monitor-web pass |
| Application OTA | A candidate image can be published and activated, with the device reporting stage-by-stage progress through `applied` |
| Monitoring web page | Login, overview, history, device management, rule persistence, OTA preflight, and status queries have passed software and browser validation |
| Web host and console host | Static web files, `/api/` reverse proxy, backend trusted-host restriction, and service self-start have been validated |
| Relay no-load | Independent topics, one-second status, directed switching, repeated commands, and final off state have been validated for all three boards |
| Telemetry chain | Five endpoints can be written to latest/history, real-time and replay are distinguishable, and diagnostic counters reconcile |
| Sensor history | The console accepted valid samples, PostgreSQL writing worked, and the console-to-database link used TLS 1.3 during the production check |
| Web regression for 2026-11-27 | 482 monitor-web tests and the production build passed; the build performance budget passed |

### 5.2 Partially Verified

| Scope | Missing evidence |
| --- | --- |
| A01 RS485 | Real raw-frame and malformed-frame on-site records are missing |
| A02 multi-channel identity | Complete physical isolation evidence for the same address across channels is missing |
| A03 five endpoints | Model, unit, multiplier, slow-point isolation, and candidate archives have not all been confirmed on a real device |
| A05 continuous freshness | Sparse air endpoints, read failures, and long-term data quality still need tracking |
| A22 performance stability | Cache eviction, read failures, disconnect recovery, long-term operation, and heartbeat targets are not all closed |
| M2 automatic control | Mode switching passed simulation. Physical rule triggering, leases, cooldown, conflict arbitration, and all three loaded relays still need field evidence |
| Lamp detection | Read-only production inference confirmed lamp 1 off and lamp 2 on. See the [Web Changelog](web-changelog.en.md) for four-state and signed-in page acceptance |
| Real upgrade regression | Only one successful cross-version upgrade is proven; fleet devices, mid-upgrade power loss, rollback, and failed-retry paths remain uncovered |
| 0.1.34 device acceptance | Firmware release material exists, but live application of 0.1.34 has not yet been accepted |
| Sensor history durability | Long database outages, long-term capacity growth, and an independent backup/restore rehearsal still require evidence |
| Mobile navigation coverage | One delivered drawer behavior and the regression suite do not replace sampling across more phone/tablet brands and browsers |

### 5.3 Software Synthetic Closure

- The OTA page separates local preflight, publication storage, active activation, and device `applied` into four stages, with strict state whitelists, structured errors, publish `release_id` checks, frozen activation IDs, and reliable report selection.
- Page actions require explicit confirmation. Changing artifacts clears old publish, activation, and report results; after activation starts, only the same `activation_id` may query the result or explicitly start a new attempt.
- The rule chain now has a pure shadow evaluator with synthetic coverage for lease set, renewal, expiry, holding, cooldown, and conflict arbitration; it produces no real device action.
- This closure is software and synthetic evidence. It does not replace real device OTA convergence, physical rule triggering, relay load tests, or C3 field acceptance.

The December 3, 2026 source review covered the working-tree changes to console object authorization, device authentication throttling, OTA report and telemetry retention, and C3 production hardening. The [architecture](architecture.en.md) and [operations guide](operations.en.md) show current entry points and acceptance conditions by connection.

## 6. Architecture Boundaries

- `firmware/c3` is responsible only for device-side acquisition, messaging, and application OTA; it does not carry web business logic.
- `apps/monitor-web` accesses OTA only through a server-side adapter; the browser never receives or stores the service token.
- `apps/monitor-server` manages releases, activation, device reports, and telemetry, with SQLite or PostgreSQL for persistence.
- `packages/contracts` is the cross-language contract baseline; private rules should not be copied into a single module.
- Web login, same-origin Origin, CSRF, trusted hosts, and upload size limits jointly protect write operations.
- App OTA must match `chip`, `board_id`, and `partition_layout`; activation across layouts is not allowed.

## 7. Security Principles

- Do not write passwords, tokens, private keys, real addresses, device identifiers, or raw logs into the repository or documentation.
- The service token is stored only in a server-side file with restricted permissions and is referenced by configuration as a path.
- Use HTTPS in production; plain HTTP is allowed only for loopback development addresses.
- Activation is constrained by `activation_id`, `expected_active_version`, and compatibility targets.
- `ACTIVATION_VERSION_CONFLICT`, `ACTIVATION_ID_CONFLICT`, unknown results, and device terminal states must not be silently retried.
- After `failed` or `rolled_back`, stop expanding the canary and keep a sanitized audit summary.

## 8. Key Risks

| Risk | Impact | Control |
| --- | --- | --- |
| Relay session fluctuation caused by shared 5 V power | Longer reporting intervals and delayed control acknowledgements | Independent power, diagnostic firmware, cadence, and session counters |
| Sparse air endpoints and read failures | Lower data quality and rule misjudgment | Endpoint isolation, quality flags, failure counters, and slow-point alerts |
| OTA upload succeeds but the device does not apply it | Operators misread the upgrade as complete | Four-stage status and the device `applied` completion criterion |
| CAS or activation ID conflicts | Concurrent activation overwrite or uncertain result | Stop on conflict, converge through queries, and start a new attempt explicitly |
| Credentials reaching the web page or logs | Unauthorized use of services and devices | Server-side token files, sanitization, and restricted permissions |
| Cross-partition-layout upgrade | Boot failure or data incompatibility | Layout checks and a separate serial-port migration workflow |

## 9. Direction Forward

1. Complete on-site evidence closure for A01–A03, A05, and A22.
2. Repeat independent-power testing for relay modules sharing a supply and install diagnostic firmware.
3. Complete three-channel load testing, physical rule triggering, disconnect recovery, and long-term stability testing.
4. Verify production certificates and mutual TLS across service links. Exercise account rotation and backup restoration.
5. Broaden real upgrade regression coverage: fleet devices, mid-upgrade power loss, rollback, and failed-retry paths.
6. Complete a separate sensor-history backup/restore rehearsal, monitor capacity growth, and exercise recovery after a long database outage.
7. Continue recording publication, activation, device application, and rollback as sanitized audit summaries.

## 10. Documentation Entries

- [Project User Guide](project-user-guide.en.md): web-page, device, rule, and OTA workflows for operators.
- [Deployment Guide](deployment-guide.en.md) covers deployment, upgrades, backups, and rollback by host role.
- [Project Design](project-design.en.md): system architecture, protocols, data, security, and acceptance design.
- [Documentation Index](README.md): entry points and maintenance rules for every project document.
