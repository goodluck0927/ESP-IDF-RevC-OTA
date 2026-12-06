# 系统架构

[English](architecture.en.md) · [文档索引](README.md) · [详细设计](项目设计文档.md)

本页描述仓库在 2026-12-03 核对到的实现。代码基线为本地 `main` 的 `2785470`，包含当时工作树中尚未提交的安全整改。部署位置、版本和生产验收以运维记录为准。

## 系统拓扑

```mermaid
flowchart LR
    User[浏览器] -->|HTTPS| Web[Nginx / Vue]
    Web -->|/api/| Console[Flask 控制台]
    CLI[revc-ota CLI] -->|HTTPS| OTA[Fastify OTA]
    Sensor[RS485 / Modbus RTU] --> C3[ESP32-C3]
    C3 -->|MQTT 5 TLS| Broker[EMQX]
    C3 <-->|HTTPS OTA| OTA
    Relay[ESP8266 / 继电器] <-->|隔离的明文 MQTT| Broker
    Broker <-->|遥测与继电器控制| Console
    Broker -.->|可选 MQTT 5 入库| OTA
    Console -->|HTTPS / internal API| OTA
    Camera[摄像头] -->|RTSP| Console
    Console -.->|mTLS| YOLO[YOLO 网关]
```

实线表示配置对应模块后建立的运行链路。虚线表示可选的推理和 Fastify 遥测入库。开发演示可以只启动网页和 Flask，使用合成数据。

- Vue 在网页主机由 Nginx 提供。浏览器通过同源 `/api/` 使用 Flask 的会话和权限控制。网页主机使用 HTTPS 上游时独立校验监控主机证书。配置和既有环境兼容边界见部署说明。 [部署说明书](部署说明书.md)
- C3 使用 MQTT 5 TLS。当前 ESP8266 继电器固件使用明文 MQTT，需要站点隔离监听器与精确主题 ACL。可选的轻量状态页只探测 OTA 服务的 `/healthz`。 [C3](../firmware/c3/README.md) · [继电器](../firmware/esp8266-relay/README.md) · [状态页](../deploy/hosts/frontend/README.md)
- Flask 读取摄像头码流并提供直播。启用视觉核对时，Flask 将选定画面交给 YOLO 服务。直播、推理和继电器设备回报各有独立状态。 [YOLO 部署](部署说明书.md#yolo-灯泡识别)

## 遥测与数据存储

```mermaid
flowchart TD
    Sample[C3 Modbus 读数] --> Broker[EMQX]
    Broker --> Console[Flask runtime.py]
    Console --> Window[实时状态与内存曲线窗口]
    Window --> Browser[Vue]
    Console -.-> Queue[可选有界写队列]
    Queue --> PG[(PostgreSQL sensor_history)]
    Broker -.-> Ingress[Fastify telemetry ingress]
    Ingress --> Store[(SQLite / PostgreSQL)]
```

| 状态或数据 | 归属与恢复边界 |
| --- | --- |
| 网页实时读数、曲线和规则输入 | Flask 内存保存滚动样本。服务重启后曲线由新采样重新形成。 |
| 账号、规则、站点和摄像头配置 | Flask 的 `CONSOLE_STATE_DIR`。备份恢复按控制台范围处理。会话和 TOTP 防重放状态在进程内。 |
| 控制台历史库 | 可选 PostgreSQL `sensor_history`。异步写入并按消息哈希去重。中断期间队列可能溢出，恢复后核对样本缺口。 |
| OTA 发布、active、报告和网关遥测 | Fastify 管理。按实际配置使用 SQLite 或 PostgreSQL。OTA 数据库与 `artifact_dir` 在同一冻结点备份。 |
| 固件镜像 | `artifact_dir` 按发布目录保存。恢复后按 manifest 检查大小及 SHA-256。 |

数据定义见 [OTA 数据库](../apps/monitor-server/src/db.ts) 和 [控制台存储与运行时](../apps/monitor-web/runtime.py)。备份、恢复和分阶段放行见 [运维验收](operations.md) 和 [部署说明书的 PostgreSQL 章节](部署说明书.md#postgresql)。

## 继电器控制

```mermaid
sequenceDiagram
    participant B as 浏览器或规则执行器
    participant W as Flask
    participant M as EMQX
    participant R as ESP8266
    B->>W: 请求继电器动作
    W->>W: 检查权限范围、控制模式和会话
    W->>M: command_id, session, seq, on/off
    M->>R: 精确设备通道
    R->>R: 校验并操作 GPIO
    R-->>M: status + reply_to
    M-->>W: 设备回报
    W-->>B: 已确认状态或超时／未知
```

全局「自动化控制」为继电器动作选择来源。执行后以同一会话且关联原命令的设备回报核对结果。超时或断线后先拿到新鲜状态，再决定是否需要发出新动作。带载验收需另看物理输出。 [用户手册](项目使用说明书.md) · [继电器协议和验收](../firmware/esp8266-relay/README.md)

## C3 OTA

```mermaid
sequenceDiagram
    participant P as 控制台或发布 CLI
    participant O as OTA 权威服务
    participant D as ESP32-C3
    P->>O: 发布 manifest 与应用镜像
    O-->>P: release_id
    P->>O: CAS 激活
    D->>O: HTTPS 轮询 manifest
    D->>O: 下载匹配的应用制品
    D->>D: 校验、重启、自检
    D-->>O: applied / failed / rolled_back
    P->>O: 查目标发布的设备回报
    Note over P,D: 验收还需收到新鲜有效的遥测
```

发布保存候选版本。激活按兼容目标移动 active 指针，CAS 检查预期指针。设备满足网络、可信时间与 CA 条件后才能建立 OTA 通道。回退方案要同时考虑服务端指针和设备当前运行版本。 [OTA 升级操作手册](OTA升级操作手册.md) · [OTA 服务](../apps/monitor-server/README.md)

## 源码地图

| 关注点 | 入口 |
| --- | --- |
| 网页、权限、规则、采集与历史 | [Vue 入口](../apps/monitor-web/src/main.js) · [Flask](../apps/monitor-web/server.py) · [运行时](../apps/monitor-web/runtime.py) · [自动化控制](../apps/monitor-web/automation_control.py) |
| OTA 服务、网关 MQTT 和制品 | [Fastify](../apps/monitor-server/src/app.ts) · [设备 API](../apps/monitor-server/src/device-api.ts) · [制品](../apps/monitor-server/src/artifacts.ts) · [MQTT 运行时](../apps/monitor-server/src/gateway-mqtt-runtime.ts) |
| 协议与发布 | [共享契约](../packages/contracts/README.md) · [OTA CLI](../tools/ota-cli/README.md) |
| 采集和继电器固件 | [C3 启动](../firmware/c3/main/main.c) · [C3 OTA](../firmware/c3/main/ota_worker.c) · [ESP8266 控制](../firmware/esp8266-relay/src/main.cpp) |
| 主机部署与仿真 | [Nginx 网页模板](../deploy/hosts/frontend/nginx-revc-web.conf) · [监控主机模板](../deploy/hosts/monitor/nginx-revc-console.conf) · [YOLO 网关](../deploy/hosts/vision_yolo_gateway.py) · [Modbus 模拟器](../tools/modbus-simulator/README.md) |
