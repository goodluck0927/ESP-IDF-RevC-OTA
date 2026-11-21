# 第八轮视觉智能：后端模块契约

本文件是第八轮各并行模块之间的接口约定。**不要修改本文件**，由主线维护。

## 1. 通用约定

- 只使用 Python 标准库；不引入 numpy / cv2 / onnxruntime / ultralytics / PIL。
- 所有模块位于 `apps/monitor-web/`，与 `vision.py` 同目录，可直接 `import vision`。
- 权限口径沿用 `accounts.PERMISSIONS`：摄像头与统计用 `field:manage`，
  模型资产与推理编排用 `system:manage`，事件复核用 `alert:acknowledge`。
- 错误约定：参数错误 `ValueError`（400）、不存在 `LookupError`（404）、
  越权 `PermissionError`（403）。**禁止伪造推理结果**：没有真实检测器时
  必须明确返回「推理未就绪」，不得输出示例检测框。
- 越权访问必须返回 403 而不是 404，并写平台审计。
- 不得把密码、Token、Cookie、MQTT 密码、证书私钥写进任何落盘文件或日志。
- 所有落盘集合的每条记录必须带 `ownerUserId`，否则 `accounts.owns()` 会判定越权。

## 2. 共享状态存储 `VisionStore`

`vision.VisionStore`（`apps/monitor-web/vision.py`）已扩展集合：

| 集合键 | 落盘文件 | 用途 |
| --- | --- | --- |
| `cameras` | vision-cameras.json | 摄像头登记（第七轮，已加第八轮字段） |
| `models` | vision-models.json | 模型资产 |
| `events` | vision-events.json | 视觉事件 |
| `reviews` | vision-reviews.json | 第七轮复核流水 |
| `camera_health` | vision-camera-health.json | 第八轮：摄像头连接健康度 |
| `inference_jobs` | vision-inference-jobs.json | 第八轮：摄像头×模型 推理任务 |
| `event_media` | vision-event-media.json | 第八轮：截图 / 片段 / 缩略图 |
| `review_records` | vision-review-records.json | 第八轮：人工复核记录 |
| `model_versions` | vision-model-versions.json | 第八轮：模型版本与发布状态 |
| `system_events` | vision-system-events.json | 第八轮：系统事件（断线恢复、模型失败、存储不足） |
| `storage_policy` | vision-storage-policy.json | 第八轮：存储与保留策略（单条记录，id=`default`） |

可用方法：`store.data[collection]`、`store.save(collection)`、
`store.visible(collection, scope)`、`store.find(collection, id, scope)`、
`store.audit(scope, action, target, result)`、
`store.resolve_owner(scope, requested)`、`store.find_camera_raw(id)`、
`store.find_model_raw(id)`、`store.public(item)`（`vision.public`）。

摄像头新增字段：`groupId / priority / purpose / responsible / recordingPolicy /
recordingWindow / retentionDays / retryCount / lastRecoverAt / healthState`。

模型新增字段：`rolloutState / canaryPercent / checksum / parentModelId`。

事件新增字段：`confidenceScore / grade / ledStage / riskLevel / reviewState /
dedupKey / eventKey`。

## 3. 模块划分（文件隔离，禁止跨模块改文件）

### 3.1 `vision_runtime.py` — `class VisionRuntime`

负责：摄像头连接诊断与健康度、录像策略、存储统计、推理性能指标、
模型热加载 / 灰度 / 回滚、推理降级与系统事件。

关键方法（全部以 `scope` 为第一个参数，`scope` 为 `accounts.scope_of()` 结果）：

- `health_record(scope, camera_id, sample=None) -> dict`：写/更新 `camera_health`。
  `sample` 可含 `latencyMs / fps / dropRate / status / error / frameAt / recoveryMs`。
  返回：在线状态、协议、延迟、帧率、丢帧率、断线次数、最近帧时间、恢复时间、
  下次重连倒计时、连续失败次数。
- `list_health(scope) -> list`
- `camera_diagnostics(scope) -> list`：每个摄像头一条，含 `healthState`、
  `lastFrameAt`、`nextRetryInMs`、`disconnectCount`、`recoveryMs`、`status`。
- `set_recording_policy(scope, camera_id, payload) -> dict`：写回摄像头
  `recordingPolicy / recordingWindow / retentionDays`，并写系统事件。
- `recording_overview(scope) -> dict`：录像策略统计与占用。
- `storage_stats(scope) -> dict`：总容量、剩余容量、已用、分类占用、
  写入速度、预计可保留天数（按 `event_media` 的 `sizeBytes` 与 `retentionDays` 推算）。
- `record_inference_metrics(scope, job_id, metrics) -> dict`：写 `inference_jobs`
  的性能字段（fps / latencyMs / avgLatencyMs / cpuPercent / gpuPercent /
  memoryMb / errorCount / restartCount）。
- `inference_metrics(scope) -> dict`：聚合面板数据。
- `create_job(scope, payload) -> dict`：`inference_jobs` 记录，
  字段 `cameraId / modelId / inputSize / confidence / nms / intervalMs /
  roi / classSwitches / device / state`。
- `list_jobs(scope) -> list`
- `update_job(scope, job_id, payload) -> dict`
- `hot_load(scope, model_id) -> dict`：热加载模型，写 `model_versions`
  新版本（`version / checksum / rolloutState / loadedAt / status / note`），
  更新模型 `runtimeStatus`。**没有推理运行时时必须返回明确失败原因**，
  不得假装加载成功。
- `list_model_versions(scope) -> list`
- `set_rollout(scope, model_id, rollout_state, percent=None) -> dict`：
  灰度切换，`canaryPercent` 0-100。
- `rollback_model(scope, model_id) -> dict`：回滚到 `parentModelId` 指向的版本，
  没有可回滚版本时抛出 `ValueError`。
- `degrade(scope, reason, camera_id=None) -> dict`：推理降级：
  暂停对应摄像头推理、保留实时视频能力、写 `system_events`。
- `resume(scope, camera_id=None) -> dict`
- `system_events(scope, limit=100) -> list`：系统事件列表。

### 3.2 `vision_confidence.py` — `class VisionConfidence`

负责：可信度评分、LED 状态机、火焰分级、去重去抖、复核队列、
按模型 / 类别 / 摄像头的误报率与漏报率统计。

关键方法：

- `score(context) -> dict`：综合置信度、持续时间、目标面积、区域匹配、
  历史频率、光照条件、相邻帧稳定性，输出 `{'score': 0..1, 'factors': {...}}`。
- `led_stage(previous_stage, detection, elapsed_ms, stable) -> str`：
  LED 状态机 `unknown → suspected_on/suspected_off → confirmed_on/confirmed_off → lost`。
- `flame_grade(context) -> str`：`suspect / sustained / confirmed / recovered / false_alarm`。
- `dedup_key(camera_id, category, region_id, led_state) -> str`
- `should_merge(events, key, window_ms) -> dict | None`：命中返回可合并事件。
- `apply_trust(event, context) -> dict`：给事件补 `confidenceScore / grade /
  ledStage / riskLevel / dedupKey / eventKey`，并返回事件。
- `list_events(scope, filters=None) -> list`：事件查询，`filters` 支持
  `status / category / cameraId / grade / riskLevel / minConfidence / limit`。
- `event_detail(scope, event_id) -> dict`：事件详情，含复核记录与媒体列表。
- `update_status(scope, event_id, status, note='') -> dict`：
  事件状态机更新（`detected → confirmed / recovered / false_positive / missed / ignored`）。
- `review_queue(scope, filters=None) -> list`：待复核事件（含未复核、观察中）。
- `submit_review(scope, event_id, outcome, note='', into_training=False) -> dict`：
  写 `review_records`（`eventId / outcome / reviewer / note / intoTraining /
  modelId / category / cameraId / at`），更新事件 `reviewState` 与 `status`。
  `outcome` ∈ `confirmed / false_positive / missed / ignored / observing`。
- `statistics(scope) -> dict`：按 `modelId`、`category`、`cameraId` 三个维度输出
  `falsePositiveRate / falseNegativeRate / avgConfidence / total / confirmed /
  falsePositive / missed`。
- `training_set(scope) -> list`：被标记为进入训练集的复核记录。

### 3.3 `vision_media.py` — `class VisionMedia`

负责：媒体登记与 SHA-256 校验、短期授权链接、保留策略、存储不足处理顺序。

关键方法：

- `register(scope, payload) -> dict`：写 `event_media`，
  字段 `eventId / kind(snapshot|clip|thumbnail) / path / sizeBytes / sha256 /
  contentType / retentionDays / riskLevel / createdAt / ownerUserId`。
- `sha256_of(path) -> str`：文件 SHA-256；文件不存在时抛 `LookupError`。
- `issue_link(scope, media_id, ttl_seconds=300) -> dict`：返回
  `{'mediaId', 'token', 'expiresAt', 'url'}`；token 为 HMAC 签名，
  绑定 `mediaId + ownerUserId + expiresAt`，TTL 30-3600 秒。
- `verify_token(token) -> dict`：校验签名与有效期，失败抛 `PermissionError`。
- `read_media(scope, media_id, token=None) -> tuple[bytes, str, str]`：
  返回 `(数据, contentType, 文件名)`；无 token 或 token 无效时拒绝。
- `list_media(scope, event_id=None, kind=None) -> list`
- `set_policy(scope, payload) -> dict`：写 `storage_policy` 单条记录
  （`id='default'`）：`snapshotDays / clipDays / recordingDays / lowSpaceThreshold /
  autoCleanup / notifyThreshold`。
- `policy(scope) -> dict`
- `apply_retention(scope, now=None) -> dict`：按保留周期清理过期媒体，
  **高风险事件媒体不自动删除**；返回清理条数与跳过条数。
- `storage_status(scope) -> dict`：容量、分类占用、预计保留天数。
- `handle_low_space(scope) -> dict`：存储不足时的**有序处理**：
  1) 通知管理员（写 `system_events`）；
  2) 清理普通历史片段；
  3) 限制持续录制（把摄像头 `recordingPolicy` 降级并写系统事件）；
  4) 保留事件截图与元数据。
  返回每一步的执行结果。

### 3.4 `field_ops_r8.py` — `class FieldOpsR8`

负责：巡检路线与顺序、时间窗、必检项、跳过原因、扫码签到绑定任务、
现场照片标注、异常一键转告警 / 工单、巡检报告生成。

依赖：`from field_ops import FieldOpsStore` 复用第七轮落盘与二维码签名；
通过 `app.extensions['revc_round7_modules']['field_ops']` 取到第七轮 store 实例。

关键方法：

- `create_route(scope, payload) -> dict`：巡检路线
  `name / regionId / stops[{deviceId|cameraId|qrId|targetId, label, order,
  required, timeWindow{start,end}}]`。
- `list_routes(scope) / update_route(scope, route_id, payload) / delete_route`
- `task_detail(scope, task_id) -> dict`：在第七轮任务基础上补路线顺序、
  必检项、时间窗与签到记录。
- `checkin(scope, payload) -> dict`：扫码签到，`payload` 含 `qrId / taskId /
  itemId / position`；校验二维码签名与账户归属，越权抛 `PermissionError`。
- `skip_item(scope, task_id, item_id, reason) -> dict`：跳过必检项必须给原因。
- `annotate_photo(scope, photo_id, payload) -> dict`：照片标注
  `regions[{x,y,w,h}] / tags[] / severity(low|medium|high) / note / relatedDeviceId`。
- `escalate(scope, task_id, item_id, payload) -> dict`：异常一键转告警或工单，
  载荷携带照片、传感器读数与 AI 事件上下文；返回 `{'kind','id'}`。
- `report(scope, task_id) -> dict`：完成率、异常项、超时项、照片数量、
  负责人、生成时间、数据范围。

## 4. 主线装配

主线负责 `vision_api_r8.py`（第九节 API 清单）、`device_truth.py`
（第五节设备真实状态视图）与 `round8_api.py`（装配入口）。
各模块只需保证上面约定的方法签名与返回结构稳定。
