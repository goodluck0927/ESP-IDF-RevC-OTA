# ESP8266 单路 MQTT 继电器固件

语言：**中文** | [English](./README.en.md)

本模块适用于 ESP-01 类 GPIO0 继电器板。GPIO0 固定为低电平吸合，固件初始化为关闭。只有确认板卡、接线和供电后才可接入负载。

相关文档：[项目设计文档](../../docs/项目设计文档.md) · [部署说明书](../../docs/部署说明书.md) · [文档索引](../../docs/README.md)。当前版本与 2026-11-27 前端发布保持一致；本次发布未修改本固件，也不能替代继电器板的实际带载验收。

## 构建与刷写

在仓库根目录使用 PlatformIO。首次配置时执行下方复制命令，填好本地 `src/config.h` 再编译。Wi-Fi 和 MQTT 凭据只保存在本地，每块板使用独立的 `MQTT_CLIENT_ID`、`DEVICE_ID` 和精确的 `DEVICE_CHANNEL`。保持 `RELAY_PIN 0` 和 `RELAY_ACTIVE_LOW` 定义。`config.h` 已被 Git 忽略。刷写前断开负载，将 `COMx` 换成已确认的下载串口。

```powershell
if (-not (Test-Path firmware/esp8266-relay/src/config.h)) {
    Copy-Item firmware/esp8266-relay/src/config.example.h firmware/esp8266-relay/src/config.h
}
pio run -d firmware/esp8266-relay -e esp01_1m
pio run -d firmware/esp8266-relay -e esp01_1m -t upload --upload-port COMx
```

构建目标、依赖版本及串口波特率见 [platformio.ini](./platformio.ini)，配置字段见 [config.example.h](./src/config.example.h)。固件使用明文 MQTT，仅接入为旧设备隔离的监听器，不接入生产 C3 的 TLS 监听器。监听器和主题权限见 [部署说明书](../../docs/部署说明书.md)。

刷写前保留可用的旧固件二进制、确认供电稳定、记录下载端口和板卡编号；刷写时先断开负载。若新固件无法启动、无法入网或无法被串口访问，停止接入负载，重新刷写旧固件，并保留失败时的串口摘要。

## 操作与验收

- MQTT 收发共用板卡的精确主题。只接受 `on` 和 `off` 命令。命令必须匹配 `kind=command`、`target_device_id` 和当前 `session`，携带 32 位小写十六进制 `command_id` 和下一序号。重复提交最近一次完全相同的命令只重发带 `reply_to` 的状态。重连后会话和序号重置。
- 连接后立即发送状态，在线时约每秒上报一次。`kind=status` 带设备、会话、序号、状态及 GPIO 电平。串口以 115200 波特率接收换行分隔的 `status`、`on`、`off`。`status` 为只读，诊断计数在串口输出。`publish()` 成功只证明本地写入成功。
- 先用隔离低压负载验收上电关闭、开关、重复命令、断网重连和主题隔离。对照设备回报与物理输出，分别记录编译、串口与 MQTT 验证、现场带载结果。实现依据见 [main.cpp](./src/main.cpp)。

重放判断比较同一会话及目标下的序号、命令 ID 和动作。合格重放只补发回报，GPIO 保持原状。 [控制时序](../../docs/architecture.md#继电器控制)

## 故障排查与回退

| 现象 | 先检查 | 处理边界 |
| --- | --- | --- |
| 串口无法进入下载模式 | 下载线、供电、GPIO0 启动状态、串口号 | 先换已确认的下载线或串口，不修改引脚定义 |
| Wi-Fi 或 MQTT 不连接 | 本地 `config.h` 的 SSID、凭据、broker 地址、客户端 ID | 凭据只改本地文件，不提交仓库或粘贴到工单 |
| 页面命令无效 | 主题、目标、会话、序号和应答 | 先核对最新回报及串口 `status`。同一会话内原样重放最后一次已接受的命令只补发回报。确认要发起新操作时，用当前会话的下一序号。 |
| `publish()` 成功但负载不动作 | 继电器接线、供电电流、GPIO 实际电平、物理开关声音 | `publish()` 不代表代理已送达或负载已动作 |
| 其他板收到命令或状态 | 每块板的 `DEVICE_CHANNEL` 与监听器 ACL | 立即断开负载，修正隔离监听器或主题后再复测 |

固件回退依赖串口重新刷写旧版本，不能通过 MQTT 远程恢复。现场带载失败时，先切断负载并回到隔离低压验收流程。

## 许可证

版权所有 (c) 2026 不知名网友。保留所有权利。[LICENSE](../../LICENSE)。
