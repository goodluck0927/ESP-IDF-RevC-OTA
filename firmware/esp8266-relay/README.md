# ESP8266 单路 MQTT 继电器固件

语言：**中文** | [English](./README.en.md)

本模块适用于 ESP-01 类 GPIO0 继电器板。GPIO0 固定为低电平吸合，固件初始化为关闭。只有确认板卡、接线和供电后才可接入负载。

## 构建与刷写

在仓库根目录使用 PlatformIO。首次配置时执行下方复制命令，填好本地 `src/config.h` 再编译。Wi-Fi 和 MQTT 凭据只保存在本地，每块板使用独立的 `MQTT_CLIENT_ID`、`DEVICE_ID` 和精确的 `DEVICE_CHANNEL`。保持 `RELAY_PIN 0` 和 `RELAY_ACTIVE_LOW` 定义。`config.h` 已被 Git 忽略。刷写前断开负载，将 `COMx` 换成已确认的下载串口。

```powershell
if (-not (Test-Path firmware/esp8266-relay/src/config.h)) {
    Copy-Item firmware/esp8266-relay/src/config.example.h firmware/esp8266-relay/src/config.h
}
pio run -d firmware/esp8266-relay -e esp01_1m
pio run -d firmware/esp8266-relay -e esp01_1m -t upload --upload-port COMx
```

构建目标、依赖版本及串口波特率见 [platformio.ini](./platformio.ini)，配置字段见 [config.example.h](./src/config.example.h)。固件使用明文 MQTT，仅接入为旧设备隔离的监听器。监听器和主题权限见 [部署说明书](../../docs/部署说明书.md)。

## 操作与验收

- MQTT 收发共用板卡的精确主题。只接受 `on` 和 `off` 命令。命令必须匹配 `kind=command`、`target_device_id` 和当前 `session`，携带 32 位小写十六进制 `command_id` 和下一序号。重复提交最近一次完全相同的命令只重发带 `reply_to` 的状态。重连后会话和序号重置。
- 连接后立即发送状态，在线时约每秒上报一次。`kind=status` 带设备、会话、序号、状态及 GPIO 电平。串口以 115200 波特率接收换行分隔的 `status`、`on`、`off`。`status` 为只读，诊断计数在串口输出。`publish()` 成功只证明本地写入成功。
- 先用隔离低压负载验收上电关闭、开关、重复命令、断网重连和主题隔离。对照设备回报与物理输出，分别记录编译、串口与 MQTT 验证、现场带载结果。实现依据见 [main.cpp](./src/main.cpp)。

## 许可证

版权所有 (c) 2026 不知名网友。保留所有权利。[LICENSE](../../LICENSE)。
