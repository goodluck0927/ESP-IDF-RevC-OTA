# RevC OTA 后端

语言：**中文** | [English](./README.en.md)

`@revc/monitor-server` 是基于 Fastify 的 OTA 权威服务，元数据可使用 SQLite 或 PostgreSQL，制品存于独立目录。服务负责应用镜像存储、发布、active 指针、激活记录、设备 manifest/文件下载和 OTA 报告，并可接入 MQTT 5 网关状态与遥测。

相关文档：[项目使用说明书](../../docs/项目使用说明书.md) · [部署说明书](../../docs/部署说明书.md) · [项目设计文档](../../docs/项目设计文档.md) · [文档索引](../../docs/README.md)

## 主要能力

- 严格校验发布 manifest、应用镜像、兼容目标和激活条件。
- 同一 `release_id` 的相同内容可幂等重发；不同内容返回冲突，不静默覆盖。
- 使用 CAS 防止并发激活覆盖当前 active 版本。
- 保存设备 `downloading`、`pending_verify`、`applied`、`failed`、`rolled_back` 报告。
- 支持 TLS、service token、设备 token、设备登记和可选 MQTT 5 遥测接入。

## 目录

| 路径 | 用途 |
| --- | --- |
| `src/app.ts` | HTTP 路由和应用装配 |
| `src/releases.ts`、`src/activation.ts` | 发布、激活和 CAS |
| `src/artifacts.ts`、`src/esp-image.ts` | 镜像存储和 ESP 应用镜像检查 |
| `src/device-api.ts` | 设备 manifest、文件和报告接口 |
| `src/gateway-*.ts` | MQTT 会话、遥测和网关状态 |
| `test/` | 单元、契约、HTTPS、数据库和故障场景测试 |
| `scripts/dist-smoke.mjs` | 构建产物冒烟测试 |

## 配置

从 `config-templates/monitor-server.json` 和 `config-templates/devices.json` 复制模板到仓库外的受限目录，删除 `_comment` 并替换占位符。配置中的路径必须是绝对路径，生产 `public_url` 必须为 HTTPS。

敏感文件包括 service token、设备 token、TLS 私钥和数据库；不得提交到仓库或写入日志。

生产配置二选一。SQLite 使用 `db_path`，已迁移的 PostgreSQL 使用 `postgres_url_file`，值为受限连接文件的绝对路径。本机 `--dev` 默认使用 SQLite，也可用 `REVC_OTA_POSTGRES_URL_FILE` 指定 PostgreSQL。详见 [PostgreSQL 部署与恢复](../../docs/部署说明书.md#postgresql)。

## 运行

在仓库根目录用 `npm ci` 安装依赖。按运行环境选择一条启动命令。

```sh
# 本机开发，仅监听回环
npm run dev:ota
```

```sh
# 在 OTA 服务主机按配置启动
npm run start:ota -- --config /absolute/path/to/monitor-server.json
```

生产使用 Node.js `>=22.20.0` 和 TLS。`start:ota` 通过 `tsx` 启动，应保留开发依赖。systemd 单元、回退及 MQTT.js 安装见[部署说明书](../../docs/部署说明书.md)。

配置 `mqtt_config_file` 后需要在 OTA 主机安装 MQTT.js。只运行 OTA 时，按本节启动命令使用项目工作区依赖。OTA 数据库 schema 为 v3，PostgreSQL 需事先完成部署指南中的初始化或迁移。`retention_days` 默认 90 天，可填 1–36500 的整数，影响 OTA 回执和网关遥测消息。 [架构与数据归属](../../docs/architecture.md#遥测与数据存储)

## HTTP 接口

| 接口 | 用途 |
| --- | --- |
| `GET /healthz` | 检查 OTA 服务响应及数据库 `SELECT 1`。MQTT、制品下载和网页需分别验收。 |
| `POST /internal/v1/ota/releases` | 发布 manifest 与镜像 |
| `POST /internal/v1/ota/releases/:release_id/activate` | 激活 |
| `GET /internal/v1/ota/activations/:activation_id` | 查询激活结果 |
| `GET /internal/v1/ota/releases/:release_id/reports` | 查询设备报告 |
| `GET /internal/v1/ota/active` | 查询 active |
| `GET /device/v1/ota/manifest` | 设备获取 manifest |
| `GET /device/v1/ota/files/:release_id/:filename` | 设备下载镜像 |
| `POST /device/v1/ota/reports` | 设备上报 OTA 状态 |

`/internal/v1/ota/*` 使用 service token；设备接口使用独立设备 token。浏览器不得直接连接内部接口，应通过 `apps/monitor-web` 的服务端代理。

## 测试

```sh
npm run typecheck -w @revc/monitor-server
npm run test -w @revc/monitor-server
npm run test:dist -w @revc/monitor-server
```

发布、激活和设备应用是三个独立阶段。只有设备上报 `applied` 才能把升级记录为完成。

当前边界：本服务可以使用 SQLite 或 PostgreSQL 保存 OTA 元数据；控制台生产传感器历史是 `apps/monitor-web/runtime.py` 写入的独立 PostgreSQL 数据库，二者不应混用连接串或账号。OTA 数据库迁移、备份和恢复按部署说明书第 9 节执行；传感器历史库按第 4.1 节检查。0.1.34 固件实机应用仍未验收，不能因为 2026-11-27 前端发布而标记为已升级。

## 许可证

版权所有 (c) 2026 不知名网友。保留所有权利。[LICENSE](../../LICENSE)。
