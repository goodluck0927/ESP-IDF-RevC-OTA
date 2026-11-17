# M1 修复：证据日志可跟踪副本清单（.log → .txt）

- **执行时间**：2026-11-16 19:34 (+0800)
- **执行者**：MIMO（task_8bf87649c047 / ctx_7f660b4af565）
- **背景**：MIMO 审计发现 M1——`.gitignore:17` 的 `*.log` 规则使全部证据日志被 git 静默忽略，`git add .orca-worker-specs` 会丢失证据链。本修复在**不改 `.gitignore`**、不改业务源码/测试/依赖/锁的前提下，为每个被忽略的 `.log` 创建**字节级一致的同名 `.txt` 副本**（`cp -p`，`cp -p` 保留 mtime），原件保留不动。
- **规则**：`.log` 原件 = 原始输出（保留，仍被 git 忽略）；同名 `.txt` = 可跟踪副本（git 可入库）。二者 SHA256 一致性见下表，副本哈希与原件逐一核对通过。
- **写入范围**：仅 `.orca-worker-specs/20261116-m0-review/**`。

## 副本清单（18 项，全部匹配）

| 原件（被 .gitignore 忽略） | 可跟踪副本 | 字节数 | SHA256（原件 = 副本） |
|---|---|---|---|
| `evidence/T1/sad-scenarios-run.log` | `evidence/T1/sad-scenarios-run.txt` | 2228 | `c656a5322e5bd52cc5ac72984f82d2a7d3dffd569e1cd3b3f14e834454a5af17` |
| `evidence/T2/firmware_build.log` | `evidence/T2/firmware_build.txt` | 2713 | `486c220165e2145b7abb226bc08fb5c87802ad7a2f203a9ef9309cab38176986` |
| `evidence/T2/host_test_run.log` | `evidence/T2/host_test_run.txt` | 2436 | `579e24ef6ef0ec24faff436528d39502984dbcfb0dbfb4f4e456e1521db182d3` |
| `evidence/T2/partition_legacy.log` | `evidence/T2/partition_legacy.txt` | 9265 | `477ca0c4107d6294b9a6901933ffe030ce6d1bdde46610d1eafd2c46ac3ed744` |
| `evidence/T2/partition_revc.log` | `evidence/T2/partition_revc.txt` | 9203 | `9c431c14432495ab10653f6737ce34075dc096c6e4707deab6314aab9ffe5dc7` |
| `evidence/T3/e2e-demo.log` | `evidence/T3/e2e-demo.txt` | 6597 | `d54f9ca370136ee56139a4a7b1215fe2a31b55e1a9e86b51c075dbb0ef40a5ef` |
| `evidence/T4/e1-contracts-typecheck.log` | `evidence/T4/e1-contracts-typecheck.txt` | 8 | `cc258d839e50d5e0cf220528399d5c29a6bcc5c3a9ee2616a915627e0363d91d` |
| `evidence/T4/e2-contracts-tests.log` | `evidence/T4/e2-contracts-tests.txt` | 6351 | `805e2ee0374d4564855ccc69cbe9232df9eb446168948bf44eb185c1da3f11dd` |
| `evidence/T4/e3-m0-suite.log` | `evidence/T4/e3-m0-suite.txt` | 9195 | `f1d9e7ebe02f53b274230e4d40ba5b1f4a1d6a341d09512c5cdba2ed9a73cd4b` |
| `evidence/T4/e4-server-suite.log` | `evidence/T4/e4-server-suite.txt` | 6853 | `4eaaf5f05a5868e2f2d99bb57bbde8353a60a736a1860da6ab41d686b30bf83c` |
| `evidence/T4/e5-host-suite.log` | `evidence/T4/e5-host-suite.txt` | 1225 | `22b250ae2abf6e2b6ed73629b06096138c516992445e97e14a0a29bd2e6581fd` |
| `evidence/T4/e7-check-vectors.log` | `evidence/T4/e7-check-vectors.txt` | 1005 | `0b985143cabc8640e4fbd37e74eac33609d69e5617b8a46c66f7b72da5df52f9` |
| `evidence/T4/e9-m0-full-r2.log` | `evidence/T4/e9-m0-full-r2.txt` | 74934 | `72599d1de64dc35381dcc97e3c14267d376d81a31ee579e4a8e6c9009eae62e4` |
| `evidence/T4/e10-m0-subset-r2.log` | `evidence/T4/e10-m0-subset-r2.txt` | 4972 | `9e9a5c5becfa62d94f3623fc7d33c4bb78bfecde69c066133648a9b87a65a7ce` |
| `evidence/T4/e11-contracts-typecheck-r2.log` | `evidence/T4/e11-contracts-typecheck-r2.txt` | 0 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| `evidence/T4/e12-contracts-tests-r2.log` | `evidence/T4/e12-contracts-tests-r2.txt` | 6437 | `d5c215e18f59af058941919e59e901717e062a8c20cd181d03d37b97383b8570` |
| `evidence/T4/e13-server-suite-r2.log` | `evidence/T4/e13-server-suite-r2.txt` | 9436 | `29d50b0d464032842936a515c76a4a5e19194dd56ba4d9a0f9770d2fbf769ff7` |
| `evidence/T4/e14-check-vectors-r2.log` | `evidence/T4/e14-check-vectors-r2.txt` | 997 | `e5e224041bc0110cfaba1a13d86cf4df6c21e942b11d423bf6f3c35db2ce8b58` |

## 编码备注（副本与原件编码相同，按需解码）

- `evidence/T2/host_test_run.log/.txt`：**UTF-16LE + CRLF**（T2 R1 期产物；协调者已声明不得作为 R2 证据）。
- `evidence/T2/firmware_build.log/.txt`：UTF-8 with BOM + CRLF。
- 其余：UTF-8（无 BOM）。

## 观察项（不在本修复范围，留档）

1. `evidence/T4/e11-contracts-typecheck-r2.log/.txt` 为 **0 字节**——该"exit 0"结论无日志体支撑，建议 T5 复核 typecheck 的落证方式（如补 `.exit.txt`）。
2. `evidence/coordinator/t1-r1-check-xCb8b7/artifacts/another-release/app.bin` 因 `.gitignore:16 artifacts/`（目录名规则）被忽略——非日志文件（复现 fixture 的二进制产物），本修复不复制；T5 若需入库可用 `git add -f` 或调整复现输出目录名。
3. `docs/m0-acceptance.md`（E1–E7 证据表）与根 `README.md` 在本任务写入范围（`.orca-worker-specs/20261116-m0-review/**`）之外，未更新；其引用的 `.log` 历史路径仍指原始输出，对应可跟踪副本以本清单为准。
4. T2-R2 settled 后新产生的 R2 日志若仍用 `.log` 扩展名，将同样被忽略——T5 落证时应重复本副本流程（或经授权修改 `.gitignore`，本次按约束未动）。

## 验证（2026-11-16 19:35）

- `git check-ignore`（对 `evidence/` 下全部 `.txt`，含 18 个副本）：**无输出**——无任何 `.txt` 被忽略（批量 `xargs` 聚合退出码 123，源于 `git check-ignore` 对"无忽略"返回 1）。
- `git status --porcelain --ignored`：`.txt` 副本随 `?? .orca-worker-specs/20261116-m0-review/` 可入库；18 个 `.log` 原件仍为 `!!`（ignored，符合"原件保留"设计）。
- SHA256 逐一比对：18/18 原件 = 副本。
