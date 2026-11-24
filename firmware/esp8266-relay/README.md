# ESP8266 单路 MQTT 继电器固件

语言：**中文** | [English](./README.en.md)

本模块为单板单主题 MQTT 手动继电器固件。每块板订阅自己的精确主题，接收 JSON 命令，驱动 GPIO0 继电器，并发布包含 GPIO 电平、网络和 MQTT 诊断信息的状态。

相关文档：[项目使用说明书](../../docs/项目使用说明书.md) · [部署说明书](../../docs/部署说明书.md) · [项目设计文档](../../docs/项目设计文档.md)

## 硬件边界

- 目标板为 ESP8266/ESP-01 类 GPIO0 继电器模块。
- 固件静态断言 `RELAY_PIN == 0`，不要用于其他引脚板。
- 默认低电平吸合；通过 `RELAY_ACTIVE_LOW` 保持当前板卡语义。
- 上电初始状态为关闭。命令只能在明确确认接线、负载和供电后操作真实负载。

## 配置

复制 `src/config.example.h` 为构建机上的本地配置并替换占位符：

- Wi-Fi SSID 和密码。
- MQTT 主机、端口、用户名和密码。
- 唯一 MQTT client ID、device ID 和精确 `DEVICE_CHANNEL`。
- 继电器 GPIO 与有效电平。

真实配置和密码不得提交到仓库。每块板必须使用独立 client ID、device ID 和主题。

## 构建与刷写

```sh
pio run -d firmware/esp8266-relay
pio run -d firmware/esp8266-relay -t upload
```

刷写前断开负载，确认供电和串口适配器支持目标板。固件包含 `platformio.ini`、`src/main.cpp` 和配置模板，不提供真实配置。

## MQTT 行为

- 订阅并发布到同一个 `DEVICE_CHANNEL`。
- 命令必须是 JSON `kind=command`，并匹配 `target_device_id` 和当前 `session`。
- 支持 `on`、`off`、`status` 命令；状态包含 `kind=status`、设备 ID、GPIO 电平、on/off 状态和诊断计数。
- MQTT `publish()` 返回 true 只表示本地 socket 写入成功，不代表 Broker ACK 或物理继电器已动作。

## 验证与限制

1. 使用隔离低压负载完成上电关闭、on/off、重复状态和断网重连测试。
2. 核对目标主题不与其他板重叠。
3. 记录本地回执和物理输出，不把状态消息直接等同于负载真实状态。

本模块没有主机单元测试；验证由 PlatformIO 编译、空载开关测试和带载验收组成。不要把实验性结果写成批量设备验收。

## 许可证

版权所有 (c) 2026 不知名网页。保留所有权利。[项目许可证](../../LICENSE)。
