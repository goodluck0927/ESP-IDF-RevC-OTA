# T1-R8 S-A..S-D 正式化与复跑报告（final-regression-r8.md）

- 任务：task_09b9d2bfdc8b / dispatch ctx_658a78f1c8cb；将 T1-R7 手动回环脚本转成 `apps/monitor-server` 正式自动化测试。
- 执行者：Claude（orca_session_id:e49fe358-f957-4381-87fd-8ee480b71920）；执行日期：2026-11-16。
- 修改面：仅 `apps/monitor-server/test/sad-scenarios.test.ts`（新增）+ `evidence/T1/**`（本报告、验收计划 S-B 勘误标注）；业务源码/依赖/锁/配置零修改；T2/T3/T4 范围零触碰。

---

## §1 新正式测试（apps/monitor-server/test/sad-scenarios.test.ts）

5 个测试，全部经 `app.inject` 观察既有路由，不引入新业务行为；文件头与各断言注释声明冻结语义：

| 测试名（TAP ok 序号 #88–92） | 冻结语义 |
|---|---|
| `S-A: manifest config_schema beyond the release range is rejected 422 CONFIG_SCHEMA_INCOMPATIBLE (frozen fail-closed)` | 1..1e6 输入 guard 放行后，release 范围比较必须 fail-closed 拒绝不兼容 manifest |
| `S-B1: manifest bootstrap_version=notasemver answers 400 BAD_REQUEST (R5-§7B name correction: bootstrap_version, not since_version)` | assertSemVer 的 422 分支自 HTTP 不可达（R5 观察#1），冻结为 400；**文档参数名勘误写入测试名与文件头** |
| `S-B2: manifest ignores unknown query parameters (since_version) and serves the active manifest (current frozen surface)` | 未知查询参数被忽略是现行冻结面：路由只读 device_id/artifact_type/chip/board_id/partition_layout/current/config_schema/bootstrap_version；未来若改为严格校验必须是显式契约决策 |
| `S-C: concurrent duplicate reports store once, answer identical received_at_ms, and the duplicate honestly echoes terminal_status applied (frozen idempotency)` | 幂等核心保证（同 received_at_ms、stored/duplicate 结果）+ 诚实回带（duplicate 响应 terminal_status=applied 而非 null，R5 观察#3 实测澄清）冻结为有意行为 |
| `S-D: activation lookup returns the activation response field-by-field (idempotent-replay view consistency)` | 激活查询视图与激活响应逐字段一致（deepStrictEqual，剥离 per-request request_id） |

## §2 四项复跑结果

| # | 命令（仓库根） | 退出码 | 结果 |
|---|---|---|---|
| 1 | `npm run typecheck --workspace @revc/monitor-server` | **0** | tsc --noEmit 无输出 |
| 2 | `npm run build --workspace @revc/monitor-server` | **0** | fix-dts-specifiers: 14 declaration file(s), 12 specifier(s) rewritten |
| 3 | `npm run test --workspace @revc/monitor-server` | **0** | **tests 98 / pass 95 / fail 0 / skipped 3**（R7 基线 93 + 新增 5，全部通过） |
| 4 | `npm run test:dist --workspace @revc/monitor-server` | **0** | dist-smoke-worker: OK (healthz 200 + multipart import 201) |

新测试在套件中实际执行证明（TAP）：`ok 88`–`ok 92` 为 S-A..S-D 五项。

**skip 名单（TAP 原文，与 R7 完全一致，均为 EPERM 真实原因非静默）**：
1. `ok 87 - download rejects a release directory that is a directory symlink pointing outside storage # SKIP directory symlink creation requires elevated privileges (EPERM); junction coverage still runs`
2. `ok 95 - symlink guard rejects a planted release directory (direct moveStagedFile) # SKIP symlink creation unavailable on this Windows host (code EPERM: EPERM: operation not permitted, symlink ...); requires SeCreateSymbolicLinkPrivilege (admin or Developer Mode)`
3. `ok 96 - symlink guard rejects a planted release directory over HTTP # SKIP`（同上）

## §3 文档勘误落实

- `evidence/T1/final-acceptance-plan.md` §1-M2 S-B 行已追加 **【R7/R8 勘误】**标注：`since_version` 为笔误，真实参数为 `bootstrap_version`；`since_version` 未知参数被忽略返回 200 属现行冻结面（S-B2 钉住）。T5 复核按 `bootstrap_version` 执行。
- 测试文件头与 S-B1/S-B2 测试名永久携带该勘误，防止回退。

## §4 判定与限制

**判定：通过。** 四项命令全 exit0，新总数 98=95/0/3，S-A..S-D 正式入套件且冻结语义注释完整，文档勘误落位。

限制（如实记录）：
1. `sad-scenarios.test.ts` 为新增测试文件，属 T1 授权范围（`apps/monitor-server/test/**`）；未修改任何既有测试。
2. S-C 的并发为 `Promise.all` 双 inject——Node 单线程下服务端串行处理两请求，测得的是幂等路径语义（received_at_ms 一致、诚实回带），非多进程真实竞态；R7 手动脚本结论一致。
3. S-D 依赖 activation.test.ts 已有的幂等重放保证（重放响应=首次响应），此处钉住的是"查询视图=激活响应"。
4. 3 个 skip 依赖 Windows 无 SeCreateSymbolicLinkPrivilege 的现实，POSIX/提权环境下应全部转真实执行（junction 等价覆盖当前已在跑）。
