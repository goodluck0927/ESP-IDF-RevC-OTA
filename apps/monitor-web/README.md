# RevC 监控网页

语言：**中文** | [English](./README.en.md) | [网页更新记录](../../docs/网页端版本升级记录.md)

`@revc/monitor-web` 是 RevC 网关的登录式监控台：展示采集端点和继电器状态，提供历史曲线、设备管理、规则链，以及应用 OTA 的本地预检、发布、激活和状态查询界面。

趋势图使用控制台进程中的内存窗口。配置 PostgreSQL 后，已持久化的样本可供运维查询。重启后网页曲线从新采样开始。写队列满时可能丢失尚未入库的样本。

相关文档：[项目使用说明书](../../docs/项目使用说明书.md) · [部署说明书](../../docs/部署说明书.md) · [项目设计文档](../../docs/项目设计文档.md) · [文档索引](../../docs/README.md)

网页交付记录见 [网页端版本升级记录](../../docs/网页端版本升级记录.md)。

Flask 对受保护路由检查账户权限与对象范围。写请求检查同源 Origin 与 CSRF。构建产出的性能报告随发布构建生成。 [系统架构](../../docs/architecture.md) · [性能预算报告](performance-budget.md)

## 源码入口

| 文件 | 职责 |
| --- | --- |
| `src/workspaces.js` | 一级导航与入口权限。操作步骤见项目使用说明书 |
| `src/components/ui/WorkspaceDrawer.vue`、`src/workspace-route.js` | 手机/平板右侧抽屉、分类/父项/子项层级和深链路由 |
| `src/views/Dashboard.vue`、`src/views/RuleChain.vue` | 实时监控、继电器控制、端点规则与待应用更改 |
| `src/views/VisionView.vue`、`lamp_inference.py` | 直播与推理提示、灯位绑定以及灯态追踪 |
| `src/views/OtaUpgrade.vue`、`src/ota/` | 镜像预检、发布、激活和设备报告 |
| `server.py`、`runtime.py`、`automation_control.py` | Flask 会话和 API、遥测与规则执行、控制模式、发送许可和传感器历史写入 |
| `ota_proxy.py` | 监控服务到 OTA 服务的适配 |

## 依赖与构建

- Node.js `>=22.20.0`。
- Python 3，以及 `apps/monitor-web/requirements.txt` 中的 Flask、Paho MQTT 和 `psycopg[binary]`。仅本地演示不接历史库时可跳过 PostgreSQL 配置。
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

上面是 Flask 启动入口。运行前先按 [Windows 本地演示](../../docs/部署说明书.md#2-windows-本地演示) 配置独立状态目录和设备目录，并检查本机没有加载现场配置。默认监听回环地址 `127.0.0.1:5173`，Flask 提供 `dist/` 中的构建产物和 API。初始账号、只读检查、网页主机和监控服务主机配置均见部署说明书。

## 接口边界

| 接口 | 作用 |
| --- | --- |
| `GET /api/session` | 查询登录状态 |
| `POST /api/login`、`POST /api/logout` | 会话登录和退出 |
| `GET /api/dashboard` | 读取监控总览 |
| `GET/POST /api/rules`、`PATCH/DELETE /api/rules/:id` | 管理规则 |
| `PUT /api/automation-control` | 持久保存全局控制模式，要求系统管理权限 |
| `POST /api/devices/:role/command` | 在手动模式下请求继电器动作 |
| `POST /api/ota/releases` | 上传 manifest 与应用镜像 |
| `POST /api/ota/releases/:release_id/activate` | 激活已发布版本 |
| `GET /api/ota/active`、`/api/ota/activations/:id`、`/api/ota/releases/:id/reports` | 查询 active、激活和设备报告 |

已登录的写操作要求可信 Host、同源 Origin 和有效 CSRF。登录与两步验证挑战使用各自的检查流程。管理员完成两步验证设置后可执行受保护写操作，OTA 读取与写入均限管理员。service token 由服务器从受限文件读取。

## 健康度 API 兼容边界

`/api/health`（v1）冻结为兼容接口。健康度新功能进入 `/api/r7/health` 或更新版本。两条路由通过存储层的 `health_snapshot` 读取当前账户可见的继电器和采集端点。新增健康度路由必须沿用带账户范围的数据访问接口。

## 开发验证

构建会重新生成 `performance-budget.md` 和 `performance-budget.json`。构建检查首屏 JS、CSS、图片、首屏合计与最大异步分块。异步分块总量目前作为统计项。

从仓库根目录运行以下命令。网页构建包含 CSS 处理和性能预算校验。

```sh
npm run test -w @revc/monitor-web
python -m unittest discover -s tests -p "test_monitor_web.py"
python -m unittest discover -s tests -p "test_health_authorization.py"
python -m unittest discover -s tests -p "test_lamp_inference.py"
python -m unittest discover -s tests -p "test_rule_shadow.py"
npm run build -w @revc/monitor-web
```

联查工作区时可追加 `npm run typecheck` 和 `npm run build`。浏览器验证使用独立的本地状态，按使用说明书核对宽窄屏开关位置、模式切换、规则入口、视觉页入口、手机/平板抽屉层级和桌面布局不变。Python 影子评估覆盖租约、持续条件、冷却和相反动作仲裁，仅产生合成结果。现场验收记录见网页端版本升级记录。

当前交付边界：2026-11-27 的 482 项前端测试、生产构建和性能预算通过，控制台后端 90 项测试通过；生产 PostgreSQL 写入与 TLSv1.3 链路已检查。长时间断库恢复、队列满后的缺口、容量增长、独立备份恢复和更多移动浏览器抽样仍待完成。

传感器历史由 `runtime.py` 的 `SensorHistoryStore` 使用有界队列异步写入 PostgreSQL `sensor_history`，按 `message_hash` 去重。`CONSOLE_HISTORY_DSN_FILE` 指向受限连接文件；数据库异常时记录日志并重试，不阻塞 MQTT 接收和页面服务。排查时检查服务日志、`sensor_history` 行数、端点分布和 PostgreSQL 连接，不在文档或工单中粘贴 DSN。

OTA 预检失败时停止上传。发布保存候选版本，激活更新 active 指针。逐台核对目标版本的 `applied` 回报和有效遥测。超时或冲突后用原 `activation_id` 查询。详见 [OTA 升级操作手册](../../docs/OTA升级操作手册.md)。

## 许可证

版权所有 (c) 2026 不知名网友。保留所有权利。[LICENSE](../../LICENSE)。
