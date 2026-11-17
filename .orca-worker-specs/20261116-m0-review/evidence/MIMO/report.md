# MIMO：只读发布阻断审计报告

- **审计时间**：2026-11-16 19:29:33 +0800（阶段快照审计；T2/T3/T4 仍在进行或刚落盘，本报告不代表最终状态）
- **审计者**：MIMO（独立审计 worker，task_b8041b5fb57b / ctx_ece8fff76402）
- **项目**：`F:\ESP-IDF-RevC-OTA`；Orca Run：`run_12066fc7cb3b`；需求版本：`M0-CONTINUE-20261116-v2`
- **基线 commit**：`3ef0c56223c42d8610aedb223d9920cb5ca395ad`（main，"fix: complete host validation for ESP-IDF v6.1"，2026-11-16 08:00:54 +0800）
- **审计性质**：只读。未修改任何源码、测试、依赖、锁文件、配置、文档、任务台账或 Orca 状态；未提交、未推送、未重置；未重跑长测试、未执行构建、未触碰真实硬件。
- **唯一写入**：本报告文件。

---

## 1. 只读命令清单

审计期间实际执行的命令（全部只读）：

| # | 命令 | 退出码 | 用途 |
|---|------|--------|------|
| 1 | `git status --porcelain=v1` | 0 | 工作区清单与越界写入核对 |
| 2 | `git rev-parse HEAD` / `git log -1 --format=…` | 0 | 基线 commit 确认 |
| 3 | `git diff --stat` | 0 | 变更规模（22 文件，+1177/−699） |
| 4 | `git diff --check` | 0 | 空白错误检查（干净） |
| 5 | `git diff -- README.md package.json` | 0 | README/根包脚本变更审查 |
| 6 | `git diff <hash> -- apps/monitor-server firmware/c3` 等 | 0 | 各任务范围核对（抽样） |
| 7 | `git check-ignore -v <3 个证据日志>` | 0 | `.gitignore` 对证据日志的覆盖（发现 M1） |
| 8 | `node -e`（读取并比对 4 个 package.json 与 package-lock.json） | 0 | 包/锁一致性静态核对 |
| 9 | `grep -E "ℹ (tests\|pass\|fail…)" evidence/T4/e9…e12…log` | 0 | 证据日志计数核对（不重跑测试） |
| 10 | `grep -c "not ok" e9-m0-full-r2.log`；`grep -oE "✖…" e9` | 0/0 | 失败计数交叉验证（TAP `not ok` 0 行、✖ 29 行明细） |
| 11 | `grep -rniE "(api_key\|secret=…\|PRIVATE KEY…)" 新增目录抽样` | 0 | 凭据泄露扫描（仅命中脱敏代码，无真实密钥） |
| 12 | 读取台账/证据/文档：`tasks.md`、`task-status-20261116.md`、`docs/*.md`、`config-templates/*.json`、`evidence/{T1,T2,T3,T4,coordinator}/*` | — | 声称-证据-状态矛盾审查 |

未执行：`npm ci`、`npm test`、`idf.py`、探针脚本、任何写入源码树的命令。

---

## 2. 逐项发现

严重级别：**阻断**（阻塞 M0 发布验收）/ **中**（发布前必须处理）/ **低**（建议修正）/ **信息**（记录备案）。

### 阻断级

**MIMO-B1 — T2-R2 v2 契约门 0/14 落盘，固件与 shared/服务端接受面分裂**
- 现状：`evidence/T4/e9-m0-full-r2.log` 实测 `tests 66 / pass 52 / fail 14 / skipped 0`（exit 1，T4 声称一致）；`evidence/coordinator/T2-claude-preflight.md` 复核 14 门全部未修复，另 5 附加项 0 落盘。
- 具体缺口（行号为审计时快照）：FW-01 `semver.c:14-31` 无 2^31-1 上限（回绕）；FW-02 `manifest.c:59-66` `is_hex64` 接受大写；FW-03 `manifest.c:144-145` `config_schema_max>1000` 拒绝 vs shared 65535；FW-04 `manifest.c:32-56` 无 canonical URL 比对（shared 契约 `packages/contracts/src/manifest.ts:27,211`）；FW-05 `mini_json.c:570-583` `mj_str` 静默截断返回 true（27 字符 version 截为 23）；FW-06 `manifest.c:194` 65 字符 sha 截 64；6 个 model 门（`tests/m0/support/layers.ts` 镜像，C 修则绿）；EXEC-4 `rpc_frame.c:36-61` `payload==NULL && len>0` 时 `:59` CRC 覆盖未初始化内存；EXEC-3 fixture 失同步（预期红）。
- 互操作红线（v2 §4/§5）：`MANIFEST_VERSION_MAX=24`（`manifest.h:25`）与 `OTA_VERSION_MAX=24`（`ota_state.h:33`）vs shared ≤255；`OTA_REPORT_MAX=460`（`ota_state.h:38`）vs 最坏转义 JSON（attempt40+device48+release128+version255×2+code64+detail1024）远超容量；NVS `'RATT'` 精确尺寸 + `len==6` 严格读取（`ota_state.c:49-72,317`），扩容无双读会静默丢旧记录。
- 证据路径：`evidence/T4/e9-m0-full-r2.log`、`evidence/coordinator/T2-claude-preflight.md`、`docs/m0-acceptance.md` §2.B。
- 性质：T2 进行中（task_3cf3e3c78b76 正在改 T1 驳回六项方向），属已知进行时缺口而非新缺陷；但只要 14 门为红，M0 发布即被阻断。

**MIMO-B2 — T2 现存证据链失效，"通过"结论无有效证据支撑**
- `evidence/T2/report.md`（R1 版，无 R2 节）与 `evidence/T2/host_test_run.log`（14:39–14:44，UTF-16）先于 v2 裁决产生，"144 checks 0 failed" 已被协调者驳回，不得再引用。
- "修正六项驳回 / 附加项已处理" 当前**无任何日志、退出码或哈希证据**（源码有改动痕迹，但无 R2 报告与 R2-era 日志）。
- 按 T4 §10.5，E5/E6 必须在 T2-R2 settled 后同快照重跑才有效。当前任何引用 T2 旧数字的"通过"均应视为无证据。

**MIMO-B3 — M0 整体验收当前不可能成立**
- 真机项 O01–O08 在 `docs/m0-acceptance.md` §1 全部 ❌（无 C3 板、本任务禁止触碰真实硬件）；固件目标构建未由任何 R2-era 证据支撑；T5 未开始且依赖（T2/T3/T4/MIMO）未 settled。
- `docs/m0-acceptance.md` §4 结论"M0 未整体验收、M1 不得开始"与本审计一致。任何"项目完成"表述都不成立。

### 中

**MIMO-M1 — 证据日志被 `.gitignore` 吞掉，提交后证据链断裂**
- `.gitignore:17` 的 `*.log` 全局匹配。实测：`git check-ignore -v` 对 `evidence/T4/e9-m0-full-r2.log`、`evidence/T2/host_test_run.log`、`evidence/T3/e2e-demo.log` 全部命中（`.gitignore:17:*.log`），exit 0。
- 后果：`git add .orca-worker-specs` 会**静默丢弃全部 .log 证据**，报告与 `.exit.txt` 被提交而支撑日志缺失，证据链在归档/提交后不可复原。
- 建议：归档前增加否定规则（如 `!.orca-worker-specs/**/*.log`）、将证据日志改存 `.txt`，或建立 `git add -f` 白名单策略；并用 `git check-ignore` 逐文件验证。
- **修复（2026-11-16，task_8bf87649c047）**：已按"不改 `.gitignore`"约束生成 18 份字节级一致 `.txt` 副本并验证 git 可跟踪——本目录内 M1 风险解除；残余项（范围外文档引用、后续新日志、`artifacts/` 规则）见 §10。

**MIMO-M2 — `npm ci` 从未对新 `package-lock.json` 执行**
- T3 受"不安装依赖"禁令约束未跑 `npm ci`；`README.md:20` 却向使用者推荐该命令。锁文件静态核对通过（见 §3），但"锁文件可复现安装"未动态验证。
- 根集成验收（T5）必须先执行 `npm ci` 并随后跑全 workspace 测试，方可解除。

### 低

**MIMO-L1 — README 退出码表漂移**：`README.md:119` 只列 1/2/3，`docs/ota-cli.md:153-161` 定义了 4（激活结果未知，`cli.ts` R2.6 已实现 exit 4）。README 应补 4。
**MIMO-L2 — README diff 不可文本审**：旧版为 UTF-16LE 42 字节，新版为 UTF-8 BOM+CRLF 6849 字节，`git diff` 显示为 Bin。内容已人工读审（诚实、无误导），但后续 diff 审计性差；建议归一编码。
**MIMO-L3 — README 泄漏任务内部称谓**：`README.md:25` "根 package/lock 由 T3 独占维护"属 Orca 任务编排语言，不应出现在公开 README。

### 信息级

**MIMO-I1**：根脚本 `dev:ota`/`start:ota`/`ota` 使用提升（hoisted）的 `tsx`，根 package.json 未声明该 devDep；`npm ci` 后可用，但可复现性依赖 npm 提升行为。
**MIMO-I2**：`docs/m0-acceptance.md` §3 中 T3 行仍写"R1 返工进行中"（写于 T3-R1 完成 18:45 之前），状态过期；文档自称快照，T5 应刷新。
**MIMO-I3**：`tasks.md` T3 行"受阻"与 `task-status-20261116.md` "T3-R1 已完成"不一致——为接管前后的时序快照差异，后者为权威台账，无实质矛盾。
**MIMO-I4**：`packages/contracts` 测试直接 `node --test`（不经 tsx），依赖 Node ≥22.20 类型剥离；与 engines 声明一致，但对运行环境 Node 版本要求严格（本机 v24.19.0 满足）。
**MIMO-I5**：`git diff --check` 干净（exit 0），无空白/冲突标记残留。
**MIMO-I6**：凭据扫描：新增文件（tools/tests/config-templates/firmware 新文件）仅命中脱敏与拒绝嵌入凭据的防护代码（`redactSecret`、`URL_CREDENTIALS`），TLS fixtures 为自生成测试证书；未发现真实密钥。

---

## 3. 审计项 1：包脚本与锁文件一致性

静态核对结果（`node -e` 全量比对）：

- 根 `package.json`（revc-ota 0.1.0，engines `node>=22.20.0`，workspaces `apps/* packages/* tools/*`）：本 diff 仅新增 5 个 `ota:*` 脚本（ota / ota:help / ota:test / ota:typecheck / ota:demo，+6/−1），无删除或改写既有脚本。
- `package-lock.json`（lockfileVersion 3，untracked）：root name/version 与 package.json 一致；三个 workspace（`@revc/monitor-server`、`@revc/contracts`、`@revc/ota-cli` 均 0.1.0）全部在锁；逐 workspace dependencies+devDependencies 与各自 package.json **0 漂移**；`node_modules/@revc/` 三条链接存在；无缺失依赖条目。
- 结论：无缺失、无漂移；"可复现安装"因 M2（未跑 `npm ci`）暂不可声明。相关注意点见 I1/I4。

## 4. 审计项 2：diff 与台账的范围/状态一致性

- 22 个 tracked 变更 + 全部 untracked 目录均可映射到声明写入范围：T1=apps/monitor-server（含 R3 删除 `contracts-impl.ts`、新增 `contract-alignment.test.ts`/`sad-scenarios.test.ts`）；T2=firmware/c3（含新文件 confirm_policy、ev_ring、run_host_tests.ps1）+docs/firmware-m0.md；T3=tools/ota-cli + 根 package/lock + README + config-templates + docs/ota-cli.md；T4=tests/m0 + docs/m0-acceptance.md + evidence/T4；协调层=.orca-worker-specs。`packages/contracts`、`tsconfig.base.json`、`系统设计文档.md` 零改动。**未发现越界写入。**
- 声称与证据核对：T4 声称 66=52/14/0、40/40、89/89、98=95/0/3，与 e9/e10/e12/e13 日志计数**逐项一致**（未重跑，仅读日志汇总行）。T1-R7/R8、T3-R1 的结论均有对应日志/报告。矛盾点仅 I2/I3（状态行时序），无实质冲突。
- T2 的 R1-era 数字（"144 checks"）已在协调者层面驳回，与当前 v2 裁决一致，不算新矛盾，但构成 B2。

## 5. 审计项 3：README/模板/验收文档误导性检查

- `config-templates/` 三个模板均为 TEMPLATE ONLY 占位符，无真实凭据，强制 HTTPS，两分区布局冻结说明清楚。**无误导硬件操作内容。**
- README 明确 M0 仅软件验收、无烧录/串口工具、`--dev` 仅回环、上传≠激活≠applied 三阶段——无误导真实硬件内容。残留问题仅 L1（退出码漏 4）、L3（任务称谓）、L2（编码）。
- `docs/ota-cli.md` 与 CLI R2.1–R2.8 行为一致（T3-R1 已闭环并有 54/54 与 e2e-demo.log 支撑）。
- `docs/m0-acceptance.md` 对未验收状态标注诚实（§1 真机全 ❌、§2.B 14 红门、§4 不放行），仅 §3 状态行过期（I2）。

## 6. 审计项 4：证据链核查（明确"无证据的通过"）

| 关键结论 | 支撑 | 证据路径 |
|---|---|---|
| 服务端 98=95/0/3、四命令 exit0 | ✅ 有效 | `evidence/T1/final-regression-r8.md`、`evidence/T4/e13-server-suite-r2.log` |
| contracts 89/89 | ✅ 有效 | `evidence/T4/e12-contracts-tests-r2.log`、`evidence/T1/final-regression-r7.md` |
| CLI 54/54 + e2e 9 步 | ✅ 有效（CLI 自身） | `evidence/T3/report.md`、`evidence/T3/e2e-demo.log`；但干净安装未验证（M2） |
| 固件 14 门为红（设计预期） | ✅ 有效 | `evidence/T4/e9-m0-full-r2.log`（66=52/14/0，✖ 29 行明细） |
| 固件 host "144 checks 0 failed" | ❌ **无有效证据** | R1 版被驳回：`evidence/T2/report.md`、`evidence/T2/host_test_run.log`（14:39–14:44） |
| T2 "驳回六项已修正 / 附加项已处理" | ❌ **无证据** | 仅源码改动痕迹，无 R2 报告/日志/哈希 |
| O01–O08 真机项 | ❌ 无证据（如实标 ❌） | `docs/m0-acceptance.md` §1 |
| E5/E6 附加项与 fixture 守门 | ⏳ 待 T2-R2 settled 同快照重跑 | `evidence/T4/report.md` §10.5 |

## 7. T5 建议（待授权后执行的验证命令）

依赖顺序：全部命令须在 T2-R2、T3、T4、MIMO settled 之后，由 T5 逐项复核并留证。

1. **根干净安装与全量回归（解除 M2）**：仓库根 `npm ci` → `npm run test --workspaces`（或逐 workspace typecheck/build/test），记录四命令退出码。
2. **固件契约门翻转验证（解除 B1 的证据环节）**：同快照执行 `powershell -File tests/m0/support/run-firmware-probe.ps1`（不加 `-ExecutionPolicy Bypass`）重生成 fixture → `node --import tsx --test "tests/m0/*.test.ts"`（14 门应翻绿）→ `powershell -File firmware/c3/host_tests/run_host_tests.ps1` 刷新 E5/E6。
3. **目标构建（在 EIM profile 内，T2 范围）**：`idf.py set-target esp32c3` + `idf.py build`（revc 与 legacy 两分区布局），`gen_esp32part` 校验两布局输出。
4. **CLI 动态门抽测**：`npm run test --workspace @revc/ota-cli`；`node tools/ota-cli/src/bin.ts --help` 零网络 exit 0；对 500 响应断言错误码 `SERVER_500`（非 SERVER_ERROR）；dry-run 下坏 URL 策略与 publish 全链校验顺序。
5. **证据入库（M1——目录内已修复，见 §10；残余）**：范围外 `docs/m0-acceptance.md` 的 E1–E7 表仍引用 `.log` 历史路径，T5 刷新该文档时改引 `.txt` 副本；经授权修复 `.gitignore`（或对 R2 新日志重复副本流程）；复核 `artifacts/` 规则对 coordinator 复现产物的影响。
6. **文档刷新**：`docs/m0-acceptance.md` §3 状态行、README 退出码补 4、移除任务称谓；确认 MANIFEST_VERSION_MAX=24 与 OTA_REPORT_MAX=460 的最终裁决已写入 T2 报告。

## 8. 必须保留的未验证限制（不得在任何报告中声明为已验证）

1. 全部真机项 O01–O08：无 C3 硬件，设备侧行为（下载、写分区、回滚、自检状态机 `ota_worker.c`/`selfcheck.c`）完全未验证。
2. 真实磁盘 EIO 路径、POSIX symlink 分支（本机 3 个 skip 为 EPERM SeCreateSymbolicLinkPrivilege，提权/POSIX 下行为未测）。
3. 真实 CA 的 HTTPS（现仅 openssl 3.5.6 自签测试 CA + NODE_EXTRA_CA_CERTS）；IPv6 bind 失败平台的自动跳过分支。
4. 仅 Windows 11 验证过；跨平台（Linux/macOS）未测。
5. 固件目标构建未由审计者独立复现（本机存在 C:\Espressif\v6.1\esp-idf，但本审计禁止构建）。
6. `MANIFEST_VERSION_MAX=24` 互操作限制与 `OTA_REPORT_MAX=460` 容量结论待 T2-R2 裁决与复算。
7. `npm ci` 干净安装可复现性（M2）。

## 9. 结论

**存在发布阻断。**

阻断项：B1（14 契约门为红，固件与 shared/服务端接受面分裂）、B2（T2 证据链失效，"通过"无证据）、B3（真机项与 T5 未完成，M0 整体验收不可能成立）。另有中等级 M1（证据日志将被 git 静默丢弃）、M2（npm ci 未验证）须在发布前处理。

本报告为阶段快照审计，不构成任何完成声明；M0 是否放行以 T5 settled 后的最终验收为准（`docs/m0-acceptance.md` §4 现行结论"不放行"仍然有效）。

---

## 10. 修复记录：M1 证据副本（2026-11-16 追加，task_8bf87649c047 / ctx_7f660b4af565）

协调者指派仅处理 M1，约束：不改业务源码/测试/依赖/锁/`.gitignore`，唯一写入范围 `.orca-worker-specs/20261116-m0-review/**`，`npm ci` 仍留 T5。

**执行内容**

1. **枚举**：`git check-ignore -v` 全量扫描确认 18 个 `.log` 证据文件被 `.gitignore:17 *.log` 忽略（T1×1、T2×4、T3×1、T4×12）；另发现 1 个非日志文件 `evidence/coordinator/t1-r1-check-xCb8b7/artifacts/another-release/app.bin` 因 `.gitignore:16 artifacts/` 目录名规则被忽略（不在本次修复范围，留档观察）。
2. **副本**：为全部 18 个有效 `.log` 以 `cp -p` 生成**字节级一致**的同名 `.txt` 副本，原件保留不动；SHA256 原件=副本逐一核对通过（18/18），字节数与编码备注（含 `host_test_run.log` 的 UTF-16LE）记录于清单 `M1-evidence-log-copies.md`。观察项：`e11-contracts-typecheck-r2.log/.txt` 为 0 字节，"exit 0" 无日志体支撑，建议 T5 复核落证方式。
3. **引用更新**：范围内 6 份引用 `.log` 证据的文档（T4/T3 report、T1 final-acceptance-plan、T1 final-regression-r7、T2 report、coordinator/T2-claude-preflight）已追加"M1 证据副本指引"附录——引用改指同名 `.txt`，**并声明文中 `.log` 历史路径仅指原始输出**。台账（tasks.md、task-status-20261116.md）无 `.log` 引用，无需改动；`evidence/T1/report.md` 的命中为 fastify `logController` 代码概念，非证据路径。
4. **范围外未动**：`docs/m0-acceptance.md`（E1–E7 表）与根 `README.md` 在写入范围之外未改，其 `.log` 引用以清单文件为准，残余项留 T5。

**验证（19:35–19:36）**

- `git check-ignore` 对 `evidence/` 下全部 `.txt`（含 18 个副本）：无输出——无一被忽略。
- `git status --porcelain --ignored`：被忽略项 19 = 18 个 `.log` 原件 + 1 个 `artifacts/` 目录；`.txt` 副本随 `?? .orca-worker-specs/20261116-m0-review/` 正常可入库；18 个 `.log` 原件全部仍在盘。
- `find evidence -name "*.log" | wc -l` = 18（原件保留确认）。

**残余（留 T5）**

1. `docs/m0-acceptance.md` 与根 `README.md`（范围外）仍引 `.log` 历史路径。
2. T2-R2 settled 后新日志若仍用 `.log` 扩展名将同样被忽略——落证时重复副本流程，或经授权修 `.gitignore`（本次按约束未动）。
3. `artifacts/` 目录名规则对 coordinator 复现产物的影响待裁决。
4. `.gitignore` 的长期修复（否定规则）仍是建议项，本次未改。

**结论不变：存在发布阻断。** 本修复仅解除"目录内证据日志被 git 静默丢失"一项流程风险，不影响 B1/B2/B3 与其余发现的阻断状态。
