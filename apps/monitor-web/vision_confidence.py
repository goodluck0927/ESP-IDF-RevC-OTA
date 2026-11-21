"""第八轮视觉智能：事件可信度、LED 状态机、火焰分级、去重去抖与人工复核闭环。

设计约束：
- 只使用 Python 标准库，与 vision.py 同目录，直接 import vision；
- **绝不伪造检测结果**：所有评分与状态机只对调用方传入的真实检测上下文做加工，
  模块内不内置任何示例检测框，也不生成凭空构造的检测数据；
- 入参即检测上下文：置信度、持续时长、目标面积、关注区域、历史频率、亮度、
  相邻帧稳定性都由调用方提供，缺失时按「中性计分」处理并在说明里写明；
- 越权抛 PermissionError，不存在抛 LookupError，参数错误抛 ValueError；
- 每次人工复核与状态变更都写平台审计，审计内容只含操作者、目标、动作与结果，
  不含任何凭据。

落盘集合（复用 vision.VisionStore，不新增文件）：
    events          视觉事件（第八轮新增 confidenceScore / grade / ledStage /
                    riskLevel / reviewState / dedupKey / eventKey）
    review_records  第八轮人工复核记录
    event_media     第八轮事件媒体元数据（只读元数据，不读文件字节）
"""
import hashlib
from uuid import uuid4

import vision


# ---------- 可信度评分因子权重（合计 1.0） ----------
FACTOR_WEIGHTS = {
    'confidence': 0.28,
    'duration': 0.14,
    'areaRatio': 0.12,
    'regionMatch': 0.14,
    'light': 0.12,
    'historyRate': 0.10,
    'stability': 0.10,
}

# 光照可判定区间：低于下限过暗、高于上限过曝，两种情况都不可用于可靠判定。
LIGHT_MIN = 0.05
LIGHT_MAX = 0.95

# LED 状态机参数，与 vision.VisionEngine.LED_RULE 保持同一口径。
LED_BRIGHTNESS_FLOOR = 0.35
LED_CONFIRM_MS = 2000
LED_LOST_FRAMES = 2

# 火焰分级参数，与 vision.VisionEngine.FLAME_RULE 保持同一口径。
FLAME_CONFIRM_CONFIDENCE = 0.6
FLAME_CONFIRM_MS = 1500
FLAME_CONFIRM_FRAMES = 3

# 第八轮事件状态机：detected → confirmed / recovered / false_positive / missed / ignored。
EVENT_STATUSES = ('detected', 'confirmed', 'recovered', 'false_positive', 'missed', 'ignored')
# 复核结论：observing 表示观察中，不终结事件。
REVIEW_OUTCOMES = ('confirmed', 'false_positive', 'missed', 'ignored', 'observing')
REVIEW_STATES = ('pending', 'observing', 'reviewed')
# 第七轮遗留状态与结论别名，读取时兼容，写入时归一到第八轮词表。
LEGACY_EVENT_STATUSES = ('changed', 'sustained', 'false_negative')
LEGACY_REVIEW_ALIASES = {'false_negative': 'missed'}

# 各事件类别的基准风险等级。
CATEGORY_RISK = {'flame': 'high', 'smoke': 'high', 'person': 'medium',
                 'device': 'medium', 'led': 'low', 'zone': 'low'}
RISK_LEVELS = ('low', 'medium', 'high')

# LED 阶段 → 分级词表：LED 事件复用同一套分级词，便于前端统一展示。
LED_STAGE_GRADE = {
    'unknown': 'unknown',
    'suspected_on': 'suspect',
    'suspected_off': 'suspect',
    'confirmed_on': 'confirmed',
    'confirmed_off': 'confirmed',
    'lost': 'recovered',
}

# 非火焰 / 非 LED 类别按可信度分档的阈值。
TRUST_CONFIRM_SCORE = 0.6

# 默认去重窗口（毫秒），与第七轮规则一致，可由调用方覆盖。
DEFAULT_MERGE_WINDOW_MS = 30000

# 媒体元数据中可能出现的二进制字段，详情接口一律剔除。
MEDIA_BINARY_KEYS = ('data', 'bytes', 'content', 'blob', 'payload')


class VisionConfidence:
    """视觉事件可信度与复核闭环。

    典型用法（推理流水线侧）：
        trust = VisionConfidence(store)
        trust.apply_trust(event, detection_context)   # 打分 + 阶段 + 分级 + 去重键
        trust.record_detection(scope, detection_context)  # 去重落库（不新增重复记录）

    所有方法都以调用方传入的检测数据为唯一输入；没有检测数据时，
    评分结果如实偏低（缺数据而不是补数据），状态机保持 unknown。
    """

    def __init__(self, store):
        if store is None:
            raise ValueError('缺少视觉状态存储')
        self.store = store
        self.merge_window_ms = DEFAULT_MERGE_WINDOW_MS

    # ---------- 通用工具 ----------
    @staticmethod
    def _context(context):
        """检测上下文必须是字典；None 视为空上下文。"""
        if context is None:
            return {}
        if not isinstance(context, dict):
            raise ValueError('检测上下文格式无效')
        return context

    @staticmethod
    def _text(value, name, limit=200, required=False):
        return vision.text(value, limit, required)

    @staticmethod
    def _confidence_of(event):
        """事件的代表置信度：优先第八轮可信度评分，其次第七轮检测置信度。"""
        score = event.get('confidenceScore')
        if score is None:
            score = event.get('confidence')
        try:
            return max(0.0, min(1.0, float(score)))
        except (TypeError, ValueError):
            return 0.0

    # ---------- 可信度评分 ----------
    def score(self, context):
        """综合七个因子给出 0..1 的可信度评分。

        因子：检测置信度、持续时长、目标面积占比、是否落在关注区域、
        历史同类事件频率、光照条件、相邻帧稳定性。
        返回 {'score': 0..1, 'factors': {因子: {'score', 'weight', 'value', 'note'}}}，
        每个因子都带一句简短中文说明；缺少数据时按中性计分并写明原因。
        """
        data = self._context(context)
        factors = {
            'confidence': self._factor_confidence(data),
            'duration': self._factor_duration(data),
            'areaRatio': self._factor_area(data),
            'regionMatch': self._factor_region(data),
            'light': self._factor_light(data),
            'historyRate': self._factor_history(data),
            'stability': self._factor_stability(data),
        }
        total = 0.0
        for factor in factors.values():
            total += factor['weight'] * factor['score']
        return {'score': round(max(0.0, min(1.0, total)), 4), 'factors': factors}

    @staticmethod
    def _factor_confidence(data):
        weight = FACTOR_WEIGHTS['confidence']
        if data.get('confidence') is None:
            return {'score': 0.0, 'weight': weight, 'value': None,
                    'note': '缺少检测置信度，无法据此判断'}
        value = vision.number(data.get('confidence'), '检测置信度', 0, 1, default=0)
        return {'score': round(value, 4), 'weight': weight, 'value': value,
                'note': '检测置信度 {:.2f}'.format(value)}

    @staticmethod
    def _factor_duration(data):
        weight = FACTOR_WEIGHTS['duration']
        raw = data.get('durationMs')
        if raw is None:
            raw = data.get('elapsedMs')
        value = vision.number(raw, '持续时长', 0, None, default=0)
        target = vision.number(data.get('durationTargetMs', 5000), '持续时长目标', 1, None,
                               default=5000)
        score = min(1.0, value / target)
        return {'score': round(score, 4), 'weight': weight, 'value': value,
                'note': '已持续 {:.0f} 毫秒（参考 {:.0f} 毫秒）'.format(value, target)}

    @staticmethod
    def _factor_area(data):
        weight = FACTOR_WEIGHTS['areaRatio']
        ratio = data.get('areaRatio')
        if ratio is None:
            bbox = data.get('bbox')
            width = data.get('frameWidth')
            height = data.get('frameHeight')
            if isinstance(bbox, dict) and width and height:
                try:
                    area = float(bbox.get('w') or 0) * float(bbox.get('h') or 0)
                    ratio = area / (float(width) * float(height))
                except (TypeError, ValueError, ZeroDivisionError):
                    ratio = None
        if ratio is None:
            return {'score': 0.5, 'weight': weight, 'value': None,
                    'note': '缺少目标面积信息，按中性计分'}
        ratio = vision.number(ratio, '目标面积占比', 0, 1, default=0)
        target = vision.number(data.get('areaTargetRatio', 0.05), '目标面积占比阈值', 0.0001, 1,
                               default=0.05)
        score = min(1.0, ratio / target)
        return {'score': round(score, 4), 'weight': weight, 'value': round(ratio, 6),
                'note': '目标占画面 {:.2%}（参考 {:.2%}）'.format(ratio, target)}

    @staticmethod
    def _factor_region(data):
        weight = FACTOR_WEIGHTS['regionMatch']
        value = data.get('inWatchRegion')
        if value is None:
            value = data.get('regionMatched')
        if value is None:
            return {'score': 0.5, 'weight': weight, 'value': None,
                    'note': '未提供关注区域信息，按中性计分'}
        if bool(value):
            return {'score': 1.0, 'weight': weight, 'value': True,
                    'note': '目标落在关注区域内'}
        return {'score': 0.2, 'weight': weight, 'value': False,
                'note': '目标不在关注区域内'}

    @staticmethod
    def _factor_light(data):
        weight = FACTOR_WEIGHTS['light']
        if data.get('brightness') is None:
            return {'score': 0.5, 'weight': weight, 'value': None,
                    'note': '缺少亮度信息，无法判定光照条件'}
        brightness = vision.number(data.get('brightness'), '亮度', 0, 1, default=0)
        if brightness < LIGHT_MIN:
            score = brightness / LIGHT_MIN
            note = '画面过暗（亮度 {:.2f}），判定不可靠'.format(brightness)
        elif brightness > LIGHT_MAX:
            score = (1.0 - brightness) / (1.0 - LIGHT_MAX)
            note = '画面过曝（亮度 {:.2f}），判定不可靠'.format(brightness)
        else:
            score = 1.0
            note = '亮度 {:.2f} 处于可判定区间'.format(brightness)
        return {'score': round(max(0.0, min(1.0, score)), 4), 'weight': weight,
                'value': brightness, 'note': note}

    @staticmethod
    def _factor_history(data):
        weight = FACTOR_WEIGHTS['historyRate']
        count = vision.integer(data.get('historyCount', 0), '历史同类事件数', 0, 1000000, default=0)
        window = data.get('historyWindowMs')
        score = 1.0 / (1.0 + count * 0.5)
        if window:
            note = '近 {} 分钟内同类事件 {} 次，频率越高越可能是系统性误报'.format(
                int(window) // 60000, count)
        else:
            note = '历史同类事件 {} 次，频率越高越可能是系统性误报'.format(count)
        return {'score': round(score, 4), 'weight': weight, 'value': count, 'note': note}

    @staticmethod
    def _factor_stability(data):
        weight = FACTOR_WEIGHTS['stability']
        value = data.get('stable')
        if value is None:
            return {'score': 0.5, 'weight': weight, 'value': None,
                    'note': '缺少相邻帧稳定性数据，按中性计分'}
        if bool(value):
            return {'score': 1.0, 'weight': weight, 'value': True,
                    'note': '相邻帧判定稳定'}
        return {'score': 0.2, 'weight': weight, 'value': False,
                'note': '相邻帧判定不稳定'}

    # ---------- LED 状态机 ----------
    def led_stage(self, previous_stage, detection, elapsed_ms, stable):
        """LED 状态机：unknown → suspected_on/suspected_off → confirmed_on/confirmed_off → lost。

        - 无亮度信息（证据不足）时保持 unknown；
        - 显式 LED 状态与亮度互相矛盾（证据冲突）时转 lost；
        - 连续 LED_LOST_FRAMES 次无证据（连续丢失）时转 lost；
        - 疑似态需同时满足「持续时长 ≥ LED_CONFIRM_MS」与「相邻帧稳定」才升级为确认。

        detection 可带 ledState / brightness / missingCount / confirmMs /
        brightnessFloor；缺少 ledState 时按亮度与阈值推断。
        """
        previous = previous_stage or 'unknown'
        if previous not in vision.LED_STATES:
            previous = 'unknown'
        data = detection if isinstance(detection, dict) else {}
        elapsed = vision.number(elapsed_ms, '持续时长', 0, None, default=0)
        is_stable = bool(stable)

        led_state = data.get('ledState')
        if led_state is not None and led_state not in ('on', 'off'):
            raise ValueError('LED 状态无效')
        brightness = data.get('brightness')
        if brightness is not None:
            brightness = vision.number(brightness, '亮度', 0, 1, default=0)
        floor = vision.number(data.get('brightnessFloor', LED_BRIGHTNESS_FLOOR), '亮度阈值',
                              0, 1, default=LED_BRIGHTNESS_FLOOR)

        if led_state is not None and brightness is not None:
            implied = 'on' if brightness >= floor else 'off'
            if implied != led_state:
                # 证据冲突：显式状态与亮度互相矛盾，无法判断真实状态。
                return 'lost'

        if led_state is not None:
            current = led_state
        elif brightness is not None:
            current = 'on' if brightness >= floor else 'off'
        else:
            current = None

        suspected = 'suspected_on' if current == 'on' else 'suspected_off'
        confirmed = 'confirmed_on' if current == 'on' else 'confirmed_off'

        if current is None:
            missing = vision.integer(data.get('missingCount', data.get('lostFrames', 1)),
                                     '连续丢失次数', 0, 1000000, default=1)
            if previous == 'unknown':
                return 'unknown'
            if previous == 'lost':
                return 'lost'
            if missing >= LED_LOST_FRAMES:
                return 'lost'
            if previous in ('suspected_on', 'suspected_off'):
                # 证据不足且尚未确认，回到未知。
                return 'unknown'
            return previous

        if previous in ('confirmed_on', 'confirmed_off'):
            if previous == confirmed:
                return previous
            # 已确认状态发生翻转：重新进入疑似，等待再次确认。
            return suspected
        if previous in ('suspected_on', 'suspected_off'):
            if previous != suspected:
                # 候选状态翻转，丢弃旧候选。
                return suspected
            confirm_ms = vision.number(data.get('confirmMs', LED_CONFIRM_MS), '确认时长阈值',
                                       0, None, default=LED_CONFIRM_MS)
            if elapsed >= confirm_ms and is_stable:
                return confirmed
            return previous
        # unknown / lost 重新观测到目标：先进入疑似态。
        return suspected

    # ---------- 火焰分级 ----------
    def flame_grade(self, context):
        """火焰分级：suspect / sustained / confirmed / recovered / false_alarm。

        判定顺序（与第八轮约定一致）：
        1. 人工判误报 → false_alarm；
        2. 目标消失 → recovered；
        3. 置信度低于阈值或命中帧数不足（短暂命中）→ suspect；
        4. 持续但未达确认条件 → sustained；
        5. 满足确认条件（置信度、持续时长、命中帧数、区域匹配）→ confirmed。
        """
        data = self._context(context)
        outcome = data.get('reviewOutcome')
        if data.get('falseAlarm') is True or outcome in ('false_positive', 'false_alarm'):
            return 'false_alarm'
        if data.get('disappeared') is True or data.get('present') is False:
            return 'recovered'

        threshold = vision.number(data.get('confidenceThreshold', FLAME_CONFIRM_CONFIDENCE),
                                  '火焰置信度阈值', 0, 1, default=FLAME_CONFIRM_CONFIDENCE)
        min_ms = vision.number(data.get('minDurationMs', FLAME_CONFIRM_MS), '火焰持续时长阈值',
                               0, None, default=FLAME_CONFIRM_MS)
        frames = vision.integer(data.get('confirmFrames', FLAME_CONFIRM_FRAMES), '火焰确认帧数',
                                1, 100000, default=FLAME_CONFIRM_FRAMES)
        confidence = vision.number(data.get('confidence'), '检测置信度', 0, 1, default=0)
        raw_hits = data.get('hitCount')
        if raw_hits is None:
            raw_hits = data.get('frameCount')
        hits = vision.integer(raw_hits if raw_hits is not None else 1, '命中帧数', 0, 1000000,
                              default=1)
        duration = vision.number(data.get('durationMs'), '持续时长', 0, None, default=0)
        region = data.get('inWatchRegion')
        if region is None:
            region = data.get('regionMatched')

        if confidence < threshold or hits < frames:
            return 'suspect'
        if duration < min_ms:
            return 'sustained'
        if region is False:
            return 'sustained'
        return 'confirmed'

    # ---------- 去重去抖 ----------
    def dedup_key(self, camera_id, category, region_id, led_state=None):
        """同摄像头 + 同区域 + 同类别的去重键；LED 类别额外带上亮灭状态。"""
        camera = self._text(camera_id, '摄像头 ID', 96, True)
        kind = self._text(category, '事件类别', 40, True)
        region = self._text(region_id, '区域 ID', 64)
        led = self._text(led_state, 'LED 状态', 20)
        if kind != 'led':
            led = ''
        return '|'.join([camera, kind, region, led or '-'])

    def event_key(self, dedup_key, started_at):
        """事件键：同一次持续事件的去重键 + 起始时间派生，跨次复发自然区分。"""
        key = self._text(dedup_key, '去重键', 400, True)
        start = vision.integer(started_at, '事件开始时间', 0, 9999999999999, default=0)
        digest = hashlib.sha256('{}|{}'.format(key, start).encode('utf-8')).hexdigest()
        return digest[:16]

    def _event_key_of(self, event):
        """取事件去重键：优先事件自带 dedupKey，其次按事件字段现场推导。"""
        key = event.get('dedupKey')
        if key:
            return key
        return self.dedup_key(event.get('cameraId', ''), event.get('category', ''),
                              event.get('regionId', ''), event.get('ledState'))

    def should_merge(self, events, key, window_ms, now=None):
        """在可配置窗口内查找可合并事件，命中返回事件字典，未命中返回 None。

        合并条件：去重键相同，且
          - 事件仍在持续（没有结束时间）→ 始终可合并，只更新结束时间与持续时长；
          - 事件已结束 → 距最后一次活动不超过 window_ms 仍视为同一次事件。
        """
        if not isinstance(events, (list, tuple)):
            raise ValueError('事件列表格式无效')
        target = self._text(key, '去重键', 400, True)
        window = vision.integer(window_ms, '合并窗口', 0, 86400000, default=0)
        moment = vision.integer(now, '参考时间', 0, 9999999999999,
                                default=vision.now_ms()) if now is not None else vision.now_ms()
        for row in reversed(list(events)):
            if not isinstance(row, dict):
                continue
            if self._event_key_of(row) != target:
                continue
            ended = row.get('endedAt') or 0
            started = row.get('startedAt') or 0
            created = row.get('createdAt') or 0
            last = max(int(started or 0), int(ended or 0), int(created or 0))
            if not ended:
                return dict(row)
            if moment - last <= window:
                return dict(row)
        return None

    # ---------- 事件可信度落字段 ----------
    def apply_trust(self, event, context):
        """给事件补齐可信度字段并返回事件本身。

        写入 confidenceScore / grade / ledStage / riskLevel / dedupKey / eventKey。
        本方法只加工传入的事件对象，不擅自落库，由调用方决定何时保存。
        """
        if not isinstance(event, dict):
            raise ValueError('事件格式无效')
        data = self._context(context)
        scored = self.score(data)
        category = event.get('category') or data.get('category') or 'device'
        confidence_score = scored['score']

        led_stage = event.get('ledStage') or ''
        if category == 'led':
            led_stage = data.get('ledStage') or self.led_stage(
                data.get('previousStage') or 'unknown',
                self._led_detection(data),
                data.get('elapsedMs', 0),
                data.get('stable'))
            grade = LED_STAGE_GRADE.get(led_stage, 'suspect')
        elif category != 'flame':
            grade = 'confirmed' if confidence_score >= TRUST_CONFIRM_SCORE else 'suspect'
        else:
            grade = self.flame_grade(data)

        risk = data.get('riskLevel')
        if risk:
            risk = vision.choice(risk, RISK_LEVELS, '风险等级')
        else:
            risk = self._risk_level(category, grade)

        led_state = event.get('ledState') or data.get('ledState')
        dedup = self.dedup_key(event.get('cameraId', ''), category, event.get('regionId', ''),
                               led_state)
        event['confidenceScore'] = confidence_score
        event['grade'] = grade
        event['ledStage'] = led_stage
        event['riskLevel'] = risk
        event['dedupKey'] = dedup
        event['eventKey'] = self.event_key(dedup, event.get('startedAt') or 0)
        return event

    @staticmethod
    def _led_detection(data):
        """从检测上下文里取出 LED 判定所需的证据。"""
        detection = data.get('detection')
        result = dict(detection) if isinstance(detection, dict) else {}
        for key in ('ledState', 'brightness', 'missingCount', 'lostFrames', 'confirmMs',
                    'brightnessFloor'):
            if key in data and key not in result:
                result[key] = data[key]
        return result

    @staticmethod
    def _risk_level(category, grade):
        """风险等级：按类别取基准，再按分级微调。"""
        base = CATEGORY_RISK.get(category, 'medium')
        if grade == 'confirmed' and base == 'low':
            base = 'medium'
        if grade == 'suspect' and base == 'high':
            base = 'medium'
        return base

    # ---------- 去重落库（同一事件持续期间不新增记录） ----------
    def record_detection(self, scope, context):
        """把一次真实检测写入事件集合，并在去重窗口内合并到既有事件。

        命中同一次持续事件时只更新结束时间、持续时长、合并次数与可信度字段，
        不新增记录；未命中才新增一条事件记录。
        """
        data = self._context(context)
        category = self._text(data.get('category'), '事件类别', 40, True)
        camera_id = self._text(data.get('cameraId'), '摄像头 ID', 96, True)
        region_id = self._text(data.get('regionId'), '区域 ID', 64)
        if not region_id:
            # 与落库口径一致：上下文未指定区域时沿用摄像头登记区域，
            # 避免去重键与事件实际归属区域不一致。
            camera = self.store.find_camera_raw(camera_id)
            if camera is not None:
                region_id = camera.get('regionId', '') or ''
        led_state = data.get('ledState')
        dedup = self.dedup_key(camera_id, category, region_id, led_state)
        window = vision.integer(data.get('mergeWindowMs', self.merge_window_ms), '合并窗口',
                                0, 86400000, default=self.merge_window_ms)
        existing = self.should_merge(self.store.data['events'], dedup, window,
                                     now=data.get('now'))
        if existing is not None:
            stored = next((row for row in self.store.data['events']
                           if row.get('id') == existing.get('id')), None)
            if stored is not None:
                with self.store.lock:
                    trust_context = dict(data)
                    ended = data.get('endedAt')
                    if ended is not None:
                        ended = vision.integer(ended, '结束时间', 0, 9999999999999, default=0)
                        stored['endedAt'] = max(stored.get('endedAt', 0) or 0, ended)
                    started = stored.get('startedAt') or 0
                    stored['durationMs'] = max(0, (stored.get('endedAt') or 0) - started)
                    stored['mergedCount'] = (stored.get('mergedCount') or 0) + 1
                    # 持续时长与命中帧数按累计值计分：同一次事件的多次命中
                    # 不应该让「持续」回退成「短暂命中」。
                    if stored.get('durationMs'):
                        trust_context['durationMs'] = stored['durationMs']
                    if data.get('hitCount') is not None:
                        trust_context['hitCount'] = (stored.get('hitCount') or 0) + \
                            vision.integer(data.get('hitCount'), '命中帧数', 0, 1000000)
                    if data.get('frameCount') is not None:
                        trust_context['frameCount'] = (stored.get('frameCount') or 0) + \
                            vision.integer(data.get('frameCount'), '帧数', 0, 1000000)
                    stored['hitCount'] = trust_context.get('hitCount', stored.get('hitCount', 0))
                    self.apply_trust(stored, trust_context)
                    self.store.save('events')
                self.store.audit(scope, 'vision_event_merge', stored['id'], 'merged')
                return vision.public(stored)

        payload = {
            'cameraId': camera_id,
            'category': category,
            'regionId': region_id,
            'ledState': led_state,
            'confidence': data.get('confidence', 0),
            'bbox': data.get('bbox'),
            'startedAt': data.get('startedAt', data.get('now', vision.now_ms())),
            'endedAt': data.get('endedAt', 0),
            'modelId': data.get('modelId', ''),
            'notes': data.get('notes', ''),
        }
        created = self.store.add_event(scope, payload)
        stored = next((row for row in self.store.data['events']
                       if row.get('id') == created.get('id')), None)
        if stored is not None:
            with self.store.lock:
                if data.get('hitCount') is not None:
                    stored['hitCount'] = vision.integer(data.get('hitCount'), '命中帧数',
                                                        0, 1000000, default=0)
                if data.get('frameCount') is not None:
                    stored['frameCount'] = vision.integer(data.get('frameCount'), '帧数',
                                                          0, 1000000, default=0)
                self.apply_trust(stored, data)
                self.store.save('events')
        return vision.public(stored if stored is not None else created)

    # ---------- 事件查询与详情 ----------
    @staticmethod
    def _filter_text(filters, key, limit=96):
        value = filters.get(key)
        if value is None or value == '':
            return ''
        if not isinstance(value, str):
            raise ValueError(key + ' 过滤条件格式无效')
        return vision.text(value, limit)

    def list_events(self, scope, filters=None):
        """按账户范围查询事件，支持状态、类别、摄像头、分级、风险与置信度过滤。"""
        data = self._context(filters)
        rows = self.store.visible('events', scope)
        status = self._filter_text(data, 'status')
        if status:
            if status not in EVENT_STATUSES + LEGACY_EVENT_STATUSES:
                raise ValueError('事件状态无效')
            rows = [row for row in rows if row.get('status') == status]
        category = self._filter_text(data, 'category', 40)
        if category:
            if category not in vision.EVENT_CATEGORIES:
                raise ValueError('事件类别无效')
            rows = [row for row in rows if row.get('category') == category]
        camera_id = self._filter_text(data, 'cameraId')
        if camera_id:
            rows = [row for row in rows if row.get('cameraId') == camera_id]
        grade = self._filter_text(data, 'grade', 40)
        if grade:
            rows = [row for row in rows if row.get('grade') == grade]
        risk = self._filter_text(data, 'riskLevel', 20)
        if risk:
            rows = [row for row in rows if row.get('riskLevel') == risk]
        if data.get('minConfidence') is not None:
            minimum = vision.number(data.get('minConfidence'), '最低置信度', 0, 1)
            rows = [row for row in rows if self._confidence_of(row) >= minimum]
        limit = vision.integer(data.get('limit', 100), '返回条数', 1, 500, default=100)
        rows = sorted(rows, key=lambda row: row.get('createdAt', 0), reverse=True)[:limit]
        return [vision.public(row) for row in rows]

    def event_detail(self, scope, event_id):
        """事件详情：事件本体 + 复核记录 + 媒体元数据（不含文件字节）。"""
        event = self.store.find('events', event_id, scope)
        reviews = [row for row in self.store.visible('review_records', scope)
                   if row.get('eventId') == event.get('id')]
        reviews.sort(key=lambda row: row.get('at', 0), reverse=True)
        media = [row for row in self.store.visible('event_media', scope)
                 if row.get('eventId') == event.get('id')]
        media.sort(key=lambda row: row.get('createdAt', 0))
        result = vision.public(event)
        result['reviews'] = [vision.public(row) for row in reviews]
        result['media'] = []
        for item in media:
            entry = {key: vision.public(value) for key, value in item.items()
                     if key not in MEDIA_BINARY_KEYS}
            result['media'].append(entry)
        return result

    def update_status(self, scope, event_id, status, note=''):
        """事件状态机更新：detected / confirmed / recovered / false_positive / missed / ignored。

        同步 reviewState（detected → pending，其余终态 → reviewed）并写平台审计。
        """
        target = vision.choice(status, EVENT_STATUSES, '事件状态')
        note = self._text(note, '备注', 1000)
        event = self.store.find('events', event_id, scope)
        with self.store.lock:
            event['status'] = target
            event['reviewState'] = 'pending' if target == 'detected' else 'reviewed'
            if note:
                event['notes'] = note
            self.store.save('events')
        self.store.audit(scope, 'vision_event_status', event['id'], target)
        return vision.public(event)

    # ---------- 人工复核闭环 ----------
    def review_queue(self, scope, filters=None):
        """待复核事件：未复核（pending）或观察中（observing），最新在前。"""
        data = self._context(filters)
        rows = [row for row in self.store.visible('events', scope)
                if row.get('reviewState') in (None, 'pending', 'observing')]
        if data.get('category'):
            rows = [row for row in rows if row.get('category') == data.get('category')]
        if data.get('cameraId'):
            rows = [row for row in rows if row.get('cameraId') == data.get('cameraId')]
        if data.get('riskLevel'):
            rows = [row for row in rows if row.get('riskLevel') == data.get('riskLevel')]
        if data.get('status'):
            rows = [row for row in rows if row.get('status') == data.get('status')]
        if data.get('minConfidence') is not None:
            minimum = vision.number(data.get('minConfidence'), '最低置信度', 0, 1)
            rows = [row for row in rows if self._confidence_of(row) >= minimum]
        limit = vision.integer(data.get('limit', 100), '返回条数', 1, 500, default=100)
        rows = sorted(rows, key=lambda row: row.get('createdAt', 0), reverse=True)[:limit]
        return [vision.public(row) for row in rows]

    def submit_review(self, scope, event_id, outcome, note='', into_training=False):
        """写一条人工复核记录并回写事件 reviewState 与 status，形成闭环。

        outcome ∈ confirmed / false_positive / missed / ignored / observing；
        observing 只把事件置为观察中，其余结论同时推进事件状态机。
        """
        decision = vision.choice(outcome, REVIEW_OUTCOMES, '复核结论')
        note = self._text(note, '复核备注', 1000)
        if not isinstance(into_training, bool):
            raise ValueError('是否进入训练集必须是布尔值')
        event = self.store.find('events', event_id, scope)
        record = {
            'id': uuid4().hex[:12],
            'ownerUserId': event.get('ownerUserId', ''),
            'eventId': event['id'],
            'outcome': decision,
            'reviewer': (scope or {}).get('name', ''),
            'reviewerUserId': (scope or {}).get('userId', ''),
            'note': note,
            'intoTraining': into_training,
            'modelId': event.get('modelId', ''),
            'category': event.get('category', ''),
            'cameraId': event.get('cameraId', ''),
            'at': vision.now_ms(),
        }
        with self.store.lock:
            if decision == 'observing':
                event['reviewState'] = 'observing'
            else:
                event['reviewState'] = 'reviewed'
                event['status'] = decision
            if note:
                event['notes'] = note
            event['reviewedAt'] = record['at']
            event['reviewedBy'] = record['reviewer']
            self.store.data['review_records'].append(record)
            self.store.save('review_records')
            self.store.save('events')
        self.store.audit(scope, 'vision_event_review', event['id'], decision)
        return vision.public(event)

    def training_set(self, scope):
        """被标记为进入训练集的复核记录。"""
        rows = [row for row in self.store.visible('review_records', scope)
                if row.get('intoTraining')]
        rows.sort(key=lambda row: row.get('at', 0), reverse=True)
        return [vision.public(row) for row in rows]

    # ---------- 误报率 / 漏报率统计 ----------
    def statistics(self, scope):
        """按 modelId / category / cameraId 三个维度统计误报率与漏报率。

        误报率 = 人工判定误报（含 false_alarm 分级）数 / 事件总数；
        漏报率 = 人工判定漏报数 / 事件总数；
        平均分 = 事件代表置信度均值；任一分母为 0 时对应比率返回 0。
        """
        events = self.store.visible('events', scope)
        buckets = {'byModel': {}, 'byCategory': {}, 'byCamera': {}}
        for event in events:
            model = event.get('modelId') or 'unknown'
            category = event.get('category') or 'unknown'
            camera = event.get('cameraId') or 'unknown'
            for key, dimension in (('byModel', model), ('byCategory', category),
                                   ('byCamera', camera)):
                bucket = buckets[key].setdefault(dimension, {
                    'total': 0, 'confirmed': 0, 'falsePositive': 0, 'missed': 0,
                    'confidenceSum': 0.0,
                })
                bucket['total'] += 1
                bucket['confidenceSum'] += self._confidence_of(event)
                status = event.get('status')
                grade = event.get('grade')
                if status == 'confirmed' or grade == 'confirmed':
                    bucket['confirmed'] += 1
                if status in ('false_positive', 'false_negative') or grade == 'false_alarm':
                    bucket['falsePositive'] += 1
                if status == 'missed':
                    bucket['missed'] += 1
        result = {}
        for key, bucket in buckets.items():
            rows = {}
            for dimension, bucket in bucket.items():
                total = bucket['total']
                rows[dimension] = {
                    'total': total,
                    'confirmed': bucket['confirmed'],
                    'falsePositive': bucket['falsePositive'],
                    'missed': bucket['missed'],
                    'falsePositiveRate': round(bucket['falsePositive'] / total, 4) if total else 0,
                    'falseNegativeRate': round(bucket['missed'] / total, 4) if total else 0,
                    'avgConfidence': round(bucket['confidenceSum'] / total, 4) if total else 0,
                }
            result[key] = rows
        # 维度名按契约给出（modelId / category / cameraId），
        # 同时保留 byX 别名，方便接口层按任一口径取用。
        result['modelId'] = result['byModel']
        result['category'] = result['byCategory']
        result['cameraId'] = result['byCamera']
        return result
