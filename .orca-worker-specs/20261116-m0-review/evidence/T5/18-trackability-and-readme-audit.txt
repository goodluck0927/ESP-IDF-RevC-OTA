=== T5 step6a: evidence trackability (git check-ignore) ===
utc: 2026-11-16T13:58:54Z
--- git check-ignore on all T5 evidence files (empty output = trackable) ---
check-ignore_rc=1 (1 = none ignored)
--- README current exit-code / task-title lines ---
25:> 根 `package.json` / `package-lock.json` / 根安装命令由 T3 独占维护，其他任务不得执行 `npm install` 或改动依赖清单。
106:| **上传成功** | `publish` 退出 0 | 版本已**存到服务器**。设备尚未收到任何东西。 |
107:| **激活成功** | `activate` 退出 0 | active 指针已移动。设备仍可能还没下载。 |
119:- 任何失败都返回非零退出码（1 = 一般错误，2 = 用法错误，3 = 激活冲突/CAS 失败）。
exit_code: 0
