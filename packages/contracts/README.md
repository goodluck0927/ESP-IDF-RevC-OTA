# @revc/contracts

语言：**中文** | [English](./README.en.md)

共享 TypeScript 类型和运行时校验器，覆盖 C3 应用 OTA、网关遥测、设备清单和状态快照。校验器无运行时依赖和 I/O，解析时返回规范化的冻结副本。OTA manifest 与激活请求对未知字段报错，设备报告允许扩展字段。协议背景见 [项目设计文档](../../docs/项目设计文档.md)。

相关文档：[项目设计文档](../../docs/项目设计文档.md) · [文档索引](../../docs/README.md)。2026-11-27 前端发布未改变本包契约；修改契约时必须先更新测试，再同步固件、后端和网页。

## 导出入口

| 范围 | 常用导出 |
| --- | --- |
| OTA | `parseApplicationManifest`、`parseActivationRequest`、`parseOtaReport` |
| 兼容和版本比较 | `parseCompatibilityTarget`、`compatibilityKey`、`PARTITION_LAYOUTS`、`parseSemVer`、`compareSemVer` |
| MQTT | `parseGatewayEnvelope`、`gatewayMqttRoute`、`parseGatewayTelemetryAtTopic`、`parseGatewayInventoryAtTopic`、`parseGatewayStatusAtTopic` |

解析失败抛出 `ContractError`。完整导出及类型见 [src/index.ts](./src/index.ts)。

## 关键校验规则（M0 范围）

- **制品类型。** 只允许 `application`。显式拒绝 `profile_bundle`
  （`unsupported_artifact_type`）。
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

设备 OTA 报告必填 `attempt_id`。`code` 和 `detail` 可省略或传 `null`。

Fastify schema v3 按 `(device_id, attempt_id, status)` 持久化并去重回报。解析器负责校验单条输入，授权、发布兼容校验和去重由服务端完成。 [报告接口实现](../../apps/monitor-server/src/device-api.ts)

## 用法

```ts
import { parseApplicationManifest, compatibilityKey } from "@revc/contracts";

const manifest = parseApplicationManifest(manifestJsonString); // 抛出 ContractError
const key = compatibilityKey(manifest, manifest.artifact_type);
// "application:esp32c3:revc-v1:legacy-c3-4m-v1"
```

本包从 TypeScript 源码消费（`exports` → `./src/index.ts`）；使用 `tsx` 运行消费方
（或使用 Node.js 22.20 及以上版本的内置类型剥离）。

## 验证

从仓库根目录使用 Node.js 22.20 或更新版本。类型检查需要已安装工作区依赖。测试使用合成工件信息和消息。

```sh
npm test -w @revc/contracts
npm run typecheck -w @revc/contracts
```

变更流程：先写能失败的合成用例，再修改类型或校验器；同步更新设计文档和消费方测试；不得用宽松转换或删除未知字段检查来绕过失败。测试通过只代表契约一致，不代表实机 OTA、遥测或历史库已验收。

## 许可证

版权所有 (c) 2026 不知名网友。保留所有权利。[LICENSE](../../LICENSE)。
