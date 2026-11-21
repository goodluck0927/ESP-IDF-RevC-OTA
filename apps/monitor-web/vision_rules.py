"""第八轮：视觉规则链。

规则链可以引用视觉条件（摄像头 / 区域 / 类别 / 最小置信度 / 最小持续时间 /
事件等级），并与设备状态、传感器读数组合。高风险联动（直接下发继电器控制）
强制要求冷却时间、幂等键与设备回报确认，缺一不可。

设计约束：
- 规则只做「匹配与评估」，不下发任何设备命令。真正的联动由平台侧的
  自动化执行器负责，本模块负责给出明确的命中结论、冷却判断与幂等键；
- 评估是只读的：dry-run 评估不写规则状态，只有显式 confirm 才记录触发。
- 所有记录按 ownerUserId 隔离，子用户看不到别人的规则。
"""
from copy import deepcopy
import hashlib
import time
from uuid import uuid4


EVENT_CATEGORIES = ('led', 'flame', 'person', 'smoke', 'device', 'zone')
GRADES = ('suspect', 'sustained', 'confirmed', 'recovered', 'false_alarm')
ACTION_KINDS = ('alert', 'ticket', 'record', 'relay')
OPERATORS = ('gt', 'gte', 'lt', 'lte', 'eq')
SENSOR_FIELDS = ('temperature', 'humidity', 'illuminance', 'co2',
                 'soil_temperature', 'soil_moisture')
COLLECTION = 'vision_rules'

MAX_RULES = 200
MIN_COOLDOWN_MS = 1000
DEFAULT_COOLDOWN_MS = 300000


def now_ms():
    return int(time.time() * 1000)


def _text(value, limit=200, required=False):
    if value is None:
        value = ''
    if not isinstance(value, str):
        raise ValueError('文本字段格式无效')
    value = value.strip()
    if required and not value:
        raise ValueError('请填写必填字段')
    if len(value) > limit:
        raise ValueError('文本长度不能超过 ' + str(limit) + ' 个字符')
    return value


def _number(value, name, minimum=None, maximum=None, default=None):
    if value is None or value == '':
        if default is None:
            raise ValueError('请填写' + name)
        value = default
    if isinstance(value, bool):
        raise ValueError(name + '格式无效')
    try:
        result = float(value)
    except (TypeError, ValueError) as error:
        raise ValueError(name + '格式无效') from error
    if minimum is not None and result < minimum:
        raise ValueError(name + '超出允许范围')
    if maximum is not None and result > maximum:
        raise ValueError(name + '超出允许范围')
    return result


def _integer(value, name, minimum=0, maximum=10000000000000, default=None):
    result = _number(value, name, minimum, maximum, default)
    if result != int(result):
        raise ValueError(name + '必须是整数')
    return int(result)


def _string_list(value, limit=32, item_limit=96):
    if value is None or value == '':
        return []
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, (list, tuple)):
        raise ValueError('列表字段格式无效')
    items = []
    for item in value:
        if not isinstance(item, str):
            raise ValueError('列表字段格式无效')
        item = item.strip()[:item_limit]
        if item and item not in items:
            items.append(item)
    if len(items) > limit:
        raise ValueError('列表项过多')
    return items


class VisionRules:
    """视觉规则链的存储与评估。"""

    def __init__(self, store, runtime=None):
        self.store = store
        self.runtime = runtime

    # ---------- 存储 ----------
    def _rows(self):
        if COLLECTION not in self.store.data:
            self.store.data[COLLECTION] = []
        return self.store.data[COLLECTION]

    def _visible(self, scope):
        try:
            return [row for row in self._rows()
                    if not row.get('deletedAt') and self.store.owns(scope, row)]
        except Exception:
            return []

    def _find(self, scope, rule_id):
        for row in self._rows():
            if row.get('id') == rule_id and not row.get('deletedAt'):
                if not self.store.owns(scope, row):
                    raise PermissionError('无权查看该规则')
                return row
        raise LookupError('规则不存在')

    # ---------- 校验 ----------
    def _normalize_actions(self, actions):
        """动作列表：高风险动作必须带冷却时间与设备回报确认。"""
        if actions is None:
            raise ValueError('请至少配置一个动作')
        if not isinstance(actions, (list, tuple)) or not actions:
            raise ValueError('请至少配置一个动作')
        rows = []
        for item in actions:
            if not isinstance(item, dict):
                raise ValueError('动作格式无效')
            kind = _text(item.get('kind'), 20, True)
            if kind not in ACTION_KINDS:
                raise ValueError('动作类型无效')
            target = _text(item.get('target'), 96)
            relay = kind == 'relay'
            cooldown = _integer(item.get('cooldownMs', DEFAULT_COOLDOWN_MS),
                                '冷却时间', 0, 86400000, default=DEFAULT_COOLDOWN_MS)
            require_ack = bool(item.get('requireDeviceAck', relay))
            if relay:
                if cooldown < MIN_COOLDOWN_MS:
                    raise ValueError('高风险联动必须设置不小于 '
                                     + str(MIN_COOLDOWN_MS) + ' 毫秒的冷却时间')
                if not require_ack:
                    raise ValueError('高风险联动必须要求设备回报确认')
                if not target:
                    raise ValueError('高风险联动必须指定目标设备角色')
            rows.append({
                'kind': kind,
                'target': target,
                'payload': item.get('payload') if isinstance(item.get('payload'), dict) else {},
                'cooldownMs': cooldown,
                'requireDeviceAck': require_ack,
                'idempotencyKey': _text(item.get('idempotencyKey'), 96),
            })
        if len(rows) > 16:
            raise ValueError('动作数量过多')
        return rows

    def _normalize_conditions(self, payload):
        """条件归一化：类别、等级、摄像头、区域与传感器条件逐项校验。"""
        if not isinstance(payload, dict):
            raise ValueError('规则条件格式无效')
        categories = _string_list(payload.get('categories'), 8)
        for item in categories:
            if item not in EVENT_CATEGORIES:
                raise ValueError('事件类别无效：' + item)
        grades = _string_list(payload.get('grades'), 8)
        for item in grades:
            if item not in GRADES:
                raise ValueError('事件等级无效：' + item)
        conditions = []
        raw = payload.get('sensorConditions')
        if raw is None:
            raw = []
        if not isinstance(raw, (list, tuple)):
            raise ValueError('传感器条件格式无效')
        for item in raw:
            if not isinstance(item, dict):
                raise ValueError('传感器条件格式无效')
            field = _text(item.get('field'), 40, True)
            if field not in SENSOR_FIELDS:
                raise ValueError('传感器字段无效：' + field)
            operator = _text(item.get('operator'), 8, True)
            if operator not in OPERATORS:
                raise ValueError('比较方式无效：' + operator)
            conditions.append({
                'field': field,
                'operator': operator,
                'value': _number(item.get('value'), '阈值'),
            })
        if len(conditions) > 12:
            raise ValueError('传感器条件过多')
        return {
            'cameraIds': _string_list(payload.get('cameraIds')),
            'regionIds': _string_list(payload.get('regionIds')),
            'categories': categories,
            'grades': grades,
            'minConfidence': _number(payload.get('minConfidence', 0), '最小置信度',
                                     0, 1, default=0),
            'minDurationMs': _integer(payload.get('minDurationMs', 0), '最小持续时间',
                                      0, 86400000, default=0),
            'deviceRoles': _string_list(payload.get('deviceRoles')),
            'deviceStates': _string_list(payload.get('deviceStates')),
            'sensorConditions': conditions,
        }

    # ---------- CRUD ----------
    def create_rule(self, scope, payload):
        """创建视觉规则：条件、动作、冷却与幂等键一次性校验。"""
        if not isinstance(payload, dict):
            raise ValueError('规则参数格式无效')
        if len(self._rows()) >= MAX_RULES:
            raise ValueError('规则数量已达上限')
        conditions = self._normalize_conditions(payload)
        actions = self._normalize_actions(payload.get('actions'))
        if not conditions['categories'] and not conditions['cameraIds']:
            if not conditions['regionIds']:
                raise ValueError('请至少指定事件类别、摄像头或区域')
        owner = self.store.resolve_owner(scope, payload.get('ownerUserId'))
        rule = {
            'id': uuid4().hex[:12],
            'ownerUserId': owner,
            'name': _text(payload.get('name'), 80, True),
            'enabled': bool(payload.get('enabled', True)),
            'conditions': conditions,
            'actions': actions,
            'cooldownMs': _integer(payload.get('cooldownMs', DEFAULT_COOLDOWN_MS),
                                   '冷却时间', 0, 86400000, default=DEFAULT_COOLDOWN_MS),
            'requireDeviceAck': bool(payload.get('requireDeviceAck', False)),
            'idempotencyKey': _text(payload.get('idempotencyKey'), 96),
            'lastFiredAt': 0,
            'firedCount': 0,
            'createdAt': now_ms(),
            'updatedAt': now_ms(),
        }
        if not rule['idempotencyKey']:
            rule['idempotencyKey'] = self._make_key(rule['id'], rule['actions'])
        self._rows().append(rule)
        self.store.save(COLLECTION)
        self.store.audit(scope, 'vision_rule_create', rule['id'])
        return deepcopy(rule)

    def update_rule(self, scope, rule_id, payload):
        """局部更新规则；动作与条件重新做完整校验。"""
        if not isinstance(payload, dict):
            raise ValueError('规则参数格式无效')
        rule = self._find(scope, rule_id)
        if 'name' in payload:
            rule['name'] = _text(payload.get('name'), 80, True)
        if 'enabled' in payload:
            rule['enabled'] = bool(payload.get('enabled'))
        if 'actions' in payload:
            rule['actions'] = self._normalize_actions(payload.get('actions'))
        conditions = dict(rule.get('conditions') or {})
        if 'conditions' in payload:
            if not isinstance(payload.get('conditions'), dict):
                raise ValueError('规则条件格式无效')
            merged = dict(conditions)
            merged.update(payload['conditions'])
            conditions = merged
        rule['conditions'] = self._normalize_conditions(conditions)
        if 'cooldownMs' in payload:
            rule['cooldownMs'] = _integer(payload.get('cooldownMs'), '冷却时间',
                                         0, 86400000, default=DEFAULT_COOLDOWN_MS)
        if 'requireDeviceAck' in payload:
            rule['requireDeviceAck'] = bool(payload.get('requireDeviceAck'))
        conditions = rule['conditions']
        if not conditions.get('categories') and not conditions.get('cameraIds') \
                and not conditions.get('regionIds'):
            raise ValueError('请至少指定事件类别、摄像头或区域')
        rule['idempotencyKey'] = self._make_key(rule['id'], rule['actions'])
        rule['updatedAt'] = now_ms()
        self.store.save(COLLECTION)
        self.store.audit(scope, 'vision_rule_update', rule_id)
        return deepcopy(rule)

    def delete_rule(self, scope, rule_id, confirmed=False):
        """删除规则需二次确认。"""
        if not confirmed:
            raise ValueError('删除视觉规则前请确认')
        rule = self._find(scope, rule_id)
        rule['deletedAt'] = now_ms()
        rule['enabled'] = False
        self.store.save(COLLECTION)
        self.store.audit(scope, 'vision_rule_delete', rule_id)
        return {'id': rule_id, 'deleted': True}

    def list_rules(self, scope):
        rows = sorted(self._visible(scope), key=lambda item: item.get('createdAt', 0))
        return [deepcopy(row) for row in rows]

    # ---------- 冲突 ----------
    def conflicts(self, scope):
        """冲突检测：同一设备角色上互斥的继电器动作。"""
        rows = [row for row in self._visible(scope) if row.get('enabled')]
        found = []
        for index, left in enumerate(rows):
            for right in rows[index + 1:]:
                for left_action in left.get('actions', []):
                    for right_action in right.get('actions', []):
                        if left_action.get('kind') != 'relay':
                            continue
                        if right_action.get('kind') != 'relay':
                            continue
                        if not left_action.get('target'):
                            continue
                        if left_action.get('target') != right_action.get('target'):
                            continue
                        left_state = left_action.get('payload', {}).get('action')
                        right_state = right_action.get('payload', {}).get('action')
                        if left_state == right_state:
                            continue
                        found.append({
                            'ruleIds': [left.get('id', ''), right.get('id', '')],
                            'ruleNames': [left.get('name', ''), right.get('name', '')],
                            'target': left_action.get('target', ''),
                            'detail': '两条启用中的视觉规则对同一设备给出了相反的继电器动作，'
                                      '现场可能反复开关设备。',
                        })
        return found

    # ---------- 评估 ----------
    @staticmethod
    def _make_key(rule_id, actions):
        raw = rule_id + '|' + '|'.join(sorted(str(item.get('kind', '')) + ':'
                                              + str(item.get('target', ''))
                                              for item in actions))
        return hashlib.sha256(raw.encode('utf-8')).hexdigest()[:24]

    @staticmethod
    def _compare(value, operator, expected):
        if operator == 'gt':
            return value > expected
        if operator == 'gte':
            return value >= expected
        if operator == 'lt':
            return value < expected
        if operator == 'lte':
            return value <= expected
        return value == expected

    def _device_states(self, scope, roles):
        """取目标设备的继电器状态（只读）。"""
        try:
            snapshot = self.runtime.snapshot(scope) if self.runtime else {}
        except Exception:
            return {}
        states = {}
        for device in snapshot.get('devices') or []:
            role = str(device.get('role') or '')
            if role in roles:
                states[role] = device.get('state')
        return states

    def _sensor_values(self, scope):
        """取传感器最新读数（只读）。"""
        try:
            snapshot = self.runtime.snapshot(scope) if self.runtime else {}
        except Exception:
            return {}
        values = {}
        for sensor in snapshot.get('sensors') or []:
            for field, value in (sensor.get('readings') or {}).items():
                if value is None:
                    continue
                values.setdefault(field, value)
        return values

    @staticmethod
    def _match(conditions, event):
        """返回 None 表示条件全部满足；返回字符串表示不满足的原因。"""
        if conditions.get('categories'):
            if str(event.get('category', '')) not in conditions['categories']:
                return '事件类别为 ' + str(event.get('category', '')) + '，不在关注范围内'
        if conditions.get('grades'):
            grade = event.get('grade') or 'suspect'
            if event.get('status') == 'confirmed' and not event.get('grade'):
                grade = 'confirmed'
            if grade not in conditions['grades']:
                return '事件等级为 ' + str(grade) + '，未达到关注等级'
        if conditions.get('cameraIds'):
            if str(event.get('cameraId', '')) not in conditions['cameraIds']:
                return '事件来自未关注的摄像头'
        if conditions.get('regionIds'):
            if str(event.get('regionId', '')) not in conditions['regionIds']:
                return '事件来自未关注的区域'
        confidence = event.get('confidenceScore', event.get('confidence', 0)) or 0
        if float(confidence) < float(conditions.get('minConfidence') or 0):
            return ('可信度 ' + str(round(float(confidence), 3)) + ' 低于阈值 '
                    + str(conditions.get('minConfidence')))
        duration = int(event.get('durationMs') or 0)
        if duration < int(conditions.get('minDurationMs') or 0):
            return ('持续时间 ' + str(duration) + ' 毫秒短于阈值 '
                    + str(conditions.get('minDurationMs')) + ' 毫秒')
        return None

    def evaluate(self, scope, event):
        """评估一条视觉事件命中了哪些规则（只读，不写触发状态）。"""
        rules = [row for row in self._visible(scope) if row.get('enabled')]
        if not rules:
            return []
        device_states = None
        sensor_values = None
        moment = now_ms()
        hits = []
        for rule in rules:
            conditions = rule.get('conditions') or {}
            if self._match(conditions, event) is not None:
                continue
            blocked = None
            if conditions.get('deviceRoles'):
                if device_states is None:
                    device_states = self._device_states(scope, set(conditions['deviceRoles']))
                wanted = conditions.get('deviceStates') or []
                for role in conditions['deviceRoles']:
                    state = device_states.get(role)
                    if state is None:
                        blocked = '目标设备 ' + role + ' 没有有效回报状态'
                        break
                    if wanted and state not in wanted:
                        blocked = '目标设备 ' + role + ' 当前状态为 ' + str(state) + '，不符合条件'
                        break
            if blocked is None and conditions.get('sensorConditions'):
                if sensor_values is None:
                    sensor_values = self._sensor_values(scope)
                for item in conditions['sensorConditions']:
                    value = sensor_values.get(item['field'])
                    if value is None:
                        blocked = item['field'] + ' 没有可用读数'
                        break
                    if not self._compare(value, item['operator'], item['value']):
                        blocked = (item['field'] + ' 当前 ' + str(value) + '，不满足 '
                                   + item['operator'] + ' ' + str(item['value']))
                        break
            if blocked is not None:
                continue
            cooldown = int(rule.get('cooldownMs') or 0)
            last = int(rule.get('lastFiredAt') or 0)
            cooling = bool(last and cooldown and moment - last < cooldown)
            hits.append({
                'ruleId': rule.get('id', ''),
                'ruleName': rule.get('name', ''),
                'eventId': event.get('id', ''),
                'matched': True,
                'reason': '条件全部满足',
                'cooling': cooling,
                'cooldownMs': cooldown,
                'nextAvailableAt': (last + cooldown) if (last and cooldown) else 0,
                'idempotencyKey': rule.get('idempotencyKey', ''),
                'actions': deepcopy(rule.get('actions') or []),
                'requireDeviceAck': bool(rule.get('requireDeviceAck'))
                or any(action.get('kind') == 'relay' for action in rule.get('actions') or []),
                'firedCount': int(rule.get('firedCount') or 0),
            })
        return hits

    def confirm(self, scope, rule_id, event_id):
        """确认一次触发：写入触发时间与计数，并返回本次幂等键。"""
        rule = self._find(scope, rule_id)
        if not rule.get('enabled'):
            raise ValueError('规则已停用，不能确认触发')
        raw = rule['id'] + '|' + str(event_id)
        key = hashlib.sha256(raw.encode('utf-8')).hexdigest()[:24]
        confirmed = rule.setdefault('confirmedEventIds', {})
        previous = confirmed.get(event_id)
        if previous is not None:
            return {'ruleId': rule_id, 'eventId': event_id,
                    'idempotencyKey': key,
                    'firedAt': previous.get('firedAt', 0),
                    'firedCount': rule.get('firedCount', 0), 'replayed': True}
        fired_at = now_ms()
        confirmed[event_id] = {'firedAt': fired_at, 'idempotencyKey': key}
        with self.store.lock:
            rule['lastFiredAt'] = fired_at
            rule['firedCount'] = int(rule.get('firedCount') or 0) + 1
            rule['updatedAt'] = now_ms()
        self.store.save(COLLECTION)
        self.store.audit(scope, 'vision_rule_fire', rule_id, 'success')
        return {'ruleId': rule_id, 'eventId': event_id, 'idempotencyKey': key,
                'firedAt': rule['lastFiredAt'], 'firedCount': rule['firedCount']}
