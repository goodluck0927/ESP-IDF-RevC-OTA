# ESP32-C3 RevC 网关固件

语言：**中文** | [English](./README.en.md)

本模块是 RevC ESP32-C3 网关固件，包含 Modbus RTU 采集、MQTT 5 遥测、设备状态、USB 维护 RPC、应用 OTA、配置存储和启动回滚确认。

相关文档：[项目使用说明书](../../docs/项目使用说明书.md) · [部署说明书](../../docs/部署说明书.md) · [项目设计文档](../../docs/项目设计文档.md)

## 构建环境

- ESP-IDF 6.1。
- 目标芯片 `esp32c3`，4 MiB Flash。
- 默认分区布局为 `legacy-c3-4m-v1`；`partitions-revc.csv` 提供 `revc-4m-v1` 备选布局。
- 运行时网络、MQTT 和信任配置通过 USB 维护 RPC 注入，`sdkconfig` 和源码中不保存凭据或真实端点。

```sh
. "$IDF_PATH/export.sh"
idf.py -C firmware/c3 set-target esp32c3
idf.py -C firmware/c3 build
```

Windows 也可通过 ESP-IDF PowerShell 环境执行 `Invoke-idfpy`。构建后使用镜像工具核对目标芯片、内嵌版本和 SHA-256；App OTA 只使用应用镜像 `esp32c3_ota.bin`。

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

启用 bootloader rollback 后，新启动的应用先保持 pending，只有应用完成自检并调用有效确认后才取消回滚。设备下载、校验、重启并上报 `applied` 后，升级才算完成。

## 主机测试

PowerShell：

```powershell
python firmware/c3/host_tests/run_host_tests.ps1
```

也可逐个运行 `firmware/c3/host_tests/*/run.cmd`。主机测试只证明可移植 C17 逻辑、线格式和故障状态机；ESP-IDF 目标构建只算构建验证，不能替代实机电气、RS485、OTA 或长期稳定性验收。

## 安全与改动边界

- 不在源码、构建目录或文档中保存 Wi-Fi、MQTT、TLS、设备 token 或私钥。
- 不用日志输出完整凭据、设备备份或原始抓包。
- 发布前必须核对分区布局、应用槽容量、manifest 大小和 SHA-256。
- 修改本模块源码后必须复跑主机测试、目标构建和对应硬件验收；文档更新本身不改变固件行为。

## 许可证

版权所有 (c) 2026 不知名网页。保留所有权利。[项目许可证](../../LICENSE)。
