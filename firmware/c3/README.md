# ESP32-C3 RevC 网关固件

语言：**中文** | [English](./README.en.md)

本模块是 RevC ESP32-C3 网关固件，包含 Modbus RTU 采集、MQTT 5 遥测、设备状态、USB 维护 RPC、应用 OTA、配置存储和启动回滚确认。

相关文档：[项目使用说明书](../../docs/项目使用说明书.md) · [部署说明书](../../docs/部署说明书.md) · [项目设计文档](../../docs/项目设计文档.md) · [文档索引](../../docs/README.md)

当前验收边界：0.1.33 曾在真实 C3 上完成跨版本升级并恢复遥测；0.1.34 仍是本地候选材料，实机应用待验证。2026-11-27 的前端与控制台历史化发布未改变固件，不能据此更新设备版本结论。实机 RS485 原始帧、完整五端点现场验收和长期稳定性仍未关闭。

## 首次构建

安装并激活 **ESP-IDF 6.1** 环境（含 ESP32-C3 工具链）。Windows 使用安装器提供的 ESP-IDF PowerShell。准备与 ESP-IDF 6.1 兼容的 ESP-MQTT 源码目录，确认目录内有 `include/mqtt_client.h`。在该终端切换到仓库根目录，将占位路径替换为组件绝对路径后执行。若终端只提供 `Invoke-idfpy`，可用它替换 `idf.py`。

```powershell
idf.py --version
idf.py -C firmware/c3 set-target esp32c3
idf.py -C firmware/c3 -D "REVC_MQTT_COMPONENT_DIR=C:/path/to/esp-mqtt" build
python -m esptool --chip esp32c3 image-info .\firmware\c3\build\esp32c3_ota.bin
Get-FileHash -Algorithm SHA256 .\firmware\c3\build\esp32c3_ota.bin
```

Linux 在 ESP-IDF 安装目录执行 `. ./export.sh`，回到仓库根目录运行同样的 `idf.py` 命令。`set-target` 用于首次初始化，会清理构建目录并重建 `sdkconfig`。已有工程先保留需要的构建配置。同一目标上的增量构建直接运行 `build`。

仓库随附的 `sdkconfig` 设为 `0.1.32`，从 `sdkconfig.defaults` 新生成的配置设为 `0.1.21`。两者均使用 4 MiB Flash 和 `partitions.csv`（`legacy-c3-4m-v1`）。出包前在本次构建配置中核定 `CONFIG_APP_PROJECT_VER`、分区表和回滚支持。用镜像信息确认实际芯片及内嵌应用版本，记录 SHA-256，并核对 `build/flasher_args.json` 对应本次构建。配置依据见 [sdkconfig](./sdkconfig) 和 [sdkconfig.defaults](./sdkconfig.defaults)。

当前配置启用 `CONFIG_FW_M1_ACQUISITION`。省略 ESP-MQTT 组件时，本机 ESP-IDF v6.1 构建在 `main.c` 报 `unknown type name 'atomic_uint'`。通过上面的组件路径同时构建 USB 维护和 MQTT 运行支持。固件编译与 MQTT 现场验收分别记录。构建开关见 [CMakeLists.txt](./CMakeLists.txt) 和 [main/CMakeLists.txt](./main/CMakeLists.txt)。

## 首次串口烧录与端口选择

先确认板卡为 ESP32-C3 RevC、Flash 为 4 MiB，断开负载。若板卡已有部署，先核对现有分区布局并按现场流程备份。下列 `COMx` 和 `COMy` 均为占位符，用 Windows 设备管理器观察逐根插拔数据线时出现的端口，再填入确认过的实际端口。关闭占用该端口的其他程序。

| 接口 | 本固件中的用途 |
| --- | --- |
| 芯片原生 USB Serial/JTAG（GPIO18/19） | 板卡引出该接口时，可选作芯片串口烧录口，也是本固件的二进制维护 RPC 入口。 |
| UART0（板载或外接 USB 转串口） | 文本启动日志。板卡的接线和下载模式支持时，也可从该口烧录。当前固件未在 UART0 上实现维护 RPC。 |
| UART1 / J7、J9、J11 | Modbus RS485 传感器总线。 |

在激活的 ESP-IDF 终端从仓库根目录执行首次烧录。`flash` 使用构建产物中的偏移写入 bootloader、分区表和应用等镜像。核对烧录成功，再通过 UART0 观察 `boot: fw=... board=... layout=...` 和 `maintenance RPC ready (USB Serial/JTAG)`。没有已提交配置的新板会提示 `no committed config: factory/maintenance boot`。找不到下载口时，核对数据线和驱动，并按实际板卡说明进入下载模式。

```powershell
idf.py -C firmware/c3 -p COMx flash
idf.py -C firmware/c3 -p COMy monitor
```

## USB RPC 配置与读回

使用连接到**原生 USB Serial/JTAG** 的维护客户端。应用运行时处理带 CRC 的二进制帧。请求帧以 `5A 48`、版本 `01` 和请求 flags `00` 开头，后接 4 字节小端 JSON 长度、UTF-8 JSON（最多 4096 字节）及 4 字节小端 IEEE CRC32。CRC 覆盖版本至 JSON 末尾。首个只读探测的 JSON 载荷可以是 `{"op":"hello"}`。`hello` 返回 `ok`、`fw`、`layout`、`boot_id`、`cfg_rev`、`key_set`、`nonce` 和 `caps` 等字段。帧格式及实际请求和响应见 [rpc_frame.h](./main/rpc_frame.h) 和 [maint_rpc.c](./main/maint_rpc.c)。

1. 先执行 `hello`。只有 `key_set=false` 的设备可以用 `provision.key` 进行一次性初始化，将本地保管的 32 字节维护密钥编码为 64 个十六进制字符，填入 `p.key`。初始化后再取一次 `hello`。用维护密钥对新取得的 `nonce:boot_id` 计算 HMAC-SHA256，使用 `auth` 的 `p.hmac` 提交 64 个十六进制字符表示的摘要。认证细节见 [maint_auth.c](./main/maint_auth.c)。
2. 已认证后用 `config.get` 读当前配置。未提交配置时返回 `{"ok":1,"cfg":null}`。首次配置或修改时，向 `config.stage` 的 `p.blob` 传入**配置 JSON 字符串**。配置体最多 2400 字节，`schema_version` 为 `1`，`revision` 必须大于已提交版本，板卡、芯片和分区布局需与设备匹配。字段和校验见 [fw_config.h](./main/fw_config.h) 和 [fw_config.c](./main/fw_config.c)。
3. 写入请求使用 `id`、`op`、`p` 三个字段。`id` 用不超过 40 个字符的唯一字符串，例如 UUID。确认 `config.stage` 返回 `ok:1` 和预期 `rev` 后执行 `config.commit`，并核对提交响应中的 `rev` 和 `reboot_required:1`。提交结果不明时先读回版本。设备经 `reboot` 或现场重启后应用新配置。
4. 重连后再执行 `hello` 和 `auth`，使用 `config.get` 读已提交的脱敏配置，使用 `status.get` 查运行状态。比较 `hello.cfg_rev` 与 `config.get` 的 `cfg.revision` 是否与预期一致。`config.get` 不返回密钥、密码或 token 原文，部分站点标识和地址仍需按私有数据处理。配置摘要超出固件的响应缓冲区时，`config.get` 会返回 `e:"internal"`。此时仍可用 `hello.cfg_rev` 核对已提交版本。

本仓库未提供通用 USB 配置 CLI 或现成网页配置入口。`config.set`、`session.*`、`profiles.*`、`rs485.*` 和 `logs.subscribe` 不在当前固件分发表中，实际支持项以 `hello.caps` 为准。`revc-ota` 的 `pack`、`publish`、`activate` 和 `status` 管理 OTA 发布，不提供串口配置。命令范围见 [OTA CLI README](../../tools/ota-cli/README.md)。

## 目录

| 路径 | 用途 |
| --- | --- |
| `main/bus_*` | Modbus 总线准入、调度、UART 与 CRC |
| `main/sensor_profile.c` | 传感器驱动和量程/修正语义 |
| `main/telemetry_*` | 捕获、JSON、投递、QoS 与发送队列 |
| `main/gateway_*` | MQTT 5 会话、状态线格式和发送泵 |
| `main/ota_*`、`manifest.c` | OTA 状态机、manifest 与报告 |
| `main/maint_*`、`rpc_frame.c` | USB framed maintenance RPC |
| `host_tests/` | 主机侧 C17 测试和独立 Node/Python 校验 |

## 分区与 OTA

| 布局 | 应用槽 | 说明 |
| --- | ---: | --- |
| `legacy-c3-4m-v1` | 2031616 字节 | 基线兼容布局，无 storage 分区 |
| `revc-4m-v1` | 1572864 字节 | 双 OTA 槽与 storage 分区 |

两个布局的 active 指针不通用。禁止跨布局直接 App OTA；迁移必须走单独审核的串行流程。不得把 merged 整片镜像、bootloader 或分区表当作应用 OTA 工件。

启用 bootloader rollback 后，新启动的应用先保持 pending，只有应用完成自检并调用有效确认后才取消回滚。设备须在下载、校验、重启与确认后报告 `applied`。逐台核对回报和有效遥测，见 [OTA 升级操作手册](../../docs/OTA升级操作手册.md)。

设备已联网却未开始 OTA 时，用维护 RPC `status.get` 检查时钟可信状态。按设计文档的 USB 维护会话检查 SNTP，或使用已认证的 `time.set` 授时，再核对 OTA 状态。相关流程见 [项目设计文档](../../docs/项目设计文档.md)。

## 主机测试

从仓库根目录在 Windows PowerShell 中运行。准备 `PATH` 上可运行的 Python 3（命令名 `python`）及能编译并链接 Windows 可执行文件的主机 C17 编译器。该脚本依次查找有效的 `-Zig` 路径、有效的 `$env:HOST_CC` 路径，再从 `PATH` 查找 `zig.exe`、`gcc.exe`、`clang.exe`、`cc.exe`。Zig 通过 `zig cc` 调用，GCC 建议 8 或更新，GCC/Clang 使用 GNU 风格命令行参数。按本机获准的 PowerShell 脚本执行策略运行。

```powershell
python --version
powershell -NoProfile -File .\firmware\c3\host_tests\run_host_tests.ps1
```

编译器不在 `PATH` 时，可先设置 `$env:HOST_CC = 'C:\path\to\zig.exe'`，或给脚本追加 `-Zig 'C:\path\to\zig.exe'`。命令会打印编译器及版本，并生成 `firmware/c3/build/host_tests/test_portable.exe`。当前版本的完整成功输出应包含以下行。

```text
COMPILE_EXIT=0
292 checks, 0 failed
RUN_EXIT=0
all vectors agree with zlib/hexl reference implementations
VECTORS_EXIT=0
HOST TESTS: PASS
```

找不到编译器时脚本退出码为 `2`。若有 `VECTORS_SKIPPED`，即使最终显示 `HOST TESTS: PASS`，也只完成了 C 检查。安装 Python 3 后重跑，或用 `python .\firmware\c3\host_tests\check_vectors.py` 单独验证黄金向量。各 `host_tests/*/run.cmd` 是独立套件，所需工具以各脚本为准。入口见 [run_host_tests.ps1](./host_tests/run_host_tests.ps1)。

这套脚本覆盖可移植 C17 逻辑和 Python 参考向量。目标构建、串口烧录、USB 配置生效、RS485、MQTT、OTA 和长期稳定性各有独立验收。

OTA 客户端要求可信时间和配置的 CA。收到 3xx 时按端点配置或服务故障排查，客户端禁用自动跳转。生产加固配置尚待目标构建与测试板验收。 [OTA 时序](../../docs/architecture.md#c3-ota)

## 生产烧录加固（Secure Boot 与 Flash Encryption）

交付设备的专用构建在 `sdkconfig.defaults` 之上叠加 [`sdkconfig.prod`](./sdkconfig.prod)：

```bash
SDKCONFIG_DEFAULTS="sdkconfig.defaults;sdkconfig.prod" idf.py build
```

- `CONFIG_SECURE_BOOT`（V2，RSA）：bootloader 与应用镜像强制签名校验，未签名镜像拒绝启动。
- `CONFIG_SECURE_FLASH_ENC_ENABLED`（Release 模式）：闪存内容加密存储，UART 下载模式降级为密文只读。
- `CONFIG_NVS_SEC_KEY_PROTECT_USING_EFUSES`：NVS 密钥由 eFuse 派生，无需 nvs_keys 分区，`legacy-c3-4m-v1` / `revc-4m-v1` 布局不变，服务器端 LAYOUTS 槽容量约束不受影响。
- 签名私钥用 `espsecure.py generate-signing-key` 离线生成与保管，仅在生产签名机加载；仓库与常规构建机不保存任何私钥。
- eFuse 烧录不可逆：先在测试设备完成完整 OTA 验收再执行生产烧录。已出厂的未加固设备无法远程补烧，只能返厂串口处理——这是安全审查 H-4/M-5 的处置边界，评估存量设备时按此执行。

## 安全与改动边界

- 不在源码、构建目录或文档中保存 Wi-Fi、MQTT、TLS、设备 token 或私钥。
- 不用日志输出完整凭据、设备备份或原始抓包。
- 发布前必须核对分区布局、应用槽容量、manifest 大小和 SHA-256。
- 修改本模块源码后必须复跑主机测试、目标构建和对应硬件验收；文档更新本身不改变固件行为。

## 许可证

版权所有 (c) 2026 不知名网友。保留所有权利。[LICENSE](../../LICENSE)。
