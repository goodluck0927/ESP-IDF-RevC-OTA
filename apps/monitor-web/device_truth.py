"""第八轮：设备真实状态视图。

把「继电器回报」「传感器读数」「视觉识别结果」「现场人工复核」合并成同一个
设备状态视图，用于回答一个现场最常见的问题：

    面板说灯是开的，视觉说灯是关的，到底信谁？

设计约束：
- 只读。真实状态视图不写任何集合，不下发任何控制命令；
- 视觉结论必须来自真实的视觉事件（inference 或人工导入），没有事件时状态为
  unknown 而不是猜测；
- 人工复核结论优先于模型结论：被标记为误报的事件不参与一致性判定；
- 传感器阈值是「出厂默认口径」，在返回里如实说明来源，管理员可在规则里覆盖；
- 子用户只看得到自己名下设备，管理员可见全部。
"""
from copy import deepcopy
import time


UNITS = {
    'temperature': '°C',
    'humidity': '%',
    'illuminance': 'lx',
    'co2': 'ppm',
    'soil_temperature': '°C',
    'soil_moisture': '%',
}

# 出厂默认阈值口径：低于 low 或高于 high 视为越界。
# 返回结果里会带上 thresholdSource='default'，避免让人误以为是现场标定值。
DEFAULT_THRESHOLDS = {
    'temperature': {'low': 5, 'high': 35},
    'humidity': {'low': 15, 'high': 95},
    'illuminance': {'low': 0, 'high': 30000},
    'co2': {'low': 0, 'high': 1500},
    'soil_temperature': {'low': 5, 'high': 35},
    'soil_moisture': {'low': 20, 'high': 90},
}

FIELD_LABELS = {
    'temperature': '温度',
    'humidity': '湿度',
    'illuminance': '光照',
    'co2': '二氧化碳',
    'soil_temperature': '土壤温度',
    'soil_moisture': '土壤湿度',
}

# 视觉结论的有效期：超过这个时间没有新事件，就不再用于一致性判定。
VISION_FRESH_MS = 5 * 60 * 1000
# 复核结论的优先级高于模型结论：误报 / 忽略的事件不参与判定。
DISQUALIFYING_REVIEWS = ('false_positive', 'ignored')


def now_ms():
    return int(time.time() * 1000)


class DeviceTruth:
    """合并四类证据的设备真实状态视图。"""

    def __init__(self, store, runtime, platform=None):
        self.store = store
        self.runtime = runtime
        self.platform = platform

    # ---------- 取数 ----------
    def _snapshot(self, scope):
        """运行时快照：断线或异常时返回空结构，不影响监控主链路。"""
        try:
            return self.runtime.snapshot(scope) or {}
        except Exception:
            return {}

    def _cameras(self, scope):
        try:
            return self.store.visible('cameras', scope)
        except Exception:
            return []

    def _events(self, scope, category=None):
        try:
            rows = self.store.visible('events', scope)
        except Exception:
            return []
        if category:
            rows = [row for row in rows if row.get('category') == category]
        return rows

    def _reviews(self, scope):
        try:
            return self.store.visible('reviews', scope)
        except Exception:
            return []

    def _review_records(self, scope):
        try:
            return self.store.visible('review_records', scope)
        except Exception:
            return []

    @staticmethod
    def _review_index(reviews, records):
        """合并第七轮 reviews 与第八轮 review_records，按事件 ID 索引。"""
        index = {}
        for row in reviews:
            index[row.get('eventId')] = {
                'outcome': row.get('decision', ''),
                'reviewer': row.get('actor', ''),
                'note': row.get('note', ''),
                'at': row.get('at', 0),
                'intoTraining': False,
            }
        for row in records:
            event_id = row.get('eventId')
            if not event_id:
                continue
            index[event_id] = {
                'outcome': row.get('outcome', ''),
                'reviewer': row.get('reviewer', ''),
                'note': row.get('note', ''),
                'at': row.get('at', 0),
                'intoTraining': bool(row.get('intoTraining')),
            }
        # 第八轮记录后写入时覆盖旧索引；同一来源按时间保留最新，避免旧复核遮蔽新结论。
        for event_id, record in list(index.items()):
            sources = [row for row in reviews if row.get('eventId') == event_id]
            sources += [row for row in records if row.get('eventId') == event_id]
            latest = max(sources, key=lambda row: int(row.get('at') or row.get('createdAt') or 0),
                         default=None)
            if latest is not None:
                index[event_id] = {
                    'outcome': latest.get('outcome', latest.get('decision', '')),
                    'reviewer': latest.get('reviewer', latest.get('actor', '')),
                    'note': latest.get('note', ''),
                    'at': latest.get('at', latest.get('createdAt', 0)),
                    'intoTraining': bool(latest.get('intoTraining')),
                }
        return index

    def _rules(self, scope):
        """规则快照：用于把传感器字段绑定到目标设备（规则里的 target 就是设备角色）。"""
        try:
            payload = self.runtime.rules_payload(scope) or {}
        except Exception:
            return []
        return payload.get('rules') or []

    # ---------- 绑定 ----------
    @staticmethod
    def _bind(camera, device):
        """摄像头与设备的绑定方式。

        只有在摄像头显式登记了 deviceRole 时才认为是可靠绑定；
        同区域只作为「候选关联」返回，不参与一致性判定，
        避免区域名相同就误报状态不一致。
        """
        explicit = str(camera.get('deviceRole') or '').strip()
        if explicit and explicit == str(device.get('role') or ''):
            return 'explicit'
        return 'none'

    def _cameras_for(self, cameras, device):
        bound, candidates = [], []
        region = str(device.get('region') or '').strip()
        for camera in cameras:
            if self._bind(camera, device) == 'explicit':
                bound.append(camera)
            elif region and str(camera.get('regionId') or '') == region:
                candidates.append(camera)
        return bound, candidates

    # ---------- 视觉结论 ----------
    def _vision_state(self, events, review_index, cameras):
        """从视觉事件中提取该设备最新且可信的 LED 结论。"""
        bound_ids = {camera.get('id') for camera in cameras}
        latest = None
        for event in events:
            if event.get('category') != 'led':
                continue
            if not bound_ids:
                continue
            if bound_ids and event.get('cameraId') not in bound_ids:
                continue
            review = review_index.get(event.get('id')) or {}
            if review.get('outcome') in DISQUALIFYING_REVIEWS:
                continue
            if latest is None or event.get('createdAt', 0) > latest.get('createdAt', 0):
                latest = event
        if latest is None:
            return {'state': None, 'stage': 'unknown', 'confidence': 0, 'eventId': '',
                    'modelId': '', 'modelVersion': '', 'ruleId': '', 'at': 0,
                    'reviewOutcome': '', 'reviewer': '', 'cameraId': '', 'cameraName': ''}
        review = review_index.get(latest.get('id')) or {}
        state = latest.get('ledState')
        if state == 'on':
            stage = 'confirmed_on'
        elif state == 'off':
            stage = 'confirmed_off'
        else:
            stage = latest.get('ledStage') or 'unknown'
        return {
            'state': state,
            'stage': stage,
            'confidence': latest.get('confidenceScore', latest.get('confidence', 0)) or 0,
            'eventId': latest.get('id', ''),
            'modelId': latest.get('modelId', ''),
            'modelVersion': latest.get('modelVersion', ''),
            'ruleId': latest.get('ruleId', ''),
            'at': latest.get('createdAt', 0),
            'reviewOutcome': review.get('outcome', ''),
            'reviewer': review.get('reviewer', ''),
            'cameraId': latest.get('cameraId', ''),
            'cameraName': latest.get('cameraName', ''),
        }

    # ---------- 传感器 ----------
    def _sensor_context(self, snapshot, rules, device):
        """按规则绑定把传感器读数挂到设备上，并标记越界项。"""
        role = device.get('role')
        wanted = {}
        for rule in rules:
            if str(rule.get('target') or '') != str(role or ''):
                continue
            field = rule.get('sensor')
            if not field:
                continue
            wanted.setdefault(field, []).append(rule)
        rows = []
        for sensor in snapshot.get('sensors') or []:
            readings = sensor.get('readings') or {}
            for field, value in readings.items():
                if field not in wanted:
                    continue
                bounds = DEFAULT_THRESHOLDS.get(field) or {}
                anomalous = False
                threshold = None
                if value is None:
                    quality = 'missing'
                else:
                    quality = 'good' if sensor.get('fresh') else 'stale'
                    if 'low' in bounds and value < bounds['low']:
                        anomalous, threshold = True, bounds['low']
                    elif 'high' in bounds and value > bounds['high']:
                        anomalous, threshold = True, bounds['high']
                rows.append({
                    'sensorId': sensor.get('id', ''),
                    'field': field,
                    'label': FIELD_LABELS.get(field, field),
                    'value': value,
                    'unit': UNITS.get(field, ''),
                    'anomalous': anomalous,
                    'quality': quality,
                    'threshold': threshold,
                    'thresholdSource': 'default',
                    'ruleIds': [rule.get('id', '') for rule in wanted[field]],
                    'at': sensor.get('seen', 0),
                })
        return rows

    # ---------- 一致性 ----------
    @staticmethod
    def _consistency(relay_state, relay_fresh, vision, cameras):
        """继电器回报与视觉识别的一致性判定。"""
        if not cameras:
            return {'status': 'unknown',
                    'reason': '该设备没有登记绑定摄像头，无法做控制与实际状态比对。'}
        if relay_state not in ('on', 'off'):
            return {'status': 'unknown', 'reason': '继电器当前没有有效回报状态。'}
        if not relay_fresh:
            return {'status': 'unknown', 'reason': '继电器回报已过期，暂不参与比对。'}
        if not vision.get('state'):
            return {'status': 'unknown', 'reason': '没有可用的视觉识别结论，暂不参与比对。'}
        if not vision.get('at'):
            return {'status': 'unknown', 'reason': '视觉结论没有时间戳，暂不参与比对。'}
        if vision.get('at') < now_ms() - VISION_FRESH_MS:
            return {'status': 'unknown', 'reason': '视觉结论已超过有效期，需要重新识别。'}
        if vision.get('reviewOutcome') in DISQUALIFYING_REVIEWS:
            return {'status': 'unknown', 'reason': '视觉结论已被人工判为误报，不参与比对。'}
        if vision['state'] == relay_state:
            return {'status': 'consistent',
                    'reason': '继电器回报与视觉识别一致（' + relay_state + '）。'}
        return {
            'status': 'mismatch',
            'reason': ('控制与实际状态不一致：继电器回报为 ' + relay_state
                       + '，视觉识别为 ' + str(vision.get('state'))
                       + '（置信度 ' + str(round(float(vision.get('confidence') or 0), 3)) + '）。'),
        }

    # ---------- 风险 ----------
    def _risk(self, events, review_index, cameras, sensors, consistency):
        """风险等级：火焰视觉事件 + 传感器同时异常时升级。"""
        reasons = []
        score = 0.0
        bound_ids = {camera.get('id') for camera in cameras}
        flame_events = []
        for event in events:
            if event.get('category') != 'flame':
                continue
            if not bound_ids:
                continue
            if bound_ids and event.get('cameraId') not in bound_ids:
                continue
            review = review_index.get(event.get('id')) or {}
            if review.get('outcome') in DISQUALIFYING_REVIEWS:
                continue
            flame_events.append((event, review))
        abnormal = [row for row in sensors if row.get('anomalous')]
        for event, review in flame_events:
            grade = event.get('grade') or ('confirmed' if event.get('status') == 'confirmed' else 'suspect')
            if grade in ('confirmed', 'sustained'):
                score += 0.5
                reasons.append('视觉确认火焰事件 ' + str(event.get('id', ''))
                               + '（等级 ' + str(grade) + '）')
            else:
                score += 0.2
                reasons.append('视觉疑似火焰事件 ' + str(event.get('id', '')) + '（等级 suspect）')
            if abnormal:
                score += 0.3
                reasons.append('同时存在传感器越界读数 '
                               + '、'.join(row['label'] + ' ' + str(row['value']) for row in abnormal))
            if review.get('outcome') == 'confirmed':
                score += 0.1
                reasons.append('已由人工复核确认为真实事件')
        if consistency.get('status') == 'mismatch':
            score += 0.2
            reasons.append(consistency.get('reason', ''))
        if score >= 0.8:
            level = 'high'
        elif score >= 0.4:
            level = 'medium'
        else:
            level = 'low'
        return {'level': level, 'score': round(min(score, 1.0), 3), 'reasons': reasons}

    # ---------- 对外 ----------
    def device_truth(self, scope, role):
        """单个设备的真实状态视图。"""
        snapshot = self._snapshot(scope)
        devices = [item for item in (snapshot.get('devices') or [])
                   if str(item.get('role')) == str(role)]
        if not devices:
            raise LookupError('设备不存在或不在可见范围内')
        device = devices[0]
        cameras = self._cameras(scope)
        bound, candidates = self._cameras_for(cameras, device)
        events = self._events(scope)
        review_index = self._review_index(self._reviews(scope), self._review_records(scope))
        rules = self._rules(scope)
        vision = self._vision_state(events, review_index, bound)
        relay_state = device.get('state')
        relay_fresh = bool(device.get('fresh'))
        consistency = self._consistency(relay_state, relay_fresh, vision, bound)
        sensors = self._sensor_context(snapshot, rules, device)
        risk = self._risk(events, review_index, bound, sensors, consistency)
        related = []
        for event in events:
            if bound and event.get('cameraId') not in {camera.get('id') for camera in bound}:
                continue
            if not bound and not candidates:
                continue
            review = review_index.get(event.get('id')) or {}
            related.append({
                'id': event.get('id', ''),
                'category': event.get('category', ''),
                'status': event.get('status', ''),
                'grade': event.get('grade', ''),
                'confidence': event.get('confidenceScore', event.get('confidence', 0)) or 0,
                'cameraId': event.get('cameraId', ''),
                'cameraName': event.get('cameraName', ''),
                'modelId': event.get('modelId', ''),
                'modelVersion': event.get('modelVersion', ''),
                'ruleId': event.get('ruleId', ''),
                'startedAt': event.get('startedAt', 0),
                'endedAt': event.get('endedAt', 0),
                'durationMs': event.get('durationMs', 0),
                'reviewOutcome': review.get('outcome', ''),
                'reviewer': review.get('reviewer', ''),
                'createdAt': event.get('createdAt', 0),
            })
        related.sort(key=lambda row: row.get('createdAt', 0), reverse=True)
        return {
            'role': device.get('role', ''),
            'name': device.get('name', ''),
            'region': device.get('region', ''),
            'location': device.get('location', ''),
            'ownerUserId': device.get('ownerUserId', ''),
            'relay': {
                'state': relay_state if relay_state in ('on', 'off') else None,
                'connected': bool(device.get('connected')),
                'fresh': relay_fresh,
                'reportedAt': device.get('seen') or 0,
            },
            'vision': vision,
            'cameras': [
                {'id': camera.get('id', ''), 'name': camera.get('name', ''),
                 'status': camera.get('status', ''), 'enabled': camera.get('enabled', True),
                 'deviceRole': camera.get('deviceRole', ''),
                 'binding': self._bind(camera, device)}
                for camera in bound
            ],
            'candidateCameras': [
                {'id': camera.get('id', ''), 'name': camera.get('name', ''),
                 'regionId': camera.get('regionId', ''), 'binding': 'region'}
                for camera in candidates
            ],
            'consistency': consistency,
            'sensors': sensors,
            'risk': risk,
            'events': related[:20],
            'updatedAt': now_ms(),
        }

    def overview(self, scope):
        """全部可见设备的真实状态视图与摘要。"""
        snapshot = self._snapshot(scope)
        cameras = self._cameras(scope)
        events = self._events(scope)
        review_index = self._review_index(self._reviews(scope), self._review_records(scope))
        rules = self._rules(scope)
        rows = []
        for device in snapshot.get('devices') or []:
            bound, candidates = self._cameras_for(cameras, device)
            vision = self._vision_state(events, review_index, bound)
            relay_state = device.get('state')
            relay_fresh = bool(device.get('fresh'))
            consistency = self._consistency(relay_state, relay_fresh, vision, bound)
            sensors = self._sensor_context(snapshot, rules, device)
            risk = self._risk(events, review_index, bound, sensors, consistency)
            rows.append({
                'role': device.get('role', ''),
                'name': device.get('name', ''),
                'region': device.get('region', ''),
                'ownerUserId': device.get('ownerUserId', ''),
                'relayState': relay_state if relay_state in ('on', 'off') else None,
                'relayFresh': relay_fresh,
                'visionState': vision.get('state'),
                'visionStage': vision.get('stage'),
                'visionConfidence': vision.get('confidence'),
                'visionEventId': vision.get('eventId'),
                'modelVersion': vision.get('modelVersion'),
                'reviewOutcome': vision.get('reviewOutcome'),
                'consistency': consistency.get('status'),
                'consistencyReason': consistency.get('reason', ''),
                'riskLevel': risk.get('level'),
                'riskReasons': risk.get('reasons', []),
                'sensorAnomalies': sum(1 for item in sensors if item.get('anomalous')),
                'boundCameraCount': len(bound),
                'candidateCameraCount': len(candidates),
            })
        rows.sort(key=lambda row: (row.get('consistency') != 'mismatch',
                                    row.get('riskLevel') != 'high',
                                    row.get('role', '')))
        summary = {
            'deviceTotal': len(rows),
            'mismatch': sum(1 for row in rows if row.get('consistency') == 'mismatch'),
            'consistent': sum(1 for row in rows if row.get('consistency') == 'consistent'),
            'unknown': sum(1 for row in rows if row.get('consistency') == 'unknown'),
            'highRisk': sum(1 for row in rows if row.get('riskLevel') == 'high'),
            'mediumRisk': sum(1 for row in rows if row.get('riskLevel') == 'medium'),
        }
        return {'devices': rows, 'summary': summary, 'generatedAt': now_ms()}

    def inconsistencies(self, scope):
        """只返回控制与实际状态不一致的设备。"""
        return [row for row in self.overview(scope)['devices']
                if row.get('consistency') == 'mismatch']

    def public(self, value):
        return deepcopy(value)
