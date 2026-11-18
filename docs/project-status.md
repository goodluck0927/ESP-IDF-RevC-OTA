# RevC 项目总结与验收

更新于 2026-11-19（W6 `0.1.30` 收尾）。当前源码基线为 `1c08146`；发布用干净初始提交为 `0227a95`。本页按“已验证 / 部分验证 / 未验证”区分证据，不把单次快照、语义推断或主机回归扩大为实机全量验收。

## 已验证

| 范围 | 证据和边界 |
| --- | --- |
| M0 应用 OTA | O01–O08 已在实机完成；正式 `0.1.14` 曾完成升级、本地确认及 `applied` 补报。原始证据保留在项目内部验收记录中。 |
| W6 主机回归 | `telemetry_delivery` 3,085,400/0；`telemetry_capture` 338/0 且共享契约通过；`gateway_send_pump` 473/0；`gateway_mqtt_runtime` 126/0；`gateway_mqtt_esp` 81/0；`bus_task` 2553/0；`telemetry_json` 2419/0；`gateway_status_wire` 139/0；W3 schedule、队列、准入与 UART 套件均通过。Node 侧 typecheck/build/test、monitor-server、contracts 与 ota-cli 套件均通过。 |
| C3 实机 OTA 与版本 | `0.1.20` 到 `0.1.21` 建立真实 OTA/TLS 链路；`0.1.23`–`0.1.27` 启动回滚根因为 stale 主任务栈 8192；`0.1.28` 将 `CONFIG_ESP_MAIN_TASK_STACK_SIZE` 提升到 16384 后 OTA 恢复；`0.1.29` 验证 4 深度窗口不足以承载遥测；`0.1.30` 使用 8 深度多 in-flight 窗口。 |
| `0.1.30` 发布元数据 | release `revc-m1-0.1.30-r1`，OTA 从 `0.1.29` 激活成功；设备真实上报新 boot、online 与 `firmware_version=0.1.30`。镜像 1,159,568 字节，SHA-256 `e3a749cc3bec4f6f2892abeb0aabfbe690ffabdd29ebc534ede52156c6baac3d`；构建配置包含 16384 主任务栈、M1 采集、MQTT 5 与递增 packet id，且已移除临时启动诊断 wrap。 |
| `0.1.30` 稳态观测 | 300 秒窗口记录 status 242 条、telemetry 2619 条（约 8.7 条/秒）、五端点均出现、retained 0；heartbeat gap median/p95/max 为 1183/1348/4803 ms；cache 15→3、queue 未再恒定 pinned、dropped +110、read failures +189；常态 heap 约 38–40 KiB，重连瞬态低点约 17.3 KiB。 |
| `0.1.30` fresh boot 边界 | 真正的 0.1.30 首个 65 秒窗口只出现四端点，gap p95/max 4427/11455 ms，cache/drop 压力明显；该窗口是 OTA 后 backlog、TLS 重连和 2 秒 ACK 超时叠加的瞬态，300 秒窗口已自愈。第一轮 65 秒文件实际是 `0.1.29` 下载 `0.1.30` 的窗口，不能作为 0.1.30 样本。 |
| 内存与 TLS 修复 | 采集 `late_bound_ms` 调整为 1000，TD entries 32、TX queue 4；多 in-flight 改造后相关目标对象净占用下降且 8192 字节 SDK outbox 未预分配。TLS in-content 设为 4096，`maxSendFragment: 2048` 已在实机验证。 |
| A05 实链路 | C3 经 MQTT TLS 到 VM-B 后端并写入 SQLite 已验证。`0.1.30` 只读交叉检查显示五设备均在当前 boot、latest 为 live/non-replayed、online/sensor_ok 均为 1、stale 为 0；空气端点仍稀疏，read failures 未闭环。 |
| A07 MQTT 状态正例 | 通过真实 commands topic 手动构造标准非 retained `request_status`，设备返回匹配 `reply_to` 的非 retained online 状态，`firmware_version=0.1.30`，观察延迟 464 ms 且在 3 秒截止期内。这是真实 wire 解析/回包证据，不等价于 backend-originated rechallenge/boot authority 全量闭环。 |
| 干净发布 | 源码提交 `1c08146` 后生成 233 文件 clean export `0227a95`，扫描 0 denied / 0 content findings；新私有 GitCode 仓库 `goodluck0927/ESP-IDF-RevC-OTA-Clean-20261119` 已上传，fresh clone HEAD 与 `0227a95` 一致。干净 Linux 树 `npm ci`、typecheck、test、build、dist smoke 与 OTA 测试全部通过；clone 中 gateway MQTT host 测试 126+81/0。旧仓库远端未被追加推送。 |

## 部分验证

| 编号 | 当前结论 | 未闭环 |
| --- | --- | --- |
| A01 | Modbus 模拟器、C 驱动与 JS/C 帧互验历史证据仍有效。 | 缺少真实 RS485 原始帧及坏帧不入有效值的现场证据。 |
| A02 | 合成消息、身份契约和调度测试覆盖同地址隔离规则。 | 缺少真机身份、遥测和历史无串路的隔离证据。 |
| A03 | 主机采集与 W6 回归通过。 | 五端点型号、单位、倍率、周期、慢点隔离和候选档案尚未全部实机验收。 |
| A05 | `0.1.30` 真实链路、SQLite 历史/latest、五端点同 boot、300 秒覆盖与 boot 后自愈已验证。 | 仍缺长时间持续新鲜度、空气端点稀疏解释、read failures 根因和队列/cache 压力最终治理结论。 |
| A22 | `0.1.21` 单 in-flight 失败基线、`0.1.29` 4 窗口吞吐不足、`0.1.30` 8 窗口 300 秒显著改善及独立审查 ACCEPT 均已记录。 | 500 ms 目标心跳仍未达到（结构性单 status lane 约 1.2 秒 median）；读取到入队 ≤20 ms、RS485 占用、慢点隔离、断线恢复和长时间稳定性未全量验收。`0.1.31` 建议仅将 status/telemetry ACK timeout 调至 3000 ms，不阻塞 0.1.30 发布。 |

## 未验证与待完成

- A01 原始帧证据、A02 同地址隔离证据、A03 五端点全量验收。
- A05 持续新鲜度、空气端点稀疏和 read failures 治理。
- A22 时序、性能、稳定性和断线恢复全量指标；`0.1.31` ACK timeout 跟进。
- 正式 mTLS、旧仓库凭据轮换与历史 containment 决策。

W6 实机观察、已修复的历史异常和未闭环清单保留在项目内部验收记录中。主机回归入口和固件验证方式见 [固件构建与测试](firmware.md)。后续完成条件仍以 [系统设计文档](../系统设计文档.md) 为准。
