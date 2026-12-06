# Project Design Document · All-Domain IoT Device Monitoring and Remote Control System

Language / 语言：**English** · [简体中文](项目设计文档.md)

Start with the [Project User Guide](project-user-guide.en.md) for everyday operations. In this engineering baseline, see section 3 for system connections, sections 4–5 for hardware and acquisition, sections 7–8 for messaging and acknowledgments, and sections 16–17 for OTA and settings security. See the overview and changelogs for deployment and verification status.

| Attribute | Convention |
| --- | --- |
| Document purpose | Project design baseline combining product requirements, architecture, detailed contracts, and acceptance criteria |
| Version | 3.0 |
| Date | 2026-11-15 |
| Intended use | Guide implementation, review, and acceptance of the project without relying on undocumented assumptions |
| Baseline scale | 1 ESP32-C3 RevC gateway, 5 RS485 sensors, and 3 ESP8266 actuators |
| Target environment | Windows maintenance computer, Ubuntu server, LAN, and 2.4 GHz Wi-Fi |

This document defines the current project design baseline. The functions, protocols, and interfaces described here must align with the implemented modules and validation status summarized in the Project Overview; they do not describe an unrelated rebuild from an empty repository. Do not depend on undocumented assumptions, historical logs, or ready-made configuration. Real network credentials are injected through deployment configuration.

Implementation status, acceptance boundaries, and remaining work are summarized in [Project Overview](project-overview.en.md). Operational steps are in [Project User Guide](project-user-guide.en.md) and [Deployment Guide](deployment-guide.en.md).

The key choices are fixed as follows: **the C3 uses ESP-IDF and C/C++; application dual-partition OTA, confirmation, and rollback are completed before collection and business logic are developed; every completed device collection and every state change is reported immediately; the backend continuously receives MQTT, stores data, and executes rules; the monitoring Web UI provides business display and OTA operations, while browser-local serial maintenance uses a separate restricted entry point.** OTA uses one effective entry point and complete publication transactions. Changing any of these choices requires synchronized changes to this specification and its acceptance items.

Use [System Architecture](architecture.en.md) for the current runtime topology and ownership boundaries. Check the project overview for acceptance status of capabilities defined in this baseline. Use [Operations, Acceptance, and Recovery](operations.en.md) for migration and device checks.

## Document Navigation

- [Project Overview](project-overview.en.md): long-term conclusions, milestones, and acceptance status.
- [Project User Guide](project-user-guide.en.md): operator workflows.
- [Deployment Guide](deployment-guide.en.md): deployment and recovery for the Ubuntu web and console hosts.
- [Documentation Index](README.md): entries, intended readers, and maintenance rules for every project document.

The main sections of this design document are:

1. Product Definition and Functional Scope
2. Constraints, Metrics, and Terminology
3. Overall Architecture and Technology Choices
4. Hardware and Bus Specifications
5. Modbus and Driver Specifications
6. Identity, Time, and Message Data
7. MQTT Channels and Permissions
8. Commands, Application ACK, and Modes
9. C3 Firmware Design
10. ESP8266 Firmware Design
11. Backend Storage, Rules, and Alarms
12. Database Design
13. REST and WebSocket Interfaces
14. Monitoring Web Design
15. Hardware Maintenance and Deployment
16. OTA Design
17. Configuration and Security
18. Deployment and Delivery Structure
19. Exception and Recovery Matrix
20. Acceptance and Development Order
21. Frozen Parameters and Completion Definitions

## 1 Product Definition and Functional Scope

The All-Domain IoT Device Monitoring and Remote Control System serves industrial and warehouse sites, campuses and buildings, municipal roads, laboratories, greenhouses, and custom sites. The system groups devices by site and area. Users can view devices, track alerts, perform field inspections, and configure telemetry endpoints, control targets, and rules according to their permissions.

| Scenario | Examples | Integration requirements |
| --- | --- | --- |
| Industrial and warehouse | Production environment, power distribution, energy, equipment, and lighting | Define endpoints, ranges, units, alarm thresholds, control permissions, and operation audits |
| Campus and building | Streetlights, pumps, HVAC, environment, and public facilities | Authorize by area and configure inspection routes, strategies, and reports |
| Municipal road | Road lamps, environmental monitoring, and roadside facilities | Configure inspection points, field evidence, exception reporting, and ownership |
| Laboratory and agriculture | Temperature, humidity, illuminance, CO₂, soil, and ventilation | Use sensor trends, rule simulation, and camera-assisted verification |

The baseline equipment collects air temperature and humidity, illuminance, CO₂, and soil temperature and humidity. It provides a real-time dashboard, historical analysis, alerts, field inspections, and three relay controls. The baseline demonstration uses two lighting channels and one fan. A new scenario must not inherit these acceptance conclusions directly; re-accept protocol mapping, unit conversion, control safety, and field workflow.

| Role | Primary responsibilities |
| --- | --- |
| Administrator | Configure accounts, customers, gateways, devices, notifications, and permissions; view all audits |
| Operator | View authorized devices, perform manual control, configure rules, acknowledge alarms, and export data |
| Maintenance personnel | Configure devices, perform read-only probing, maintain files, back up and deploy, and publish OTA releases |

Business-account privileges are separated from hardware-maintenance privileges. The monitoring interface does not provide serial-port access, full-flash programming, or sensor address-changing controls.

P0 items must be delivered in the first usable version. P1 items are extensions required for the complete version and may be implemented in later milestones.

| ID | Priority | Feature and completion definition |
| --- | --- | --- |
| F01 | P0 | Five-sensor collection: values, units, endpoints, quality, and time are traceable |
| F02 | P0 | Multi-channel identity: the same address on J9/J11 is not confused; drivers and caches remain independent |
| F03 | P0 | Independent control of three actuators: lamp 1, lamp 2, and fan each have their own identity and state |
| F04 | P0 | Real-time monitoring: message connectivity, online status, collection health, and data freshness are displayed separately |
| F05 | P0 | Continuous history: the backend keeps writing data after all web pages are closed |
| F06 | P0 | Server-side rules: conditions, hold time, cooldown, fixed targets, conflict handling, and execution records |
| F07 | P0 | Account authorization: login, password change, administrator/operator roles, device permissions, and audits |
| F08 | P0 | Device management: gateway registration, candidate confirmation, naming, grouping, hiding, disabling, and deletion |
| F09 | P0 | Hardware maintenance: browser-local serial access, structured C3 RPC, configuration/profiles, probing, and controlled address changes |
| F10 | P0 | Secure deployment: chip verification, backup, write verification, configuration preservation, and outputs disabled by default |
| F11 | P0 prerequisite | ESP-IDF application OTA: complete build, publish, activate, partition update, confirmation, rollback, and serial recovery before subsequent application work |
| F12 | P0 | Disconnection handling: reconnection, bounded caching, rejection of expired commands, and no real-time action from stale data |
| F13 | P0 | Alarm center: generation, acknowledgement, recovery, device location, and event records |
| F14 | P0 | On-device automation: threshold control from a specified source, mutually exclusive with server rules |
| F15 | P1 | Custom dashboards, device topology, and device attributes |
| F16 | P1 | CSV/JSON export, report archiving, and scheduled reports |
| F17 | P1 | Webhook notifications, quiet periods, and alarm escalation |
| F18 | P1 | Customer grouping, theme/branding settings, and interface plugin switches |
| F19 | P0 | Real-time reporting for every device: every valid reading is queued immediately, state changes are reported immediately, the backend pushes immediately, and the cycle is shortened based on measured capacity |

This phase does not require a high-availability cluster, machine-learning control, or a native mobile app. The C3 supports application-partition OTA; full-flash images, bootloader, and partition table are maintained over serial. Multi-gateway capability is reserved, while the first acceptance pass uses the baseline scale.

## 2 Constraints, Metrics, and Terminology

| Item | Design convention |
| --- | --- |
| Sampling period | Default target is 200 ms per endpoint, configurable from 100–60000 ms; admission is based on device conversion time, response latency, and shared-bus capacity; scheduling is continuous with no global-poll-then-sleep cycle |
| Immediate reporting | After every valid reading or state change, enqueue within ≤20 ms into a bounded send queue; send when the network is available without waiting for a full round, timed batching, or heartbeat |
| Heartbeat and offline | C3/ESP8266 unchanged-state heartbeat defaults to 500 ms, configurable 250–5000 ms; mark offline after `max(4 × heartbeat_ms, 2000 ms)` without new communication evidence; report state changes immediately |
| Data expiration | Data expires after `max(3 × accepted_interval_ms, 500 ms)` without a valid new sample; accepted_interval_ms is the measured admission interval during health and must not grow with disconnection gaps |
| Normal network performance | On a healthy LAN at baseline scale without maintenance work, valid-reading-completed → web rendering P95 ≤ 500 ms; service-received → web rendering P95 ≤ 150 ms |
| Command performance | On a healthy LAN, backend publish → application ACK receipt P95 ≤ 300 ms; default wait is 3 s, configurable 1–8 s; timeout means the result is unknown |
| History retention | Raw data 24 h, 1-second statistics 30 days, 1-minute statistics 365 days; configurable, and downsampling archiving must not reduce real-time display/rule frequency |
| Time | Storage and APIs use UTC milliseconds uniformly; the web UI displays the user's time zone |
| Server baseline | Ubuntu, 2 vCPU, 2 GiB RAM; data disk starts at 20 GiB with separate backup capacity, then expands based on actual message volume, indexes, and retention |
| Publication scope | Source code, public templates, build instructions, and tests; no real credentials, backups, or raw logs |

“Online” means recent communication evidence; “healthy” means collection/runtime is operating normally; “fresh” means the measurement has not expired; and “logical output” is the firmware-configured state. These four conditions are independent. GPIO feedback cannot prove relay-contact or load operation.

All `<...>` values are deployment-time variables. IP examples use only `192.0.2.x`; example identities, messages, and values do not represent actual configuration or measurements.

Real-time coverage includes all five sensors, the C3's own health, and the output/mode/health of all three ESP8266 devices. Values that have not changed are still reported immediately after a valid poll, while retaining the read-completion time. Sensor-internal conversion speed and communication update rate are recorded separately; repeatedly reading a register must not impersonate a new physical measurement. timestamp_ms is the time when register reading completed or the state changed. When the device's internal measurement time is unavailable, do not claim a measured “physical change → display” latency. Without synchronized time, measure only the service-receive → render segment and explicitly state that the full chain cannot be measured.

100 ms is a requestable period, not a hard guarantee for all five endpoints. At 9600 8N1, pure transmission for an 8-byte request plus 7/9-byte response is approximately 15.6/17.7 ms respectively. Five endpoints totaling about 79 bytes require about 82.3 ms; conservatively adding two 3.5-character gaps per transaction gives about 36.5 ms, for a basic round of about 118.8 ms before device processing and channel-switch overhead. Start with a 200 ms admission interval, then shorten it only when there is no persistent backlog, the error rate does not rise, and the devices support it. Otherwise display the actual period, scheduling delay, and bottleneck; do not silently reduce frequency. Slow devices must not prevent other endpoints from reporting faster according to their own capability.

## 3 Overall Architecture and Technology Choices

The diagram and table describe the version 3.0 design baseline. The current implementation uses EMQX, ESP-IDF 6.1, and a Vue web application. The Python `revc-console` service handles web control. The Node `monitor-server` handles OTA and optional gateway telemetry ingestion. Use the deployment and component guides to select production settings, database backends, and software versions. [Deployment Guide](deployment-guide.en.md) · [C3 Firmware](../firmware/c3/README.en.md) · [Monitor Server](../apps/monitor-server/README.en.md)

```mermaid
flowchart TB
    S[Five RS485 sensors] <-->|Modbus RTU| G[ESP32-C3 RevC]
    G <-->|MQTT| MQ[Persistent MQTT Broker]
    E[Three ESP8266 devices] <-->|MQTT| MQ
    MQ <-->|Persistent background subscription and control| BE[Monitoring business service]
    BE --> DB[(SQLite)]
    UI[Monitoring browser] <-->|HTTPS REST / WebSocket| BE
    HWUI[Maintenance browser] <-->|HTTPS REST| HW[Hardware management service]
    HWUI <-->|Web Serial| G
    HWUI <-->|Web Serial debugging| E
    CLI[Local deployment tool] -.->|Serial backup and flashing| G
    CLI -.->|Serial backup and flashing| E
    HW -->|Inter-service publish and activate| BE
    G <-->|HTTPS application-partition OTA| BE
```

| Unit | Recommended technology | Responsibilities |
| --- | --- | --- |
| C3 firmware | Supported ESP-IDF 5.4.x patch, C17/C++17, target=esp32c3 | FreeRTOS tasks, UART/drivers, collection, networking, NVS, and application dual-partition OTA; no MicroPython/Python runtime |
| ESP8266 firmware | Arduino C++, PlatformIO | Outputs, modes, thresholds, application ACKs, and state |
| Broker | Mosquitto 2x or equivalent | Device authentication, ACL, QoS1, persistent sessions, and Last Will |
| Business service | Node.js 22.20+, TypeScript, Fastify 5, MQTT.js 5 | Background collection, rules, commands, accounts, history, notifications, and OTA distribution |
| Database | SQLite 3 with WAL and foreign keys; Node may use better-sqlite3 | Single-instance transactions, deduplication, indexes, and persistent state |
| Monitoring UI | Vue 3, TypeScript, Vue Router, ECharts, Vite | Display, configuration, and control; does not connect to the Broker |
| Hardware management | Separate Node/TypeScript service and Vue web UI | Workspace, maintenance tasks, serial page, and OTA publication |
| Local tools | TypeScript/Node.js CLI wrapping official ESP-IDF build/flash tools, esptool, and PlatformIO | Identification, full-flash backup, build, serial installation, and verification; devices do not run script source |

Dependency lock files must be committed. The C3 delivery includes CMakeLists.txt, sdkconfig.defaults, partitions.csv, and managed component locks, pinning SDK patches and component versions. Dependencies required by official host build tools are installed with the SDK and are not a device application language. SQLite is the default delivery; changing databases must preserve the transaction, unique-key, and permission semantics in this document.

Core flow: C3 sampling → Broker → backend validation and transactional storage → freshness/rules → events and commands → actuator ACKs and state → authorized web pages. Closing browsers does not affect ingestion, rules, alarm escalation, or reports. The frontend does not resubmit MQTT samples to maintain history and does not hold Broker credentials.

## 4 Hardware and Bus Specifications

### 4.1 Hardware and Power

| Quantity | Hardware | Purpose |
| --- | --- | --- |
| 1 | ESP32-C3 and RevC three-channel RS485 board | The sole collection gateway |
| 2 | Hongrun MT-protocol light sensors | Independent light endpoints |
| 1 | Tastek temperature/humidity sensor | Air temperature and humidity |
| 1 | CO₂ sensor | Concentration, manual candidate protocol |
| 1 | Soil temperature/humidity sensor | Soil temperature and humidity, manual candidate protocol |
| 3 | ESP8266 control boards | Lamp 1, lamp 2, and fan |

Sensors are powered according to their nameplates. RS485 A/B, reference ground, and termination follow the bus topology. RevC sensor power uses the corresponding J3 input; USB does not provide sensor 12 V. Disconnect JP1 when USB is connected to a computer. Unverified dual-supply backfeed is prohibited.

Actuator power, relay ratings, and load wiring depend on the actual board; disconnect loads during flashing. Before connecting loads, verify the actual board, active GPIO levels, contact form, and power supply.

### 4.2 Fixed RevC Pins

| Channel | Connector | UART | TX | RX | DE |
| --- | --- | --- | --- | --- | --- |
| 1 | J7 | UART1 | GPIO4 | GPIO5 | GPIO1 |
| 2 | J9 | UART1 | GPIO4 | GPIO6 | GPIO3 |
| 3 | J11 | UART1 | GPIO4 | GPIO7 | GPIO10 |

All three channels share UART1 and are exclusively owned by bus_task, serialized per transaction; three concurrently active UARTs must not be created. Initialize all DE lines low. When switching channels, first place all channels in receive mode, isolate the old transaction, configure RX/baud, and wait for silence. Raise only the selected DE line, call uart_write_bytes(), wait with uart_wait_tx_done() until the final stop bit has been transmitted, and immediately lower DE. Error exits must release it in the same way. uart_flush()/uart_flush_input() discards receive data and is not a transmit-completion wait; it cannot replace uart_wait_tx_done() or clear fast responses after DE is released. Do not mix manual DE with RTS-based automatic DE. Identity, driver, cache, and failure state are independent per channel.

The default template enables J11; the five-sensor configuration enables J9/J11

### 4.3 Endpoint Plan

| Example name | Channel | Address | Format | Driver |
| --- | --- | --- | --- | --- |
| light-1 | J9/2 | 1 | 9600 8N1 | mt_light |
| light-2 | J9/2 | 3 | 9600 8N1 | mt_light |
| air-th | J11/3 | 2 | 9600 8N1 | tastek_th |
| co2-1 | J11/3 | 1 | 9600 8N1 | co2_u16_candidate |
| soil-th | J11/3 | 4 | 9600 8N1 | mt40_soil_candidate |

Addresses are 1–247 and unique on the same physical channel. The table is the target plan and does not automatically write sensor addresses. If factory addresses do not match, perform read-only confirmation first and only then execute an explicit address change.

## 5 Modbus and Driver Specifications

### 5.1 RTU

Registers use zero-based wire addresses; ambiguous 40001-style numbering is not used. Each register is big-endian, and the CRC low byte is transmitted first.

```text
FC03 request: addr 03 startHi startLo countHi countLo crcLo crcHi
Normal response: addr 03 byteCount data... crcLo crcHi
Exception response: addr 83 exceptionCode crcLo crcHi
CRC16: initial FFFF, polynomial A001; XOR byte by byte, shift right 8 times per byte, XOR the polynomial when the low bit is 1
```

Validate address, function, byte count, complete length, and CRC. At 8N1 each character is 10 bits; inter-frame silence is at least `3.5 × 10 / baud` seconds; above 19200 baud, 1.75 ms may be used. The initial complete-response timeout is 300 ms, configurable 50–2000 ms; freeze first-byte/full-frame bounds per profile based on measurements and manuals. Normal collection does not retry in place; failures enter a low-frequency diagnostic queue with at most one diagnostic retry. The first fault cycle may delay other endpoints and must be recorded. Do not truncate legally slow responses merely to meet a shorter target period. Isolate late frames by channel and transaction boundary before reusing the channel; other channels may be served first. A late frame that cannot be reliably distinguished is recorded as diagnostic rather than as a valid sample.

### 5.2 Driver Reads and Decoding

| Driver | Read | Decoding and unit | Confidence |
| --- | --- | --- | --- |
| mt_light | FC03, 0x000A, 1 word | U16; range 0x30 is raw lx, range 0x31 is raw×10 lx; FFFF invalid | Matched by protocol characteristics; not equivalent to full model confirmation |
| tastek_th | FC03, 0x0000, 2 words | Word 0 humidity U16/10 %RH; word 1 temperature int16/10 °C | Explicitly bound to this protocol |
| co2_u16_candidate | FC03, 0x0000, 1 word | U16 is directly ppm | Manual candidate; full model, range, and calibration pending confirmation |
| mt40_soil_candidate | FC03, 0x0002, 2 words | Word 0 moisture U16/10 %; word 1 candidate temperature int16/10 °C | Manual candidate; model and negative-temperature encoding pending confirmation |

For int16, subtract 65536 from U16 when U16 ≥ 0x8000 before scaling. Humidity/moisture guard range is 0–100%; soil temperature is −40–80 °C. CO₂ may use a configurable 0–10000 ppm software guard, but this does not represent the manufacturer's range. Values outside range are marked invalid and must not be used as normal control values.

For each MT light endpoint, read the private read-only parameters separately:

```text
Request: addr 42 regHi regLo 00 01 crcLo crcHi
Response: addr 42 regHi regLo valueHi valueLo crcLo crcHi
0x0045 range: accept only 0030 or 0031
0x0044 correction: accept 500–1500; used only for characteristic verification and never multiplied into the reading again.
```

Validate echoed address, length, and CRC. If a parameter read fails, keep it unknown or have maintenance personnel confirm it. Do not infer the multiplier from readings and do not share one light endpoint's range with another.

### 5.3 Offline Request Test Vectors

```text
Light 1:  01 03 00 0A 00 01 A4 08
Light 2:  03 03 00 0A 00 01 A5 EA
CO2:      01 03 00 00 00 01 84 0A
Tastek:   02 03 00 00 00 02 C4 38
Soil:     04 03 00 02 00 02 65 9E
MT range: 01 42 00 45 00 01 A9 D0
MT corr.: 01 42 00 44 00 01 F8 10
```

Candidate drivers may be developed against a simulator first, but nameplate data, register documentation, and real frames must still be checked before production integration. A correct CRC proves only that the communication frame is valid; it does not prove the model or physical meaning.

### 5.4 Discovery and Address Changes

Fixed-endpoint polling is the default. A read-only scan runs on a specified channel, baud rate, and address range, with at most 32 candidates per gateway. Record unknown without evidence and do not guess values. Background periodic scanning is disabled by default.

For an address change, select the channel, old address, new address, and a confirmed profile. First read the old address and check for a new-address conflict, write once, and then independently read back. Only write registers with a known basis, such as Tastek FC06 0x0320; do not guess writes for unknown models. A timeout is uncertain; confirm old/new addresses read-only first and do not automatically repeat writes.

## 6 Identity, Time, and Message Data

### 6.1 Identifiers

| Identifier | Rule |
| --- | --- |
| gateway_id / actuator_id | `[a-z0-9][a-z0-9-]{0,47}`, such as gw-001 and act-fan-01 |
| sensor_id / device_id | `<gateway_id>/modbus/<port>/<baud>/<address>` |
| boot_id | A 16-character lowercase hexadecimal random string generated at each boot |
| seq | A monotonically increasing integer within one boot; all device-originated messages share this sequence |
| message_id | `<source_id>:<boot_id>:<seq>`; unchanged on retransmission |
| command_id | Server-generated UUID; unchanged when the same logical command is retried |

Logical roles, device IDs, and physical chips are distinct. Replacing a board requires explicitly unbinding the old identity and binding the new chip. Sensor identities contain slashes; APIs pass them as query parameters/JSON and must not concatenate them into a single URL segment.

### 6.2 Common Envelope and Time

Device-originated MQTT messages contain `schema_version=1,message_id,source_id,boot_id,seq,timestamp_ms,uptime_ms,clock_synced`. IDs are strings, and seq/uptime are non-negative integers. timestamp_ms is the event time in UTC milliseconds; when the clock is not synchronized it must be null and clock_synced=false. The server separately stores received_at_ms. Queries may fall back to receive time but must return time_source. Ignore unknown optional fields; reject unsupported schema_version values and record an event.

Last Will is the exception: pre-register `{schema_version:1,source_id,boot_id,online:false,reason:"lwt"}`. The server receive time represents the offline event; a Last Will from an old boot must not overwrite a confirmed new boot.

### 6.3 Telemetry Example

```json
{
  "schema_version": 1,
  "message_id": "gw-001:8f67b2a0c1d345ee:27",
  "source_id": "gw-001",
  "boot_id": "8f67b2a0c1d345ee",
  "seq": 27,
  "timestamp_ms": 1800000000000,
  "uptime_ms": 27000,
  "clock_synced": true,
  "device_id": "gw-001/modbus/3/9600/2",
  "bus": {"port": 3, "connector": "J11", "baudrate": 9600, "address": 2},
  "profile_id": "tastek_th",
  "profile_version": "1.0.0",
  "sample_interval_ms": 200,
  "actual_interval_ms": 205,
  "schedule_lag_ms": 5,
  "values": {"temperature": 23.4, "humidity": 55.6},
  "quality": {"temperature": "good", "humidity": "good"},
  "registers": [556, 234],
  "replayed": false
}
```

Standard fields are temperature °C, humidity %RH, illuminance lx, co2 ppm, soil_temperature °C, and soil_moisture %. Extended fields must register units/ranges. Values are finite; NaN/Infinity is prohibited. Invalid fields are omitted or null and marked invalid/out_of_range/unknown in quality. Never disguise a successful new sample by carrying the previous value forward with a new timestamp.

Replayed data uses `replayed=true` while retaining the original message ID, sampling time, and sampling content. Deduplication compares a normalized hash of immutable sample content: schema/identity/boot/seq, sampling time, bus, profile, configured/actual periods and scheduling lag, values, quality, registers, and optional filtered_values. Object keys are sorted before canonical serialization. replayed and server receive time are excluded from the hash. The same ID with the same sample hash is merged idempotently; only a different sample hash is a conflict. A replayed marker once observed cannot be cleared by a later false value, and an already recorded rule result cannot be executed twice or revoked.

Replayed data must not overwrite a newer latest value or trigger real-time control. The backend must verify that the gateway ID in the Topic equals source_id and equals the parent ID of device_id, and that bus.port/connector/baudrate/address match device_id exactly. The profile must match the registered endpoint. Unconfirmed candidates go only to bounded diagnostic/candidate areas and produce no business control before confirmation. values is raw engineering data by default. Optional filtered_values provides smoothing results; rules choose value_source=raw/filtered, defaulting to raw. Replacing original values without an explicit marker is prohibited.

## 7 MQTT Channels and Permissions

`<ROOT>` is a namespace independently configured for each new deployment. The following are protocol templates, not actual Topics.

| Channel template | Publish → subscribe | QoS | retain |
| --- | --- | --- | --- |
| `<ROOT>/v1/gateways/<id>/telemetry` | C3 → backend and authorized automation actuators | 1 | false |
| `<ROOT>/v1/gateways/<id>/status` | C3 → backend | 1 | true |
| `<ROOT>/v1/gateways/<id>/online` | C3/Last Will → backend | 1 | true |
| `<ROOT>/v1/gateways/<id>/inventory` | C3 → backend | 1 | true |
| `<ROOT>/v1/gateways/<id>/commands` | Backend → C3 | 1 | false |
| `<ROOT>/v1/gateways/<id>/acks` | C3 → backend | 1 | false |
| `<ROOT>/v1/actuators/<id>/commands` | Backend → specified ESP8266 | 1 | false |
| `<ROOT>/v1/actuators/<id>/acks` | ESP8266 → backend | 1 | false |
| `<ROOT>/v1/actuators/<id>/status` | ESP8266 → backend | 1 | true |
| `<ROOT>/v1/actuators/<id>/online` | ESP8266/Last Will → backend | 1 | true |

The same generation rule produces the complete route from ROOT and ID, and the settings page previews the final value. Two actuators must not share a command Topic. Exactly subscribing to a base Topic does not mean subscribing to its children.

Each device has independent credentials. A C3 publishes only its own data/state/ACK and subscribes only to its own commands. An ESP8266 publishes only its own state/ACK and subscribes to its own commands and authorized-source telemetry. The backend has project-wide permissions. Browsers have no Broker credentials.

The Broker enables persistence and a persistent backend session. The backend uses a fixed client ID; only one rule-primary instance runs per project. Keepalive defaults to 15 s, with reconnects at 1/2/4/8/15 s plus jitter. Retained online/state messages restore only the last known information. The backend sends request_status and waits for a new response/heartbeat before confirming online; Last Will may immediately mark offline.

Broker ACL must restrict every credential to Topics for its registered ID. The backend must then verify that the Topic ID matches payload.source_id; a self-declared arbitrary source_id cannot be treated as authenticated identity. ACK source and command_id must match the original command. When target_boot_id is non-empty, boot must match exactly. request_status and safe off are allowed for unknown boots; their ACK may contain the device's actual boot but must not switch the current boot. Only a status matching the challenge can establish a new boot. A late ACK from an old boot only supplements the original command record and does not update the current output.

An unknown or changed boot is confirmed through a request_status challenge. The backend generates command_id and the device returns reply_to=that command_id in a non-retained status. The boot becomes current only when matched within the default 3 seconds. Perform this handshake on first registration, reconnect, and boot change. Cached telemetry, replayed data, or retained information alone must not switch the boot. Diagnostics may be stored before the handshake, but outputs and rules must not be enabled. Switching a boot revokes old leases and unexecuted actions. An old boot's Last Will must not mark a new boot offline.

## 8 Commands, Application ACKs, and Modes

### 8.1 Commands

```json
{
  "schema_version": 1,
  "command_id": "550e8400-e29b-41d4-a716-446655440000",
  "target_id": "act-fan-01",
  "target_boot_id": "4aaabbbbccccdddd",
  "command": "set_output",
  "params": {"state": "off"},
  "issued_at_ms": 1800000000000,
  "expires_at_ms": 1800000003000,
  "config_version": 7,
  "lease_id": null,
  "source": "manual"
}
```

The ESP8266 supports `set_output {state:on/off}`, `set_mode {mode:manual/server_auto/device_auto,ttl_ms?:integer}`, `configure_auto {source_device_id,field,lower,upper,action_lower,action_upper,max_age_ms}`, `renew_lease {lease_id,ttl_ms}`, and `request_status {}`. When set_mode selects server_auto, it must include the shared lease_id and ttl_ms; other modes retain no lease.

Also provide `safe_stop {}`, called “safe off” in this document. After authentication and target/idempotency validation, it is allowed when the clock is invalid, the boot is unknown, or configuration/lease state does not match. It atomically switches to off/manual, revokes the lease, and returns the latest configuration version. Ordinary set_output off is still validated against the current mode/version and is not equivalent to safe_stop. A rule's off action must not silently exit automatic mode.

The C3 supports `request_status {}`, `rescan {port,baudrate,addresses}`, `set_sample_interval {device_id,interval_ms}`, `ota_check {}`, and `reboot {}`. Address changes and full-flash programming use only the maintenance channel; arbitrary code execution is not provided. M0 provides ota.check over USB and does not depend on MQTT.

No retryable toggle is provided. The device checks target, current boot, parameters, deadline, mode, and config_version. Except for safe off and request_status, target_boot_id must match the current boot and the clock must be trusted; outputs cannot be enabled without trusted time. config_version is the expected current version. A successful mode/configuration change increments it and returns it in the ACK. Safe off allows an invalid clock or unknown boot but still requires valid authentication and the correct target.

### 8.2 ACK and Idempotency

```json
{
  "schema_version": 1,
  "message_id": "act-fan-01:4aaabbbbccccdddd:9",
  "source_id": "act-fan-01",
  "boot_id": "4aaabbbbccccdddd",
  "seq": 9,
  "timestamp_ms": 1800000000200,
  "uptime_ms": 9000,
  "clock_synced": true,
  "command_id": "550e8400-e29b-41d4-a716-446655440000",
  "status": "applied",
  "code": "OK",
  "reported": {"state": "off", "mode": "manual", "config_version": 7}
}
```

Device ACK statuses are accepted/applied/rejected/failed. accepted means receipt only; the latter three are terminal states. Errors include at least EXPIRED, WRONG_TARGET, WRONG_BOOT, BAD_PARAMS, CLOCK_UNSYNCED, MODE_CONFLICT, STALE_CONFIG, BUSY, and INTERNAL_ERROR.

Server state is `created→published→accepted→applied`, or rejected/failed/expired/unknown. PUBACK is transport confirmation only and cannot be marked applied. With no terminal state after the default 3 s, mark unknown and query device state. A late ACK may complete the result, but the device must not execute an expired command.

The server may resend at most once, using the same ID and content before expiry. The device retains at least the most recent 64 command IDs/results for 10 minutes and repeats the original result. Restart clears automatic outputs and leases; commands from an old boot no longer take effect. Any retransmission must not change expires_at_ms.

The device validation order is fixed: authentication/Topic and target identity → command_id and command-content hash → for a first command, boot, clock, deadline, mode, configuration, and parameters. The same ID/content directly returns the original result without re-execution, does not report a stale configuration merely because the version has already incremented, and does not extend the lease again. The same ID with different content returns BAD_PARAMS and records a protocol conflict. A restart may clear the deduplication table, but actions from an old boot must still be rejected by first-time validation.

### 8.3 Control Arbitration

The console backend stores the current Automation Control setting. When it is off, authorized users can control relays manually. When it is on, only automation rules can issue relay commands. Switching modes cancels commands from the previous mode that have yet to be handed to MQTT and stops waiting for their acknowledgments. Commands already handed to MQTT may still execute. Check a fresh device report for the actual output. The table below describes the device-lease design baseline. [Project User Guide](project-user-guide.en.md)

| Mode | Controller | Constraints |
| --- | --- | --- |
| manual | Authorized operator | Rules do not issue actions; switch modes explicitly |
| server_auto | Backend rules | Renew every 5 s; lease is at most 15 s; accept only actions matching the lease |
| device_auto | ESP8266 threshold engine | Uses only fresh measurements from the specified source; backend rules must not contend |

At power-on/reset, after MQTT loss for more than 15 s, when a lease expires, or when the automation source expires, the baseline policy is off/manual with the reason reported. Thresholds may be persisted, but automatic mode does not resume after restart. Manual takeover first calls set_mode to revoke the lease and update the version, then sends the target output. The page must not merely change the mode locally.

For the first server_auto transition, the backend generates a lease UUID and sends set_mode with lease_id, ttl_ms (1–15000), the current target_boot_id, and the expected config_version. The device atomically turns outputs off, changes mode, binds the lease to the current boot, and increments config_version. Only an applied ACK returns lease_id, ttl_ms, and the new version. Rule actions are allowed only after the backend receives that confirmation. Renewal does not increment the version and uses a new command_id. The device computes the deadline with a monotonic clock. Retransmitting the same command_id returns the original result and must not extend the lease again. Every mode change turns outputs off first; device_auto may be enabled only after validated thresholds and a fresh source exist.

## 9 C3 Firmware Design

### 9.1 ESP-IDF Tasks and Startup

| Task/component | Responsibilities and constraints |
| --- | --- |
| startup/config | Safe GPIO, NVS configuration, migration, partitions, and pending OTA confirmation state; failure enters maintenance recovery |
| bus_task | Sole owner of UART1; channel switching, DE, CRC, timeout, isolation, collection, and maintenance-transaction arbitration |
| driver_registry | Compiled C/C++ drivers, restricted JSON profile parsing, units/quality; does not execute device scripts |
| network_task | Wi-Fi, SNTP, MQTT, command/ACK and status send queues; network callbacks do not perform long bus or flash operations |
| command_task | Parameters, boot/version/deadline/lease, idempotent results; bus operations are only submitted to bus_task |
| maintenance_task | USB structured RPC, authentication, configuration/profile chunking, pause lease; does not seize UART1 directly |
| ota_task | Streaming HTTPS download, hashing, writes to the inactive partition, boot switching, and result retry |
| storage/health | NVS, LittleFS, offline cache, watchdog, heap/stack watermarks, reset reason, and dropped counters |

The ESP32-C3 is single-core. Tasks run at explicit priorities with bounded queues and finite waits; busy polling must not block system tasks. Scheduling, response deadlines, cache age, and leases use monotonic microseconds from esp_timer_get_time(); UTC is used only for sampling/event timestamps. Network loss must not block bus_task. The low-latency baseline enables WIFI_PS_NONE and records its power impact. MQTT connection and TLS recovery run in the background.

Startup sequence: all DE low → read partition/OTA state → validate NVS and configuration → make USB maintenance available → local startup self-test and OTA confirmation → Wi-Fi/time synchronization → enable drivers, collection, and MQTT in later phases. M0 enables only the components required for OTA and does not wait for sensors or the Broker. Configuration is validated according to enabled capabilities. M0 requires only valid identity/board/partition, NVS structure, and maintenance authentication. When Wi-Fi, trusted time, or OTA credentials required for connected OTA are absent, enter a maintainable not-ready state. MQTT/endpoints/sampling become mandatory only when the corresponding M1 capability is enabled. Missing configuration for an unenabled module must not prevent M0 startup or local self-test confirmation. Invalid configuration enters maintenance-safe mode, connects to no example network, sends no fabricated data, and writes no sensor registers.

### 9.2 Fast Scheduling and Fault Isolation

Each endpoint maintains monotonic next_due_ms, configured period, actual completion interval, and schedule_lag_ms. Due endpoints are scheduled with priority and fairness; avoid fixed full-round sleeps and do not accumulate many catch-up samples after falling behind. Set minimum periods according to device capability and validate request load against the bus budget. When capacity is insufficient, report the bottleneck and explicitly lower the achievable frequency.

Every valid reading immediately creates one message and places it in the real-time queue within ≤20 ms without waiting for other endpoints, MQTT PUBACK, or disk writes. A normal collection failure is not retried immediately; the next probe is delayed. After three consecutive failures, the endpoint backs off for 5 s. Healthy endpoints are prioritized, and the low-frequency diagnostic budget must not consume the whole bus. After successful recovery, admit the target period again. Fault, OTA, and maintenance windows record degraded periods separately and must not be claimed as normal-performance passes.

actual_interval_ms is the interval between consecutive valid-read completions for the same endpoint. It is null for the first startup reading and is stored per record. accepted_interval_ms is a separate admission period. At startup, derive the achievable value from configuration, the device minimum, and bus budget. If the P95 of the latest 32 completion intervals in a healthy window continuously exceeds the admitted value, emit a capacity-insufficient event and explicitly re-admit; do not enlarge it directly because of one timeout, dropped sample, disconnect, or reconnect. Freeze the health baseline during faults and reset the window after recovery. Data expiration and rule freshness use accepted_interval_ms. The first failure and any quality change are published immediately; do not wait for the 5 s backoff.

Unknown drivers report existence only. Disconnecting does not delete history/rules. Out-of-range values are only marked invalid. When latest retains the last valid value, display its old timestamp and stale state. Optional smoothing must retain the raw value and follow the filtered_values and rule value_source contracts in Section 6.

### 9.3 Sending, Caching, Time, and Real-Time State

The real-time send queue defaults to 128 entries with an explicit byte cap. ACK/safe-stop results/control/lease/health changes have priority, real-time samples follow, and historical replay is last. Network congestion must not block collection: telemetry enters a bounded offline cache; when full, drop the oldest entry, count it, and alert. A full control queue returns BUSY, while safe stop retains an independent slot. Do not hide backlog with an unbounded MQTT outbox. Queue age, depth, and send delay must be observable.

The cache defaults to 512 entries and no more than 256 KiB, configurable. Store complete original samples with segmented append and per-record validation. Discard a corrupt trailing record with a counter instead of loading the entire file into memory. At 5 Hz for five devices, the theoretical record limit is about 20.48 s; the byte cap may be shorter. The UI displays estimated coverage, depth, and dropped_samples based on actual size/rate. Flash writes use bounded batches, record the worst-case power-loss window and wear, and do not write NVS per sample or promise zero loss on power failure.

During recovery, replay at most 4 entries per batch and yield to the real-time queue. Stop further replay when real-time data/commands are active. Remove cached entries after PUBACK and use backend deduplication. SNTP configuration contains host/port/interval_ms and defaults to UDP123, with 1123 allowed on LAN. If synchronization fails, continue collection but timestamp is null. HTTPS requires a trusted CA and trusted time. Trusted time may initially be supplied through an authenticated local maintenance session using time.set; skipping certificate validation is prohibited.

status defaults to 500 ms and is queued immediately on change. It contains `online,wifi_rssi,free_heap,firmware_version,profile_version,read_failures,cache_depth,dropped_samples,reset_reason,queue_depth,queue_oldest_age_ms` plus the common envelope. Each endpoint adds sensor_ok, last_success_age_ms, last_error, sample_interval_ms, actual_interval_ms, accepted_interval_ms, schedule_lag_ms, and the rate-limit reason. Immediate state events target business transitions such as output/mode/connectivity/quality/fault. Continuous health quantities such as free_heap, RSSI, and queue depth update in heartbeat snapshots and must not recursively trigger state messages merely because sequence/reporting changes them.

inventory defaults to once per second and is sent immediately after a device change or scan completion. It contains the common envelope, inventory_revision, complete:true, and a devices array. Each item contains device_id, bus, profile_id, profile_status, fields, sample_interval_ms, and accepted_interval_ms. The revision does not increase when content is unchanged. The backend updates the discovered set atomically; after two consecutive missing rounds, mark unavailable without deleting history or reviving a tombstone. This rule does not replace sampling-freshness decisions.

### 9.4 NVS and Profile Storage

NVS stores identity, credentials, configuration version, active profile pointer, and failed release+hash blocking records. Configuration uses A/B blobs, checksum, schema version, and a commit pointer; failed writes retain the old copy. If NVS initialization or migration fails, do not automatically call nvs_flash_erase(); enter maintenance recovery without erasing network or identity. Configuration reads are redacted by default. Exporting complete configuration requires maintenance authorization and is saved locally only.

Mount LittleFS from the storage partition by label using the managed joltwallet/littlefs component with a locked compatible version. A mount failure must not automatically format; preserve data and enter diagnostics. Store JSON profiles in A/B slots and offline cache in separate directories. Update files with temporary files, streaming validation, atomic rename, and an NVS active pointer; recover the valid copy after power loss. First initialization of a new partition/filesystem is performed explicitly by installation. Do not treat an ordinary mount failure as a blank device.

## 10 ESP8266 Firmware Design

The three boards configure lamp1/lamp2/fan roles with independent IDs, chip bindings, and credentials. The baseline GPIO0 is active-low: on=LOW, off=HIGH; initialize HIGH first and then set OUTPUT. GPIO0 is a boot-strapping pin; external circuitry must not break normal startup levels.

Start in manual/off; after publishing state on the network, wait for commands. With no change, publish `state,gpio_level,mode,config_version,lease_id,last_command_id,trigger_reason,last_source_id,last_source_age_ms,firmware_version` plus the common envelope every 500 ms by default, and within ≤20 ms on state change. ACK and status are independent; output, mode, configuration version, source freshness, and exception changes are reported immediately. Network callbacks must not block GPIO and safe-deadline processing.

device_auto thresholds require lower<upper. Below lower execute action_lower; above upper execute action_upper; hold between. Accept only telemetry from the specified sensor_id with field quality good, not replayed, time trusted, and not expired. If the source expires, use off/manual. Old configuration messages must not overwrite a higher config_version.

## 11 Backend Storage, Rules, and Alarms

### 11.1 Ingestion Flow

```mermaid
sequenceDiagram
    participant G as C3
    participant MQ as Broker
    participant BE as Business service
    participant DB as SQLite
    participant UI as Authorized web page
    G->>MQ: QoS1 telemetry
    MQ->>BE: Delivery
    BE->>BE: Validate source, envelope, identity, time, and fields
    BE->>DB: Transaction: dedupe, samples, latest, and pending work
    DB-->>BE: Commit succeeds
    BE-->>MQ: Message-processing confirmation
    BE->>BE: Evaluate rules and alarms for qualified new samples
    BE-->>UI: Telemetry, status, alarm, and command events
```

Store a valid message transactionally immediately; any batching window is ≤20 ms. Queue real-time events within ≤20 ms after commit and do not use second-level debounce refresh. A consuming store acknowledges processing only after persistence. Transactions write work_items so a crash between ingestion and rule execution cannot lose work. Each sample/rule trigger key is unique, and derived commands are published through a persistent outbox. Before resuming tasks after restart, recheck freshness; old tasks only supplement events and do not execute stale actions.

Duplicates, retained telemetry, replayed data, invalid quality, offline sources, unsynchronized clocks, and messages whose sample age exceeds max(3×accepted_interval_ms,500 ms) do not trigger real-time control. Reject device times more than 2 minutes ahead of server time and record a clock anomaly.

### 11.2 Rule Contract

```json
{
  "id": "rule-air-high",
  "name": "Turn on fan for high air temperature",
  "enabled": false,
  "source_device_id": "gw-001/modbus/3/9600/2",
  "match": "all",
  "conditions": [{"field": "temperature", "op": "gte", "value": 30}],
  "hold_ms": 5000,
  "cooldown_ms": 60000,
  "actions": [{"type": "alarm", "severity": "warning"}, {"type": "set_output", "target_id": "act-fan-01", "state": "on"}],
  "priority": 100
}
```

Comparisons are gt/gte/lt/lte/eq. Each rule has 1–8 conditions and match=all/any. Trigger once when conditions remain true for hold and cooldown has elapsed. Continued truth does not trigger repeatedly; recover before the next cycle. Reset the hold state when missing samples expire.

Actions use fixed targets. At execution, recheck owner permission, target online state, server_auto mode, and lease. When the same sample produces opposite actions for the same target, the higher priority wins. Equal-priority conflicts block all actions and alert; do not depend on traversal order. The same rule must not request both on and off for the same target.

runtime persists since, last_triggered, latched, and last_sample_id. Cooldown survives restart and hold time is recalculated. Imported rules are disabled by default. Backend rule execution does not depend on whether anyone has a web page open.

### 11.3 Alarms and Notifications

Alarm state is active→acknowledged→cleared, with direct active→cleared allowed. Merge the same unrecovered alarm by device_id+rule_id+alarm_type, retaining first/last seen, count, severity, acknowledger, and recovery time. System alarms include offline, collection failure, data expiration, cache drops, command failure, and low disk space.

P1 Webhooks use an asynchronous queue with a 5 s timeout and at most 3 retries (1/5/30 s), carrying event_id. Notifications do not block collection. Quiet periods suppress outbound delivery only and do not delete alarms. Escalation follows severity and duration. Channel secrets are never returned to ordinary users.

### 11.4 Shadow Rule Evaluation Boundary

`apps/monitor-web/rule_shadow.py` provides a pure evaluator with no device connections so semantics can be validated before a complete rule runtime exists. It covers lease set, renewal by the same owner, TTL expiry, conflicting owners, held conditions, cooldown, the next cycle after recovery, and priority arbitration for opposite actions against one target. Equal-priority opposite actions block all such actions, a higher-priority action wins, and one rule cannot request both `on` and `off` for one target.

The evaluator returns proposed actions only. It does not publish MQTT, call `tools/relay.py`, or operate ESP8266 or C3 devices. `tests/test_rule_shadow.py` is synthetic acceptance; real hardware closure for leases, cooldowns, and conflicts still requires device-protocol support and field evidence.

## 12 Database Design

SQLite enables WAL, foreign_keys, and busy_timeout; one instance performs all writes. Time is integer milliseconds, JSON text must pass structural validation, and booleans use 0/1. Unless otherwise specified, IDs are UUIDs and *_id fields are foreign keys.

| Table | Required fields and constraints |
| --- | --- |
| customers | id PK, name, enabled, created_at_ms |
| users | id PK, username UNIQUE, password_hash, salt, role(admin/operator), customer_id, enabled, must_change_password |
| sessions | token_hash PK, user_id, created_at_ms, expires_at_ms, revoked_at_ms |
| devices | id TEXT PK, kind, name, customer_id, owner_id, nullable parent_id, role, chip_id, bus_json, profile_id, status, deleted_at_ms; chip_id uniquely binds gateways/actuators |
| device_access | device_id+user_id composite PK, can_read, can_control, can_configure |
| groups / group_members | id/name/customer_id; group_id+device_id composite PK |
| inventory_candidates | gateway_id+device_id unique, revision, descriptor_json, decision, last_seen_ms |
| telemetry_messages | message_id PK, source_id, boot_id, seq, nullable device_id/sampled_at_ms, received_at_ms, effective_at_ms, sample_hash, sample_interval_ms, nullable actual_interval_ms, schedule_lag_ms, replayed, values_json, nullable filtered_values_json, quality_json, registers_json; source_id+boot_id+seq UNIQUE |
| telemetry_aggregates | device_id+field+resolution_ms+bucket_start_ms composite PK, min/max/sum/count/good_count/invalid_count, last_value/last_at_ms; resolution_ms is 1000 or 60000 |
| device_latest | device_id PK, message_id, timestamp_ms, received_at_ms, accepted_interval_ms, values_json, nullable filtered_values_json, quality_json, online, sensor_ok, stale |
| commands | id PK, request_key, actor_id, target_id, kind, payload_json, issued_at_ms, expires_at_ms, status, ack_json; actor_id+request_key UNIQUE |
| rules / rule_runtime | Rule id/owner/source/conditions/actions/priority/version; runtime uses rule_id+source_id composite PK |
| work_items / outbox | id, kind, message_id, rule_id, target_id, payload_json, state, attempts, next_attempt_ms; derived-action business key is unique |
| alarms / events | Alarm device/rule, state/severity/count/times; event type/actor/device/detail_json/created_at_ms |
| audits | Auto-increment id, actor, action, target, result, request_id, created_at_ms, detail_json; append-only |
| dashboards / reports | owner_id, customer_id, configuration JSON; report file index, hash, and generation state |
| notification_channels / silence_rules | Channel configuration and redacted address; silence owner/time/device/severity |
| ota_releases | release_id PK, chip/board_id/partition_layout/artifact_type/version composite UNIQUE, manifest_json, artifact_dir, state, created_at_ms |
| ota_active / ota_activations | Active pointer uses chip/board_id/partition_layout/artifact_type composite PK to release_id; activation_id PK, target tuple/type/version, nullable expected_active_version, request_hash, status, result_json, created_at_ms |
| ota_reports | attempt_id+status composite UNIQUE, device_id/release_id/artifact_type/version, boot_id, slot information, result/error/time; terminal states are not overwritten by old progress |
| settings | key PK, value_json, version, updated_at_ms; credentials are stored only as secret_ref |

Indexes must include at least telemetry(device_id,effective_at_ms), received_at_ms, commands(target_id,issued_at_ms), and audit/event time. History uses a (time,message_id) cursor with 500 default and 5000 maximum, stable ordering.

For the same message_id, use the immutable sample hash in Section 6 to distinguish duplicates and conflicts; do not misclassify based on a changed replayed field. effective_at_ms uses sampled_at_ms when device time is trusted, otherwise received_at_ms, and queries return time_source. latest excludes replayed data, old boots, and older samples; do not blindly write based on network arrival order. The background service first creates idempotent 1-second/1-minute statistics, then batches cleanup of raw telemetry older than 24 h, 1-second statistics older than 30 days, and 1-minute statistics older than 365 days. Incomplete archiving must not be silently deleted. Statistics/cleanup jobs yield to real-time ingestion and do not scan the entire database inside HTTP requests. At a baseline of 25 samples/s, approximately 2.16 million raw samples/day are expected. At a rough 1 KiB per sample, raw data alone is about 2.1 GiB/day before indexes, WAL, statistics, and backups. 20 GiB is only an initial budget. If measured capacity is insufficient, expand storage or explicitly change retention; do not silently lower real-time frequency. Alert below 20% free disk and restrict report/OTA staging below 10%. A write failure is an explicit service failure and must not be acknowledged as persisted. Use SQLite's online backup API rather than directly copying an actively written database.

### 12.1 Console Sensor History Database

With dedicated PostgreSQL history configured, `apps/monitor-web/runtime.py` enqueues valid samples in a 4,096-item in-memory queue. The worker writes batches of up to 128 rows into `sensor_history` and deduplicates by `message_hash`, derived from endpoint, receipt time and canonical raw JSON. The worker attempts to requeue failed batches. Saturation or process restart can lose uncommitted samples. The trend UI reads the last ten minutes from memory, with up to 151 points per metric. Maintainers can query `sensor_history` separately.

When PostgreSQL is unavailable, the writer retries samples in a bounded queue. If the queue is full it explicitly drops samples and logs the condition; it must never acknowledge persistence. This history database is for checking production arrivals and does not replace the main storage contract in Section 12 or promise no sample loss during a long database outage. Long-outage recovery, capacity growth, and a separate backup/restore rehearsal still require acceptance.

## 13 REST and WebSocket Interfaces

### 13.1 General Rules

Business APIs use the `/api/v1` prefix, HTTPS JSON, and Bearer business sessions. Success is `{data,request_id}`; collections add next_cursor. Errors use:

```json
{"error":{"code":"DEVICE_OFFLINE","message":"Target device is offline","details":{}},"request_id":"req-example"}
```

HTTP 400 input, 401 unauthenticated, 403 unauthorized, 404 not found, 409 conflict, 413 too large, 422 invalid configuration, 429 rate limited, and 503 dependency unavailable. Configuration changes use optimistic locking with version and return 409 on mismatch. Audit requests and results without recording passwords.

### 13.2 P0 Business APIs

| Method/path (prefix omitted) | Core input or response fields | Permission |
| --- | --- | --- |
| POST `/auth/login` | username/password → token/expires_at_ms/user/must_change_password | Public, rate limited |
| POST `/auth/logout` | Revoke current session | Logged in |
| GET `/me`; PUT `/me/password` | User; old_password/new_password | Self |
| GET/POST `/users`; PATCH/DELETE `/users/{id}` | Accounts, roles, customers, enabled | admin |
| GET/POST `/customers`; PATCH `/customers/{id}` | Customer records | admin |
| GET `/devices` | kind/group/status/cursor → authorized device list | read |
| POST `/devices` | kind/id/name/owner/customer/bus/profile; actuator role/chip_id | configure; gateways admin-only |
| PATCH/DELETE `/devices/{id}` | Rename/disable/reassign/soft-delete gateways or actuators | configure |
| GET/PATCH/DELETE `/device-detail?device_id=...` | Sensor and general details, update/soft delete | read/configure |
| GET `/inventory?gateway_id=...` | Candidate endpoint array | configure |
| POST `/inventory/decisions` | device_id/decision/profile_id/descriptor_version | configure |
| GET/POST `/groups`; PATCH/DELETE `/groups/{id}` | Name and device_ids | configure |
| GET `/telemetry` | device_id/from_ms/to_ms/fields/resolution(raw, 1s, 1min, or auto)/limit/cursor → samples, resolution_ms, time_source | read |
| GET `/telemetry/aggregate` | device_id/field/from_ms/to_ms/bucket_ms → min/max/avg/count/good_count/invalid_count and resolution_ms | read |
| POST `/commands` | target_id/command/params/expected_config_version; Idempotency-Key | control |
| GET `/commands/{id}` | State, ACK, logical output, and error | read on target device |
| GET/POST `/rules`; PUT/DELETE `/rules/{id}` | Section 11 rules and version | configure plus control for actions |
| GET `/alarms`; POST `/alarms/{id}/ack` | Filters and acknowledgement notes | read/control |
| GET `/events`, `/audit` | Time/device/type/actor filters | Authorized devices or self; admin sees all |
| GET/PUT `/settings/mqtt` | Connection, ROOT, TLS, secret_ref; reads never return passwords | admin |
| GET `/health` | db/mqtt/ingest/rules/storage and last processing time | Logged in; diagnostics admin-only |

When history is outside raw retention, auto uses retained statistics. Explicit raw requests outside range return the available range rather than fabricating raw points. Buckets use UTC uniformly, gaps are explicit, and responses state the actual resolution_ms.

Slash-containing device identities are passed uniformly as query parameters or JSON in device APIs and are never truncated in a single path segment. POST commands validate and return 202 with command_id without waiting for execution. Idempotency-Key is retained per account for 24 hours; the same key/content returns the original command and different content returns 409. MQTT unavailability returns 503; newly enabled commands are not queued indefinitely.

Command permissions are refined by type: request_status requires read; set_output/set_mode/safe_stop require control; configure_auto requires control and configure; C3 scan/period changes/restart require configure. The backend generates source, target_boot_id, lease, and deadline. Browsers cannot impersonate rules or service identity.

### 13.3 P1 Object APIs

`/attributes?device_id=...`, `/relations`, `/dashboards`, `/reports`, `/notification-channels`, `/silence-rules`, and `/branding` provide GET/POST/PUT/DELETE per object with uniform id/version/owner fields.

Attributes are key/value/unit/source(manual/telemetry). Relations are from_id/type/to_id; automatically derived gateway-contains-sensor relationships cannot be manually tampered with. Dashboards contain name and cards(type:metric/trend/table/alarm/text, device_id, field, position, size). Reports contain devices/fields/range/format/schedule. Channels contain name/type:webhook/url_secret_ref/levels. Silence rules contain devices/levels/start/end/timezone. Branding contains name/logo/colors.

`POST /reports/{id}/runs` returns a task ID. Archives retain file hash, range, and generator. Downloads follow report permissions. Scheduling runs in the backend. CSV is escaped and text fields are protected against spreadsheet-formula interpretation. Feature plugins may switch only packaged modules and cannot run arbitrary uploaded scripts.

### 13.4 Real-Time Push

The business WebSocket is `/ws/v1`. Within 5 seconds of connection, send the first frame `{type:"auth",token:"..."}`; after validation, subscribe to authorized devices. Tokens are not placed in URLs, and Origin is validated.

Frames are `{cursor,type,timestamp_ms,payload}`, with type snapshot/telemetry/device_status/alarm/command_result/event/config_changed/resync_required. On first connection/reconnect, send a consistent snapshot at cursor=S, then increments >S. Buffer during snapshots and send resync_required if the limit is exceeded. Clients discard duplicate/older frames. Use 20 s pings and disconnect after 60 s without a response. Heartbeats only keep the connection alive and must not delay telemetry. Push within ≤20 ms after service commit. Each client has a bounded queue; slow clients receive resync_required and rebuild the snapshot without blocking MQTT consumption.

## 14 Monitoring Web Interface

Use Chinese copy, light/dark themes, clear units, and responsive layout from 360 px. Never express status through color alone. Loading, empty data, unconfigured, offline, unauthorized, and exception states each have distinct messages. Failed forms retain input.

| Page | Must display | Interaction and safeguards |
| --- | --- | --- |
| Login/user center | Login, role, expiry, password change, logout | Force first password change; logout revokes session |
| Overview | Metrics, units, sources, update time, health, and alarms | Filter by group; explicitly mark old values |
| Devices | Gateways/sensors/actuators, channel/address, online/health | Register, confirm, rename, hide, disable, delete |
| Device details | latest, curves, quality, registers, periods, versions, commands | Mode/switch displays processing, success, failure, unknown |
| History | 1h/6h/24h/72h/custom, fields, quality, and gaps | Background query/downsampling; missing samples are not joined into false continuity |
| Rules | Source, conditions, hold, cooldown, target, mode, trigger | New rules disabled; verify target before enabling |
| Alarms/events | Severity, device, start/recovery, acknowledger, details | Filter, acknowledge, locate; frontend must not fabricate recovery |
| System settings | Broker state, ROOT/routes, accounts, permissions, retention | Never echo passwords; empty password means unchanged |
| Dashboard/topology | Cards, gateway containment, layout | Persist per account while keeping data permission-aware |
| Reports/plugins | Generation range, tasks, files, switches | Do not block real time; hiding a feature does not disable safety logic |

Merge card rendering within ≤50 ms after receiving an event. Draw curves in ≤100 ms batches while retaining every sample in the batch. Pages must not use second-level polling/debounce to delay real-time display. Each device displays read/state time, age, configured/actual period, reporting delay, and quality. Without trusted time, show only measurable service segments. When sampling or heartbeat is slower than the admitted value, display the bottleneck. The performance panel records read completion, service receipt, commit, push, and client rendering times, separating physical conversion, collection, network, and rendering.

### 14.1 Phone and Tablet Workspace Drawer

At media widths of 860 px or less, the page hides the old horizontal top-level navigation and the top-bar account button while keeping the brand area and a right-side workspace-navigation touch button. `WorkspaceDrawer.vue` supplies the drawer. Its hierarchy is fixed: Real-time/Operations/Management are category titles and not buttons; concrete workspace modules are parents; page-level tabs are children.

Parents are single-open: expanding one collapses another. Children appear below their parent with a 12 ms stagger. The container animates grid row heights so expansion changes height and moves later groups. `workspace-route.js` parses and writes the workspace/tab hash shared by browser back/forward, login restoration, and external deep links. Desktop width, existing in-page tabs, and theme colors remain unchanged. The drawer is disabled in wallboard mode and retains focus capture, Escape-to-close, and touch targets of at least 44 px.

Disable controls with an explanation during offline, unauthorized, processing, or mode-conflict states. Success must originate from an application ACK; PUBACK and unknown must not be drawn as enabled. Commands for the same target that are still incomplete are serialized or rejected to prevent double-click overwrite.

Actuator details provide an explicit “Safe Stop” action that sends safe_stop and may take priority over incomplete ordinary commands. The backend revokes old leases and marks old actions cancelled/invalid to prevent pending rule actions from re-enabling output after stop. When the device is offline, the page cannot promise that a stop arrived and must display pending verification.

## 15 Hardware Maintenance and Deployment

### 15.1 Pages and Serial

Provide a separate hardware web UI and service, accessible only with maintenance privileges. C3, RS485, and debugging operations use browser Web Serial to access local USB. The new design does not provide server serial-port selection or a remote serial bridge. The ESP8266 page provides instructions for local full-flash programming.

Chrome/Edge must use a trusted HTTPS or localhost secure context. Provide a 127.0.0.1:8399 loopback proxy with configured upstream URL and maintenance-token file; validate Host/Origin. Non-loopback listeners must not automatically inject tokens. Device byte streams connect directly from the browser and do not pass through the web server.

Pages are task center, C3, RS485, ESP8266 guidance, OTA, and serial debugging. Full-flash programming uses the local CLI; do not show unimplemented web flashing buttons.

### 15.2 ESP-IDF USB Maintenance Session

The C3 uses USB Serial/JTAG CDC, reserving GPIO18/19. It provides no script interpreter or arbitrary code execution. If a board does not expose native USB, UART0 maintenance may be used after verifying actual pins and boot-log behavior; UART1/RS485 must not be occupied. Browser states are `unauthorized→authorized→opening→opened→rpc_ready→busy→rpc_ready→closing→closed`; unsupported environments use unsupported, and failures use error while releasing this session's resources. Native port selection is triggered by a user button.

Use one session per serial port, one continuous read pump, and a request queue. A single timeout does not cancel the whole stream or leave a pending read. Close by stopping new requests → best-effort session.resume → cancelling the read pump → releasing reader/writer locks → closing the port. Disconnects, page changes, and exceptions release resources in the same way. If another tool occupies the port, show the reason without killing its process. ROM/bootloader startup text enters only a bounded diagnostic buffer and is never returned as a successful RPC response.

Frame format uses little-endian integers: magic 5A 48; version 01; one flags byte (bit0=response, bit1=error, bit2=event, all other bits zero; request flags=0); uint32 payload_length with maximum 4096; UTF-8 JSON payload; uint32 CRC32. CRC32 uses IEEE polynomial EDB88320, initial/final XOR FFFFFFFF, covering version through payload and excluding magic/CRC. The parser accumulates chunks, validates length and CRC, discards bad frames within bounds, and resynchronizes on magic. Never execute a bad frame. Logs also use event frames; unframed raw text must not be mixed into the stream at runtime.

Requests are `{request_id,op,params}`; responses are `{request_id,result,error}` with error=null on success and result=null plus error code/message on failure; events are `{event,payload}`. request_id is a UUID. At most one request is in flight, with a default 3 s timeout. Long operations such as scans immediately return task_id and report through events or status.get. Writes are idempotent by request_id+content hash: duplicates return the original result and the same ID with different content is rejected. Query unknown results rather than blindly rewriting. The device retains the latest 64 write results for the current boot for at least 10 minutes. Sensitive actions must be rechecked after restart.

hello returns protocol, chip/board, boot_id, firmware/configuration/partition versions, a random nonce, and capability list. auth submits HMAC-SHA256(maintenance key, nonce + ':' + boot_id). The nonce is single-use and expires after 30 s. The maintenance key is injected by first local installation and is separate from the device OTA token. Before authentication, only hello and redacted identity are allowed; writes require authentication. Invalid attempts are rate limited, and keys are never written to runtime logs. The session expires on disconnect or after 5 minutes without requests.

The complete op set is hello, auth, status.get, time.set, session.pause/keepalive/resume, config.get/stage/commit, profiles.read/begin/chunk/finish/activate, rs485.probe/read_address/change_address, ota.status/check/retry, reboot, and logs.subscribe. M0 requires only the minimal hello/auth/status/config/time/ota/reboot subset. hello.capabilities explicitly lists available items; never use empty stubs to impersonate implemented RS485 capabilities.

session.pause uses bus_task to pause collection after the current transaction and admit maintenance transactions; networking, health, and safe deadlines continue. The maintenance lease lasts 30 s and renews every 5 s. Expiry restores collection automatically and publishes an event. Without a lease, probing/address changes/profile activation are not allowed. config.stage validates staging only; commit atomically commits a version and retains the old configuration on failure. Show disconnection impact before network-affecting changes.

profiles.read uses `{slot,offset,max_bytes}` with max_bytes≤512 and returns `{slot,offset,data_base64,total_size,sha256}`, where sha256 is the complete profile hash. Bind the profile version before reading; content changes across chunks return a conflict and trigger a reread. Profiles are limited to A/B slots, one file ≤64 KiB, each chunk ≤512 raw bytes transported as Base64, with offset/total/SHA256 validation. finish only creates a validated candidate; activation is a separate switch. Provide no arbitrary path, memory-address, register-write, or code-eval entry points. Verify profile ID and edit version in read responses; late responses must not overwrite newer user input. Display success only after write-back hash verification. Sensor address changes follow Section 5.4: one write followed by read-back and require explicit confirmation.

### 15.3 Maintenance API

Use the `/hw/v1` prefix and X-HW-Token. Inject the token through configuration and never write it to logs.

| API | Purpose |
| --- | --- |
| GET `/status` | Service/workspace/task state; do not enumerate server serial ports |
| GET/PUT `/workspace/file?path=...` | Server workspace files using validated relative paths only |
| GET/POST `/tasks`; GET `/tasks/{id}` | Server tasks for validation, packaging, publication, etc. |
| POST `/tasks/{id}/cancel`; GET `/tasks/{id}/logs?after=...` | Cancel and read bounded redacted incremental logs |
| GET/PUT `/ota/draft` | artifact_type/compatibility target/artifact reference or profile JSON/notes/revision; each save is an immutable snapshot |
| POST `/ota/releases` | revision_id/artifact_type/compatibility target/version/notes; executes the complete release transaction |
| GET `/ota/releases`; POST `/ota/releases/{release_id}/activate` | Release state, device results, activate/rollback; carries activation_id and expected_active_version |

The browser uploads only necessary redacted summaries and never automatically uploads raw serial logs or real configuration/maintenance keys. Server tasks persist queued/running/succeeded/failed/cancelled state. On restart, mark unfinished tasks interrupted and do not blindly redo writes.

### 15.4 CLI Closed Loop

Deliver Node/TypeScript deploy_c3 and deploy_esp8266 tools with --port, --dry-run, and explicit --backup-only. Wrap official tools and do not run host scripts on the C3. Actual writes proceed only after an explicit backup and must not automatically connect loads or change sensor addresses.

For first C3 installation: verify esp32c3 chip/flash size/board/binding → back up complete flash with SHA256 and verify by read-back → build the locked ESP-IDF → verify bootloader/partition table/initial application/otadata build manifest → write the addresses from that build's flasher_args.json and verify → verify USB identity/partitions/configuration/version/safe GPIO → execute M0 OTA acceptance. Use the real addresses produced by the ESP32-C3 build; do not copy classic ESP32 bootloader offsets. Name first-installation and routine application-OTA packages separately.

Migrating an existing device first exports recoverable network/identity/business configuration and retains backups. An old filesystem from a different runtime must not be reused directly; convert it into validated new NVS/profile schemas. Stop writing if identification fails or configuration cannot be preserved. Upgrading an existing ESP-IDF device installs only application partitions by default and preserves NVS/storage. Full erase, partition changes, and filesystem reinitialization are explicit migration operations.

For ESP8266: verify chip/role binding → back up full flash and verify → create separate configuration/build → verify chip again before write → flash and verify → verify startup, network, and off state. Initial updates use local serial installation. M0 application-partition OTA in this document targets the C3 and does not apply ESP32 partition/rollback mechanisms to the ESP8266.

Name backups independently by chip/time/hash. Real content stays only in a controlled local directory. Public templates fill missing fields only and must not overwrite usable network, identity, or device bindings. Build outputs contain app.bin, manifest, hash, and compatibility target; full-flash installation packages additionally contain partition and boot files.

## 16 OTA Design: First Implementation Phase

### 16.1 M0 Minimal Upgradeable System

Deliver the minimal ESP-IDF firmware and release chain first: safe GPIO, NVS, USB identity/authentication/network setup/time synchronization, Wi-Fi, HTTPS certificate validation, version/build/partition state, application A/B download and boot confirmation, and result reporting; plus minimal release registration/activation/file/result APIs and CLI. This phase does not depend on MQTT, sensors, rules, or the complete web UI; OTA publication can be accepted with the CLI. Only after passing O01–O08 in Section 20 may remaining collection, business, and UI work begin. Later features are continuously delivered through this accepted OTA chain.

The baseline flash is at least 4 MiB and actual capacity must be read before first installation. If it is smaller than 4 MiB or the application exceeds slot capacity, revise the layout; never truncate writes. The partition-table offset is 0x8000. Example layout:

| Name | type/subtype | offset | size |
| --- | --- | --- | --- |
| nvs | data/nvs | 0x9000 | 0x6000 |
| otadata | data/ota | 0xF000 | 0x2000 |
| phy_init | data/phy | 0x11000 | 0x1000 |
| ota_0 | app/ota_0 | 0x20000 | 0x180000 |
| ota_1 | app/ota_1 | 0x1A0000 | 0x180000 |
| storage | data/0x83 | 0x320000 | 0xE0000 |

Application starts are 64 KiB aligned. Each of the two slots is 1.5 MiB and storage ends exactly at 4 MiB. Mount LittleFS by the storage label. There is no third factory/rescue application; recovery depends on the previous valid slot and ROM serial download. First local installation writes bootloader, partition table, otadata, and initial application. Later OTA accepts only app.bin for the corresponding target into the inactive application slot; it does not update bootloader, partition table, NVS, keys, or the whole filesystem, and never accepts merged full-flash images. Versions that change layout or break configuration compatibility require a separate migration.

### 16.2 Artifact and Compatibility Contract

artifact_type includes application (M0 delivery) and profile_bundle (delivered after the collection framework). Applications must be built by the locked ESP-IDF and include esp_app_desc version/build information. The publication side validates chip, board, partition layout, file size, and supported configuration schema range. The manifest is UTF-8 JSON. Application example:

```json
{
  "schema_version": 1,
  "release_id": "c3-app-0.1.1",
  "artifact_type": "application",
  "version": "0.1.1",
  "chip": "esp32c3",
  "board_id": "revc-v1",
  "partition_layout": "revc-4m-v1",
  "config_schema_min": 1,
  "config_schema_max": 1,
  "min_bootstrap_version": "0.1.0",
  "files": [{"path": "app.bin", "size": 123456, "sha256": "<SHA256_HEX>", "url": "/device/v1/ota/files/c3-app-0.1.1/app.bin"}]
}
```

The manifest may contain only allowed filenames and same-origin download URLs. Path traversal, external redirects, and mismatched artifacts are not allowed. SHA256_HEX is the 64-character hexadecimal hash of all bytes of the uploaded app.bin; replace the example size with the actual length. Release files are immutable. The same compatibility target + artifact_type + version maps to exactly one content set. release_id is globally unique; version is unique within compatibility target and artifact type. An application version must not overwrite a profile version.

profile_bundle uses profiles.json, profile_schema=1, min_firmware_version, and file lengths/hashes, retaining the same compatibility-target fields. Versions use SemVer comparison rather than lexical string ordering. JSON declares reads and decoding only and is not an executable driver. The top level is profile_schema/version/profiles. Allow at most 32 profiles, 4 reads and 8 fields per profile. Each read contains read_id/function(03 or 04)/start/count(1–32 registers). Fields contain name/read_id/word_index/type(u16 or i16)/byte_order(be)/scale_num/scale_den(nonzero)/offset/unit/valid_min/valid_max/invalid_raw array. Final value is decoded integer × scale_num ÷ scale_den + offset. Total file ≤64 KiB; validate strings, arrays, and numeric ranges. Special handling such as MT private 0x42 is implemented as a compiled C driver, never through arbitrary scripts or register-writing descriptions.

### 16.3 Single Effective Entry Point and Publication Transaction

The hardware service manages drafts and candidate artifacts; **the business-service release registry is the sole effective authority**. M0 may deploy only the minimal OTA service module; later additions to the business service do not change the API or authoritative storage. Different servers transfer over HTTPS rather than relying on manually shared directories.

```mermaid
sequenceDiagram
    participant U as Maintenance user or CLI
    participant HW as Publication side
    participant BE as Authoritative OTA service
    participant G as C3
    U->>HW: Build and publish specified revision/version
    HW->>HW: Validate artifact/compatibility/path/hash
    HW->>BE: Service token submits manifest and files
    BE->>BE: Stage, revalidate, atomically register staged
    HW->>BE: activation_id and expected_active_version
    BE->>BE: Transactionally switch active_version for target/type
    BE-->>HW: Authoritative activation result
    HW-->>U: Explicit publication result
    G->>BE: Device token fetches manifest and app.bin
    G->>G: Validate, write inactive slot, switch, confirm boot
    G->>BE: applied/failed/rolled_back
```

`POST /internal/v1/ota/releases` accepts multipart manifest and files. `POST /internal/v1/ota/releases/{release_id}/activate` activates and is available only to the dedicated OTA service credential through X-Service-Token. The same release_id and hash are idempotent; different content returns 409. Failed imports are not activated. Artifacts cannot be overwritten, and rollback is also an activation transaction.

Activation carries activation_id (UUID), expected_active_version (null for first activation), compatibility_target, and artifact_type. compatibility_target is a structured chip/board_id/partition_layout tuple. Each tuple+type has one unique active pointer. In one database transaction, the business service compares the current version, switches the pointer, and writes ota_activations. The same activation_id/content returns the original result. Reusing an ID for different content or a concurrent version mismatch returns 409. `GET /internal/v1/ota/activations/{activation_id}` queries the original result. `GET /internal/v1/ota/active?chip=...&board_id=...&partition_layout=...&artifact_type=...` queries the authoritative version.

A network timeout may occur after transaction commit. The publication side must mark unknown/reconciling and query or perform bounded same-ID retry. It must not assert that the old version is still active or blindly activate with a new ID. Show effective only after authoritative confirmation. An explicitly uncommitted failure means the old version remains. Display “upload succeeded”, “activation succeeded”, and “device applied” separately. Audit every publication/activation. Devices cannot upload or activate releases themselves.

### 16.4 Application-Partition Download, Boot Confirmation, and Rollback

The device uses independent X-Device-Token authentication and may read only its registered compatibility target: `GET /device/v1/ota/manifest?device_id=...&artifact_type=application&current=...&chip=esp32c3&board_id=...&partition_layout=...`, the file URLs in the manifest, and `POST /device/v1/ota/reports`. Return 204 when no update exists; explicitly reject incompatible targets. OTA_BASE_URL is fixed HTTPS and port and must not use the MQTT TCP port. Check every 5 s by default, configurable 1–60 s. USB ota.check checks immediately; later MQTT ota_check reuses the same logic. Checks may reuse connections and add jitter but must not stack concurrent downloads.

Enable CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE. Before download, check target, firmware/config schema, free heap, pending application state, and inactive-slot size. Stream HTTPS with esp_http_client and write the inactive application partition using esp_ota_begin/write/end. Call esp_ota_set_boot_partition and restart only after full length, complete-file SHA256, chip/descriptor information, and SDK image validation all pass. The application-image digest from esp_partition_get_sha256() is not the hash of arbitrary uploaded file bytes and the two must not be confused. Bad length/hash/compatibility keeps the old boot slot and reports failure.

For M0 interruption, download from the beginning; cross-power-loss resume is not promised. Do not modify the active slot, configuration, or profiles during download/write. Later collection stages enter an explicit OTA maintenance window: safely pause collection and report maintenance state while network/command safe deadlines continue; resume after restart. Record gaps during the window truthfully and do not count them as normal real-time performance.

Before switching boot slots, atomically store attempt_id, target release/hash, old/new slots, and stage logs in NVS. After restart, identify confirmation or rollback using esp_ota_get_state_partition() and the current running slot, not by inferring from network state.

Early M0 enables a watchdog covering startup/self-test. A hang or self-test over 30 s triggers reset so the bootloader can roll back. While a new application is ESP_OTA_IMG_PENDING_VERIFY, check the local boot chain, NVS readability, critical tasks, partitions, heap, and watchdog state within 30 s, then call esp_ota_mark_app_valid_cancel_rollback(). For critical local failures call esp_ota_mark_app_invalid_rollback_and_reboot(). A reset before confirmation returns to the previous valid application through the bootloader. Confirmation must not depend on AP, MQTT Broker, or sensor availability, or external failures will falsely roll back healthy firmware. With no previous valid slot after first installation, use ROM serial recovery and do not claim complete rollback capability.

Separate local confirmation from remote result reporting. Save pending results and retry after connectivity. Every installation has attempt_id. Reports contain device_id/release_id/artifact_type/version/status(code/detail), running/target slot, old_version, boot_id, time or null, with status downloading/pending_verify/applied/failed/rolled_back. Determine final result from NVS stage and partition state. If undetermined, query diagnostics and do not falsely report success. Append idempotently by attempt_id+status and never let late progress overwrite a terminal state. A restored old slot identifies the previous unconfirmed attempt and reports rolled_back. Persistently block automatic repeat upgrades for the same failed release_id+hash. Only explicit ota.retry or activation of a new-hash version removes the block, preventing download/restart loops.

Configuration upgrades must be readable by the previous valid firmware. A new schema first uses dual-read/dual-write compatibility, confirmation, and retained old copies. Do not perform irreversible migration while the application is pending verification. Application rollback does not write back old passwords, erase NVS, or restore the entire old filesystem.

At every startup, validate active JSON profiles against the running firmware version and supported profile_schema; do the same after application rollback. If incompatible, select a retained compatible A/B profile. If none is compatible, use the baseline profile compiled into that firmware and report DEGRADED_PROFILE. Each application version must deliver the built-in profile. Change only the profile active pointer/version and do not restore the entire old NVS. Endpoints missing or unconfirmed in a degraded profile remain unknown and must not use a new protocol by mistake. After recovery, maintenance personnel select a compatible profile.

### 16.5 Subsequent JSON Profile Updates

Enable profile_bundle only after M0 is complete and the C collection framework is ready. Reuse publish/activate/download/report interfaces and manage a separate active pointer. After download validation, write the inactive profile slot, pause collection, parse/statically validate, self-test with synthetic register vectors, atomically switch the NVS profile pointer, and then resume collection. Failure keeps the old profile and reports; power loss recovers from the commit pointer. Do not determine parse failure merely because a real sensor is temporarily offline, and do not repeatedly restart for profile failure. Version compiled drivers and declarative profiles separately; do not treat profile updates as application OTA.

## 17 Configuration and Security

### 17.1 Configuration Objects

| Object | Required configuration |
| --- | --- |
| C3 | Validate according to enabled capabilities: base identity gateway_id/chip_binding/board_id/partition_layout, NVS config_schema/version, and independent USB maintenance key. When connected OTA is enabled: wifi, network, ntp or maintenance time provisioning, and ota(base_url/device_token/trust_ca/check_interval_ms). When MQTT/collection is enabled: mqtt(host/port/tls/username/password/root), active_ports/endpoints, sample/cache/heartbeat |
| ESP8266 | actuator_id/role/chip_binding; wifi/network/mqtt; output(pin/active_level/safe_state); auto disabled by default; ntp |
| Business service | listen/public_url/db_path; mqtt and secret_ref; ROOT; retention/session; OTA paths; service-token reference |
| Hardware service | listen/public_url/workspace; maintenance token; internal_url and OTA service-token reference |
| Loopback proxy | upstream_url; listen=127.0.0.1; port=8399; optional token file |

DHCP and static configuration are mutually exclusive. Validate IPv4 literals, contiguous masks, gateway in the same subnet, and unique node addresses. Stage configuration, validate it, atomically commit it, and increment the version; retain the old copy on failure. C3 uses NVS A/B blobs with a commit pointer; file-based configuration uses temporary files and atomic rename. Complete public templates use placeholders only and fill only missing files. Unconfigured state is explicitly not ready; do not connect to example servers.

### 17.2 Accounts and Authentication

An initialization command creates the first administrator. A one-time password must be changed at first login; there is no fixed public default password. Hash passwords with salted scrypt or Argon2id. Random opaque session tokens are stored only as hashes, last 24 hours, can be revoked, and expire immediately when an account is disabled.

Permissions are read/control/configure; admin covers the entire project. Operators access only explicitly authorized devices in the same customer or devices they registered themselves. Shared sensors are read-only by default. A rule's source requires read and its action target requires control; enforce this both when saving and executing. A deletion tombstone must not be revived by automatic discovery.

Maintenance tokens, device tokens, sessions, Broker credentials, and service tokens are not interchangeable. Web pages never receive Broker passwords/device tokens. Use CORS/Origin allowlists. Validate workspace and OTA path/symlink boundaries and redact log fields. TLS is mandatory across untrusted networks; devices validate certificates or use a pinned trusted CA. Skipping validation cannot be treated as a production security setting.

## 18 Deployment and Delivery Structure

The web host serves the frontend and the console host runs the backend. EMQX and the OTA service may be deployed independently or coexist with the console host following the laboratory topology; this document records no real addresses, credentials, topics, or device registrations.

| Component | Deployment location | Responsibility |
| --- | --- | --- |
| Static frontend | nginx on the web host | Serves `apps/monitor-web/dist` and reverse-proxies `/api/` to the backend |
| Control backend | `revc-console.service` on the console host | Login, device API, rules, operation records, and the OTA web proxy |
| OTA service | Restricted backend or a separate service | Artifact publication, active pointer, activation records, and device reports, backed by SQLite or PostgreSQL |
| EMQX | MQTT host | Authentication, exact-topic authorization, and device message forwarding. See [EMQX MQTT deployment](deployment-guide.en.md#emqx-mqtt-deployment) for listeners. |
| Operator computer | Browser, USB tools, and CLI | Uses only authorized entry points and never handles service tokens directly |

systemd manages automatic restart and startup; nginx must forward `Host`, `X-Forwarded-For`, and `X-Forwarded-Proto`. The frontend serves build artifacts only and must not contain `.dev`, tokens, private keys, databases, or raw logs.

```text
apps/monitor-web/       Monitoring web UI, control API, and OTA proxy
apps/monitor-server/    OTA API, device API, SQLite/PostgreSQL, and optional MQTT ingestion
packages/contracts/     MQTT/HTTP types, validators, and error codes
firmware/c3/            ESP-IDF C/C++, CMake, partitions, NVS, collection, and application OTA
firmware/esp8266-relay/ Single-board, single-topic relay firmware
tools/ota-cli/          Artifact packing, publication, activation, and status queries
tools/modbus-simulator/ Modbus RTU simulation and cross-validation vectors
deploy/                 Web host, reverse proxy, and inference deployment files
```

Actual deployment also includes restricted runtime directories:

```text
/opt/revc-web/dist/
/opt/revc-console/apps/monitor-web/
/opt/revc-console/tools/
/opt/revc-console/.dev/
/opt/revc-console/venv/
/opt/revc-console/console.env
```

The delivery workflow must provide commands for preparation, build, tests, deployment, upgrade, backup, recovery, and rollback, and must distinguish software validation, read-only online validation, and real-device validation. C3 builds use `idf.py set-target esp32c3` and `idf.py build`; the publication tool outputs application OTA packages, and installation tools must not automatically operate a real serial port or control loads without confirmation.

## 19 Exception and Recovery Matrix

| Failure | Behavior |
| --- | --- |
| Single-sensor CRC/timeout | Count/back off only that endpoint; mark old values stale and continue others |
| Unknown model or multiplier | Unknown; exclude from automatic control |
| Wi-Fi/Broker disconnected | Reconnect with bounded cache; actuators use off/manual after 15 s |
| Duplicate/replayed data | Deduplicate; latest does not move backward; do not repeat control |
| Retained old state | Last known only; wait for new evidence; old-boot Last Will does not overwrite new boot |
| Unsynchronized time/time jump | Use receive time plus flag; enabling and rules require trusted time |
| ACK lost | Default 3 s then unknown and query; PUBACK is not success |
| Backend restart | Resubscribe and resume persistent tasks; do not execute expired actions |
| Database/disk failure | Visible failure; do not acknowledge persistence; restrict nonessential file tasks |
| Browser closed | Backend collection/rules continue; maintenance serial is released |
| OTA bad hash/download failure | Keep old boot slot and report failure; redownload when cross-interruption resume is not promised |
| New application self-test failure/reset before confirmation | Return to previous valid application, preserve configuration, and block automatic repeat installation of bad version |
| AP/Broker/sensor offline when new application starts | Confirm locally without external dependencies and report later; do not falsely roll back |
| Profile parse/self-test failure | Retain old JSON profile; do not restart indefinitely |
| Real-time queue/bus overload | Prioritize health/control, cache telemetry boundedly, and explicitly count/degrade/rate-limit |
| Configuration corruption | Use valid copy or safe mode; outputs off; templates never overwrite passwords |

## 20 Acceptance and Development Order

### 20.1 Acceptance Cases

The following are standards for the system to be implemented, not results already passed. Record simulation, software, online, physical, and load evidence separately.

| ID | Operation | Required result | Requirement |
| --- | --- | --- | --- |
| A01 | Section 5 vectors and synthetic responses | CRC matches; bad frames produce no valid values | F01/F02 |
| A02 | Same address with different values on J9/J11 | Identity, cache, history, and rules are not crossed | F02 |
| A03 | Connect five endpoints at target periods | Correct fields/units/multipliers; one failure does not stop all | F01/F04 |
| A04 | Close all web pages for 30 minutes | Storage and rule events continue | F05/F06 |
| A05 | Same message 3 times and an old replay | One record, latest does not move backward, no duplicate control | F05/F12 |
| A06 | Three actuators and duplicate command_id | Only target changes; duplicate returns original ACK | F03 |
| A07 | Expired/wrong-target/old-boot/old-version/no-clock enable | Explicit rejection; output remains off | F03/F12 |
| A08 | server_auto backend stop or network loss >15 s | off/manual with lease or loss reason | F06/F12 |
| A09 | Opposite rules, same target and priority | Block all and alert | F06 |
| A10 | Another user's device/history/control/reports | Server 403, push leaks no data, audit exists | F07 |
| A11 | Sensor disconnect and recovery | Layered state, retained history, hold time recalculated | F04/F12 |
| A12 | USB RPC bad CRC/late response/duplicate write/chunk interruption | Bad frame not executed, input not overwritten, idempotent, profile hash consistent | F09 |
| A13 | Cancel/abnormal disconnect/page change/port occupied | Release resources or explicitly show occupancy; no lock leak | F09 |
| A14 | CLI dry-run/backup-only/wrong chip/wrong role | No device write, complete backup, wrong binding rejected | F10 |
| A15 | Dual-service application OTA, lost activation response, concurrent activation | One effective release per target/type, CAS/idempotent query convergence, upload/activate/apply separated | F11 |
| A16 | Application self-test failure, JSON profile parse failure, application rollback after new profile activation | Return to old valid application slot; parse failure keeps old pointer; rollback selects compatible/built-in profile and reports degraded; configuration retained; no upgrade loop | F11 |
| A17 | Actuator power-on/reset/source expiration | off/manual; automatic mode does not silently resume | F10/F14 |
| A18 | Restore database backup into empty environment | Accounts/devices/history/rules/audits/versions consistent | F05/F07/F11 |
| A19 | Baseline scale on normal network for 30 minutes; measure each endpoint's period and P95 | Section 2 latency and admission periods met; no persistent memory/queue growth; statistics separated by clock trust | F01–F06/F19 |
| A20 | Verify real lamps/fan board by board | Physical action matches with independent load evidence | F03/F10 |
| A21 | P1 dashboards/topology/reports/notifications/quiet periods | Permissions correct, archives retrievable, retries bounded | F15–F18 |
| A22 | Repeated identical reads, actuator changes, slow endpoints, congestion, recovery | Queue every read/change immediately, 500 ms heartbeat; isolate faults, expose actual period, prioritize real time over replay, no unbounded backlog | F19/F12 |

### 20.2 OTA-First Gate (O01–O08)

M1 may begin only after all items below are complete with software and applicable physical evidence. Simulation may be developed before real hardware is connected, but M0 physical acceptance cannot be declared.

| ID | Independent OTA acceptance |
| --- | --- |
| O01 | Build minimal A with locked ESP-IDF; verify actual flash capacity; after first serial installation, read USB identity/version/partitions/NVS and verify safe GPIO |
| O02 | Without Broker or sensors, configure Wi-Fi/trusted time through USB authentication, validate HTTPS certificate and device token, and make minimal release/file/result APIs available |
| O03 | Publish and activate B; A downloads to inactive slot, restarts into B, confirms locally and reports applied; A remains the recoverable previous valid version |
| O04 | Force B local self-test failure or reset before confirmation; automatically return to A, report rolled_back, and lose no network/identity/NVS/storage configuration |
| O05 | Reject wrong hash/length/chip/board/layout/schema, oversized slot, and wrong token; active slot and configuration remain intact |
| O06 | Continue running old version after interrupted download/write or power loss; converge lost activation response by activation_id query without falsely reporting unapplied or device success |
| O07 | Confirm new version when local self-test passes even if AP is unavailable, then report after network recovery; do not use Broker/sensor offline as rollback reason |
| O08 | Never automatically reinstall a bad release+hash; do not mix full-flash and OTA packages; ROM serial recovery and backup-configuration restoration are executable |

### 20.3 Milestones

| Phase | Delivery and gate to the next phase |
| --- | --- |
| M0: OTA first | Minimal ESP-IDF firmware, partition/NVS/USB/network, minimal OTA service and publication CLI; enter later features only after O01–O08 |
| M1: Protocol and fast collection | Freeze identity/message/API; C drivers, JSON profiles, Modbus simulator; single-UART fast scheduling, immediate reporting per read, bounded queues; cover A01/A02/A03/A05/A07/A22 |
| M2: Backend and actuator loop | Persistent ingestion, authentication, application ACKs, three ESP8266 devices, basic rules; cover A04/A06/A08/A09/A10/A11/A17 and continue delivering new C3 features through OTA |
| M3: Rules and monitoring UI | Complete rules/alarms/authorized dashboard/history; verify immediate push/rendering, raw/statistical tiers, and service independence from open pages |
| M4: Complete maintenance integration | Browser USB RPC, profile maintenance/probing/controlled address changes, dual-service publication side connected to the existing authoritative OTA API; cover A12–A16/A18; never create a second activation entry point |
| M5: Complete and performance acceptance | A19/A20/A21/A22 and full regression; measure the shortest sustainable period, fault degradation, P1, and actual load; record evidence and remaining conditions item by item |

OTA is the M0 delivery target and the channel for later iterations; it is no longer deferred until after the UI. Simulation does not replace sensors, chip flashing, power-loss rollback, or load testing. This design task itself triggers no hardware operation.

## 21 Frozen Parameters and Definition of Done

Software development can begin directly from this document. Before connecting hardware, confirm the C3 chip/at least 4 MiB flash and exposed USB, ESP-IDF patch/component locks, partition layout, complete CO₂ model/registers/range/calibration, complete soil model and negative-temperature encoding, active GPIO/contact form of all three boards, power, Wi-Fi/Broker/NTP, and address plan. Supply these values through templates without changing identity, message, or permission contracts.

Completion criteria: a new repository can perform locked installation/build; the backend runs continuously independently of web pages; all five endpoints and three actuators form a closed loop; the two web interfaces have clear responsibilities; commands have application ACKs and idempotency; O01–O08 are passed and OTA works end-to-end across services; every device reports immediately at its sustainable fastest period and Section 2 real-time metrics have measured records; configuration and data can be backed up/restored; A01–A22 each have records; P0 has no unexplained gaps and undelivered P1 work has an explicit next milestone.

Do not substitute “this is how the original project worked”, old source code, or external documents for contracts missing here. If a conflict is found, update this file with the decision and affected interfaces/acceptance items so this Markdown remains independent, complete, and directly usable by another developer to rebuild the system.
