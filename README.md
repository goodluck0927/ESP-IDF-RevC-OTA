# ESP-IDF-RevC-OTA

[English](README.en.md)

RevC ESP32-C3 智慧农业监控与控制系统，包含 C3 固件、MQTT/RS485 遥测、监控网页、OTA 后端、发布 CLI 和虚拟机部署工具。当前网页前端与后端分别部署在两台 Ubuntu 虚拟机中，OTA 网页支持预检、发布、激活、状态查询、灰度和回滚。

## 核心文档

| 文档 | 用途 |
| --- | --- |
| [项目总体总结](docs/项目总体总结.md) | 项目能力、架构、里程碑、验收状态、风险与后续方向 |
| [项目使用说明书](docs/项目使用说明书.md) | 登录、设备监控、继电器、历史数据、规则链和 OTA 网页操作 |
| [部署说明书](docs/部署说明书.md) | 两台 Ubuntu VM 的前端、后端、OTA 服务、备份、升级和回滚 |
| [项目设计文档](docs/项目设计文档.md) | 系统架构、模块边界、数据流、协议、OTA 和安全设计 |
| [OTA 升级操作手册](docs/OTA升级操作手册.md) | 如何通过网页和命令行完成 C3 设备的 OTA 升级、排查与回滚 |
| [版本升级记录](docs/版本升级记录.md) | 每次版本升级的登记、历史记录与当前活跃版本 |

## 模块文档

| 模块 | 文档 |
| --- | --- |
| 监控网页 | [中文](apps/monitor-web/README.md) · [English](apps/monitor-web/README.en.md) |
| 监控与 OTA 后端 | [中文](apps/monitor-server/README.md) · [English](apps/monitor-server/README.en.md) |
| 共享契约 | [中文](packages/contracts/README.md) · [English](packages/contracts/README.en.md) |
| OTA 发布 CLI | [中文](tools/ota-cli/README.md) · [English](tools/ota-cli/README.en.md) |
| Modbus 模拟器 | [中文](tools/modbus-simulator/README.md) · [English](tools/modbus-simulator/README.en.md) |
| C3 固件 | [中文](firmware/c3/README.md) · [English](firmware/c3/README.en.md) |
| ESP8266 继电器固件 | [中文](firmware/esp8266-relay/README.md) · [English](firmware/esp8266-relay/README.en.md) |
| ESP8266 旧版固件 | [中文](firmware/esp8266-legacy/README.md) · [English](firmware/esp8266-legacy/README.en.md) |
| VM 前端部署组件 | [中文](deploy/vm/frontend/README.md) · [English](deploy/vm/frontend/README.en.md) |

## 功能概览

- C3 端采集 RS485 传感器并通过 MQTT 5 上报状态与遥测。
- 监控网页展示设备状态、历史曲线、继电器控制、操作记录和规则链。
- OTA 网页在浏览器内预检 `app.bin` 与 manifest，并通过服务端代理发布和激活。
- OTA 后端保存候选镜像、维护 active 指针、接收设备报告并提供查询接口。
- `revc-ota` 提供打包、发布、激活和状态查询命令。
- 前端 VM 使用 nginx 托管网页并反向代理 `/api/`；后端 VM 运行 `revc-console` 与 OTA 服务。

## 开发入口

使用 Node.js `>=22.20.0`。SQLite 原生扩展必须与当前 Node.js 主版本匹配。

```sh
npm ci
npm run typecheck
npm run build
npm test
```

本地启动和两台虚拟机部署的完整步骤分别见[项目使用说明书](docs/项目使用说明书.md)和[部署说明书](docs/部署说明书.md)。

## 安全边界

- 不把密码、token、私钥、真实地址、设备标识、完整固件或原始日志写入仓库和文档。
- 浏览器不读取或保存 service token；写操作要求登录、同源 Origin 和 CSRF。
- 发布只保存候选版本，激活只移动 active 指针；设备实际上报 `applied` 后才算升级完成。
- App OTA 必须匹配芯片、板型和分区布局，不使用 merged 整片镜像。
