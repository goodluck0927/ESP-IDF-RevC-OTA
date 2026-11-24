# RevC 监控网页

语言：**中文** | [English](./README.en.md) | [网页更新记录](../../docs/网页端版本升级记录.md)

`@revc/monitor-web` 是 RevC 网关的登录式监控台：展示采集端点和继电器状态，提供历史曲线、设备管理、规则链，以及应用 OTA 的本地预检、发布、激活和状态查询界面。

相关文档：[项目使用说明书](../../docs/项目使用说明书.md) · [部署说明书](../../docs/部署说明书.md) · [项目设计文档](../../docs/项目设计文档.md)

网页交付记录见 [网页端版本升级记录](../../docs/网页端版本升级记录.md)。

## 功能范围

- `Dashboard.vue`：最新读数、继电器回报、链路状态和时间趋势。
- `RuleChain.vue`：保存传感器阈值规则，并通过受控命令链路请求继电器动作。
- `OtaUpgrade.vue`：本地读取 `app.bin` 与 manifest、执行镜像预检、发布候选版本、查询 active/activation/设备报告，并准备灰度和回滚。
- `server.py`：本地 Flask 控制接口、登录会话、同源 Host 校验、CSRF、受保护 API 和静态资源。
- `ota_proxy.py`：服务端持有 OTA service token，向 OTA 权威服务转发发布、激活和查询请求。
- `runtime.py`：内存遥测、历史代表点、规则执行和设备回报状态。

## 目录

| 路径 | 用途 |
| --- | --- |
| `src/views/` | 登录、设备总览、规则链、OTA 页面 |
| `src/ota/preflight.js` | manifest、ESP 镜像头、版本、哈希和槽容量预检 |
| `src/ota/preflight.test.js` | 浏览器侧预检回归 |
| `server.py` | Flask 页面与 `/api/*` 控制面 |
| `ota_proxy.py` | OTA 后端适配器 |
| `runtime.py` | 本地状态、历史和规则运行时 |
| `dist/` | `vite build` 生成的部署静态文件 |

## 依赖与构建

- Node.js `>=22.20.0`。
- Python 3，以及 `apps/monitor-web/requirements.txt` 中的 Flask 和 Paho MQTT。
- 在仓库根目录安装工作区依赖并构建：

```sh
npm ci
npm run build -w @revc/monitor-web
python -m pip install -r apps/monitor-web/requirements.txt
```

## 本地运行

```sh
python apps/monitor-web/server.py
```

默认只监听 `127.0.0.1:5173`。在监控服务主机上部署时通过环境变量注入 `CONSOLE_BIND`、`CONSOLE_PORT`、`CONSOLE_HOSTS`。OTA 适配使用 `OTA_BASE_URL`、`OTA_SERVICE_TOKEN_FILE`、`OTA_CA_FILE` 和 `OTA_TIMEOUT_SECONDS`。

## 接口边界

| 接口 | 作用 |
| --- | --- |
| `GET /api/session` | 查询登录状态 |
| `POST /api/login`、`POST /api/logout` | 会话登录和退出 |
| `GET /api/dashboard` | 读取监控总览 |
| `GET/POST /api/rules`、`PUT/DELETE /api/rules/:id` | 管理规则 |
| `POST /api/devices/:role/command` | 请求继电器动作 |
| `POST /api/ota/releases` | 上传 manifest 与应用镜像 |
| `POST /api/ota/releases/:release_id/activate` | 激活已发布版本 |
| `GET /api/ota/active`、`/api/ota/activations/:id`、`/api/ota/releases/:id/reports` | 查询 active、激活和设备报告 |

写操作要求登录会话、同源 Origin、有效 CSRF 头和可信 Host。浏览器不读取或保存 service token；token 文件只能由服务端读取。

## 四阶段与规则影子验证

- `src/ota/workflow.js` 只使用状态白名单区分发布存储、active 激活和设备报告；仅 `applied` 可完成设备阶段。
- 发布响应必须匹配当前 `release_id`，激活开始后冻结 `activation_id`，超时或冲突只允许使用同一 ID 查询。
- 设备报告优先使用显式 `latest`，否则按可验证时间戳选择；空报告列表表示尚无报告，不等同失败。
- `rule_shadow.py` 是纯 Python 影子评估器，覆盖模式租约设置、续租、过期、持续条件、冷却和相反动作仲裁，不发送设备命令。
- `tests/test_rule_shadow.py` 只执行合成规则与假想目标，不连接 MQTT、继电器、C3 或真实 OTA 服务。

## 测试

```sh
npm run test -w @revc/monitor-web
npm run typecheck
npm run build
```

OTA 预检失败时必须停止上传。`publish` 只表示服务端已存储，`activate` 只移动 active 指针，设备升级完成只以 `applied` 报告为准。

## 许可证

版权所有 (c) 2026 不知名网页。保留所有权利。[项目许可证](../../LICENSE)。
