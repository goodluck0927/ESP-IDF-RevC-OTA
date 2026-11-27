# ESP-IDF-RevC-OTA

[English](README.en.md) · [LICENSE](LICENSE)

全域物联网设备巡检、监测与远程控制系统（RevC）面向工业、园区、城市道路、仓储、实验室、农业温室和自定义站点。系统按“站点—区域—设备”组织对象，支持传感器读数、设备状态、历史曲线、告警、现场巡检、继电器控制、自动化规则、摄像头灯态核对和 OTA 发布。当前基准网关通过 RS485/Modbus RTU 采集数据，经 EMQX 上报；控制端使用 ESP8266 执行器；发布与激活记录可存入 SQLite 或 PostgreSQL。

“全域”表示同一套巡检、监测、控制和 OTA 流程可复用到不同行业站点，不表示所有设备协议或行业专用算法已内置。新增工业设备、园区资产或市政道路设施时，仍须确认 Modbus 寄存器或换算契约、控制目标权限、视觉识别目标、主题与凭据、告警阈值和现场验收标准。

当前功能基线：2026-11-27 功能提交 `5660e72` 已由合并提交 `52c252a` 引入 GitCode `main`。手机和平板使用右侧父项折叠抽屉，页面内功能 Tab 已并入子项；控制台会把有效传感器采样异步写入 PostgreSQL 历史库，数据库不可用时不影响页面服务和 MQTT 接收。后续文档修订不改变本功能结论。

## 从这里开始

| 你想做什么 | 阅读 |
| --- | --- |
| 已经有网页地址，想登录、看读数或控制设备 | [项目使用说明书](docs/项目使用说明书.md) |
| 手边没有设备，想在 Windows 上试用网页 | [部署说明书第 2 节](docs/部署说明书.md#2-windows-本地演示) |
| 负责安装或更新 Ubuntu 虚拟机上的服务 | [部署说明书](docs/部署说明书.md) |
| 安装 EMQX、配置账号权限和接入网关 | [EMQX MQTT 部署](docs/部署说明书.md#emqx-mqtt-部署) |
| 部署 YOLO 服务、配置灯泡检测并验收 | [YOLO 灯泡识别](docs/部署说明书.md#yolo-灯泡识别) |
| 给 ESP32-C3 远程更新固件 | [OTA 升级操作手册](docs/OTA升级操作手册.md) |
| 了解系统组成、验证结果和剩余工作 | [项目总体总结](docs/项目总体总结.md) |
| 查硬件、协议和开发验收基线 | [项目设计文档](docs/项目设计文档.md) |
| 迁移 SQLite 数据，或备份、恢复 PostgreSQL | [PostgreSQL 部署与恢复](docs/部署说明书.md#postgresql) |
| 查询版本和上线记录 | [C3 固件更新](docs/版本升级记录.md) · [网页端更新](docs/网页端版本升级记录.md) |
| 查看全部文档入口和维护规则 | [文档索引](docs/README.md) |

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

## 系统怎么运行

- ESP32-C3 通过 RS485 读取传感器，再通过 MQTT 把读数和设备状态发给后台。
- 浏览器打开网页主机上的网页。桌面使用常驻侧边栏；手机和平板点击顶栏右侧导航按钮，在右侧抽屉中展开具体工作区父项，再选择页面功能子项。
- 网页向监控服务查询读数或提交操作，设备执行后会回报结果。有效传感器采样会进入 PostgreSQL 历史表，便于后续检查。
- OTA 服务保存固件并告诉设备可以下载哪个版本。管理员可以在网页上查看每台设备的升级回报。`revc-ota` 提供对应的命令行操作。

## 系统连接

| 链路 | 职责 |
| --- | --- |
| 浏览器 → 网页主机 → 监控服务 | nginx 通过 HTTPS 提供 Vue 网页并代理 `/api/`。`revc-console` 负责登录、设备控制和规则。 |
| RS485 传感器 → ESP32-C3 → EMQX | C3 通过 Modbus RTU 采集数据，经 MQTT 上报状态与遥测。 |
| `revc-console` ↔ EMQX ↔ ESP8266 继电器 | 命令和设备回报使用独立设备主题。全局「自动化控制」开关选择继电器指令来源。 |
| 网页或发布 CLI → OTA 服务 ← C3 | 网页通过控制后台代理管理员请求，设备经 HTTPS 下载固件并提交报告。OTA 发布记录和网关遥测可存入 SQLite 或 PostgreSQL。 |
| 摄像头 → 监控服务 → GPU 推理服务 | 监控服务读取码流并提供直播，可选的 YOLO 服务从选定画面识别灯态。 |

## 开发入口

使用 Node.js `>=22.20.0`。SQLite 原生扩展必须与当前 Node.js 主版本匹配。

```sh
npm ci
npm run typecheck
npm run build
npm test
```

[部署说明书](docs/部署说明书.md) 提供本地演示和网页与监控服务分开部署的完整步骤。

常用验证入口：

```sh
npm run test -w @revc/monitor-web
npm run build -w @revc/monitor-web
python -m unittest discover -s tests -p test_monitor_web.py
```

## 安全边界

- 不把密码、token、私钥、真实地址、设备标识、完整固件或原始日志写入仓库和文档。
- 浏览器不读取或保存 service token；写操作要求登录、同源 Origin 和 CSRF。
- 发布只保存候选版本，激活只移动 active 指针；设备实际上报 `applied` 后才算升级完成。
- App OTA 必须匹配芯片、板型和分区布局，不使用 merged 整片镜像。

## 许可证

版权所有 (c) 2026 不知名网友。保留所有权利。仅授权天津电子信息学院智云工坊成员为内部交流、科研及学习目的访问和使用。未经事先书面许可，不得复制、修改、分发、发布、再许可，或向智云工坊以外的第三方披露软件的全部或部分内容。

第三方组件遵循各自适用的许可。完整条款见 [LICENSE](LICENSE)。
