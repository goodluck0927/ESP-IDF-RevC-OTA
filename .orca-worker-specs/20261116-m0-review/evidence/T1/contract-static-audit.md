# T1-R5 契约静态审计：apps/monitor-server 生产路由 × packages/contracts v2 语义

- 任务：task_d062ed08e648 / dispatch ctx_d6b5108fac1b
- 性质：**只读静态审计**。未修改任何源码/测试/配置；本文是本轮唯一写入文件。
- 审计对象：HEAD 3ef0c56 + 既有未提交改动（R1–R4 已验收状态），`apps/monitor-server/src/**` 与 `packages/contracts/src/**`。
- 方法：逐文件通读 + grep 交叉验证调用链；不启动服务、不跑测试（只读约束）。
- 需求版本：M0-CONTINUE-20261116-v1。日期：2026-11-16。

---

## §1 结论

**四个审计重点全部通过，未发现高/严重级缺陷。** 全部生产输入校验入口经由 contracts-api（shared 契约），ContractError→HTTP 映射对全部 11 个错误码闭合且无消息泄露，未知布局/槽容量/报告幂等/终态保护双层齐全，`@revc/contracts` 无绕过导入。发现 8 个低危/信息级观察项（§6），均不违反 v2 冻结语义，其中 5 个属 v2 裁决明确保留的内部机制范围，3 个为死代码/不可达分支与注释精确性问题，可留给 T5 复核或后续清理轮。

---

## §2 重点①：输入校验入口是否全部经 contracts-api

生产 HTTP 入口与校验路径（行号为当前工作区文件）：

| 入口 | 校验路径 | 经 shared 契约？ |
|---|---|---|
| POST /internal/v1/ota/releases（body=manifest multipart 字段） | `releases.ts:97` `parseManifest(manifestText)` → contracts-api.ts:85 包装 `parseApplicationManifest` | ✓ 文本直达 shared |
| POST /internal/v1/ota/releases/:release_id/activate | `activation.ts:85` `parseActivation(body)` → contracts-api.ts:95 包装 `parseActivationRequest` | ✓ |
| GET /internal/v1/ota/activations/:activation_id | `activation.ts:235` `ACTIVATION_UUID_PATTERN` 查询 guard（=shared activation.ts:16 逐字一致） | ✓ 镜像一致 |
| GET /internal/v1/ota/active | app.ts:222–253 手工 guard（四必填 400 + 三 pattern 400 + artifact_type 422）→ `activation.ts:260` getActiveView | 镜像（内部查询机制，v2 裁决保留，见 §6-5） |
| GET /device/v1/ota/manifest | `device-api.ts:88` assertSemVer（shared parseSemVer）、`device-api.ts:56` requireArtifactType、:109–115 config_schema 范围 guard；`device-api.ts:135` `parseManifest(JSON.parse(release.manifest_json))` 对 DB 存量 **re-validate** | ✓ |
| GET /device/v1/ota/files/:release_id/:filename | `device-api.ts:172` `parseManifest` re-validate（allowed 白名单 + resolveArtifactPath 路径防护） | ✓ |
| POST /device/v1/ota/reports | `device-api.ts:204` `parseReport(body)` → contracts-api.ts:105 包装 `parseOtaReport` | ✓ |
| 设备注册表（devices 文件，启动期） | config.ts:99–142 validateDeviceRegistryEntry（三 pattern 镜像）+ app.ts:67–111 validateLibraryOptions | 镜像（内部机制，v2 裁决保留） |

结论：**3 个协议 body 入口全部直达 shared parse 函数；2 条设备下载/清单路径对 DB 存量 manifest 每次响应重新过 shared 校验；查询参数与注册表属内部机制用镜像 pattern**。无一处协议输入绕过 shared 契约。

## §3 重点②：ContractError→HTTP 映射完整性

contracts-api.ts:63–82 `contractErrorToOtaError` + errors.ts/http.ts 错误处理链：

- shared `ContractErrorCode` 共 11 值（errors.ts）：invalid_input / invalid_json / missing_field / unknown_field / invalid_field / invalid_semver / invalid_uuid / unsupported_artifact_type / unsupported_schema_version / file_too_large / invalid_file_url。
- 特判 2 个：`unsupported_artifact_type` → 422 `UNSUPPORTED_ARTIFACT_TYPE`（device_api 与 manifest 侧 profile_bundle 显式拒绝语义）；`file_too_large` 且 context==='manifest' → 422 `IMAGE_INVALID`。
- 其余 9 个 → context 默认码：manifest→`MANIFEST_INVALID`、activation→`ACTIVATION_INVALID`、report→`REPORT_INVALID`，全部 422，details 携带 `{contract_code, field?}` 不丢失可定位性。
- 非 ContractError 异常 → 422 context 默认码（不外泄内部消息）；http.ts otaErrorHandler 兜底其他异常 → 500 `INTERNAL`，message 固定 'internal server error' 不泄露。

结论：**映射对 11/11 错误码闭合，无未处理码落 500，无内部消息泄露路径。**

## §4 重点③：未知布局 / 槽容量 / 报告幂等 / 终态保护

- **未知布局**：双层拒绝。① shared compatibility.ts:93 `parseCompatibilityTarget` 对不在 `PARTITION_LAYOUTS` 的布局抛 invalid_field（'future-4m-v2' 等在协议入口即 422）；② 服务端 fail-closed 兜底 releases.ts:120–124 `PARTITION_SLOT_BYTES` 无键 → 422 IMAGE_INVALID 'partition layout has no known application slot capacity'。两布局（legacy-c3-4m-v1 0x1f0000 / revc-4m-v1 0x180000）与 shared manifest.ts 常量逐字一致，无混用。
- **槽容量**：shared manifest.ts:187–193 解析期 `size > maxAppImageSize` → file_too_large → 422 IMAGE_INVALID；服务端 releases.ts:102 `staged.size !== file.size` → 422（实测字节与声明不符）、:126 `staged.size > slotBytes` 防御纵深（协议流经 :102 + 解析期检查不可达，纯兜底）。✓
- **报告幂等**：db.ts ota_reports **PK(attempt_id, status)**；appendDeviceReport 事务内 duplicate 查询回放 `received_at_ms`；`SQLITE_CONSTRAINT_UNIQUE|PRIMARYKEY` 竞态分支回读 duplicate（append-only，无 UPDATE，late_progress 只由读时计算）。✓
- **终态保护**：contracts-api.ts:142–146 `TERMINAL_REPORT_STATUSES=['applied','failed','rolled_back']` = db.ts 查询 IN 列表一致；终态报告拒绝覆盖 + 非终态报告在终态后落库标 late_progress（device-api.ts:243/248/297）。append-only 结构使终态保护不依赖 UPDATE 正确性。✓
- **激活幂等/CAS**：activation.ts request_hash（stableStringify 5 字段 sha256）区分重放（200 回放原 result_json）与冲突（409 ACTIVATION_ID_CONFLICT）；CAS 四象限（expected null↔set 与 current 存在性错配均 409，版本不等 409 ACTIVATION_VERSION_CONFLICT）；already_active 保留原 activated_at_ms。✓

## §5 重点④：是否存在绕过共享校验的内部调用

grep 全仓（apps/monitor-server）验证：

- `@revc/contracts` 出现**仅** contracts-api.ts:29（import）+ :32（re-export）；src 其他文件只 import './contracts-api.js'。test/contract-alignment.test.ts:3 为注释引用。
- `contracts-impl` 无引用（R2 建立的包装层已删净）。
- shared `compatibilityKey`（冒号序）服务端零调用：DB 持久化 target 用管道序（releases.ts:136 / activation.ts:107 本地拼接），为 v2 裁决明确保留的既有键格式，读取侧恒经 parseCompatibilityTarget 反解，无协议分歧。

结论：**无绕过导入、无遗留 impl 层、无双键序混用。**

## §6 发现与观察项清单（全部低危/信息级）

| # | 严重级 | 发现 | 证据 | 评估 |
|---|---|---|---|---|
| 1 | 低（不可达分支） | `assertSemVer` 的 422 `SEMVER_INVALID` 分支不可达：唯一调用方 device-api.ts:88 在 optionalSemverQuery 内 catch 后一律重抛 400 `BAD_REQUEST`。查询参数非法 semver 实际得到 400 而非 422。 | contracts-api.ts:127–134、device-api.ts:84–93 | 行为已冻结且测试锁定（400），非缺陷；要么删除 catch 让 422 语义可达，要么给 assertSemVer 注明仅供查询 guard 用。留 T5/后续轮裁决，本轮未改（只读约束）。 |
| 2 | 低（死代码） | `parseTarget`（contracts-api.ts:112）与 `isValidAttemptId`（device-api.ts:316–318）无任何调用方。 | grep 全仓 | 死代码；R3 记录过 isValidAttemptId 保留为内部工具。不违反契约，建议后续清理轮决定去留。 |
| 3 | 低（竞态分支一致性） | appendDeviceReport 的 `SQLITE_CONSTRAINT` 竞态回读分支对终态报告返回的 `terminal_status` 恒为 null（terminalExists 查询 vs 主路径 terminal.status），与主路径同输入可能产生不同响应细节。 | device-api.ts:291–299 vs :243–248 | 仅影响并发同一 attempt_id 竞态窗口的响应字段；幂等本身（200 + received_at_ms 回放）保持。动态并发验证列为 T5 用例（§7-C）。 |
| 4 | 信息（注释精确性） | contracts-api.ts 六个镜像 pattern 中三个与 shared 源词法不完全一致但注释写 "mirrors"：CHIP_PATTERN `{0,15}` vs shared `{0,31}`（SUPPORTED_CHIPS='esp32c3' 白名单使接受集合相同）；BOARD_ID_PATTERN `[a-z0-9._-]{0,63}` vs shared board_id 走 expectLowercaseId `[a-z0-9-]{0,47}`；RELEASE_ID_PATTERN `{0,127}`（总长128）vs shared `{0,126}`+`includes('..')`（总长127）。 | contracts-api.ts:155–175；compatibility.ts:66/91；shared.ts:118–137 | 均为内部 guard/路径纵深（v2 裁决：内部机制与协议校验分离）。**无协议分歧、无路径逃逸**：'..' 危险仅在完整段，'a..b' 非遍历，'..'/'a/..'/'..a' 被 pattern 首字符或分隔符拒绝；协议入口全部先过 shared expectReleaseId/expectLowercaseId。建议注释注明与 shared 的实际差异点，防后人误当同源。 |
| 5 | 信息（有意宽松查询面） | GET /internal/v1/ota/active 与设备注册表用本地镜像 pattern（BOARD 允许点/下划线），shared 协议侧 board_id 不允许。宽松 board_id 的设备可注册，但永远不会有协议可达的 release/activation（manifest 侧拒绝同词法），active 查询兜底 404。 | app.ts:245–253；config.ts:99–142 | v2 裁决明确保留（内部机制分离，不为词法统一破坏既有持久化键）。无泄漏、无状态污染。 |
| 6 | 信息（内部数据不 re-validate） | `getActivationResult`（activation.ts:234+）与激活幂等回放直接 `JSON.parse(result_json)` 返回，不经 parse 函数再验证；设备侧 DB manifest 则每次 re-validate。写入侧已验证 + stableStringify 规范化。 | activation.ts:114–118 / :246；device-api.ts:135/:172 对照 | 前提是 DB 完整性（应用内唯一写方）。若列为防线要求可与 manifest 同样 re-validate；M0 一致性上属可接受，列为 T5 复核点。 |
| 7 | 信息（平行常量维护点） | 终态集合存在两处平行定义：contracts-api.ts:144 `TERMINAL_REPORT_STATUSES` 与 device-api.ts 事务 SQL 硬编码 IN ('applied','failed','rolled_back')，靠测试对齐。 | device-api.ts:235 附近 | 当前逐字一致；shared OTA_REPORT_STATUSES 若扩状态需同步两处+db 查询。建议后续轮让 SQL 引用常量拼接（本轮只读未改）。 |
| 8 | 信息（双重认证冗余） | 两条设备 GET 路由 preHandler requireDeviceAuth 与 handler 内 authenticateDevice 重复执行认证（app.ts:269/:297）。 | app.ts:263–300 | 冗余无害（幂等校验），与冻结行为一致，不建议动。 |

**未发现**：认证绕过、路径边界缺陷（R2/R3 已加固并回归）、发布不可变性破坏、CAS/幂等遗漏、错误码外泄、两布局混用。

## §7 T5 动态复现用例建议

- A. `config_schema` 查询边界：查询值 70000（>65535 且 ≤1e6 guard 内）→ 期望 422 `CONFIG_SCHEMA_INCOMPATIBLE`（fail-closed 方向推理成立，HTTP 层未显式断言过；device.test.ts 现有 422 用例是配置字段校验路径）。
- B. 不可达分支确认：GET /device/v1/ota/manifest?since_version=notasemver → 400 `BAD_REQUEST`（锁定 §6-1 现状，若后续裁决改 422 可对照）。
- C. 并发报告竞态：同 attempt_id 同 status 并发 POST 两次 → 两者 200 且响应 received_at_ms 一致；观察 terminal_status 字段在竞态分支的行为（§6-3）。
- D. 激活结果视图：激活后 GET /internal/v1/ota/activations/:id 与激活响应逐字段相等（幂等回放=查询路径一致性，§6-6 关联）。

## §8 审计限制

- 纯静态：未启动服务、未执行任何测试/构建（只读约束）；HTTP 层行为结论基于代码路径推理 + 既有测试断言（contract-alignment.test.ts 等 R3 产物）对照，未本轮复跑。
- 行号对应当前工作区（HEAD 3ef0c56 + 未提交改动）；后续改动会使行号漂移。
- 固件侧消费（C3 解析契约）不在本轮范围；shared 契约固件侧等价性由 T5 实物验收覆盖。
- 本报告不构成最终集成通过声明；最终验收以 T5 O01–O08 实物为准。
