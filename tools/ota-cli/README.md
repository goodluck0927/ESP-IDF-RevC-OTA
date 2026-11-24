# revc-ota 发布 CLI

语言：**中文** | [English](./README.en.md)

`@revc/ota-cli` 是应用 OTA 的软件侧发布命令行工具。它完成 manifest 生成与校验、候选版本上传、active 指针激活和状态查询，不执行串口刷写或固件编译。

相关文档：[项目使用说明书](../../docs/项目使用说明书.md) · [部署说明书](../../docs/部署说明书.md) · [项目设计文档](../../docs/项目设计文档.md)

## 命令

```text
revc-ota pack
revc-ota publish
revc-ota activate
revc-ota status activation
revc-ota status active
```

| 命令 | 作用 |
| --- | --- |
| `pack` | 从真实应用 `app.bin` 生成并校验 manifest |
| `publish` | 上传 manifest 与 `app.bin`，服务端存储但不激活 |
| `activate` | 按显式 `activation_id` 和 CAS 条件移动 active 指针 |
| `status activation` | 查询某个激活请求的收敛结果 |
| `status active` | 查询兼容目标当前 active 版本 |

## 使用示例

以下均为占位符，不包含真实地址或凭据：

```sh
npm run ota -- pack \
  --image build/app.bin \
  --release-id rel-example \
  --version 1.2.3 \
  --chip esp32c3 \
  --board-id revc-v1 \
  --partition-layout legacy-c3-4m-v1 \
  --out rel-example.manifest.json

npm run ota -- publish \
  --manifest rel-example.manifest.json \
  --image build/app.bin \
  --base-url https://<ota-host> \
  --token-file /secure/path/service.token

npm run ota -- activate \
  --release-id rel-example \
  --activation-id <uuid> \
  --expected-active-version 1.2.2 \
  --chip esp32c3 \
  --board-id revc-v1 \
  --partition-layout legacy-c3-4m-v1 \
  --base-url https://<ota-host> \
  --token-file /secure/path/service.token
```

## 选项与安全边界

- `--base-url` 必须是纯 origin；生产只允许 HTTPS。明文 HTTP 只能配合 `--dev` 且目标为回环地址。
- service token 由 `--token-file` 读取，不接受或输出 token 原文。token 文件权限必须受限。
- `--dry-run` 只执行本地校验和命令预览，不发送请求、不写 manifest。
- `--activation-id` 必须由操作员生成并全程保持不变。超时后只用同一 ID 查询，不自动换 ID 重试。
- `--expected-active-version` 必须来自当前 active 查询；首次激活才可显式使用 `null`。
- 发布成功只代表候选内容已存储，激活成功只代表指针移动，设备完成以 `applied` 报告为准。

## 测试

```sh
npm run ota:typecheck
npm run ota:test
npm run ota:demo
```

CLI 会严格解析参数、拒绝未知选项、校验 URL 与 UUID，并从输出中脱敏 service token。

## 许可证

版权所有 (c) 2026 不知名网页。保留所有权利。[项目许可证](../../LICENSE)。
