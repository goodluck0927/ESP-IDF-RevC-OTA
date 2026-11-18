# ESP-IDF-RevC-OTA

RevC 设备（ESP32-C3 网关）的项目仓库。M0 已交付应用 OTA（App OTA）流水线，M1 将在其上继续实现协议与快速采集：

| 组件 | 位置 | 说明 |
| --- | --- | --- |
| 共享契约 | `packages/contracts` | manifest / activation / 设备报告的纯校验器（零运行时依赖） |
| OTA 服务端 | `apps/monitor-server` | 发布、激活、设备清单/固件下载、报告与审计（Fastify 5 + SQLite） |
| 发布 CLI | `tools/ota-cli` | `revc-ota`：打包 → 发布 → 激活 → 查询 |

> **当前阶段：M0 整体验收 PASS，M1 待启动。** O01–O08 已全部实机通过，正式 `0.1.14` 镜像已完成 OTA、本地确认和 `applied` 补报。
> 跨电脑/新 VM 恢复步骤见 `docs/hardware-vm-resume-20261117.md`；M0 验收总表见 `docs/m0-acceptance.md`；M1 工作计划见 `docs/m1-workplan.md`。

## 安装

要求 Node.js ≥ 22.20（开发验证于 Node 24.19.0）与 npm ≥ 10。

```sh
# 根目录一次性安装全部 workspace 依赖
npm ci            # 有 package-lock.json 时使用（推荐，可复现）
# 或
npm install
```

> 根 `package.json` / `package-lock.json` / 根安装命令为共享依赖清单，任何改动须先在任务说明中明确授权；未获授权不得执行 `npm install` 或改动依赖清单。

## 构建与检查

```sh
npm run build       # 各 workspace 的 build（不存在 build 脚本的包自动跳过）
npm run typecheck   # 各 workspace 的 typecheck
npm test            # 各 workspace 的单测
```

单跑 CLI 包：

```sh
npm run ota:typecheck   # tsc --noEmit -w @revc/ota-cli
npm run ota:test        # node --import tsx --test（tools/ota-cli/test/*.test.ts）
```

## 运行服务端

开发模式（仅监听 127.0.0.1，凭据在内存中随机生成且从不落盘、不打印）：

```sh
npm run dev:ota            # 默认端口 8433
```

生产模式（HTTPS 强制，配置为严格 JSON，密钥来自独立文件）：

```sh
npm run start:ota -- --config /etc/revc-ota/server.json
```

配置模板见 `config-templates/`（**只有占位符，填好后必须放到仓库外**）：

- `config-templates/monitor-server.json` — 服务端配置（严格 schema：未知键会在启动时被拒绝）
- `config-templates/devices.json` — 设备注册表
- `config-templates/ota-cli.json` — CLI 使用说明模板

## 发布一个版本（CLI）

CLI 只做**软件侧**工作：它不烧录、不连接串口、不与设备交互。

```sh
# 1) 打包 + 本地校验：从真实 app.bin 生成 manifest
#    （校验 ESP 镜像 magic、chip id、app descriptor 版本；拒绝 merged/bootloader 整片包）
npm run ota -- pack \
  --image build/app.bin \
  --release-id rel-2026-11-16-01 \
  --version 1.2.3 \
  --chip esp32c3 \
  --board-id revc-v1 \
  --partition-layout legacy-c3-4m-v1 \
  --out dist/rel-2026-11-16-01.json

# 2) 发布：上传 manifest + app.bin（multipart）
npm run ota -- publish \
  --manifest dist/rel-2026-11-16-01.json \
  --image build/app.bin \
  --base-url https://ota.example.com \
  --token-file /etc/revc-ota/service.token

# 3) 激活：移动 active 指针（activation_id 由调用方显式给出并可复用）
npm run ota -- activate \
  --release-id rel-2026-11-16-01 \
  --activation-id 3f2b8c6a-11d2-4e5f-9a01-4266141740aa \
  --expected-active-version 1.2.2 \
  --chip esp32c3 --board-id revc-v1 --partition-layout legacy-c3-4m-v1 \
  --base-url https://ota.example.com \
  --token-file /etc/revc-ota/service.token

# 4) 查询
npm run ota -- status activation --activation-id 3f2b8c6a-11d2-4e5f-9a01-4266141740aa \
  --base-url https://ota.example.com --token-file /etc/revc-ota/service.token
npm run ota -- status active --chip esp32c3 --board-id revc-v1 \
  --partition-layout legacy-c3-4m-v1 \
  --base-url https://ota.example.com --token-file /etc/revc-ota/service.token
```

### 三个阶段必须分开看

| 阶段 | 命令 | 含义 |
| --- | --- | --- |
| **上传成功** | `publish` 退出 0 | 版本已**存到服务器**。设备尚未收到任何东西。 |
| **激活成功** | `activate` 退出 0 | active 指针已移动。设备仍可能还没下载。 |
| **设备已应用** | 设备 `applied` 报告 | 只有设备自己上报 `applied` 才代表设备真的跑起了新版本。 |

CLI **不会**把上传成功描述成「设备升级成功」；`publish` 的输出明确写着 `stored, not activated`。

### 安全默认值

- 默认走 HTTPS 并校验证书；CLI **没有**跳过 TLS 校验的开关。
- 只有显式 `--dev` **且** URL 是回环地址（`127.x` / `::1` / `localhost`）时才允许明文 HTTP。
- Token 只从 `--token-file` 或环境变量 `OTA_SERVICE_TOKEN` 读取，只放在 `X-Service-Token` 头里；
  **不接受** URL 内嵌凭据，token **不会**出现在输出、错误信息或日志中。
- `--dry-run` 只做本地校验与计划输出：不联网、不激活。
- 任何失败都返回非零退出码（1 = 一般错误，2 = 用法错误，3 = 激活冲突/CAS 失败，4 = 激活结果未知——请求已发出但超时/网络中断，须查询同一 `activation_id` 收敛）。
- 激活结果不明时，用**同一个** `activation_id` 查询收敛；CLI 永远不会自动换一个 ID 重复激活。

更完整的说明见 [`docs/ota-cli.md`](docs/ota-cli.md)。

## 两种分区布局（不可混用）

| 布局 | ota_0 / ota_1 | 单槽 app 镜像上限 |
| --- | --- | --- |
| `legacy-c3-4m-v1` | `0x20000` / `0x210000`，各 0x1f0000 | 2031616 字节（0x1f0000） |
| `revc-4m-v1` | `0x20000` / `0x1a0000`，各 0x180000 | 1572864 字节（0x180000） |

两者是**不同的兼容目标**，各有独立的 active 指针，**永远不可互换**。跨布局迁移必须走显式的串行迁移流程，不能用 App OTA 完成。

## M0 / M1 门槛

**M0（已通过）** —— OTA 最小系统：

- 契约、服务端、CLI 三者齐全且自洽；
- 打包 → 发布 → 激活 → 查询 全链路在回环服务上跑通；
- 坏镜像 / 坏 hash / 超槽 / CAS 冲突 / 同 ID 重放 / dry-run 无网络 / 敏感值不泄漏，全部有测试覆盖；
- O01–O08 实物验收已全部通过，M1 允许启动。

**M1（待启动）** —— 协议与快速采集：固化身份/消息/API，交付 C 驱动、JSON 档案与 Modbus 模拟器，实现单 UART 快速调度、每读立即上报与有界队列，覆盖 A01/A02/A03/A05/A07/A22。完整拆解见 `docs/m1-workplan.md`。

## 已知限制

- **没有硬件部署 CLI。** 仓库内**不存在**烧录 / 安装 / 备份 / 恢复工具；`esptool`、串口写入、`flash`/`monitor`/`erase`/`reset` 一概没有实现。设备侧 OTA 目前只能由固件自己通过设备 API 完成。
- **M1 实机验收仍需 5 台 RS485 传感器**；开发可先用 Modbus 模拟器，但不能用模拟结果宣称实机 A03/A22 通过。
- CLI 只能验证 app 镜像的 **header + app descriptor**（chip id、版本、hash_appended），不替代 ESP-IDF 的完整镜像签名校验。
- 服务端与 CLI 之间的接口是既定的共同接口（路径、DTO、错误码）；改动需要跨任务协调。
- 尚无 CI 流水线、无发布版本号管理、无 CHANGELOG。
