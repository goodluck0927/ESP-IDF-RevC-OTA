# ESP32-C3 固件构建与测试

RevC 固件的已验证工具链为 ESP-IDF 6.1，目标为 `esp32c3`。下面的路径相对于仓库根目录。构建与验收版本见 [项目总结](project-status.md)。

## 当前 M1/MQTT 构建

在已加载 ESP-IDF 6.1 环境的 PowerShell 中执行。当前 tracked `sdkconfig` 是 `0.1.30`，启用 M1 采集、主任务栈 16384、MQTT 5 和递增 packet id；`sdkconfig.defaults` 保留 `0.1.21` 基线并承载同一关键开关。M1 目标构建必须把 `$env:REVC_MQTT_COMPONENT_DIR` 指向包含 `include/mqtt_client.h` 的 ESP-MQTT `1.1.0` 组件根目录。

```powershell
$env:REVC_MQTT_COMPONENT_DIR = "<esp-mqtt-component-dir>"
idf.py -C firmware/c3 -B firmware/c3/build/m1 build
```

发布候选使用独立构建目录和配置副本，避免改动工作区配置。构建脚本必须在副本中写入候选版本并 fail-closed 断言版本、`CONFIG_ESP_MAIN_TASK_STACK_SIZE=16384`、`CONFIG_FW_M1_ACQUISITION=y`、`CONFIG_MQTT_PROTOCOL_5=y`、`CONFIG_MQTT_MSG_ID_INCREMENTAL=y`；同时确认构建日志没有临时 `--wrap=esp_` 诊断。打包前必须用镜像工具核对实际内嵌版本。`0.1.23`–`0.1.27` 的启动回滚教训是：发布流程不能信任陈旧完整配置中的主任务栈或版本。

```powershell
$target = Join-Path $PWD 'firmware/c3/build/m1-release'
New-Item -ItemType Directory -Force -Path $target | Out-Null
Copy-Item firmware/c3/sdkconfig (Join-Path $target 'sdkconfig')
# 在副本中设置候选版本并确认三项 M1/MQTT 选项后执行构建。
idf.py -C firmware/c3 -B "$target/idf" "-DSDKCONFIG=$target/sdkconfig" "-DREVC_MQTT_COMPONENT_DIR=$env:REVC_MQTT_COMPONENT_DIR" build
```

如需复现历史 M0-only 基线，只能在独立配置副本中显式关闭 `CONFIG_FW_M1_ACQUISITION` 并单独构建，不得描述为当前默认。App OTA 候选文件为构建目录中的 `esp32c3_ota.bin`。检查目标芯片、内嵌版本、镜像校验和及 SHA-256，并在打包时核对板型和布局。整片镜像、bootloader 和分区表分别用于串口恢复场景。实际发布步骤见 [OTA CLI](ota-cli.md)；无硬件续作流程见 [无硬件居家续作手册](home-lab.md)。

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
