# ESP-IDF-RevC-OTA

[English](README.en.md) · [网页更新记录](docs/网页端版本升级记录.md)

RevC ESP32-C3 智慧农业监控与控制系统，包含 C3 固件、MQTT/RS485 遥测、监控网页、OTA 后端、发布 CLI 和服务部署工具。当前网页前端与后端分别部署在 Ubuntu 网页主机与监控服务主机上，OTA 网页支持预检、存储发布、按兼容目标激活，以及查询记录和设备回报。

## 从这里开始

| 你想做什么 | 阅读 |
| --- | --- |
| 第一次登录、查看读数、开关设备或配置规则 | [项目使用说明书](docs/项目使用说明书.md) |
| 在自己电脑上试用，或者部署、更新网页和监控服务 | [部署说明书](docs/部署说明书.md) |
| 安装 EMQX、配置账号权限和接入网关 | [EMQX MQTT 部署](docs/部署说明书.md#emqx-mqtt-部署) |
| 给 ESP32-C3 远程更新固件 | [OTA 升级操作手册](docs/OTA升级操作手册.md) |
| 了解系统组成、验证结果和剩余工作 | [项目总体总结](docs/项目总体总结.md) |
| 查硬件、协议和开发验收基线 | [项目设计文档](docs/项目设计文档.md) |
| 了解 SQLite 到 PostgreSQL 的迁移安排 | [PostgreSQL 迁移计划书](docs/PostgreSQL迁移计划书.md) |
| 查询版本和上线记录 | [C3 固件更新](docs/版本升级记录.md) · [网页端更新](docs/网页端版本升级记录.md) |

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
| 网页主机部署组件 | [中文](deploy/hosts/frontend/README.md) · [English](deploy/hosts/frontend/README.en.md) |

## 功能概览

- C3 端采集 RS485 传感器并通过 MQTT 5 上报状态与遥测。
- 监控网页展示设备状态、历史曲线、继电器控制、操作记录和规则链。
- OTA 网页在浏览器内预检 `app.bin` 与 manifest，并通过服务端代理发布和激活。
- OTA 后端保存候选镜像、维护 active 指针、接收设备报告并提供查询接口。
- `revc-ota` 提供打包、发布、激活和状态查询命令。
- 网页主机 使用 nginx 托管网页并反向代理 `/api/`；监控服务主机 运行 `revc-console` 与 OTA 服务。

## 开发入口

使用 Node.js `>=22.20.0`。SQLite 原生扩展必须与当前 Node.js 主版本匹配。

```sh
npm ci
npm run typecheck
npm run build
npm test
```

[部署说明书](docs/部署说明书.md) 提供本地演示和网页与监控服务分开部署的完整步骤。

## 安全边界

- 不把密码、token、私钥、真实地址、设备标识、完整固件或原始日志写入仓库和文档。
- 浏览器不读取或保存 service token；写操作要求登录、同源 Origin 和 CSRF。
- 发布只保存候选版本，激活只移动 active 指针；设备实际上报 `applied` 后才算升级完成。
- App OTA 必须匹配芯片、板型和分区布局，不使用 merged 整片镜像。

## 许可证

版权所有 (c) 2026 不知名网页。保留所有权利。仅授权天津电子信息学院智云工坊成员为内部交流、科研及学习目的访问和使用。未经事先书面许可，不得复制、修改、分发、发布、再许可，或向智云工坊以外的第三方披露软件的全部或部分内容。

第三方组件遵循各自适用的许可。完整条款见 [中英双语许可证](LICENSE)。
