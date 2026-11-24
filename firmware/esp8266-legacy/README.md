# ESP8266 遗留继电器补丁

语言：**中文** | [English](./README.en.md)

本目录只保存遗留 ESP8266 继电器源码的最小补丁，用于复现旧版状态上报节奏，不是独立固件工程。

相关文档：[项目使用说明书](../../docs/项目使用说明书.md) · [部署说明书](../../docs/部署说明书.md) · [项目设计文档](../../docs/项目设计文档.md)

## 文件

| 文件 | 作用 |
| --- | --- |
| `fan-status-1s.patch` | 将遗留源码中的继电器状态间隔从 5000 ms 改为 1000 ms |

补丁上下文要求 `src/main.cpp` 中存在 `lastRelayStatus`、`RELAY_STATUS_INTERVAL` 和相邻的自定义发布变量。目标源码必须与补丁上下文一致。

## 使用边界

```sh
git apply --check firmware/esp8266-legacy/fan-status-1s.patch
git apply firmware/esp8266-legacy/fan-status-1s.patch
```

命令必须在包含匹配 `src/main.cpp` 的遗留源码树中执行。不要把补丁直接应用到 `firmware/esp8266-relay`；两者结构和 MQTT 语义不同。

## 验证

- 应用前后比较状态周期配置。
- 使用空载串口/MQTT 测试确认 1 秒状态节奏和断网重连不阻塞主循环。
- 不记录 Wi-Fi、MQTT 密码、设备标识或原始日志。

该补丁只改变上报节奏，不增加认证、硬件保护或负载验收能力。

## 许可证

版权所有 (c) 2026 不知名网页。保留所有权利。[项目许可证](../../LICENSE)。
