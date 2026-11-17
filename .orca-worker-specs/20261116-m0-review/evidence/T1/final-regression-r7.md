# T1-R7 最终回归复跑报告（final-regression-r7.md）

- 任务：task_eea44537a59b / dispatch ctx_557d908003d1；按 `final-acceptance-plan.md` §0.5 执行"可无冲突接管项"。
- 执行者：Claude（orca_session_id:e49fe358-f957-4381-87fd-8ee480b71920）；执行日期：2026-11-16。
- 性质：**证据复跑**——零业务文件修改（源码/测试/依赖/锁/配置均未动）；唯一新增文件在本证据目录（本报告 + `sad-scenarios.ts` + `sad-scenarios-run.log`）。
- 本报告不评估 T2/T3/T4 状态，不声明 M0 整体验收。

---

## §1 复跑结果总表

| # | 命令（cwd） | 退出码 | 计数/关键输出 |
|---|---|---|---|
| M1-a | `npm run typecheck --workspace @revc/contracts`（仓库根） | **0** | tsc --noEmit 无输出 |
| M1-b | `npm run test --workspace @revc/contracts`（仓库根） | **0** | tests 89 / pass 89 / fail 0 / skipped 0 |
| M2-1 | `npm run typecheck --workspace @revc/monitor-server` | **0** | tsc --noEmit 无输出 |
| M2-2 | `npm run build --workspace @revc/monitor-server` | **0** | fix-dts-specifiers: 14 declaration file(s), 12 specifier(s) rewritten；every relative declaration specifier resolves inside dist |
| M2-3 | `npm run test --workspace @revc/monitor-server` | **0** | tests 93 / pass 90 / fail 0 / skipped 3 |
| M2-4 | `npm run test:dist --workspace @revc/monitor-server` | **0** | dts-consumer-check 通过；dist-smoke-worker: OK (healthz 200 + multipart import 201 against dist/app.js) |
| S | `node --import tsx .orca-worker-specs/20261116-m0-review/evidence/T1/sad-scenarios.ts`（仓库根） | **0** | 5 场景全 PASS（见 §3） |

M1 判据前置核验：`git status --short -- packages/contracts` 与 `git diff --stat -- packages/contracts` 均为空——**契约包源与测试零 diff**（计划 §1-M1"包源零 diff"满足；`test/` 也无 T4-R1 新增改动，见 §5）。

M2 skip 名单（计划判据"3 个 skip 均为 EPERM 真实原因非静默"，TAP 原文）：
1. `ok 87 - download rejects a release directory that is a directory symlink pointing outside storage # SKIP directory symlink creation requires elevated privileges (EPERM); junction coverage still runs`
2. `ok 90 - symlink guard rejects a planted release directory (direct moveStagedFile) # SKIP symlink creation unavailable on this Windows host (code EPERM: EPERM: operation not permitted, symlink ...); requires SeCreateSymbolicLinkPrivilege (admin or Developer Mode)`
3. `ok 91 - symlink guard rejects a planted release directory over HTTP # SKIP`（同上 EPERM/SeCreateSymbolicLinkPrivilege）

与 T1-R5 验收基线（93=90/0/3、四步全 exit0）**完全一致，无回归**。

---

## §2 M1 契约包（final-acceptance-plan.md §1-M1）

- 通过判据逐项：typecheck exit0 ✅；89/89/0/0 ✅；包源零 diff ✅（git 状态为空）。
- 无新增动态场景需要（计划明示 89 项已覆盖契约全字段）。

## §3 M2 服务端 S-A..S-D 动态场景（计划 §1-M2"最小动态场景"）

执行方式：`app.inject()` 回环（无监听 socket、无持久服务）；脚本 `sad-scenarios.ts` 仅导入既有 `apps/monitor-server/test/helpers.ts` fixture，输出与完整原始负载记录于 `sad-scenarios-run.log`。

| 场景 | 请求 | 实测 | 判定 |
|---|---|---|---|
| S-A | `GET /device/v1/ota/manifest?config_schema=70000`（legacy 设备，已激活指针在位） | **422 `CONFIG_SCHEMA_INCOMPATIBLE`**（1..1e6 guard 放行后由 release 范围比较 fail-closed，device-api.ts:136-142） | PASS |
| S-B1 | `GET /device/v1/ota/manifest?bootstrap_version=notasemver` | **400 `BAD_REQUEST`**（assertSemVer 的 422 在 optionalSemverQuery 被 catch 转 400，device-api.ts:84-93——R5 观察#1"422 分支不可达"实测成立） | PASS |
| S-B2 | `GET /device/v1/ota/manifest?since_version=notasemver`（**计划原文参数名**） | **200 manifest**——服务端不存在 `since_version` 查询参数，请求被正常处理 | PASS (as documented) |
| S-C | 同 attempt_id+applied 并发 POST `/device/v1/ota/reports` ×2 | 双 **200**；`received_at_ms` 两响应**完全一致**；`result` 首响应 `stored`/并发副本 `duplicate` | PASS |
| S-D | 激活后 `GET /internal/v1/ota/activations/:id` vs 激活 POST 响应 | 逐字段 **deepStrictEqual**（剥离 per-request `request_id` 后；仅键序不同，语义无差异） | PASS |

### S-B2 关键澄清（R5-§7B 参数名勘误）

服务端 manifest 查询路由（app.ts:265-291）只读取 `device_id/artifact_type/chip/board_id/partition_layout/current/config_schema/bootstrap_version`——**不存在 `since_version` 参数**。R5 静态审计建议 §7B 与验收计划 §1-M2 S-B 中的 `since_version` 为**参数名笔误**，实际语义对应的参数是 `bootstrap_version`（S-B1 已按真实参数验证，400 BAD_REQUEST 符合计划预期）。T5 复核时应以 `bootstrap_version` 为准；本记录不构成接口变更，仅勘误文档。

### S-C 关键记录（R5 观察#3 竞态分支实测）

并发副本响应的 `terminal_status` 为 `"applied"`（首响应为 `null`）：重复报告路径（device-api.ts:229-245）在幂等返回前查询该 attempt 已落库的终态并如实回带——查询发生在首行插入之后，故两响应不同。**幂等核心保证不受影响**（`received_at_ms` 一致、状态码一致、无副作用重复），此为诚实回带而非竞态缺陷；R5 观察#3 的"terminal_status 恒 null"推断在**并发时序**下不成立，实际行为是"duplicate 响应可携带已存在终态"。建议 T5 将该实测行为登记为冻结语义。

原始负载（`sad-scenarios-run.log` 中 `[S] S-C raw payloads` 行）：
- first: `{"data":{"result":"stored","attempt_id":"a1cb5fcb-…","status":"applied","late_progress":false,"terminal_status":null,"received_at_ms":1794823635414},"request_id":"1347cbb6-…"}`
- second: `{"data":{"result":"duplicate",…,"terminal_status":"applied","received_at_ms":1794823635414},"request_id":"a3c43f99-…"}`

---

## §4 计划判据核对（§1-M2"通过"栏）

- 四步全 exit0 ✅
- 测试计数 ≥93 项且 0 失败 → 恰为 93/0 ✅
- 3 skip 均为 EPERM 真实原因非静默 ✅（§1 skip 名单原文；junction 等价覆盖仍真实运行）
- S-A–S-D 行为符合预期 ✅（S-B2 勘误见 §3）

**M1+M2 判定：通过（与 R5 基线一致，无回归，证据刷新完成）。**

---

## §5 未执行项与限制（如实记录）

1. **S-A..S-D 未并入 monitor-server 测试套件**：并入需修改 `apps/monitor-server/test/**`（本轮任务禁止修改测试）——已按计划 §2.1.4 的替代路径"手动回环执行"完成，脚本与日志留存本目录可复跑。若 T5 要求入套件，需在新授权下将 `sad-scenarios.ts` 逻辑转为正式测试文件。
2. **未触碰 T2/T3/T4 范围**：`firmware/c3/**`、`tools/ota-cli/**`、`tests/m0/**`、根 `package.json`/lock 均未运行其验收命令（对应模块未 settled，按计划不在本轮评估）。`packages/contracts/test/` 当前也零 diff——T4-R1 若后续补契约测试，M1 的"包源零 diff"判据仍以 `src/` 为界。
3. **dist/ 构建产物**：M2-2 build 重写了 `apps/monitor-server/dist/`（既有构建脚本行为，写自己的输出目录）；M2-4 烟测 spawn 临时进程即退，无持久服务。
4. **测试临时目录**：buildTestServer 在 `%TEMP%` 建临时 SQLite/artifact 根并在 close 时自清理；S 脚本 finally 已回收。
5. 本报告数字以 2026-11-16 执行时点工作区为准（HEAD 3ef0c56 + 未提交改动集）；T2/T3/T4 持续写入的文件未参与本轮任何命令（contracts 与 monitor-server 范围与其无交集）。

---

## 附录：M1 证据副本指引（MIMO 追加，2026-11-16，M1 修复 task_8bf87649c047）

本报告的原始负载日志 `sad-scenarios-run.log`（:5/:40/:58）被 `.gitignore:17 *.log` 忽略；可跟踪副本为同目录 **`sad-scenarios-run.txt`**（字节级一致，SHA256 见 `../MIMO/M1-evidence-log-copies.md`）。文中 `.log` 路径仅指原始输出，入库引用请用 `.txt` 副本。
