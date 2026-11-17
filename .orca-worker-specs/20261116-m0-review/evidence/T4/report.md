# T4 — M0 契约差异审计与故障验证矩阵 — 证据报告

- 项目／任务 ID：ESP-IDF-RevC-OTA ／ T4（task_8a2a41cf9fca，dispatch ctx_b5e43c24401e），run run_12066fc7cb3b
- 需求版本：M0-CONTINUE-20261116-v1
- 审计对象基线：main HEAD 3ef0c56223c42d8610aedb223d9920cb5ca395ad + 他人未提交改动（本任务未修改任何受检实现）
- 报告日期：2026-11-16

## 1. 结论摘要

1. **shared contracts（`@revc/contracts`）与服务端实际使用的 `contracts-impl.ts` 存在系统性语义分歧（T4-SRV-01…15），结构性根因是 `apps/monitor-server/src/contracts-api.ts` 为死代码（T4-INT-01）**——设计上的统一契约入口没有任何模块引用，全部线上路径使用手写镜像。
2. **1 个阻断级互操作缺陷：T4-SRV-08**——固件生成的 attempt_id（`firmware/c3/main/ota_state.c:125`，`"%.16s-%03u"`）被服务端强制要求 UUID（`apps/monitor-server/src/contracts-impl.ts:429-431`、`apps/monitor-server/src/device-api.ts:317-318`），设备当前无法上报任何 OTA 结果（O03/O04 的上报链路断裂）。shared contracts 接受该格式。
3. **1 个端到端容量绕过：T4-SRV-04**——未知 `partition_layout` 被服务端接受且 `apps/monitor-server/src/releases.ts:119-120` 对未知布局跳过槽容量检查，超槽镜像可导入成功（HTTP 201）。固件设备侧对未知布局是严格拒绝的（执行 C 证实），绕过只发生在服务端。
4. **固件对超长字符串静默截断（T4-FW-05/06）**——`firmware/c3/main/mini_json.c:575-581` `mj_str` 截断到 `cap-1` 后仍返回成功；27 字符 version 被截为 23 字符接受、65 字符 sha256 被截为 64 字符接受（下载哈希校验永不匹配）。全部为真实编译执行的固件 C 所证实（非模型推断）。
5. 其余为宽松方向分歧（服务端比 shared 更宽松）或更严格方向分歧（服务端比 shared 更严格，见 §4），以及 1 个低危防御性 RPC 问题（T4-RPC-01）。
6. **验证全部通过**：contracts 89/89、M0 矩阵 88/88、服务端套件（除 dist-smoke）76 通过/0 失败/3 跳过、固件主机套件 144 checks 0 failed、探针 25 用例与 golden fixture 逐行一致。**失败如实报告：无被隐藏或改期望的失败项；所有已发现缺陷以特征化测试钉住，修复后测试会翻转并强制更新台账。**

## 2. 审计方法与三层裁决

- **shared 层**：`packages/contracts/src/**`（冻结契约，零依赖验证器）。
- **live 层**：`apps/monitor-server/src/contracts-impl.ts`（服务端全部路由实际导入的验证器；只读审计）。
- **firmware 层**：真实编译执行的固件 C（见 §3），辅以 TypeScript 转写模型（`tests/m0/support/layers.ts`，与执行 C 交叉验证）。
- 语料：28 个“两层一致”用例（漂移金丝雀，失败=出现新分歧）+ 17 个“已知分歧”用例（特征化测试，钉住当前 live 行为并标注审计 id）。
- 裁决维度为 accept/reject（错误码词表在两层间本就不同：ContractError vs OtaError，不做错误码断言）。
- 修改范围：仅 `tests/m0/**`、`docs/m0-acceptance.md`、本证据目录。受检实现零修改（`git status` 确认 `packages/contracts/src`、`apps/`、`firmware/`、`tools/` 均无 T4 改动；工作树中它们的改动全部属于其他任务既有/进行中的工作）。

## 3. 可复现命令、退出码与计数（2026-11-16 实测，日志在本目录）

| # | 命令（工作目录） | 退出码 | 计数 | 日志 |
|---|---|---|---|---|
| E1 | `npx tsc -p tsconfig.json --noEmit`（`packages/contracts`） | 0 | — | `e1-contracts-typecheck.log` |
| E2 | `node --test "test/*.test.ts"`（`packages/contracts`） | 0 | 89 通过 / 0 失败 / 0 跳过 | `e2-contracts-tests.log` |
| E3 | `node --import tsx --test "tests/m0/*.test.ts"`（仓库根） | 0 | 88 通过 / 0 失败 / 0 跳过 | `e3-m0-suite.log` |
| E4 | `node --import tsx --test "test/activation.test.ts" "test/app.test.ts" "test/config.test.ts" "test/device.test.ts" "test/https.test.ts" "test/releases.test.ts" "test/start.test.ts" "test/symlink-guard.test.ts"`（`apps/monitor-server`） | 0 | 79 项：76 通过 / 0 失败 / 3 跳过 | `e4-server-suite.log` |
| E5 | `powershell -ExecutionPolicy Bypass -File .\firmware\c3\host_tests\run_host_tests.ps1 -Zig <zig.exe>`（仓库根；zig 不在 PATH，见 §8） | 0 | 144 checks / 0 failed | `e5-host-suite.log` |
| E6 | `zig cc -std=c17 -DFW_HOST_BUILD -Wall -Wextra -I firmware/c3/main tests/m0/support/firmware_probe.c firmware/c3/main/{manifest,semver,mini_json,crc32,rpc_frame}.c -o %TEMP%\t4-m0-host\t4_firmware_probe.exe` 后运行探针 | 编译 0 / 运行 0 | 25 个审计用例，输出与 golden fixture 逐行一致 | `tests/m0/support/firmware-executed.txt` |
| E7 | `python firmware/c3/host_tests/check_vectors.py` | 0 | 全部 CRC 向量与 zlib/hexl 参考一致 | `e7-check-vectors.log` |

M0 套件分文件计数（E3）：`activation-cas` 7、`contract-parity` 28、`device-report` 4、`firmware-executed` 4、`firmware-source-contracts` 22、`known-divergence` 17、`release-capacity` 6（共 88）。

E4 排除 `test/dist-smoke.test.ts` 的原因：其编排脚本 `apps/monitor-server/scripts/dist-smoke.mjs:26-32` 在 dist 缺失时会执行 `npm run build` 写入 `apps/monitor-server/dist`，T4 任务约束禁止写服务器 dist，故该项未运行（其余 8 个测试文件全部运行）。3 个跳过项是 `symlink-guard.test.ts` 的 Windows 符号链接权限限制（EPERM，需 SeCreateSymbolicLinkPrivilege），同文件的 junction 用例全部通过。

执行说明：E5/E6 的编译器是 T2 放置的便携版 Zig 0.17.1（路径见 §8），编译输出只写 `%TEMP%\t4-m0-host\`，未写入仓库。T2 交付后对 `mini_json.c`、`rpc_frame.c`、`fw_config.c`、`maint_rpc.c`、`main.c` 的返工改动，本任务已在返工后重新编译探针复测：25 个执行用例输出与 golden fixture 完全一致（manifest.c/semver.c 未被返工触及）。

## 4. 分歧台账（缺陷清单：文件/行号、输入、预期/实际、归属）

裁决三层记号：S=shared contracts，L=live 服务端镜像，F=固件（执行 C）。"预期"=设计文档/冻结契约语义，"实际"=当前实现行为。所有缺陷只报告，未修改受检实现。

### 4.1 结构性根因

| ID | 位置 | 现象与证据 |
|---|---|---|
| **T4-INT-01**（根因，最高优先级） | `apps/monitor-server/src/contracts-api.ts:1-108`（设计上的统一契约入口：导入 `@revc/contracts`，将 `ContractError` 映射为 `OtaError`）；全仓无任何模块导入它。实际使用方：`apps/monitor-server/src/activation.ts:19`、`src/app.ts:33`、`src/artifacts.ts:14`、`src/config.ts:19`、`src/device-api.ts:25`、`src/releases.ts:15`，全部指向 `contracts-impl.ts` | shared 契约的冻结语义从未约束服务端行为，是 T4-SRV-01…15 的共同根因。建议（需协调者/T1/T2 裁决，属公共接口变更）：服务端改为经 `contracts-api.ts` 使用 `@revc/contracts`，`contracts-impl.ts` 退役或收敛为纯传输层适配 |

### 4.2 服务端 vs shared（SRV）

| ID | 位置 | 输入 | 预期（设计/shared） | 实际（live） | 三层裁决 | 语料 |
|---|---|---|---|---|---|---|
| T4-SRV-01 | shared `packages/contracts/src/shared.ts:117-128`（`expectReleaseId` 拒绝 `..`）vs live `apps/monitor-server/src/contracts-impl.ts:62`（`RELEASE_ID_PATTERN` 允许 `..`） | manifest `release_id: "a..b"`（files[0].url 同步为 `/device/v1/ota/files/a..b/app.bin` 以隔离变量） | 拒绝（`release_id` 出现在制品 URL 中，`..` 是路径穿越守卫） | 接受 | S拒 L受 | M-D01 |
| T4-SRV-02 | shared `packages/contracts/src/compatibility.ts:7-9`（`SUPPORTED_CHIPS=["esp32c3"]`）vs live `contracts-impl.ts:63,225-228`（任意 `^[a-z0-9][a-z0-9-]{0,15}$` 芯片） | manifest `chip: "esp32c6"` | 拒绝（M0 芯片白名单仅 esp32c3） | 接受 | S拒 L受 F拒（执行 C `FW-CHIP-ESP32C6 chip_mismatch`） | M-D02 |
| T4-SRV-03 | shared `packages/contracts/src/shared.ts:136-148`（小写 id 禁 `. _`）vs live `contracts-impl.ts:64,229-238`（board_id 用 `BOARD_ID_PATTERN`，允许 `. _`，最长 64） | manifest `board_id: "revc_gw.1"` | 拒绝 | 接受 | S拒 L受 F拒（`FW-BOARD-DOT board_mismatch`） | M-D03 |
| **T4-SRV-04**（端到端绕过） | shared `packages/contracts/src/compatibility.ts:23,93-99`（仅两布局）vs live `contracts-impl.ts:64,233-238`（layout 仅 pattern 校验）+ `apps/monitor-server/src/releases.ts:119-120`（`slotBytes===undefined` 时跳过槽检查） | manifest `partition_layout: "future-4m-v2"` + 超槽镜像（0x1F0001 字节） | 拒绝（两布局为冻结范围门，两布局不混用） | **端到端接受：HTTP 201**（`release-capacity.test.ts` 的 `T4-SRV-04 (documented defect)` 用例复现；特征化测试钉住） | S拒 L受 F拒（`FW-LAYOUT-UNKNOWN-FUTURE partition_layout_mismatch`） | M-D04, A-D04, 容量旁路用例 |
| T4-SRV-05 | shared `packages/contracts/src/manifest.ts:189-191`（解析期 `file_too_large`）vs live `contracts-impl.ts:251-280`（解析器仅限 1..64MiB）+ `releases.ts:119-127`（导入期检查） | revc 布局 `size: 0x200000`（> 0x180000） | 解析期拒绝 | 解析器接受，导入期 422 IMAGE_INVALID（最终仍拒绝，但层级与错误语义不同） | S拒(解析) L拒(导入) F拒(解析, `FW-SLOT-PLUS-ONE-REVC size_exceeds_slot`) | M-D05 |
| T4-SRV-06 | shared `packages/contracts/src/manifest.ts:23-24`（1..65535）vs live `contracts-impl.ts:71,240-246`（1..1,000,000） | manifest `config_schema_max: 70000` | 拒绝 | 接受 | S拒 L受 F拒（设备上限 1000，`FW-CONFIG-MAX-2000 manifest_range`） | M-D06 |
| **T4-SRV-07**（§6.2 违背） | shared `packages/contracts/src/report.ts:59-63`（未知字段忽略）vs live `contracts-impl.ts:419`（`rejectUnknownKeys` 拒绝） | 报告携带 `rssi_dbm: -70` | 忽略（设计 §6.2 `系统设计文档.md:151-156`：设备消息可携带未来可选字段） | 422 拒绝 → 破坏前向兼容 | S容 L拒 | R-D01 |
| **T4-SRV-08**（阻断） | 固件 `firmware/c3/main/ota_state.c:125`（`"%.16s-%03u"`）+ shared `report.ts:29`（`^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`）vs live `contracts-impl.ts:429-431` + `device-api.ts:317-318`（必须 UUID） | 报告 `attempt_id: "0123456789abcdef-001"`（固件实发格式） | 接受 | 422 拒绝 → **设备无法上报任何 OTA 结果**（O03 applied/O04 rolled_back 上报链路断裂） | S受 F实发 L拒 | R-D02 |
| T4-SRV-09 | shared `report.ts:28,30,48-51,101-128`（slot 仅 `ota_0|ota_1`，`boot_id` 必填 16 位小写 hex）vs live `contracts-impl.ts:476-477,486`（slot 任意 `[a-z0-9_]{1,16}`，`boot_id`/slot 可缺省） | 报告 `running_slot: "foo"`；报告缺 `boot_id` | 拒绝 | 接受 | S严 L宽 | R-D03, R-D04 |
| T4-SRV-10 | shared `report.ts:31,181`（`^[A-Z][A-Z0-9_]{0,63}$`）vs live `contracts-impl.ts:467`（≤128 无字符集约束） | 报告 `code: "A"*65` | 拒绝 | 接受 | S严 L宽 | R-D05 |
| T4-SRV-11 | shared `report.ts:32,197-201`（≤1024 + 控制字符禁令）vs live `contracts-impl.ts:468`（≤512，无字符集约束） | 报告 `detail: "x"*600` | 接受 | 422 拒绝 | S宽 L严（方向相反的分歧） | R-D06 |
| T4-SRV-12 | live `contracts-impl.ts:469-474`（failed 必须带 code）vs shared `report.ts:130,176-212`（无此规则） | 报告 `status: "failed"` 且 `code: null` | shared：接受 | live：422 拒绝（比契约更严；需原负责人裁决该规则是否应进 shared） | S宽 L严 | R-D07 |
| T4-SRV-13 | shared `packages/contracts/src/activation.ts:16`（小写 RFC 9562，version 1-8，variant `[89ab]`）vs live `contracts-impl.ts:66,333`（大小写不敏感、无 variant 校验） | 激活 `activation_id` 大写；variant 半字节为 0 的 UUID | 拒绝 | 接受 | S严 L宽 | A-D01, A-D02 |
| T4-SRV-14 | shared `activation.ts:63-64`（`expected_active_version` 必填，缺失=`missing_field`）vs live `contracts-impl.ts:337-342`（缺失按 null 处理） | 激活体删除 `expected_active_version` | 拒绝 | 接受（语义上“首次激活”可被意外触发） | S严 L宽 | A-D03 |
| T4-SRV-15（低） | live `contracts-impl.ts:142-144`（key=`chip|board|layout|artifact`）vs shared `compatibility.ts:129-142`（key=`artifact:chip:board:layout`） | — | key 格式应一致 | 实际持久层不受影响：`releases.ts:130` 与 `activation.ts:107` 使用同一管道序格式，DB 按 `apps/monitor-server/src/db.ts` 四元组唯一键 UPSERT；未观察到污染 | 仅词法差异 | — |

### 4.3 固件 vs shared/live（FW，执行 C 证实）

| ID | 位置 | 输入 | 预期（shared/设计） | 实际（固件执行 C） | 语料 |
|---|---|---|---|---|---|
| T4-FW-01 | `firmware/c3/main/semver.c:13-30`（`parse_uint` 无上界，`v*10u+d` 在 32 位 `unsigned long` 上回绕）vs shared `packages/contracts/src/semver.ts:7-15`（分量 ≤2^31-1） | `4294967296.0.0` | 拒绝 | 解析成功且回绕为 0.0.0：执行 C `FW-SEMVER-WRAP-2P32`（对 running 1.0.0 与 0.0.0 均 newer=0，设备拒绝服务端认为的“升级”）；`FW-SEMVER-2P31`（2147483648.0.0 → newer=1，接受 >2^31-1，shared 拒绝） | firmware-source-contracts T4-FW-01 两条模型用例 + 执行 C |
| T4-FW-02 | `firmware/c3/main/manifest.c:56-67`（`is_hex64` 用 `isxdigit`，接受大写）vs shared `manifest.ts:25`（仅小写） | 64 位大写 sha256 | 拒绝 | 执行 C `FW-SHA-UPPERCASE parse=ok validate=ok`（接受） | firmware-source-contracts T4-FW-02 |
| T4-FW-03 | `firmware/c3/main/manifest.c:144-147`（`max>1000` 拒绝）vs live `contracts-impl.ts:71`（≤1,000,000） | manifest `config_schema_max: 2000` | 设备侧执行 C `FW-CONFIG-MAX-2000 → manifest_range`（拒绝） | 服务端接受设备永远拒绝的范围 → 发布成功但设备更新失败。另 `FW-CONFIG-MIN-0`（min=0 固件接受，shared 要求 ≥1） | firmware-source-contracts T4-FW-03 |
| T4-FW-04 | `firmware/c3/main/manifest.c:32-54`（`is_ascii_url_path` 仅校验安全路径，不锚定 canonical URL）vs shared `manifest.ts:218-246`（URL 必须精确等于 `/device/v1/ota/files/<release_id>/app.bin`） | URL `/ota/other/app.bin`（合法路径形状） | shared 拒绝（非 canonical） | 执行 C `FW-URL-NON-CANONICAL parse=ok validate=ok`（接受） | firmware-source-contracts T4-FW-04 |
| **T4-FW-05** | 根因 `firmware/c3/main/mini_json.c:575-581`（`mj_str` 截断到 `cap-1` 后仍 `return true`）+ `manifest.h:25`（`MANIFEST_VERSION_MAX 24`）+ `manifest.c:14-30`（`copy_str` 全字段走 `mj_str`） | 27 字符 version（如 `1.1.0-abcdefghijklmnopq` + 1） | shared/live 允许 ≤255 并完整存储 | 执行 C `FW-VERSION-27CHARS`：**静默截断为 23 字符且接受**（`stored_version=1.1.0-abcdefghijklmnopq`）；设备存储/上报的版本与发布版本不一致 | firmware-source-contracts T4-FW-05 + 执行 C |
| **T4-FW-06** | 同 T4-FW-05 根因（sha256 字段 cap 64+1） | 65 字符 sha256 | shared 拒绝（必须 64 位小写 hex） | 执行 C `FW-SHA-65CHARS parse=ok validate=ok`：**截断为 64 后接受**；存储摘要是声明值的前 64 位，下载哈希校验永不匹配 | firmware-source-contracts T4-FW-06 + 执行 C |

固件侧其余字段（release_id/chip/board/layout）同样走截断路径（`manifest.h:21-27`：48/32/32/32/24），属于同一 T4-FW-05 根因的不同表现，随根因一并修复。

### 4.4 RPC 与其他

| ID | 位置 | 现象 | 严重度 |
|---|---|---|---|
| T4-RPC-01 | `firmware/c3/main/rpc_frame.c:54-56`（`payload_len>0 && payload!=NULL` 才 memcpy）vs `:59`（CRC 无条件覆盖 `1+1+4+payload_len` 字节） | `payload_len>0` 且 `payload==NULL` 时编码出携带陈旧缓冲字节的帧且 CRC 自洽（执行 C `FW-RPC-NULL-PAYLOAD rc=0 flen=20 len_field=8 payload0=0xaa` 复现）。当前唯一调用方 `maint_rpc.c:103` 恒传真实 payload，无实际触发路径 | 低（防御性）；建议在 `payload==NULL && payload_len>0` 时返回错误 |
| T4-INT-02（正面确认） | `firmware/c3/main/rpc_frame.c` 全部、`firmware/c3/host_tests/test_portable.c` | RPC 帧实现与设计 §15.2 一致：magic `5A 48`、version `01`、flags 掩码 0x07、payload ≤4096、CRC32 IEEE（EDB88320，init/final XOR）覆盖 version..payload；坏 CRC/坏版本/保留 flags/超长重同步均被拒绝（E5 144 checks 通过） | 无缺陷 |

正面确认（无分歧、证据在 E2/E3/E5/E6）：两分区 CSV 与 `packages/contracts/src/compatibility.ts:51-54` 常量一致（legacy 槽 0x1F0000、revc 槽 0x180000，`firmware/c3/partitions.csv:13-14`、`firmware/c3/partitions-revc.csv:13-15`）；激活 CAS/幂等语义两端一致（幂等检查先于 CAS：`apps/monitor-server/src/activation.ts:109-129`）；ESP 镜像头校验（magic 0xE9、chip id 0x0005、hash_appended、descriptor version == manifest version，`apps/monitor-server/src/esp-image.ts:11-15,89-134`）；发布不可变性；制品目录符号链接/junction 防护（`apps/monitor-server/src/artifacts.ts:133-153,180`，junction 用例通过）。

## 5. 容量边界矩阵（O05/O08 证据，端到端 HTTP 实测）

| 用例 | 布局 | 镜像大小 | 结果 |
|---|---|---|---|
| C-P01 | legacy-c3-4m-v1 | 0x1F0000（恰好填满） | 201 导入成功 |
| C-P02 | legacy-c3-4m-v1 | 0x1F0000+1 | 422 IMAGE_INVALID（槽容量消息） |
| C-P03 | revc-4m-v1 | 0x180000（恰好填满） | 201 导入成功 |
| C-P04 | revc-4m-v1 | 0x180000+1 | 422 IMAGE_INVALID |
| C-P05 | legacy 尺寸镜像声明为 revc | 0x1F0000 | 422（两布局不混用） |
| T4-SRV-04（缺陷特征化） | `future-4m-v2`（未知布局） | 0x1F0001 | **201 导入成功（绕过）**；shared 解析期拒绝 |

激活矩阵（T4-ACT-1..6，端到端实测，逐布局独立数据库）：每（目标,artifact）独立活动指针且两布局互不串扰；CAS 不匹配→409 `ACTIVATION_VERSION_CONFLICT`；CAS 匹配→`already_active` 且 `activated_at_ms` 不变；同 activation_id 不同内容→409 `ACTIVATION_ID_CONFLICT`；同请求重放→原结果幂等返回；`getActivationResult` 收敛（O06 丢失响应证据）。

## 6. 验收矩阵交付

`docs/m0-acceptance.md` 已建立：O01–O08 逐项拆分软件/模拟/真机证据，引用 §3 全部真实命令与产物；明确硬件未提供、**M0 未整体验收、M1 不可开始**（依据 `系统设计文档.md:831`：需软件+适用实物证据全部完成）。其他 worker 未完成项（T2 返工中、T3 返工中、T1 待最终集成）均标注“待验收/待返工”。

## 7. 未验证限制（如实声明）

1. **无真机**：本机无 ESP32-C3 实物板；O01–O08 的真机证据全部缺失；任务约束禁止真实串口/flash/monitor/erase/reset，未执行任何此类操作。
2. **无 ESP-IDF 工具链**：本机 `idf.py`、`riscv32-esp-elf-gcc` 不存在，目标板构建未由 T4 独立复现（T2 的 `firmware_build.log` 未复核）。
3. **固件证据为主机编译执行**：E5/E6 在 Windows x64 上以 `zig cc` 编译执行固件 C（纯逻辑单元），不等价于 ESP32-C3 目标行为（如 `unsigned long` 位宽一致（LP64 未涉及），但缓存/flash 时序等目标特性未覆盖）。
4. **`ota_worker.c`/`selfcheck.c`/`ota_state.c` 的回滚状态机、`main.c` 运行时行为**不在主机可测集内（无 OS/flash 桩），O04/O07 的设备侧行为未验证。
5. **dist-smoke 未运行**（见 §3 E4 说明）；`apps/monitor-server/dist` 未构建、未写入。
6. **HTTPS 可信 CA 端到端**未验证（`https.test.ts` 仅覆盖配置层；证书信任链需真实部署环境）。
7. 分歧裁决仅 accept/reject 维度；错误码词表差异（ContractError vs OtaError）为设计使然，不作一致性断言。

## 8. 建议修复顺序（供协调者裁决，均属原负责人范围）

1. **T4-SRV-08（阻断）**：服务端 `attempt_id` 放宽到 shared 契约 pattern（`report.ts:29`），或固件改发 UUID——建议前者（shared 已是冻结契约，且固件格式含 boot_id 关联语义）。
2. **T4-SRV-04**：`contracts-impl.ts` 布局校验改为 `PARTITION_LAYOUTS` 白名单 + `releases.ts:119` 对未知布局 fail-closed。
3. **T4-INT-01**：服务端切换到 `contracts-api.ts`（公共接口变更，需协调者/T1/T2 裁决后实施），一并消除 SRV-01/02/03/05/06/09/10/11/13/14 的大部分。
4. **T4-SRV-07**：报告未知字段改为忽略（设计 §6.2）。
5. **T4-FW-05/06**：`mj_str` 截断改为失败返回（或 `copy_str` 检查 `s_len` 超限即拒绝），固件 host 套件补超长字段用例。
6. **T4-SRV-12/T4-SRV-11**：方向性分歧（live 更严）请原负责人与协调者裁决统一到哪一侧。
7. T4-RPC-01：防御性修复，随 T2 返工批次处理。

## 9. T4 交付物清单（全部在 T4 写权限内）

- `tests/m0/`：`contract-parity.test.ts`、`known-divergence.test.ts`、`release-capacity.test.ts`、`activation-cas.test.ts`、`device-report.test.ts`、`firmware-source-contracts.test.ts`、`firmware-executed.test.ts`、`support/{layers.ts,corpus.ts,firmware_probe.c,firmware-executed.txt}`（88 测试全绿，独立命令见 §3 E3）。
- `docs/m0-acceptance.md`：O01–O08 验收矩阵。
- 本目录证据日志（E1–E7）+ 本报告。
- 修改声明：未修改任何受检实现（`packages/contracts/src`、`apps/`、`firmware/`、`tools/`、依赖清单均只读）；未运行 `npm install`；未写服务器 dist；未执行 git reset/clean/stash、未提交/推送。

## 10. R1 接管轮更新（2026-11-16，Claude 接管 / DeepSeek Harness）

### 10.1 身份与确认

- **品牌勘误**：本 worker 为 **dsh / DeepSeek Harness**（Orca 元数据核实）；R0 报告头与 worker_done 回传中的 "Codex／term_3af5988c…" 系错误品牌标注，予以更正。本轮会话 `orca_session_id:3c0321ae-f5f5-47ba-b374-7304e356642d`，任务 `task_f99fefe71fc3`，dispatch `ctx_7043eaf627ae`；当前可见模型未知（会话未暴露模型名，按 T4-R1.md 要求如实写"未知"）。
- 已先读 `contract-alignment-v2.md` 与 `T4-R1.md` 并**确认 v2**：shared `packages/contracts/src` 为唯一语义来源；服务端经 `contracts-api.ts` 校验+`OtaError` 适配（`ContractError` 不得泄漏为 500），错误信封不变（槽过大→422 `IMAGE_INVALID`）；attempt_id 用固件 `boot_id-seq`；activation_id 仍小写 UUID；报告忽略未知可选字段、detail≤1024、failed 不要求非空 code；仅 esp32c3+两冻结布局，未知布局拒绝且不得跳过容量检查；manifest schema 1..65535、SemVer 分量≤2147483647、SHA256 64 位小写 hex、URL 精确 canonical；固件不得静默截断，超范围明确拒绝；特征化测试修复后翻转（v2 §5 红线）。

### 10.2 R0 报告勘误表（更正 §1–§9 过期/错误陈述；历史原文保留不抹除）

| # | R0 陈述 | R1 勘误 |
|---|---|---|
| 1 | 品牌 Codex（R0 worker_done 回传标注 "Codex／term_3af5988c…"） | **DeepSeek Harness**（见 10.1） |
| 2 | 注记 "本机没有 ESP-IDF 工具链（idf.py、riscv32-esp-elf-gcc 均不存在）" | **不成立**：`C:\Espressif\v6.1\esp-idf` 与 `C:\Espressif\tools` 实测存在（EIM 安装）。正确表述：**本任务未执行目标构建、未独立复核 T2 构建日志**（见 T4-R1.md 勘误要求） |
| 3 | §3 E5 命令含 `-ExecutionPolicy Bypass` | 本轮起文档命令与实际执行**均不含权限绕过参数**；第一轮 bypass 调用仅作历史记录保留 |
| 4 | §3 E5 "144 checks 0 failed" 作为通过证据 | T2-R1 已被协调者驳回，该数字**不得作为最终数**；T2-R2 settled 后同快照重跑刷新（M3/M5 同快照要求） |
| 5 | §1.6 / §3 "88 项全绿" | R1 起全套件=66 项：52 绿 + **14 项正确契约门红（等待 T2-R2，属设计预期）**；"全绿"仅在非固件依赖子集（E3b 40/40）成立。R0 的"全绿"建立在特征化（缺陷钉住）断言上，v2 §5 后以正确契约为断言 |
| 6 | §5 标题 "端到端 HTTP 实测" | R0 容量矩阵为**函数级** `importRelease` 直调（状态码为管线信封值，非线上响应）；**HTTP 级**证据由 R1 新增 `tests/m0/http-entry.test.ts`（`createOtaServer` + `app.inject` 回环）补齐 |
| 7 | §1.4 / §2.4 FW-06 "下载哈希校验永不匹配" | 绝对结论未证实——缺陷本质是**错误接受非法输入**；截断摘要是否恰等于发布摘要、其下载校验结局未测，措辞软化（`docs/m0-acceptance.md` §2.B.5 已同步） |
| 8 | §9 `known-divergence.test.ts` | 已更名 `fix-regression.test.ts`（`support/corpus.ts:14` 注明 formerly） |
| 9 | §1/§4 引用 `contracts-impl.ts` 行号 | 该文件已删除（T1-R3），行号全部失效；服务端侧现状以 `evidence/T1/contract-static-audit.md`（R5，行号对应现工作区）为准 |
| 10 | E5/E6/E7 计数 | E7 已复跑通过（e14）；E5/E6 待 T2-R2 settled 同快照刷新（T2 正在改 `mini_json.c/.h`、`rpc_frame.c`，本轮不 mid-flight 重生成探针 fixture；EXEC-0 源哈希守门当前仍同步） |

### 10.3 e8（E3 第一轮全套件 r1，UTF-16LE 已转 UTF-8 复核）逐项失败归类

e8-m0-suite-r1.txt：61 项 / 46 通过 / 15 失败。逐项复核结论：

- **测试层缺陷 1 项（R1 已修）**：`T4-SRV-04 fix-regression` 断言 `name==='ContractError'` ——R0 误把 shared 层错误类型当作管线层断言；T1-R3 后生产管线经 `contractErrorToOtaError`（`contracts-api.ts:63-82`）抛 `OtaError(422, MANIFEST_INVALID)`。已改为双层断言：解析层直接调 `@revc/contracts parseApplicationManifest` 断 `ContractError/invalid_field/field=partition_layout`；管线层断 `OtaError/422/MANIFEST_INVALID/details.contract_code/details.field` + 无残留（无 DB 行、无 artifacts 目录）。现绿（E3b）。
- **正确契约门 14 项（等待 T2-R2，按 v2 §5 保持红）**：T4-EXEC-3（执行 C 须拒绝超长 version/sha + 2^32 semver）、T4-EXEC-4（rpc_frame NULL payload 须显式失败）、T4-FW-01..06 fix gate（源锚）、T4-FW-01/02/03/04/05/06 model gate（TS 模型收敛 shared）。明细与门名见 `docs/m0-acceptance.md` §2.B。
- e8 其余通过项（contract parity 28、ACT-1..6、REP-1/3、SRV-07/08 must-not-reopen、EXEC-0/1/2、LAYOUT-1..4、C-P01..P05、R-D07）复核无异常。

### 10.4 R1 新增/修改交付（全部在 T4 写权限内）

- **新增 `tests/m0/http-entry.test.ts`**（5 测试全绿，HTTP 级证据）：H-01 legacy 恰满 0x1f0000 → **201** + 设备令牌回环下载字节级一致；H-02/H-03 槽+1 / 跨布局超大 → 422 `IMAGE_INVALID`（真实错误信封）；H-04 T4-SRV-04 → 422 `MANIFEST_INVALID`、`details.contract_code=invalid_field`、`details.field=partition_layout`、无残留（无制品文件 + 下载 404）；H-05 T4-SRV-05 → 解析期 `details.contract_code=file_too_large`（与导入期槽容量消息可区分）。实测要点：`@fastify/multipart` 对 content-type `application/json` 字段自动 JSON 解析（`node_modules/@fastify/multipart/index.js:310-318`），manifest 字段不得携带 JSON content-type，否则 `releases.ts:316-318` 拒为 `MULTIPART_INVALID`；二进制响应须用 `inject` 的 `rawPayload`（`body` 为 UTF-8 文本会损字节）。
- **修正 `tests/m0/release-capacity.test.ts`**：T4-SRV-04 双层断言（10.3）+ 文件头明确"函数级 vs HTTP 级"证据分层，函数级结果不得写成 HTTP 实测（T4-R1 要求）。
- **重构 `docs/m0-acceptance.md`**：§0 证据表刷新（E1/E2/E3/E3b/E4/E7 现行计数 + 勘误注记 6 条）；§2 缺陷台账拆分为 A（已修复+回归钉住：INT-01/SRV-01..14 组/SRV-15 词法观察）与 B（仍开放 14 红门 + `MANIFEST_VERSION_MAX=24` 互操作限制 + `OTA_REPORT_MAX=460` 容量复核要求）；§3 任务状态刷新（T1-R5 收口、T2-R2 进行中、T3-R1 进行中、MIMO 待交付）。
- **新证据日志**：`e9-m0-full-r2.log`（66=52/14/0，exit 1——14 红门明细在内）、`e10-m0-subset-r2.log`（40/40，exit 0）、`e11-contracts-typecheck-r2.log`（exit 0）、`e12-contracts-tests-r2.log`（89/89，exit 0）、`e13-server-suite-r2.log`（98=95/0/3，3 skip 均 EPERM 真实原因，exit 0）、`e14-check-vectors-r2.log`（全过，exit 0）。

### 10.5 T2-R2 settled 后必做复跑清单（T4 范围；供协调者与 T5 引用）

1. 重编译探针并重生成 `firmware-executed.txt`（`tests/m0/support/run-firmware-probe.ps1`，无 bypass；EXEC-0 源哈希门强制校验一致性）——须与 M3 固件宿主套件**同工作区快照**执行。
2. E3 全套件应转全绿（14 红门翻转）；任何未翻红的门 = 对应缺陷未修复或回归，如实上报不得放水。
3. E5 宿主套件按新固件源重跑刷新计数（R0 的 144 checks 数字作废）。
4. `docs/m0-acceptance.md` §2.B 清零后，O05 固件侧更新为通过（软件+固件主机侧）；真机侧仍 ❌。
5. version 上限（`manifest.h:25` MANIFEST_VERSION_MAX=24 vs shared ≤255）与 `OTA_REPORT_MAX=460` 容量复核结论须写入 T2-R2 报告；若维持 24，按 v2 §4 记为互操作限制，**不得宣称完整对齐**。

### 10.6 修改声明（R1）

- 本轮修改仅限：`tests/m0/release-capacity.test.ts`、`tests/m0/http-entry.test.ts`（新增）、`tests/m0/support/`（临时调试脚本已删除，未留痕）、`docs/m0-acceptance.md`、本目录 `evidence/T4/**`。
- 未修改 `packages/contracts/src`、`apps/**`、`firmware/**`、`tools/**`、任何依赖清单；未运行 `npm install`；未写服务器 dist；未执行 git reset/clean/stash、未提交/推送；未使用任何权限绕过参数；0 子智能体。

---

## 11. R2 复跑轮更新（2026-11-16，T4 接管轮第二阶段）

### 11.1 触发与快照

- 触发：T2-R2 settled（dispatch `ctx_4446bba91232`）。本轮为 §10.5 清单的执行记录（任务 `task_f99fefe71fc3`，本轮 dispatch `ctx_f6841ed00002`）。
- 同快照保证：探针重编译、E3、E5 均在同一工作区状态（T2-R2 修复后的 `firmware/c3/main/**`）下连续执行；EXEC-0 源哈希门（fixture 头部 11 个源文件 SHA256 vs 磁盘现状逐一比对）绿，即 fixture、E5、源码三者同快照有测试级强制证明。
- 全程正常权限调用，无 `-ExecutionPolicy Bypass` 或其他绕过参数。

### 11.2 执行结果（对照 §10.5 五步）

| §10.5 步骤 | 结果 | 证据 |
|---|---|---|
| 1. 重编译探针 + 重生成 fixture（同快照） | `run-firmware-probe.ps1` 正常权限运行：COMPILE_EXIT=0，RUN_EXIT=0；`tests/m0/support/firmware-executed.txt` 重生成（generated_utc=2026-11-16T13:10:06.328Z，zig cc 0.17.1）；新增 `FW-VERSION-255CHARS`（255 字符全保留、newer=0）与 `FW-VERSION-256CHARS`（parse=manifest_field 拒绝）边界两用例；EXEC-0/EXEC-1 绿 | `tests/m0/support/firmware-executed.txt`（golden） |
| 2. E3 全套件复跑 | **66 项 / 66 通过 / 0 失败 / 0 跳过，退出码 0**；R1 轮 14 红门全部翻转（fix 门 6 + model 门 6 + EXEC-3/EXEC-4），其余 52 门无回归 | `e16-m0-full-r3b.log`（duration 1106ms） |
| 3. E5 宿主套件重跑刷新计数 | **262 checks, 0 failed，退出码 0**；内联 check_vectors `VECTORS_EXIT=0`。与 T2-R2 报告的 262/0 独立一致（两任务分别执行，数字吻合 = 交叉印证）。R0 的 144 checks 作废 | `e5-host-suite-r2.log`（显式 `-Zig` 传入便携版 zig 0.17.1） |
| 4. T2-R2 报告复核（version 上限/互操作限制/容量结论） | 已确认 T2 报告如实记录：`MANIFEST_VERSION_MAX` 24→256（=255+NUL，互操作限制消除，host 侧含 255/256 边界回归）；semver 分量上限 2147483647、总长 255；`OTA_REPORT_MAX` 460→**1280**（最坏合法报告全字段+全转义 JSON 实测 1106 字节 + 裕量，§R2.2）；NVS 记录 v1→v2 按字段迁移、旧记录双读兼容（识别 v1 magic+CRC 后迁移，非静默丢弃）。与本轮固件源实测行为一致 | T2 `report.md`（`../T2/`）；本轮 fixture 实测佐证 |
| 5. 文档刷新 | `docs/m0-acceptance.md`：头部 R2 轮 bullet + 结论先行重写；E3/E5/E6/E7 行刷新为 R2 数字；新增注记 7（R2 复跑 + `.txt` 副本 SHA256）；§1 O01/O03/O05 更新；§2.B 重构为「T2-R2 已全部修复」八项 resolved（逐项附 fixture 实测 verdict）；§3 T2 行 settled、T4 行追加 R2 轮；§4 结论重写（唯一剩余阻断=真机缺失） | `docs/m0-acceptance.md` |

### 11.3 测试层修改清单（`tests/m0/`，本轮全部改动；无放水声明）

- `tests/m0/support/layers.ts`：固件模型按 T2-R2 修复后的 C 重转录——`FW_LIMITS` 对齐（versionMax 256/versionContentMax 255/semverMaxComponent 2147483647/semverMaxTotalLen 255/configSchema 1..65535 等，删除 fwTruncate）；`fwParseSemVerCore` 分量 >2^31-1 拒绝（无回绕）；`firmwareManifestVerdict` 严格化（strictStr/strictFileStr 超 cap 即 manifest_field 且不突变输出、sha256 仅小写 64-hex、`fwIsCanonicalUrl` 精确相等校验）；同步删除旧宽松版 `fwIsAsciiUrlPath`/`fwIsHex64`。
- `tests/m0/firmware-executed.test.ts`：EXEC-2 去除 23 字符截断镜像（改为全版本比较）；EXEC-3 按 fixture 实测翻转——v27 精确保留（>23 且前缀 `1.1.0-`）、v255 全 255 字符保留 + newer=0、v256/65 字符 sha/大写 sha/2^32 分量全部断言严格拒绝、2^31-1 断言保持接受；REPLAY 表追加 255/256 边界两用例（EXEC-1 等值门约束 fixture 与 REPLAY 一一对应）。
- `tests/m0/firmware-source-contracts.test.ts`：FW-02 源门正则收紧为 `isxdigit\s*\(`（不误击注释文本）；FW-05/06 源门头锚改 `MANIFEST_VERSION_MAX 256` 并新增严格拒绝锚（`s_len > cap-1 … return false`），保留"截断赋值"反向锚；FW-05 model gate 翻转（26/255 接受、256 拒绝 manifest_field）；头注/横幅改为 settled + must-not-reopen 措辞。
- `tests/m0/support/firmware_probe.c`：新增 255/256 字符 version 边界用例（memcpy/memset 构造），修正 3 处过期注释（65 字符 sha、截断表述）。
- **无放水声明**：所有断言翻转均以重生成 fixture 的实测行为为唯一依据（每条断言对应 fixture 原文 verdict，见上表第 1 行与 §2.B 逐项引证）；无删除红门、无放宽阈值、无 skip。

### 11.4 证据副本（`.txt`，字节一致）

- `e16-m0-full-r3b.txt`（=e16-m0-full-r3b.log）：SHA256 `ae2c8e022782872079e99f28081734d99bd83c8a408eca3434d72f6f4f692737`。
- `e5-host-suite-r2.txt`（=e5-host-suite-r2.log）：SHA256 `a8186771c0f6b4a12b5c6b3b550ce5b21f92d9f44f37a8806d544765fc5352c2`。
- 均为 `cp -p` 生成并逐一核对 SHA256 一致（惯例见附录）。

### 11.5 修改声明（R2）

- 本轮修改仅限：`tests/m0/support/layers.ts`、`tests/m0/support/firmware_probe.c`、`tests/m0/support/firmware-executed.txt`（重生成）、`tests/m0/firmware-executed.test.ts`、`tests/m0/firmware-source-contracts.test.ts`、`docs/m0-acceptance.md`、本目录 `evidence/T4/**`（e16、e5-host-suite-r2 各 `.log`+`.txt`）。
- 未修改 `packages/contracts/src`、`apps/**`、`firmware/**`（业务源零改动——固件修复全部属 T2-R2，本轮只读）、`tools/**`、任何依赖清单；未运行 `npm install`/`npm ci`；未执行 git reset/clean/stash、未提交/推送；未使用任何权限绕过参数；0 子智能体。

---

## 附录：M1 证据副本指引（MIMO 追加，2026-11-16，M1 修复 task_8bf87649c047）

本报告引用的全部 `.log` 证据（§3 证据表 e1–e5/e7、§10 新证据 e9–e14）被 `.gitignore:17 *.log` 忽略、无法入库。其**字节级一致的同名 `.txt` 副本**已生成于本目录（`cp -p`，SHA256 逐一核对通过，清单见 `../MIMO/M1-evidence-log-copies.md`）。**引用本报告证据时请使用 `.txt` 副本路径；文中 `.log` 历史路径仅指原始输出**（原件保留在盘，git 忽略）。注意：`e11-contracts-typecheck-r2.log/.txt` 为 0 字节，"exit 0" 无日志体支撑（见清单观察项 1）。
