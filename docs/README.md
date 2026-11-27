# 文档索引与维护基线

语言：**简体中文** | 代码库入口：[README](../README.md) · [English README](../README.en.md)

本文是全部项目文档的入口。先按“你要做什么”选择文档，再按文档内步骤执行；不要跳过验收与回退检查。当前功能基线为 2026-11-27 的 `5660e72` 功能提交及其合并提交 `52c252a`；后续文档修订不改变功能与验证结论。

## 快速选择

| 你要做什么 | 首选文档 | 补充文档 |
| --- | --- | --- |
| 登录、看数据、控制继电器、配置规则 | [项目使用说明书](项目使用说明书.md) | [网页端版本升级记录](网页端版本升级记录.md) |
| 在本机试用、首次上线、升级、备份、恢复 | [部署说明书](部署说明书.md) | [项目总体总结](项目总体总结.md) |
| 发布或激活 C3 固件 | [OTA 升级操作手册](OTA升级操作手册.md) | [固件版本升级记录](版本升级记录.md) |
| 查架构、协议、数据、安全与验收设计 | [项目设计文档](项目设计文档.md) | [项目总体总结](项目总体总结.md) |
| 查某个模块的源码、命令或测试 | [模块文档索引](#模块文档索引) | 对应模块 README |

## 当前交付状态

- 手机和平板使用右侧抽屉导航：分类名只作标题，具体工作区模块为父项，页面内功能 Tab 折叠为子项；桌面布局不变。
- 保留既有主题颜色和主题令牌，抽屉只复用现有主题变量，不新增硬编码主题色。
- 控制台把有效传感器采样异步写入 PostgreSQL `sensor_history`；数据库不可用时页面服务和 MQTT 接收继续运行。
- 2026-11-27 验证：前端 482 项测试和构建性能预算通过；控制台后端 90 项测试通过；生产环境已确认控制台、数据库写入和 TLSv1.3 连接。
- 仍需现场闭环的项目不因软件测试通过而关闭，详见 [项目总体总结](项目总体总结.md)。

## 主文档

| 文档 | 读者 | 必须包含 |
| --- | --- | --- |
| [项目使用说明书](项目使用说明书.md) | 操作员和维护人员 | 登录、导航、日常操作、权限、故障初判 |
| [部署说明书](部署说明书.md) | 部署和运维人员 | 环境准备、安装、升级、回滚、验收、故障处理 |
| [项目设计文档](项目设计文档.md) | 开发和评审人员 | 架构、协议、数据、安全、验收基线 |
| [项目总体总结](项目总体总结.md) | 项目干系人 | 交付结论、边界、里程碑、风险 |
| [OTA 升级操作手册](OTA升级操作手册.md) | OTA 操作员 | 发布、激活、逐台验收、恢复 |
| [固件版本升级记录](版本升级记录.md) | OTA 审计人员 | 脱敏版本、已知结果、记录模板 |
| [网页端版本升级记录](网页端版本升级记录.md) | 前端和运维人员 | 功能、实测、未验证项、回退标识 |

## 模块文档索引

| 模块 | 中文 | 英文 |
| --- | --- | --- |
| 监控网页 | [README](../apps/monitor-web/README.md) | [README](../apps/monitor-web/README.en.md) |
| 监控与 OTA 后端 | [README](../apps/monitor-server/README.md) | [README](../apps/monitor-server/README.en.md) |
| 共享契约 | [README](../packages/contracts/README.md) | [README](../packages/contracts/README.en.md) |
| OTA 发布 CLI | [README](../tools/ota-cli/README.md) | [README](../tools/ota-cli/README.en.md) |
| Modbus 模拟器 | [README](../tools/modbus-simulator/README.md) | [README](../tools/modbus-simulator/README.en.md) |
| C3 固件 | [README](../firmware/c3/README.md) | [README](../firmware/c3/README.en.md) |
| ESP8266 继电器固件 | [README](../firmware/esp8266-relay/README.md) | [README](../firmware/esp8266-relay/README.en.md) |
| ESP8266 旧版补丁 | [README](../firmware/esp8266-legacy/README.md) | [README](../firmware/esp8266-legacy/README.en.md) |
| 网页主机状态页 | [README](../deploy/hosts/frontend/README.md) | [README](../deploy/hosts/frontend/README.en.md) |
| 监控网页构建报告 | [性能预算报告](../apps/monitor-web/performance-budget.md) | 自动生成，不手工维护 |

`apps/monitor-web/performance-budget.md` 是构建脚本生成的报告，不要手工编辑；重新构建会更新其时间和指标。上表已覆盖仓库内全部 Markdown 文档入口；新增模块时必须同步添加中英文 README 和索引行。

`.orca-worker-specs/` 下的 Markdown 是历史多智能体验收证据，仅供追溯当时的评审过程，不作为安装、操作或验收依据，也不纳入日常维护入口。需要查证时以对应 Git 提交和现行文档为准。

## 文档维护规则

1. 修改行为、配置、命令或接口时，同步更新使用、部署、设计和模块文档；只改文档不改代码时，先确认描述仍与源码一致。
2. 每份操作文档必须交代适用读者、前置条件、步骤、验证方法、失败处理或回退入口。英文版保持同等语义，可按语言习惯调整表达。
3. 软件验证和现场验收分开记录。不能把合成数据、单元测试或单次只读检查写成现场验收通过。
4. 不写入真实 IP、账号、密码、token、DSN、私钥、设备标识、原始日志或完整固件；用 `<placeholder>` 和受限文件路径表达。
5. 变更记录写发布时间、发布标识、功能、实测结果、未验证项和回退标识；操作细节只写脱敏摘要。
6. 修改文档后检查相对链接、锚点、命令所在工作目录、Node/Python 版本和敏感信息。

## 文档验证

从仓库根目录执行：

```sh
npm run build -w @revc/monitor-web
npm run test -w @revc/monitor-web
python -m unittest discover -s tests -p test_monitor_web.py
```

文档本身还应人工核对：链接可打开、标题锚点有效、命令能定位到正确文件、双语版本没有事实冲突、没有未说明的占位符。
