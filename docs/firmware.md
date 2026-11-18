# ESP32-C3 固件构建与测试

RevC 固件的已验证工具链为 ESP-IDF 6.1，目标为 `esp32c3`。下面的路径相对于仓库根目录。构建与验收版本见 [项目总结](project-status.md)。

## OTA 基线与 M1 构建

在已加载 ESP-IDF 环境的 PowerShell 中执行。仓库现有 `sdkconfig` 选择 legacy 布局，并默认关闭 M1 采集。该命令生成独立目录的基线产物。

```powershell
idf.py -C firmware/c3 -B firmware/c3/build/ota-baseline build
```

M1 MQTT 使用已解析依赖的外部 ESP-MQTT `1.1.0` 源目录。设置 `$env:REVC_MQTT_COMPONENT_DIR` 为包含 `include/mqtt_client.h` 的组件根目录。从基线复制一份配置到独立构建目录，在副本中启用 `CONFIG_FW_M1_ACQUISITION=y`、`CONFIG_MQTT_PROTOCOL_5=y`、`CONFIG_MQTT_MSG_ID_INCREMENTAL=y`。需要指定发布候选版本时设置 `CONFIG_APP_PROJECT_VER_FROM_CONFIG=y` 和 `CONFIG_APP_PROJECT_VER`，并在打包前用镜像工具核对实际内嵌版本。

```powershell
$target = Join-Path $PWD 'firmware/c3/build/m1-release'
New-Item -ItemType Directory -Force -Path $target | Out-Null
Copy-Item firmware/c3/sdkconfig (Join-Path $target 'sdkconfig')
# 在副本中设置上述 M1 和候选版本选项，再执行构建。
idf.py -C firmware/c3 -B "$target/idf" "-DSDKCONFIG=$target/sdkconfig" "-DREVC_MQTT_COMPONENT_DIR=$env:REVC_MQTT_COMPONENT_DIR" build
```

App OTA 候选文件为构建目录中的 `esp32c3_ota.bin`。检查目标芯片、内嵌版本、镜像校验和及 SHA-256，并在打包时核对板型和布局。整片镜像、bootloader 和分区表分别用于串口恢复场景。实际发布步骤见 [OTA CLI](ota-cli.md)。

| 布局 | 配置文件 | 槽起始地址 | 单槽上限 |
| --- | --- | --- | --- |
| `legacy-c3-4m-v1` | `partitions.csv` | `0x20000` / `0x210000` | `0x1F0000`（2,031,616 字节） |
| `revc-4m-v1` | `partitions-revc.csv` | `0x20000` / `0x1A0000` | `0x180000`（1,572,864 字节） |

两个布局具有独立 active 指针。跨布局迁移走明确的串口迁移及备份流程。legacy NVS 为 24 KiB，OTA 状态与配置共享相应预算，关联实现见 `firmware/c3/main/ota_state.h`。

## 主机复跑入口

M0 在 PowerShell 中运行 `powershell -NoProfile -File firmware/c3/host_tests/run_host_tests.ps1`。准备可用的 clang 兼容 C17 编译器和 Python，或用 `HOST_CC` / `-Zig` 指定编译器。该脚本执行便携固件测试和 Python CRC/帧向量交叉校验。

M1 在 Visual Studio x64 Developer Command Prompt 中从仓库根目录执行。跨语言检查使用项目 Node 环境。

```bat
firmware\c3\host_tests\run_modbus_w2.cmd
firmware\c3\host_tests\run_w3.cmd
firmware\c3\host_tests\telemetry_json\run.cmd
firmware\c3\host_tests\telemetry_capture\run.cmd
firmware\c3\host_tests\telemetry_delivery\run.cmd
firmware\c3\host_tests\telemetry_pipeline\run.cmd
firmware\c3\host_tests\gateway_status_wire\run.cmd
firmware\c3\host_tests\gateway_send_pump\run.cmd
firmware\c3\host_tests\gateway_mqtt_runtime\run.cmd
```

每行是独立入口，均应返回 0。模拟器的使用及向量见 [Modbus 模拟器](../tools/modbus-simulator/README.md)。健康周期准入和隔离窗口仍使用待现场校准的线时数据，实机验收条件看项目总结。
