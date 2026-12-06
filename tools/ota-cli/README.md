# revc-ota 发布 CLI

语言：**中文** | [English](./README.en.md)

`@revc/ota-cli` 用于打包、发布和激活 ESP32-C3 应用镜像，以及查询服务端 active 指针和激活记录。编译和串行维护见 [C3 固件说明](../../firmware/c3/README.md)。

相关文档：[OTA 升级操作手册](../../docs/OTA升级操作手册.md) · [固件版本升级记录](../../docs/版本升级记录.md) · [文档索引](../../docs/README.md)。2026-11-27 前端发布未包含固件，不能用它替代本工具的发布、激活或设备验收记录。

## 生成 manifest 并发布

使用 Node.js 22.20 或更新版本。在仓库根目录的同一 POSIX shell 中依次执行。按本次构建修改版本和兼容目标，填入 OTA 服务的 HTTPS origin 和受限令牌文件路径。令牌仅供服务端操作环境使用。

OTA 服务使用私有 CA 时，在启动 CLI 的同一 shell 设置 `NODE_EXTRA_CA_CERTS`，指向获准使用的 PEM 格式 CA 文件。CLI 继续使用 Node.js 的证书和主机名校验。

```sh
npm ci
revc_origin='https://ota.example.invalid'
revc_token_file='/secure/path/service.token'
revc_image='firmware/c3/build/esp32c3_ota.bin'
revc_target='legacy-c3-4m-v1'
```

```sh
npm run ota -- pack --image "$revc_image" --release-id rel-example --version 1.2.3 \
  --chip esp32c3 --board-id revc-v1 --partition-layout "$revc_target" \
  --out rel-example.manifest.json
npm run ota -- publish --manifest rel-example.manifest.json --image "$revc_image" \
  --base-url "$revc_origin" --token-file "$revc_token_file"
```

`pack` 检查 ESP 镜像头和应用描述符的芯片与版本，并计算大小与 SHA-256。仅预检时去掉 `--out`，加上 `--dry-run`。`publish` 成功后工件入库，设备仍遵循原 active。`--dry-run` 仅本地检查，不发送网络请求或写出 manifest。明文 HTTP 仅可用于带 `--dev` 的本机回环。

## 查询与激活

先读取目标的 active。

```sh
npm run ota -- status active --chip esp32c3 --board-id revc-v1 --partition-layout "$revc_target" \
  --base-url "$revc_origin" --token-file "$revc_token_file"
```

把 `revc_baseline` 改为返回的版本，作为比较并交换（CAS）的前置条件。仅当服务明确返回 `ACTIVE_NOT_FOUND` 时填写 `null`。经核准开始一次新尝试时生成一个编号，保存该编号供查询和恢复。

```sh
revc_release='rel-example'
revc_baseline='1.2.2'
revc_activation_id=$(node -p 'require("node:crypto").randomUUID()')
printf '%s\n' "$revc_activation_id"
npm run ota -- activate --release-id "$revc_release" --activation-id "$revc_activation_id" \
  --expected-active-version "$revc_baseline" --chip esp32c3 --board-id revc-v1 \
  --partition-layout "$revc_target" --base-url "$revc_origin" --token-file "$revc_token_file"
```

查询该次激活记录，再执行上面的 `status active` 核对当前指针。

```sh
npm run ota -- status activation --activation-id "$revc_activation_id" \
  --base-url "$revc_origin" --token-file "$revc_token_file"
```

超时、断线或响应无法解析时，保留原编号并查询。结果未知期间暂停提交。收到 409 时，本请求未移动指针。查原激活记录及当前 active，核清冲突后再决定是否有必要发起新的操作。设备报告使用单独的尝试 ID。逐台核对 `applied` 和遥测见 [OTA 升级操作手册](../../docs/OTA升级操作手册.md)。

## 恢复服务端指针

复用上面的查询和激活命令。将 `revc_release` 改为同一兼容目标中已存储、已验证的恢复版本对应的发布 ID，重新查询当前版本作为 `revc_baseline`。为这次独立操作生成一个新编号。完成后复查本次激活记录和 active，再按手册核对设备。C3 只会安装高于当前运行版本的候选镜像，已升级设备的恢复需要另行处理。

## 本机验证

```sh
npm run ota:help
npm run ota:typecheck
npm run ota:test
npm run ota:demo
```

测试与演示使用本机隔离端点和合成工件。命令选项以 [CLI 实现](./src/cli.ts) 为准。

操作前检查：镜像和 manifest 来自同一次构建；芯片、板卡、分区布局、内嵌版本、大小与 SHA-256 已核对；当前 active 与计划范围已知；恢复版本与现场接手方案已准备。发布成功只是入库，激活成功只是移动指针；设备必须回报 `applied` 并恢复有效遥测才可判定完成。

结果未知时用原 `activation_id` 查询，不得立刻重试。收到版本或编号冲突时先核对记录。回退服务端指针不等于设备自动回滚；已运行较高版本的设备需按手册另行恢复。记录只保留脱敏编号、状态和时间，不保存令牌、真实地址或原始日志。

发布前按 [运维验收与恢复](../../docs/operations.md#按链路验收) 检查 OTA 单独链路并准备测试设备。CLI 使用服务端授权配置，设备回报另行核对。

## 许可证

版权所有 (c) 2026 不知名网友。保留所有权利。[LICENSE](../../LICENSE)。
