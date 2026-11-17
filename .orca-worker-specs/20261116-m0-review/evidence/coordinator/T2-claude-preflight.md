# T2-R2 只读预检（Claude / dsh·DeepSeek Harness）

- 任务：task_4bd208ff0212 / dispatch ctx_31e20ef28174；快照时间 2026-11-16（本轮实时读取）
- 性质：**只读预检**——仅读取当前工作区源码、`git diff`（vs HEAD 3ef0c56）与 T2 证据日志；**未运行任何构建/测试**，未修改 firmware/tests/docs/配置；唯一写入=本文件。
- 写码者：OpenCode（T2-R2 活跃中）。**in-progress 状态不是失败**，本报告只陈述"当前盘面 vs v2 契约门"。
- 判据：`docs/m0-acceptance.md` §2.B（14 红门）+ contract-alignment-v2 §4（MANIFEST_VERSION_MAX 互操作、OTA_REPORT_MAX 最坏转义 JSON/NVS 容量、新旧 blob 双读、无静默截断、rpc NULL 规则）。

## §1 总判定

**T2-R2 未落盘任何一项 v2 契约修复（0/14 红门 + 0/4 附加项）；当前活跃改动集中在 T1 驳回的六项固件行为（fw_config/maint_rpc/main/confirm_policy/ev_ring）。不可接管**：`mini_json.c/.h`、`rpc_frame.c` 已在 T2 修改集内，`manifest.c/.h`、`ota_state.c/.h`、`semver.c` 是 R2 契约修复的必然落点——任何接管=写冲突。settled 后按 T4 `evidence/T4/report.md` §10.5 复跑清单执行。

## §2 逐项对照（14 红门）

| # | 门 | 现状（当前源码） | 落盘 | 风险 | 最小 diff 建议 |
|---|---|---|---|---|---|
| 1 | FW-01 fix（semver 2^31-1 cap） | `semver.c:14-31` `parse_uint` 仅限 len≤10、禁前导零，`v = v*10u + d` 无上限——2^32 回绕仍在（unsigned long 32 位） | ❌ | 共享侧接受面 ≤2147483647，设备回绕后比较错乱 | `parse_uint` 累积处 `if (v > (2147483647u - d) / 10) return false;`（或 10 位时显式 `v*10+d > 2147483647` 判定） |
| 2 | FW-02 fix（sha256 小写 hex） | `manifest.c:59-66` `is_hex64` 用 `isxdigit`——接受大写 A-F | ❌ | 与 shared 64 位小写 hex 契约不一致，大写镜像被设备接受 | 循环内改 `(c>='0'&&c<='9')\|\|(c>='a'&&c<='f')` |
| 3 | FW-03 fix（config_schema 上限） | `manifest.c:144-145` 仍 `config_schema_max > 1000` 拒绝（shared 上限 65535） | ❌ | 合法 schema 1001..65535 被设备拒，与服务端接受面分裂 | 上限改 65535（区间校验 `1 ≤ min ≤ max ≤ 65535`，与 shared schema 范围一致） |
| 4 | FW-04 fix（canonical URL） | `manifest.c:32-56` 仅有 `is_ascii_url_path`（字符集/`/`开头/拒 `..`），`:240` 调用——**无精确 canonical 等值比较**。shared canonical=`/device/v1/ota/files/<release_id>/app.bin`（`packages/contracts/src/manifest.ts:27,211`） | ❌ | 非 canonical 但形似合法的 URL 被设备接受，端到端下载路径与服务端发布路径可分叉 | `files[].url` 解析后加 `strcmp(f->url, canonical)` 精确比较（canonical 由 release_id 拼出），非法即 MANIFEST_ERR |
| 5 | FW-05 fix（version 截断） | `mini_json.c:570-583` `mj_str` 仍 `n>cap-1 则截断并 return true`；`manifest.c:14-30` `copy_str` 直接转调、无 `s_len` 预检；`manifest.c:108-113` 27 字符 version **先截为 23 字符**再 semver 解析 | ❌ | 静默截断后"合法"接受=v2§4 红线；T4-EXEC-3 执行证据仍钉住此行为 | 新增 `mj_str_checked`（`v->s_len > cap-1 → false`）或 `copy_str` 预检 `mj_str_len`；**逐个检查所有调用者**（release_id/chip/board/layout/version/sha256/path/url/min_bootstrap）并切换 |
| 6 | FW-06 fix（sha256 截断） | 同上路径 `manifest.c:194`（65 字符截为 64 接受） | ❌ | 同上 | 同上（`is_hex64` 在截断后的 64 字符上运行，恰好"看起来合法"——最危险路径） |
| 7 | FW-01..06 model gates（6 项） | `tests/m0/support/layers.ts` 模型镜像当前 C 行为（32 位回绕、截断语义等）；C 不修则门红 | ❌（设计预期） | 无——模型门是 C 修复的影子断言 | 无需改模型；C 修复后模型同步收敛 shared，门自绿 |
| 8 | EXEC-3（执行 C 拒绝超长/2^32） | `tests/m0/support/firmware_probe.c` fixture=`firmware-executed.txt` 仍反映旧行为（EXEC-0 源哈希守门在我上轮运行时绿；**T2 正在改 mini_json.c——fixture 已可能失同步，下次跑 EXEC 套件 EXEC-0 将红，属预期 mid-flight 信号**） | ⏳ | fixture 失同步会被误读为"测试坏了"；须等 settled 后同快照重生成 | settled 后重跑 `run-firmware-probe.ps1` 重生成 fixture（无 bypass），25 用例应转为拒绝语义 |
| 9 | EXEC-4（rpc NULL 规则） | `rpc_frame.c:36-61` 构帧侧：`payload_len>0 && payload==NULL` 时跳过 memcpy（:54）但 `:59` CRC 仍覆盖 `payload_len` 字节**未初始化内存**（当前 diff 中 rpc_frame 的 +6/-1 是 R1 的 CRC 终值比较修复 `frame_complete`，非本项） | ❌ | NULL+非零长度构帧静默成功且 CRC 覆盖垃圾 | 构帧入口 `if (payload_len > 0 && payload == NULL) return 错误码;`（fail-closed），host 套件补一条拒绝用例 |

## §3 附加裁决项（v2§4）

| 项 | 现状 | 落盘 | 风险 | 最小 diff 建议 |
|---|---|---|---|---|
| MANIFEST_VERSION_MAX 互操作 | `manifest.h:25` 仍 24（shared ≤255）；`ota_state.h:33` `OTA_VERSION_MAX` 同为 24（**报告侧 version 也 24**） | ❌ | 修完 mj_str 后 24+ 合法 version 变明确拒绝（fail-closed 合法），但与服务端接受面不一致；**只修 manifest 侧不修 report 侧 → 设备上报端仍截断/拒绝合法 version** | 两处一起扩容（建议 ≥48，给 semver+meta 余量）；若裁决维持 24，T2-R2 报告必须显式声明互操作限制，不得宣称完整对齐 |
| OTA_REPORT_MAX 容量 | `ota_state.h:38` 仍 460；attempt_id 已扩 40（`ota_state.h:31`） | ❌ | 最坏转义 JSON（attempt 40+device 48+release 128+version ≤255×2+code 64+detail ≤1024+转义膨胀+键名开销）远超 460 → 容量不足会**拒绝合法报告**，O03/O04 上报链路仍断 | 按最坏转义复算扩容；host 测试补"全字段最大+全转义"入队成功用例 |
| 新旧 blob 双读 | `ota_state.c:49-72` attempt 记录='RATT'+**精确 struct 尺寸**+CRC，不匹配→`"attempt record corrupt, ignored"`（**旧格式静默丢弃**）；`ota_state.c:317` report 头 `len == 6` 严格校验；全文件无 legacy/双格式逻辑 | ❌ | **R2 改任何 struct/布局（attempt_id、version 字段、队列头）都会静默丢旧记录**——v2§4 红线风险点，正是本项要防的 | 读侧按 len/magic 识别旧布局：可迁移则迁移、不可迁移则显式告警+计数，禁止静默 ignore；`len==6` 处同理 |
| 无静默截断（mj_str 全调用面） | 见 §2 #5/#6 | ❌ | 同上 | 同上 |
| rpc NULL 规则 | 见 §2 #9 | ❌ | 同上 | 同上 |

## §4 R2 当前活跃改动（T1 驳回六项方向，非 v2 契约门）

`git diff`（vs HEAD）中 T2 修改集：`fw_config.c +183 / fw_config.h +7`（CFG_BLOB_HEADER_LEN 配置 blob 头版本化——出厂状态项）、`maint_rpc.c +150`（confirm-API/引号 SSID/USB 阻塞方向）、`main.c +33`、新文件 `confirm_policy.c/.h`、`ev_ring.c/.h`（事件环竞态重构）、`mini_json.c +64 / mini_json.h +8`（含 `mj_int` UB 域检查与转义改进，**未动 mj_str 截断**）、`test_portable.c +98`（R1 六项回归方向，**无 27 字符 version/65 字符 sha256/超长字段用例**——grep 无 truncat/overlong/too_long/27/65 命中）、`CMakeLists.txt +2`。判定：与 T1-R1 驳回清单一致，v2 契约批次尚未开始落盘（或未写入当前工作区）。

## §5 T2 证据现状

- `evidence/T2/report.md`（17.9K）：仍为 R1 版（worker magpie/group/god，task_ccda1f08032c；"144 checks, 0 failed"）——**无 R2 节**。
- `host_test_run.log/.exit.txt`：R1 期运行（UTF-16 编码，SCRIPT_EXIT=0/VECTORS_EXIT=0/HOST TESTS: PASS）——**不得作为 R2 证据**；settled 后必须按新源重跑刷新。
- 固件构建/分区表日志：均为 R1 版，同上。

## §6 风险清单（给协调者）

1. **EXEC-0 fixture 哈希守门将随 T2 编辑变红**（mini_json.c 在被哈希清单内）——tests/m0 EXEC 套件下次运行出现 EXEC-0 红**属预期**，不是回归也不是放水；settled 后同快照重生成即恢复。
2. **KEY_REP_HD `len==6` 严格校验 + attempt 'RATT' 精确尺寸**：R2 扩容时若不做双读，旧设备 NVS 记录静默丢失（v2§4 红线）——建议协调者把"双读/迁移"列为 R2 验收硬项。
3. **ota_state.h 双 MAX（VERSION 24 / REPORT_MAX 460）与 manifest.h:25 是三个不同文件里的三个常数**——修复 manifest 侧不等于修复上报侧；T2-R2 报告须逐个给出复算依据。
4. **host 套件当前无超长字段用例**——即使 mj_str 修复落盘，没有回归用例就无法自证（v2§4 验证要求 27/65 字符拒绝用例）。
5. **接管面**：`mini_json.c/.h`（活跃）、`rpc_frame.c`（R2 必改）、`manifest.c/.h`、`ota_state.c/.h`、`semver.c`（必然落点）、`test_portable.c`、探针 fixture——全部不可接管；T4 仅在 settled 后执行 report.md §10.5 复跑（重生成 fixture → E3 应转全绿 → 刷新 E5 → §2.B 清零）。

## §7 结论

- 已落盘（v2 契约方向）：**无**（0/14 门 + 0/5 附加项）。
- 未落盘：§2/§3 全部，共 19 项检查点。
- R2 正在处理：T1 驳回六项（fw_config/maint_rpc/main/confirm_policy/ev_ring/test_portable），方向正确但与 v2 契约批次正交。
- 是否可接管：**否**——活跃写者占用 mj_str/manifest/ota_state/rpc_frame 全部修复落点；本任务为只读预检，已遵守（唯一写入=本文件）。

---

> **MIMO 追加（2026-11-16，M1 修复 task_8bf87649c047）**：:43 所述 `host_test_run.log` 被 `.gitignore:17 *.log` 忽略；字节级一致的可跟踪副本为同目录 `host_test_run.txt`（SHA256 见 `../MIMO/M1-evidence-log-copies.md`）。`.log` 历史路径仅指原始输出。
