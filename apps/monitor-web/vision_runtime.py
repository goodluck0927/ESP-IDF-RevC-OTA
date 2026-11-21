"""第八轮视觉智能：摄像头链路诊断、录像策略、存储统计与推理服务工程化。

对应契约：docs/r8-vision-contract.md 第 3.1 节 `class VisionRuntime`。

覆盖范围：
- 摄像头连接诊断与健康度（camera_health 集合）；
- 录像策略写回与占用统计（cameras 的第八轮字段 + event_media 汇总）；
- 存储统计（按 event_media 的 sizeBytes 与 retentionDays 推算，容量一律标注估算口径）；
- 推理性能面板（inference_jobs 集合）；
- 模型热加载 / 灰度 / 回滚（model_versions 集合）；
- 推理降级与恢复（system_events 集合）。

设计约束：
- 只使用 Python 标准库，不引入 numpy / cv2 / onnxruntime / ultralytics / PIL；
- 绝不伪造推理结果：本机缺少推理运行时时热加载必须返回明确的中文失败原因，
  模型 runtimeStatus 置为 failed 并写 system_events，绝不谎报 ready；
- 越权抛 PermissionError（403）、不存在抛 LookupError（404）、参数错误抛 ValueError（400）；
- 所有落盘记录都带 ownerUserId：子用户只能看到自己的资源，管理员可见全部；
- 每个动作写审计（store.audit），审计内容不包含任何凭据。

权限口径说明：scope 只携带 userId / admin / role / name，
不含 accounts.PERMISSIONS 级别的权限位，因此「摄像头与统计用 field:manage、
模型资产与推理编排用 system:manage」由接口层（vision_api_r8.py）先行闸门，
本类只负责资源级归属校验。
"""
from uuid import uuid4
import hashlib
import shutil
import threading

import vision
import accounts

# 摄像头链路健康状态（写入 camera_health 与 cameras.healthState）。
HEALTH_STATES = ('unknown', 'online', 'offline', 'degraded')
HEALTH_STATUSES = ('online', 'offline', 'degraded', 'unknown')
# 推理任务状态。
JOB_STATES = ('running', 'paused', 'stopped', 'failed')
# 系统事件级别。
SYSTEM_EVENT_LEVELS = ('info', 'warning', 'error')
# 断线重连退避：5s → 10s → 20s …… 上限 5 分钟。
RETRY_BASE_MS = 5000
RETRY_MAX_MS = 300000
DAY_MS = 86400000


class VisionRuntime:
    """第八轮视觉运行时：链路诊断、录像策略、存储统计与推理服务工程化。"""

    def __init__(self, store):
        if store is None:
            raise ValueError('缺少视觉状态存储，无法初始化视觉运行时')
        self.store = store
        self.lock = getattr(store, 'lock', None) or threading.RLock()

    # ---------- 内部工具 ----------
    @staticmethod
    def _now():
        return vision.now_ms()

    def _audit(self, scope, action, target, result='success'):
        """写审计：只记动作、目标与结果，不写任何凭据。"""
        self.store.audit(scope, action, target, result)

    @staticmethod
    def _optional_number(payload, key, name, minimum, maximum, current):
        """可选数值：未给定时保留原值，给定时做范围校验。"""
        value = payload.get(key)
        if value is None:
            return current
        return vision.number(value, name, minimum, maximum, default=current)

    @staticmethod
    def _optional_integer(payload, key, name, minimum, maximum, current):
        value = payload.get(key)
        if value is None:
            return current
        return vision.integer(value, name, minimum, maximum, default=current)

    def _system_event(self, scope, kind, level, message, owner_user_id='',
                      camera_id='', model_id='', ref='', detail=None):
        """写系统事件：断线恢复、模型失败、存储不足、降级与恢复都走这里。"""
        if level not in SYSTEM_EVENT_LEVELS:
            raise ValueError('系统事件级别无效')
        record = {
            'id': uuid4().hex[:12],
            'ownerUserId': owner_user_id or (scope or {}).get('userId') or '',
            'kind': kind,
            'level': level,
            'message': vision.text(message, 500),
            'cameraId': camera_id,
            'modelId': model_id,
            'ref': ref,
            'detail': detail or {},
            'createdAt': self._now(),
        }
        with self.lock:
            self.store.data['system_events'].append(record)
            self.store.save('system_events')
        return record

    def _runtime_status(self):
        """推理运行时可用性：直接复用 vision 引擎的探测结果，不做任何伪装。"""
        engine = getattr(self.store, 'engine', None)
        if engine is None:
            return {
                'ready': False,
                'reason': '未安装推理运行时 onnxruntime、ultralytics、opencv，无法执行真实推理',
                'runtimes': [],
                'detector': 'none',
                'checkedAt': self._now(),
            }
        return engine.inference_status()

    def _health_row(self, camera_id, scope):
        """取摄像头健康记录：不存在返回 None，越权抛 PermissionError。"""
        raw = next((row for row in self.store.data['camera_health']
                    if row.get('cameraId') == camera_id and not row.get('deletedAt')), None)
        if raw is None:
            return None
        owner = raw.get('ownerUserId')
        if owner and not accounts.owns(scope, owner):
            raise PermissionError('无权查看该摄像头的健康度记录')
        return raw

    @staticmethod
    def _backoff_ms(failures):
        """连续失败次数对应的重连退避时长。"""
        if failures <= 0:
            return 0
        step = min(RETRY_MAX_MS, RETRY_BASE_MS * (2 ** min(failures - 1, 10)))
        return int(step)

    # ---------- 摄像头链路诊断 ----------
    def health_record(self, scope, camera_id, sample=None):
        """写入或更新摄像头连接健康度。

        sample 可含 latencyMs / fps / dropRate / status / error / frameAt / recoveryMs。
        断线时累计断线次数与连续失败次数并给出重连退避；恢复时记录恢复耗时。
        """
        if sample is None:
            sample = {}
        if not isinstance(sample, dict):
            raise ValueError('健康度采样参数格式无效')
        camera = self.store.find('cameras', camera_id, scope)
        now = self._now()
        row = self._health_row(camera['id'], scope)
        previous = (row or {}).get('status') or camera.get('healthState') or 'unknown'
        status = sample.get('status')
        if status is not None:
            status = vision.choice(status, HEALTH_STATUSES, '摄像头链路状态')
        error = vision.text(sample.get('error'), 300)
        if status is None:
            if error:
                status = 'offline'
            elif previous in HEALTH_STATUSES:
                status = previous
            else:
                status = 'unknown'
        latency = self._optional_number(sample, 'latencyMs', '链路延迟', 0, 600000,
                                        (row or {}).get('latencyMs', 0))
        fps = self._optional_number(sample, 'fps', '帧率', 0, 240,
                                    (row or {}).get('fps', 0))
        drop_rate = self._optional_number(sample, 'dropRate', '丢帧率', 0, 100,
                                          (row or {}).get('dropRate', 0))
        recovery_ms = self._optional_integer(sample, 'recoveryMs', '恢复耗时', 0, 600000,
                                              (row or {}).get('recoveryMs', 0))
        last_frame = (row or {}).get('lastFrameAt', 0) or camera.get('lastFrameAt', 0)
        frame_at = self._optional_integer(sample, 'frameAt', '最近帧时间', 0, 9999999999999,
                                           last_frame)
        if frame_at == 0 and status == 'online':
            frame_at = now
        disconnect_count = int((row or {}).get('disconnectCount', 0))
        failures = int((row or {}).get('consecutiveFailures', 0))
        if status == 'offline':
            if previous != 'offline':
                disconnect_count += 1
            failures += 1
        else:
            failures = 0
        if status == 'online' and previous == 'offline':
            recovery_ms = recovery_ms or max(0, now - int((row or {}).get('updatedAt', now)))
        next_retry = self._backoff_ms(failures) if status == 'offline' else 0
        record = {
            'id': (row or {}).get('id') or uuid4().hex[:12],
            'ownerUserId': camera.get('ownerUserId', ''),
            'cameraId': camera['id'],
            'cameraName': camera.get('name', ''),
            'protocol': camera.get('protocol', ''),
            'status': status,
            'healthState': status,
            'latencyMs': latency,
            'fps': fps,
            'dropRate': drop_rate,
            'disconnectCount': disconnect_count,
            'consecutiveFailures': failures,
            'lastFrameAt': frame_at,
            'recoveryMs': recovery_ms,
            'nextRetryInMs': next_retry,
            'error': error,
            'createdAt': (row or {}).get('createdAt', now),
            'updatedAt': now,
        }
        with self.lock:
            if row is None:
                self.store.data['camera_health'].append(record)
            else:
                row.update(record)
            self.store.save('camera_health')
            camera['healthState'] = status if status in HEALTH_STATES else 'unknown'
            camera['retryCount'] = failures
            camera['lastFrameAt'] = frame_at
            if error:
                camera['lastError'] = error
            if status == 'offline':
                camera['status'] = 'offline'
            elif status == 'online':
                camera['status'] = 'online'
                camera['lastRecoverAt'] = now
            self.store.save('cameras')
        if status == 'offline' and previous != 'offline':
            self._system_event(scope, 'camera_disconnected', 'warning',
                               '摄像头 ' + str(camera.get('name', camera['id'])) + ' 链路断开：'
                               + (error or '未提供错误详情'),
                               owner_user_id=camera.get('ownerUserId', ''),
                               camera_id=camera['id'], ref=record['id'],
                               detail={'disconnectCount': disconnect_count,
                                       'nextRetryInMs': next_retry})
        elif status == 'online' and previous == 'offline':
            self._system_event(scope, 'camera_recovered', 'info',
                               '摄像头 ' + str(camera.get('name', camera['id']))
                               + ' 链路已恢复，恢复耗时 ' + str(recovery_ms) + ' 毫秒',
                               owner_user_id=camera.get('ownerUserId', ''),
                               camera_id=camera['id'], ref=record['id'],
                               detail={'recoveryMs': recovery_ms})
        self._audit(scope, 'vision_camera_health', camera['id'])
        return vision.public(record)

    def list_health(self, scope):
        """按账户范围列出摄像头链路健康度记录。"""
        rows = self.store.visible('camera_health', scope)
        rows = sorted(rows, key=lambda item: item.get('updatedAt', 0), reverse=True)
        return [vision.public(item) for item in rows]

    def camera_diagnostics(self, scope):
        """逐摄像头链路诊断：健康状态、最近帧时间、重连倒计时、断线次数与恢复耗时。"""
        cameras = sorted(self.store.visible('cameras', scope),
                         key=lambda item: item.get('createdAt', 0))
        result = []
        for camera in cameras:
            row = self._health_row(camera['id'], scope) or {}
            result.append({
                'cameraId': camera['id'],
                'cameraName': camera.get('name', ''),
                'ownerUserId': camera.get('ownerUserId', ''),
                'protocol': camera.get('protocol', ''),
                'groupId': camera.get('groupId', ''),
                'status': camera.get('status', 'unknown'),
                'healthState': row.get('healthState') or camera.get('healthState', 'unknown'),
                'latencyMs': row.get('latencyMs', 0),
                'fps': row.get('fps', camera.get('fps', 0)),
                'dropRate': row.get('dropRate', 0),
                'lastFrameAt': row.get('lastFrameAt', camera.get('lastFrameAt', 0)),
                'nextRetryInMs': row.get('nextRetryInMs', 0),
                'disconnectCount': row.get('disconnectCount', 0),
                'consecutiveFailures': row.get('consecutiveFailures', 0),
                'recoveryMs': row.get('recoveryMs', 0),
                'error': row.get('error') or camera.get('lastError', ''),
                'updatedAt': row.get('updatedAt', 0),
            })
        return result

    # ---------- 录像策略 ----------
    @staticmethod
    def _legacy_recording(policy):
        """第八轮录像策略到第七轮 recording 字段的映射，保持旧接口可用。"""
        return {'off': 'off', 'event': 'event', 'always': 'always',
                'scheduled': 'always', 'manual': 'event'}.get(policy, 'off')

    @staticmethod
    def _check_window(window):
        """录像时间段：形如 22:00-06:00 的时段做格式校验，其它文本放行。"""
        window = vision.text(window, 64)
        if not window:
            return window
        parts = window.split('-')
        if len(parts) != 2:
            raise ValueError('录像时间段格式无效，应形如 22:00-06:00')
        for part in parts:
            chunk = part.strip().split(':')
            if len(chunk) != 2 or not chunk[0].isdigit() or not chunk[1].isdigit():
                raise ValueError('录像时间段格式无效，应形如 22:00-06:00')
            if not (0 <= int(chunk[0]) <= 23 and 0 <= int(chunk[1]) <= 59):
                raise ValueError('录像时间段超出允许范围')
        return window

    def set_recording_policy(self, scope, camera_id, payload):
        """写回摄像头录像策略、时间段与保留天数，并登记系统事件。"""
        if not isinstance(payload, dict):
            raise ValueError('录像策略参数格式无效')
        camera = self.store.find('cameras', camera_id, scope)
        policy = payload.get('recordingPolicy')
        if policy is None:
            policy = camera.get('recordingPolicy') or 'off'
        policy = vision.choice(policy, vision.RECORDING_POLICIES, '录像策略')
        window = payload.get('recordingWindow')
        if window is None:
            window = camera.get('recordingWindow', '')
        window = self._check_window(window)
        retention = payload.get('retentionDays')
        if retention is None:
            retention = camera.get('retentionDays', 7)
        retention = vision.integer(retention, '保留天数', 1, 365)
        before = {
            'recordingPolicy': camera.get('recordingPolicy', 'off'),
            'recordingWindow': camera.get('recordingWindow', ''),
            'retentionDays': camera.get('retentionDays', 7),
        }
        with self.lock:
            camera['recordingPolicy'] = policy
            camera['recordingWindow'] = window
            camera['retentionDays'] = retention
            camera['recording'] = self._legacy_recording(policy)
            self.store.save('cameras')
        event = self._system_event(
            scope, 'recording_policy_change', 'info',
            '摄像头 ' + str(camera.get('name', camera['id'])) + ' 录像策略由 '
            + str(before['recordingPolicy']) + ' 调整为 ' + policy
            + '，保留 ' + str(retention) + ' 天',
            owner_user_id=camera.get('ownerUserId', ''),
            camera_id=camera['id'],
            detail={'before': before,
                    'after': {'recordingPolicy': policy, 'recordingWindow': window,
                              'retentionDays': retention}})
        self._audit(scope, 'vision_recording_policy', camera['id'])
        result = vision.public(camera)
        result['systemEventId'] = event['id']
        return result

    def recording_overview(self, scope):
        """录像策略统计与占用概览。"""
        cameras = sorted(self.store.visible('cameras', scope),
                         key=lambda item: item.get('createdAt', 0))
        by_policy = {name: 0 for name in vision.RECORDING_POLICIES}
        retentions = []
        rows = []
        for camera in cameras:
            policy = camera.get('recordingPolicy') or 'off'
            by_policy[policy] = by_policy.get(policy, 0) + 1
            days = int(camera.get('retentionDays') or 0)
            if days > 0:
                retentions.append(days)
            rows.append({
                'cameraId': camera['id'],
                'cameraName': camera.get('name', ''),
                'ownerUserId': camera.get('ownerUserId', ''),
                'groupId': camera.get('groupId', ''),
                'purpose': camera.get('purpose', ''),
                'responsible': camera.get('responsible', ''),
                'priority': camera.get('priority', 2),
                'status': camera.get('status', 'unknown'),
                'recordingPolicy': policy,
                'recordingWindow': camera.get('recordingWindow', ''),
                'retentionDays': days,
            })
        storage = self.storage_stats(scope)
        return {
            'total': len(cameras),
            'byPolicy': by_policy,
            'enabled': sum(1 for camera in cameras
                           if (camera.get('recordingPolicy') or 'off') != 'off'),
            'alwaysOn': by_policy.get('always', 0),
            'scheduled': by_policy.get('scheduled', 0),
            'retention': {
                'minDays': min(retentions) if retentions else 0,
                'maxDays': max(retentions) if retentions else 0,
                'avgDays': round(sum(retentions) / len(retentions), 2) if retentions else 0,
                'totalCameraDays': sum(retentions),
            },
            'mediaWriteRateBytesPerDay': storage['writeRateBytesPerDay'],
            'estimateNote': '录像占用为基于事件媒体登记体积的估算值，未接入独立录像存储计量',
            'cameras': rows,
            'generatedAt': self._now(),
        }

    # ---------- 存储统计 ----------
    def _disk_usage(self):
        """本机磁盘容量：标准库 shutil 探测，失败时返回 None（不伪造容量）。"""
        try:
            usage = shutil.disk_usage(str(self.store.directory))
        except (OSError, ValueError):
            return None
        return {
            'totalBytes': int(usage.total),
            'freeBytes': int(usage.free),
            'usedBytes': int(usage.used),
            'source': 'shutil.disk_usage',
        }

    def storage_stats(self, scope):
        """存储统计：容量、分类占用、写入速度与预计可保留天数。

        已用容量按 event_media 的 sizeBytes 真实汇总；磁盘总容量来自本机探测，
        没有真实磁盘容量数据时剩余容量按 0 处理并标注为估算值，绝不伪造精确数字。
        """
        media = self.store.visible('event_media', scope)
        now = self._now()
        by_kind = {}
        total_bytes = 0
        recent_bytes = 0
        for item in media:
            try:
                size = int(item.get('sizeBytes') or 0)
            except (TypeError, ValueError):
                size = 0
            kind = item.get('kind') or 'unknown'
            bucket = by_kind.setdefault(kind, {'count': 0, 'bytes': 0})
            bucket['count'] += 1
            bucket['bytes'] += size
            total_bytes += size
            if int(item.get('createdAt') or 0) >= now - DAY_MS:
                recent_bytes += size
        for bucket in by_kind.values():
            bucket['ratio'] = round(bucket['bytes'] / total_bytes, 4) if total_bytes else 0
        write_per_hour = round(recent_bytes / 24.0, 2)
        write_per_day = recent_bytes
        disk = self._disk_usage()
        remaining = int(disk['freeBytes']) if disk else 0
        # 预计可保留天数：取「媒体保留周期」与「容量可支撑天数」中的更保守者。
        retention_days = []
        for item in media:
            try:
                days = int(item.get('retentionDays') or 0)
            except (TypeError, ValueError):
                days = 0
            if days <= 0:
                continue
            age_days = max(0.0, (now - int(item.get('createdAt') or now)) / DAY_MS)
            retention_days.append(max(0.0, days - age_days))
        media_days = round(min(retentions := retention_days), 2) if retention_days else None
        media_days = round(min(retention_days), 2) if retention_days else None
        capacity_days = None
        if disk and write_per_day > 0:
            capacity_days = round(remaining / write_per_day, 2)
        candidates = [value for value in (media_days, capacity_days) if value is not None]
        estimated_days = min(candidates) if candidates else None
        if estimated_days is None:
            basis = 'unknown'
        elif media_days is not None and (capacity_days is None or media_days <= capacity_days):
            basis = 'media_retention'
        else:
            basis = 'capacity'
        return {
            'mediaCount': len(media),
            'totalBytes': total_bytes,
            'usedBytes': total_bytes,
            'remainingBytes': remaining,
            'byKind': by_kind,
            'writeRateBytesPerHour': write_per_hour,
            'writeRateBytesPerDay': write_per_day,
            'estimatedRetentionDays': estimated_days,
            'estimatedRetentionBasis': basis,
            'estimated': True,
            'estimateNote': ('容量为估算值：已用容量按 event_media 登记的 sizeBytes 汇总，'
                           '剩余容量为本机磁盘可用空间推算，未接入独立存储配额；'
                           '预计保留天数按媒体保留周期与每日写入量推算'),
            'capacity': disk,
            'generatedAt': now,
        }

    # ---------- 推理任务与性能面板 ----------
    @staticmethod
    def _check_roi(value):
        """ROI 校验：{x, y, w, h}，缺省全零。"""
        if value is None:
            return {'x': 0, 'y': 0, 'w': 0, 'h': 0}
        if not isinstance(value, dict):
            raise ValueError('ROI 格式无效')
        return {
            'x': vision.number(value.get('x', 0), 'ROI 横坐标', -100000, 100000, default=0),
            'y': vision.number(value.get('y', 0), 'ROI 纵坐标', -100000, 100000, default=0),
            'w': vision.number(value.get('w', 0), 'ROI 宽度', 0, 100000, default=0),
            'h': vision.number(value.get('h', 0), 'ROI 高度', 0, 100000, default=0),
        }

    @staticmethod
    def _check_class_switches(value):
        """类别开关：接受 {类别: bool} 或类别名列表，统一存成字典。"""
        if value is None:
            return {}
        if isinstance(value, (list, tuple)):
            result = {}
            for item in value:
                if not isinstance(item, str) or not item.strip():
                    raise ValueError('类别开关格式无效')
                result[item.strip()[:40]] = True
            return result
        if not isinstance(value, dict):
            raise ValueError('类别开关格式无效')
        result = {}
        for key, enabled in value.items():
            if not isinstance(key, str) or not key.strip():
                raise ValueError('类别开关格式无效')
            result[key.strip()[:40]] = bool(enabled)
        return result

    def _find_model_for_job(self, scope, model_id):
        """推理任务允许引用管理员发布的共享模型，同时仍校验资源存在与归属。"""
        model = self.store.find_model_raw(model_id)
        if model is None:
            raise LookupError('模型资产不存在')
        if self.store.owns(scope, model.get('ownerUserId')):
            return model
        if model.get('ownerUserId') == 'admin' or model.get('rolloutState') == 'active':
            return model
        raise PermissionError('无权使用该模型')

    def create_job(self, scope, payload):
        """创建摄像头 × 模型的推理任务记录。"""
        if not isinstance(payload, dict):
            raise ValueError('推理任务参数格式无效')
        camera_id = vision.text(payload.get('cameraId'), 96, True)
        model_id = vision.text(payload.get('modelId'), 96, True)
        camera = self.store.find('cameras', camera_id, scope)
        model = self._find_model_for_job(scope, model_id)
        input_size = vision.integer(payload.get('inputSize', model.get('inputSize', 640)),
                                   '输入尺寸', 32, 4096)
        confidence = vision.number(payload.get('confidence',
                                                model.get('confidenceThreshold', 0.5)),
                                   '置信度阈值', 0.01, 1)
        nms = vision.number(payload.get('nms', model.get('nmsThreshold', 0.45)), 'NMS 阈值', 0, 1)
        interval = vision.integer(payload.get('intervalMs', model.get('intervalMs', 1000)),
                                 '推理间隔', 50, 60000)
        device = vision.choice(payload.get('device', model.get('device', 'cpu')),
                              vision.MODEL_DEVICES, '推理设备')
        roi = self._check_roi(payload.get('roi'))
        switches = self._check_class_switches(payload.get('classSwitches'))
        runtime = self._runtime_status()
        state = payload.get('state')
        if state is None:
            state = 'running' if runtime['ready'] else 'stopped'
        state = vision.choice(state, JOB_STATES, '推理任务状态')
        now = self._now()
        job = {
            'id': uuid4().hex[:12],
            'ownerUserId': camera.get('ownerUserId', ''),
            'cameraId': camera['id'],
            'cameraName': camera.get('name', ''),
            'modelId': model['id'],
            'modelName': model.get('name', ''),
            'modelVersion': model.get('version', ''),
            'inputSize': input_size,
            'confidence': confidence,
            'nms': nms,
            'intervalMs': interval,
            'roi': roi,
            'classSwitches': switches,
            'device': device,
            'state': state,
            'note': ('' if runtime['ready']
                     else '推理运行时不可用，任务以停止状态创建：' + str(runtime['reason'])),
            'runtimeReady': bool(runtime['ready']),
            'fps': 0,
            'latencyMs': 0,
            'avgLatencyMs': 0,
            'cpuPercent': 0,
            'gpuPercent': 0,
            'memoryMb': 0,
            'errorCount': 0,
            'restartCount': 0,
            'sampleCount': 0,
            'createdAt': now,
            'updatedAt': now,
        }
        with self.lock:
            self.store.data['inference_jobs'].append(job)
            self.store.save('inference_jobs')
        self._audit(scope, 'vision_inference_job_create', job['id'])
        return vision.public(job)

    def list_jobs(self, scope):
        """按账户范围列出推理任务。"""
        rows = sorted(self.store.visible('inference_jobs', scope),
                      key=lambda item: item.get('createdAt', 0))
        return [vision.public(item) for item in rows]

    def update_job(self, scope, job_id, payload):
        """更新推理任务配置与状态。"""
        if not isinstance(payload, dict):
            raise ValueError('推理任务参数格式无效')
        job = self.store.find('inference_jobs', job_id, scope)
        with self.lock:
            if payload.get('cameraId'):
                camera = self.store.find('cameras',
                                         vision.text(payload.get('cameraId'), 96, True), scope)
                job['cameraId'] = camera['id']
                job['cameraName'] = camera.get('name', '')
                job['ownerUserId'] = camera.get('ownerUserId', job.get('ownerUserId', ''))
            if payload.get('modelId'):
                model = self.store.find('models',
                                        vision.text(payload.get('modelId'), 96, True), scope)
                job['modelId'] = model['id']
                job['modelName'] = model.get('name', '')
                job['modelVersion'] = model.get('version', '')
            if 'inputSize' in payload:
                job['inputSize'] = vision.integer(payload.get('inputSize'), '输入尺寸', 32, 4096)
            if 'confidence' in payload:
                job['confidence'] = vision.number(payload.get('confidence'), '置信度阈值', 0.01, 1)
            if 'nms' in payload:
                job['nms'] = vision.number(payload.get('nms'), 'NMS 阈值', 0, 1)
            if 'intervalMs' in payload:
                job['intervalMs'] = vision.integer(payload.get('intervalMs'), '推理间隔', 50, 60000)
            if 'roi' in payload:
                job['roi'] = self._check_roi(payload.get('roi'))
            if 'classSwitches' in payload:
                job['classSwitches'] = self._check_class_switches(payload.get('classSwitches'))
            if 'device' in payload:
                job['device'] = vision.choice(payload.get('device'), vision.MODEL_DEVICES,
                                              '推理设备')
            if 'state' in payload:
                job['state'] = vision.choice(payload.get('state'), JOB_STATES, '推理任务状态')
            if 'note' in payload:
                job['note'] = vision.text(payload.get('note'), 300)
            job['updatedAt'] = self._now()
            self.store.save('inference_jobs')
        self._audit(scope, 'vision_inference_job_update', job['id'])
        return vision.public(job)

    def record_inference_metrics(self, scope, job_id, metrics):
        """记录推理任务的性能指标并刷新平均延迟。"""
        if not isinstance(metrics, dict):
            raise ValueError('推理指标参数格式无效')
        job = self.store.find('inference_jobs', job_id, scope)
        latency = self._optional_number(metrics, 'latencyMs', '推理延迟', 0, 600000,
                                        job.get('latencyMs', 0))
        fps = self._optional_number(metrics, 'fps', '推理帧率', 0, 1000, job.get('fps', 0))
        cpu = self._optional_number(metrics, 'cpuPercent', 'CPU 占用', 0, 100,
                                    job.get('cpuPercent', 0))
        gpu = self._optional_number(metrics, 'gpuPercent', 'GPU 占用', 0, 100,
                                    job.get('gpuPercent', 0))
        memory = self._optional_number(metrics, 'memoryMb', '内存占用', 0, 1048576,
                                       job.get('memoryMb', 0))
        errors = self._optional_integer(metrics, 'errorCount', '错误次数', 0, 100000000,
                                         job.get('errorCount', 0))
        restarts = self._optional_integer(metrics, 'restartCount', '重启次数', 0, 100000000,
                                           job.get('restartCount', 0))
        if metrics.get('error') and 'errorCount' not in metrics:
            errors += 1
        count = int(job.get('sampleCount', 0)) + 1
        previous_avg = float(job.get('avgLatencyMs', 0) or 0)
        average = round((previous_avg * (count - 1) + float(latency)) / count, 4)
        with self.lock:
            job['latencyMs'] = latency
            job['avgLatencyMs'] = average
            job['fps'] = fps
            job['cpuPercent'] = cpu
            job['gpuPercent'] = gpu
            job['memoryMb'] = memory
            job['errorCount'] = errors
            job['restartCount'] = restarts
            job['sampleCount'] = count
            job['updatedAt'] = self._now()
            self.store.save('inference_jobs')
        self._audit(scope, 'vision_inference_metrics', job['id'])
        return vision.public(job)

    def inference_metrics(self, scope):
        """推理性能面板：聚合帧率、延迟、资源占用与错误统计。"""
        jobs = self.store.visible('inference_jobs', scope)
        models = self.store.visible('models', scope)
        fps_values = [float(job.get('fps') or 0) for job in jobs if job.get('fps')]
        latency_values = [float(job.get('avgLatencyMs') or 0) for job in jobs
                          if job.get('avgLatencyMs')]
        cpu_values = [float(job.get('cpuPercent') or 0) for job in jobs if job.get('cpuPercent')]
        gpu_values = [float(job.get('gpuPercent') or 0) for job in jobs if job.get('gpuPercent')]
        memory_values = [float(job.get('memoryMb') or 0) for job in jobs if job.get('memoryMb')]
        states = {state: 0 for state in JOB_STATES}
        for job in jobs:
            key = job.get('state', 'stopped')
            states[key] = states.get(key, 0) + 1
        return {
            'jobs': {
                'total': len(jobs),
                'running': states.get('running', 0),
                'paused': states.get('paused', 0),
                'stopped': states.get('stopped', 0),
                'failed': states.get('failed', 0),
            },
            'throughput': {
                'avgFps': round(sum(fps_values) / len(fps_values), 4) if fps_values else 0,
                'maxFps': round(max(fps_values), 4) if fps_values else 0,
                'avgLatencyMs': round(sum(latency_values) / len(latency_values), 4)
                if latency_values else 0,
                'avgCpuPercent': round(sum(cpu_values) / len(cpu_values), 4) if cpu_values else 0,
                'avgGpuPercent': round(sum(gpu_values) / len(gpu_values), 4) if gpu_values else 0,
                'avgMemoryMb': round(sum(memory_values) / len(memory_values), 4)
                if memory_values else 0,
            },
            'errors': {
                'errorCount': sum(int(job.get('errorCount') or 0) for job in jobs),
                'restartCount': sum(int(job.get('restartCount') or 0) for job in jobs),
            },
            'models': [{
                'modelId': model.get('id'),
                'name': model.get('name', ''),
                'version': model.get('version', ''),
                'runtimeStatus': model.get('runtimeStatus', 'not_loaded'),
                'rolloutState': model.get('rolloutState', 'active'),
                'canaryPercent': model.get('canaryPercent', 0),
                'lastError': model.get('lastError', ''),
            } for model in sorted(models, key=lambda item: item.get('createdAt', 0))],
            'degradedCameras': [item['cameraId'] for item in self.camera_diagnostics(scope)
                                if item['healthState'] == 'degraded'],
            'runtime': self._runtime_status(),
            'generatedAt': self._now(),
        }

    # ---------- 模型热加载 / 灰度 / 回滚 ----------
    def _model_checksum(self, model):
        """模型权重校验和：真实计算文件 SHA-256，没有权重文件时返回空串。"""
        weights = str(model.get('weightsFile') or '')
        if not weights:
            return ''
        path = self.store.directory / weights
        if not path.is_file():
            return ''
        digest = hashlib.sha256()
        try:
            with path.open('rb') as handle:
                for chunk in iter(lambda: handle.read(1024 * 1024), b''):
                    digest.update(chunk)
        except OSError:
            return ''
        return digest.hexdigest()

    def _load_model(self, model):
        """真实加载模型：只尝试本机确实存在的运行时，失败一律返回明确原因。

        返回 (是否加载成功, 说明)。绝不在没有运行时的情况下谎报成功。
        """
        weights = str(model.get('weightsFile') or '')
        path = self.store.directory / weights if weights else None
        if path is None or not path.is_file():
            return False, '权重文件不存在，无法加载模型'
        suffix = path.suffix.lower()
        try:
            import onnxruntime as ort
        except ImportError:
            ort = None
        if ort is not None:
            try:
                ort.InferenceSession(str(path), providers=['CPUExecutionProvider'])
            except Exception as error:
                return False, '模型加载失败：' + str(error)
            return True, '模型已加载到 onnxruntime'
        if suffix in ('.pt', '.engine', '.torchscript'):
            try:
                from ultralytics import YOLO
            except ImportError:
                return False, '未安装推理运行时 onnxruntime、ultralytics、opencv，无法加载模型'
            try:
                YOLO(str(path))
            except Exception as error:
                return False, '模型加载失败：' + str(error)
            return True, '模型已加载到 ultralytics'
        return False, '未安装推理运行时 onnxruntime、ultralytics、opencv，无法加载模型'

    def _append_version(self, model, status, note, rollout_state=None, checksum=None,
                        loaded_at=None):
        """写一条模型版本记录（model_versions）。"""
        now = loaded_at if loaded_at is not None else self._now()
        build = len([row for row in self.store.data['model_versions']
                     if row.get('modelId') == model.get('id')]) + 1
        record = {
            'id': uuid4().hex[:12],
            'ownerUserId': model.get('ownerUserId', ''),
            'modelId': model.get('id', ''),
            'modelName': model.get('name', ''),
            'version': model.get('version') or '1.0.0',
            'buildNo': build,
            'checksum': checksum if checksum is not None else model.get('checksum', ''),
            'rolloutState': rollout_state or model.get('rolloutState', 'active'),
            'canaryPercent': model.get('canaryPercent', 0),
            'loadedAt': now,
            'status': status,
            'note': vision.text(note, 500),
            'createdAt': now,
        }
        with self.lock:
            self.store.data['model_versions'].append(record)
            self.store.save('model_versions')
        return record

    def hot_load(self, scope, model_id):
        """热加载模型：写一条版本记录并更新模型运行状态。

        本机没有推理运行时时返回明确的中文失败原因，runtimeStatus 置为 failed，
        并写系统事件；绝不伪装成 ready。
        """
        model = self.store.find('models', model_id, scope)
        runtime = self._runtime_status()
        checksum = self._model_checksum(model)
        if runtime['ready']:
            loaded, note = self._load_model(model)
        else:
            loaded, note = False, runtime['reason']
        status = 'loaded' if loaded else 'failed'
        now = self._now()
        with self.lock:
            model['runtimeStatus'] = 'ready' if loaded else 'failed'
            model['lastError'] = '' if loaded else note
            if checksum:
                model['checksum'] = checksum
            self.store.save('models')
        record = self._append_version(model, status, note, loaded_at=now, checksum=checksum)
        event = self._system_event(
            scope, 'model_hot_load', 'info' if loaded else 'error',
            ('模型 ' + str(model.get('name', model['id'])) + ' 热加载成功，版本 '
             + str(record['version'])) if loaded else
            ('模型 ' + str(model.get('name', model['id'])) + ' 热加载失败：' + note),
            owner_user_id=model.get('ownerUserId', ''),
            model_id=model.get('id', ''), ref=record['id'],
            detail={'status': status, 'note': note, 'checksum': checksum})
        self._audit(scope, 'vision_model_hot_load', model['id'],
                    'success' if loaded else 'failed')
        return {
            'modelId': model.get('id', ''),
            'modelName': model.get('name', ''),
            'version': record['version'],
            'buildNo': record['buildNo'],
            'checksum': checksum,
            'rolloutState': record['rolloutState'],
            'canaryPercent': record['canaryPercent'],
            'loadedAt': now,
            'status': status,
            'note': note,
            'ready': loaded,
            'runtimeStatus': model['runtimeStatus'],
            'reason': note,
            'runtime': runtime,
            'systemEventId': event['id'],
            'versionRecord': vision.public(record),
        }

    def list_model_versions(self, scope):
        """按账户范围列出模型版本与发布记录。"""
        rows = sorted(self.store.visible('model_versions', scope),
                      key=lambda item: item.get('loadedAt', 0), reverse=True)
        return [vision.public(item) for item in rows]

    def set_rollout(self, scope, model_id, rollout_state, percent=None):
        """灰度切换：active 全量、canary 按比例、disabled 停用。"""
        model = self.store.find('models', model_id, scope)
        state = vision.choice(rollout_state, vision.MODEL_ROLLOUT_STATES, '模型发布状态')
        if percent is None:
            if state == 'canary':
                raise ValueError('灰度发布需要指定灰度比例（0-100）')
            percent = 0
        percent = vision.integer(percent, '灰度比例', 0, 100)
        if state == 'active':
            percent = 0
        now = self._now()
        before = {'rolloutState': model.get('rolloutState', 'active'),
                  'canaryPercent': model.get('canaryPercent', 0)}
        with self.lock:
            model['rolloutState'] = state
            model['canaryPercent'] = percent
            self.store.save('models')
        note = '发布状态切换为 ' + state + '，灰度比例 ' + str(percent) + '%'
        record = self._append_version(model, 'rollout', note, rollout_state=state,
                                      loaded_at=now)
        event = self._system_event(
            scope, 'model_rollout', 'info',
            '模型 ' + str(model.get('name', model['id'])) + ' ' + note,
            owner_user_id=model.get('ownerUserId', ''),
            model_id=model.get('id', ''), ref=record['id'],
            detail={'before': before,
                    'after': {'rolloutState': state, 'canaryPercent': percent}})
        self._audit(scope, 'vision_model_rollout', model['id'])
        result = vision.public(model)
        result['note'] = note
        result['versionRecord'] = vision.public(record)
        result['systemEventId'] = event['id']
        return result

    def rollback_model(self, scope, model_id):
        """回滚到 parentModelId 指向的版本；没有可回滚版本时抛 ValueError。"""
        model = self.store.find('models', model_id, scope)
        parent_id = str(model.get('parentModelId') or '').strip()
        if not parent_id:
            raise ValueError('该模型没有关联父版本（parentModelId 为空），无法回滚')
        parent = self.store.find_model_raw(parent_id)
        if parent is None or parent.get('deletedAt'):
            raise ValueError('父版本模型不存在（parentModelId=' + parent_id + '），无法回滚')
        released = [row for row in self.store.data['model_versions']
                    if row.get('modelId') == parent_id and not row.get('deletedAt')]
        if not released:
            raise ValueError('父版本 ' + str(parent.get('version', parent_id))
                             + ' 没有发布记录，没有可回滚版本')
        runtime = self._runtime_status()
        if runtime['ready']:
            loaded, note = self._load_model(parent)
        else:
            loaded, note = False, runtime['reason']
        with self.lock:
            model['rolloutState'] = 'disabled'
            model['canaryPercent'] = 0
            parent['rolloutState'] = 'active'
            parent['canaryPercent'] = 0
            parent['runtimeStatus'] = 'ready' if loaded else 'failed'
            parent['lastError'] = '' if loaded else note
            self.store.save('models')
        record = self._append_version(parent, 'rolled_back' if loaded else 'failed',
                                      '由 ' + str(model.get('version', model['id']))
                                      + ' 回滚至父版本 ' + str(parent.get('version', parent_id))
                                      + '：' + note,
                                      rollout_state='active')
        event = self._system_event(
            scope, 'model_rollback', 'info' if loaded else 'warning',
            '模型 ' + str(model.get('name', model['id'])) + ' 已回滚至父版本 '
            + str(parent.get('version', parent_id)) + '：' + note,
            owner_user_id=model.get('ownerUserId', ''),
            model_id=model.get('id', ''), ref=record['id'],
            detail={'parentModelId': parent_id, 'note': note})
        self._audit(scope, 'vision_model_rollback', model['id'],
                    'success' if loaded else 'failed')
        return {
            'modelId': model.get('id', ''),
            'modelName': model.get('name', ''),
            'rolledBackFrom': model.get('version', ''),
            'rolledBackTo': {'modelId': parent_id, 'version': parent.get('version', '')},
            'status': 'rolled_back' if loaded else 'failed',
            'ready': loaded,
            'runtimeStatus': parent['runtimeStatus'],
            'reason': note,
            'note': note,
            'versionRecord': vision.public(record),
            'systemEventId': event['id'],
        }

    # ---------- 推理降级与恢复 ----------
    def _target_jobs(self, scope, camera_id=None):
        """取需要降级 / 恢复的推理任务：指定摄像头时只看该摄像头，否则看范围内全部。"""
        jobs = self.store.visible('inference_jobs', scope)
        if camera_id:
            jobs = [job for job in jobs if job.get('cameraId') == camera_id]
        return jobs

    def degrade(self, scope, reason, camera_id=None):
        """推理降级：暂停对应摄像头的推理任务，保留实时视频能力，并写系统告警事件。"""
        reason = vision.text(reason, 300, True)
        camera = None
        if camera_id:
            camera = self.store.find('cameras', camera_id, scope)
        jobs = self._target_jobs(scope, camera['id'] if camera else None)
        paused = []
        with self.lock:
            for job in jobs:
                if job.get('state') == 'paused':
                    continue
                job['state'] = 'paused'
                job['note'] = '推理降级：' + reason
                job['updatedAt'] = self._now()
                paused.append(job['id'])
            if jobs:
                self.store.save('inference_jobs')
            if camera is not None:
                camera['healthState'] = 'degraded'
                camera['inferenceDegraded'] = True
                camera['degradeReason'] = reason
                self.store.save('cameras')
        event = self._system_event(
            scope, 'inference_degraded', 'warning',
            '推理服务已降级'
            + ('（摄像头 ' + str(camera.get('name', camera['id'])) + '）' if camera else '')
            + '：' + reason + '；暂停推理任务 ' + str(len(paused)) + ' 个，实时视频能力保持可用',
            owner_user_id=(camera or {}).get('ownerUserId', ''),
            camera_id=(camera or {}).get('id', ''),
            detail={'reason': reason, 'pausedJobs': paused,
                    'videoRetained': True,
                    'scope': 'camera' if camera else 'global'})
        self._audit(scope, 'vision_inference_degrade', (camera or {}).get('id', 'all'))
        return {
            'degraded': True,
            'cameraId': (camera or {}).get('id', ''),
            'reason': reason,
            'pausedJobs': paused,
            'pausedCount': len(paused),
            'videoRetained': True,
            'videoNote': '仅暂停 AI 推理，实时视频与基础监控保持可用',
            'systemEventId': event['id'],
            'at': self._now(),
        }

    def resume(self, scope, camera_id=None):
        """恢复推理：把降级期间暂停的任务恢复运行，并写系统事件。"""
        camera = None
        if camera_id:
            camera = self.store.find('cameras', camera_id, scope)
        jobs = self._target_jobs(scope, camera['id'] if camera else None)
        runtime = self._runtime_status()
        target_state = 'running' if runtime['ready'] else 'stopped'
        resumed = []
        with self.lock:
            for job in jobs:
                if job.get('state') != 'paused':
                    continue
                job['state'] = target_state
                job['note'] = ('' if runtime['ready']
                               else '推理运行时不可用，恢复后保持停止状态：'
                               + str(runtime['reason']))
                job['updatedAt'] = self._now()
                resumed.append(job['id'])
            if jobs:
                self.store.save('inference_jobs')
            if camera is not None:
                camera['healthState'] = 'online' if camera.get('status') == 'online' else 'unknown'
                camera['inferenceDegraded'] = False
                camera['degradeReason'] = ''
                self.store.save('cameras')
        event = self._system_event(
            scope, 'inference_resumed', 'info',
            '推理服务已恢复'
            + ('（摄像头 ' + str(camera.get('name', camera['id'])) + '）' if camera else '')
            + '：恢复任务 ' + str(len(resumed)) + ' 个，任务状态置为 ' + target_state
            + ('' if runtime['ready'] else '（' + str(runtime['reason']) + '）'),
            owner_user_id=(camera or {}).get('ownerUserId', ''),
            camera_id=(camera or {}).get('id', ''),
            detail={'resumedJobs': resumed, 'state': target_state,
                    'runtimeReady': bool(runtime['ready'])})
        self._audit(scope, 'vision_inference_resume', (camera or {}).get('id', 'all'))
        return {
            'resumed': True,
            'cameraId': (camera or {}).get('id', ''),
            'resumedJobs': resumed,
            'resumedCount': len(resumed),
            'state': target_state,
            'runtimeReady': bool(runtime['ready']),
            'reason': runtime['reason'],
            'systemEventId': event['id'],
            'at': self._now(),
        }

    def system_events(self, scope, limit=100):
        """系统事件列表：断线恢复、模型失败、存储不足、降级与恢复。"""
        limit = vision.integer(limit, '返回条数', 1, 500, default=100)
        rows = sorted(self.store.visible('system_events', scope),
                      key=lambda item: item.get('createdAt', 0), reverse=True)
        return [vision.public(item) for item in rows[:limit]]
