"""Tenth-round operational health, capacity and request observability."""
from collections import deque
from pathlib import Path
import math
import shutil
import threading
import time


METRICS = ('temperature', 'humidity', 'illuminance', 'co2', 'soil')
ACTIVE_ALERT_STATUSES = ('new', 'acknowledged', 'processing')
RESOLVED_ALERT_STATUSES = ('resolved', 'ignored')
METRIC_FIELDS = {
    'precision': (0, 1), 'recall': (0, 1), 'mAP': (0, 1),
    'falsePositiveRate': (0, 1), 'falseNegativeRate': (0, 1),
    'latencyMs': (0, None), 'memoryMb': (0, None),
}


def now_ms():
    return int(time.time() * 1000)


def ratio(numerator, denominator):
    if not denominator:
        return None
    return round(numerator / denominator, 4)


def percentile(values, quantile):
    if not values:
        return None
    ordered = sorted(float(value) for value in values)
    position = (len(ordered) - 1) * quantile
    lower = math.floor(position)
    upper = math.ceil(position)
    return round(ordered[lower] + (ordered[upper] - ordered[lower]) * (position - lower), 2)


def validate_metrics(value):
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError('模型指标必须是对象')
    result = {}
    for key, bounds in METRIC_FIELDS.items():
        item = value.get(key)
        if item is None:
            result[key] = None
            continue
        if isinstance(item, bool) or not isinstance(item, (int, float)) or not math.isfinite(item):
            raise ValueError('模型指标必须是有限数字或 null')
        if item < bounds[0] or (bounds[1] is not None and item > bounds[1]):
            raise ValueError('模型指标超出允许范围')
        result[key] = item
    return result


class ObservabilityStore:
    """Bounded in-process request metrics plus truthful local health probes."""

    def __init__(self, directory, runtime, platform, app=None):
        self.directory = Path(directory)
        self.runtime = runtime
        self.platform = platform
        self.app = app
        self.lock = threading.RLock()
        self.requests = deque(maxlen=2000)
        self.started_at = now_ms()
        self.process_start = time.monotonic()

    def record_request(self, path, method, status, elapsed_ms):
        with self.lock:
            self.requests.append({
                'at': now_ms(), 'path': str(path or '')[:180],
                'method': str(method or 'GET')[:10], 'status': int(status),
                'elapsedMs': round(max(0, float(elapsed_ms)), 2),
            })

    def snapshot(self):
        try:
            return self.runtime.snapshot() or {}
        except Exception:
            return {'devices': [], 'sensors': [], 'sensorLink': False, 'unavailable': True}

    def alerts(self):
        try:
            return (self.platform.alerts_payload() or {}).get('items') or []
        except Exception:
            return []

    def vision(self):
        if not self.app:
            return {}
        return self.app.extensions.get('revc_vision_r8') or {}

    def device_health(self, snapshot):
        devices = snapshot.get('devices') or []
        online = sum(1 for item in devices if item.get('fresh') or item.get('connected'))
        return {'total': len(devices), 'online': online, 'rate': ratio(online, len(devices))}

    def data_health(self, snapshot):
        sensors = snapshot.get('sensors') or []
        complete = 0
        for sensor in sensors:
            readings = sensor.get('readings') or {}
            if (sensor.get('fresh') or snapshot.get('sensorLink')) and readings \
                    and all(value is not None for value in readings.values()):
                complete += 1
        return {'total': len(sensors), 'complete': complete,
                'rate': ratio(complete, len(sensors)), 'linked': bool(snapshot.get('sensorLink')),
                'note': '完整率仅统计链路正常且读数无空值的当前采集端点，不代表全天历史完整率。'}

    def alert_health(self, alerts):
        active = [item for item in alerts if item.get('status') in ACTIVE_ALERT_STATUSES]
        handled = [item for item in alerts if item.get('status') in RESOLVED_ALERT_STATUSES]
        return {'active': len(active), 'handled': len(handled),
                'rate': ratio(len(handled), len(alerts))}

    def vision_health(self):
        state = self.vision()
        helper = state.get('runtime')
        if helper is None:
            return {'total': 0, 'online': 0, 'rate': None, 'inference': None,
                    'status': 'unavailable', 'reason': '视觉运行时未注册'}
        try:
            cameras = helper.camera_diagnostics({'admin': True, 'userId': 'admin'})
        except Exception:
            return {'total': 0, 'online': 0, 'rate': None, 'inference': None,
                    'status': 'unknown', 'reason': '视觉诊断暂不可用'}
        online = sum(1 for item in cameras if item.get('status') == 'online')
        try:
            metrics = helper.inference_metrics({'admin': True, 'userId': 'admin'})
        except Exception:
            metrics = {}
        jobs = metrics.get('jobs') or {}
        running = int(jobs.get('running') or 0)
        failed = int(jobs.get('failed') or 0)
        runtime = metrics.get('runtime') or {}
        if runtime.get('ready') is False:
            inference = None
            reason = runtime.get('reason') or '推理运行时未就绪'
        elif jobs.get('total'):
            inference = ratio(running, int(jobs['total']))
            reason = ''
        else:
            inference = None
            reason = '尚未配置推理任务'
        return {'total': len(cameras), 'online': online, 'rate': ratio(online, len(cameras)),
                'inference': inference, 'inferenceReason': reason,
                'status': 'online' if cameras and online == len(cameras) else 'degraded',
                'jobs': jobs, 'failedJobs': failed, 'metrics': metrics}

    def storage_health(self):
        self.directory.mkdir(parents=True, exist_ok=True)
        root = self.directory.resolve()
        try:
            usage = shutil.disk_usage(root)
            used = usage.total - usage.free
            rate = ratio(used, usage.total)
            status = 'critical' if rate is not None and rate >= .9 else 'warning' if rate is not None and rate >= .8 else 'ok'
            return {'totalBytes': usage.total, 'usedBytes': used, 'freeBytes': usage.free,
                    'usedRate': rate, 'status': status, 'scope': '本机状态目录所在磁盘'}
        except OSError as error:
            return {'totalBytes': None, 'usedBytes': None, 'freeBytes': None,
                    'usedRate': None, 'status': 'unknown', 'reason': str(error)}

    def health(self):
        snapshot = self.snapshot()
        alerts = self.alerts()
        vision = self.vision_health()
        dimensions = {
            'service': {'status': 'online', 'value': 1,
                        'note': '当前请求由控制台服务响应；不代表外部可用率统计'},
            'devices': self.device_health(snapshot),
            'data': self.data_health(snapshot),
            'inference': {'rate': vision.get('inference'), 'reason': vision.get('inferenceReason', ''),
                          'jobs': vision.get('jobs', {})},
            'alerts': self.alert_health(alerts),
            'storage': self.storage_health(),
        }
        keys = {'devices': 'rate', 'data': 'rate', 'inference': 'rate', 'alerts': 'rate', 'storage': 'usedRate'}
        scores = []
        for name, key in keys.items():
            value = dimensions[name].get(key)
            score = round(value * 100, 1) if value is not None else None
            if name == 'storage' and score is not None:
                score = round((1 - value) * 100, 1)
            dimensions[name]['score'] = score
            if score is not None:
                scores.append(score)
        return {'score': round(sum(scores) / len(scores), 1) if scores else None,
                'scoreNote': '仅平均有真实样本的维度；无设备、无推理任务等缺失维度不按满分计算。',
                'dimensions': dimensions, 'version': getattr(self.app, 'config', {}).get('REVC_VERSION', ''),
                'generatedAt': now_ms(), 'processUptimeSeconds': round(time.monotonic() - self.process_start, 1)}

    def request_metrics(self):
        with self.lock:
            rows = list(self.requests)
        durations = [row['elapsedMs'] for row in rows]
        errors = sum(1 for row in rows if row['status'] >= 500)
        timeouts = sum(1 for row in rows if row['status'] == 504)
        elapsed_minutes = max((now_ms() - self.started_at) / 60000, 1 / 60000)
        return {'sampleCount': len(rows), 'qps': round(len(rows) / elapsed_minutes / 60, 4),
                'latencyMs': {'p50': percentile(durations, .5), 'p95': percentile(durations, .95),
                              'p99': percentile(durations, .99)},
                'errorRate': ratio(errors, len(rows)), 'timeoutRate': ratio(timeouts, len(rows)),
                'retryRate': None, 'retryNote': '服务端当前未标记重试请求，未将重试率伪报为 0。',
                'windowStartedAt': self.started_at}

    def business_metrics(self, snapshot):
        events = snapshot.get('events') or []
        successful = [item for item in events if item.get('ok') is True]
        durations = [item.get('elapsed') for item in successful if isinstance(item.get('elapsed'), (int, float))]
        scene_runs = list(getattr(self.platform, 'scene_runs', []) or [])
        return {'control': {'total': len(events), 'successRate': ratio(len(successful), len(events)),
                            'ackLatencyMs': {'p50': percentile(durations, .5), 'p95': percentile(durations, .95)}},
                'rules': {'triggerCount': len(snapshot.get('ruleEvents') or []),
                          'sceneRunCount': len(scene_runs)},
                'fieldwork': {'completionRate': None, 'ticketResolutionMs': None,
                              'note': '未读取到统一口径的现场作业统计时不生成估算值。'}}

    def overview(self):
        snapshot = self.snapshot()
        vision = self.vision_health()
        store = (self.vision().get('store'))
        jobs = list(getattr(store, 'data', {}).get('inference_jobs', []) or []) if store else []
        events = list(getattr(store, 'data', {}).get('events', []) or []) if store else []
        capacity = {
            'devices': len(snapshot.get('devices') or []), 'sensors': len(snapshot.get('sensors') or []),
            'cameras': vision.get('total', 0), 'concurrentStreams': sum(1 for job in jobs if job.get('state') == 'running'),
            'visionEvents': len(events), 'inferenceJobs': len(jobs),
            'apiCalls': len(self.requests), 'storage': self.storage_health(),
            'hostResources': {'cpuPercent': None, 'gpuPercent': None, 'memoryPercent': None,
                              'note': '未接入受控主机指标代理，CPU/GPU/内存显示未知。'},
        }
        return {'health': self.health(), 'capacity': capacity, 'vision': vision,
                'requests': self.request_metrics(), 'business': self.business_metrics(snapshot),
                'version': getattr(self.app, 'config', {}).get('REVC_VERSION', ''),
                'generatedAt': now_ms()}

    def security_checks(self):
        checks = []
        admin_2fa = False
        try:
            admin_2fa = bool(self.platform.admin_two_factor().get('enabled'))
        except Exception:
            pass
        checks.append({'id': 'admin-two-factor', 'name': '管理员双因素认证',
                       'status': 'ok' if admin_2fa else 'warning',
                       'advice': '已启用。' if admin_2fa else '请在我的账户中启用动态验证码；未启用时不阻止既有会话。'})
        for user in getattr(self.platform, 'users', []) or []:
            if user.get('active', True) and user.get('role') == 'admin' and not user.get('twoFactorEnabled'):
                checks.append({'id': 'user-two-factor-' + str(user.get('id')), 'name': '管理员账户 ' + str(user.get('name')),
                               'status': 'warning', 'advice': '请为该管理员启用双因素认证。'})
        checks.append({'id': 'dependencies', 'name': '依赖漏洞扫描',
                       'status': 'unknown', 'advice': '请运行受控 pip-audit/npm audit；本面板未执行联网漏洞库扫描。'})
        checks.append({'id': 'certificate', 'name': 'HTTPS 证书有效期',
                       'status': 'unknown', 'advice': '请在网关或部署验收中检查证书链和到期时间，不用页面在线推断证书可信。'})
        checks.append({'id': 'permission-drift', 'name': '权限漂移与长期高权限凭据',
                       'status': 'unknown', 'advice': '请定期审计角色、Token 最近使用时间与吊销状态；当前未接入完整 Token 清单。'})
        return {'items': checks, 'generatedAt': now_ms(),
                'note': '安全巡检只展示已执行或可判定的检查；未知不等于通过。'}

    def lifecycle_policy(self):
        return {'items': [
            {'kind': 'realtime', 'retention': '运行期短周期', 'action': '仅保留最近窗口'},
            {'kind': 'aggregates', 'retention': '长期', 'action': '按既有报表策略'},
            {'kind': 'eventMetadata', 'retention': '长期', 'action': '不自动清理'},
            {'kind': 'screenshots', 'retention': '按事件等级', 'action': '沿用视觉媒体策略'},
            {'kind': 'clips', 'retention': '按事件等级', 'action': '沿用视觉媒体策略'},
            {'kind': 'continuousVideo', 'retention': '短周期或覆盖', 'action': '沿用摄像头录像策略'},
            {'kind': 'audit', 'retention': '按合规要求', 'action': '不提供自动删除'},
        ], 'automaticCleanup': False,
           'note': '本版本只提供生命周期策略清单与预览扩展点，未新增自动删除任务。'}
