# M0 验收矩阵（O01–O08）— 软件证据 / 模拟证据 / 真机证据拆分

- 需求版本：`M0-CONTINUE-20261116-v1` + `contract-alignment-v2.md` 追加裁决
- 依据：`系统设计文档.md` v3.0 §16.1（`系统设计文档.md:636-651`）、§20.2（`系统设计文档.md:831-844`）、§20.3（`系统设计文档.md:846-857`）
- 维护者：T4（独立 QA / 测试实现）；T5 最终集成验收轮（2026-11-16）由 T5 刷新 E1–E7 证据索引与 §3/§4/§5。本文件只陈述证据与状态，不改任何受检实现。
- 【R1 接管轮更新，2026-11-16】T4 由 Claude 接管（DeepSeek Harness）。本轮：确认 contract-alignment-v2；修正品牌/工具链/HTTP 证据/绕过权限命令描述/过期引用（详见 §0 注记与 `evidence/T4/report.md` §10）；新增 HTTP 入口层容量矩阵 `tests/m0/http-entry.test.ts`；T4-SRV-04 测试断言层级修正；缺陷台账按 v2 §2/§5 拆分为「已修复（回归钉住）」与「仍开放（T2-R2 待修，正确契约门红）」。
- 【R2 复跑轮更新，2026-11-16】T2-R2 已 settled（dispatch `ctx_4446bba91232`）。T4 按 `evidence/T4/report.md` §10.5 清单执行 R2 复测：以当前工作区同快照重编译固件探针并重生成 golden fixture（新增 255/256 字符 version 边界两用例，EXEC-0 源哈希守门绿）；E3 全套件 **66 项全绿，14 项正确契约门全部翻转**（§2.B 八项固件侧缺陷全部修复）；E5 宿主套件刷新为 **262 checks, 0 failed**（与 T2-R2 报告独立一致，交叉印证）；同快照复核确认 T2 报告已记录 version 上限/互操作限制/OTA_REPORT_MAX 容量结论。详见 `evidence/T4/report.md` §11 与本文件 §2.B/§3/§4 刷新。
- 结论先行（2026-11-18 实机轮 + 最终收口刷新）：**M0 整体验收 PASS，M1 允许启动。** ESP32-C3 已接入 `COM3`，O01–O08 全部 PASS；O08 完成整片备份、NVS 擦除/恢复、活动槽与 otadata 擦除/串口恢复闭环。诊断 secondary USB console 已还原为 `NONE`，正式 `0.1.14` 镜像经 OTA 安装、本地确认并补报 `applied`（`evidence/HW/289–309`）。以下历史矩阵行若与本段冲突，以本段和 `evidence/HW/report.md` 的实机证据为准。
- M1 后续拆解、传感器准备、模拟器边界与 A01/A02/A03/A05/A07/A22 验收计划见 `docs/m1-workplan.md`。
- 【2026-11-18 继续轮追加】实机进度刷新：O01–O08 均 PASS。O07 使用 `0.1.13` 专用代理完成“完整镜像下载→服务监听关闭→本地 `confirmed`→恢复监听→同 attempt 迟到 `applied` 补报”闭环（`evidence/HW/261–271`）；O08 完成 ROM/NVS/活动槽备份与恢复验证（`evidence/HW/272–288`）；最终正式配置镜像 `0.1.14` 完成构建、发布、OTA、确认与补报（`evidence/HW/289–309`）。跨电脑/新 VM 恢复流程见 `docs/hardware-vm-resume-20261117.md`。

## 0. 证据命令与产物索引（全部在本仓库根 `F:\ESP-IDF-RevC-OTA` 可复现）

| 编号 | 命令（工作目录） | 结果（2026-11-16 R2 复跑轮 + **T5 最终验收轮同快照复跑，HEAD `3ef0c56`**） | 证据日志（T5 最终 `.txt`；历史 `.log` 留存同目录） |
|---|---|---|---|
| E1 | `npm run typecheck`（`packages/contracts`） | 退出码 0（输出 66 字节，含命令/时间戳/退出码头） | `evidence/T5/07-contracts-typecheck.txt` |
| E2 | `node --test "test/*.test.ts"`（`packages/contracts`） | 89 项 / 89 通过 / 0 失败 / 0 跳过，退出码 0；`packages/contracts/src` 对 HEAD 零 diff（9 文件 SHA256 清单留证） | `evidence/T5/08-contracts-test.txt`、`evidence/T5/09-contracts-integrity.txt` |
| E3 | `node --import tsx --test "tests/m0/*.test.ts"`（仓库根，全套件） | **66 项 / 66 通过 / 0 失败 / 0 跳过，退出码 0**（T5 同快照复跑，与 R2 一致；14 项正确契约门保持绿） | `evidence/T5/11-m0-tests.txt` |
| E3b | `node --import tsx --test tests/m0/activation-cas.test.ts tests/m0/contract-parity.test.ts tests/m0/device-report.test.ts tests/m0/fix-regression.test.ts tests/m0/release-capacity.test.ts tests/m0/http-entry.test.ts`（仓库根，非固件依赖子集） | 40 项 / 40 通过 / 0 失败 / 0 跳过，退出码 0（R2 轮；T5 轮的全套件 E3 覆盖同一用例集） | `evidence/T4/e10-m0-subset-r2.log`（历史） |
| E4 | `npm test -w @revc/monitor-server`（仓库根；**T5 轮于全新 `npm run build` 之后执行**） | 98 项 / 95 通过 / 0 失败 / 3 跳过（3 项均为 Windows 符号链接权限 EPERM，含真实原因文本），退出码 0。T5 轮如实记录：根 `npm test` 先于 build 执行时 dist-smoke 因陈旧 dist 失败 1 项（`evidence/T5/03-root-test.txt`），build 后复跑全绿——非产品缺陷，为执行顺序约束（dist 冒烟必须在 build 后） | `evidence/T5/05-monitor-test-postbuild.txt`（最终）；`evidence/T5/03-root-test.txt`（顺序约束实录） |
| E5 | `powershell -File .\firmware\c3\host_tests\run_host_tests.ps1 -Zig <zig.exe>`（自动解析 zig/gcc/clang/cc，找不到时退出码 2；**命令与实际执行均不含 `-ExecutionPolicy Bypass`**） | **`262 checks, 0 failed`，内联 check_vectors `VECTORS_EXIT=0`，退出码 0**（T5 同快照复跑，与 R2/T2-R2 三方一致交叉印证；工具链便携版 Zig 0.17.1 显式 `-Zig` 传入，正常权限调用）。历史 R0 轮 `144 checks` 作废，不得引用 | `evidence/T5/12-host-tests.txt`（最终）；历史 `evidence/T4/e5-host-suite-r2.log`（`.txt` 副本同目录） |
| E6 | 固件 C 独立探针：`tests/m0/support/run-firmware-probe.ps1 -Zig <zig.exe>`（无权限绕过参数；编译输出仅写系统临时目录，不写仓库）；golden fixture `tests/m0/support/firmware-executed.txt` 头部含 generated_utc、编译器版本与**每个被哈希固件源文件的 SHA256**（EXEC-0 守门） | **T5 同快照重编译重生成：compile_exit=0，run_exit=0（34 行输出），EXEC-0 源哈希守门绿**；含 255/256 字符 version 边界、semver 2^31-1 上限、严格小写 sha256、canonical URL 等正确契约行为实证 | `evidence/T5/10-firmware-probe.txt`（T5 最终）；`tests/m0/support/firmware-executed.txt`（golden fixture） |
| E7 | `python firmware/c3/host_tests/check_vectors.py` | 向量校验由 E5 宿主套件内联执行（`VECTORS_EXIT=0`，T5 轮同一日志） | `evidence/T5/12-host-tests.txt`（内联） |

T5 轮新增同快照证据（均在 `.orca-worker-specs/20261116-m0-review/evidence/T5/`，全部经 `git check-ignore` 确认可跟踪）：

| 项 | 内容 | 结果 |
|---|---|---|
| S0 | 工作区快照（HEAD、status、diff --stat、SHA256 清单） | HEAD `3ef0c56223c42d8610aedb223d9920cb5ca395ad`，与 baseline.json 一致，无提交漂移（`00-workspace-snapshot.txt`） |
| S1 | 根链：`npm ci` → `typecheck` → `test` → `build` → `ota:demo` | 全部退出码 0（test 的 dist-smoke 顺序约束见 E4 行；`01/02/03/04/06`） |
| SP | 分区双布局 `gen_esp32part.py`（IDF venv python） | `LEGACY_EXIT=0`（ota_0 1984K@0x20000 / ota_1 1984K@0x210000）、`REVC_EXIT=0`（1536K@0x20000 / 1536K@0x1a0000 / storage 896K@0x320000）（`13-partitions.txt`） |
| SB | ESP-IDF v6.1.0 目标构建（EIM profile，MSYSTEM 移除，`idf.py -B firmware\c3\build -C firmware\c3 build`） | `IDF_BUILD_EXIT=0`，binary 0xf5520 ≤ 0x1f0000（51% free），与 T2-R2 一致（`14-idf-build.txt` + driver `14-idf-build-driver.ps1`） |
| SD | monitor-server `test:dist`（dist 冒烟独立入口） | 退出码 0：healthz 200 + multipart import 201 + dts 消费者检查（`15-monitor-test-dist.txt`） |
| SC | ota-cli 54/54 与 `--help` | 退出码均 0；HTTP 500 → stderr 断言 `SERVER_500`（`tools/ota-cli/test/cli-guards.test.ts:375-391`）；`ota:demo` 全链无 token 泄漏（仅 sha256 摘要与 `--token-file` 旗标）（`16-ota-cli-test.txt`、`17-ota-cli-help.txt`、`06-ota-demo.txt`） |

注记（R1 接管轮勘误与说明）：

1. **工具链勘误（R1）**：本机**存在** ESP-IDF v6.1 工具链安装（`C:\Espressif\v6.1\esp-idf` 与 `C:\Espressif\tools`，EIM 方式，本轮已实测确认目录存在）。R0 时代"本机没有 ESP-IDF 工具链"的表述**不成立**，正确表述是：**本任务未执行目标构建、未独立复现 T2 的固件构建日志**；目标构建证据属 T2 范围（见 T4-R1.md 的勘误要求）。探针/宿主测试用 T2 放置的便携版 Zig 0.17.1（`zig cc`）；E6 探针脚本回退序实测落到 zig（R0 时点 PATH 上无可用 cc/gcc/clang）。
2. **HTTP 证据层级（R1）**：`tests/m0/release-capacity.test.ts` 为**函数级**证据（直接调用 `importRelease` 管线，状态码为管线 `OtaError` 信封值，非线上响应）；**HTTP 级**证据由新增的 `tests/m0/http-entry.test.ts` 提供——经 `createOtaServer` 真实 Fastify 路由 + `app.inject` 回环（真实路由/认证/ multipart 解析/错误信封，无端口无硬件），覆盖 H-01（legacy 恰满 201 + 字节级回环下载）、H-02/H-03（槽+1 422 `IMAGE_INVALID`、跨布局 422）、H-04（T4-SRV-04 HTTP 422 `MANIFEST_INVALID`，`details.contract_code=invalid_field`、`details.field=partition_layout`，无残留：无制品文件 + 下载 404）、H-05（T4-SRV-05 解析期 `file_too_large` 信封）。E3b 40 项含这 5 项。
3. **错误分层（R1，v2 裁决）**：`ContractError` 仅在 shared 解析层可见（`tests/m0/release-capacity.test.ts` 直接断言 `@revc/contracts parseApplicationManifest` 抛出 `ContractError/invalid_field`）；生产管线（`apps/monitor-server/src/contracts-api.ts:63-82` `contractErrorToOtaError`）统一翻译为 `OtaError(422, MANIFEST_INVALID)` 且保留 contract_code/field 于 details，不得以 500 或裸 ContractError 泄漏。
4. **multipart 要点（R1 实测发现）**：`@fastify/multipart`（`node_modules/@fastify/multipart/index.js:310-318`）会对 content-type 以 `application/json` 开头的字段自动 JSON 解析，`apps/monitor-server/src/releases.ts:316-318` 因此要求 manifest 字段不得携带 JSON content-type（否则 value 变对象被拒 `MULTIPART_INVALID`）。`tests/m0/http-entry.test.ts` 的 builder 已按此构造（与 T1 `test/helpers.ts` 的 `buildMultipartBody` 同形）。
5. E4 当前计数（98=95/0/3）较 T1-R5 交付时（93=90/0/3）增长，为 T1 后续合法增补（S-A/S-B 等动态场景已入 `sad-scenarios.test.ts` 并在 E4 中通过）；3 个跳过项均有 EPERM 真实原因文本，非静默。
6. "真机"在本文件中一律指 ESP32-C3 实物板 + 真实串口/USB 的证据；本任务环境明确禁止且未提供。
7. **R2 复跑轮说明（T4，2026-11-16）**：T2-R2 settled（dispatch `ctx_4446bba91232`）后，T4 以当前工作区同快照重编译探针（`tests/m0/support/run-firmware-probe.ps1`，正常权限调用，无绕过参数）并重生成 `tests/m0/support/firmware-executed.txt`，随后复跑 E3/E5——三组证据同快照，满足同快照证据要求。R2 产生的 `.log` 按 `.gitignore` 惯例不入库，均留字节一致的 `.txt` 副本并核对 SHA256：`e16-m0-full-r3b.txt` = `ae2c8e022782872079e99f28081734d99bd83c8a408eca3434d72f6f4f692737`，`e5-host-suite-r2.txt` = `a8186771c0f6b4a12b5c6b3b550ce5b21f92d9f44f37a8806d544765fc5352c2`（副本清单见 `report.md` 附录，实测经过见 §11）。E5 的 262/0 与 T2-R2 报告为两个任务独立执行的一致结果，构成交叉印证。

## 1. 逐项验收矩阵

图例：✅=有可复现软件证据且通过；🟡=部分/有保留；❌=未执行或未通过；⏳=等待其他任务返工/集成。

| 项 | 设计要求（`系统设计文档.md:837-844`） | 软件证据 | 模拟/主机证据 | 真机证据 | 状态 |
|---|---|---|---|---|---|
| O01 | 锁定 ESP-IDF 构建最小A；核对实际 Flash 容量；首次串口安装后能读 USB 身份、版本、分区及 NVS；安全 GPIO 正确 | 分区表交叉验证：E3 `firmware-source-contracts.test.ts` LAYOUT-1..4 断言 `firmware/c3/partitions.csv`（legacy-c3-4m-v1：ota_0 0x20000/0x1F0000、ota_1 0x210000/0x1F0000、无 storage）与 `firmware/c3/partitions-revc.csv`（revc-4m-v1：ota_0 0x20000/0x180000、ota_1 0x1a0000/0x180000、storage 0x320000/0xe0000）和 `packages/contracts/src/compatibility.ts:51-54` 完全一致；contracts 类型检查与 89 项测试通过（E1/E2） | 固件纯逻辑在主机真实执行：E5 R2 `262 checks, 0 failed`（与 T2-R2 报告一致）+ E6 探针同快照重生成（EXEC-0 源哈希守门绿；含 255/256 字符 version 边界、semver 2^31-1 上限、严格小写 sha256、canonical URL 等正确契约行为实证） | ❌ 无 C3 板：USB 身份读取、版本/分区/NVS 上报、安全 GPIO 均未在实物上验证；ESP-IDF v6.1 工具链本机存在（EIM），目标构建证据属 T2 范围（T2-R2 已交付，待协调者核验） | **未验收**（真机证据缺失；固件主机侧 R2 全绿） |
| O02 | 不启动 Broker、不接传感器；通过 USB 认证配置 WiFi/可信时间；验证 HTTPS 证书和设备 Token；最小发布/文件/结果 API 可用 | 最小发布/文件/结果 API：E4 全绿 98=95/0/3（releases 含 canonical URL/槽容量/不可变性；device 含跨目标 403、制品完整性头、报告幂等；activation CAS；https；app）；服务/设备凭据分离见 `apps/monitor-server/src/auth.ts`；**R1 新增 HTTP 入口级**：E3b http-entry H-01 真实路由 201 + 设备令牌回环下载字节级一致 | 回环启动：E4 `start.test.ts` 在 127.0.0.1 引导并应答 `/healthz`；生产配置加载器 `config.test.ts`（E4） | ❌ USB 认证、WiFi 配网、可信时间获取、设备侧 HTTPS 证书验证均需真机；CLI 侧 O02 流程属 T3，R1 修复进行中（见 §3） | **部分**：服务端软件层通过；设备侧与 CLI ⏳ |
| O03 | 发布并激活 B，A 下载到非活动槽、重启 B、本地确认成功并上报 applied；A 仍为可恢复的上一有效版本 | 激活语义：E3b `activation-cas.test.ts` T4-ACT-1..6（每（目标,artifact）独立活动指针、两布局互不串扰；CAS 不匹配 409 `ACTIVATION_VERSION_CONFLICT`；重复 activation_id 不同内容 409 `ACTIVATION_ID_CONFLICT`；同请求幂等重放）；E4 activation 11 项；发布不可变性（E4 releases）；**T4-SRV-08 已修复（T1-R3）**：固件 `boot_id-seq` attempt_id 经 `apps/monitor-server/src/contracts-api.ts` shared 校验被接受，回归钉住于 E3b `device-report.test.ts`（must-not-reopen），设备上报链路服务端侧已解除阻断 | 合成 ESP 镜像端到端：E3b `release-capacity.test.ts` C-P01/C-P03（两布局恰满槽 201）+ E3b http-entry H-01/H-03（HTTP 201/422/跨布局） | ❌ A/B 槽切换、重启、本地确认、applied 上报的设备闭环未在真机执行；固件侧 R2 已修复（报告队列 `OTA_REPORT_MAX` 460→1280、NVS v1/v2 双读兼容，主机侧证据绿），设备闭环仍需真机 | **部分**：服务端语义通过且 SRV-08 服务端侧已解除；固件主机侧 R2 已修复；设备闭环待真机 |
| O04 | B 本地自检失败或确认前复位，自动回 A，上报 rolled_back，网络/身份/NVS/storage 配置不丢失 | 报告通道：rolled_back 属合法终态（`packages/contracts/src/report.ts:21`，E2；E4 device 报告追加幂等）。回滚决策逻辑位于 `firmware/c3/main/ota_worker.c`/`selfcheck.c`，不在主机可测集内 | E5/E6 仅覆盖纯逻辑单元，**不含** ota_worker/selfcheck 的回滚状态机 | ❌ 自检失败触发回滚、确认前复位、配置保持全部需要真机 | **未验收**（真机必需；软件证据仅覆盖报告通道与单元逻辑） |
| O05 | 错哈希/长度/芯片/板卡/布局/schema、超槽大小、错 Token 均拒绝；活动槽与配置不受损 | **T4 拒绝矩阵**：E3b `contract-parity.test.ts` 28 项一致用例（错芯片/板卡/布局、sha 非小写/非 64 位、非 canonical URL、schema 越界、超槽等在 shared 与服务端一致拒绝）；E3b 两布局容量边界（函数级）+ **http-entry H-02/H-03/H-04/H-05（HTTP 级，R1 新增）**；E4 releases/device。**T4-SRV-04/T4-SRV-05 已修复（T1-R3）并以双层证据钉住**（解析层 ContractError + HTTP 422 `MANIFEST_INVALID`/`file_too_large`，无残留）；**固件侧缺陷 T4-FW-01..06/T4-RPC-01 经 T2-R2 修复，E3 14 项正确契约门 R2 复跑全绿（见 §2.B）** | E6 执行 C：FW-CHIP-ESP32C6→chip_mismatch、FW-BOARD-DOT→board_mismatch、FW-LAYOUT-UNKNOWN-FUTURE→partition_layout_mismatch（设备侧对未知布局严格，绕过曾只发生在服务端，现已修复）、FW-SLOT-PLUS-ONE→size_exceeds_slot；超长字段行为由 EXEC-3 钉住（≤255 精确保留、256/65 严格拒绝） | ❌ "活动槽与配置不受损"需真机断电/破坏性注入验证 | **部分**：拒绝矩阵软件层（shared+服务端+HTTP 入口+固件主机侧）全绿；真机未验收 |
| O06 | 下载/写入中断及断电后能继续运行旧版；激活响应丢失后按 activation_id 查询收敛，不误报 | 服务端收敛：E3b T4-ACT-6 + E4 activation 丢失响应用例（按 activation_id 幂等返回原结果）；发布不可变 | 固件下载续传/断电恢复逻辑在 `ota_worker.c`，不在主机可测集内 | ❌ 断电/中断注入需真机；CLI 侧 O06 流程属 T3 ⏳（返工中） | **部分**：服务端收敛语义通过；设备侧与 CLI 未验收 |
| O07 | 新版本地自检正常但 AP 不可用时仍可确认，恢复网络后补报；不把 Broker/传感器离线当回滚理由 | 服务端无 MQTT/Broker 依赖；迟到报告按 attempt_id+status 幂等追加（E4 device 迟到进度用例） | 设备侧"AP 不可用时本地确认 + 补报"路径在 `ota_worker.c`，不在主机可测集内 | ✅ 2026-11-18 实机闭环：`0.1.13` 完整镜像后本地代理关闭，设备在 `wifi=false/sntp=false` 下保持 `ota_stage=confirmed`、`reports=1`；离线时 VM 仅见 `downloading/pending_verify` 且 `applied_count=0`，恢复代理并重启网络栈后同 `attempt_id=0efe8632a9004062-016` 收到迟到 `applied`（`evidence/HW/262–271`） | **PASS** |
| O08 | 坏 release+hash 不自动反复安装；整片包/OTA 包不能混用；ROM 串口恢复与备份配置恢复可执行 | 不重复安装：E6 执行 C `manifest_is_newer`（not_newer 时设备拒绝同版本/降级）；服务端 already_active 幂等（E4）。不混用：容量检查天然拒绝整片 merged 镜像（0x400000 > 两布局槽，E3b C-P02/C-P04 + http-entry H-02/H-03 边界证明检查生效）；发布目录符号链接/junction 防护见 `apps/monitor-server/src/artifacts.ts:133-153,180`（E4 junction 用例通过，符号链接用例因 Windows EPERM 跳过，理由真实） | E5/E6 覆盖 manifest/semver 纯逻辑 | ✅ 2026-11-18 实机闭环：全片关键区备份与 SHA256；擦除 NVS 后配置/密钥失效，恢复后 `cfg_rev=5` 与维护密钥恢复；擦除活动槽/otadata 后 ROM 回退 `0.1.12`，串口恢复 `0.1.13`；重启后 Wi-Fi/SNTP/OTA check 正常且无新 attempt（`evidence/HW/272–288`） | **PASS** |

## 2. 影响 M0 验收的缺陷台账（R1 接管轮重构、R2 复跑轮翻转；完整清单见 `evidence/T4/report.md` §4/§8/§10/§11）

### A. 已修复（回归钉住，v2 §5 要求"已修复"断言，不得再以缺陷存在为通过）

1. **T4-INT-01（根因，已修复）**：`apps/monitor-server/src/contracts-api.ts` 现为真实生产入口——`releases.ts:97` 经其调用 shared `parseManifest`，`contractErrorToOtaError`（`contracts-api.ts:63-82`）统一翻译错误信封。R0 时代的死代码状态与手写镜像 `contracts-impl.ts` 已删除（该文件已不存在，R0 报告中其行号全部失效）。
2. **T4-SRV-08（曾阻断 O03/O04 上报链路，已修复）**：固件 `boot_id-seq` attempt_id（`firmware/c3/main/ota_state.c:125` `"%.16s-%03u"`）现被 shared/service 接受；回归：E3b `device-report.test.ts` SRV-08 must-not-reopen（绿）。
3. **T4-SRV-04（曾为 O05 端到端绕过，已修复）**：未知 `partition_layout` 现被 shared 解析期拒绝（fail-closed），不再跳过槽容量检查；双层回归：E3b `release-capacity.test.ts`（解析层 ContractError + 管线层 OtaError 422 `MANIFEST_INVALID`，无残留）与 E3b `http-entry.test.ts` H-04（HTTP 422 信封 + 无制品 + 下载 404）均绿。
4. **T4-SRV-05（解析期容量上限，已修复）**：manifest 尺寸上限现为最大冻结槽（0x1f0000），shared 解析期即拒（`file_too_large`）；HTTP 级回归：E3b http-entry H-05。
5. **T4-SRV-01/02/03/06/07/09/10/11/12/13/14（已修复，T1-R3 收敛 shared）**：芯片/板卡/容量/schema 上限、未知报告字段忽略、detail≤1024、failed+空 code、activation 语义等全部按 `contract-alignment-v2.md` §2/§3 归位；回归：E3b `fix-regression.test.ts`（17 项，含 R-D06/R-D07 按 v2 翻转为"接受"）与 `contract-parity.test.ts`（28 项）全绿。
6. **T4-SRV-15（词法镜像差异，v2 裁决为内部机制范围）**：镜像 regex 与 shared schema 词法差异不构成协议分歧；非阻断观察项，记录于 T1 静态审计。

### B. 固件侧缺陷——T2-R2 已全部修复（R2 复跑轮翻转验证；E3 14 项正确契约门全绿）

以下八项在 R1 轮为开放缺陷（14 项红门按 v2 §5 如实保持红）；T2-R2（dispatch `ctx_4446bba91232`）修复固件后，T4 以当前工作区同快照重编译探针并复跑 E3/E5 验证翻转。断言已按 v2 §5 全部改写为正确契约行为并钉住（must-not-reopen），翻转依据均为 fixture 实测输出，无任何放水：

1. **T4-FW-01（已修复）**：`firmware/c3/main/semver.c` 分量上限 2147483647（2^31-1），2^32 不再回绕。R2 实证：`FW-SEMVER-WRAP-2P32 parse=manifest_version`（拒绝）、`FW-SEMVER-MAX-INT parse=ok`（2^31-1 恰好保留并接受，`newer=1`）。门：`T4-FW-01` fix/model 两门 + EXEC-3 全绿。
2. **T4-FW-02（已修复）**：`firmware/c3/main/manifest.c` `is_hex64` 仅接受小写 hex。R2 实证：`FW-SHA-UPPERCASE parse=sha256_format`（拒绝）。门：`T4-FW-02` fix/model 两门全绿。
3. **T4-FW-03（已修复）**：config_schema 上限为 shared 的 1..65535（原 1000）。R2 实证：`FW-CONFIG-MAX-65535 ok`、`FW-CONFIG-MAX-65536 parse=manifest_range`、`FW-CONFIG-MIN-0 parse=manifest_range`。门：`T4-FW-03` fix/model 两门全绿。
4. **T4-FW-04（已修复）**：固件强制 canonical artifact URL（与 `/device/v1/ota/files/<release_id>/app.bin` 精确相等）。R2 实证：`FW-URL-NON-CANONICAL validate=url_unsafe`、`FW-PATH-NOT-APP-BIN validate=manifest_file`。门：`T4-FW-04` fix/model 两门全绿。
5. **T4-FW-05 / T4-FW-06（已修复）**：`firmware/c3/main/mini_json.c` `mj_str` 严格长度检查（超 cap 即拒，不截断、不突变输出）。R2 实证：27 字符 version 完整存储（实测 28 字符 `1.1.0-…` 全量保留，断言 >23 且前缀匹配，不再截为 23）；255 字符 version 全 255 字符保留且 `newer=0`；256 字符 `parse=manifest_field` 拒绝且不落存储；65 字符 sha256 `parse=sha256_format` 拒绝（不再截为 64 接受）。门：`T4-FW-05/T4-FW-06` fix gate + `T4-FW-05` model gate + `T4-FW-06` model gate + EXEC-3 全绿。
6. **T4-RPC-01（已修复，防御性）**：`firmware/c3/main/rpc_frame.c` 对 `payload==NULL && payload_len>0` 显式返回编码错误，不再以陈旧缓冲字节自洽 CRC 返回成功。R2 实证：`FW-RPC-NULL-PAYLOAD rc=-1`（原 rc=0）。门：`T4-RPC-01` fix gate + EXEC-4 全绿。
7. **互操作限制（已解决）**：`firmware/c3/main/manifest.h` `MANIFEST_VERSION_MAX` 24→**256**（= shared 255 + NUL 终止符），R1 轮记录的 24 字符 version 上限互操作限制消除，设备与服务端接受面一致；`FW-VERSION-255CHARS/256CHARS` 边界回归钉住（255 保留 / 256 拒绝）。
8. **容量复核（已完成）**：`firmware/c3/main/ota_state.h` `OTA_REPORT_MAX` 460→**1280**（按 shared 契约最坏合法报告——全字段 + 全转义 JSON 实测 1106 字节——复算并留裕量）；NVS 记录结构 v1→v2 按字段迁移、旧记录双读兼容（识别 v1 magic+CRC 后迁移，非静默丢弃）；E5 R2 262 checks 0 failed 含全字段最大 + 全转义用例。T4 同快照复核确认 T2-R2 报告已如实记录以上结论（T2 报告 §R2.2）。

## 3. 其他任务状态对本矩阵的影响（截至 2026-11-16，T5 最终集成验收轮刷新）

- **T1（服务端，Claude）**：模块级返工收口（R5）：typecheck/build/test/test:dist 全 exit0；本轮 E4 复跑 98=95/0/3（3 skip 均为 EPERM 真实原因）与 R5 结论一致；服务端侧缺陷修复（SRV 组 + INT-01）已由 E3b 回归钉住。最终集成验收待 T5。
- **T2（固件，OpenCode）**：R1 被驳回（非法出厂状态、NTP 截断、引号 SSID、confirm-API 未查错、USB 阻塞、事件环竞态；见 `T2-R1.md`）；**R2 已 settled（dispatch `ctx_4446bba91232`）**：按 v2 §4 修复固件契约（mj_str 严格长度、semver 2^31-1 上限、config 1..65535、canonical URL、`MANIFEST_VERSION_MAX` 256、`OTA_REPORT_MAX` 1280 + NVS v1/v2 双读），R2 报告已记录容量复核与版本上限结论。T4 同快照复跑证实全绿（§2.B 八项 resolved），E5 262 checks 0 failed 与 T2 报告一致。E5 第一轮数字（144 checks）作废，不得引用。
- **T3（CLI，CodeBuddy 首发 / Claude 接管返工）**：首次交付被驳回（6 项复现失败，见 `T3-R1.md`）；**R1 返工已 settled**（task `task_3b0c67a859af` / dispatch `ctx_f030dbac614f`）：54/54 全绿，help 零网络、dry-run 守卫、SERVER_500 断言、回环 URL 策略全部落地；T5 轮同快照复跑 54/54、`--help` 退出码 0、e2e 无 token 泄漏。O02/O05/O06 的 CLI 软件侧证据齐备（真机侧仍待实物）。
- **T4（本任务，DeepSeek Harness）**：R0 交付 `tests/m0/**` + 本矩阵 + 证据报告；R1 接管轮：确认 v2、修正品牌/工具链/HTTP 证据/过期引用、新增 `http-entry.test.ts`、修正 T4-SRV-04 断言层级、重构本文件缺陷台账；R2 复跑轮：T2-R2 settled 后按 report §10.5 清单同快照重编译探针/重生成 fixture（新增 255/256 边界用例）、复跑 E3（66 全绿，14 门翻转）/E5（262/0）、刷新本矩阵与 `evidence/T4/report.md` §11。仅改 `tests/m0/support` 三个文件与两个 T4 测试文件 + 本文档 + `evidence/T4/**`，未修改任何受检实现（T1/T2/T3 范围零改动）。
- **MIMO（发布阻断审计，Claude 接管）**：报告已交付（`evidence/MIMO/report.md`）。B1/B2（固件契约）、M1（.log 证据缺口，已补 18 份 `.txt` 副本并核对 SHA256）、M2（根 node_modules 安装状态）已消解；B3（真机缺失）已由 2026-11-18 O01–O08 实机轮与最终 `0.1.14` 收口消解。历史低危 `.log` 引用已由 `.txt` 副本机制覆盖。
- **T5（最终集成验收，Claude 执行 / Codex 协调复核，task `task_7416c1c055a3` / dispatch `ctx_ce9b92348755`）**：在快照 HEAD `3ef0c56` 上同快照复跑根链与 M1–M5 全部验收命令（§0 S0–SC），软件层与固件主机侧**全部通过**；README 补 exit 4 并移除任务内部称谓；本文件 E1–E7 证据索引刷新为最终 `.txt`。2026-11-18 实机轮补齐 O01–O08 并完成正式配置 OTA 收口，M0 最终 PASS。详见 `evidence/T5/final-review.md` 与 `evidence/HW/report.md`。

## 4. 结论

1. **软件层（shared + 服务端 + HTTP 入口）**：E1/E2/E3b/E4 全部通过（含 T1 修复的回归钉住与 HTTP 级容量/拒绝证据）。
2. **固件主机层**：E3 全套件 R2 复跑 **66/66 全绿**——R1 轮的 14 项正确契约门（fix/model/EXEC-3/EXEC-4）已按 v2 §5 翻转为正确契约断言并钉住（§2.B 八项 resolved，翻转依据为同快照 fixture 实测）；E5 R2 **262 checks 0 failed**（含 CRC 向量 `VECTORS_EXIT=0`）与 T2-R2 报告同快照交叉印证；E6 探针同快照重编译重生成，EXEC-0 源哈希守门绿。`ota_worker`/`selfcheck`/回滚状态机仍不在主机可测范围。
3. **真机层（2026-11-18 更新）**：O01–O08 全部 PASS；诊断 secondary USB console 已还原，正式 `0.1.14` 镜像经 OTA 安装、本地确认并补报 `applied`，网络与应用层不再阻断。
4. 因此 **M0 整体验收 PASS，M1 允许启动**（依据 `系统设计文档.md:831` 的前置条件已满足）。
5. **T5 最终集成验收结论（2026-11-16，同快照 HEAD `3ef0c56`；2026-11-18 补实机与最终收口）**：软件层（contracts 89/89 + 服务端 98=95/0/3 + dist 冒测 + CLI 54/54 + ota:demo 九步回环）、固件主机层（E3 66/66、E5 262/0、探针 EXEC-0 守门绿、分区双布局 `EXIT=0`、ESP-IDF v6.1.0 目标构建 `IDF_BUILD_EXIT=0`）、实机层（O01–O08 + 正式 `0.1.14` OTA 收口）全部通过。逐模块命令/退出码/证据路径见 `evidence/T5/final-review.md` 与 `evidence/HW/report.md`。
