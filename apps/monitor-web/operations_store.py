"""第七轮业务存储：本机 JSON、原子写入、统一账户范围。

新增资源空归属只对管理员可见；模块不依赖 Flask，便于独立验证。
"""
from copy import deepcopy
from pathlib import Path
import json
import math
import re
import threading
import time
from uuid import uuid4

import accounts
from platform_store import health_snapshot

ID_RE = re.compile(r'[A-Za-z0-9_-]{1,96}')
COLLECTIONS = {
    'energy': 'energy-profiles.json',
    'strategies': 'greenhouse-strategies.json',
    'strategy_events': 'greenhouse-events.json',
    'tickets': 'maintenance-tickets.json',
    'calibrations': 'sensor-calibrations.json',
    'regions': 'space-regions.json',
    'dashboards': 'custom-dashboards.json',
}


def now_ms():
    return int(time.time() * 1000)


def text(value, limit=200, required=False):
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
    if value is None or value == '':
        if default is not None:
            return default
        raise ValueError(f'请填写{name}')
    if isinstance(value, bool):
        raise ValueError(f'{name}格式无效')
    try:
        value = float(value)
    except (TypeError, ValueError) as error:
        raise ValueError(f'{name}格式无效') from error
    if not math.isfinite(value) or (minimum is not None and value < minimum) or (maximum is not None and value > maximum):
        raise ValueError(f'{name}超出允许范围')
    return value


def integer(value, name, minimum=0, maximum=10000000000000, default=None):
    value = number(value, name, minimum, maximum, default)
    if value != int(value):
        raise ValueError(f'{name}必须是整数')
    return int(value)


def public(item):
    return deepcopy(item)


class OperationsStore:
    def __init__(self, directory):
        self.directory = Path(directory)
        self.lock = threading.RLock()
        self.data = {}
        self.platform = None
        self.runtime = None

    def attach(self, platform, runtime):
        self.platform = platform
        self.runtime = runtime

    def load(self):
        with self.lock:
            for collection, filename in COLLECTIONS.items():
                try:
                    value = json.loads((self.directory / filename).read_text(encoding='utf-8-sig'))
                except (OSError, ValueError, UnicodeError):
                    value = []
                self.data[collection] = value if isinstance(value, list) else []

    def save(self, collection):
        target = self.directory / COLLECTIONS[collection]
        self.directory.mkdir(parents=True, exist_ok=True)
        temporary = target.with_suffix('.json.tmp')
        temporary.write_text(json.dumps(self.data[collection], ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        temporary.replace(target)

    def audit(self, scope, action, target, result='success'):
        if self.platform:
            self.platform.record_audit(scope.get('name', ''), action, target, result, source='r7-operations')

    @staticmethod
    def owns(scope, item):
        return accounts.owns(scope, item.get('ownerUserId'))

    def visible(self, collection, scope):
        return [item for item in self.data[collection] if not item.get('deletedAt') and self.owns(scope, item)]

    def find(self, collection, resource_id, scope):
        if not isinstance(resource_id, str) or not ID_RE.fullmatch(resource_id):
            raise ValueError('资源 ID 无效')
        item = next((row for row in self.data[collection] if row.get('id') == resource_id), None)
        if not item or item.get('deletedAt'):
            raise LookupError('资源不存在')
        if not self.owns(scope, item):
            raise PermissionError('无权查看该资源')
        return item

    def device(self, role, required=False):
        runtime = self.runtime
        devices = getattr(runtime, 'devices', {}) if runtime else {}
        device = devices.get(role) if isinstance(devices, dict) else None
        if device is None and runtime and role in getattr(runtime, 'profiles', {}):
            device = {'role': role, 'name': role}
        if device is None:
            if required:
                raise LookupError('设备不存在')
            return {'role': role, 'name': role, 'missing': True}
        return device

    def owner_of_device(self, role):
        getter = getattr(self.runtime, 'owner_of', None) if self.runtime else None
        return getter(role) if getter else ''

    def check_device(self, role, scope):
        text(role, 64, True)
        device = self.device(role, required=True)
        owner = self.owner_of_device(role)
        if not scope.get('admin') and (not owner or owner != scope.get('userId')):
            raise PermissionError('无权查看该设备')
        return device, owner

    def resolve_owner(self, scope, device_role='', requested=None):
        if device_role:
            _, owner = self.check_device(device_role, scope)
            if scope.get('admin'):
                return text(requested if requested is not None else owner, 96)
            return owner
        return text(requested or '', 96) if scope.get('admin') else scope.get('userId') or ''

    def snapshot(self, scope):
        getter = getattr(self.runtime, 'snapshot', None) if self.runtime else None
        if not callable(getter):
            return {}
        try:
            return getter(scope)
        except TypeError:
            return getter()

    def device_events(self, role):
        getter = getattr(self.runtime, 'command_events', None) if self.runtime else None
        events = getter(role) if callable(getter) else []
        if not events and self.runtime:
            events = [event for event in getattr(self.runtime, 'events', []) if event.get('role') == role]
        return sorted((deepcopy(event) for event in events
                       if event.get('ok') and event.get('action') in ('on', 'off')
                       and isinstance(event.get('at'), (int, float))), key=lambda event: event['at'])

    # ---------- 能耗与用水 ----------
    def energy_payload(self, scope):
        return {'items': [public(item) for item in self.visible('energy', scope)], 'estimated': True}

    def save_energy_profile(self, scope, payload, profile_id=None):
        if not isinstance(payload, dict):
            raise ValueError('能耗配置格式无效')
        current = self.find('energy', profile_id, scope) if profile_id else None
        role = text(payload.get('deviceRole', current.get('deviceRole') if current else ''), 64, True)
        _, device_owner = self.check_device(role, scope)
        owner = self.resolve_owner(scope, role, payload.get('ownerUserId', device_owner))
        def value(key, default=None):
            fallback = current.get(key, default) if current else default
            return payload.get(key, fallback)
        kind = value('deviceType', 'relay')
        if kind not in {'led', 'pump', 'fan', 'heater', 'relay', 'sensor', 'camera', 'other'}:
            raise ValueError('设备类型无效')
        item = {
            'id': profile_id or uuid4().hex[:12], 'deviceRole': role,
            'name': text(value('name', role), 80, True), 'ownerUserId': owner,
            'region': text(value('region', ''), 80), 'deviceType': kind,
            'ratedPowerW': number(value('ratedPowerW', 0), '额定功率', 0, 1000000),
            'flowLpm': number(value('flowLpm', 0), '流量', 0, 100000),
            'energyPrice': number(value('energyPrice', 0), '电价', 0, 10000),
            'waterPrice': number(value('waterPrice', 0), '水价', 0, 10000),
            'energyBudgetKwh': number(value('energyBudgetKwh', 0), '用电预算', 0, 100000000),
            'waterBudgetL': number(value('waterBudgetL', 0), '用水预算', 0, 1000000000),
            'cropStage': text(value('cropStage', ''), 80),
            'version': int(current.get('version', 0)) + 1 if current else 1, 'updatedAt': now_ms(),
        }
        with self.lock:
            if any(row['id'] != item['id'] and row['deviceRole'] == role and not row.get('deletedAt') for row in self.data['energy']):
                raise ValueError('该设备已有能耗配置')
            if current:
                self.data['energy'][self.data['energy'].index(current)] = item
            else:
                item['createdAt'] = item['updatedAt']
                self.data['energy'].append(item)
            self.save('energy')
        self.audit(scope, 'energy_profile_save', role)
        return public(item)

    def delete_energy_profile(self, scope, profile_id):
        item = self.find('energy', profile_id, scope)
        item['deletedAt'] = now_ms()
        self.save('energy')
        self.audit(scope, 'energy_profile_delete', profile_id)
        return {'ok': True, 'id': profile_id}

    def usage_for(self, profile, start, end):
        """以命令回报与最新状态估算用量，未知时段绝不按开启计费。"""
        role = profile['deviceRole']
        device = self.device(role)
        state = device.get('state') if device.get('state') in ('on', 'off') else 'unknown'
        points = [{'at': int(event['at']), 'state': event['action'], 'kind': 'command', 'id': event.get('id', '')}
                  for event in self.device_events(role)]
        seen = device.get('seen')
        if isinstance(seen, (int, float)) and state != 'unknown':
            points.append({'at': int(seen), 'state': state, 'kind': 'report', 'id': 'latest'})
        points.sort(key=lambda point: point['at'])
        before = [point for point in points if point['at'] <= start]
        current_state = before[-1]['state'] if before else 'unknown'
        # 已知最新状态可锚定同一次运行状态，但早期缺失仍标为未知，不虚报覆盖率。
        if not before and len(points) == 1 and state != 'unknown':
            current_state = state
        on_start = start if current_state == 'on' else None
        unknown_start = start if current_state == 'unknown' else None
        on_ms = unknown_ms = count = 0
        timeline = []
        for point in points:
            at = point['at']
            if at <= start or at > end:
                continue
            if current_state == 'on':
                on_ms += max(0, at - on_start)
            elif current_state == 'unknown':
                unknown_ms += max(0, at - unknown_start)
            previous = current_state
            current_state = point['state']
            if current_state == 'on':
                if previous != 'on':
                    count += 1
                on_start, unknown_start = at, None
            elif current_state == 'off':
                on_start = unknown_start = None
            else:
                on_start, unknown_start = None, at
            timeline.append({**point, 'previousState': previous})
        if current_state == 'on':
            on_ms += max(0, end - on_start)
        elif current_state == 'unknown':
            unknown_ms += max(0, end - unknown_start)
        on_ms = min(end - start, on_ms)
        unknown_ms = min(end - start - on_ms, unknown_ms)
        hours = on_ms / 3600000
        kwh, litres = hours * profile['ratedPowerW'] / 1000, hours * 60 * profile['flowLpm']
        return {
            'deviceRole': role, 'name': profile['name'], 'ownerUserId': profile['ownerUserId'],
            'region': profile.get('region', ''), 'deviceType': profile['deviceType'], 'cropStage': profile.get('cropStage', ''),
            'onMs': on_ms, 'unknownMs': unknown_ms, 'actionCount': count,
            'energyKwh': round(kwh, 5), 'waterL': round(litres, 3),
            'energyCost': round(kwh * profile['energyPrice'], 4), 'waterCost': round(litres / 1000 * profile['waterPrice'], 4),
            'estimated': True, 'coverage': round(1 - unknown_ms / max(1, end - start), 4),
            'latestState': state, 'budgetExceeded': kwh > profile['energyBudgetKwh'] > 0,
            'waterBudgetExceeded': litres > profile['waterBudgetL'] > 0,
            'idle': bool(state == 'on' and not device.get('connected', True)), 'timeline': timeline[-100:],
        }

    def energy_summary(self, scope, start=None, end=None):
        end = min(int(end or now_ms()), now_ms())
        start = int(start or end - 86400000)
        if start < 0 or end <= start or end - start > 366 * 86400000:
            raise ValueError('请选择有效的统计时间范围（最长 366 天）')
        rows = [self.usage_for(profile, start, end) for profile in self.visible('energy', scope)]
        keys = ('onMs', 'unknownMs', 'actionCount', 'energyKwh', 'waterL', 'energyCost', 'waterCost')
        total = {key: round(sum(row[key] for row in rows), 5) for key in keys}
        reminders = []
        for row in rows:
            if row['budgetExceeded']:
                reminders.append({'level': 'warning', 'deviceRole': row['deviceRole'], 'reason': 'energy_budget', 'message': f"{row['name']} 用电估算已超过预算，请核查运行计划；系统不会自动关闭关键设备。"})
            if row['waterBudgetExceeded']:
                reminders.append({'level': 'warning', 'deviceRole': row['deviceRole'], 'reason': 'water_budget', 'message': f"{row['name']} 用水估算已超过预算，请核查供水与灌溉计划。"})
            if row['idle']:
                reminders.append({'level': 'info', 'deviceRole': row['deviceRole'], 'reason': 'possible_idle', 'message': f"{row['name']} 状态为开启但设备未连接，可能空转，请现场核查。"})
        return {'items': rows, 'total': total, 'range': {'start': start, 'end': end}, 'estimated': True,
                'note': '用电量/用水量按额定配置与真实开关回报估算，不等同于计量表读数；未知时段不计入用量。',
                'reminders': reminders, 'groups': self.usage_groups(rows)}

    @staticmethod
    def usage_groups(rows):
        groups = {}
        for key, label in (('region', 'region'), ('ownerUserId', 'owner'), ('cropStage', 'cropStage'), ('deviceType', 'deviceType')):
            values = {}
            for row in rows:
                bucket = values.setdefault(row.get(key) or '未分组', {'energyKwh': 0, 'waterL': 0, 'energyCost': 0, 'waterCost': 0})
                for field in bucket:
                    bucket[field] += row[field]
            groups[label] = [{'key': name, **{field: round(value, 5) for field, value in totals.items()}} for name, totals in values.items()]
        return groups

    # ---------- 温室策略：草稿与发布版本严格分离 ----------
    @staticmethod
    def clean_targets(targets):
        if not isinstance(targets, dict) or not targets or len(targets) > 5:
            raise ValueError('请配置 1～5 项环境目标')
        result = {}
        for field, bounds in targets.items():
            if field not in {'temperature', 'humidity', 'illuminance', 'co2', 'soil_moisture'} or not isinstance(bounds, dict):
                raise ValueError('环境目标类型无效')
            low = number(bounds.get('min'), '目标下限', -1000, 1000000)
            high = number(bounds.get('max'), '目标上限', -1000, 1000000)
            if low >= high:
                raise ValueError('目标下限必须小于上限')
            result[field] = {'min': low, 'max': high}
        return result

    def create_strategy(self, scope, payload, audit=True):
        if not isinstance(payload, dict):
            raise ValueError('策略格式无效')
        targets = self.clean_targets(payload.get('targets'))
        actions = payload.get('actions')
        if not isinstance(actions, list) or not actions or len(actions) > 12:
            raise ValueError('请配置 1～12 个策略动作')
        cleaned_actions = []
        for action in actions:
            if not isinstance(action, dict) or action.get('kind') not in {'ventilation', 'irrigation', 'lighting', 'heating', 'shading'} or action.get('state') not in ('on', 'off'):
                raise ValueError('策略动作无效')
            role = text(action.get('deviceRole'), 64, True)
            self.check_device(role, scope)
            cleaned_actions.append({'kind': action['kind'], 'deviceRole': role, 'state': action['state']})
        stages = payload.get('stages', [])
        if not isinstance(stages, list) or len(stages) > 12:
            raise ValueError('生长阶段最多 12 项')
        cleaned_stages = []
        for stage in stages:
            if not isinstance(stage, dict):
                raise ValueError('生长阶段格式无效')
            start = integer(stage.get('startDay'), '阶段开始日', 0, 100000)
            end = integer(stage.get('endDay'), '阶段结束日', start, 100000)
            cleaned_stages.append({'name': text(stage.get('name'), 80, True), 'startDay': start, 'endDay': end, 'targets': self.clean_targets(stage.get('targets'))})
        for index, stage in enumerate(cleaned_stages):
            if index and stage['startDay'] <= cleaned_stages[index - 1]['endDay']:
                raise ValueError('生长阶段时间不能重叠')
        schedule = payload.get('schedule', {})
        if not isinstance(schedule, dict):
            raise ValueError('策略时段格式无效')
        start_time = text(schedule.get('start', '00:00'), 5, True)
        end_time = text(schedule.get('end', '23:59'), 5, True)
        pattern = r'(?:[01]\d|2[0-3]):[0-5]\d'
        if not re.fullmatch(pattern, start_time) or not re.fullmatch(pattern, end_time):
            raise ValueError('策略时段格式应为 HH:mm')
        item = {
            'id': uuid4().hex[:12], 'name': text(payload.get('name'), 100, True),
            'crop': text(payload.get('crop'), 80, True), 'stage': text(payload.get('stage'), 80),
            'region': text(payload.get('region'), 80), 'ownerUserId': self.resolve_owner(scope, requested=payload.get('ownerUserId')),
            'targets': targets, 'stages': cleaned_stages, 'actions': cleaned_actions,
            'schedule': {'start': start_time, 'end': end_time},
            'priority': integer(payload.get('priority', 50), '优先级', 0, 100),
            'cooldownSeconds': integer(payload.get('cooldownSeconds', 300), '冷却时间', 30, 86400),
            'sustainSeconds': integer(payload.get('sustainSeconds', 60), '持续时间', 0, 86400),
            'enabled': bool(payload.get('enabled', True)), 'status': 'draft', 'publishedVersion': 0,
            'draftVersion': 1, 'currentVersion': 0, 'versions': [], 'createdAt': now_ms(), 'updatedAt': now_ms(),
            'manualOverride': False, 'lastEvaluation': None,
        }
        self.data['strategies'].append(item)
        if audit:
            self.save('strategies')
            self.audit(scope, 'strategy_create', item['id'])
        return public(item)

    def update_strategy(self, scope, strategy_id, payload):
        current = self.find('strategies', strategy_id, scope)
        editable = {key: deepcopy(value) for key, value in current.items()
                    if key not in ('id', 'versions', 'createdAt', 'updatedAt', 'publishedVersion', 'currentVersion', 'draftVersion', 'status', 'lastEvaluation', 'manualOverride')}
        editable.update(payload or {})
        replacement = self.create_strategy(scope, editable, audit=False)
        self.data['strategies'].remove(next(row for row in self.data['strategies'] if row['id'] == replacement['id']))
        replacement.update({'id': current['id'], 'createdAt': current['createdAt'], 'versions': current['versions'],
                            'publishedVersion': current['publishedVersion'], 'currentVersion': current['currentVersion'],
                            'draftVersion': current['draftVersion'] + 1, 'status': 'draft', 'updatedAt': now_ms()})
        self.data['strategies'][self.data['strategies'].index(current)] = replacement
        self.save('strategies')
        self.audit(scope, 'strategy_update', strategy_id)
        return public(replacement)

    @staticmethod
    def strategy_snapshot(item, version):
        keys = ('name', 'crop', 'stage', 'region', 'targets', 'stages', 'actions', 'schedule', 'priority', 'cooldownSeconds', 'sustainSeconds', 'enabled', 'ownerUserId')
        return {**{key: deepcopy(item[key]) for key in keys}, 'version': version, 'publishedAt': now_ms()}

    def publish_strategy(self, scope, strategy_id, confirmed=False):
        item = self.find('strategies', strategy_id, scope)
        if not confirmed:
            raise ValueError('发布策略前请确认目标设备、影响范围与冷却时间')
        if not item['enabled']:
            raise ValueError('策略已停用，请先启用再发布')
        version = item['draftVersion']
        item['versions'] = [row for row in item['versions'] if row['version'] != version] + [self.strategy_snapshot(item, version)]
        item['versions'].sort(key=lambda row: row['version'])
        item['publishedVersion'] = item['currentVersion'] = version
        item['status'] = 'published'
        item['updatedAt'] = now_ms()
        self.save('strategies')
        self.audit(scope, 'strategy_publish', strategy_id, f'version:{version}')
        return public(item)

    def rollback_strategy(self, scope, strategy_id, version, confirmed=False):
        item = self.find('strategies', strategy_id, scope)
        version = integer(version, '版本号', 1, 1000000)
        if not confirmed:
            raise ValueError('回滚策略前请确认恢复的设备动作')
        snapshot = next((row for row in item['versions'] if row['version'] == version), None)
        if not snapshot:
            raise LookupError('该发布版本不存在')
        for key in ('name', 'crop', 'stage', 'region', 'targets', 'stages', 'actions', 'schedule', 'priority', 'cooldownSeconds', 'sustainSeconds', 'enabled'):
            item[key] = deepcopy(snapshot[key])
        item['currentVersion'] = item['publishedVersion'] = version
        item['draftVersion'] = max(item['draftVersion'], max(row['version'] for row in item['versions'])) + 1
        item['status'] = 'published'
        item['updatedAt'] = now_ms()
        self.save('strategies')
        self.audit(scope, 'strategy_rollback', strategy_id, f'version:{version}')
        return public(item)

    def delete_strategy(self, scope, strategy_id, confirmed=False):
        item = self.find('strategies', strategy_id, scope)
        if not confirmed:
            raise ValueError('删除策略需要二次确认')
        item.update(deletedAt=now_ms(), enabled=False, status='deleted')
        self.save('strategies')
        self.audit(scope, 'strategy_delete', strategy_id)
        return {'ok': True}

    def evaluate_strategy(self, item, scope):
        version = next((row for row in item['versions'] if row['version'] == item.get('currentVersion')), None)
        if item.get('status') != 'published' or not item.get('enabled') or item.get('manualOverride') or not version:
            return {'status': 'manual_override' if item.get('manualOverride') else 'draft_or_disabled', 'steps': [], 'commands': []}
        snapshot = self.snapshot(scope)
        readings = {}
        for sensor in snapshot.get('sensors', []):
            for field, value in (sensor.get('readings') or {}).items():
                if isinstance(value, (int, float)) and math.isfinite(value):
                    readings.setdefault(field, []).append({'value': value, 'sensor': sensor.get('id', ''), 'seen': sensor.get('seen')})
        targets = version['targets']
        if version.get('stages'):
            day = (now_ms() - item['createdAt']) // 86400000
            stage = next((row for row in version['stages'] if row['startDay'] <= day <= row['endDay']), None)
            if stage:
                targets = stage['targets']
        conditions = []
        for field, bounds in targets.items():
            values = readings.get(field, [])
            value = values[-1]['value'] if values else None
            conditions.append({'field': field, 'value': value, 'target': bounds, 'samples': len(values),
                               'hit': value is not None and not bounds['min'] <= value <= bounds['max'],
                               'sensor': values[-1]['sensor'] if values else ''})
        local_time = time.strftime('%H:%M')
        start, end = version['schedule']['start'], version['schedule']['end']
        in_window = start <= local_time <= end if start <= end else local_time >= start or local_time <= end
        steps = [{'stage': 'conditions', 'status': 'matched' if any(row['hit'] for row in conditions) else 'not_matched', 'conditions': conditions},
                 {'stage': 'schedule', 'status': 'matched' if in_window else 'outside_window', 'window': version['schedule']}]
        commands = []
        if in_window and any(row['hit'] for row in conditions):
            for action in version['actions']:
                commands.append({**action, 'currentState': self.device(action['deviceRole']).get('state'), 'status': 'preview_only'})
        return {'status': 'would_execute' if commands else 'no_action', 'steps': steps, 'commands': commands,
                'evaluatedAt': now_ms(), 'version': version['version'], 'note': '模拟评估不会发送设备命令；实际执行需独立的已发布策略调度器与回报确认。'}

    def simulate_strategy(self, scope, strategy_id):
        item = self.find('strategies', strategy_id, scope)
        result = self.evaluate_strategy(item, scope)
        if result['status'] == 'draft_or_disabled':
            preview = deepcopy(item)
            preview['versions'] = [self.strategy_snapshot(preview, preview['draftVersion'])]
            preview.update(currentVersion=preview['draftVersion'], status='published', enabled=True)
            result = self.evaluate_strategy(preview, scope)
            result['draftPreview'] = True
            result['note'] = '这是对当前草稿的模拟评估，不会发布草稿或控制真实设备。'
        return result

    def conflicts(self, scope, strategy_id):
        item = self.find('strategies', strategy_id, scope)
        conflicts = []
        for other in self.visible('strategies', scope):
            if other['id'] == item['id'] or not other.get('enabled') or other.get('status') != 'published':
                continue
            for action in item['actions']:
                for other_action in other['actions']:
                    if action['deviceRole'] == other_action['deviceRole'] and action['state'] != other_action['state']:
                        conflicts.append({'strategyId': other['id'], 'strategyName': other['name'], 'deviceRole': action['deviceRole'],
                                          'actions': [action['state'], other_action['state']], 'priorities': [item['priority'], other['priority']],
                                          'message': '同一设备存在相反动作；执行前需按优先级、时段与冷却策略消解。'})
        return {'items': conflicts}

    def override_strategy(self, scope, strategy_id, enabled):
        item = self.find('strategies', strategy_id, scope)
        item['manualOverride'] = bool(enabled)
        item['updatedAt'] = now_ms()
        self.save('strategies')
        self.audit(scope, 'strategy_manual_override', strategy_id, str(bool(enabled)))
        return public(item)

    def strategies_payload(self, scope):
        return {'items': [public(item) for item in self.visible('strategies', scope)], 'automaticExecution': False,
                'note': '策略支持草稿、发布、回滚、模拟与冲突检查；本轮未启用后台自动执行，不会未经回报确认控制设备。'}

    # ---------- 运维工单 ----------
    def save_ticket(self, scope, payload, ticket_id=None):
        if not isinstance(payload, dict):
            raise ValueError('工单格式无效')
        current = self.find('tickets', ticket_id, scope) if ticket_id else None
        role = text(payload.get('deviceRole', current.get('deviceRole', '') if current else ''), 64)
        if role:
            _, owner = self.check_device(role, scope)
        else:
            owner = self.resolve_owner(scope, requested=payload.get('ownerUserId', current.get('ownerUserId', '') if current else ''))
        if not scope.get('admin'):
            owner = scope.get('userId') or ''
        status = payload.get('status', current.get('status', 'pending') if current else 'pending')
        priority = payload.get('priority', current.get('priority', 'normal') if current else 'normal')
        if status not in ('pending', 'processing', 'waiting_device', 'resolved', 'closed') or priority not in ('low', 'normal', 'high', 'critical'):
            raise ValueError('工单状态或优先级无效')
        item = {
            'id': ticket_id or uuid4().hex[:12], 'title': text(payload.get('title', current.get('title') if current else ''), 160, True),
            'type': text(payload.get('type', current.get('type', 'manual') if current else 'manual'), 40, True),
            'priority': priority, 'status': status, 'deviceRole': role,
            'region': text(payload.get('region', current.get('region', '') if current else ''), 80),
            'assignee': text(payload.get('assignee', current.get('assignee', '') if current else ''), 80),
            'dueAt': integer(payload.get('dueAt', current.get('dueAt', 0) if current else 0), '截止时间', 0, 9999999999999),
            'ownerUserId': owner, 'description': text(payload.get('description', current.get('description', '') if current else ''), 2000),
            'relatedEvents': payload.get('relatedEvents', current.get('relatedEvents', []) if current else []),
            'notes': deepcopy(current.get('notes', [])) if current else [],
            'createdAt': current['createdAt'] if current else now_ms(), 'updatedAt': now_ms(),
        }
        if not isinstance(item['relatedEvents'], list) or len(item['relatedEvents']) > 50 or not all(isinstance(ref, str) and len(ref) <= 160 for ref in item['relatedEvents']):
            raise ValueError('关联事件格式无效')
        note = text(payload.get('note', ''), 2000)
        if note:
            item['notes'].append({'at': now_ms(), 'actor': scope.get('name', ''), 'note': note})
        item['history'] = deepcopy(current.get('history', [])) if current else []
        if current:
            item['history'].append({'at': now_ms(), 'actor': scope.get('name', ''), 'from': current['status'], 'to': status, 'assignee': item['assignee']})
            self.data['tickets'][self.data['tickets'].index(current)] = item
        else:
            self.data['tickets'].append(item)
        self.save('tickets')
        self.audit(scope, 'ticket_update' if current else 'ticket_create', item['id'], status)
        return public(item)

    def delete_ticket(self, scope, ticket_id, confirmed=False):
        if not confirmed:
            raise ValueError('关闭工单前请确认处理结果')
        return self.save_ticket(scope, {'status': 'closed', 'note': '经确认关闭工单'}, ticket_id)

    def tickets_payload(self, scope):
        rows = sorted((public(item) for item in self.visible('tickets', scope)), key=lambda row: (row['status'] in ('resolved', 'closed'), row['dueAt'] or 9999999999999))
        return {'items': rows, 'overdue': sum(1 for row in rows if row['status'] not in ('resolved', 'closed') and row['dueAt'] and row['dueAt'] < now_ms()),
                'counts': {status: sum(1 for row in rows if row['status'] == status) for status in ('pending', 'processing', 'waiting_device', 'resolved', 'closed')}}

    # ---------- 校准与健康度 ----------
    def add_calibration(self, scope, payload):
        if not isinstance(payload, dict):
            raise ValueError('校准记录格式无效')
        sensor = text(payload.get('sensorId'), 96, True)
        field = payload.get('field')
        if field not in {'temperature', 'humidity', 'illuminance', 'co2', 'soil_temperature', 'soil_moisture'}:
            raise ValueError('校准指标无效')
        owner = self.runtime.owner_of_sensor(sensor) if self.runtime and hasattr(self.runtime, 'owner_of_sensor') else ''
        if not scope.get('admin') and owner != scope.get('userId'):
            raise PermissionError('无权校准该采集端点')
        raw = number(payload.get('rawValue'), '校准前值', -1000000, 100000000)
        reference = number(payload.get('referenceValue'), '参考值', -1000000, 100000000)
        item = {'id': uuid4().hex[:12], 'sensorId': sensor, 'field': field, 'rawValue': raw, 'referenceValue': reference,
                'offset': number(payload.get('offset', reference - raw), '偏移系数', -1000000, 1000000),
                'scale': number(payload.get('scale', 1), '比例系数', 0.000001, 1000000), 'unit': text(payload.get('unit'), 24),
                'validFrom': integer(payload.get('validFrom', now_ms()), '生效时间', 0, 9999999999999),
                'validUntil': integer(payload.get('validUntil', 0), '有效期', 0, 9999999999999),
                'operator': scope.get('name', ''), 'ownerUserId': self.resolve_owner(scope, requested=payload.get('ownerUserId', owner)), 'createdAt': now_ms()}
        if item['validUntil'] and item['validUntil'] < item['validFrom']:
            raise ValueError('有效期不能早于生效时间')
        self.data['calibrations'].append(item)
        self.save('calibrations')
        self.audit(scope, 'sensor_calibration', sensor)
        return public(item)

    def calibrations_payload(self, scope):
        return {'items': [public(item) for item in self.visible('calibrations', scope)], 'applied': False,
                'note': '校准记录已留存，当前原始采集链路未自动改写读数；应用校准前需核验系数和有效期。'}

    def health_payload(self, scope):
        snapshot = health_snapshot(self.runtime, scope)
        now, rows = now_ms(), []
        for device in snapshot.get('devices', []):
            seen = device.get('seen')
            age = max(0, now - seen) if isinstance(seen, (int, float)) else None
            connected = bool(device.get('connected'))
            failures = len([event for event in getattr(self.runtime, 'events', []) if event.get('role') == device['role'] and not event.get('ok')])
            score = max(0, (100 if connected and age is not None and age < 15000 else 65 if seen else 20) - min(40, failures * 5))
            rows.append({'id': device['role'], 'name': device.get('name', device['role']), 'kind': 'relay', 'ownerUserId': self.owner_of_device(device['role']),
                         'score': score, 'status': 'good' if score >= 80 else 'warning' if score >= 50 else 'critical',
                         'connected': connected, 'lastSeen': seen, 'ageMs': age, 'commandCount': len(self.device_events(device['role'])),
                         'failureCount': failures, 'cadence': (device.get('timing') or {}).get('p95GapMs'),
                         'advice': '检查供电、MQTT 链路和最近命令回执。' if score < 80 else '连接与回执正常，继续观察。'})
        for sensor in snapshot.get('sensors', []):
            seen = sensor.get('seen')
            age = max(0, now - seen) if isinstance(seen, (int, float)) else None
            score = 100 if sensor.get('fresh') else 50 if seen else 10
            rows.append({'id': sensor.get('id', ''), 'name': sensor.get('id', '采集端点'), 'kind': 'sensor',
                         'ownerUserId': self.runtime.owner_of_sensor(sensor.get('id')) if self.runtime and hasattr(self.runtime, 'owner_of_sensor') else '',
                         'score': score, 'status': 'good' if score >= 80 else 'warning' if score >= 50 else 'critical',
                         'lastSeen': seen, 'ageMs': age, 'cadence': (sensor.get('timing') or {}).get('p95GapMs'),
                         'advice': '检查采集链路、时钟与缺失样本。' if score < 80 else '数据上报正常。'})
        return {'items': rows, 'evaluatedAt': now, 'note': '健康度仅使用连接、上报时效、回执与失败次数等可解释指标。'}

    # ---------- 空间地图与自定义看板 ----------
    def save_region(self, scope, payload, region_id=None):
        if not isinstance(payload, dict):
            raise ValueError('区域格式无效')
        current = self.find('regions', region_id, scope) if region_id else None
        role = text(payload.get('deviceRole', current.get('deviceRole', '') if current else ''), 64)
        position = payload.get('position', current.get('position', {}) if current else {})
        if not isinstance(position, dict):
            raise ValueError('区域坐标格式无效')
        item = {'id': region_id or uuid4().hex[:12], 'name': text(payload.get('name', current.get('name') if current else ''), 100, True),
                'site': text(payload.get('site', current.get('site', '') if current else ''), 100),
                'kind': text(payload.get('kind', current.get('kind', 'greenhouse') if current else 'greenhouse'), 30),
                'deviceRole': role, 'ownerUserId': self.resolve_owner(scope, role, payload.get('ownerUserId', current.get('ownerUserId', '') if current else '')),
                'position': {'x': number(position.get('x', 50), '横坐标', 0, 100), 'y': number(position.get('y', 50), '纵坐标', 0, 100)},
                'metadata': {'crop': text((payload.get('metadata') or {}).get('crop', ''), 80)}, 'updatedAt': now_ms()}
        if current:
            self.data['regions'][self.data['regions'].index(current)] = item
        else:
            item['createdAt'] = item['updatedAt']
            self.data['regions'].append(item)
        self.save('regions')
        self.audit(scope, 'region_save', item['id'])
        return public(item)

    def map_payload(self, scope):
        regions = [public(item) for item in self.visible('regions', scope)]
        roles = {region['deviceRole'] for region in regions}
        devices = self.snapshot(scope).get('devices', [])
        return {'regions': regions, 'devices': [device for device in devices if device['role'] in roles],
                'unmapped': [device for device in devices if device['role'] not in roles], 'view': 'topology',
                'note': '无平面图时仍可使用拓扑树与设备列表；地图不会将实时视频设为背景。'}

    def save_dashboard(self, scope, payload, dashboard_id=None):
        if not isinstance(payload, dict):
            raise ValueError('看板格式无效')
        current = self.find('dashboards', dashboard_id, scope) if dashboard_id else None
        widgets = payload.get('widgets', [])
        if not isinstance(widgets, list) or len(widgets) > 30:
            raise ValueError('看板组件最多 30 个')
        cleaned = []
        for widget in widgets:
            if not isinstance(widget, dict) or widget.get('type') not in ('metric', 'chart', 'device', 'map', 'ticket', 'energy'):
                raise ValueError('看板组件类型无效')
            role = text(widget.get('deviceRole', ''), 64)
            if role:
                self.check_device(role, scope)
            cleaned.append({'id': text(widget.get('id') or uuid4().hex[:8], 40, True), 'type': widget['type'],
                            'title': text(widget.get('title'), 100), 'deviceRole': role, 'metric': text(widget.get('metric', ''), 40),
                            'width': integer(widget.get('width', 4), '组件宽度', 1, 12), 'height': integer(widget.get('height', 3), '组件高度', 1, 12)})
        item = {'id': dashboard_id or uuid4().hex[:12], 'name': text(payload.get('name', current.get('name') if current else ''), 100, True),
                'ownerUserId': self.resolve_owner(scope, requested=payload.get('ownerUserId', current.get('ownerUserId', '') if current else '')),
                'widgets': cleaned, 'largeScreen': bool(payload.get('largeScreen', False)), 'updatedAt': now_ms()}
        if current:
            self.data['dashboards'][self.data['dashboards'].index(current)] = item
        else:
            item['createdAt'] = item['updatedAt']
            self.data['dashboards'].append(item)
        self.save('dashboards')
        self.audit(scope, 'dashboard_save', item['id'])
        return public(item)

    def dashboards_payload(self, scope):
        return {'items': [public(item) for item in self.visible('dashboards', scope)]}

    # ---------- 高级分析：没有有效样本就明确说明，不伪造趋势 ----------
    @staticmethod
    def series_values(snapshot, field):
        points = []
        for sensor in snapshot.get('sensors', []):
            for point in (sensor.get('series') or {}).get(field, []):
                if isinstance(point, (list, tuple)) and len(point) == 2 and isinstance(point[1], (int, float)) and math.isfinite(point[1]):
                    points.append((int(point[0]), float(point[1])))
        return sorted(points)

    @staticmethod
    def pearson(left, right):
        if len(left) < 3 or len(left) != len(right):
            return None
        mean_left, mean_right = sum(left) / len(left), sum(right) / len(right)
        numerator = sum((a - mean_left) * (b - mean_right) for a, b in zip(left, right))
        denominator = math.sqrt(sum((a - mean_left) ** 2 for a in left) * sum((b - mean_right) ** 2 for b in right))
        return round(numerator / denominator, 4) if denominator else None

    def advanced_analysis(self, scope):
        snapshot = self.snapshot(scope)
        fields = ('temperature', 'humidity', 'illuminance', 'co2', 'soil_moisture')
        available = [field for field in fields if len(self.series_values(snapshot, field)) >= 3]
        correlations = []
        for index, field in enumerate(available):
            left = self.series_values(snapshot, field)
            for other in available[index + 1:]:
                right = {at: value for at, value in self.series_values(snapshot, other)}
                pairs = [(value, right[at]) for at, value in left if at in right]
                coefficient = self.pearson([pair[0] for pair in pairs], [pair[1] for pair in pairs])
                correlations.append({'left': field, 'right': other, 'coefficient': coefficient, 'samples': len(pairs),
                                     'note': '皮尔逊相关仅描述当前样本的线性关系，不代表因果。' if coefficient is not None else '相同时间戳的有效样本不足，未计算相关系数。'})
        forecasts, quality = [], []
        for field in fields:
            points = self.series_values(snapshot, field)
            if len(points) >= 2:
                recent = points[-min(8, len(points)):]
                slope = (recent[-1][1] - recent[0][1]) / max(1, recent[-1][0] - recent[0][0]) * 60000
                forecasts.append({'field': field, 'latest': points[-1][1], 'changePerMinute': round(slope, 5),
                                  'horizonMinutes': 10, 'projected': round(points[-1][1] + slope * 10, 4),
                                  'method': '最近样本线性趋势', 'note': '短窗口趋势外推不是预测性诊断，请结合更多数据判断。'})
            timestamps = [point[0] for point in points]
            quality.append({'field': field, 'samples': len(points), 'duplicates': len(timestamps) - len(set(timestamps)),
                            'outOfOrder': 0, 'missing': len(points) == 0, 'note': '空值、缺失和重复单独标记，不用插值伪造读数。'})
        return {'correlations': correlations, 'forecasts': forecasts, 'quality': quality,
                'range': {'start': now_ms() - 600000, 'end': now_ms()},
                'note': '分析仅基于当前账户可见数据与可用时间窗口；样本不足时不输出相关系数。'}
