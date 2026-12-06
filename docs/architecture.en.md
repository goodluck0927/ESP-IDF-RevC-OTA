# System Architecture

[简体中文](architecture.md) · [Documentation index](README.en.md) · [Detailed design](project-design.en.md)

This page describes the implementation reviewed on December 3, 2026 against local `main` at `2785470` and the security changes in the working tree. Use the operations records for deployed locations, versions, and field acceptance.

## System topology

```mermaid
flowchart LR
    User[Browser] -->|HTTPS| Web[Nginx / Vue]
    Web -->|/api/| Console[Flask console]
    CLI[revc-ota CLI] -->|HTTPS| OTA[Fastify OTA]
    Sensor[RS485 / Modbus RTU] --> C3[ESP32-C3]
    C3 -->|MQTT 5 TLS| Broker[EMQX]
    C3 <-->|HTTPS OTA| OTA
    Relay[ESP8266 / relay] <-->|Isolated MQTT| Broker
    Broker <-->|Telemetry and relay control| Console
    Broker -.->|Optional MQTT 5 ingress| OTA
    Console -->|HTTPS / internal API| OTA
    Camera[Camera] -->|RTSP| Console
    Console -.->|mTLS| YOLO[YOLO Gateway]
```

Solid links show runtime connections when their components are configured. Dashed links show optional inference and Fastify telemetry ingestion. A development demo can run Vue and Flask with synthetic data.

- Nginx serves Vue. The browser uses same-origin `/api/` with Flask sessions and authorization. On an HTTPS upstream, the web host validates the monitoring host certificate independently. See the deployment guide for configuration and legacy deployment constraints. [Deployment guide](deployment-guide.en.md)
- C3 uses MQTT 5 over TLS. The current ESP8266 relay firmware uses plaintext MQTT on an isolated listener with exact topic ACLs. The optional static status page probes only the OTA service at `/healthz`. [C3](../firmware/c3/README.en.md) · [Relay](../firmware/esp8266-relay/README.en.md) · [Status page](../deploy/hosts/frontend/README.en.md)
- Flask opens camera streams and serves live video. For visual checks, Flask sends selected frames to YOLO. The live stream, inference service, and device report each have independent status. [YOLO setup](deployment-guide.en.md#yolo-lamp-detection)

## Telemetry and storage

```mermaid
flowchart TD
    Sample[C3 Modbus reading] --> Broker[EMQX]
    Broker --> Console[Flask runtime.py]
    Console --> Window[Live state and in-memory chart window]
    Window --> Browser[Vue]
    Console -.-> Queue[Optional bounded write queue]
    Queue --> PG[(PostgreSQL sensor_history)]
    Broker -.-> Ingress[Fastify telemetry ingress]
    Ingress --> Store[(SQLite / PostgreSQL)]
```

| State or data | Owner and recovery boundary |
| --- | --- |
| Live readings, charts, and rule input | Flask holds a rolling window in memory. New samples rebuild the chart after a restart. |
| Accounts, rules, sites, and camera settings | Flask persists these in `CONSOLE_STATE_DIR`. Back them up with the console state. Sessions and TOTP replay protection are process-local. |
| Console history | Optional PostgreSQL table `sensor_history`. Writes are asynchronous and deduplicated by message hash. An outage can fill the queue. Check for sample gaps after recovery. |
| OTA releases, active pointers, reports, and gateway telemetry | Fastify stores these in configured SQLite or PostgreSQL. Back up this database and `artifact_dir` at the same freeze point. |
| Firmware binaries | `artifact_dir` holds binaries in per-release directories. Verify file size and SHA-256 against the manifests after recovery. |

See the [OTA database](../apps/monitor-server/src/db.ts) and [console storage and runtime](../apps/monitor-web/runtime.py) for definitions. See [operations and acceptance](operations.en.md) and the [PostgreSQL section](deployment-guide.en.md#postgresql) for backup, recovery, and staged reopening.

## Relay control

```mermaid
sequenceDiagram
    participant B as Browser or rule worker
    participant W as Flask
    participant M as EMQX
    participant R as ESP8266
    B->>W: Request relay action
    W->>W: Check scope, control mode and session
    W->>M: command_id, session, seq, on/off
    M->>R: Exact device channel
    R->>R: Validate then update GPIO
    R-->>M: status + reply_to
    M-->>W: Device report
    W-->>B: Confirmed status or timeout/unknown
```

The global Automation Control switch selects the source of relay actions. Confirm a result with a device report from the same session that references the command. After a timeout or disconnect, obtain fresh status before deciding whether to issue a new action. Field acceptance also requires checking the physical output. [User guide](project-user-guide.en.md) · [Relay protocol and acceptance](../firmware/esp8266-relay/README.en.md)

## C3 OTA

```mermaid
sequenceDiagram
    participant P as Console or release CLI
    participant O as OTA authority
    participant D as ESP32-C3
    P->>O: Publish manifest and app image
    O-->>P: release_id
    P->>O: Activate with CAS
    D->>O: Poll manifest over HTTPS
    D->>O: Download matched app artifact
    D->>D: Verify, reboot, run self-check
    D-->>O: applied / failed / rolled_back
    P->>O: Read reports for the target release
    Note over P,D: Complete only with applied and fresh valid telemetry
```

Publishing saves a candidate. Activation changes the active pointer for a compatibility target, with CAS checking the expected pointer. An OTA connection requires network access, trusted time, and a configured CA. Plan recovery around both the server pointer and the application currently running on each device. [OTA manual](ota-upgrade-manual.en.md) · [OTA service](../apps/monitor-server/README.en.md)

## Source map

| Concern | Entry points |
| --- | --- |
| Console, access, rules, collection, and history | [Vue entry](../apps/monitor-web/src/main.js) · [Flask](../apps/monitor-web/server.py) · [Runtime](../apps/monitor-web/runtime.py) · [Automation control](../apps/monitor-web/automation_control.py) |
| OTA, gateway MQTT, and artifacts | [Fastify](../apps/monitor-server/src/app.ts) · [Device API](../apps/monitor-server/src/device-api.ts) · [Artifacts](../apps/monitor-server/src/artifacts.ts) · [MQTT runtime](../apps/monitor-server/src/gateway-mqtt-runtime.ts) |
| Protocols and publishing | [Shared contracts](../packages/contracts/README.en.md) · [OTA CLI](../tools/ota-cli/README.en.md) |
| Acquisition and relay firmware | [C3 boot](../firmware/c3/main/main.c) · [C3 OTA](../firmware/c3/main/ota_worker.c) · [ESP8266 control](../firmware/esp8266-relay/src/main.cpp) |
| Host deployment and simulation | [Web Nginx template](../deploy/hosts/frontend/nginx-revc-web.conf) · [Monitoring host template](../deploy/hosts/monitor/nginx-revc-console.conf) · [YOLO gateway](../deploy/hosts/vision_yolo_gateway.py) · [Modbus simulator](../tools/modbus-simulator/README.en.md) |
