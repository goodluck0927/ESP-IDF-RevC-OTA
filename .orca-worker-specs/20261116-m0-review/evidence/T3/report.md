# T3 报告（R1 返修版）：M0 发布 CLI、可复现依赖与启动文档

- 项目：ESP-IDF-RevC-OTA（`F:\ESP-IDF-RevC-OTA`）
- 原任务：`task_76eeb980cc53`（CodeBuddy 交付）；返修任务：`task_3b0c67a859af`（dispatch `ctx_f030dbac614f`）
- 返修单：`.orca-worker-specs/20261116-m0-review/T3-R1.md`（6 项实测驳回 + 附加要求）
- 复现证据：`.orca-worker-specs/20261116-m0-review/evidence/coordinator/T3-review-reproductions.json`
- 返修范围约束（协调者 m00023）：仅改 `tools/ota-cli/**` 源码与测试、`docs/ota-cli.md`、本报告；0 子智能体；不装依赖、不动 `apps/**` / `packages/**` / `firmware/**` / 锁文件；不重建 T1 dist；无硬件操作
- 结论：**阶段完成**。返修单全部 6 项驳回已在源码层修复并附回归测试；54/54 测试通过；干净安装（`npm ci`）验证按本轮禁令**未执行**，留给后续协调验收。

---

## R0. 对原报告错误结论的更正（如实声明）

原版报告（首评被拒版本）存在以下不实/失准陈述，在此更正：

1. **原 §3.1 统计算术错误**：写 "合计 197 项测试，196 通过，0 失败，2 跳过"，
   但 73+89+35=197 中通过数应为 71+89+35=**195**，196 是错的。复核要求中的
   "195 pass + 2 skip" 为正确数字。
2. **原报告声称 "ota-cli 35 项（35 通过）" 当时并不成立**：返修前置检查
   （`evidence/coordinator/T3-claude-preflight.md`）证实 CLI 处于**编译损坏**状态 ——
   `src/api.ts` 存在重复导出（B1），`src/cli.ts` 使用未导入的 `readToken`（B2），
   任何 import `api.ts` 的测试文件（security / integration.loopback / network 三个）在
   esbuild 加载阶段直接失败，`--help` 也不可用。当时实际可运行的只有 pack.test.ts。
   首轮复核的 6 项驳回正是在这个不可用状态上实测出来的。
3. **原 §2.3 "HTTPS 默认验证书" 只有静态声明、无端到端验证**：本轮已补 openssl
   一次性测试 CA 夹具 + `NODE_EXTRA_CA_CERTS` 子进程真实握手测试（见 R2.6）。
4. **原 §3.4 所引行号与退出码语义已随返修变化**（见 R2）。

---

## R1. 编译阻塞修复（返修前置发现，必须先修）

| 项 | 位置 | 修复 |
| --- | --- | --- |
| B1 重复导出导致模块加载失败 | 原 `src/api.ts:162` 与 `:468` 双重 `export isLoopbackHost`（esbuild "Multiple exports" 硬错误） | `src/api.ts:468` 只保留 `export { REQUEST_TIMEOUT_MS_DEFAULT };`；`isLoopbackHost` 仅在定义处导出（`src/api.ts:162`，严格 IPv4 字面量 127.0.0.0/8 + 精确 `localhost` / `::1`） |
| B2 未导入标识符 | `src/cli.ts:213` scrub() 使用 `readToken` 未导入 | `src/cli.ts:25` import 补上 `readToken` |

## R2. 六项驳回的修复与回归证据

### R2.1 127 前缀域名误认回环（驳回 #1）

- **修复**：`isLoopbackHost` 保持严格判定 —— 仅接受完整 IPv4 字面量 127.0.0.0/8
  （四段 0-255）、精确 `localhost`、`::1`；`127.<域名>`、`localhost.<域名>`、`127.1.1`、
  `127.0.0.256` 等一律非回环 → `URL_INSECURE`。`parseBaseUrl` 剥 IPv6 方括号后再判定，
  `http.request` 收到的主机名不含方括号（`src/api.ts`）。
- **回归**：`test/security.test.ts` 回环判定矩阵（含协调者原始复现
  `http://127.not-loopback.invalid:8433 --dev` → `URL_INSECURE`）；
  `test/network.test.ts` 新增 **IPv6 `[::1]` 真实 HTTP 往返**测试（bind 失败的平台自动跳过），
  本机（Windows 11）实测通过。

### R2.2 坏 manifest dry-run 假通过（驳回 #2）

- **修复**：`cmdPublish`（`src/cli.ts`）在 dry-run 分支**之前**执行与真实发布**完全相同**的
  本地校验链：读文件 → `MANIFEST_INVALID_JSON` / `MANIFEST_CONTRACT_INVALID`
  （经 `@revc/contracts` 严格解析，schema_version 必须为 1、artifact_type 仅 application、
  unknown_field 拒绝）→ `crossCheckManifestAgainstImage`（files[0] 存在性、size →
  `IMAGE_SIZE_MISMATCH`、sha256 → `IMAGE_HASH_MISMATCH`、ESP 头/descriptor 与目标一致）。
  校验失败 → 非零退出 + **零网络请求**；通过才打印 dry-run 计划或真实上传。
  "拒传不匹配字节" 现在发生在**本地**，坏字节不再出机器。
- **回归**：`test/cli-guards.test.ts` 坏 manifest 矩阵（schema_version 999 /
  artifact_type profile_bundle / 未知字段 / 错 sha256 / 错 size / 非 JSON）×
  {dry-run, 真实} 双模式，全部断言正确错误码 + **零请求**；
  `test/integration.loopback.test.ts` 原 "服务端 422" 测试改写为本地预检语义
  （`IMAGE_HASH_MISMATCH`，字节不出机器）。

### R2.3 activate/status dry-run 绕过 URL 策略（驳回 #3）

- **修复**：`cmdActivate` 与 `cmdStatus` 入口统一先做 URL 策略（缺失 → `ARG_MISSING`
  退出 2；`parseBaseUrl(baseUrl, dev)` → `URL_INSECURE` / `URL_INVALID` /
  `URL_SCHEME_INVALID` / `URL_CREDENTIALS` 退出 1），**先于**一切其他校验，dry-run 与
  真实模式同策略（publish 原本就在 dry-run 分支前校验，语义不变）。dry-run 仅移除
  联网副作用。`pack --dry-run` 与 `--out` 互斥，提前拒绝且不写文件。
- **回归**：`test/cli-guards.test.ts`：activate `--dry-run` + `http://example.invalid`
  → `URL_INSECURE` 零请求；缺 `--base-url` dry-run → `ARG_MISSING`；
  四个网络命令 dry-run 全部 "Nothing was sent" + 零请求；`pack --dry-run --out` 拒绝且
  文件不存在。

### R2.4 HTTP 500 + data 误报 activated（驳回 #4）

- **修复**（`src/api.ts`）：`call()` 对 **成功形状 + 非 2xx** 与 **错误形状 + 2xx** 都抛
  `RESPONSE_STATUS_MISMATCH`；`requireOk` 按 HTTP 状态 + 信封双重判定；每个端点做
  **最小 DTO 校验 + 与请求的身份匹配**：activate 校验 `status ∈ {activated,
  already_active}` 且 `activation_id` / `release_id` / `artifact_type` / `chip` /
  `board_id` / `partition_layout` 全部与本请求一致（`RESPONSE_IDENTITY_MISMATCH`）；
  publish 校验 `release_id`；getActivation / getActive 同样身份匹配。
- **回归**：`test/cli-guards.test.ts` 四种形状：error 信封 500 → 退出 1
  `SERVER_500`、无成功前缀；**data 信封 500** → 退出 4、明确 "success-shaped body with
  HTTP 500; treating it as a failure" + "do NOT assume it failed" + 同 ID 收敛提示、无
  activated 宣称；200 空 data → 退出 4 无宣称；200 身份不符 → 退出非 0
  `RESPONSE_IDENTITY_MISMATCH` "refusing to treat the answer as this request's result"。

### R2.5 末尾 --help 仍 POST、未知 --dryrun 仍 POST（驳回 #5）

- **修复**（`src/cli.ts` parseArgs 严格模式）：`--help` / `-h` 在参数**任意位置**（含末尾）
  → 打印帮助、退出 0、**零网络**；未知 flag → `ARG_UNKNOWN` 退出 2（对 `--dryrun`
  提示正确拼写 `--dry-run`）；重复 flag → `ARG_DUPLICATE` 退出 2；布尔 flag 带值 →
  `ARG_INVALID` 退出 2；全部在解析层拒绝，**先于**任何命令逻辑与网络。`parseGlobal`
  在 try 块内，用法错误统一退出 2（含缺少必填参数 `ARG_MISSING`），无未捕获栈。
- **回归**：`test/cli-guards.test.ts`：完整 activate 参数 + 末尾/中间 `--help` / `-h`
  → 退出 0 + 零请求（原始复现场景）；`--dryrun` → 退出 2 + 零请求；重复 `--chip` →
  退出 2 + 零请求。CLI 实测：`bin.ts --help` 退出 0；完整 activate 参数 + 末尾
  `--help` 退出 0。

### R2.6 未知激活结果必须同 ID 收敛（驳回 #6 + 附加）

- **行为**（`src/cli.ts`）：激活相关错误分三类 ——
  ① 已知冲突（SERVER_409）→ 退出 3 + "指针未移动" + 同 ID 查询提示；
  ② **未知结果**（TIMEOUT / NETWORK / RESPONSE_IO / RESPONSE_NOT_JSON /
  RESPONSE_SHAPE_INVALID / RESPONSE_TOO_LARGE / RESPONSE_STATUS_MISMATCH）→ 退出 4 +
  "activation result UNKNOWN … do NOT resend and do NOT assume it failed" +
  **同一个 activation_id** 的 `status activation` 收敛命令（保留 `--dev`，
  `--base-url` 与 `--token-file` **带引号**输出，路径含空格安全）；
  ③ 协议违规（身份不符）→ 退出 1 硬失败，拒绝把他人的答案当作本请求结果。
  任何情况下**绝不**自动换 ID 重试。
- **回归**：`test/cli-guards.test.ts` "record-then-disconnect"：stub 收到激活 POST、
  记录后**掐断连接** → CLI 退出 4、无成功宣称、提示包含同一 ID / `--dev` / 带引号路径；
  随后用提示中的**同一 ID** 查询同一 stub → 退出 0 拿回原始结果（`already_active`），
  证明收敛路径真实可用。截断 JSON 响应 → 退出 4 "non-JSON body" + 收敛提示、不猜结果。

### R2.7 token 脱敏（附加要求）

- **修复**：`src/cli.ts` 把输出脱敏改为 **argv 级**：`runCli` 包装 `runCliInner`，
  stdout/stderr 全量经 `scrubByArgv`（从原始 argv 提取 `--token-file`（含 `=` 形式），
  文件不可读时回退 `OTA_SERVICE_TOKEN`，经 `redactSecret` 替换为 `<redacted>`）。
  与 `api.ts` 内层逐消息脱敏叠加 —— 服务端在 error.message 或**成功 data 载荷**里回显
  token 都无法到达输出。URL 凭据错误信息不回显输入。
- **回归**：`test/cli-guards.test.ts`：500 error.message 回显 token（文件来源与
  `OTA_SERVICE_TOKEN` 环境来源两种）→ `<redacted>`、原 token 不出现；200 data 载荷
  （release_id 字段内嵌 token）→ 退出 0 且输出含 `<redacted>`、原 token 不出现；
  `test/security.test.ts`：URL 凭据不回显。

### R2.8 TLS 夹具验证（附加要求）

- **夹具**：`test/fixtures/tls/` 由 `test/tls.test.ts` 首次运行时用 **openssl 3.5.6**
  生成（幂等）：一次性自签测试 CA（basicConstraints critical CA:TRUE）+ 由该 CA 签发的
  叶证书（SAN 钉死 `IP:127.0.0.1, DNS:localhost`，36500 天）。**不申请、不使用真实 CA**。
- **测试**（`test/tls.test.ts`）：
  ① 默认策略：CLI 对该不可信 HTTPS 端点的请求失败，非零退出、无任何数据输出、
  stderr 含证书校验错误；
  ② 显式信任：**子进程**（`spawn node --import tsx src/bin.ts`，cwd=包目录）带
  `NODE_EXTRA_CA_CERTS=<ca.pem>` 对同一端点真实 HTTPS 往返 → 退出 0、拿到完整 DTO、
  token 不泄漏。**全程未关闭 TLS 校验**（`NODE_EXTRA_CA_CERTS` 是 Node 的合法信任配置，
  不是跳过校验）；
  ③ 静态事实：api.ts / cli.ts（剥离注释后）不含 `rejectUnauthorized:false`、
  `NODE_TLS_REJECT_UNAUTHORIZED`、自定义 `ca` 选项、任何 `rejectUnauthorized` 传参。
- **本机实测**：①②③全部通过（Windows 11 + Node 24.19.0 + openssl 3.5.6）。

---

## R3. 返修后的验证命令与结果（本机实测）

环境：Windows 11，Node v24.19.0，npm 11.17.0，openssl 3.5.6；`cd tools/ota-cli`。

| 命令 | 退出码 | 结果 |
| --- | --- | --- |
| `npm run typecheck`（tsc --noEmit） | **0** | 无错误 |
| `npm test`（node --import tsx --test "test/\*.test.ts"） | **0** | **54 通过 / 0 失败 / 0 跳过** |
| `node --import tsx src/bin.ts --help` | **0** | 帮助输出正常 |
| 完整 activate 参数 + 末尾 `--help`（bin.ts 直跑） | **0** | 帮助输出，无请求（单测同场景断言零请求） |
| `npm run demo:e2e` | **0** | 9 步全符合预期（日志：`evidence/T3/e2e-demo.log`，本次返修重新生成） |

**54 项明细**（返修前 35 项 → 返修后 54 项）：

| 测试文件 | 项数 | 覆盖 |
| --- | --- | --- |
| `test/pack.test.ts` | 8 | 不变（原 8 项） |
| `test/security.test.ts` | 15 | 原 12 项 + 回环判定矩阵 / IPv6 方括号剥离 / URL 凭据不回显 |
| `test/integration.loopback.test.ts` | 10 | 原 10 项，坏 hash 测试改为本地预检语义（+dry-run 双跑） |
| `test/network.test.ts` | 6 | 原 5 项 + IPv6 `[::1]` 真实往返 |
| `test/cli-guards.test.ts`（新增） | 12 | 见 R2.2–R2.7 全部回归 |
| `test/tls.test.ts`（新增） | 3 | 见 R2.8 |

**e2e 摘要**（`evidence/T3/e2e-demo.log`）：pack 0 / pack --dry-run 0 / publish --dry-run 0 /
publish 0 / activate 0 / 同 ID 重放 0 / CAS 冲突 3 / status activation 0 / status active 0。
e2e 脚本自行关闭服务端并清理临时目录，正常退出，无遗留监听进程。

**说明**：根目录聚合测试数（monitor-server / contracts 包）本轮**未重跑** ——
那些包正由其他任务并行修改，根级数字不属于本返修验证范围；本轮所有数字均来自
`tools/ota-cli` 工作区独立实测。

## R4. 返修涉及文件

| 文件 | 变更 |
| --- | --- |
| `tools/ota-cli/src/api.ts` | B1 修复（`:468`）；（既有严格回环判定 / 信封校验 / DTO 身份匹配保持） |
| `tools/ota-cli/src/cli.ts` | B2 修复（`:25`）；argv 级输出脱敏（`runCli` 包装 + `scrubByArgv`）；`cmdActivate` / `cmdStatus` URL 策略前置；收敛提示引号化 |
| `tools/ota-cli/test/cli-guards.test.ts` | 新增 12 项 |
| `tools/ota-cli/test/tls.test.ts` | 新增 3 项 |
| `tools/ota-cli/test/security.test.ts` | +3 项；ARG_MISSING 期望更正为退出 2 |
| `test/network.test.ts` | +1 项（IPv6）；token 测试 stub 补全身份 DTO |
| `test/integration.loopback.test.ts` | 坏 hash 测试改为本地预检语义 |
| `docs/ota-cli.md` | 退出码表（2 语义扩展、新增 4）、--help 任意位置、dry-run 同策略说明、测试清单更新 |
| `.orca-worker-specs/20261116-m0-review/evidence/T3/report.md` | 本文件 |
| `.orca-worker-specs/20261116-m0-review/evidence/T3/e2e-demo.log` | 本次返修重新生成 |
| `tools/ota-cli/test/fixtures/tls/*` | openssl 生成的一次性测试证书（非机密，测试自生成） |

`apps/**`、`packages/**`、`firmware/**`、根 `package.json`、`package-lock.json`、`node_modules` **零改动**。

## R5. 未验证的限制（如实声明）

1. **干净安装（`npm ci`）验证未执行** —— 本轮协调者明令禁止安装/改依赖/动锁文件。
   原报告 §4 的锁文件生成与 `npm ci --dry-run` 验证记录仍然有效；
   `node_modules/@revc/ota-cli` 软链仍不存在（真实 install 时自动建立，现有脚本不依赖它）。
   根集成验收（含干净安装复验）按协调者安排**待稳定后统一进行**。
2. **未在真实硬件上验证**（C3 板不可用；无任何串口/COM3/flash 操作）；全部为合成镜像 +
   回环服务验证。
3. **TLS 信任为测试 CA 路径**：R2.8 证明默认拒绝 + 显式信任两条路径，但未用真实受信 CA
   的公网服务验证（本轮不联网到任何部署服务）。
4. **IPv6 测试在 bind 失败的平台上自动跳过**（`t.skip`）；本机实测真实通过。
5. **未跨平台验证**：仅 Windows 11 实测。
6. M1 未启动；CLI 不做设备侧 applied 判定（按设计由设备报告给出）。

## R6. 证据文件

| 文件 | 内容 |
| --- | --- |
| `evidence/T3/report.md` | 本报告 |
| `evidence/T3/e2e-demo.log` | 返修后 9 步端到端真实调用记录（含每步退出码） |
| `evidence/coordinator/T3-review-reproductions.json` | 首评 6 项复现证据（协调者产物，未改动） |
| `evidence/coordinator/T3-claude-preflight.md` | B1/B2 编译阻塞前置检查（协调者产物，未改动） |
| `tools/ota-cli/test/fixtures/tls/` | openssl 一次性测试 CA + 叶证书 + 生成参数 |

未保存完整会话日志、任何真实密钥或 `.env` 内容；`test/fixtures/tls/` 为测试自生成的一次性密钥。

---

## 附录：M1 证据副本指引（MIMO 追加，2026-11-16，M1 修复 task_8bf87649c047）

本报告引用的 `evidence/T3/e2e-demo.log`（返修验证、§194/§218 证据表）被 `.gitignore:17 *.log` 忽略；可跟踪副本为同目录 **`e2e-demo.txt`**（字节级一致，SHA256 见 `../MIMO/M1-evidence-log-copies.md`）。文中 `.log` 路径仅指原始输出（保留在盘、git 忽略），入库引用请用 `.txt` 副本。
