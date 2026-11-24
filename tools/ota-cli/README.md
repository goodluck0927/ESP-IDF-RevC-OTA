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

使用 Node.js 22.20 或更新版本，从仓库根目录在 POSIX shell 中执行示例。先构建应用固件，后续命令在同一个 shell 中执行。按实际环境填写 HTTPS origin 和受限的服务令牌文件路径。[C3 构建说明](../../firmware/c3/README.md)

```sh
npm ci
revc_origin='https://ota.example.invalid'
revc_token_file='/secure/path/service.token'
revc_image=firmware/c3/build/esp32c3_ota.bin
```

```sh
npm run ota -- pack \
  --image "$revc_image" \
  --release-id rel-example \
  --version 1.2.3 \
  --chip esp32c3 \
  --board-id revc-v1 \
  --partition-layout legacy-c3-4m-v1 \
  --out rel-example.manifest.json
```

`pack --dry-run` 与 `--out` 不能同时使用：dry-run 不写任何文件，会直接报 `ARG_INVALID` 退出。预检时省略 `--out`（manifest JSON 仍会打印），确认无误后再去掉 `--dry-run` 写盘。

```sh
npm run ota -- publish \
  --manifest rel-example.manifest.json \
  --image "$revc_image" \
  --base-url "$revc_origin" \
  --token-file "$revc_token_file"
```

先查询同一兼容目标的 active 并记录当前版本作为基线。只有服务明确返回 `ACTIVE_NOT_FOUND` 时才填 `null`。CLI 省略基线时会默认 `null`，因此保留该参数。记录生成的 UUID 并用它查询本次尝试。

```sh
npm run ota -- status active \
  --chip esp32c3 \
  --board-id revc-v1 \
  --partition-layout legacy-c3-4m-v1 \
  --base-url "$revc_origin" \
  --token-file "$revc_token_file"
```

激活前先把 `revc_baseline` 改为查询返回的版本。每次尝试只执行一次 UUID 赋值。

```sh
revc_baseline='1.2.2'
revc_activation_id=$(node -p 'require("node:crypto").randomUUID()')
printf '%s\n' "$revc_activation_id"
npm run ota -- activate \
  --release-id rel-example \
  --activation-id "$revc_activation_id" \
  --expected-active-version "$revc_baseline" \
  --chip esp32c3 \
  --board-id revc-v1 \
  --partition-layout legacy-c3-4m-v1 \
  --base-url "$revc_origin" \
  --token-file "$revc_token_file"
```

## 状态查询示例

两条查询都是只读 GET，可反复执行：

```sh
npm run ota -- status active \
  --chip esp32c3 \
  --board-id revc-v1 \
  --partition-layout legacy-c3-4m-v1 \
  --base-url "$revc_origin" \
  --token-file "$revc_token_file"
```

返回当前 active 的 `release_id`、`version`、兼容目标、`activation_id` 和激活时间。激活或回退前必须先查它，把返回的版本作为 `--expected-active-version` 的 CAS 基线。

```sh
npm run ota -- status activation \
  --activation-id "$revc_activation_id" \
  --base-url "$revc_origin" \
  --token-file "$revc_token_file"
```

返回该编号激活请求的服务端记录（状态、release、版本、`previous_version`、时间）。激活超时、断线或响应不可解析（结果未知）时，只用同一 `activation_id` 查询收敛；换成新编号重试会破坏幂等并可能造成双重指针移动。设备尝试 ID 与激活 ID 是两个编号：前者在设备报告里，用网页 OTA 页的设备报告查询，本 CLI 不代查。

## 用已有镜像回退指针

固件一般拒绝对低版本做 OTA，因此本流程只把服务端 active 指回一个已存储、已验证的发布，让尚未升级或已回滚的设备拿到它；已运行更高版本的设备不受影响。逐条复制执行，替换示例值：

```sh
# 1. 查当前 active，记下返回的 version 作为 CAS 基线
npm run ota -- status active \
  --chip esp32c3 --board-id revc-v1 --partition-layout legacy-c3-4m-v1 \
  --base-url "$revc_origin" --token-file "$revc_token_file"
```

把 `revc_rollback_baseline` 填为上一步查到的版本，指定已存储且通过验证的旧发布，记录新生成的 UUID。

```sh
revc_rollback_baseline='1.2.3'
revc_rollback_id=$(node -p 'require("node:crypto").randomUUID()')
printf '%s\n' "$revc_rollback_id"
npm run ota -- activate \
  --release-id rel-known-good \
  --activation-id "$revc_rollback_id" \
  --expected-active-version "$revc_rollback_baseline" \
  --chip esp32c3 --board-id revc-v1 --partition-layout legacy-c3-4m-v1 \
  --base-url "$revc_origin" --token-file "$revc_token_file"
```

用同一个 UUID 查询回退记录，再确认 active 指针。

```sh
npm run ota -- status activation \
  --activation-id "$revc_rollback_id" \
  --base-url "$revc_origin" --token-file "$revc_token_file"

npm run ota -- status active \
  --chip esp32c3 --board-id revc-v1 --partition-layout legacy-c3-4m-v1 \
  --base-url "$revc_origin" --token-file "$revc_token_file"
```

要求：旧发布仍在服务端处于可下发状态；`--expected-active-version` 填第 1 步查询到的当前版本（首次才可用 `null`）；`--activation-id` 必须是全新的 UUID，不得复用任何历史编号；兼容目标与原发布一致。第 2 步返回 409 `ACTIVATION_VERSION_CONFLICT` 说明基线已过期，指针未被本请求移动，重查 active 后再评估；若结果未知（超时/断线），只查询同一编号收敛。完成后在网页 OTA 页按设备 ID 逐台核对报告和遥测。

## 选项与安全边界

- `--base-url` 必须是纯 origin；生产只允许 HTTPS。明文 HTTP 只能配合 `--dev` 且目标为回环地址。
- service token 由 `--token-file` 读取，不接受或输出 token 原文。token 文件权限必须受限。
- `--dry-run` 只执行本地校验和命令预览，不发送请求、不写 manifest。它不能与 `pack --out` 同时使用。
- `--activation-id` 必须由操作员生成并全程保持不变。超时后只用同一 ID 查询，不自动换 ID 重试。
- `--expected-active-version` 必须来自当前 active 查询；首次激活才可显式使用 `null`。
- 发布成功只代表候选内容已存储，激活成功只代表指针移动，设备完成以 `applied` 报告为准。

## 测试

```sh
npm run ota:help
npm run ota:typecheck
npm run ota:test
npm run ota:demo
```

CLI 会严格解析参数、拒绝未知选项、校验 URL 与 UUID，并从输出中脱敏 service token。

## 许可证

版权所有 (c) 2026 不知名网页。保留所有权利。[项目许可证](../../LICENSE)。
