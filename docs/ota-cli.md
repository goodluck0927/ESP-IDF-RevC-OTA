# `revc-ota` — M0 发布 CLI

`tools/ota-cli` 是 RevC M0 应用 OTA 流水线的**发布端**命令行工具。它只做软件侧的工作：
读取 app 镜像、生成并校验 manifest、上传到监控服务、移动 active 指针、查询状态。

**它不做**：烧录、串口交互、flash/monitor/erase/reset、设备探测、负载操作。
C3 硬件当前不可用，本工具的全部验证都在回环服务器上完成。

- 源码：`tools/ota-cli/src/`
- 测试：`tools/ota-cli/test/`
- 运行：`npm run ota -- <command>`（等价于 `tsx tools/ota-cli/src/bin.ts <command>`）

## 命令一览

| 命令 | 作用 | 联网 | 移动指针 |
| --- | --- | --- | --- |
| `pack` | 从真实 app.bin 生成并校验 manifest | 否 | 否 |
| `publish` | 上传 manifest + app.bin（multipart） | 是 | 否 |
| `activate` | 移动 active 指针 | 是 | **是** |
| `status activation` | 查询某个 activation_id 的原始结果 | 是（只读） | 否 |
| `status active` | 查询某兼容目标的当前 active 版本 | 是（只读） | 否 |

### 全局参数

| 参数 | 说明 |
| --- | --- |
| `--base-url <url>` | 监控服务 origin。必须是纯 origin（无路径 / 查询 / fragment） |
| `--token-file <path>` | 含 `X-Service-Token` 原文的文件。优先于环境变量 |
| `--dev` | **仅**允许回环地址使用明文 HTTP |
| `--dry-run` | 只做本地校验与计划输出，不联网、不激活 |
| `--timeout-ms <n>` | 网络超时，默认 30000，范围 1–600000 |
| `--help` | 打印帮助 |

环境变量 `OTA_SERVICE_TOKEN` 是 `--token-file` 的备选（文件优先）。

## 三个阶段必须分开看

这是本 CLI 最重要的语义约定：

1. **上传成功（`publish` 退出 0）** —— 版本已经**存到服务器**。
   设备此刻什么都没收到。CLI 输出里写的是 `published (stored, not activated)`。
2. **激活成功（`activate` 退出 0）** —— active 指针已经移动，新版本成为设备的下一次拉取目标。
   设备**仍可能**还没下载、还没校验、还没重启。
3. **设备已应用** —— 只有设备自己上报 `status: "applied"` 的报告才代表设备真的跑起了新版本。

CLI 不会把第 1 步描述成「设备升级成功」。第 3 步的信息来源是设备报告，不在本 CLI 的职责范围内。

## pack：生成并校验 manifest

```sh
revc-ota pack \
  --image build/app.bin \
  --release-id rel-2026-11-16-01 \
  --version 1.2.3 \
  --chip esp32c3 \
  --board-id revc-v1 \
  --partition-layout legacy-c3-4m-v1 \
  [--config-schema-min 1] [--config-schema-max 1] \
  [--min-bootstrap-version 0.0.0] \
  [--out dist/rel-2026-11-16-01.json]
```

本地依次做三件事，**任何一步失败都不会产出 manifest**：

1. **ESP 镜像头校验**（`src/esp-image.ts`）
   - 长度 ≥ 24 字节；magic 必须是 `0xE9`；
   - `chip_id`（偏移 12..13，u16 LE）必须等于目标芯片的 id（`esp32c3` = 0x0005）；
   - `hash_appended`（偏移 23）必须为 1；
   - 偏移 32 处必须有 `esp_app_desc_t`（magic word `0xABCD5432`）。
     **没有 app descriptor 的一律拒绝** —— 这正是 merged 整片包 / bootloader / 分区表的样子。
   - app descriptor 的 `version[32]`（偏移 +16）必须与 `--version` 完全一致。
2. **大小与 SHA-256**：对**全部** app.bin 字节算 SHA-256（64 位小写十六进制），size 取实际字节数。
3. **共享契约校验**：生成的 manifest 交给 `@revc/contracts` 的 `parseApplicationManifest`
   重新解析一次 —— 与服务端跑的是同一个校验器。
   由此自动获得：release_id 格式、SemVer 合法性、**槽位容量上限**、
   `files[0].url` 必须是同源的 `/device/v1/ota/files/<release_id>/app.bin`。

### 两种布局的容量

| `partition_layout` | 单槽容量 | 上限（`maxAppImageSize`） |
| --- | --- | --- |
| `legacy-c3-4m-v1` | 0x1f0000 | 2031616 字节 |
| `revc-4m-v1` | 0x180000 | 1572864 字节 |

上限就是槽容量本身（`PARTITION_LAYOUT_APP_SLOT_MARGIN_BYTES = 0`），依据 ESP-IDF v6.1
只检查「整镜像长度 ≤ 分区长度」（`components/bootloader_support/src/esp_image_format.c:1032-1035`）。
超过上限 → 契约报 `file_too_large`，**不会**被截断上传。

两个布局是**不同的兼容目标**，各有独立的 active 指针。跨布局必须走显式串行迁移，不能用 App OTA。

## publish：上传

```sh
revc-ota publish \
  --manifest dist/rel-2026-11-16-01.json \
  --image build/app.bin \
  --base-url https://ota.example.com \
  --token-file /etc/revc-ota/service.token
```

- multipart 字段名与服务端一致：`manifest`（**纯文本字段，不带 Content-Type**）与 `file`（`app.bin`）。
- `Content-Type: application/json` 的 manifest part 会被 `@fastify/multipart` 解析成对象，
  服务端要求该字段是字符串，因此 CLI 发送的是不带 Content-Type 的文本 part。
- 服务端会再校验一遍：manifest 契约、size、SHA-256、ESP 头、槽容量，然后才落盘 + 落库。
- 重复发布同一个 release 是幂等的。

## activate：移动 active 指针

```sh
revc-ota activate \
  --release-id rel-2026-11-16-01 \
  --activation-id 3f2b8c6a-11d2-4e5f-9a01-4266141740aa \
  --expected-active-version 1.2.2 \
  --chip esp32c3 --board-id revc-v1 --partition-layout legacy-c3-4m-v1 \
  --base-url https://ota.example.com --token-file /etc/revc-ota/service.token
```

- **`activation_id` 由调用方显式提供**，必须是 RFC 9562 规范小写 UUID（版本 1–8）。
  CLI **不会**替你生成 ID。
- `expected_active_version`：
  - `null`（默认）= 该兼容目标的**首次**激活；
  - 一个 SemVer = 当前 active 的版本（CAS 比较）。
- **幂等重放**：同一个 `activation_id` + 完全相同的请求 → 服务端返回**原始结果**（`activated` / `already_active`），不会重复移动指针。
- **同 ID 不同内容** → HTTP 409 `ACTIVATION_ID_CONFLICT`。
- **CAS 不匹配** → HTTP 409 `ACTIVATION_VERSION_CONFLICT`，CLI 退出码 `3`，并提示用**同一个** ID 去查询收敛。
- CLI **绝不会**在冲突后自动换一个 `activation_id` 重新激活。

## status：查询

```sh
# 某个 activation_id 的原始记录（丢响应时的收敛手段）
revc-ota status activation --activation-id <uuid> --base-url ... --token-file ...

# 当前 active 版本
revc-ota status active --chip esp32c3 --board-id revc-v1 --partition-layout legacy-c3-4m-v1 \
  --base-url ... --token-file ...
```

## 安全模型

| 项 | 规则 |
| --- | --- |
| 传输 | 默认 HTTPS，**校验证书**。CLI 没有任何跳过 TLS 校验的参数，代码里也不设置 `rejectUnauthorized: false` |
| 明文 HTTP | 仅 `--dev` **且** URL 主机是 `127.x` / `::1` / `localhost` |
| URL 凭据 | `https://user:pass@host` 一律拒绝（`URL_CREDENTIALS`） |
| Token 来源 | `--token-file`（优先）或 `OTA_SERVICE_TOKEN`；只进 `X-Service-Token` 头 |
| Token 泄漏 | token 不出现在 stdout / stderr / 错误信息 / 日志；测试对此有断言 |
| Token 格式 | 含空白或换行、空文件一律拒绝（不会「猜测」该 strip 什么） |
| `--dry-run` | 只做本地校验和计划打印：不联网、不激活、不改任何服务器状态 |
| 超时 | 默认 30s，超时报 `TIMEOUT` 并非零退出 |
| 响应校验 | 非 JSON → `RESPONSE_NOT_JSON`；不符合 `{data,…}` / `{error:{code,message,…}}` 信封 → `RESPONSE_SHAPE_INVALID`。**绝不把看不懂的响应当成成功** |

## 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 1 | 一般失败（本地校验失败、网络失败、服务端 4xx/5xx、token 缺失等） |
| 2 | 用法错误（未知命令 / 未知参数 / 缺少必填参数 / 参数重复） |
| 3 | 激活冲突（HTTP 409）：CAS 不匹配或同 ID 不同内容。结果已知，指针未移动 |
| 4 | **激活结果未知**：请求已发出但无法判定服务端是否处理（超时 / 连接中断 / 响应不可解析 / 5xx 但响应体是成功形状）。CLI **绝不**猜测结果，也**绝不**自动换 ID 重试；按提示用**同一个** `activation_id` 查询收敛 |

## dry-run

```sh
revc-ota publish --manifest m.json --image app.bin --base-url http://127.0.0.1:1 --dev --dry-run
```

`--dry-run` 只跑本地校验并打印将要执行的动作，**不联网、不落盘**。dry-run 与真实执行走
**完全相同**的校验策略：URL 策略（origin 合法性、HTTPS 默认、`--dev` 回环白名单）、参数校验、
manifest 契约、镜像一致性都先于「是否联网」生效 —— 一个 dry-run 被拒绝的请求，真实执行也必然
被拒绝。`pack --dry-run` 与 `--out` 互斥，绝不写文件。测试用一个**已关闭的回环端口**验证
dry-run 不会产生任何网络 I/O —— 如果它真的去连，请求必然失败。

## 帮助

`--help` / `-h` 在参数的**任何位置**都会打印帮助并退出 0，且**绝不联网**（即使后面跟着完整的
命令参数）。未知参数（例如把 `--dry-run` 拼成 `--dryrun`）是硬错误（退出码 2，并提示正确拼
写），不会被静默忽略后继续执行。

## 测试

```sh
npm run ota:test          # 全部
npm run ota:typecheck     # tsc --noEmit
```

测试覆盖（`tools/ota-cli/test/`）：

- `pack.test.ts` — manifest 生成、双布局、chip 不符、descriptor 版本不符、merged/bootloader 拒绝、契约违规。
- `security.test.ts` — HTTPS 默认、明文 HTTP 规则、URL 凭据拒绝（且不回显）、token 来源与格式、参数校验、回环判定矩阵（`127.` 前缀的**域名不是**回环地址）、IPv6 方括号剥离。
- `integration.loopback.test.ts` — **真实 monitor-server**（127.0.0.1 临时端口 + 临时 SQLite）跑完整管线：
  打包 → 发布 → 激活 → 查询、同 ID 重放、CAS 冲突、坏 hash（本地预检，字节不出机器）、超槽、dry-run 无网络、token 不泄漏。
- `network.test.ts` — 超时、非 JSON 响应、信封不符、token 只走请求头、第二布局独立 active 指针、IPv6 `[::1]` 回环真实往返。
- `cli-guards.test.ts` — `--help` 任意位置且零请求、未知/重复参数硬失败、dry-run 全命令零请求、坏 manifest 双模式同策略、5xx 三种形状（error 信封 / data 信封 / 空 data / 身份不符）绝不误报成功、服务端回显 token 必被脱敏（文件与环境两种来源）、断连后同 ID 收敛、截断响应不猜结果。
- `tls.test.ts` — openssl 生成的**一次性测试 CA** + SAN 钉死 127.0.0.1/localhost 的叶证书：默认拒绝不可信证书；`NODE_EXTRA_CA_CERTS` 子进程显式信任后真实 HTTPS 往返成功；源码静态检查绝不出现 `rejectUnauthorized:false` / `NODE_TLS_REJECT_UNAUTHORIZED` / 自定义 `ca`。

测试里的镜像都是**合成**的（按 ESP-IDF v6.1 的 header/app-descriptor 布局构造），
**不是**真实 ESP-IDF 固件，也从不冒充真实固件产物。

## 依赖

- 运行时依赖：仅 `@revc/contracts`（workspace 内部包，零第三方运行时依赖）。
- HTTP 用 Node 内置 `node:http` / `node:https` / `node:fs`，不引入 axios 之类的库。
- 开发依赖：`typescript`、`tsx`、`@types/node`。

## 缺口 / 后续

- **没有硬件部署工具**：仓库内没有安装 / 备份 / 恢复 / 烧录 CLI，也没有 `esptool` 封装。
  设备首次安装与灾难恢复路径仍待 M1 明确。
- CLI 只校验镜像头与 app descriptor，不替代 ESP-IDF 的完整镜像签名校验。
- 没有 `--format json` 之类的机器可读输出模式（目前输出为人类可读 + JSON 片段）。
- 没有配置多设备批量发布、没有灰度 / 分批策略。
