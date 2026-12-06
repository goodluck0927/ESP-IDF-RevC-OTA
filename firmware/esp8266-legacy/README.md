# ESP8266 遗留继电器补丁

语言：**中文** | [English](./README.en.md)

本目录用于维护遗留源码。补丁把 `src/main.cpp` 的 `RELAY_STATUS_INTERVAL` 从 5000 ms 改为 1000 ms，依赖 `lastRelayStatus` 和相邻的自定义发布变量。范围只有上报间隔。详见 [fan-status-1s.patch](./fan-status-1s.patch)。

相关文档：[ESP8266 继电器工程](../esp8266-relay/README.md) · [项目设计文档](../../docs/项目设计文档.md) · [文档索引](../../docs/README.md)。本补丁与 2026-11-27 前端发布无关；未完成遗留工程构建、空载上报和实物验收前，不得视为交付。

进入受控的遗留源码根目录，替换下方补丁绝对路径。仅在第一条命令通过后执行第二条。主仓库的 [ESP8266 继电器工程](../esp8266-relay/README.md) 使用另一套实现，应按该工程的说明维护。

```sh
git apply --check --ignore-space-change /path/to/ESP-IDF-RevC-OTA/firmware/esp8266-legacy/fan-status-1s.patch
git apply --ignore-space-change /path/to/ESP-IDF-RevC-OTA/firmware/esp8266-legacy/fan-status-1s.patch
```

复查差异，确认补丁只改了上报间隔。按遗留工程自己的工具链构建，先空载检查约 1 秒的在线状态上报和断网重连。记录编译、状态上报与实物验收结果，凭据和现场原始记录仅保存在受控环境。

验收记录中分别标注遗留源码版本、应用补丁前后的间隔和实物结果。现行组网与设备回报见 [系统架构](../../docs/architecture.md#继电器控制)。

## 排查与回退

- `git apply --check` 失败时，先核对遗留工程版本和 `main.cpp` 上下文；不得手工修改无关代码来强行套用补丁。
- 构建失败时，确认依赖版本、开发板目标和上传端口与遗留工程一致；本仓库不指定遗留工程工具链。
- 上报间隔未变化时，用串口日志核对编译产物是否已烧入、设备是否重连，并确认修改的是实际运行的 `main.cpp`。
- 空载复测通过后再接入负载；任何带载异常立即断电，并按遗留工程的受控流程恢复旧版本。

补丁刚应用且未混入其他修改时，可在同一个受控源码根目录执行反向应用并再次复核差异；生产或现场板卡回退以已验证的旧固件和串口烧写为准。

```sh
git apply --reverse --check --ignore-space-change /path/to/ESP-IDF-RevC-OTA/firmware/esp8266-legacy/fan-status-1s.patch
git apply --reverse --ignore-space-change /path/to/ESP-IDF-RevC-OTA/firmware/esp8266-legacy/fan-status-1s.patch
```

## 许可证

版权所有 (c) 2026 不知名网友。保留所有权利。[LICENSE](../../LICENSE)。
