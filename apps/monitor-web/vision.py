"""第七/八轮视觉智能：摄像头登记、模型资产、视觉事件与推理流水线。

设计约束：
- 只使用 Python 标准库，不引入 numpy / cv2 / onnxruntime / ultralytics / PIL 等第三方依赖；
- 推理运行时（onnxruntime、ultralytics、opencv）全部缺失时引擎优雅降级，
  只报告 inference.ready = False 与明确的中文原因，绝不输出任何伪造检测框或示例事件；
- 视觉事件区分 source='inference'（真实推理链路）与 'manual'（人工/外部导入），
  只有「摄像头在线 + 已注册模型 + 推理运行时可用」三者同时成立时才允许生成 inference 事件。

落盘文件（位于传入的 directory 下，原子写入）：
    vision-cameras.json   摄像头登记
    vision-models.json    模型资产元数据
    vision-events.json    视觉事件
    vision-reviews.json   事件复核记录
    weights/              上传的模型权重文件
"""
from copy import deepcopy
from pathlib import Path
import importlib.util
import json
import math
import re
import threading
import time
from urllib.parse import urlsplit
from uuid import uuid4

import accounts

ID_RE = re.compile(r'[A-Za-z0-9_-]{1,96}')

CAMERA_PROTOCOLS = ('rtsp', 'onvif', 'usb', 'lan')
TIME_SYNC_MODES = ('ntp', 'device', 'none')
RECORDING_MODES = ('off', 'event', 'always')
# 第八轮录像策略：在第七轮 off/event/always 基础上增加定时与手动。
RECORDING_POLICIES = ('off', 'event', 'always', 'scheduled', 'manual')
CAMERA_STATUSES = ('unknown', 'online', 'offline', 'unconfigured')
EVENT_CATEGORIES = ('led', 'flame', 'person', 'smoke', 'device', 'zone')
EVENT_STATUSES = ('detected', 'changed', 'sustained', 'recovered',
                  'confirmed', 'false_positive', 'false_negative')
REVIEW_DECISIONS = ('confirmed', 'false_positive', 'false_negative', 'missed', 'ignored', 'observing')
MODEL_DEVICES = ('cpu', 'gpu', 'edge')
MODEL_ROLLOUT_STATES = ('active', 'canary', 'disabled')
LED_STATES = ('unknown', 'suspected_on', 'suspected_off', 'confirmed_on',
               'confirmed_off', 'lost')
FLAME_GRADES = ('suspect', 'sustained', 'confirmed', 'recovered', 'false_alarm')
RUNTIME_STATES = ('not_loaded', 'ready', 'failed')
EVENT_SOURCES = ('inference', 'manual')

# 第八轮：在第七轮四个集合之上补齐数据模型，旧文件缺失时按空集合载入。
COLLECTIONS = {
    'cameras': 'vision-cameras.json',
    'models': 'vision-models.json',
    'events': 'vision-events.json',
    'reviews': 'vision-reviews.json',
    'camera_health': 'vision-camera-health.json',
    'inference_jobs': 'vision-inference-jobs.json',
    'event_media': 'vision-event-media.json',
    'review_records': 'vision-review-records.json',
    'model_versions': 'vision-model-versions.json',
    'system_events': 'vision-system-events.json',
    'storage_policy': 'vision-storage-policy.json',
    'vision_rules': 'vision-rules.json',
}

# 推理运行时只做「可用性探测」，不会因为探测失败而让整个模块不可用。
INFERENCE_RUNTIMES = ('onnxruntime', 'ultralytics', 'cv2')
MAX_WEIGHTS_BYTES = 64 * 1024 * 1024


def now_ms():
    """毫秒时间戳，与其它第七轮模块保持同一口径。"""
    return int(time.time() * 1000)


def text(value, limit=200, required=False):
    """裁剪文本；非字符串一律视为格式错误。"""
    if value is None:
        value = ''
    if not isinstance(value, str):
        raise ValueError('文本字段格式无效')
    value = value.strip()
    if required and not value:
        raise ValueError('请填写必填字段')
    if len(value) > limit:
        raise ValueError(f'文本长度不能超过 {limit} 个字符')
    return value


def number(value, name, minimum=None, maximum=None, default=None):
    """数值校验：接受数字与数字字符串，拒绝布尔与非有限值。"""
    if value is None or value == '':
        if default is not None:
            return default
        raise ValueError(f'请填写{name}')
    if isinstance(value, bool):
        raise ValueError(f'{name}格式无效')
    try:
        result = float(value)
    except (TypeError, ValueError) as error:
        raise ValueError(f'{name}格式无效') from error
    if not math.isfinite(result):
        raise ValueError(f'{name}格式无效')
    if (minimum is not None and result < minimum) or (maximum is not None and result > maximum):
        raise ValueError(f'{name}超出允许范围')
    return result


def integer(value, name, minimum=0, maximum=10000000000000, default=None):
    result = number(value, name, minimum, maximum, default)
    if result != int(result):
        raise ValueError(f'{name}必须是整数')
    return int(result)


def choice(value, options, name, default=None):
    """枚举校验；未传值时使用默认值，默认值本身也必须在枚举内。"""
    if value is None or value == '':
        if default is None:
            raise ValueError(f'请填写{name}')
        value = default
    if not isinstance(value, str) or value not in options:
        raise ValueError(f'{name}无效')
    return value


def public(item):
    """对外视图统一拷贝，避免调用方直接改动内存态。"""
    return deepcopy(item)


def has_userinfo(parts):
    return parts.username is not None or parts.password is not None


def camera_url(value):
    url = text(value, 400)
    credentials_hint = '摄像头取流凭据仅写入 VM2 私有 preview-sources.json'
    try:
        parts = urlsplit(url)
    except ValueError:
        raise ValueError('摄像头视频地址格式无效。' + credentials_hint) from None
    if has_userinfo(parts):
        raise ValueError(credentials_hint)
    return url


def public_camera(camera):
    result = public(camera)
    url = result.get('url')
    if isinstance(url, str) and url:
        try:
            parts = urlsplit(url)
        except ValueError:
            result['url'] = '***'  # Do not echo a malformed legacy authority.
        else:
            if has_userinfo(parts):
                host = parts.netloc.rsplit('@', 1)[1]
                result['url'] = parts._replace(netloc='***@' + host).geturl()
    return result


class VisionStore:
    """视觉智能的本机状态：摄像头、模型资产、视觉事件与复核记录。"""

    def __init__(self, directory):
        self.directory = Path(directory)
        self.lock = threading.RLock()
        self.data = {name: [] for name in COLLECTIONS}
        self.platform = None
        self.runtime = None
        self.engine = VisionEngine(self)

    # ---------- 依赖与持久化 ----------
    def attach(self, platform, runtime):
        """绑定平台审计与运行时；重复绑定以最后一次为准。"""
        self.platform = platform
        self.runtime = runtime
        return self

    def load(self):
        """从磁盘载入全部集合；文件缺失或损坏时按空集合处理。"""
        with self.lock:
            for collection, filename in COLLECTIONS.items():
                try:
                    value = json.loads((self.directory / filename).read_text(encoding='utf-8-sig'))
                except (OSError, ValueError, UnicodeError):
                    value = []
                self.data[collection] = value if isinstance(value, list) else []
        return self

    def save(self, collection):
        """原子写入：先写临时文件再 replace，避免半截文件。"""
        target = self.directory / COLLECTIONS[collection]
        self.directory.mkdir(parents=True, exist_ok=True)
        temporary = target.with_suffix(target.suffix + '.tmp')
        temporary.write_text(json.dumps(self.data[collection], ensure_ascii=False, indent=2) + '\n',
                             encoding='utf-8')
        temporary.replace(target)

    def audit(self, scope, action, target, result='success'):
        """写平台审计：只记操作者、目标、动作与结果，不写任何凭据。"""
        if self.platform:
            self.platform.record_audit((scope or {}).get('name', ''), action, target, result,
                                       source='r7-vision')

    # ---------- 账户范围 ----------
    @staticmethod
    def owns(scope, item):
        """资源归属判定：管理员可见全部，其余账户只见自己名下的资源。"""
        if not isinstance(item, dict):
            return False
        return accounts.owns(scope, item.get('ownerUserId'))

    def visible(self, collection, scope):
        return [item for item in self.data[collection]
                if not item.get('deletedAt') and self.owns(scope, item)]

    def find(self, collection, resource_id, scope):
        """按 ID 取资源：不存在抛 LookupError（404），越权抛 PermissionError（403）。"""
        if not isinstance(resource_id, str) or not ID_RE.fullmatch(resource_id):
            raise ValueError('资源 ID 无效')
        item = next((row for row in self.data[collection]
                     if row.get('id') == resource_id and not row.get('deletedAt')), None)
        if item is None:
            raise LookupError('资源不存在')
        if not self.owns(scope, item):
            raise PermissionError('无权查看该资源')
        return item

    def find_camera_raw(self, camera_id):
        """不做范围过滤的内部查询：供推理流水线使用。"""
        return next((row for row in self.data['cameras']
                     if row.get('id') == camera_id and not row.get('deletedAt')), None)

    def find_model_raw(self, model_id):
        return next((row for row in self.data['models']
                     if row.get('id') == model_id and not row.get('deletedAt')), None)

    def resolve_owner(self, scope, requested=None):
        """新资源归属：管理员可指定归属账号，子用户一律绑定自己。"""
        if scope.get('admin'):
            owner = text(requested if requested is not None else '', 96)
            return owner or (scope.get('userId') or '')
        return scope.get('userId') or ''

    # ---------- 摄像头 ----------
    def list_cameras(self, scope):
        """按账户范围列出摄像头。"""
        rows = sorted(self.visible('cameras', scope), key=lambda item: item.get('createdAt', 0))
        return [public_camera(item) for item in rows]

    def get_camera(self, scope, camera_id):
        return public_camera(self.find('cameras', camera_id, scope))

    def add_camera(self, scope, payload):
        """登记摄像头：协议、时序、录像策略逐项校验。"""
        if not isinstance(payload, dict):
            raise ValueError('摄像头参数格式无效')
        protocol = choice(payload.get('protocol'), CAMERA_PROTOCOLS, '摄像头协议', 'rtsp')
        url = camera_url(payload.get('url'))
        if protocol in ('rtsp', 'onvif', 'lan') and not url:
            raise ValueError('该协议需要填写视频地址')
        camera = {
            'id': uuid4().hex[:12],
            'ownerUserId': self.resolve_owner(scope, payload.get('ownerUserId')),
            'name': text(payload.get('name'), 80, True),
            'regionId': text(payload.get('regionId'), 64),
            'siteId': text(payload.get('siteId'), 64),
            'protocol': protocol,
            'url': url,
            'channel': integer(payload.get('channel', 1), '通道号', 1, 64),
            'width': integer(payload.get('width', 0), '画面宽度', 0, 8192),
            'height': integer(payload.get('height', 0), '画面高度', 0, 8192),
            'fps': number(payload.get('fps', 0), '帧率', 0, 240, default=0),
            'timeSync': choice(payload.get('timeSync'), TIME_SYNC_MODES, '时钟同步方式', 'none'),
            'recording': choice(payload.get('recording'), RECORDING_MODES, '录像策略', 'off'),
            # 第八轮：分组、优先级、使用场景与责任人，以及更细的录像策略与保留天数。
            'groupId': text(payload.get('groupId'), 64),
            'priority': integer(payload.get('priority', 2), '优先级', 1, 5, default=2),
            'purpose': text(payload.get('purpose'), 64),
            'responsible': text(payload.get('responsible'), 64),
            'deviceRole': text(payload.get('deviceRole'), 96),
            'recordingPolicy': choice(payload.get('recordingPolicy'), RECORDING_POLICIES,
                                      '录像策略', 'off'),
            'recordingWindow': text(payload.get('recordingWindow'), 64),
            'retentionDays': integer(payload.get('retentionDays', 7), '保留天数', 1, 365, default=7),
            'retryCount': 0,
            'lastRecoverAt': 0,
            'healthState': 'unknown',
            'enabled': bool(payload.get('enabled', True)),
            'status': choice(payload.get('status'), CAMERA_STATUSES, '摄像头状态',
                             'unconfigured' if not url else 'unknown'),
            'lastFrameAt': 0,
            'lastError': '',
            'createdAt': now_ms(),
        }
        with self.lock:
            self.data['cameras'].append(camera)
            self.save('cameras')
        self.audit(scope, 'vision_camera_create', camera['id'])
        return public_camera(camera)

    def update_camera(self, scope, camera_id, payload):
        """局部更新摄像头：只允许改登记信息与运行状态字段。"""
        if not isinstance(payload, dict):
            raise ValueError('摄像头参数格式无效')
        with self.lock:
            camera = self.find('cameras', camera_id, scope)
            protocol = camera['protocol']
            url = camera['url']
            if 'protocol' in payload:
                protocol = choice(payload.get('protocol'), CAMERA_PROTOCOLS, '摄像头协议')
            if 'url' in payload:
                url = camera_url(payload.get('url'))
            if protocol in ('rtsp', 'onvif', 'lan') and not url:
                raise ValueError('该协议需要填写视频地址')
            if 'name' in payload:
                camera['name'] = text(payload.get('name'), 80, True)
            if 'regionId' in payload:
                camera['regionId'] = text(payload.get('regionId'), 64)
            if 'siteId' in payload:
                camera['siteId'] = text(payload.get('siteId'), 64)
            if 'protocol' in payload:
                camera['protocol'] = protocol
            if 'url' in payload:
                camera['url'] = url
            if 'channel' in payload:
                camera['channel'] = integer(payload.get('channel'), '通道号', 1, 64)
            if 'width' in payload:
                camera['width'] = integer(payload.get('width'), '画面宽度', 0, 8192)
            if 'height' in payload:
                camera['height'] = integer(payload.get('height'), '画面高度', 0, 8192)
            if 'fps' in payload:
                camera['fps'] = number(payload.get('fps'), '帧率', 0, 240, default=0)
            if 'timeSync' in payload:
                camera['timeSync'] = choice(payload.get('timeSync'), TIME_SYNC_MODES, '时钟同步方式')
            if 'recording' in payload:
                camera['recording'] = choice(payload.get('recording'), RECORDING_MODES, '录像策略')
            if 'groupId' in payload:
                camera['groupId'] = text(payload.get('groupId'), 64)
            if 'priority' in payload:
                camera['priority'] = integer(payload.get('priority'), '优先级', 1, 5, default=2)
            if 'purpose' in payload:
                camera['purpose'] = text(payload.get('purpose'), 64)
            if 'responsible' in payload:
                camera['responsible'] = text(payload.get('responsible'), 64)
            if 'deviceRole' in payload:
                camera['deviceRole'] = text(payload.get('deviceRole'), 96)
            if 'recordingPolicy' in payload:
                camera['recordingPolicy'] = choice(payload.get('recordingPolicy'),
                                                   RECORDING_POLICIES, '录像策略')
            if 'recordingWindow' in payload:
                camera['recordingWindow'] = text(payload.get('recordingWindow'), 64)
            if 'retentionDays' in payload:
                camera['retentionDays'] = integer(payload.get('retentionDays'), '保留天数',
                                                  1, 365, default=7)
            if 'healthState' in payload:
                camera['healthState'] = text(payload.get('healthState'), 40) or 'unknown'
            if 'enabled' in payload:
                camera['enabled'] = bool(payload.get('enabled'))
            if 'status' in payload:
                camera['status'] = choice(payload.get('status'), CAMERA_STATUSES, '摄像头状态')
            if 'lastFrameAt' in payload:
                camera['lastFrameAt'] = integer(payload.get('lastFrameAt'), '最近取帧时间', 0, 9999999999999)
            if 'lastError' in payload:
                camera['lastError'] = text(payload.get('lastError'), 300)
            self.save('cameras')
        self.audit(scope, 'vision_camera_update', camera['id'])
        return public_camera(camera)

    def delete_camera(self, scope, camera_id, confirmed=False):
        """删除摄像头需二次确认；删除后历史事件保留但不再作为活动资源。"""
        if not confirmed:
            raise ValueError('删除摄像头前请确认')
        camera = self.find('cameras', camera_id, scope)
        with self.lock:
            camera['deletedAt'] = now_ms()
            camera['enabled'] = False
            self.save('cameras')
        self.audit(scope, 'vision_camera_delete', camera['id'])
        return {'id': camera['id'], 'deleted': True}

    # ---------- 模型资产 ----------
    def list_models(self, scope):
        rows = sorted(self.visible('models', scope), key=lambda item: item.get('createdAt', 0))
        return [public(item) for item in rows]

    def add_model(self, scope, payload, weights=None):
        """登记模型资产元数据；上传权重时落到 directory/weights 并记录大小。"""
        if not isinstance(payload, dict):
            raise ValueError('模型参数格式无效')
        classes = payload.get('classes')
        if isinstance(classes, str):
            classes = [item.strip() for item in classes.split(',') if item.strip()]
        if classes is None:
            classes = []
        if not isinstance(classes, (list, tuple)) or not all(isinstance(item, str) for item in classes):
            raise ValueError('类别列表格式无效')
        model = {
            'id': uuid4().hex[:12],
            'ownerUserId': self.resolve_owner(scope, payload.get('ownerUserId')),
            'name': text(payload.get('name'), 80, True),
            'version': text(payload.get('version'), 40) or '1.0.0',
            'classes': [item.strip()[:40] for item in classes][:64],
            'inputSize': integer(payload.get('inputSize', 640), '输入尺寸', 32, 4096),
            'weightsFile': '',
            'weightsSize': 0,
            'confidenceThreshold': number(payload.get('confidenceThreshold', 0.5),
                                          '置信度阈值', 0.01, 1, default=0.5),
            'nmsThreshold': number(payload.get('nmsThreshold', 0.45), 'NMS 阈值', 0, 1, default=0.45),
            'intervalMs': integer(payload.get('intervalMs', 1000), '推理间隔', 50, 60000, default=1000),
            'device': choice(payload.get('device'), MODEL_DEVICES, '推理设备', 'cpu'),
            'trainedAt': integer(payload.get('trainedAt', now_ms()), '训练时间', 0, 9999999999999),
            'runtimeStatus': 'not_loaded',
            'lastError': '',
            # 第八轮：模型发布状态（正式 / 灰度 / 停用）与热加载信息。
            'rolloutState': choice(payload.get('rolloutState'), MODEL_ROLLOUT_STATES,
                                   '发布状态', 'active'),
            'canaryPercent': integer(payload.get('canaryPercent', 0), '灰度比例', 0, 100, default=0),
            'checksum': '',
            'parentModelId': text(payload.get('parentModelId'), 96),
            'createdAt': now_ms(),
        }
        if weights:
            data = weights.get('data') or b''
            if not data:
                raise ValueError('权重文件为空')
            if len(data) > MAX_WEIGHTS_BYTES:
                raise ValueError('权重文件超出大小上限')
            suffix = Path(str(weights.get('filename') or 'weights.bin')).suffix[:12] or '.bin'
            weights_dir = self.directory / 'weights'
            weights_dir.mkdir(parents=True, exist_ok=True)
            target = weights_dir / f'{model["id"]}{suffix}'
            temporary = target.with_suffix(target.suffix + '.tmp')
            temporary.write_bytes(data)
            temporary.replace(target)
            model['weightsFile'] = f'weights/{target.name}'
            model['weightsSize'] = len(data)
        with self.lock:
            self.data['models'].append(model)
            self.save('models')
        self.audit(scope, 'vision_model_create', model['id'])
        return public(model)

    def delete_model(self, scope, model_id, confirmed=False):
        """删除模型资产需二次确认；权重文件一并清理。"""
        if not confirmed:
            raise ValueError('删除模型资产前请确认')
        model = self.find('models', model_id, scope)
        with self.lock:
            model['deletedAt'] = now_ms()
            model['runtimeStatus'] = 'not_loaded'
            self.save('models')
            weights_file = model.get('weightsFile') or ''
            if weights_file:
                try:
                    (self.directory / weights_file).unlink()
                except OSError:
                    pass
        self.audit(scope, 'vision_model_delete', model['id'])
        return {'id': model['id'], 'deleted': True}

    def set_model_runtime_status(self, model_id, status, error=''):
        """记录模型加载结果（not_loaded / ready / failed）。"""
        if status not in RUNTIME_STATES:
            raise ValueError('模型运行状态无效')
        model = self.find_model_raw(model_id)
        if model is None:
            return None
        with self.lock:
            model['runtimeStatus'] = status
            model['lastError'] = text(error, 300)
            self.save('models')
        return public(model)

    # ---------- 视觉事件 ----------
    @staticmethod
    def _normalize_bbox(value):
        """检测框统一为 {x, y, w, h}，缺省为全零（表示没有定位信息）。"""
        if value is None:
            return {'x': 0, 'y': 0, 'w': 0, 'h': 0}
        if not isinstance(value, dict):
            raise ValueError('检测框格式无效')
        return {
            'x': number(value.get('x', 0), '检测框横坐标', -100000, 100000, default=0),
            'y': number(value.get('y', 0), '检测框纵坐标', -100000, 100000, default=0),
            'w': number(value.get('w', 0), '检测框宽度', 0, 100000, default=0),
            'h': number(value.get('h', 0), '检测框高度', 0, 100000, default=0),
        }

    def _build_event(self, owner, camera, model, payload, source, rule_id=''):
        """按统一字段构造视觉事件。"""
        camera = camera or {}
        model = model or {}
        category = choice(payload.get('category'), EVENT_CATEGORIES, '事件类别', 'device')
        led_state = payload.get('ledState')
        if led_state is not None:
            led_state = choice(led_state, ('on', 'off'), 'LED 状态')
        confidence = number(payload.get('confidence', 0), '置信度', 0, 1, default=0)
        started_at = integer(payload.get('startedAt', now_ms()), '开始时间', 0, 9999999999999)
        ended_at = integer(payload.get('endedAt', 0), '结束时间', 0, 9999999999999)
        event = {
            'id': uuid4().hex[:12],
            'ownerUserId': owner,
            'cameraId': text(payload.get('cameraId') or camera.get('id', ''), 96),
            'cameraName': text(payload.get('cameraName') or camera.get('name', ''), 80),
            'regionId': text(payload.get('regionId') or camera.get('regionId', ''), 64),
            'siteId': text(payload.get('siteId') or camera.get('siteId', ''), 64),
            'category': category,
            'ledState': led_state,
            'confidence': confidence,
            'bbox': self._normalize_bbox(payload.get('bbox')),
            'startedAt': started_at,
            'endedAt': ended_at,
            'durationMs': max(0, ended_at - started_at) if ended_at else 0,
            'modelId': text(payload.get('modelId') or model.get('id', ''), 96),
            'modelVersion': text(payload.get('modelVersion') or model.get('version', ''), 40),
            'ruleId': text(rule_id or payload.get('ruleId', ''), 60),
            'status': choice(payload.get('status'), EVENT_STATUSES, '事件状态', 'detected'),
            'snapshotPath': text(payload.get('snapshotPath'), 300),
            'clipPath': text(payload.get('clipPath'), 300),
            'notes': text(payload.get('notes'), 1000),
            'source': source if source in EVENT_SOURCES else 'manual',
            # 第八轮：可信度评分、风险分级、LED 状态机阶段与复核状态。
            'confidenceScore': number(payload.get('confidenceScore', confidence),
                                      '可信度评分', 0, 1, default=confidence),
            'grade': text(payload.get('grade'), 40),
            'ledStage': text(payload.get('ledStage'), 40),
            'riskLevel': text(payload.get('riskLevel'), 20) or 'low',
            'reviewState': 'pending',
            'dedupKey': '',
            'eventKey': '',
            'createdAt': now_ms(),
        }
        return event

    def add_event(self, scope, payload):
        """人工/外部导入的视觉事件：source='manual'，与推理事件分开记账。"""
        if not isinstance(payload, dict):
            raise ValueError('事件参数格式无效')
        camera = None
        camera_id = payload.get('cameraId')
        if camera_id:
            camera = self.find('cameras', camera_id, scope)
        owner = self.resolve_owner(scope, payload.get('ownerUserId'))
        event = self._build_event(owner, camera, None, payload, 'manual')
        with self.lock:
            self.data['events'].append(event)
            self.save('events')
        self.audit(scope, 'vision_event_import', event['id'])
        return public(event)

    def add_inference_event(self, camera_id, model_id, payload, *, verified_frame=False):
        """推理链路生成的事件入口。

        只有摄像头在线、模型已注册、推理运行时可用三者同时成立时才允许生成，
        否则抛出 ValueError / LookupError，绝不写入凭空构造的检测结果。
        """
        camera = self.find_camera_raw(camera_id)
        if camera is None:
            raise LookupError('摄像头不存在')
        model = self.find_model_raw(model_id)
        if model is None:
            raise LookupError('模型资产不存在')
        if not verified_frame and camera.get('status') != 'online':
            raise ValueError('摄像头未处于在线状态，不能产生推理检测事件')
        if not camera.get('enabled', True):
            raise ValueError('摄像头已停用，不能产生推理检测事件')
        if verified_frame:
            if (not model.get('externalCheckpoint') or model.get('runtimeStatus') != 'ready'
                    or model.get('ownerUserId') != camera.get('ownerUserId')
                    or model.get('rolloutState') != 'active'):
                raise ValueError('没有可用的远端推理模型')
        else:
            status = self.engine.inference_status()
            if not status['ready']:
                raise ValueError(status['reason'])
        data = dict(payload or {})
        data['cameraId'] = camera['id']
        data['modelId'] = model['id']
        data['modelVersion'] = model.get('version', '')
        event = self._build_event(camera.get('ownerUserId', ''), camera, model, data,
                                  'inference', data.get('ruleId', ''))
        with self.lock:
            self.data['events'].append(event)
            self.save('events')
        self.audit({'name': 'vision-engine'}, 'vision_event_detect', event['id'])
        return public(event)

    def list_events(self, scope, status=None, camera_id=None, limit=100):
        """按账户范围列出视觉事件，支持状态、摄像头与条数过滤。"""
        if status:
            status = choice(status, EVENT_STATUSES, '事件状态')
        limit = integer(limit, '返回条数', 1, 500, default=100)
        rows = self.visible('events', scope)
        if status:
            rows = [row for row in rows if row.get('status') == status]
        if camera_id:
            rows = [row for row in rows if row.get('cameraId') == camera_id]
        rows = sorted(rows, key=lambda row: row.get('createdAt', 0), reverse=True)[:limit]
        return [public(row) for row in rows]

    def count_events(self, scope):
        return len(self.visible('events', scope))

    def review_event(self, scope, event_id, decision, note=''):
        """事件复核：confirmed / false_positive / false_negative 三种结论。"""
        decision = choice(decision, REVIEW_DECISIONS, '复核结论')
        note = text(note, 1000)
        event = self.find('events', event_id, scope)
        with self.lock:
            event['status'] = decision
            if note:
                event['notes'] = note
            event['reviewedAt'] = now_ms()
            event['reviewedBy'] = scope.get('name', '')
            review = {
                'id': uuid4().hex[:12],
                'eventId': event['id'],
                'ownerUserId': event.get('ownerUserId', ''),
                'decision': decision,
                'note': note,
                'actor': scope.get('name', ''),
                'at': now_ms(),
            }
            self.data['reviews'].append(review)
            self.save('events')
            self.save('reviews')
        self.audit(scope, 'vision_event_review', event['id'], decision)
        return public(event)

    def list_reviews(self, scope, event_id=None):
        rows = self.visible('reviews', scope)
        if event_id:
            rows = [row for row in rows if row.get('eventId') == event_id]
        return [public(row) for row in sorted(rows, key=lambda row: row.get('at', 0), reverse=True)]

    def recent_event(self, camera_id, category, led_state=None, window_ms=30000, status=None):
        """查找可合并的重复事件：同摄像头、同类别、同 LED 状态、同状态且在合并窗口内。"""
        threshold = now_ms() - max(0, int(window_ms))
        for row in reversed(self.data['events']):
            if row.get('cameraId') != camera_id or row.get('category') != category:
                continue
            if led_state is not None and row.get('ledState') != led_state:
                continue
            if status is not None and row.get('status') != status:
                continue
            if row.get('createdAt', 0) >= threshold:
                return row
        return None

    # ---------- 统计与概览 ----------
    def stats(self, scope):
        """按账户范围统计摄像头、模型与事件分布。"""
        cameras = self.visible('cameras', scope)
        models = self.visible('models', scope)
        events = self.visible('events', scope)
        reviews = self.visible('reviews', scope)
        by_category = {name: 0 for name in EVENT_CATEGORIES}
        by_status = {name: 0 for name in EVENT_STATUSES}
        for event in events:
            by_category[event.get('category')] = by_category.get(event.get('category'), 0) + 1
            by_status[event.get('status')] = by_status.get(event.get('status'), 0) + 1
        moment = now_ms()
        pending = sum(1 for event in events
                      if event.get('status') in ('detected', 'changed', 'sustained'))
        return {
            'cameras': {
                'total': len(cameras),
                'online': sum(1 for item in cameras if item.get('status') == 'online'),
                'offline': sum(1 for item in cameras if item.get('status') == 'offline'),
                'unconfigured': sum(1 for item in cameras if item.get('status') == 'unconfigured'),
                'enabled': sum(1 for item in cameras if item.get('enabled')),
            },
            'models': {
                'total': len(models),
                'ready': sum(1 for item in models if item.get('runtimeStatus') == 'ready'),
                'notLoaded': sum(1 for item in models if item.get('runtimeStatus') == 'not_loaded'),
                'failed': sum(1 for item in models if item.get('runtimeStatus') == 'failed'),
            },
            'events': {
                'total': len(events),
                'byCategory': by_category,
                'byStatus': by_status,
                'last24h': sum(1 for event in events
                               if event.get('createdAt', 0) >= moment - 86400000),
                'pendingReview': pending,
            },
            'reviews': {'total': len(reviews)},
        }

    def overview(self, scope):
        """概览：摄像头、模型、事件、摘要、推理状态与统计。"""
        cameras = self.list_cameras(scope)
        models = self.list_models(scope)
        events = self.list_events(scope, limit=50)
        stats = self.stats(scope)
        return {
            'cameras': cameras,
            'models': models,
            'events': events,
            'summary': {
                'cameraTotal': stats['cameras']['total'],
                'cameraOnline': stats['cameras']['online'],
                'modelTotal': stats['models']['total'],
                'eventTotal': stats['events']['total'],
                'pendingReview': stats['events']['pendingReview'],
                'generatedAt': now_ms(),
            },
            'inference': self.engine.inference_status(),
            'stats': stats,
        }

    def merge_event(self, event_id, payload):
        """合并重复事件：延长结束时间并累计合并次数，不新增事件。"""
        event = next((row for row in self.data['events'] if row.get('id') == event_id), None)
        if event is None:
            return None
        with self.lock:
            ended = payload.get('endedAt')
            if isinstance(ended, int):
                event['endedAt'] = max(event.get('endedAt', 0), ended)
            event['durationMs'] = max(0, event.get('endedAt', 0) - event.get('startedAt', 0))
            confidence = payload.get('confidence')
            if isinstance(confidence, (int, float)):
                event['confidence'] = max(event.get('confidence', 0), confidence)
            event['mergedCount'] = event.get('mergedCount', 0) + 1
            self.save('events')
        return public(event)


class VisionEngine:
    """视觉推理流水线。

    顺序：取帧 → 预处理 → 推理 → 跟踪/去重 → 事件生成 → 策略联动 → 审计与存储。
    没有可用推理运行时（onnxruntime / ultralytics / opencv 全部缺失，且未注入检测器）
    时优雅降级：inference.ready = False 并给出中文原因，绝不输出任何伪造检测结果。
    """

    # LED 判定：连续帧确认 + 持续时长 + 亮度/区域稳定性 + 重复事件合并
    LED_RULE = {
        'ruleId': 'led-state-debounce',
        'confirmFrames': 3,
        'minDurationMs': 2000,
        'brightnessTolerance': 0.18,
        'brightnessFloor': 0.35,
        'regionStableFrames': 2,
        'mergeWindowMs': 30000,
    }

    # 火焰判定：多帧确认 + 区域过滤 + 置信度阈值 + 最小持续时长 + 重复合并
    FLAME_RULE = {
        'ruleId': 'flame-multi-frame',
        'confirmFrames': 3,
        'minDurationMs': 1500,
        'confidenceThreshold': 0.6,
        'mergeWindowMs': 30000,
    }

    def __init__(self, store=None):
        self.store = store
        self.lock = threading.RLock()
        self.tracking = {}
        self.detector = None
        self.policy_hook = None
        self.flameRegionKinds = ('fire', 'flame', 'boiler', 'smoke', 'kitchen', 'warehouse')

    # ---------- 运行时探测 ----------
    @staticmethod
    def available_runtimes():
        """探测推理运行时是否可用；探测失败不影响模块本身运行。"""
        found = []
        for name in INFERENCE_RUNTIMES:
            try:
                if importlib.util.find_spec(name) is not None:
                    found.append(name)
            except (ImportError, ValueError, AttributeError):
                continue
        return found

    def inference_status(self):
        """推理可用性：ready 与明确原因，供前端与接口如实展示。"""
        found = self.available_runtimes()
        injected = callable(self.detector)
        ready = bool(found) or injected
        if injected:
            reason = '已注入外部检测器，可执行真实推理'
        elif found:
            reason = '推理运行时可用：' + '、'.join(found)
        else:
            reason = '未安装推理运行时 onnxruntime、ultralytics、opencv，无法执行真实推理'
        return {
            'ready': ready,
            'reason': reason,
            'runtimes': found,
            'detector': 'injected' if injected else 'none',
            'checkedAt': now_ms(),
        }

    # ---------- 跟踪状态 ----------
    def _tracking(self, camera_id):
        """取（并初始化）摄像头的跟踪状态。"""
        with self.lock:
            state = self.tracking.get(camera_id)
            if state is None:
                state = {
                    'led': {'current': None, 'candidate': None, 'candidateCount': 0,
                            'candidateSince': 0, 'brightness': None, 'region': '',
                            'regionCount': 0, 'since': 0, 'sustainedReported': False},
                    'flame': {'candidateCount': 0, 'candidateSince': 0},
                }
                self.tracking[camera_id] = state
            return state

    def _select_model(self, scope=None):
        """挑选用于推理的模型资产：优先范围内第一个未删除的模型。"""
        if self.store is None:
            return None
        models = self.store.visible('models', scope) if scope is not None else list(self.store.data['models'])
        for model in models:
            if not model.get('deletedAt'):
                return model
        return None

    def _merge_window(self, payload):
        category = payload.get('category')
        if category == 'flame':
            return self.FLAME_RULE['mergeWindowMs']
        return self.LED_RULE['mergeWindowMs']

    # ---------- 流水线 ----------
    def process(self, camera_id, frame=None, scope=None, detections=None):
        """执行一次完整流水线，返回各阶段结果与本次产生的视觉事件。"""
        stages = []
        result = {'cameraId': camera_id, 'ready': False, 'reason': '', 'events': [],
                  'stages': stages, 'at': now_ms()}
        store = self.store
        camera = store.find_camera_raw(camera_id) if store else None
        if camera is None:
            result['reason'] = '摄像头不存在或已删除'
            stages.append({'stage': '取帧', 'status': 'skipped', 'detail': result['reason']})
            return result
        if camera.get('status') != 'online':
            result['reason'] = '摄像头状态为 ' + str(camera.get('status')) + '，未处于在线状态'
            stages.append({'stage': '取帧', 'status': 'skipped', 'detail': result['reason']})
            return result
        if not camera.get('enabled', True):
            result['reason'] = '摄像头已停用'
            stages.append({'stage': '取帧', 'status': 'skipped', 'detail': result['reason']})
            return result
        prepared = self._preprocess(camera, frame, stages)
        if prepared is None:
            result['reason'] = '未提供可用帧数据，无法预处理'
            stages.append({'stage': '预处理', 'status': 'skipped', 'detail': result['reason']})
            return result
        status = self.inference_status()
        if not status['ready']:
            result['reason'] = status['reason']
            stages.append({'stage': '推理', 'status': 'skipped', 'detail': status['reason']})
            return result
        model = self._select_model(scope)
        if model is None:
            result['reason'] = '没有已注册的模型资产，无法执行推理'
            stages.append({'stage': '推理', 'status': 'skipped', 'detail': result['reason']})
            return result
        found = detections if detections is not None else self._detect(camera, model, prepared, stages)
        stages.append({'stage': '推理', 'status': 'done',
                       'detail': '检测到 ' + str(len(found)) + ' 个目标，模型 ' + str(model.get('version', ''))})
        events = []
        for detection in found:
            payload = None
            category = detection.get('category')
            if category == 'led':
                payload = self._evaluate_led(camera, detection, prepared)
            elif category == 'flame':
                payload = self._evaluate_flame(camera, detection, prepared)
            if payload is None:
                continue
            event = self._emit(camera, model, payload)
            if event:
                events.append(event)
        stages.append({'stage': '跟踪/去重', 'status': 'done',
                       'detail': '本次产生 ' + str(len(events)) + ' 条视觉事件'})
        for event in events:
            event['policy'] = self._policy_link(camera, event)
        stages.append({'stage': '策略联动', 'status': 'done',
                       'detail': '已按配置执行或跳过视觉策略联动'})
        if store:
            store.audit({'name': 'vision-engine'}, 'vision_pipeline_run', camera['id'],
                        'events=' + str(len(events)))
        stages.append({'stage': '审计与存储', 'status': 'done',
                       'detail': '已写入 ' + str(len(events)) + ' 条事件并记录审计'})
        result['ready'] = True
        result['detections'] = found
        result['events'] = events
        return result

    def _preprocess(self, camera, frame, stages):
        """预处理：归一化帧尺寸、时间戳与亮度指标。"""
        if not isinstance(frame, dict):
            stages.append({'stage': '预处理', 'status': 'skipped', 'detail': '帧数据格式无效'})
            return None
        timestamp = frame.get('timestamp')
        timestamp = integer(timestamp, '帧时间戳', 0, 9999999999999) if timestamp else now_ms()
        width = integer(frame.get('width') or camera.get('width') or 0, '画面宽度', 0, 8192)
        height = integer(frame.get('height') or camera.get('height') or 0, '画面高度', 0, 8192)
        brightness = frame.get('brightness')
        if brightness is not None:
            brightness = number(brightness, '亮度', 0, 1)
        regions = frame.get('regions')
        if not isinstance(regions, list):
            regions = []
        stages.append({'stage': '预处理', 'status': 'done',
                       'detail': '帧尺寸 ' + str(width) + 'x' + str(height) + '，时间戳 ' + str(timestamp)})
        return {'timestamp': timestamp, 'width': width, 'height': height,
                'brightness': brightness, 'regions': regions, 'frame': frame}

    # ---------- 推理 ----------
    def _detect(self, camera, model, prepared, stages):
        """执行推理：优先使用注入的检测器，否则走 onnxruntime 权重加载路径。"""
        if callable(self.detector):
            try:
                found = self.detector(camera, prepared) or []
            except Exception as error:  # 检测器异常不得伪造结果
                stages.append({'stage': '推理', 'status': 'failed',
                               'detail': '检测器执行失败：' + str(error)})
                return []
            items = [self._normalize_detection(item, model) for item in found if isinstance(item, dict)]
            return items
        return self._run_model(model, prepared)

    @staticmethod
    def _normalize_detection(item, model):
        """把检测器输出归一化为内部检测结构。"""
        classes = model.get('classes') or []
        label = str(item.get('label') or item.get('class') or item.get('category') or '')
        category = str(item.get('category') or '')
        if not category:
            lowered = label.lower()
            if 'flame' in lowered or 'fire' in lowered:
                category = 'flame'
            elif 'smoke' in lowered:
                category = 'smoke'
            elif 'person' in lowered or 'people' in lowered:
                category = 'person'
            elif 'led' in lowered or 'light' in lowered:
                category = 'led'
            else:
                category = 'device'
        confidence = item.get('confidence', 0)
        try:
            confidence = number(confidence, '置信度', 0, 1, default=0)
        except ValueError:
            confidence = 0
        brightness = item.get('brightness')
        if brightness is not None:
            try:
                brightness = number(brightness, '亮度', 0, 1)
            except ValueError:
                brightness = None
        return {
            'category': category,
            'label': label or category,
            'confidence': confidence,
            'bbox': item.get('bbox') if isinstance(item.get('bbox'), dict) else {'x': 0, 'y': 0, 'w': 0, 'h': 0},
            'ledState': item.get('ledState'),
            'brightness': brightness,
            'region': item.get('region') or item.get('regionId') or '',
            'classIndex': item.get('classIndex'),
            'classes': classes,
        }

    def _run_model(self, model, prepared):
        """onnxruntime 权重加载与推理。

        仅在 onnxruntime 与权重文件同时就绪时才会真正执行；
        任何一步失败都记录模型状态与原因，并返回空结果（不返回任何伪造检测框）。
        """
        if self.store is None:
            return []
        weights_name = str(model.get('weightsFile') or '')
        weights = (self.store.directory / weights_name) if weights_name else None
        if not weights or not weights.is_file():
            self.store.set_model_runtime_status(model['id'], 'failed', '权重文件不存在，无法加载模型')
            return []
        try:
            import onnxruntime as ort
        except ImportError as error:
            self.store.set_model_runtime_status(model['id'], 'failed', 'onnxruntime 不可用：' + str(error))
            return []
        try:
            session = ort.InferenceSession(str(weights), providers=['CPUExecutionProvider'])
        except Exception as error:
            self.store.set_model_runtime_status(model['id'], 'failed', '模型加载失败：' + str(error))
            return []
        buffer = prepared['frame'].get('buffer')
        if not buffer:
            self.store.set_model_runtime_status(model['id'], 'failed', '缺少原始帧数据，无法执行推理')
            return []
        try:
            import numpy
        except ImportError as error:
            self.store.set_model_runtime_status(model['id'], 'failed',
                                               'onnxruntime 推理需要 numpy 输入张量，本机未安装：' + str(error))
            return []
        size = int(model.get('inputSize') or 640)
        height = prepared['height'] or size
        width = prepared['width'] or size
        try:
            tensor = numpy.frombuffer(buffer, dtype=numpy.uint8).reshape(height, width, 3)
            tensor = numpy.expand_dims(tensor, axis=0).astype(numpy.float32) / 255.0
            outputs = session.run(None, {session.get_inputs()[0].name: tensor})
        except Exception as error:
            self.store.set_model_runtime_status(model['id'], 'failed', '推理执行失败：' + str(error))
            return []
        self.store.set_model_runtime_status(model['id'], 'ready', '')
        return self._parse_detections(outputs, model, prepared)

    def _parse_detections(self, outputs, model, prepared):
        """解析 YOLO 风格原始输出：置信度过滤 + NMS，输出真实检测框。"""
        if not outputs:
            return []
        rows = outputs[0]
        try:
            data = rows[0] if len(rows) and not hasattr(rows[0], '__len__') else rows
            if hasattr(data, 'tolist'):
                data = data.tolist()
        except Exception:
            return []
        threshold = float(model.get('confidenceThreshold') or 0.5)
        nms_threshold = float(model.get('nmsThreshold') or 0.45)
        classes = model.get('classes') or []
        size = float(prepared['width'] or model.get('inputSize') or 640)
        candidates = []
        for row in data if isinstance(data, list) else []:
            if not isinstance(row, list) or len(row) < 6:
                continue
            objectness = float(row[4])
            scores = [float(value) for value in row[5:]]
            if not scores:
                continue
            best = max(range(len(scores)), key=lambda index: scores[index])
            confidence = objectness * scores[best]
            if confidence < threshold:
                continue
            center_x, center_y, box_w, box_h = [float(value) for value in row[:4]]
            bbox = {
                'x': max(0.0, (center_x - box_w / 2) * size),
                'y': max(0.0, (center_y - box_h / 2) * size),
                'w': box_w * size,
                'h': box_h * size,
            }
            label = classes[best] if best < len(classes) else 'class-' + str(best)
            candidates.append({'label': label, 'confidence': round(confidence, 4), 'bbox': bbox,
                               'classIndex': best})
        return self._nms(candidates, nms_threshold)

    @staticmethod
    def _nms(candidates, threshold):
        """非极大值抑制：按置信度排序后合并重叠框。"""
        kept = []
        for item in sorted(candidates, key=lambda row: row['confidence'], reverse=True):
            overlap = False
            for existing in kept:
                left = max(item['bbox']['x'], existing['bbox']['x'])
                top = max(item['bbox']['y'], existing['bbox']['y'])
                right = min(item['bbox']['x'] + item['bbox']['w'], existing['bbox']['x'] + existing['bbox']['w'])
                bottom = min(item['bbox']['y'] + item['bbox']['h'], existing['bbox']['y'] + existing['bbox']['h'])
                if right <= left or bottom <= top:
                    continue
                intersection = (right - left) * (bottom - top)
                union = (item['bbox']['w'] * item['bbox']['h']) + (existing['bbox']['w'] * existing['bbox']['h']) - intersection
                if union > 0 and intersection / union > threshold:
                    overlap = True
                    break
            if not overlap:
                kept.append(item)
        return kept

    # ---------- 规则判定 ----------
    def _evaluate_led(self, camera, detection, prepared):
        """LED 状态判定：连续帧确认 + 持续时长 + 亮度/区域稳定性 + 重复合并。"""
        rule = self.LED_RULE
        timestamp = prepared['timestamp']
        state = self._tracking(camera['id'])['led']
        led_state = detection.get('ledState')
        brightness = detection.get('brightness')
        if brightness is None:
            brightness = prepared.get('brightness')
        if led_state not in ('on', 'off'):
            if brightness is None:
                return None
            led_state = 'on' if brightness >= rule['brightnessFloor'] else 'off'
        region = detection.get('region') or camera.get('regionId', '')
        stable = True
        if brightness is not None:
            if state['brightness'] is None:
                state['brightness'] = brightness
            elif abs(brightness - state['brightness']) > rule['brightnessTolerance']:
                # 亮度不稳定：重新取基准并丢弃未确认的候选，避免抖动误报
                stable = False
                state['brightness'] = brightness
                state['candidate'] = None
                state['candidateCount'] = 0
        if region != state['region']:
            state['region'] = region
            state['regionCount'] = 1
        else:
            state['regionCount'] += 1
        if led_state != state['current']:
            if state['candidate'] != led_state:
                state['candidate'] = led_state
                state['candidateCount'] = 1
                state['candidateSince'] = timestamp
            else:
                state['candidateCount'] += 1
            if (state['candidateCount'] >= rule['confirmFrames']
                    and stable and state['regionCount'] >= rule['regionStableFrames']):
                previous = state['current']
                started = state['candidateSince'] or timestamp
                state['current'] = led_state
                state['since'] = timestamp
                state['candidate'] = None
                state['candidateCount'] = 0
                state['sustainedReported'] = False
                return {
                    'category': 'led',
                    'ledState': led_state,
                    'confidence': detection.get('confidence', 0),
                    'bbox': detection.get('bbox'),
                    'startedAt': started,
                    'endedAt': timestamp,
                    'status': 'changed' if previous else 'detected',
                    'ruleId': rule['ruleId'],
                    'notes': 'LED 状态由 ' + (previous or '未知') + ' 变为 ' + led_state,
                }
            return None
        # 与当前状态一致：丢弃未确认候选，并按持续时长阈值上报持续事件
        state['candidate'] = None
        state['candidateCount'] = 0
        if state['since'] and timestamp - state['since'] >= rule['minDurationMs'] and not state['sustainedReported']:
            state['sustainedReported'] = True
            return {
                'category': 'led',
                'ledState': led_state,
                'confidence': detection.get('confidence', 0),
                'bbox': detection.get('bbox'),
                'startedAt': state['since'],
                'endedAt': timestamp,
                'status': 'sustained',
                'ruleId': rule['ruleId'],
                'notes': 'LED 状态 ' + led_state + ' 已持续 ' + str(timestamp - state['since']) + ' 毫秒',
            }
        return None

    def _evaluate_flame(self, camera, detection, prepared):
        """火焰判定：多帧确认 + 区域过滤 + 置信度阈值 + 最小持续时长 + 重复合并。"""
        rule = self.FLAME_RULE
        timestamp = prepared['timestamp']
        if float(detection.get('confidence') or 0) < rule['confidenceThreshold']:
            return None
        region = detection.get('region') or camera.get('regionId', '')
        if region and region not in self.flameRegionKinds:
            return None
        state = self._tracking(camera['id'])['flame']
        if not state['candidateSince']:
            state['candidateSince'] = timestamp
        state['candidateCount'] += 1
        if state['candidateCount'] < rule['confirmFrames']:
            return None
        if timestamp - state['candidateSince'] < rule['minDurationMs']:
            return None
        started = state['candidateSince']
        state['candidateCount'] = 0
        state['candidateSince'] = 0
        return {
            'category': 'flame',
            'ledState': None,
            'confidence': detection.get('confidence', 0),
            'bbox': detection.get('bbox'),
            'startedAt': started,
            'endedAt': timestamp,
            'status': 'confirmed',
            'ruleId': rule['ruleId'],
            'notes': '火焰多帧确认，持续 ' + str(timestamp - started) + ' 毫秒',
        }

    def _emit(self, camera, model, payload):
        """事件生成：重复事件在合并窗口内合并到已有事件。"""
        store = self.store
        if store is None:
            return None
        existing = store.recent_event(camera['id'], payload.get('category'),
                                      payload.get('ledState'), self._merge_window(payload),
                                      payload.get('status'))
        if existing is not None:
            return store.merge_event(existing['id'], payload)
        return store.add_inference_event(camera['id'], model['id'], payload)

    def _policy_link(self, camera, event):
        """策略联动：优先使用注入的钩子，其次平台/运行时提供的联动入口。"""
        hook = self.policy_hook
        if hook is None and self.store is not None:
            for holder in (self.store.platform, self.store.runtime):
                candidate = getattr(holder, 'vision_policy_hook', None)
                if callable(candidate):
                    hook = candidate
                    break
        if hook is None:
            return {'status': 'skipped', 'detail': '未配置视觉策略联动，事件仅入库待复核'}
        try:
            hook(camera, event)
        except Exception as error:
            return {'status': 'failed', 'detail': '策略联动失败：' + str(error)}
        return {'status': 'applied', 'detail': '已执行视觉策略联动'}


def register_vision_api(app, runtime, platform, directory):
    """视觉智能接口注册入口（供 round7_api 装配使用）。

    真正的路由实现放在 vision_api 模块，这里只做一次惰性转接，避免两个模块互相导入。
    """
    from vision_api import register_vision_api as register
    return register(app, runtime, platform, directory)
