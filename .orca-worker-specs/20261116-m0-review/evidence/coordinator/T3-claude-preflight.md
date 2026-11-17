# T3 只读预检报告：tools/ota-cli（CodeBuddy 落盘态）

- 任务：task_bff420c0175c / dispatch ctx_b3a3063a3cdb；执行者 Claude（orca_session_id:e49fe358-f957-4381-87fd-8ee480b71920）；日期 2026-11-16。
- 范围：只读预检 CodeBuddy 已落盘的 `tools/ota-cli/**`；本任务零源码/测试/配置/依赖修改（唯一写入即本报告）。
- 结论先行：**CLI 当前处于编译不过的不可用态**——两个阻塞级缺陷（B1/B2，见 §2）使 `tsc` 报 4 错误、`--help` 与全部 dry-run 入口炸在模块加载、4 个测试文件中 3 个无法加载。六项 T1-R6 驳回中 3 项已修复、2 项修复代码在位但被编译阻断、1 项（驳回 6 activate dry-run URL 校验）未修复。修复仅需 2 处 diff 级改动（§5）。

## §1 命令记录（真实执行，均无网络/令牌）

| 命令（cwd=F:\ESP-IDF-RevC-OTA\tools\ota-cli） | 退出码 | 结果 |
|---|---|---|
| `npm run typecheck` | **2**（npm error code 2） | tsc 4 错误：api.ts(162,17)+(468,10) TS2323 redeclare `isLoopbackHost`、api.ts(468,10) TS2484 export 冲突、cli.ts(213,14) TS2304 `readToken` 未定义 |
| `npm run test` | **1** | **tests 11 / pass 8 / fail 3 / skipped 0**；3 个失败均为文件级加载失败（integration.loopback.test.ts、network.test.ts、security.test.ts），根因同一：esbuild `Transform failed … api.ts:468:9: Multiple exports with the same name "isLoopbackHost"`；幸存的 8 pass 全部来自 pack.test.ts（pack 链路不 import api.ts） |
| `node --import tsx src/bin.ts --help` | **1** | 未打印任何帮助文本，炸在 api.ts:468 TransformError——**help 命令当前不可用**（import 链 bin.ts→cli.ts→api.ts 在打印前失败） |
| build | N/A | tools/ota-cli/package.json scripts 仅有 typecheck/test/demo:e2e，**无 build 脚本**（如实记录） |

## §2 阻塞级缺陷（均为编译阻断，修复即恢复）

- **B1 双导出**：`src/api.ts:162` `export function isLoopbackHost(host: string): boolean`（严格版：仅 `localhost`/`::1`/127.0.0.0/8 严格四段正则，注释明确排除 `127.example` 类域名前缀）与 `src/api.ts:468` `export { isLoopbackHost, REQUEST_TIMEOUT_MS_DEFAULT };` 对同一名字双导出。esbuild 硬失败（tsx 无法加载 api.ts），tsc 报 TS2323/TS2484。牵连面：3 个测试文件加载失败、`--help` 不可用、全部 dry-run 不可达。
- **B2 缺 import**：`src/cli.ts:213` `secret = readToken(buildClientOptions(...))`（scrub 脱敏逻辑）调用 `readToken`，但 `src/cli.ts:27` import 列表 `import { createOtaApiClient, parseBaseUrl, redactSecret, type ActivationBody } from './api.ts'` 未含 `readToken`（api.ts:81 有 `export function readToken`）。tsc TS2304；运行时一旦调用 scrub 即 ReferenceError。

## §3 T1-R6 六项驳回静态核对

| # | 驳回项 | 现状 | 证据 |
|---|---|---|---|
| 1 | help 副作用（任意位置零网络） | 修复意图在位但**实际不可用**：runCli 对 `--help`/`-h`/`help` 短路返回 printHelp（cli.ts runCli 开头，零网络），但 B1 使模块加载即炸，`--help` 实测 exit 1 无输出 | cli.ts runCli 首段；§1 help 实测 |
| 2 | dry-run 发请求 | 五处守卫在位（静态）：pack cli.ts:257（--dry-run 拒绝 --out，不写文件）、publish :361、activate :400、status activation :461、status active :474，文案均含 "Nothing was sent"；**动态验证被 B1 阻断** | cli.ts:257/361/400/461/474 |
| 3 | HTTP 500 误报成功 | **已修复（静态）**：requireOk（api.ts:326-341）对非 ok 信封抛 `CliError(\`SERVER_${statusCode}\`, ...)` → 500 为 SERVER_500 非零退出，成功前缀（如 "published (stored, not activated)"）仅在 requireOk 通过后打印；另有四重交叉校验：非 JSON body 拒绝猜测（:258）、非对象信封（:262）、success-shaped+非2xx 按失败（:305）、error-shaped+2xx 按失败（:311）。**注意**：错误码是动态 `SERVER_<status>`（SERVER_500），非建议中的字面 `SERVER_ERROR`——T5 断言须按 SERVER_500 写 | api.ts:251-317、:326-341；cli.ts cmdPublish 成功前缀位置 |
| 4 | 回环误判（http://10.0.0.5 --dev 也拒） | **修复代码在位但被 B1 阻断**：严格 isLoopbackHost（api.ts:162，127.0.0.0/8 严格四段正则，10.0.0.5 不匹配→false；`127.example` 域名前缀明确排除）；api.ts:137 `http: && !(dev && isLoopbackHost(host))` → 拒绝 | api.ts:137、:150-180 |
| 5 | 坏 manifest dry-run 本地失败 | **已修复（静态）**：publish 共享校验（manifest 读取+contracts 校验+image 校验）在 dry-run 分支之前执行，注释明确 "identical order and identical checks for dry-run and real publish"（cli.ts:305/334 段） | cli.ts:305/:334 段 |
| 6 | activate dry-run URL 校验一致 | **未修复**：parseGlobal（cli.ts:485-511）不校验 base-url（仅存字符串）；cmdActivate dry-run 分支（:400）在 parseBaseUrl 之前直接打印 plan 返回 exit 0，而真实路径经 createOtaApiClient→parseBaseUrl（api.ts:321）校验。坏 base-url 在 dry-run 下 exit 0 打印 plan、真实模式报错——**行为不一致**。publish/status dry-run 同根（打印的 URL 均未先经 parseBaseUrl） | cli.ts:385-405、:485-511；api.ts:320-323 |

## §4 5xx 语义核对结论

静态核对通过：服务端 500（error 信封）→ requireOk 抛 SERVER_500 → 命令层非零退出、stdout 无成功前缀、消息含 HTTP 状态与 err.code/request_id 且经 redactSecret 脱敏。响应体畸形（非 JSON/非信封/形状与状态码矛盾）一律按失败拒绝猜测。**语义达成；仅错误码命名（SERVER_500 vs SERVER_ERROR）与 T5 建议文本不同，需 T5 按实际码断言。动态验证被 B1 阻断，未执行。**

## §5 剩余 diff 级修复清单（CodeBuddy settled 后可接管）

| 序 | 修复 | 位置 | 改动量 |
|---|---|---|---|
| F1 | 删除 468 行重复导出中的 `isLoopbackHost`（保留 `export { REQUEST_TIMEOUT_MS_DEFAULT };`） | src/api.ts:468 | 1 行 |
| F2 | cli.ts:27 import 补 `readToken` | src/cli.ts:27 | 1 词 |
| F3 | 驳回 6：activate/publish/status 的 dry-run 分支前对 base-url 执行与真实路径一致的 parseBaseUrl(baseUrl, dev) 校验（或等效提前校验），消除 dry-run exit 0 与真实模式报错的不一致 | src/cli.ts（3 个 dry-run 分支） | 约 3-6 行 |

F1/F2 是编译恢复的最小改动且零语义变化；F3 是唯一剩余语义缺陷。另需测试侧确认（不改语义）：network/security/integration.loopback 三文件在 F1/F2 落地后应可加载，现有 11 测试计数预期增长。

## §6 可安全接管顺序

1. **F1+F2**（编译恢复，零语义风险）→ 重跑 typecheck/test/help/dry-run，预期 typecheck exit 0、3 个加载失败文件恢复、help exit 0。
2. **动态复验**驳回 1/2/4/5 + §4 5xx（--help 零网络、publish dry-run 坏 manifest 非 0、http://10.0.0.5 --dev 拒绝、500→SERVER_500 非零退出无成功前缀）。
3. **F3**（驳回 6 修复）→ 回归：坏 base-url dry-run 必须与真实模式同样报 ARG/BASE_URL 错且非 0 退出。
4. **T5** 按 §3 表逐项动态断言（错误码按 SERVER_<status> 实际命名）。

## §7 限制

- 全部结论中"静态"者未经运行验证（B1 阻断动态路径）；动态结果仅 §1 四条命令真实执行。
- tools/ota-cli 为 untracked 目录，无 git 基线可与 CodeBuddy 落盘前对比；本报告以当前文件状态为准。
- 未运行 demo:e2e（需网络/回环服务端，超出本预检授权）。
- CodeBuddy task 未 settled——本预检不构成接管授权，接管须待派发者裁决。
