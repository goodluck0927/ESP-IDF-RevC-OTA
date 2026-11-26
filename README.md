# ESP-IDF-RevC-OTA

[English](README.en.md) · [网页更新记录](docs/网页端版本升级记录.md)

全域物联网设备监测与远程控制系统（RevC）可用于工业车间、仓储、园区、实验室和农业温室，也支持自定义站点。ESP32-C3 通过 RS485 采集传感器数据，网页显示读数、设备状态和历史曲线。有权限的用户可以手动控制已接入的继电器，或按采集值设置自动控制规则。管理员可通过网络更新兼容的 C3 固件。

## 从这里开始

| 你想做什么 | 阅读 |
| --- | --- |
| 已经有网页地址，想登录、看读数或控制设备 | [项目使用说明书](docs/项目使用说明书.md) |
| 手边没有设备，想在 Windows 上试用网页 | [部署说明书第 2 节](docs/部署说明书.md#2-windows-本地演示) |
| 负责安装或更新 Ubuntu 虚拟机上的服务 | [部署说明书](docs/部署说明书.md) |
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
| VM 前端部署组件 | [中文](deploy/vm/frontend/README.md) · [English](deploy/vm/frontend/README.en.md) |

## 系统怎么运行

- ESP32-C3 通过 RS485 读取传感器，再通过 MQTT 把读数和设备状态发给后台。
- 浏览器打开前端虚拟机上的网页。网页向后端查询读数或提交操作，设备执行后会回报结果。
- OTA 服务保存固件并告诉设备可以下载哪个版本。管理员可以在网页上查看每台设备的升级回报。`revc-ota` 提供对应的命令行操作。

## 开发入口

使用 Node.js `>=22.20.0`。SQLite 原生扩展必须与当前 Node.js 主版本匹配。

```sh
npm ci
npm run typecheck
npm run build
npm test
```

[部署说明书](docs/部署说明书.md) 提供本地演示和两台虚拟机的完整步骤。

## 安全边界

- 不把密码、token、私钥、真实地址、设备标识、完整固件或原始日志写入仓库和文档。
- 浏览器不读取或保存 service token；写操作要求登录、同源 Origin 和 CSRF。
- 发布只保存候选版本，激活只移动 active 指针；设备实际上报 `applied` 后才算升级完成。
- App OTA 必须匹配芯片、板型和分区布局，不使用 merged 整片镜像。
