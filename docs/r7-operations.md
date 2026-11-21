# 第七轮：能耗、温室策略与运维接口

模块：`apps/monitor-web/operations_store.py`、`apps/monitor-web/operations_api.py`。
统一由 `register_round7_apis` 挂载；业务数据存放于控制台状态目录的 `r7/operations/`，与设备档案、规则和既有平台数据分开。写入采用同目录临时文件替换。

## 范围与权限

- 所有新增资源保存 `ownerUserId`，沿用 `accounts.owns`；管理员可见全部，子用户只能访问自己的资源。
- 设备关联资源同时校验运行时 `owner_of(role)`；前端传入的所有者不能绕过设备归属。
- 新设备、传感器未显式分配归属时，默认只有管理员可见。
- 能耗/区域/看板写入需要 `device:update`，策略写入需要 `rule:write`，工单写入需要 `alert:acknowledge`；读取沿用相应读取权限。
- 写操作复用应用统一登录、Origin、CSRF、会话和强制改密闸门。成功写入写入审计日志，不保存任何设备口令。

## 接口

| 领域 | 接口 |
| --- | --- |
| 能耗配置 | `GET/POST /api/r7/energy/profiles`、`PATCH/DELETE /api/r7/energy/profiles/<id>` |
| 用量汇总 | `GET /api/r7/energy/summary?start=<ms>&end=<ms>` |
| 温室策略 | `GET/POST /api/r7/strategies`、`PATCH/DELETE /api/r7/strategies/<id>` |
| 策略生命周期 | `POST .../<id>/publish`、`rollback`、`simulate`、`override`；`GET .../<id>/conflicts` |
| 运维工单 | `GET/POST /api/r7/tickets`、`PATCH/DELETE /api/r7/tickets/<id>` |
| 校准与健康 | `GET/POST /api/r7/calibrations`、`GET /api/r7/health` |
| 空间与看板 | `GET /api/r7/map`、`POST/PATCH /api/r7/regions[/<id>]`、`GET/POST /api/r7/dashboards`、`PATCH /api/r7/dashboards/<id>` |
| 高级分析 | `GET /api/r7/analysis/advanced` |
| 汇总 | `GET /api/r7/overview` |

## 语义边界

- **能耗与用水是估算值**：根据真实命令回报、最新开关状态、额定功率与流量计算；不是电表/水表读数。数据不完整时显示覆盖率和未知时长，未知时段不计为运行。
- 预算提醒不自动关闭关键设备。长时间的历史用量需要后续接入持久化设备状态事件，运行时的短期事件队列不足以还原完整历史。
- 策略具有草稿、发布版本、回滚、冲突检查、冷却配置和人工接管。**草稿模拟不会发送设备命令**；本轮未部署后台自动执行调度器，`automaticExecution=false` 明示这一边界。
- 校准记录保存原始值、参考值、系数、操作人和有效期；当前采集链路不自动改写原始读数，`applied=false`。
- 相关性只使用同时间戳的真实样本；样本不足时不输出相关系数。趋势为短窗口线性外推，不描述成确定性预测或诊断。

## 验证

```powershell
python -m unittest tests.test_r7_operations tests.test_r7_operations_api
```

覆盖真实事件用量、未知时段、跨账户访问、发布/回滚、草稿模拟不执行、策略冲突、工单生命周期、校准系数、相关分析、持久化、登录/CSRF/权限与资源 ID 越权。
