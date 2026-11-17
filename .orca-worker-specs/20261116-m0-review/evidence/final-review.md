# T5 最终集成验收报告（final-review）

- 任务：T5 最终集成验收（M0-CONTINUE-20261116-v1）
- 执行者：Claude（本 worker）；最终检查者/协调：原派发者 Codex 当前会话
- taskId `task_7416c1c055a3` / dispatchId `ctx_ce9b92348755`
- 日期：2026-11-16；全部验证 UTC 13:45–14:03Z
- 报告性质：只写验收证据与协调记录；**未修改任何受检实现；未提交、未推送、未做任何硬件/串口操作**

## 0. 快照与基线一致性

- 快照锚：`evidence/T5/00-workspace-snapshot.txt`（227 行）。
- HEAD：`3ef0c56223c42d8610aedb223d9920cb5ca395ad`，与 `baseline.json` head 一致，**无提交漂移**；branch main。
- 本报告 §1–§5 所有命令均在同一工作区快照上执行（13:45Z 拍快照 → 14:03Z 卫生检查）。
- **保留已有 5 文件改动核对**：快照与终态 `git status` 中 `apps/monitor-server/src/app.ts`、`apps/monitor-server/src/releases.ts`、`apps/monitor-server/test/releases.test.ts`、`firmware/c3/host_tests/test_portable.c`、`firmware/c3/main/mini_json.c` 全部保持 `M`（vs HEAD），未被 T5 触碰。归因说明（诚实限制）：baseline.json `tracked_hashes` 为 HEAD 内容哈希，未捕获逐字节工作区基线；故"改动保留"以"5 文件仍为 M 且各模块测试全部通过（归属 T1/T2 范围的修复行为在测试中钉住）"判定，逐字节等值不可证。
- T5 期间新增工作区变化（全部在授权写入面）：`README.md`（M）、`docs/m0-acceptance.md`（未跟踪新文档，刷新）、`.orca-worker-specs/20261116-m0-review/evidence/T5/**`（本批证据）；授权的 `npm ci` 重建 `node_modules`；授权复跑 `run-firmware-probe.ps1` 重生成了未跟踪 golden fixture `tests/m0/support/firmware-executed.txt`（编译/运行退出码 0，EXEC-0 源哈希守门绿，仅 generated_utc/临时目录字段随轮次更新）。受检源码（packages/contracts/src、apps 业务源码、firmware 源码、tools 源码、测试语义、package/lock、.gitignore）**零改动**：packages/contracts/src 对 HEAD 零 diff（`09-contracts-integrity.txt`，9 文件 SHA256）。

## 1. 根链（协调者步骤 1）

| 步骤 | 命令（cwd=F:\ESP-IDF-RevC-OTA） | 退出码 | 计数/结果 | 证据 |
|---|---|---|---|---|
| npm ci | `npm ci` | 0 | 全工作区依赖安装完成 | `01-npm-ci.txt` |
| typecheck | `npm run typecheck` | 0 | monitor-server / contracts / ota-cli 三包全部无输出通过 | `02-root-typecheck.txt` |
| test（build 前） | `npm test` | **1** | 98+89+54 中 **1 失败**：`test\dist-smoke.test.ts:22` "dist smoke exited 1"（断言 1 !== 0）。根因：`npm ci` 后 dist 为 T1-R3 重构前陈旧产物，dist 冒烟在 build 前运行必然失败——**执行顺序约束，非产品缺陷**；如实留档 | `03-root-test.txt` |
| build | `npm run build` | 0 | 三包构建 + dts specifier 修复通过 | `04-root-build.txt` |
| test（build 后复跑） | `npm test -w @revc/monitor-server` | 0 | **98 = 95 通过 / 0 失败 / 3 跳过**（3 skip 均为 Windows EPERM 符号链接权限，含真实原因文本；junction 等价覆盖在跑） | `05-monitor-test-postbuild.txt` |
| e2e | `npm run ota:demo` | 0 | 九步回环（publish dry-run → publish → activate → 幂等重放 → CAS 冲突 → activation 查询 → active 查询）全绿 | `06-ota-demo.txt` |

## 2. M1 契约包（步骤 2）

- `npm run typecheck`（packages/contracts）：退出码 0，输出 66 字节——空输出证据含命令/UTC 时间戳/退出码头（**消解 e11 空日志缺口**）。`07-contracts-typecheck.txt`
- `node --test "test/*.test.ts"`：**89 / 89 通过**，0 失败 0 跳过，退出码 0。`08-contracts-test.txt`
- `packages/contracts/src` 对 HEAD **零 diff**（git status --porcelain 与 git diff HEAD --stat 均空），9 源文件 SHA256 清单留证。`09-contracts-integrity.txt`

## 3. M3/M5 固件与跨层（步骤 3）

| 项 | 命令 | 退出码 | 结果 | 证据 |
|---|---|---|---|---|
| 固件探针重生成 | `powershell -NoProfile -File tests/m0/support/run-firmware-probe.ps1 -Zig <zig.exe>`（**无 ExecutionPolicy Bypass**） | 0 | compile_exit=0，run_exit=0，34 行输出；EXEC-0 源哈希守门绿（fixture 与工作区固件源同步） | `10-firmware-probe.txt` |
| E3 跨层全套件 | `node --import tsx --test "tests/m0/*.test.ts"` | 0 | **66 / 66 通过**（14 项正确契约门保持绿，与 T4-R2 一致） | `11-m0-tests.txt` |
| E5 宿主套件 | `powershell -NoProfile -File firmware/c3/host_tests/run_host_tests.ps1 -Zig <zig.exe>` | 0 | **262 checks, 0 failed**；内联 `VECTORS_EXIT=0`（E7）；与 T2-R2/T4-R2 三方一致交叉印证 | `12-host-tests.txt` |
| 分区双布局 | IDF venv python `gen_esp32part.py` 于两 CSV | 0/0 | `LEGACY_EXIT=0`（ota_0 1984K@0x20000、ota_1 1984K@0x210000）；`REVC_EXIT=0`（ota_0 1536K@0x20000、ota_1 1536K@0x1a0000、storage 896K@0x320000） | `13-partitions.txt` |
| ESP-IDF 构建 | EIM profile 驱动（dot-source `C:\Espressif\tools\Microsoft.v6.1.PowerShell_profile.ps1`，移除 MSYSTEM）→ `idf.py -B firmware\c3\build -C firmware\c3 build` | 0 | `IDF_BUILD_EXIT=0`，Project build complete；esp32c3_ota.bin 0xf5520 ≤ 最小槽 0x1f0000（51% free），与 T2-R2 一致 | `14-idf-build.txt` + 驱动 `14-idf-build-driver.ps1` |

工具链：便携版 Zig 0.17.1（`C:\Users\15637\AppData\Local\Temp\opencode\zig-0.17.1\toolchain\zig-x86_64-windows-0.17.1\zig.exe`，显式 `-Zig` 传入）；IDF venv python `C:\Espressif\tools\python\v6.1\venv\Scripts\python.exe`；ESP-IDF v6.1.0（EIM；stock `export.ps1` 在本安装上不可用，故用 EIM profile——与 T2 记录一致）。

## 4. M2 monitor-server / M4 ota-cli（步骤 4–5）

- M2 按序四步在同快照完成：typecheck（`02`）→ build（`04`）→ test **98=95/0/3**（`05`）→ `npm run test:dist -w @revc/monitor-server` 退出码 0（healthz 200 + multipart import 201 against dist/app.js + dts 消费者检查，`15-monitor-test-dist.txt`）。
- M4：`npm test -w @revc/ota-cli` **54 / 54 通过**，退出码 0（`16-ota-cli-test.txt`）；`npm run ota -- --help` 退出码 0（零网络面由单测钉住：unknown 用法/URL 策略/dry-run 不发网，`17-ota-cli-help.txt`）；HTTP 500 → stderr 断言 **`SERVER_500`**、exit 1、不打印 activated（`tools/ota-cli/test/cli-guards.test.ts:375-391`）；activate/status URL 策略与 dry-run 全链由 `06-ota-demo.txt` 九步回环覆盖；**e2e 输出无 token 泄漏**——40+ hex 连串仅 sha256 内容摘要（`"sha256": …`），token 仅以裸 `--token-file` 旗标出现（`19-hygiene.txt` 同类扫描方法）。

## 5. M7 卫生与文档（步骤 6）

- **证据可跟踪**：T5 全部证据为 `.txt`/`.ps1`，`git check-ignore` 返回 1（无一被忽略）（`18-trackability-and-readme-audit.txt`）。
- **README.md**：补退出码 4（`cli.ts:467` 激活结果未知——请求已发出但超时/网络中断，须查同一 activation_id 收敛；核对源码后落笔）；移除任务内部称谓行（原"由 T3 独占维护"改为面向贡献者的授权表述）。L1/L3 消解。
- **docs/m0-acceptance.md**：E1–E7 证据索引刷新为 T5 最终 `.txt`；§0 新增 T5 同快照 S0–SC 证据表；§3 T3 行改为"R1 返工已 settled（54/54）"、MIMO 行改为"报告已交付，B1/B2/M1/M2 消解、B3 仍阻断"、新增 T5 行；§4 新增第 5 条 T5 结论。历史 `.log` 引用保留为历史标注。
- **MIMO 消解核对**：B1/B2（固件契约）→ T2-R2 修复，本轮 E3 66/66 实证；M1（.log 证据缺口）→ 本轮全部新证据直接 `.txt` 且含命令/时间/退出码头；M2（根依赖安装）→ `npm ci` 退出码 0；L1/L3 → 本轮 README 修复；**B3（真机缺失）→ 仍然阻断**。
- `git diff --check`：仅 Windows CRLF 转换 warning（非空白错误）；凭据扫描（私钥块/sk-/AKIA/ghp_/xox/口令赋值模式）在 T5 改动文档中零命中（`19-hygiene.txt`）。

## 6. 结论

1. **软件层全绿**（同快照 HEAD `3ef0c56`）：contracts 89/89 + 零 diff；monitor-server 98=95/0/3 + test:dist 通过；ota-cli 54/54；`ota:demo` 九步回环通过。
2. **固件主机侧全绿**：探针 EXEC-0 守门绿（compile/run 退出码 0）；E3 66/66；E5 262 checks / 0 failed（VECTORS_EXIT=0）；分区双布局校验退出码 0/0；ESP-IDF v6.1.0 目标构建 `IDF_BUILD_EXIT=0`（0xf5520 ≤ 0x1f0000）。
3. **执行顺序发现（如实记录）**：`npm test` 在 `npm run build` 之前运行时，monitor-server dist-smoke 因陈旧 dist 失败 1 项；build 后复跑全绿。验收顺序约束成立：dist 冒烟必须在 build 之后（与验收计划 M2 模块顺序一致）。
4. **O01–O08 逐项状态**：软件证据侧与固件主机（模拟）侧全部 ✅；**真机证据侧全部 ❌**（本机无 ESP32-C3 板，任务全程禁止串口/flash/monitor/erase/reset/负载操作，未执行任何硬件操作，未以模拟冒充实物）。
5. **M0 整体验收：不通过（仍阻断）**——唯一剩余阻断 = 真机证据缺失（O01 USB 身份/分区/NVS、O03/O04 设备闭环与回滚、O05 槽不受损、O07 断网补报、O08 ROM 串口恢复均需实物）。依据 `系统设计文档.md:831`，**M1 不得开始**。
6. **未自动提交/推送**；最终版本以 HEAD `3ef0c56223c42d8610aedb223d9920cb5ca395ad` + 本报告变更清单表述。测试无未修复失败（dist-smoke 为顺序约束且已按正确顺序复跑通过，非放水）。

## 附：T5 证据文件清单（均在 `.orca-worker-specs/20261116-m0-review/evidence/T5/`）

`00-workspace-snapshot.txt` 快照锚 · `01-npm-ci.txt` · `02-root-typecheck.txt` · `03-root-test.txt`（build 前实录） · `04-root-build.txt` · `05-monitor-test-postbuild.txt` · `06-ota-demo.txt` · `07-contracts-typecheck.txt` · `08-contracts-test.txt` · `09-contracts-integrity.txt` · `10-firmware-probe.txt` · `11-m0-tests.txt` · `12-host-tests.txt` · `13-partitions.txt` · `14-idf-build.txt` + `14-idf-build-driver.ps1` · `15-monitor-test-dist.txt` · `16-ota-cli-test.txt` · `17-ota-cli-help.txt` · `18-trackability-and-readme-audit.txt` · `19-hygiene.txt` · 本报告 `../final-review.md`
