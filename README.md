# ESP-IDF-RevC-OTA

[English](README.en.md) · [LICENSE](LICENSE)

全域物联网设备监测与远程控制系统（RevC）面向工业、园区、城市道路、仓储、实验室、农业温室和自定义站点。系统按“站点—区域—设备”组织对象，支持传感器读数、设备状态、历史曲线、告警、现场巡检、继电器控制、自动化规则、摄像头灯态核对和 OTA 发布。当前基准网关通过 RS485/Modbus RTU 采集数据，经 EMQX 上报；控制端使用 ESP8266 执行器；发布与激活记录可存入 SQLite 或 PostgreSQL。

“全域”表示同一套巡检、监测、控制和 OTA 流程可复用到不同行业站点，不表示所有设备协议或行业专用算法已内置。新增工业设备、园区资产或市政道路设施时，仍须确认 Modbus 寄存器或换算契约、控制目标权限、视觉识别目标、主题与凭据、告警阈值和现场验收标准。

手机和平板通过右侧工作区抽屉切换功能。配置历史库后，控制台把有效采样异步写入 PostgreSQL，网页曲线仍使用内存窗口。现行源码结构与线上验收请分别查阅架构和运维记录。

## 从这里开始

| 你想做什么 | 阅读 |
| --- | --- |
| 快速了解系统拓扑、源码入口和关键流程 | [系统架构](docs/architecture.md) |
| 发布后验收，或定位故障与恢复边界 | [运维验收与恢复](docs/operations.md) |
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
- 网页向监控服务查询读数或提交操作，设备执行后会回报结果。启用独立历史库后，有效传感器采样异步进入 PostgreSQL，可按端点和时间范围核查。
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
- 发布保存候选版本，激活更新 active 指针。逐台收到目标版本的 `applied` 回报并确认新鲜有效的遥测后，才通过升级验收。
- App OTA 必须匹配芯片、板型和分区布局，不使用 merged 整片镜像。

## 许可证

本项目采用 MIT License / MIT 开源许可证授权，版权归天津电子信息职业技术学院 – 智云工坊 – 不知名网友所有。任何人可在包含原版权声明和许可声明的前提下，使用、复制、修改、合并、发布、分发、再许可和/或销售本软件副本。

第三方组件遵循各自适用的许可。完整条款见 [LICENSE](LICENSE)。
