# ESP-IDF-RevC-OTA

RevC ESP32-C3 网关、应用 OTA 后端与发布工具。**M0 已通过 O01–O08 实机验收。M1 采集和遥测链已通过主机回归、目标构建及本地 MQTT 联调，待正式部署与实机验收。**

## 文档

| 文档 | 内容 |
| --- | --- |
| [项目总结与验收](docs/project-status.md) | 已交付功能、M0 实机记录、M1 验收矩阵、发布候选和剩余工作 |
| [固件构建与测试](docs/firmware.md) | ESP-IDF 6.1、M0/M1 构建、分区布局和主机复跑入口 |
| [双 VM 部署与恢复](docs/deployment.md) | VM-A 前端、VM-B 后端、MQTT 启用及迁移回退 |
| [OTA CLI](docs/ota-cli.md) | 打包、发布、激活和查询 |
| [RevC 居家工作手册](docs/home-lab.md) | 三台 VM 上的无硬件开发、MQTT 联调和验收清单 |
| [系统设计文档](系统设计文档.md) | 设计规格、协议、安全约束与里程碑 |

## 仓库结构

| 路径 | 组件 |
| --- | --- |
| `firmware/c3` | ESP-IDF 固件，包含 OTA、RS485 采集及 MQTT 遥测 |
| `apps/monitor-server` | HTTPS OTA 后端及可选 MQTT 5 入库运行时，使用 Fastify 和 SQLite |
| `packages/contracts` | OTA、网关状态和遥测的共享契约 |
| `tools/ota-cli` | `revc-ota` 发布 CLI |
| `tools/modbus-simulator` | 五端点 Modbus RTU 模拟和互验向量 |
| `deploy/vm/frontend` | VM-A 状态页和 HTTPS 健康代理 |

## 安装与检查

使用 Node.js `>=22.20.0`。SQLite 原生扩展需要与当前 Node 版本匹配。切换 Node 主版本后重新安装依赖。先构建再运行针对 `dist` 的冒烟测试。

```sh
npm ci
npm run typecheck
npm run build
npm test
npm run test:dist -w @revc/monitor-server
```

本机开发可用 `npm run dev:ota` 启动回环服务，通过 `npm run ota:help` 查看 CLI。正式运行参数和凭据路径见部署文档。

上传只保存候选镜像。激活只移动对应兼容目标的 active 指针，实机升级完成以设备的 `applied` 报告为准。App OTA 必须匹配设备的分区布局。
