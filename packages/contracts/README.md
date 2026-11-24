# RevC 数据契约（@revc/contracts）

语言：**中文** | [English](./README.en.md)

相关文档：[项目使用说明书](../../docs/项目使用说明书.md) · [部署说明书](../../docs/部署说明书.md) · [项目设计文档](../../docs/项目设计文档.md)

RevC M0 应用 OTA 流程共享的 TypeScript（ESM）数据契约和纯运行时校验器。实现
[项目设计文档](../../docs/项目设计文档.md) §16.2–16.4 的 manifest、激活和设备报告结构，并执行 §17 的校验规则
以及 §20.2（O05）的拒绝矩阵。

- **零运行时依赖。** 仅把 `typescript` 和 `@types/node` 作为类型检查用的
  devDependencies。
- **纯校验器。** 不导入固件运行时、不依赖服务端框架、不执行 I/O。每个解析函数接受原始
  JSON 文本或已解析对象，返回深度冻结且规范化的副本；输入对象不会被修改。
- **默认严格，设计明确允许时才放宽。** manifest 和激活请求拒绝未知字段；设备报告忽略
  未知字段（设计 §6.2：设备发起的消息可以携带额外可选字段）。
- **不包含固件二进制。** 测试中的哈希全部为合成值；本包不声称包含真实 ESP-IDF 固件。

## 导出内容

类型：`ApplicationManifest`、`ApplicationManifestFile`、`ActivationRequest`、
`CompatibilityTarget`、`PartitionLayout`、`PartitionLayoutInfo`、`Chip`、
`ArtifactType`、`OtaReport`、`OtaReportStatus`、`OtaSlot`、`SemVer`、
`ContractErrorCode`。

函数：

- `parseApplicationManifest(input: unknown): ApplicationManifest` — 设计 §16.2
  发布 manifest（schema_version 1）。
- `parseActivationRequest(input: unknown): ActivationRequest` — 设计 §16.3
  激活请求体。
- `parseOtaReport(input: unknown): OtaReport` — 设计 §16.4 设备报告。
- `parseCompatibilityTarget(value: unknown, field?, context?): CompatibilityTarget`
  — 结构化 chip/board_id/partition_layout 元组（严格模式：拒绝未知字段）。
- `compatibilityKey(target: CompatibilityTargetSource, artifactType: ArtifactType): string`
  — 规范 active 指针键，例如
  `"application:esp32c3:revc-v1:legacy-c3-4m-v1"`。只从 `target` 读取
  **`chip` / `board_id` / `partition_layout`**（忽略 manifest 的其他字段），并像
  `parseCompatibilityTarget` 一样严格校验这三个值。因此可直接用已解析的
  `ApplicationManifest` 生成键。
- `compareSemVer(a: string, b: string): -1 | 0 | 1` 和
  `parseSemVer(value: string, field?): SemVer` — SemVer 2.0.0 优先级。

常量：`PARTITION_LAYOUTS`、`PARTITION_LAYOUT_APP_SLOT_MARGIN_BYTES`、
`SUPPORTED_CHIPS`、`SUPPORTED_ARTIFACT_TYPES`、`OTA_REPORT_STATUSES`，以及
`ContractError` 类（`code` 加可选 `field`）。

## 错误模型

```ts
class ContractError extends Error {
  readonly code: ContractErrorCode; // 机器可读
  readonly field: string | undefined; // 出错字段；嵌套字段使用点路径
}
```

错误码：`invalid_input`（顶层结构错误或 JSON 超限）、`invalid_json`、
`missing_field`、`unknown_field`（严格对象）、`invalid_field`、`invalid_semver`、
`invalid_uuid`、`unsupported_artifact_type`、`unsupported_schema_version`、
`file_too_large`、`invalid_file_url`。

## 关键校验规则（M0 范围）

- **制品类型。** 只允许 `application`。显式拒绝 `profile_bundle`
  （`unsupported_artifact_type`），它在采集框架之后交付（设计 §16.5）。
- **分区布局。** 恰好两种，且绝不可互换：
  - `legacy-c3-4m-v1` — 兼容应用更新的基线布局（ota_0
    0x20000/0x1f0000，ota_1 0x210000/0x1f0000）。此布局未定义 storage 分区。
    应用槽 0x1f0000 = 2031616 字节。
  - `revc-4m-v1` — 原设计 §16.1 布局（两个 ota 槽各 0x180000，
    storage 0x320000/0xe0000）。应用槽 0x180000 = 1572864 字节。
  - `maxAppImageSize` 等于精确应用槽容量：legacy 为 2031616 字节
    （`0x1f0000`），revc 为 1572864 字节（`0x180000`）。
    `PARTITION_LAYOUT_APP_SLOT_MARGIN_BYTES` 为 `0`，不扣除任何扇区。
    依据：ESP-IDF v6.1 只检查“完整镜像长度 ≤ 分区长度”
    （`components/bootloader_support/src/esp_image_format.c:1032-1035`），并且
    `esp_ota_begin()` 擦除 `ALIGN_UP(image_size, partition->erase_size)`
    （`components/app_update/esp_ota_ops.c:209-217`）；分区大小按扇区对齐，因此该
    操作仍在分区内。恰好填满槽位的镜像有效；超限 manifest 以 `file_too_large`
    拒绝；1.6 MB 镜像可放入 legacy 槽，但永远不能放入 revc 槽。
  - 跨布局必须执行明确的串行迁移，绝不能用应用 OTA。
- **芯片白名单。** M0 仅允许 `esp32c3`。
- **manifest 文件。** 恰好一项，`path` 必须为 `app.bin`（不允许 bootloader、
  分区表或 merged 镜像）；`sha256` 是上传 app.bin 全部字节的 64 位小写十六进制；
  `size` 是槽容量范围内的正安全整数；`url` 必须精确为同源相对路径
  `/device/v1/ota/files/<release_id>/app.bin`。路径穿越（`..`）、百分号编码穿越、
  绝对/协议相对 URL、查询、fragment 和反斜杠全部拒绝（`invalid_file_url`）。
- **身份。** `release_id` 为 1–127 个 `[a-z0-9._-]` 字符，首字符为字母数字且不含
  `..`（它会嵌入文件 URL）。`board_id`/`device_id` 遵循设计 §6.1 的
  `/^[a-z0-9][a-z0-9-]{0,47}$/`（OTA 设备是 C3 网关，不使用带斜杠的传感器 ID）。
  `boot_id` 恰好为 16 个小写十六进制字符。
- **SemVer。** 使用官方语法，核心部分 ≤ 2^31−1（C int 安全），总长度 ≤ 255。
  始终数值比较而非字典序（`1.10.0 > 1.9.0`）；预发布标识符按数值比较且不丢失浮点
  精度；构建元数据不影响优先级。
- **激活。** `activation_id` 是规范小写 RFC 9562 UUID（版本 1–8，variant
  8/9/a/b）。兼容目标首次激活时 `expected_active_version` 为 `null`，否则为当前
  active 版本。
- **配置 schema 范围。** `config_schema_min`/`max` 是 [1, 65535] 内的整数，且
  min ≤ max。
- **报告。** `status` ∈ `downloading | pending_verify | applied | failed |
  rolled_back`；槽为 `ota_0`/`ota_1`；`code` 为 SCREAMING_SNAKE（≤ 64 字符）；
  `detail` ≤ 1024 字符且不含控制字符（允许 tab/LF/CR）；`timestamp_ms` 为 null 或
  非负安全整数；可选 `schema_version` 必须为 1；忽略未知字段（设计 §6.2）。
- **输入上限。** JSON 文本上限：manifest 65536 字符、激活 8192、报告 16384；
  超出返回 `invalid_input`。允许开头一个 UTF-8 BOM。

## 用法

```ts
import { parseApplicationManifest, compatibilityKey } from "@revc/contracts";

const manifest = parseApplicationManifest(manifestJsonString); // 抛出 ContractError
const key = compatibilityKey(manifest, manifest.artifact_type);
// "application:esp32c3:revc-v1:legacy-c3-4m-v1"
```

本包从 TypeScript 源码消费（`exports` → `./src/index.ts`）；使用 `tsx` 运行消费方
（或使用 Node ≥ 23 的类型剥离）。

## 命令

```sh
# 在 packages/contracts 中运行（或：npm test -w @revc/contracts）
node --test "test/*.test.ts"     # 89 个测试
npm run typecheck                # tsc --noEmit -p tsconfig.json（需安装 devDependencies）
```

测试在 Node ≥ 22.20 上通过内置 TypeScript 类型剥离使用 `node:test`（已在
Node 24.19.0 验证）。所有夹具使用合成哈希/ID；不含真实凭据或固件镜像。

## 依赖策略

无运行时依赖。`typescript@^5.9` 和 `@types/node@^24` 仅为 devDependencies；根工作区
安装由 apps worker（OpenCode）负责，本包从不在仓库根目录执行 `npm install`。

## 许可证

版权所有 (c) 2026 不知名网页。保留所有权利。[项目许可证](../../LICENSE)。
