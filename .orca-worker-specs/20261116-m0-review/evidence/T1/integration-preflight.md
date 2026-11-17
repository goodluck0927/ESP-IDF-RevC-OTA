# T1-R4 只读集成预检报告（integration-preflight）

- 项目：ESP-IDF-RevC-OTA（F:\ESP-IDF-RevC-OTA）
- 任务：task_6410ad48aeb8（dispatch ctx_28261a0514f8）
- 日期：2026-11-16（本地时间）
- 性质：**只读预检**。未修改任何源码/测试/依赖/配置；本文件为唯一写入产物。
- 比对基准：`.orca-worker-specs/20261116-m0-review/evidence/coordinator/T1-accepted.json`（T1-R2 轮验收证据，dispatch ctx_b05626bac5ca，需求版本 M0-CONTINUE-20261116-v1，checked_at_utc 2026-11-16T06:02:23Z，head 3ef0c56223c42d8610aedb223d9920cb5ca395ad）
- 当前 HEAD：`3ef0c56223c42d8610aedb223d9920cb5ca395ad`（与证据一致，未变）

## 1. 结论

**预检通过（就绪度确认），非最终集成通过。**

1. T1-R2 验收证据记录的 5 个文件中，4 个与当前工作区 SHA256 不一致（artifacts.ts / releases.ts / app.ts / releases.test.ts）——**全部漂移可归因于其后的 T1-R3 共享契约对齐轮（task_23e1288d671d，需求版本 M0-CONTINUE-20261116-v2）的授权改动**：漂移文件均含 R3 特征标记（fail-closed 槽容量消息、ATTEMPT_ID_PATTERN、file_too_large 映射、ACTIVATION_UUID_PATTERN、contracts-api.ts import），且 R3 删除的 contracts-impl.ts 确认不存在。漂移方向与 R3 报告（evidence/T1/report.md v4 §1/§8）一致，无未授权篡改迹象。
2. 验收证据中的定向命令原样重跑：**exit 0，8 tests / 8 pass / 0 fail / 0 skipped**——与 T1-accepted.json 记录完全匹配。
3. report.md v4 §5 记录的四项命令原样重跑：**全部 exit 0，test 93/90/0/3**——与报告记录完全匹配。
4. **T2/T3/T4 均未完成，本预检不构成最终集成通过判定**；T1 服务端子系统的当前状态与 R3 验收链自洽，可作为最终 T5 复核的基线输入。

## 2. 逐项文件证据（纯 SHA256，Get-FileHash 等价算法）

| 文件 | T1-accepted.json（R2 验收时） | 当前工作区 | 一致性 |
|---|---|---|---|
| apps/monitor-server/src/artifacts.ts | `183def5d751ad6dfb5bef40c999fb0412363b5ebc0557aecddd6396707ca97e3` | `acb5f6c9785c51fd89c320cfc2f5cdb2bc0a9b0956f6a39b2bfe2227e85b3fe4` | **漂移**（R3：RELEASE_ID_PATTERN import 切换 contracts-api.ts） |
| apps/monitor-server/src/releases.ts | `5f421105f7e81219ed904cd0f7062d2f1f6d119c2f9f2104248215a422514102` | `ebd803eafefb95594fa779d46acd138aebd1c8f35807a2ecb340f435ead1b92d` | **漂移**（R3：parseManifest 直读文本 + 槽容量 fail-closed） |
| apps/monitor-server/src/app.ts | `f3d11ab969bfb88a810aceb831d14fcf93c2e9715ab0843fad2811b42b32fc51` | `5ad39b4a75b515d27bbe0eecb3b395a665fd03feeee5938df169367e5ce427ed` | **漂移**（R3：三 pattern import 切换 contracts-api.ts） |
| apps/monitor-server/test/releases.test.ts | `245986246bce884052c1bfcab6a092f45df15b1c09f2cdbd4b2e7e27c783738b` | `b6f7388bfae6cdfe7e1d28084615286f47ee9143a125d208b3bc686a9a561573` | **漂移**（R3：槽容量断言适配 file_too_large 映射） |
| apps/monitor-server/test/symlink-guard.test.ts | `9ddc6e74752ee44276ed9290227327252e3fd4386b082316391a7894eac1fa4f` | `9ddc6e74752ee44276ed9290227327252e3fd4386b082316391a7894eac1fa4f` | **一致** |

漂移归因验证（当前文件内容特征 grep，全部命中）：

- `releases.ts` 含 `'partition layout has no known application slot capacity'`（1 处，R3 fail-closed 消息）。
- `contracts-api.ts` 含 `ATTEMPT_ID_PATTERN`（1 处）与 `file_too_large`（1 处）；`device-api.ts` 含 `ATTEMPT_ID_PATTERN`（2 处）；`activation.ts` 含 `ACTIVATION_UUID_PATTERN`（2 处）。
- `app.ts` / `artifacts.ts` / `config.ts` 各含 1 处 `from './contracts-api.ts'`。
- `apps/monitor-server/src/contracts-impl.ts` 不存在（R3 删除，`ls` 报 No such file or directory）。

## 3. 命令复跑证据（2026-11-16，仓库根执行）

### 3.1 T1-accepted.json 定向命令原样重跑

```
node --import tsx --test --test-name-pattern 'fsync|junction|TCP disconnect|foreign bytes' apps/monitor-server/test/releases.test.ts apps/monitor-server/test/symlink-guard.test.ts
→ exit 0；tests 8 / pass 8 / fail 0 / skipped 0
```

与 T1-accepted.json 记录（exit_code 0，8/8/0/0）**完全匹配**。注意：该证据的文件散列针对 R2 状态，命令结果匹配说明 R3 改动未破坏 R2 验收的行为断言（fsync 清理 / junction 防护 / TCP 断流 / 冲突导入残留 四类回归仍全绿）。

### 3.2 report.md v4 §5 四项命令原样重跑

| 命令 | 退出码 | 结果 | 与报告记录 |
|---|---|---|---|
| `npm run typecheck --workspace @revc/monitor-server` | 0 | 通过 | 匹配 |
| `npm run build --workspace @revc/monitor-server` | 0 | 通过（fix-dts-specifiers 正常） | 匹配 |
| `npm run test --workspace @revc/monitor-server` | 0 | **93 tests / 90 pass / 0 fail / 3 skipped** | 匹配（3 skip 仍为既有 EPERM 'dir'-symlink 变体） |
| `npm run test:dist --workspace @revc/monitor-server` | 0 | dts 消费方检查 + dist/app.js 启动 healthz 200 + multipart import 201 | 匹配 |

## 4. 发现的漂移与偏差清单

1. **已解释漂移（4 文件，§2 表）**：T1-accepted.json 只覆盖 R2（v1 需求）状态；R3（v2 需求）按裁决演进后该证据的文件散列过时。这不是缺陷，但意味着 **R2 验收证据不能用于证明当前 HEAD 的文件完整性**——T5 需要新证据（见 §5）。
2. **散列算法口径差异**：R3 report.md §8 使用 `git hash-object`（blob 散列，sha1），验收方证据使用纯文件 SHA256（sha256）。两种口径都对各自场景有效，但混用会造成复核混淆；本报告 §2 已提供当前 R3 状态 5 文件的纯 SHA256 口径。另注：R3 新增/修改的关键文件（contracts-api.ts、device-api.ts、activation.ts、config.ts、contract-alignment.test.ts、device.test.ts 等）**不在任何验收证据的散列清单中**（R2 证据早于 R3）。
3. **工作区未提交状态**：大量未提交改动（含 T3 并行产物 package.json/package-lock.json/config-templates/docs/tools 与 T1 服务端改动混在工作区）。HEAD 未变（3ef0c56），提交/归并时机归协调者（T1 依约束不执行 git 提交类操作）。
4. **T2/T3/T4 未完成**：evidence/ 下 T2/T3/T4 目录虽存在，但集成链（固件 attempt_id 真实输出 → 服务端 ATTEMPT_ID_PATTERN、CLI tests/m0 → 服务端 HTTP、根安装/构建链）无最终验收证据。**因此本预检不评估最终集成通过。**

## 5. 建议最终 T5 复核点

1. **重建 T1 验收证据**：以当前 R3 状态重新生成验收 JSON（建议至少覆盖：src/{artifacts,releases,app,device-api,activation,config,contracts-api}.ts、test/{releases,device,activation,app,contract-alignment,symlink-guard}.test.ts；纯 SHA256 口径），替代仅覆盖 R2 状态的 T1-accepted.json。
2. **统一散列算法口径**：验收与报告统一用纯 SHA256（或明确记录 git hash-object 的换算关系），避免 R3 §8 与验收口径不一致再次成为漂移噪音。
3. **跨任务契约闭环**：固件真实 `attempt_id`（`'%.16s-%03u'`，firmware/c3/main/ota_state.c:125）实际输出样本 → 服务端 `POST /device/v1/ota/reports` 接受性验证（T2 完成后）；CLI tests/m0 → 服务端 HTTP 全链（T4 完成后）；根安装/构建链（T3 完成后）四 workspaces typecheck/build。
4. **两布局隔离复核**：legacy-c3-4m-v1 与 revc-4m-v1 在全部任务产物（固件分区表、CLI 语料、服务端槽容量 0x1f0000/0x180000）中无混用——服务端侧已由 contract-alignment.test.ts 钉住，T5 应核对固件/CLI 侧。
5. **回归全量一次**：T5 时四步命令在干净检出或提交后状态重跑一次，消除"工作区状态 vs 证据时点"的窗口；并复核 3 个 EPERM skip 的原因原文仍非静默。
6. **未验证限制继承**：report.md v4 §6 的 6 条限制（真实磁盘 EIO、C3 硬件、POSIX symlink 分支、真实固件 attempt_id 未联测、dist 冒烟范围、共享契约输入空间）在 T5 最终判定中应逐条处置或显式接受。

## 6. 预检自身限制

- 本预检只验证文件完整性与命令可重复性，未做代码级重新审计（R3 已审，重复审计不属本任务）。
- 重跑的测试/构建会产生 dist/ 构建输出与系统临时目录文件——属测试自身行为，非对源码/测试/依赖/配置的修改；本预检未触碰任何受保护路径。
- T2/T3/T4 证据目录仅 ls 级观察，未读其内容（不属 T1 评估范围）。
