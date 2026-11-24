# ESP8266 遗留继电器补丁

语言：**中文** | [English](./README.en.md)

本目录用于维护遗留源码。补丁把 `src/main.cpp` 的 `RELAY_STATUS_INTERVAL` 从 5000 ms 改为 1000 ms，依赖 `lastRelayStatus` 和相邻的自定义发布变量。范围只有上报间隔。详见 [fan-status-1s.patch](./fan-status-1s.patch)。

进入受控的遗留源码根目录，替换下方补丁绝对路径。仅在第一条命令通过后执行第二条。主仓库的 [ESP8266 继电器工程](../esp8266-relay/README.md) 使用另一套实现，应按该工程的说明维护。

```sh
git apply --check --ignore-space-change /path/to/ESP-IDF-RevC-OTA/firmware/esp8266-legacy/fan-status-1s.patch
git apply --ignore-space-change /path/to/ESP-IDF-RevC-OTA/firmware/esp8266-legacy/fan-status-1s.patch
```

复查差异，确认补丁只改了上报间隔。按遗留工程自己的工具链构建，先空载检查约 1 秒的在线状态上报和断网重连。记录编译、状态上报与实物验收结果，凭据和现场原始记录仅保存在受控环境。

## 许可证

版权所有 (c) 2026 不知名网友。保留所有权利。[LICENSE](../../LICENSE)。
