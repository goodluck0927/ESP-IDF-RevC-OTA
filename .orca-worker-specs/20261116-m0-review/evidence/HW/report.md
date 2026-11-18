# ESP32-C3 实机验收进展（2026-11-17）

## 结论

- 设备已在 `COM3` 识别并完成 M0 固件首次串口安装：ESP32-C3 v0.4、MAC `ac:a7:04:be:cf:60`、4MB embedded flash。
- 实机测试暴露并修复两个此前主机侧未覆盖的启动缺陷：
  1. `layout_detect.c` 对已被 `esp_partition_next()` 释放的迭代器再次调用 `esp_partition_iterator_release()`，导致 `tlsf_free` 双重释放断言和重启循环。
  2. `selfcheck.c` 读取 ESP image `chip_id` 时偏移错误（读取 13..14，应读取 12..13），导致把正确的 ESP32-C3 镜像误判为 `chip_id 768`。
- 修复后设备持续稳定运行，USB framed maintenance RPC、HMAC 认证、NVS 读写/重启持久化均实测通过。
- 当前自检剩余 `slots=0` 的直接原因是 `ota_1` 尚未安装镜像（首装仅写 `ota_0`），不是镜像格式缺陷；该状态将在 A/B 升级测试中填充。

## O01 结果

| 判据 | 实机证据 | 结果 |
|---|---|---|
| ESP-IDF 最小 A 构建与烧录 | `03-idf-build-before-flash.txt`、`04-flash-m0-firmware.txt`；bootloader/分区表/ota_data/ota_0 写入并校验成功 | PASS |
| 实际芯片与 Flash 容量 | `01-esptool-chip-flash-id.txt`：ESP32-C3 v0.4、4MB XMC embedded flash | PASS |
| 分区表 | `11-layout-fix-console.txt`、`14-selfcheck-fix-console.txt`：`nvs@0x9000/0x6000`、`otadata@0x10000/0x2000`、`ota_0@0x20000/0x1f0000`、`ota_1@0x210000/0x1f0000` | PASS |
| USB 身份与版本 | `15-rpc-hello.txt`：`proto=1`、`chip=esp32c3`、`board=revc-v1`、`layout=legacy-c3-4m-v1`、`fw=0.1.0` | PASS |
| NVS 读写与持久化 | `16-rpc-provision-auth-status.txt`、`19-maint-key-reboot-persistence.txt`：维护密钥写入/读回、HMAC 认证、RPC 重启后同一 key_id 再次认证成功 | PASS |
| 安全 GPIO 初始化 | `11-layout-fix-console.txt`、`14-selfcheck-fix-console.txt`：启动第一项输出 `DE pins low: 0x0000040a` | PASS（软件配置与输出低电平锁存证据；未接万用表测量物理电压） |

## 修复后验证

- `09-layout-fix-build.txt`：目标构建 exit 0。
- `12-selfcheck-fix-build.txt`：目标构建 exit 0，诊断 app SHA256 `3002C7948C2518693E75F41619488F3654B0A7B50156C00B88667D51D567C683`。
- `17-m0-tests-after-hw-fixes.txt`：M0 契约套件 66/66，exit 0。
- `18-host-tests-after-hw-fixes.txt`：固件主机套件 262 checks / 0 failed，`VECTORS_EXIT=0`。
- `19-maint-key-reboot-persistence.txt`：RPC 重启前后均认证成功，NVS 维护密钥持久。

## 当前边界

- 诊断用 secondary USB Serial/JTAG console 已还原为 `CONFIG_ESP_CONSOLE_SECONDARY_NONE=y`，正式镜像已通过 OTA 落到设备。
- O01 未用外部仪表测量 GPIO 物理电压；已验证软件输出低电平配置路径。
- O02/O03 已于 2026-11-17 实测通过；O04 本地回滚通过但 `rolled_back` 仍在设备队列，等待 AP 恢复后补报。
- O01–O08 真机验收项与 M0 最终收口均已执行通过。
- 维护密钥只保存在本机 `~\.revc-ota-maint.key`，未写入任何证据文件。

## 2026-11-17 O02/O03/O04 实机轮

### O02：PASS

- 设备经 COM3 USB framed maintenance RPC 完成 HMAC 认证、Wi-Fi 配置、时间设置与配置提交。
- 设备实际关联 `yuga`，经 `https://192.168.137.22:8433` 访问 VM monitor-server，完成 manifest 查询、二进制下载与报告上报；代理流量见 `57-vm-proxy-o2.log`。
- VM SQLite 收到设备报告，表结构与行证据见 `107-vm-db-o03-o04-reports.txt`。

### O03：PASS

- 标准成功信封修复后主机回归 267 checks / 0 failed（`74-host-envelope-fix.txt`）。
- 仅刷写 app `ota_0` 的修复版 A `0.1.0` 后，发布/激活修复版 B `0.1.2`。设备完成 manifest 解析、下载、写备用槽、重启、本地确认，状态为 `fw=0.1.2 / ota_stage=confirmed / reports=1`（`92-status-download-wait.txt`）。
- VM SQLite `ota_reports` 收到同一 attempt 的 `downloading`、`pending_verify`、`applied` 三条进度，release `rel-hw-o03-20261117-002`（`107-vm-db-o03-o04-reports.txt`）。

### O04：本地回滚 PASS，服务端 rolled_back 补报待网络恢复

- 构建专用坏版本 `0.1.3`：仅临时注入 `check_maint_alive()==false`，构建后立即恢复源码；镜像 SHA256 `85e20868d4c34437e0a2f4a771286f3ee9688d80d3563c923e94fd0e91466e1d`（`96/99/100`）。
- CLI pack/publish/activate 全部成功（`101/102`）。设备下载并切换到坏版本后，新镜像自检失败、自动回滚；`106-status-o04-rollback-result.txt` 显示恢复 `fw=0.1.2`、`reports=2`、`blk=1`，事件为 `rollback to ota_1 v0.1.2; release ... blocked`。
- 回滚后身份/维护密钥/CA/设备 Token/网络配置均未丢失（`106`、`110`、`112`）。
- 为避免服务器活动指针停留在坏版本，已发布并激活正常 `0.1.4`（`115–119`）；当前设备仍运行 `0.1.2`，等待网络恢复后应继续升级 `0.1.4` 并补报 `rolled_back`。

### 当前硬件阻断

- 外部热点 `yuga` 在 Windows 侧仍可见（2.4GHz channel 11、信号约 96–97%），但设备连续出现 reason 201/4/2/15（no AP / association timeout / auth expire / handshake timeout）。
- 已执行同配置 revision 1→2 重写、RPC 重启、等待恢复、非写入 esptool chip-id + hard reset（`113–122`），设备仍无法入网；需要外部热点或板卡断电重启后继续 O04 补报、O05–O08。

## 2026-11-18 继续轮

### O07：PASS

- 主机 IP 变化后用原 Root CA 重签 VM 服务器证书，设备 Base URL 改为 `https://192.168.137.46:8433`；当前配置仍保留 Wi-Fi、设备 Token、CA、维护密钥与 `cfg_rev=5`（`250–255`）。
- 发布并激活专用 `0.1.13` release `rel-hw-o07-20261118-001`，镜像 SHA256 `91a00aedd2bc5b51ab573b2af04356876425b400e4e1054d30e1ab8ee98a42ed`；源码版本配置已恢复 `0.1.2`（`256–262`）。
- O07 专用代理在完整镜像响应结束后 10 秒关闭本地监听：镜像连接 `upstream_bytes=1038309`，随后 `listener-closed`。离线串口证据显示设备运行 `0.1.13`、`ota_stage=confirmed`、`reports=1`、`wifi=false/sntp=false`，且本地日志含 `update to 0.1.13 applied+confirmed`（`263–265`）。
- 离线窗口内 VM `ota_reports` 仅有同一 attempt 的 `downloading` 与 `pending_verify`，`applied_count=0`；恢复标准代理并重启设备网络栈后，同一 `attempt_id=0efe8632a9004062-016` 迟到 `applied` 入库（`266–271`）。
- 结论：AP/服务不可用没有触发回滚，本地确认成功；网络恢复后按幂等 attempt 补报 `applied`，O07 PASS。当前设备运行 `0.1.13`、`cfg_rev=5`，标准代理 PID `22400`，VM 服务 PID `5433`。

### O08：PASS

- 破坏性验证前仅操作 `COM3`，复核芯片为 ESP32-C3 v0.4、MAC `ac:a7:04:be:cf:60`、4MB Flash（`272`）；完整备份 bootloader、分区表、NVS、PHY、otadata、ota_0 与 ota_1，并记录 SHA256（`273–274`）。
- 备份分析确认 `ota_0=0.1.13` 为当前活动槽、`ota_1=0.1.12` 为回退槽，otadata sector 序列为 `11/10`（`274`）。
- 擦除 NVS 后设备 `cfg_rev=0`、`key_set=false`、维护 AUTH 失败；写入备份 NVS 后 `cfg_rev=5`、维护密钥 `dc354721`、Wi-Fi/SNTP/OTA 配置全部恢复（`275–278`）。
- 擦除 `otadata + ota_0` 后 ROM 串口回退到 `ota_1/0.1.12`，配置保留；串口写回备份 `otadata + ota_0` 并 hash verify 成功（`279–281`）。
- 写回后维护 RPC 确认 `fw=0.1.13`、`cfg_rev=5`、`key_id=dc354721`；初次状态中 Wi-Fi 栈未连接，执行一次重启后 `wifi=true/sntp=true`，配置与 OTA 状态正常，`ota.check` 成功（`282–286`）。
- VM 数据库最终仍只有同一 `attempt_id=0efe8632a9004062-016`，没有重复安装；`rolled_back` 是擦除活动槽后回退镜像的诚实补报，随后串口恢复将活动镜像带回 `0.1.13`（`287–288`）。
- 结论：整片备份、NVS 恢复、ROM 回退与活动槽/otadata 串口恢复均通过，O08 PASS。源码版本配置保持 `0.1.2`，标准代理 PID `22400`，VM 服务 PID `5433`。

### M0 最终收口：PASS

- 将诊断配置 `CONFIG_ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG=y` 还原为正式 `CONFIG_ESP_CONSOLE_SECONDARY_NONE=y`；USJ 继续专用于 framed maintenance RPC，不承载系统 console。
- 临时版本 `0.1.14` 构建成功后源码版本立即恢复 `0.1.2`；正式镜像 SHA256 `cd955a96414a090ed9cb19736bbfdd74e64794dadb33c1603ef5cb15650bafc7`、大小 `1031664`（`289–292`，其中 `289/290` 保留环境识别失败的真实尝试）。
- Release `rel-hw-final-20261118-001` 打包、发布并激活成功；激活 ID `62be14f7-e37e-4944-8dfb-6efd3d3ed44e`（`293–297`，`294/295` 保留本机 Node CA 配置失败尝试，`296` 使用本地 VM Root CA 后成功）。
- 设备完成下载、写备用槽、重启与本地确认，串口状态为 `fw=0.1.14 / ota_stage=confirmed`（`298–299`）。软重启与同配置 revision 6 重写后无线仍偶发关联失败；最终通过非写入 esptool 硬复位恢复 `wifi=true/sntp=true`（`300–307`）。
- VM 数据库收到同一 `attempt_id=6c64db90f2d30104-017` 的 `downloading/pending_verify/applied` 三条报告，无重复安装；激活行保持 `0.1.14/activated`（`302/309`）。
- 结论：M0 软件层、固件主机层、O01–O08 实机矩阵与正式配置 OTA 收口全部通过，M0 可整体验收，M1 允许启动。
