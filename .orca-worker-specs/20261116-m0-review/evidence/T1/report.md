# T1 报告：M0 服务端代码审计与断流可靠性修复

- 项目：ESP-IDF-RevC-OTA（F:\ESP-IDF-RevC-OTA）
- 任务：task_a66ab28349cd（第一轮，dispatch ctx_055b95c18bf3）+ task_f6781983445c（派发者复核修复轮，dispatch ctx_cc331615cecb）+ task_505bb1b84ed6（R2 复核修复轮，dispatch ctx_b05626bac5ca）+ task_23e1288d671d（R3 共享契约对齐轮，dispatch ctx_43a923ede3c4）
- 需求版本：M0-CONTINUE-20261116-v1（第一至 R2 轮）；M0-CONTINUE-20261116-v2（R3 轮）
- 执行品牌/模型：Claude（yfapi/glm-5.3-flash[1m]）
- 基线：main HEAD 3ef0c56223c42d8610aedb223d9920cb5ca395ad + 既有 5 个未提交文件
- 日期：2026-11-16
- 修订：v2（复核轮）。第一轮报告曾给出"路径边界无缺陷"结论，经派发者用真实复现证伪（junction 越界下载，证据 `.orca-worker-specs/20261116-m0-review/evidence/coordinator/T1-review-reproductions.json`），本轮修复并修正本报告 §3/§4/§5/§6。
- 修订：v3（R2 轮）。v2 的 §5 曾表述"junction 写入防护已由 junction 用例在本机真实覆盖"——该表述不准确：v2 的 junction 用例只覆盖下载路径，写入分支当时仅有代码推理、无真实执行的测试（dir-symlink 写入测试本机 EPERM 跳过）。v2 的 realpath 包含校验也无法拒绝目标在根内的 sibling junction（派发者复现 `.orca-worker-specs/20261116-m0-review/evidence/coordinator/T1-R1-review.json` → sibling: accepted=true, readForeignBytes=true）。本轮补齐修复与真实覆盖，见 §0 R2 节。
- 修订：v4（R3 轮，task_23e1288d671d）。T4 跨层审计（`.orca-worker-specs/20261116-m0-review/contract-alignment-v2.md` + `evidence/T4/report.md` §4 SRV-01..15 + `evidence/coordinator/T1-R3.md`）发现服务端手写镜像 `contracts-impl.ts` 与共享契约 `packages/contracts` 全量语义分歧，其中两项阻断：未知布局容量旁路（SRV-04：`future-4m-v2` 布局 + 超槽尺寸被 201 导入）与固件 `attempt_id`（`boot_id-seq` 形态）被 422 拒绝（SRV-08）。v2 裁决：共享契约为唯一语义源，服务端经 `contracts-api.ts` 做共享校验与 OtaError 适配，`contracts-impl.ts` 不再保有独立校验规则；HTTP 信封/错误类别保持适配（槽过大仍 422 IMAGE_INVALID）；compatibility key 管道序属服务端内部持久化机制，按裁决保持不迁移。本轮删除 `contracts-impl.ts`、重写 `contracts-api.ts`、切换全部 6 个调用方，并新增 13 个 HTTP 回归钉住全部 SRV 分歧。测试计数以本轮为准（93/90/0/3），不引用旧轮 80 项。

## 0. 复核轮（task_f6781983445c）修复摘要

| 项 | 内容 |
|---|---|
| C（fsync 清理缺口，协调者复现） | `saveStagedFileFromStream` 的 staging fsync 原在 try/catch 之外：注入 `fs.fsyncSync` 抛 EIO 后函数 reject 但 .part 残留（协调者复现 16 字节），调用方 `readReleaseMultipart` 尚未拿到 staged、外层 `discardStaged` 清不到。修复：fsync 移入同一 try，纳入同一清理保证，保留原始错误 |
| D（junction 下载越界，协调者复现） | `resolveArtifactPath` 原只做字符串前缀包含 + 最终文件 lstat：Windows 无管理员可建 junction，把 release 目录替换为指向 artifact 根外的 junction 后函数接受并读出内容（协调者复现 24 字节，realpath 越界为 true）。修复：新增全链 realpath 真实包含校验 |
| E（断流测试证明力，协调者指出） | TCP 断流测试原为固定 250ms 延时断开，未证明已写入 staging。改为有界等待（10s 上限）实际 staging `.part` 文件 size>0 后再断开；非预期 socket 错误（连接/写入期错误，非 destroy 触发的 ECONNRESET/EPIPE）使测试失败；socket 经容器在 finally 无条件释放 |

## 0b. R2 轮（task_505bb1b84ed6）修复摘要

| 项 | 内容 |
|---|---|
| F（sibling junction，派发者复现） | realpath 包含校验只证明"在根内"，不能拒绝目标同样在根内的 junction：release A 的目录指向 sibling release B → 下载返回 B 的字节而 DB 完整性头仍描述 A（复现证据 sibling.accepted=true / readForeignBytes=true）。修复：`resolveArtifactPath` 像写入路径一样逐段 lstat release 目录链、拒绝任何链接（无论目标根内/根外）；置于 realpath 校验之后，根外链接仍走既有 400 "resolves outside" 结果 |
| G（写入分支覆盖声明） | v2 报告声称"junction 写入防护已真实覆盖"，实际写入分支的 dir-symlink 测试本机 EPERM 跳过、无任何 junction 写入测试。补 2 个可运行 junction 写入拒绝测试（direct moveStagedFile + HTTP 导入），junction 无需特权、始终真实执行 |
| H（TCP 测试 fail 失效） | prefix write 回调 resolve 之后 socket `error` 处理器里的 `fail(err)`（reject）已无效——promise 已 settled，后续非预期错误被吞。改为错误记录数组 + 断流/清理结束后的 deepEqual 断言；resolve 之前仍保留立即 fail |

## 0c. R3 轮（task_23e1288d671d，需求版本 v2）修复摘要

| 项 | 内容 |
|---|---|
| I（容量旁路，T4 SRV-04，高影响） | `importRelease` 原仅对两种冻结布局查槽容量（`releases.ts` 旧 :119-120：未知布局 `slotBytes` 为 undefined 时**跳过检查**），且手写解析器无布局白名单/解析期容量检查——`partition_layout: 'future-4m-v2'` + size 0x1f0001 被 **201 导入**（协调者 88 项特征化测试确认）。修复两层：① 共享契约解析期拒绝未知布局（`invalid_partition_layout` → 422 MANIFEST_INVALID）；② `releases.ts` 槽容量检查改 fail-closed（`slotBytes === undefined` → 422 IMAGE_INVALID `'partition layout has no known application slot capacity'`），防御纵深。回归：SRV-04 HTTP 回归断言 422 MANIFEST_INVALID + DB 行/目录/staging 三重无残留 |
| J（固件 attempt_id 被拒，T4 SRV-08，阻断级） | 手写 `parseOtaReport` 对 `attempt_id` 强制 UUID（contracts-impl.ts 旧 :429-431），而共享契约定义为 1..64 字符 `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/`——固件实发 `attempt_id` 为 `boot_id-seq` 形态（`'%.16s-%03u'`，firmware/c3/main/ota_state.c:125，T2 范围），如 `'0123456789abcdef-001'` 一律被 422 拒绝，M0 报告链路对真实固件不可用。修复：删除手写解析器，共享 `parseOtaReport` 接管；`device-api.ts` `isValidAttemptId` 改用 `ATTEMPT_ID_PATTERN`（薄镜像，注释注明 mirrors shared 源）。回归：SRV-08 HTTP 全生命周期回归（downloading stored → applied stored → 同 id 同状态重放 duplicate 且 received_at_ms 相等 → 终态后 late pending_verify 标 late_progress:true/terminal_status:'applied' → DB 行序断言） |
| K（SRV-01..03/05..07/09..14 全分歧集，高影响） | `contracts-impl.ts` 手写镜像与共享契约的系统性分歧（T4 台账）：release_id `'a..b'`/chip `'esp32c6'`/board_id `'revc_gw.1'` 词法（shared 拒/live 受）；config_schema 上限 1e6 vs shared 1..65535；报告未知字段 422 vs shared 忽略；code ≤128 vs shared ≤64（SCREAMING_SNAKE）；detail ≤512 vs shared ≤1024；failed 必须携带 code vs shared 允许 null；UUID 宽 `/i` vs shared 严格小写 [1-8]-[89ab]；expected_active_version 缺省视为 null vs shared 必填（missing_field）。修复：`contracts-api.ts` 重写为共享包唯一集成点（`contractErrorToOtaError` 映射：`unsupported_artifact_type` → UNSUPPORTED_ARTIFACT_TYPE、`file_too_large`（仅 manifest 上下文）→ IMAGE_INVALID（v2 裁决：槽过大保持 422 IMAGE_INVALID 类）、其余 → 上下文默认码 + `contract_code`/`field` details）；6 个调用方（releases/device-api/activation/app/config/artifacts）全部切换；`contracts-impl.ts` **删除**。回归：新增 `test/contract-alignment.test.ts` 13 测试覆盖全部语料 + 边界（两布局精确槽容量 201 + 下载字节/sha256 头一致、code 64 字符边界 200、detail 600 字符 200、report schema_version 2 → 422、大写/variant0 activation_id → 422、合法激活对照 200） |
| L（SRV-05 解析期容量检查，行为按裁决迁移） | 槽过大（revc 布局 size 0x200000）原为导入期 422 IMAGE_INVALID（details 含 partition_layout/slot_bytes），现由共享解析期 `file_too_large` → IMAGE_INVALID 提前拒绝，details 变为 `{contract_code:'file_too_large', field:'files[0].size'}`，HTTP 类别保持 422 IMAGE_INVALID 不变（v2 裁决"槽过大仍映射 IMAGE_INVALID"）。既有测试断言同步适配（详见 §1） |

## 1. 基线差异（本任务新增修改，全部在允许范围内）

| 文件 | 修改 |
|---|---|
| `apps/monitor-server/src/artifacts.ts:71-119` | `saveStagedFileFromStream` 失败清理：创建流时挂 `close` 监听记录 `outClosed`，catch 中 `destroy()` 后**等待 fd 真正关闭**再 `rmSync`（修复发现 B：Windows fd 未关闭时 unlink EPERM 被吞 → staging 泄漏竞态窗口） |
| `apps/monitor-server/src/artifacts.ts:90-93`（复核轮） | staging `fsyncFile` 移入同一 try 块（修复发现 C：fsync EIO 原留 .part 残留，调用方拿不到 staged 无法清理）；清理路径与 rethrow 原始错误复用同一 catch |
| `apps/monitor-server/src/artifacts.ts:229-256`（复核轮） | `resolveArtifactPath` 在最终文件 lstat 拒 symlink 之后新增**全链 realpath 真实包含校验**：`realpathSync(resolved)` 与 `realpathSync(root)` 前缀比较，越界 → 400 FILE_NOT_ALLOWED（修复发现 D：junction/symlink 中间目录绕过字符串前缀检查） |
| `apps/monitor-server/src/artifacts.ts:259-280`（R2 轮） | `resolveArtifactPath` 在 realpath 包含校验之后新增**逐段 release 目录链链接拒绝**：对 `realRoot` 起的每段 releaseId 做 `lstatSync`，任一段 `isSymbolicLink()` → 400 FILE_NOT_ALLOWED `'artifact release directory chain contains a link; refusing to follow'`（修复发现 F：根内 sibling junction 绕过 realpath 包含校验；置于 realpath 之后刻意保持根外链接的既有 400 消息不变） |
| `apps/monitor-server/src/releases.ts:13`（import）、`releases.ts:225-268`（catch 块） | `importRelease` 失败清理按行状态分派：行不存在 → `removeOrphanArtifactDir`（原行为）；行存在 → 仅当移入文件 sha256 与存活行的 `sha256` 不一致才撤销（`fs.rmSync(move.destPath)`），内容一致（幂等重挂）则保留（修复发现 A：行存在时跳过清理 → 冲突字节残留并可能以行的原完整性头发送） |
| `apps/monitor-server/test/releases.test.ts` | 第一轮新增 2 个回归测试（§4）；复核轮新增 4 个回归（§4 发现 C/D）+ 断流测试改为有界等待实际 staging 写入（§0.C）+ imports 追加；R2 轮新增 sibling-junction 下载拒绝回归（§4 发现 F）+ 断流测试错误记录与结束断言（§0.H） |
| `apps/monitor-server/test/symlink-guard.test.ts`（R2 轮） | 新增 2 个可运行 junction 写入拒绝测试（direct moveStagedFile + HTTP 导入），junction 无需特权、从不 skip（§0.G） |
| `apps/monitor-server/src/contracts-api.ts`（R3 轮，重写） | 共享包唯一集成点：保留 `contractErrorToOtaError`/`parseManifest`/`parseActivation`/`parseReport`/`parseTarget` 包装并新增 `file_too_large` → IMAGE_INVALID 映射；新增薄镜像常量（注释注明 mirrors 源，服务端内部机制用途）：`DEVICE_ID_PATTERN`/`CHIP_PATTERN`/`BOARD_ID_PATTERN`（设备注册表与 active 查询校验）、`RELEASE_ID_PATTERN`（artifacts 路径防护纵深，manifest 层 `..` 拒绝由共享 `expectReleaseId` 负责）、`ACTIVATION_UUID_PATTERN`（共享严格版）、`ATTEMPT_ID_PATTERN`；新增 `ServerTarget` 宽类型（chip/board_id/partition_layout 均为 string——服务端 DB 行与查询参数是 string，共享 CompatibilityTarget 为字面量联合）、`assertSemVer`（共享 parseSemVer 抛 ContractError → OtaError 422 SEMVER_INVALID）、`isTerminalReportStatus`（状态机分类非校验）；删除 `targetKey`（冒号序死代码，与持久化管道序不一致）。`export * from '@revc/contracts'` + `export { compareSemVer, parseSemVer }` |
| `apps/monitor-server/src/contracts-impl.ts`（R3 轮） | **删除**（v2 裁决：服务端不再保有第二份校验规则）。约 510 行手写解析/校验（独立 ApplicationManifest/ActivationRequest/OtaReport 解析器、宽 UUID、512 detail 上限、failed 必须 code、未知字段拒绝等）全部退役 |
| `apps/monitor-server/src/releases.ts`（R3 轮） | import 切换 `contracts-api.ts`；manifest 解析改 `parseManifest(manifestText)` 直读文本（共享接受 string，BOM/invalid_json → 422 MANIFEST_INVALID），移除本地 JSON.parse 分支；槽容量检查 fail-closed（`slotBytes === undefined` → 422 IMAGE_INVALID）；target 键保持管道序（内部持久化，v2 裁决不迁移）；冲突导入 catch 清理（发现 A 修复）不变 |
| `apps/monitor-server/src/device-api.ts`（R3 轮） | import 切换 `contracts-api.ts`（parseManifest/parseReport/compareSemVer/assertSemVer/isTerminalReportStatus/ATTEMPT_ID_PATTERN/类型）；`isValidAttemptId` 改 `ATTEMPT_ID_PATTERN`（修复 J）；`allowed` 文件名数组显式 `string[]` 宽化（共享 `files[].path` 为 `'app.bin'` 字面量）；`getActiveView` 等传 DB string 的调用点经 `ServerTarget` 宽类型 |
| `apps/monitor-server/src/activation.ts`（R3 轮） | import 切换；`getActivationResult` 查询改 `ACTIVATION_UUID_PATTERN`（共享严格版：大写/variant0 UUID 查询 → 404 ACTIVATION_NOT_FOUND，与创建端只收小写一致）；`getActivePointer` 签名用 `ServerTarget` |
| `apps/monitor-server/src/app.ts`、`src/config.ts`、`src/artifacts.ts`（R3 轮） | pattern/parseSemVer import 全部切换 `contracts-api.ts`；`config.ts` `assertVersionString` 改 try/catch（共享 parseSemVer 抛异常语义，非返回 null） |
| `apps/monitor-server/test/contract-alignment.test.ts`（R3 轮，新增） | 13 个 HTTP 回归：SRV-01/02/03/04/06 + 两布局精确槽边界（legacy 0x1f0000 / revc 0x180000）201+下载一致性 + 大写 sha256/非 canonical url/SemVer 2147483648.0.0 → 422 + SRV-08 固件形状 attempt_id 全生命周期 + SRV-07 未知字段容忍 + SRV-09/10/11（slot 'foo'/缺 boot_id/code 65 字符 422、code 64 字符 200、detail 600 字符 200、schema_version 2 → 422）+ SRV-13/14（大写/variant0 activation_id、缺 expected_active_version → 422 ACTIVATION_INVALID + 合法激活对照 200）+ `assertNoResidue` helper（DB 行/artifact 目录/staging 三重断言） |
| `apps/monitor-server/test/device.test.ts`（R3 轮，适配） | "failed reports require a code" → "failed reports follow the shared contract: code is optional and stored as null (v2 alignment)"：shared 契约允许 failed + code:null（SRV-12 裁决），断言改为 200 stored + DB 行 code === null；failed + code:'OTA_WRITE_ERROR' → 200 用例保留。**适配原因**：共享语义有意收紧为"报告如实存储设备上报"，非放松测试掩盖——T4 台账 SRV-12 明确列为分歧，裁决按共享契约 |
| `apps/monitor-server/test/releases.test.ts`（R3 轮，适配） | 槽容量测试断言适配发现 L 的错误形态迁移（解析期 file_too_large → IMAGE_INVALID）：断言 details.contract_code === 'file_too_large' + field === 'files[0].size' + 消息匹配 /exceeding the application slot capacity/。HTTP 类别 422 IMAGE_INVALID 不变 |

既有未提交改动（本任务验收，未回退）：`app.ts` LogController 用法与 finally 无条件 `discardStaged`；`releases.ts` 判空移入 try + catch 清理；`releases.test.ts` 既有 4 个 staging 清理回归；固件两文件（test_portable.c、mini_json.c）不属本任务范围，未触碰。

## 2. 对既有未提交改动的验收结论（任务目标 1）

1. **LogController（FSTDEP023）**：验收通过。fastify 5.12.8 官方支持：`lib/logger-factory.js:133-138` 直接采用 `options.logController`（须 instanceof LogController），`lib/warnings.js:73` 即 FSTDEP023 文案。本机探针实测：顶层 `disableRequestLogging: true` 触发 `[FSTDEP023] FastifyDeprecation: disableRequestLogging option is deprecated. Use the logController option ...removed in fastify@6.`；`new LogController({ disableRequestLogging: true })` 传入 `logController` 选项无任何警告。`LogController({disableRequestLogging})` 布尔语义与旧顶层 flag 等价（仅 503 serviceUnavailable 日志无条件）。
2. **multipart 错误清理**：验收通过。`readReleaseMultipart`（releases.ts:261-324）catch 中 `discardStaged(staged)` 覆盖 staging 开始后的所有失败路径；路由 finally 无条件 `discardStaged`（成功时文件已移走，rmSync force 静默无害）；既有 4 个回归（unexpected field / file part 流完后 wrong 字段 / 坏 manifest 422 / release_id 冲突 409）全部通过且断言 staging 目录为空。

## 3. M0 全量审计结论（任务目标 1 其余部分）

审计范围：app.ts、releases.ts、artifacts.ts、auth.ts、activation.ts、device-api.ts、http.ts、errors.ts、db.ts、config.ts、start.ts、contracts-api.ts（R3 起为共享包唯一集成点；手写镜像 contracts-impl.ts 已于 R3 删除）、esp-image.ts，以及全部 10 个测试文件 + scripts（dist-smoke.mjs、dts-consumer-check.mjs、fix-dts-specifiers.mjs）。

- **认证**：服务 token 读 `x-service-token`（缺失/不匹配 → 401 SERVICE_TOKEN_INVALID，sha256+timingSafeEqual 比较）；设备按 sha256(token) 哈希索引查找（401 DEVICE_TOKEN_INVALID）；buildDeviceIndex 拒重复 token/id，assertCredentialsDistinct 拒设备 token 等于服务 token。app.test.ts 覆盖交叉使用拒绝。**无缺陷**。
- **发布不可变性**：move-first/commit-second；幂等重放 200 stored:false（内容全字段一致）；同 release_id 不同内容 → 409；tuple 占用 → 409 带 conflicting_release_id。唯一缺陷为发现 A（见 §4），已修复。
- **路径边界**：RELEASE_ID_PATTERN + assertSafePathSegment（拒空/`/`/`\`/`..`/前导 `.`）+ resolve/startsWith 字符串包含校验 + 最终文件 lstat 拒 symlink + 全链 realpath 真实包含校验（复核轮）+ **逐段 release 目录链链接拒绝（R2 轮）** + 逐段 lstat（move 写入路径）。第一轮"无缺陷"结论被复核发现 D 证伪；v2 的 realpath 校验又被 R2 发现 F 补强（realpath 只证"在根内"，不拒根内 sibling junction）。现下载与写入两条路径对链接的拒绝语义一致：任何 release 目录链上的链接一律拒绝，无论目标在根内还是根外。
- **CAS 与 activation_id 幂等**：requestHash=sha256(stableStringify(五字段))；同 id 同 hash → 返回原 result_json（200）；同 id 异 hash → 409 ACTIVATION_ID_CONFLICT；expected/current 四象限 CAS → 409 ACTIVATION_VERSION_CONFLICT；already_active 保留原 activated_at_ms。activation.test.ts 12 项覆盖。**无缺陷**。
- **设备报告**：PK(attempt_id,status) 幂等；终态后迟到进度标 late_progress/terminal_status；约束冲突重读转 duplicate；device_id/release/目标/版本不符分别 403/422。device.test.ts + R3 SRV-08 全生命周期回归覆盖。**无缺陷**。
- **共享契约对齐（R3 轮新增审计维度）**：服务端全部生产解析路径（manifest 导入/激活/报告）经 `contracts-api.ts` 走共享 `@revc/contracts` 实现；模式常量（设备/chip/board/release_id/attempt_id/activation UUID）为薄镜像且注明用途与 mirrors 源，仅服务端内部机制使用；compatibility key 保持管道序（服务端内部持久化键，v2 裁决明确不迁移，shared `compatibilityKey` 冒号序不用于持久化）；槽容量 fail-closed + 共享解析期白名单双层防护。`contractErrorToOtaError` 保证 ContractError 不泄漏为 500（全部映射 422 或既有类别码）。**R3 后无已知分歧**（T4 台账 SRV-01..15 全部钉住）。

## 4. 本任务发现与修复（任务目标 2、3）

### 发现 A（高影响，完整性）：冲突导入后外来字节残留 — 已修复
- 位置：`apps/monitor-server/src/releases.ts:225-268`（原 227-232 行的 catch 块）。
- 复现：导入 release R（201）→ 外力删除 `artifactDir/R/app.bin` → 用不同内容重导入 R → rename 成功（目标缺失，`move.moved=true`）→ 事务检测行存在且内容不一致 → 409 → 旧 catch 仅在行不存在时清理 → 外来 `app.bin` 残留在 `artifactDir/R/`。此时设备下载会以行的原 sha256 头发送冲突内容（完整性破坏）。
- 修复：catch 中行存在时比对移入文件 sha256 与存活行 `sha256`：不一致 → `rmSync(move.destPath)` 恢复缺失态（下载如实 500 ARTIFACT_MISSING）；一致（幂等重挂场景）→ 保留。
- 回归：`releases.test.ts` "conflicting re-import of a release whose stored artifact was lost plants no foreign bytes"。修复前红（`readdirSync` 实际 `['app.bin']` ≠ 预期 `[]`），修复后绿；另断言 409 码、staging 空、DB 行原 sha256/size 不变、激活后下载 500 ARTIFACT_MISSING。

### 发现 B（中影响，可靠性竞态）：断流清理在 fd 关闭前 unlink — 已修复
- 位置：`apps/monitor-server/src/artifacts.ts:84-107`（`saveStagedFileFromStream` catch）。
- 机制：客户端中途断连 → pipeline reject → `out.destroy()`（fd 异步关闭）后立即 `rmSync`。Windows 下若 fd 未释放，unlink 报 EPERM/EBUSY 且被吞 → staging 临时文件泄漏至下次启动 cleanStaging。
- 修复：创建流时挂 `once('close')` 记录 `outClosed`；catch 中 destroy 后若未关闭则 `await once('close')` 再 rmSync，行为确定化。
- 回归：`releases.test.ts` "client TCP disconnect mid-upload leaves no staging leak, no release, and the server keeps serving"（真实本机 TCP socket：声明完整 content-length，发送 1/3 请求体后 `socket.destroy()`；15s 有界轮询断言 staging 清空；断言无 release 目录、无 DB 行；随后正常导入 201；自带 10s 写入超时 + 30s 测试超时 + `t.after` 资源回收）。
- **如实记录**：该测试在修复前的本机运行即通过——本次主机上 destroy 后 fd 关闭恰先于 rmSync（竞态未触发泄漏）。修复消除竞态窗口，非修复一个已在本机复现的失败。

### 发现 C（复核轮，高影响，staging 清理缺口）：fsync 失败留 .part 残留 — 已修复
- 位置：`apps/monitor-server/src/artifacts.ts` 原 110 行（`fsyncFile(stagingPath)` 位于 pipeline 的 try/catch 之后）。
- 协调者真实复现（`.orca-worker-specs/20261116-m0-review/evidence/coordinator/T1-review-reproductions.json` → fsync 节点）：注入 `fs.fsyncSync` 抛 EIO → `stagedFileRemains: true, bytes: 16`。机制：fsync 在 try 外，失败即 reject，调用方 `readReleaseMultipart`（releases.ts:324）尚未获得 staged（仍为 null），catch 中的 `discardStaged(staged)`（releases.ts:340）清不到该 .part。
- 修复：`fsyncFile` 移入同一 try（artifacts.ts:90-93），失败走与 pipeline 失败相同的清理（等待 fd 关闭 → rmSync）并 rethrow 原始错误。
- 回归（新增 2 个，均绿）：
  1. 单元 "a failed staging fsync cleans the .part file and preserves the original error"：`t.mock.method(fs, 'fsyncSync', …)` 注入 EIO → `assert.rejects` 匹配 EIO 码与注入错误消息（原始错误保留），`existsSync(stagingPath) === false`。
  2. HTTP 端到端 "an fsync failure during upload answers 500 and leaves no staging file, directory, or row"：注入第 1 次 fsync 抛 EIO → 响应 500 INTERNAL、`fsyncCalls >= 1`（证明注入生效）、staging 空、无 `c3-app-fsync` 目录、无 DB 行。

### 发现 D（复核轮，高影响，路径边界）：junction release 目录绕过下载包含校验 — 已修复
- 位置：`apps/monitor-server/src/artifacts.ts` `resolveArtifactPath` 原 218-239 行。
- 协调者真实复现（同证据文件 → downloadJunction 节点）：`junctionCreated: true, accepted: true, realPathEscapesRoot: true, bytesRead: 24`。机制：字符串前缀检查基于 lexical path——release **中间目录**是 junction 时 lexical 路径仍在 root 内；最终文件 lstat 只见 regular 文件；realpath 已越界但无人检查。Windows 无管理员即可 `fs.symlinkSync(target, dir, 'junction')`。
- 修复：最终文件 lstat 拒 symlink 之后新增全链 realpath 真实包含校验（artifacts.ts:229-256）：`realpathSync(resolved)` 与 `realpathSync(root)` 都解析全部链接后做前缀比较，越界 → 400 FILE_NOT_ALLOWED `'artifact path resolves outside the artifact directory'`。realpath 是对整个目录链的权威包含判定，不依赖逐段 lstat 枚举。
- 回归（新增 2 个，构成链接类型矩阵）：
  1. "download rejects a release directory that is a junction pointing outside storage"——**从不跳过**（Windows junction 无需特权；POSIX 忽略 'junction' 类型等价普通 symlink）：真实导入 201 → 外部临时目录收到 app.bin 拷贝 → release 目录替换为 junction → 单元级 `resolveArtifactPath` 断言抛 OtaError 400 FILE_NOT_ALLOWED → HTTP 级 `GET /device/v1/ota/files/...` 断言 400 FILE_NOT_ALLOWED。本机实际执行通过（35.5ms）。
  2. "download rejects a release directory that is a directory symlink pointing outside storage"——`probeDirSymlinkSupport()` 自探测，Windows 无特权 EPERM 时 skip 并注明原因；本机 skip（EPERM），junction 用例已覆盖链接防护，不以 symlink 权限跳过全部链接防护。
- 红证据：协调者复现 JSON 即修复前的红（accepted=true）；修复后同名操作被 400 拒绝（绿）。

### 改进 E（复核轮，测试证明力）：断流测试改为"证明已写入 staging"的有界断开 — 已完成
- 位置：`apps/monitor-server/test/releases.test.ts` TCP 断流测试。
- 原状：发送 1/3 请求体后固定 `setTimeout(250)` 断开——未证明字节已到达 staging 文件，且 socket `error` 事件被无条件吞掉（真实连接故障会假绿）。
- 改为：`write` 回调后**有界等待**（10s 上限、20ms 轮询）staging 目录出现 `.part` 且 `statSync().size > 0` 才断开（`assert.ok(stagedBytes > 0, …)`；`.part` 被回收的瞬时竞态按 0 继续轮询）；socket `error` 仅在 body 前缀已发出后忽略 ECONNRESET/EPIPE（destroy 自身触发），其余一律 `fail(err)`；socket 存入容器，`finally` 无条件 `destroy()`；保留 10s 写入超时 + 30s 测试超时 + `t.after(ctx.close)`。

### 发现 F（R2 轮，高影响，完整性/路径边界）：sibling junction 使下载字节与 DB 完整性头分离 — 已修复
- 位置：`apps/monitor-server/src/artifacts.ts` `resolveArtifactPath`（v2 修复后为 229-256 行区域）。
- 派发者复现（`.orca-worker-specs/20261116-m0-review/evidence/coordinator/T1-R1-review.json` → sibling 节点）：在 artifact 根下创建 `another-release/app.bin`，把 `requested-release` 目录做 junction 指向它 → `accepted: true, readForeignBytes: true`。机制：realpath 包含校验只证明"最终真实路径在根内"——sibling junction 的真实路径确实在根内，校验通过；于是 release A 的下载返回 release B 的字节，而 DB 完整性头（sha256/size）仍描述 A。真实包含校验不足以替代逐段链接拒绝。
- 修复（artifacts.ts R2 轮新增段）：在 realpath 包含校验**之后**逐段 lstat release 目录链（`realRoot` 起，按 releaseId 分段 join，每段 `lstatSync`），任一段 `isSymbolicLink()` → 400 FILE_NOT_ALLOWED `'artifact release directory chain contains a link; refusing to follow'`。语义与写入路径 `assertNoSymlinkInDirChain` 一致：拒绝链上任何链接，无论目标根内/根外。置于 realpath 之后刻意保证根外链接仍走既有 400 `'artifact path resolves outside the artifact directory'`（派发者确认的既有结果不改变）。
- 回归：`releases.test.ts` "download rejects a release directory junction pointing at a sibling release inside storage"——真实导入两个不同内容的 release（c3-app-wanted 0.1.1 / c3-app-sibling 0.1.2，均 201）→ wanted 目录替换为指向 sibling 的 junction → 单元级断言 `resolveArtifactPath` 抛 400 FILE_NOT_ALLOWED → HTTP 级 `GET /device/v1/ota/files/c3-app-wanted/app.bin` 断言 400 FILE_NOT_ALLOWED。junction 无需特权，从不 skip。修复前该场景即派发者复现的 accepted=true（红），修复后拒绝（绿）。

### 改进 G（R2 轮，测试覆盖）：junction 写入拒绝真实执行 — 已完成
- 位置：`apps/monitor-server/test/symlink-guard.test.ts` 新增 2 个测试。
- v2 状况：写入分支覆盖只有 dir-symlink 测试且本机 EPERM skip——v2 报告 §5 "junction 写入防护已由 junction 用例在本机真实覆盖"表述不成立（当时 junction 用例仅在下载路径）。
- 新增（junction 无需特权，从不 skip）：
  1. "junction guard rejects a planted release directory (direct moveStagedFile)"：junction 指向根外临时目录 → 先断言 `lstatSync(junction).isSymbolicLink() === true`（守护前提：junction 在本机确实以 symlink 形态呈现给 lstat，否则链检查不可能触发）→ `moveStagedFile` 断言抛 OtaError INTERNAL（消息匹配 /symlink detected|not a real directory/，两道防线均为写入路径的真实拒绝点）。
  2. "junction guard rejects a planted release directory over HTTP"：release 目录预置 junction → 导入请求 500 INTERNAL /symlink detected/。finally 中 rmSync 只删 junction 本身不删目标，目标临时目录显式回收。

### 改进 H（R2 轮，测试证明力）：断流测试非预期 socket 错误不再被吞 — 已完成
- 位置：`apps/monitor-server/test/releases.test.ts` TCP 断流测试。
- v2 状况：socket `error` 处理器对非预期错误调用 `fail(err)`（reject），但 prefix write 回调 resolve 之后 promise 已 settled——reject 无效，resolve 后到达的真实 socket 错误会被静默吞掉，测试无法据此失败。
- 改为：`unexpectedSocketErrors: Error[]` 记录所有非（prefixOut 后 ECONNRESET/EPIPE）错误；resolve 之前仍立即 `fail(err)`；断流/清理结束（staging 清空断言之后，此时 destroy 触发的 reset 事件早已到达）对记录数组做 `assert.deepEqual`（空数组），错误以 `code: message` 形式进入失败信息。

## 5. 验证命令与结果（任务目标 4，均在仓库根执行）

R3 轮最终四步（历史：第一轮 73/71/0/2 → 复核轮 77/74/0/3 → R2 轮 80/77/0/3；本轮计数为下表，与旧轮不可比——新增 13 项契约对齐回归 + 2 项既有测试适配）：

| 命令 | 退出码 | 结果 |
|---|---|---|
| `npm run typecheck --workspace @revc/monitor-server` | 0 | 通过（R3 切换首轮曾报 5 个类型错误：shared CompatibilityTarget 字面量联合 vs 服务端 string DB 行（activation.ts:267、device-api.ts:120）、`'app.bin'` 字面量数组 vs string `includes`（device-api.ts:174）——以 `ServerTarget` 宽类型 + 显式 `string[]` 注解消除，行为不变） |
| `npm run build --workspace @revc/monitor-server` | 0 | 通过（fix-dts-specifiers: 14 declarations, 12 specifiers rewritten，与历轮一致） |
| `npm run test --workspace @revc/monitor-server` | 0 | **93 tests / 90 pass / 0 fail / 3 skipped**（R2 轮 80 项 + 新增 contract-alignment.test.ts 13 项，全部真实执行；3 skip 与 R2 轮相同，均为 EPERM symlink 类） |
| `npm run test:dist --workspace @revc/monitor-server` | 0 | 通过（声明消费方 type-check + dist/app.js 启动：healthz 200 + multipart import 201） |

- **FSTDEP023 真实情况**：完整测试套件运行期间无 FSTDEP023 输出；独立探针确认旧顶层写法触发、新 LogController 写法不触发（§2.1）。
- **symlink/junction 跳过真实情况**（3 个 skip，全部非静默、带原因原文，全部为既有 'dir' symlink 变体）：
  1. dir-symlink 下载测试 skip 原因：`directory symlink creation requires elevated privileges (EPERM); junction coverage still runs`（junction 版本——外部越界 + R2 sibling 根内——均真实执行通过）。
  2-3. 既有 2 个 symlink-guard 测试 skip 原因：`symlink creation unavailable on this Windows host (code EPERM: operation not permitted, symlink ...); requires SeCreateSymbolicLinkPrivilege (admin or Developer Mode)`（probe 自探测）。R2 起写入分支由 2 个 junction 变体真实覆盖（direct + HTTP，均从不 skip）。
- **R3 修复前红证据**：协调者 88 项特征化测试（`evidence/coordinator/T1-R3.md`）确认修复前 SRV-04（未知布局 201）与 SRV-08（固件 attempt_id 422）；本轮 13 项回归在修复后实现上全绿（未在本轮单独回退实现复跑红——红证据以协调者复现为准）。

## 6. 未验证限制

1. 'dir' 类型 symlink 的运行时分支在本机未执行（无 SeCreateSymbolicLinkPrivilege）；junction 等价防护已在本机真实执行：写入路径（moveStagedFile 逐段 lstat，direct + HTTP，R2 起）、下载路径（根外越界 realpath 拒绝 + R2 根内 sibling 逐段链拒绝）。POSIX symlink 分支仅代码审计确认。
2. 发现 B（断流 fd 竞态）的泄漏现象本机未复现（竞态），修复以流语义推理+确定性等待验证；无法给出修复前的红证据。
3. 全部为软件/合成数据/回环测试；C3 硬件不可用，真实设备下载链路（ESP32 端行为）未验证——SRV-08 固件形状 attempt_id 用合成 `'0123456789abcdef-001'` 模拟 firmware/c3/main/ota_state.c:125 的 `'%.16s-%03u'` 输出，固件真实输出未在本机联测（T2 范围）。
4. dist 冒烟验证的是编译产物可启动+单请求链路，非全端点覆盖（设计如此）。
5. fsync 故障注入（发现 C）通过 `t.mock.method(fs, 'fsyncSync', …)` 模拟 EIO；真实磁盘 EIO 场景（坏块/掉盘）未在本机复现。
6. R3 契约对齐回归覆盖 T4 台账全部 HTTP 语料，但共享契约的完整输入空间（如 SemVer prerelease 排序细节、build metadata 忽略语义）由 `packages/contracts` 自身测试保证，服务端仅钉住分歧点与代表性边界。

## 7. 报告未改问题（低影响/设计现状/裁决保留，不属可复现高影响缺陷）

1. `releases.ts:148` 幂等分支注释 "re-attach the artifact if it is missing (crash heal)" 与实现不符：文件缺失时实际抛 500 ARTIFACT_MISSING（防御性 TOCTOU 检查，常规流程不可达——move 成功则目标必存在）。行为安全，仅注释陈旧；修改行为会扩大范围，未改。
2. `moveStagedFile` 目录 fsync 在 Windows 上不支持（已 catch，best-effort）——崩溃窗口内 rename 持久性弱于 POSIX；属平台限制。
3. `config.ts`/`start.ts` 生产配置要求严格（https/TLS/长 token），`--dev` 模式为合成 token 仅限回环——符合设计，非缺陷。
4. （v2 裁决保留）compatibility key 词法（SRV-15）：服务端持久化与查询使用管道序 `chip|board_id|layout|artifact`（releases.ts:130、activation.ts 自拼），共享 `compatibilityKey` 为冒号序——v2 裁决明确"工具配置、DB 键格式等服务端内部机制与协议校验分离，不能为词法统一破坏已有持久化键"，保持管道序不迁移；DB 无污染（T4 台账确认仅词法差异）。
5. （内部机制保留）`device-api.ts` config_schema 设备查询参数范围仍为 1..1_000_000：manifest 导入端已按共享契约强制 1..65535，故查询端 >65535 的值不可能匹配任何已导入 release（必然 422 CONFIG_SCHEMA_INCOMPATIBLE），行为无分歧；查询参数校验属服务端内部机制（v2 裁决），未强行改为 65535。
6. `esp-image.ts` 二进制校验（magic/chip_id/descriptor version 比对）不在共享契约范围，保持原实现（CHIP_NAME_TO_ID esp32c3=0x0005）——契约只规定 manifest 元数据语义，镜像字节校验属服务端防御。

## 8. R3 轮修改文件散列（git blob hash-object，2026-11-16 工作区状态）

```
9a2e310a3e214c2cebd90c40c1d093b7805e7ac9  apps/monitor-server/src/contracts-api.ts
a55b0b447cd665617a30c01fc3653b1bed962ac5  apps/monitor-server/src/activation.ts
265a49e91e94be769d401cef1078280cd364aae0  apps/monitor-server/src/app.ts
4040fb28a7391819a7bcf6d10e0b068b941aa9a6  apps/monitor-server/src/artifacts.ts
e267af6b27318d07b3d1d1b7f3b937695d8b2828  apps/monitor-server/src/config.ts
7b247494f0ea0ba5d415adc737f77ccdaea74b0b  apps/monitor-server/src/device-api.ts
b989d7c9a15600c6103813e3a37b834df9e7f1cd  apps/monitor-server/src/releases.ts
c828be3ce164fd29fa4514b5ec23b1c5604f05ab  apps/monitor-server/test/contract-alignment.test.ts
322ee0c977fc4b92fc925be6c76ee4d4a95c1c64  apps/monitor-server/test/device.test.ts
23ee9ea34e49f3f78cf27d4128aa021d516869ee  apps/monitor-server/test/releases.test.ts
contracts-impl.ts：已删除（DELETED）
```

## 9. R3 轮给 T4 的接线信息

- **真实接线入口**：设备报告走 `POST /device/v1/ota/reports`（设备 token 认证，`app.ts` 路由 → `device-api.ts` `submitReport` → `contracts-api.ts` `parseReport`（共享 `parseOtaReport`）→ 既有幂等/终态保护不变）。manifest 导入走 `POST /internal/v1/ota/releases`（multipart）→ `releases.ts` → `parseManifest`（共享）。激活走 `POST /internal/v1/ota/activate` → `activation.ts` → `parseActivation`（共享）。
- **tests/m0 建议运行时机**：T1 服务端实现已完成且四步全绿（本报告 §5），T4 可立即运行其台账回归；预期 SRV-01..15 对应的服务端行为已全部按共享契约对齐。T4 若发现新分歧，属新缺陷轮次。
