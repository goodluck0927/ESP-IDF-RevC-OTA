# M0 契约对齐裁决

项目：F:\ESP-IDF-RevC-OTA；Run run_12066fc7cb3b；原派发者/最终检查者：当前 Codex。需求版本 M0-CONTINUE-20261116-v2，在 v1 上追加本裁决，原范围、硬件禁令、0 内部子智能体、禁止再次委派/提交/推送/破坏性重置/权限绕过等约束全部持续有效。

依据：T4 台账、packages/contracts 现有冻结契约和系统设计文档。协调者已独立运行 tests/m0 88/88，重新编译执行真实固件 C 探针，复现超长字段截断、SemVer 回绕及其他分歧。通过数表示缺陷特征化测试满足其断言，不代表系统通过验收。

## 决定

1. 现有 packages/contracts/src 为 manifest、activation、report 与兼容目标的唯一语义来源；本轮不改其公共字段、HTTP路径、两布局、schema版本。服务端改为通过 contracts-api.ts 做共享校验与 OtaError 适配，contracts-impl.ts 不再保有独立校验规则；可保留薄兼容转发以避免旧导入瞬间失效。工具配置、DB键格式等服务端内部机制与协议校验分离，不能为词法统一破坏已有持久化键。
2. attempt_id 使用共享报告契约的非UUID格式，接收固件 boot_id-seq；activation_id 仍为共享契约的小写有效UUID。报告忽略未知可选字段，必需 boot_id/槽字段照共享契约校验；code/detail允许共享契约规定的null/缺省，detail上限1024，不能额外要求failed必须非空code。保留设备身份绑定、报告幂等和终态不能被进度覆盖。
3. 只允许esp32c3及两冻结布局；未知布局一律拒绝且不能跳过容量检查。manifest schema范围1..65535，SemVer数值分量0..2147483647，SHA256为64位小写hex，制品URL必须精确匹配release_id的规范路径；其他字段范围采用现有共享定义。服务端解析错误保持既有HTTP错误信封和语义类别，例如槽过大仍映射422 IMAGE_INVALID，不直接泄露ContractError为500。不要求保留原先误接受/误拒绝输入的错误行为。
4. 固件不得静默截断或溢出后接受。超出缓冲/表示范围必须明确拒绝；合法值需完整保留。修复共同字符串提取点时检查所有调用者对返回值的处理、内嵌NUL/转义以及秘密保护。完整对齐共享允许的长度还涉及ota_state持久记录和报告队列；若扩容改变已有blob布局，先提出有界内存与旧记录兼容方案，不静默丢弃旧attempt/blocklist。其余无依赖修复可先推进。只做fail-closed仍存在的合法长度互操作限制必须列为未解决，不可宣布完全对齐。
5. 新增验收用例以正确契约为断言；保留旧缺陷输出为历史证据，不能长期以缺陷存在为通过条件。最终跨层测试必须指向真实生产入口和新编译C结果，不能仅比较TypeScript镜像与静态旧fixture。

## 归属与同步

- T1 Claude：apps/monitor-server/**，不改其package依赖/脚本；T1-R3完整修复服务端分歧。先确认本v2，再执行；既有T1通过仅限旧版本，修改后重新验收。
- T2 OpenCode：firmware/c3/**、docs/firmware-m0.md及T2证据；原T2-R1继续，T2-R2补充固件契约问题。仍使用原dispatch，不新增并发写入者。
- T3 CodeBuddy：原CLI/根配置/README/模板/文档范围；继续T3-R1，确认v2，不在T1写入期间把中间状态当最终集成版本。
- T4 DeepSeek Harness：原tests/m0、contracts/test、docs/m0-acceptance和T4证据；可立即修正证据、建立正确契约回归，最终集成测试等待T1/T2/T3明确完成版本。
- 当前Codex只改协调记录/验收证据及归档，不抢写业务实现。各接收者先确认v2、范围、依赖，依赖新接口的工作仅在确认后继续。
