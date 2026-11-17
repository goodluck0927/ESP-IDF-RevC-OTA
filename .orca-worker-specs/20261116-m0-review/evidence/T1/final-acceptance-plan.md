# T5 最终验收矩阵与风险清单（T1-R6 整理）

- 任务：task_5cbae07c1b1d / dispatch ctx_e147647b4b2d；性质：**只读整理**，唯一写入本文件。
- 需求版本：M0-CONTINUE-20261116-v1 + contract-alignment-v2 追加裁决；Run run_12066fc7cb3b。
- 依据：`contract-alignment-v2.md`、`task-status-20261116.md`、T1–T4/MIMO 既有证据（`evidence/T1..T4/report.md`）、`docs/m0-acceptance.md`（O01–O08）、`evidence/T1/contract-static-audit.md`（T1-R5）。
- 整理日期：2026-11-16。本文件是**验收计划**，不是验收结论；不声明最终集成通过。

---

## §0 依赖状态总览（写入时点，验收前必须刷新）

| 模块 | 负责 | 状态（2026-11-16） | 对 T5 的影响 |
|---|---|---|---|
| 服务端（T1-R5 已收口） | Claude | ✅ 模块验收完成：typecheck/build/test/test:dist 全 exit0，93 项=90 通过/0 失败/3 跳过（跳过均有 EPERM 真实原因）；静态审计 4 重点通过，8 低/信息观察 | 可作为 T5 基线；观察项按 §2.6 判据处理 |
| 固件（T2-R1+R2） | OpenCode | ⏳ **进行中**：R1 曾被驳回（出厂状态/NTP 截断/引号 SSID/confirm-API 未查错/USB 阻塞/事件环竞态）；R2 在修固件契约（manifest/attempt 扩容 + NVS 新旧双读，v2 §4） | 固件证据全部以 R2 后复测为准，不得引用第一轮 144 checks 作为最终数 |
| CLI（T3-R1） | CodeBuddy | ⏳ **进行中**：6 项复现失败在修（help 副作用、dry-run 发请求、HTTP 500 误报、回环误判等） | O02/O05/O06 的 CLI 证据 ⏳；第一轮 197 项数字作废，返工后重计 |
| 跨层矩阵（T4-R1） | DeepSeek | ⏳ **进行中**：修正证据层级与 tests/m0 契约回归 | T4 第一轮报告中 contracts-impl.ts 相关行号已失效（该文件已删，缺陷由 T1-R3 修复）；特征化测试在翻转后需更新台账 |
| 发布阻断审计（MIMO） | MiMo | ⏳ **进行中**（报告待交付） | 其阻断清单未出，T5 须将其列为前置依赖 |
| 真机 | — | ❌ C3 不可用 | O01–O08 实物证据全缺，M1 不得开始 |

**总判据**：T2/T3/T4/MIMO 全部 settled 且报告按当前工作区刷新之前，T5 不得启动最终验收；任何"进行中"模块的证据不得当作通过。

---

## §0.5 关键路径接管方案（协调者中途指令：先于矩阵输出）

以下 diff 级下一步基于**当前工作区实际读取**（2026-11-16）：`mini_json.c`/`ota_state.h`/`manifest.h` 源码、`tools/ota-cli/src/cli.ts`、`tests/m0/**` 文件清单与关键断言、`git status` 范围归属。仅方案，本轮未改任何业务文件。

### 工作区归属现状（决定接管边界）

`git status` 显示：`firmware/c3/main/**` 大面积 M（mini_json.c/.h、fw_config.c/.h、maint_rpc.c、main.c、rpc_frame.c、CMakeLists.txt）+ 新增 `confirm_policy.c/h`、`ev_ring.c/h`（**T2-R2 正活跃重写**，正是 R1 驳回的 confirm-API 与事件环两处）；`tools/ota-cli/**` 与 `tests/m0/**` 整目录 untracked（T3/T4 在各自范围内持续修改）。

### T2 固件契约/容量兼容 —— **必须等 T2-R2 settled，Claude 不可接管**

活跃写者占用全部相关文件，任何接管即冲突。settled 后按以下最小面验收（也是给 T2-R2 的对照清单）：

1. **mj_str 截断（T4-FW-05/06 根因，当前仍在）**：`firmware/c3/main/mini_json.c:570-582` 仍是"`n > cap-1` 则截断并 `return true`"。最小 diff：新增 `mj_str_checked()`（`v->s_len > cap-1` 返回 false），调用方 `manifest.c` 的 `copy_str`/版本/sha256 提取点逐个切换并检查返回值（v2§4 要求检查所有调用者）。**验证**：宿主套件新增 27 字符 version、65 字符 sha256 用例断言拒绝；`run_host_tests.ps1` 0 failed。注意 `mini_json.h` 已被 T2 修改——可能已在处理，接管=冲突，勿动。
2. **报告队列容量（v2§4 硬要求）**：`ota_state.h:38 OTA_REPORT_MAX=460`，而按 shared 契约最坏合法报告（attempt_id 64 + device_id 48 + release_id 128 + version ≤255×2 + code 64 + detail ≤1024 + boot_id 16 + 键名/数字/转义开销，`"` `\` 控制字符转义后 detail 可膨胀）**远超 460**；`ota_state.c:361` 对超长已 fail-closed 拒绝——容量不足会拒掉合法报告，O03/O04 上报链路仍断。最小方案：按含转义最坏 JSON 复算并扩容（或裁决降级 detail 上限），若 blob 布局变化须给旧记录兼容（NVS 新旧双读，`OTA_ATTEMPT_ID_MAX` 已 20→40 是先例）。**验证**：host 测试构造全字段最大+全转义报告，断言入队成功且旧格式记录可读。
3. **version 上限互操作限制**：`manifest.h:25 MANIFEST_VERSION_MAX=24` vs shared ≤255——修复 mj_str 后 24+ 合法 version 变为明确拒绝（fail-closed 合法）。按 v2§4 必须**列为未解决互操作限制**或扩容（连带 MJ_MAX_STR 池复核），不得宣称完整对齐。

### T3 CLI 回归 —— **必须等 T3-R1 settled，Claude 不可接管**

静态读取显示修复已大量落盘（`cli.ts:111/124/164/569` help 任意位置零网络、`dryRun` 守卫贯穿、`:431` RESPONSE_SHAPE_INVALID 处理、回环剥括号）——settled 后按 6 驳回项逐条验收：

1. **HTTP 5xx 与信封错误区分**（剩余风险点）：服务端 5xx 也发合法 `{error:{...}}` 信封，CLI 若只查信封形状会把 500 当"已处理错误"输出。最小 diff：`src/api.ts` 请求层对 `status >= 500` 抛专用 `CliError('SERVER_ERROR', status)`，`cli.ts` 结果输出在 SERVER_ERROR 时**绝不**打印 activated/published 成功前缀，退出码 1。**验证**：临时回环服务强制 500 → CLI 输出 SERVER_ERROR、退出 1、无 "activated" 字样；500 与 RESPONSE_SHAPE_INVALID 各一条测试。
2. **6 驳回项回归各一条**：help/未知命令/dry-run 零网络 I/O（可用 loopback 测试断言无请求发出）；坏 manifest dry-run 本地失败；`http://10.0.0.5 --dev` 拒；activate dry-run URL 校验一致。
3. **数字重计**：`npm test` 三包合计按返工后实际数刷新（第一轮 197 作废），monitor-server skip 维持 3（EPERM 真实原因）。

### T4 测试层级 —— **必须等 T4-R1 settled，Claude 不可接管**

`known-divergence.test.ts` 已改名 `fix-regression.test.ts`（`corpus.ts:14` 注明 formerly），T4-SRV-04/07/08 已有 "must not reopen" 断言。剩余最小面：

1. **SRV-11/12 方向归位**：detail 600 字符（>旧 512、<契约 1024）与 failed+null code 按 v2§2 改断言为"接受"；确认服务端现状（R5 审计：detail≤1024 已对齐、code 可空已对齐）→ 纯测试翻转，无源码改动。
2. **台账/矩阵刷新**：`docs/m0-acceptance.md` §2 缺陷清单标注"已修复（T1-R3，回归 fix-regression.test.ts）"；E4 计数从 79=76/0/3 更新为当前 93=90/0/3（含 T1-R2/R3 增补的 fsync/junction/断流回归）；SRV-04/07/08、INT-01 从"已登记缺陷"移入已修复节。
3. **探针 golden 随固件重生成**：`firmware_probe.c` 25 用例对 T2-R2 新固件源重编译执行，`firmware-executed.txt` 更新（M3/M5 同快照要求）。
4. **验证**：`node --import tsx --test "tests/m0/*.test.ts"` 全绿；grep 无 "documented defect" 存活断言（v2§5 红线）。

### 可由 Claude 无冲突接管的部分

| 项 | 范围 | 前提 |
|---|---|---|
| 契约包证据复跑（M1） | `packages/contracts` 集中无写者，纯命令 | 即可执行（本轮只读约束下未执行，记录为 T5 首步） |
| 服务端 S-A..S-D 动态回归（§1-M2 场景） | `apps/monitor-server/**` 为 T1 范围且 T1-R5 已 settled、无并发写者 | 需新一轮授权（本轮任务为只读，不得启动服务/改测试） |
| T1 证据目录维护 | `evidence/T1/**` 自己目录 | 已在本轮交付 |
| settled 后的全量复跑（M1→M3→M5→M2→M4 顺序） | 全部只读命令 | 各 worker settled + 协调者派发 |

**不可接管清单**：`firmware/c3/**`（T2 活跃）、`tools/ota-cli/**` + 根 `package.json`/`package-lock.json`（T3）、`tests/m0/**` + `docs/m0-acceptance.md`（T4）、`docs/firmware-m0.md`（T2）。

---

## §1 模块验收矩阵

图例：每模块六项=必须复跑命令 / 最小动态场景 / 证据文件 / 通过判据 / 阻断判据 / 并发修改风险。

### M1 共享契约包（packages/contracts，冻结）

- **复跑命令**：`npx tsc -p tsconfig.json --noEmit`（包目录）；`node --test "test/*.test.ts"`（包目录）。
- **最小动态场景**：无需新增——89 项测试已覆盖契约全字段；T5 只需确认测试套件未被本轮改动触碰（`git status packages/contracts` 应为空）。
- **证据**：`evidence/T4/e2-contracts-tests.log`（第一轮 89/89）；T5 复跑终端输出即可。
- **通过**：typecheck exit0；89/89/0/0；包源零 diff。
- **阻断**：任何契约测试失败；`packages/contracts/src` 出现未登记 diff（契约是冻结面，任何改动都是接口变更，必须回退或走裁决）。
- **并发风险**：T4-R1 在改 `contracts/test`？——其范围声明是 `tests/m0/**`+`contracts/test`；若 T4-R1 补契约测试，diff 出现在 test/ 属预期，出现在 src/ 属越界。T5 需用 `git diff --stat packages/contracts` 区分 src/ 与 test/。

### M2 服务端（apps/monitor-server，T1 范围，当前基线）

- **复跑命令**（仓库根，按序）：
  1. `npm run typecheck --workspace @revc/monitor-server`
  2. `npm run build --workspace @revc/monitor-server`（先 build 再 test，防旧 dist 烟测）
  3. `npm run test --workspace @revc/monitor-server`
  4. `npm run test:dist --workspace @revc/monitor-server`
- **最小动态场景**（T1-R5 四建议 + 观察项映射）：
  - **S-A**（R5-§7A）：`GET /device/v1/ota/manifest?config_schema=70000` → 期望 422 `CONFIG_SCHEMA_INCOMPATIBLE`（guard 1..1e6 放行后由 manifest 范围比较 fail-closed；HTTP 层此路径尚无显式断言）。
  - **S-B**（R5-§7B）：`GET /device/v1/ota/manifest?bootstrap_version=notasemver` → 期望 400 `BAD_REQUEST`（锁定 assertSemVer 422 分支不可达现状；若裁决改 422 需同步测试）。**【R7/R8 勘误】本行原写 `since_version` 为参数名笔误：服务端 manifest 路由不存在 `since_version` 参数，真实参数为 `bootstrap_version`；`since_version` 实测被忽略并按现行语义返回 200 manifest（未知查询参数不校验，已由 S-B2 冻结为有意行为）。已入正式套件 `apps/monitor-server/test/sad-scenarios.test.ts`（S-B1/S-B2）。
  - **S-C**（R5-§7C）：同 attempt_id 同 status 并发 POST 报告 ×2 → 两响应均 200 且 `received_at_ms` 一致；记录竞态分支 `terminal_status` 字段行为（R5 观察#3）。
  - **S-D**（R5-§7D）：激活后 `GET /internal/v1/ota/activations/:id` 响应与激活响应逐字段相等（幂等回放=查询路径一致性）。
  - 断流清理、junction 外部越界/sibling、fsync 故障注入等已有 80 项套件覆盖，T5 复跑即可，无需重建场景。
- **证据**：`evidence/T1/report.md`（v3）、`evidence/T1/contract-static-audit.md`、`evidence/T1/integration-preflight.md`、`evidence/coordinator/T1-accepted.json`。
- **通过**：四步全 exit0；测试计数 ≥93 项且 0 失败；3 个 skip 均为 EPERM 真实原因非静默；S-A–S-D 行为符合预期。
- **阻断**：任一命令非零；skip 数上升且无解释；S-A 得到非 422（fail-closed 失效）；S-D 两路径不一致（幂等语义破坏）。
- **并发风险**：dist/ 与 build 输出目录可能被并行任务触碰——T5 必须自己按序重跑四步而非信任现存 dist；R5 观察#1/#2/#7（不可达分支/死代码/平行常量）属后续清理项，不应在本轮动源码，T5 只记录不要求修复。

### M3 固件（firmware/c3，T2 范围，⏳ 进行中——证据全部待刷新）

- **复跑命令**（T2-R2 settled 后）：
  1. `powershell -ExecutionPolicy Bypass -File .\firmware\c3\host_tests\run_host_tests.ps1 -Zig <zig.exe>`（真实编译+执行+向量）
  2. `python firmware/c3/host_tests/check_vectors.py`
  3. `gen_esp32part.py firmware/c3/partitions.csv` 与 `partitions-revc.csv`（两表分别 exit0）
  4. ESP-IDF v6.1.0 完整构建（EIM profile 内 `idf.py -B firmware/c3/build -C firmware/c3 build`）
  5. T4 探针重编译执行：`tests/m0/support/firmware_probe.c`（25 用例对 golden fixture 逐行比对）
- **最小动态场景**（v2 §4 对齐验证，T2-R2 交付后新增用例的断言目标）：
  - 超长字段明确拒绝：27 字符 version、65 字符 sha256 → 固件拒绝（v2§4：不得静默截断；特征化 T4-FW-05/06 翻转为拒绝）。
  - attempt_id 扩容：`boot_id-seq`（20 字节）完整保留进 NVS 报告队列；含转义后最坏 JSON 的报告负载按 OTA_REPORT_MAX 实际容量计算（task-status 明确不得以 1024 缓冲宣称对齐）。
  - NVS 新旧双读：旧布局记录不静默丢弃（attempt/blocklist 兼容）。
  - R1 驳回六项的回归：出厂状态可启动、NTP 边界、引号 SSID 脱敏产出合法 JSON、confirm-API 查错后才上报、RPC 不在临界区阻塞 USB、事件环无竞态。
- **证据**：`evidence/T2/report.md`（R1 版，待 R2 更新）、`host_test_run.log/.exit.txt`、`partition_*.log`、`firmware_build.log/.exit.txt`、`docs/firmware-m0.md`。
- **通过**：宿主套件 0 failed 且含全部新对齐用例；向量全过；两分区表 valid；固件构建 exit0 且 app 尺寸 ≤ 最小槽（当前 1,002,240 ≤ 0x1f0000，扩容后需重核）；R1 六驳回项各有一条回归覆盖。
- **阻断**：宿主套件非零；任何截断/溢出后接受路径存活（v2§4 fail-closed 红线）；报告队列容量未按最坏 JSON 复算即宣称对齐；构建失败或 app 超槽。
- **并发风险**：T2 正在改 `mini_json.c`/`ota_state.c` 等共享 C 文件——T4 探针 golden fixture 可能随之重生成，T5 必须用**同一工作区状态**跑 M3+M5，不得混合新旧固件二进制/探针产物；Zig 便携工具链在 Temp 目录（`C:\Users\15637\AppData\Local\Temp\opencode\zig-0.17.1\`），若被清理需按 T2 报告 §5 的 SHA256 重新校验获取。

### M4 发布 CLI 与根配置（tools/ota-cli + 根脚本/锁文件/README/模板，T3 范围，⏳ 进行中）

- **复跑命令**（T3-R1 settled 后）：
  1. `npm run typecheck`（根，3 workspace）
  2. `npm test`（根：contracts + monitor-server + ota-cli 三包合计）
  3. `npm run build`（根）
  4. `npm run ota:demo`（真实 CLI 二进制 9 步端到端，输出进证据日志）
- **最小动态场景**（T3-R1 修复项的验收面）：
  - `ota --help` / 未知命令 / dry-run → **零网络 I/O**（不发任何 POST）。
  - 服务端 500 → CLI 报 `RESPONSE_SHAPE_INVALID` 类错误，**不得**输出 "activated"；HTTP 5xx 与信封错误可区分。
  - 回环判定：`http://127.0.0.1`、`[::1]`、`localhost` + `--dev` 允许；`http://10.0.0.5` 即使 `--dev` 也拒（URL_INSECURE）。
  - 坏 manifest dry-run → 本地失败退出非零，不误报"将通过"。
  - activate dry-run 的 URL 校验与其他命令一致。
  - 保留既有面：CAS 冲突退出 3 + 同 ID 收敛提示、同 ID 重放幂等、坏 hash→422 IMAGE_INVALID、超槽→本地 file_too_large、revc 独立 active 指针。
- **证据**：`evidence/T3/report.md`（R1 版待更新）、`evidence/T3/e2e-demo.log`（无 token 泄漏）、锁文件生成/校验记录（report §4）。
- **通过**：根四命令 exit0；三包 0 失败（monitor-server 3 skip 维持 EPERM 理由）；demo 9 步符合预期；R1 六驳回项各有复现转绿的命令记录；锁文件 `npm ci --dry-run` 校验通过。
- **阻断**：任何 dry-run/help 路径发出网络请求；5xx 被误报成功；CLI 总数含跳过却宣称全绿；根 `npm install` 在仓库内被执行（越权——T1 观察项，锁文件只能由 T3 按其临时目录流程再生）。
- **并发风险**：根 `package.json`/`package-lock.json` 只归 T3；M4 验收必须在 T3 settled 后做，否则脚本集可能中途变化；`node_modules/@revc/ota-cli` 软链缺失是已知状态（干净环境 `npm ci` 才会建立），不得因此判失败，但 T5 需记录该限制。

### M5 跨层契约矩阵（tests/m0 + docs/m0-acceptance.md，T4 范围，⏳ 进行中）

- **复跑命令**：`node --import tsx --test "tests/m0/*.test.ts"`（仓库根）；探针重编译+运行对 golden fixture。
- **最小动态场景**：28 漂移金丝雀保持绿；**17 个已知分歧特征化测试必须在 T1-R3 修复后翻转**（SRV-01/02/03/04/05/06/07/08/09/10/13/14 的服务端侧已对齐 shared——T4-R1 的核心工作就是把台账从"缺陷钉住"改为"已修复回归"）；T4-SRV-11/12（live 更严方向）按 v2 §2/§3 裁决归位（detail≤1024、failed code 可空）。
- **证据**：`evidence/T4/report.md`（第一轮，contracts-impl.ts 行号已失效）、`docs/m0-acceptance.md`（状态列需 T4-R1 刷新）、`tests/m0/support/firmware-executed.txt`。
- **通过**：88+ 项全绿且已知分歧组变为"已修复"断言；台账/矩阵状态列与实际工作区一致；探针与当前固件源一致。
- **阻断**：金丝雀变红（出现新分层分歧）；特征化测试仍以缺陷存在为通过条件（v2 §5 红线：不能长期以缺陷存在为通过）；台账声称修复但工作区无对应代码。
- **并发风险**：M5 与 M3 强耦合（探针依赖固件源）——两者必须同快照验收；T4 第一轮报告引用的 `contracts-impl.ts:428` 等行号在当前工作区无意义（文件已删），T5 复核时以 `evidence/T1/contract-static-audit.md`（R5，行号对应现工作区）为服务端侧参照。

### M6 真机验收（O01–O08，无负责人——硬件缺失）

- **命令/场景**：全部需 ESP32-C3 实物 + 串口/USB；本 Run 全程禁止串口/flash/monitor/erase/reset。
- **通过/阻断判据**（继承 `docs/m0-acceptance.md` 拆分）：
  - O01（构建/首次安装/身份读取）：软件侧分区表断言已过；真机侧 ❌。
  - O02（USB 配网/HTTPS 验证/最小 API）：服务端软件侧已过；设备侧+CLI ⏳。
  - O03（A→B 切换+applied 上报）：服务端 CAS/幂等已过；设备闭环 ❌（固件 R2 后解除 T4-SRV-08 阻断，仍需真机）。
  - O04（回滚+rolled_back 上报）：ota_worker/selfcheck 不在主机可测集，❌。
  - O05（拒绝矩阵）：软件+固件主机侧已有强证据（C-P01..P05、E6 探针）；"活动槽与配置不受损"需真机断电注入 ❌。
  - O06（中断续传+激活收敛）：服务端收敛已过；固件断电恢复 ❌。
  - O07（AP 不可用确认+补报）：❌ 纯真机。
  - O08（不重复安装/不混用/串口恢复）：软件侧已过；ROM 恢复流程 ❌。
- **证据**：`docs/m0-acceptance.md`（逐项证据指针）。
- **通过**：全部 O 项软件+实物双证据——当前不可能。
- **阻断**：**M0 整体验收当前被阻断**；真机证据出现前 M1 不得开始（`系统设计文档.md:831`）。
- **并发风险**：无（无执行者）；风险是把模拟当实物——任何"O 项通过"声明必须同时引用软件与实物两类证据，缺失即不通过。

### M7 仓库发布卫生（MIMO 范围，⏳ 报告待交付）

- **复跑命令**：`git status --short`、`git diff --stat`、`git diff --check`（无空白冲突）；MIMO 报告出具后按其 T5 建议执行。
- **最小动态场景**：核对最终 HEAD+变更清单/哈希（T5 任务书要求：HEAD+明确变更清单记录，不自动提交）；基线 5 保留文件 diff 完整；无跨范围越界写入（对照各任务范围声明）；无真实凭据/`.env` 内容进入证据。
- **证据**：`baseline.json`、`task-identities.json`、`evidence/MIMO/report.md`（待交付）、各任务报告"未修改他人范围"声明。
- **通过**：MIMO 结论为"暂无新发现"或其阻断项全部消解；diff 可完整归因到各任务授权范围。
- **阻断**：MIMO 结论"存在发布阻断"且涉及未消解项；发现越界写入或凭据泄漏。
- **并发风险**：MIMO 审计的是**移动中的快照**（T2/T3/T4 同时在写）——其发现可能过时，T5 须在其 settled 后复核关键项仍然成立。

---

## §2 全局判据与风险

### 2.1 T5 启动前置（全部满足才开始最终验收）

1. T2-R1+R2、T3-R1、T4-R1、MIMO 全部 worker_done 且报告按**当前工作区**刷新（含复测数字）。
2. M3/M4/M5 按本矩阵复跑全绿（在同一天同一工作区快照上，顺序：M1→M2→M3→M5→M4，固件/探针先行避免混合状态）。
3. MIMO 阻断清单逐项消解或被协调者明示豁免并记录。
4. S-A–S-D 四个动态场景补齐结果（可并入 monitor-server 套件或 T5 手动回环执行）。

### 2.2 全局阻断判据（任一命中即 T5 不得通过）

- 任一模块复跑命令非零退出；任何测试失败被改断言掩盖。
- 特征化测试仍以缺陷存在为通过条件（v2 §5）；固件存在截断/溢出后接受路径（v2 §4）。
- 报告队列/NVS 容量未按最坏转义 JSON 复算却宣称对齐（task-status 对 T2 的明确要求）。
- 未知布局、超槽、跨布局混用、跨目标激活/报告在端到端 HTTP 层任一被接受。
- 两布局证据混用（legacy/revc 产物交叉引用）；基线 5 文件改动丢失或被覆盖。
- 任何"已验证"声明缺少可复现命令+退出码+日志（MIMO 审计维度）；把模拟/主机证据当实物验收。
- 真机证据缺失（当前恒阻断 M0 总验收）。

### 2.3 已知非阻断项（记录即可，不要求本轮修复）

- T1-R5 低/信息观察 8 项：#1 assertSemVer 422 分支不可达（行为已冻结，S-B 锁定）、#2 parseTarget/isValidAttemptId 死代码、#3 并发竞态 terminal_status 细节（S-C 覆盖）、#4–5 镜像 pattern 词法差异（v2 内部机制裁决范围，无协议分歧）、#6 result_json 不重验（DB 完整性前提）、#7 终态常量平行定义、#8 双重认证冗余。
- T2 第一轮 F8：maint_rpc_eventf 事件环理论竞态（短常量文本，低风险，M1 范围重设计）。
- T4-RPC-01：rpc_frame NULL-payload 防御性（无实际触发路径；随 T2-R2 批次处理，T5 核对是否已修）。
- Zig 依赖 Temp 目录、`node_modules/@revc/ota-cli` 软链缺失、HTTPS 真实 CA 链未验——均为环境限制，记录不阻断软件验收。

### 2.4 全局未验证限制（T5 报告必须原样继承）

1. O01–O08 真机证据全部缺失；C3 硬件不可用贯穿全 Run。
2. 真实磁盘 EIO 未复现（fsync 故障为 mock 注入）；POSIX 符号链接分支未在真实 POSIX 执行（junction 等价覆盖仅 Windows）。
3. HTTPS 未做真实受信任 CA 端到端握手。
4. 固件主机证据为 zig cc x64 编译执行，不等价目标板行为（缓存/flash 时序/USB 时序未覆盖）；ota_worker/selfcheck/回滚状态机不在主机可测集。
5. revc-4m-v1 仅表校验与逻辑验证，未产出 revc 构建（活动 sdkconfig 选 legacy）；切换需文档化串口迁移。
6. 本文件状态以 2026-11-16 工作区为准；行号引用随改动漂移，最终核对以 T5 执行时的 `git diff` 为准。

### 2.5 建议执行顺序（供协调者调度 T5）

```
前置：等待 T2/T3/T4/MIMO settled → 刷新 task-status
1. M1 契约包复跑（最便宜，先建基线）
2. M3 固件宿主套件+构建（T2 证据刷新核验）
3. M5 跨层矩阵复跑（依赖 M3 同快照固件源）
4. M2 服务端四步 + S-A..S-D（T1 证据已收口，最后跑避免被他人 dist 干扰）
5. M4 CLI 根级命令 + demo（依赖 2-4 全绿的工作区）
6. M7 卫生核对（git status/diff 归因 + MIMO 阻断消解确认）
7. M6 O01-O08 矩阵逐项标注（实物证据恒缺 → M0 不整体验收，M1 不开始）
8. 交付 final-review.md（HEAD+变更清单+哈希，不自动提交）
```

---

## §3 与既有文档的关系

- `docs/m0-acceptance.md`（T4 维护）：O01–O08 权威拆分；本文件引用其判据，状态列以 T4-R1 刷新后的版本为准。
- `evidence/T1/contract-static-audit.md`（R5）：服务端静态结论与行号参照；本文件不重复其发现，只把 8 观察/4 建议转化为 S-A..S-D 场景与 §2.3 非阻断清单。
- `evidence/T2..T4/report.md`、`evidence/MIMO/report.md`：均为第一轮/进行中快照，**任何数字在对应任务 settled 前不得作为 T5 通过依据**。
- `contract-alignment-v2.md`：全部判据的上位裁决；冲突时以 v2 为准。

---

## 附录：M1 证据副本指引（MIMO 追加，2026-11-16，M1 修复 task_8bf87649c047）

本计划引用的 `.log` 证据（本文件 :79 `evidence/T4/e2-contracts-tests.log`、:115 T2 各日志、:134 `evidence/T3/e2e-demo.log`）均被 `.gitignore:17 *.log` 忽略；各原件同目录已有**字节级一致的同名 `.txt` 副本**（SHA256 清单见 `../MIMO/M1-evidence-log-copies.md`）。文中 `.log` 路径仅指原始输出，验收引用请以 `.txt` 副本为可跟踪路径。
