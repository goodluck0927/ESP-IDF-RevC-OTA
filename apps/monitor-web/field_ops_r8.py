"""第八轮：现场作业闭环强化。

在第七轮现场作业（二维码、扫码、现场照片、巡检计划与任务）之上补齐：

- 巡检路线：路线节点顺序、必检项、时间窗与负责人；
- 扫码签到：二维码签名 + 账户归属双重校验，签到绑定到具体巡检任务与巡检项；
- 照片标注：区域框、问题标签、严重程度、备注与关联设备；
- 异常一键转告警/工单：携带照片、传感器读数与 AI 事件上下文；
- 巡检报告：完成率、异常项、超时项、照片数量、负责人、生成时间与数据范围。

落盘与权限：
- 新增数据独立落在传入目录的 r8 子目录，**不改写第七轮落盘文件**；
- 复用第七轮 FieldOpsStore 的二维码签名校验、照片与任务读取；
- 所有公开方法接收 accounts.scope_of 产生的 scope，越权抛 PermissionError，
  不存在抛 LookupError，参数错误抛 ValueError。
"""
from copy import deepcopy
import json
import threading
import time
from pathlib import Path
from uuid import uuid4

import accounts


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


def _integer(value, name, minimum=0, maximum=10000000000000, default=None):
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
    if result != int(result):
        raise ValueError(name + '必须是整数')
    if result < minimum or result > maximum:
        raise ValueError(name + '超出允许范围')
    return int(result)


def _as_list(value, limit=64, item_limit=96):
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


def _clock(value, name):
    """时间窗使用 HH:MM 本地时间；不接受跨午夜的自由文本。"""
    value = _text(value, 5)
    if not value:
        return ''
    parts = value.split(':')
    if len(parts) != 2 or not all(part.isdigit() for part in parts):
        raise ValueError(name + '格式应为 HH:MM')
    hour, minute = int(parts[0]), int(parts[1])
    if hour > 23 or minute > 59 or len(parts[0]) != 2 or len(parts[1]) != 2:
        raise ValueError(name + '格式应为 HH:MM')
    return value


class FieldOpsR8:
    """现场作业闭环：路线、签到、标注、升级与报告。"""

    FILES = {
        'routes': 'field-routes.json',
        'checkins': 'field-checkins.json',
        'annotations': 'field-annotations.json',
        'escalations': 'field-escalations.json',
    }

    def __init__(self, store, runtime=None, platform=None, directory=None):
        self.store = store
        self.runtime = runtime
        self.platform = platform
        self.operations = None
        self.vision_confidence = None
        base = directory if directory is not None else getattr(store, 'directory', Path('.'))
        self.directory = Path(base) / 'r8'
        self.lock = threading.RLock()
        self.data = {name: [] for name in self.FILES}
        self.load()

    # ---------- 持久化 ----------
    def path(self, name):
        return self.directory / self.FILES[name]

    def load(self):
        with self.lock:
            for name in self.FILES:
                try:
                    value = json.loads(self.path(name).read_text(encoding='utf-8-sig'))
                except (OSError, ValueError, UnicodeError):
                    value = []
                self.data[name] = value if isinstance(value, list) else []
        return self

    def save(self, name):
        self.directory.mkdir(parents=True, exist_ok=True)
        target = self.path(name)
        temporary = target.with_suffix(target.suffix + '.tmp')
        temporary.write_text(json.dumps(self.data[name], ensure_ascii=False, indent=2) + '\n',
                             encoding='utf-8')
        temporary.replace(target)

    def _record(self, scope, action, target, result='ok', detail=''):
        """审计：只写操作者、动作、目标与结果，不写凭据。"""
        recorder = getattr(self.store, '_record', None)
        if callable(recorder):
            try:
                recorder(scope, action, target, result, detail)
                return
            except Exception:
                pass
        if self.platform is not None:
            try:
                self.platform.record_audit((scope or {}).get('name', ''), action, target,
                                           result, source='r8-field-ops', detail=detail)
            except Exception:
                pass

    # ---------- 范围 ----------
    def _owns(self, scope, row):
        return accounts.owns(scope, (row or {}).get('ownerUserId'))

    def _visible(self, scope, name):
        return [row for row in self.data[name]
                if not row.get('deletedAt') and self._owns(scope, row)]

    def _find(self, scope, name, resource_id, label='资源'):
        row = next((item for item in self.data[name]
                    if item.get('id') == resource_id and not item.get('deletedAt')), None)
        if row is None:
            raise LookupError(label + '不存在')
        if not self._owns(scope, row):
            raise PermissionError('无权查看该' + label)
        return row

    def _task(self, scope, task_id):
        """复用第七轮任务读取：保留其归属隔离与错误口径。"""
        getter = getattr(self.store, 'get_task', None)
        if not callable(getter):
            raise LookupError('第七轮现场作业模块不可用，无法读取巡检任务')
        try:
            return getter(task_id, scope)
        except LookupError:
            raise
        except PermissionError:
            raise

    def _photo(self, scope, photo_id):
        getter = getattr(self.store, 'get_photo', None)
        if not callable(getter):
            raise LookupError('现场照片模块不可用')
        return getter(photo_id, scope)

    # ---------- 巡检路线 ----------
    def _normalize_stops(self, stops):
        if stops is None:
            raise ValueError('巡检路线至少需要一个路线节点')
        if not isinstance(stops, (list, tuple)) or not stops:
            raise ValueError('巡检路线至少需要一个路线节点')
        rows = []
        for index, item in enumerate(stops):
            if not isinstance(item, dict):
                raise ValueError('路线节点格式无效')
            target = _text(item.get('targetId') or item.get('deviceId')
                           or item.get('cameraId') or item.get('qrId'), 96, True)
            window = item.get('timeWindow') or {}
            if not isinstance(window, dict):
                raise ValueError('时间窗格式无效')
            start = _clock(window.get('start'), '时间窗开始')
            end = _clock(window.get('end'), '时间窗结束')
            if start and end and start >= end:
                raise ValueError('时间窗开始时间必须早于结束时间')
            rows.append({
                'id': _text(item.get('id'), 40) or uuid4().hex[:10],
                'targetId': target,
                'targetKind': _text(item.get('targetKind'), 32) or 'device',
                'label': _text(item.get('label'), 80, True),
                'order': _integer(item.get('order', index + 1), '路线顺序', 1, 999, default=index + 1),
                'required': bool(item.get('required', True)),
                'timeWindow': {'start': start, 'end': end} if start or end else None,
                'note': _text(item.get('note'), 200),
            })
        if len(rows) > 64:
            raise ValueError('路线节点过多')
        orders = [row['order'] for row in rows]
        if len(set(orders)) != len(orders):
            raise ValueError('路线顺序不能重复')
        rows.sort(key=lambda row: row['order'])
        return rows

    def create_route(self, scope, payload):
        """创建巡检路线：节点顺序、必检项与时间窗一次性校验。"""
        if not isinstance(payload, dict):
            raise ValueError('路线参数格式无效')
        if len(self.data['routes']) >= 200:
            raise ValueError('巡检路线数量已达上限')
        owner = scope.get('userId') or ''
        if not owner:
            raise PermissionError('无法确定路线归属账户')
        route = {
            'id': uuid4().hex[:12],
            'ownerUserId': owner,
            'name': _text(payload.get('name'), 80, True),
            'regionId': _text(payload.get('regionId') or payload.get('region'), 64),
            'siteId': _text(payload.get('siteId') or payload.get('site'), 64),
            'responsible': _text(payload.get('responsible') or payload.get('assignee'), 64),
            'stops': self._normalize_stops(payload.get('stops')),
            'enabled': bool(payload.get('enabled', True)),
            'createdAt': now_ms(),
            'updatedAt': now_ms(),
        }
        with self.lock:
            self.data['routes'].append(route)
            self.save('routes')
        self._record(scope, 'field.r8.route.create', route['id'], detail=route['name'])
        return deepcopy(route)

    def list_routes(self, scope):
        rows = sorted(self._visible(scope, 'routes'), key=lambda item: item.get('createdAt', 0))
        return [deepcopy(row) for row in rows]

    def update_route(self, scope, route_id, payload):
        if not isinstance(payload, dict):
            raise ValueError('路线参数格式无效')
        route = self._find(scope, 'routes', route_id, '巡检路线')
        with self.lock:
            if 'name' in payload:
                route['name'] = _text(payload.get('name'), 80, True)
            if 'regionId' in payload or 'region' in payload:
                route['regionId'] = _text(payload.get('regionId') or payload.get('region'), 64)
            if 'siteId' in payload or 'site' in payload:
                route['siteId'] = _text(payload.get('siteId') or payload.get('site'), 64)
            if 'responsible' in payload or 'assignee' in payload:
                route['responsible'] = _text(payload.get('responsible') or payload.get('assignee'), 64)
            if 'enabled' in payload:
                route['enabled'] = bool(payload.get('enabled'))
            if 'stops' in payload:
                route['stops'] = self._normalize_stops(payload.get('stops'))
            route['updatedAt'] = now_ms()
            self.save('routes')
        self._record(scope, 'field.r8.route.update', route_id)
        return deepcopy(route)

    def delete_route(self, scope, route_id, confirmed=False):
        """软删除路线：保留历史签到记录，便于追溯。"""
        if not confirmed:
            raise ValueError('删除巡检路线前请确认')
        route = self._find(scope, 'routes', route_id, '巡检路线')
        with self.lock:
            route['deletedAt'] = now_ms()
            route['enabled'] = False
            self.save('routes')
        self._record(scope, 'field.r8.route.delete', route_id)
        return {'id': route_id, 'deleted': True}

    def _route_for_task(self, task):
        """按路线 ID 或目标设备匹配巡检路线。"""
        route_id = task.get('routeId') or task.get('route') or ''
        if route_id:
            for row in self.data['routes']:
                if row.get('id') == route_id and not row.get('deletedAt'):
                    return row
        targets = set(task.get('targets') or [])
        if not targets:
            return None
        for row in self.data['routes']:
            if row.get('deletedAt') or not row.get('enabled', True):
                continue
            if any(stop['targetId'] in targets for stop in row.get('stops', [])):
                return row
        return None

    # ---------- 扫码签到 ----------
    def checkin(self, scope, payload):
        """扫码签到：校验二维码签名与归属，并把签到绑定到任务与巡检项。"""
        if not isinstance(payload, dict):
            raise ValueError('签到参数格式无效')
        resolver = getattr(self.store, 'resolve_scan', None)
        if not callable(resolver):
            raise LookupError('第七轮扫码模块不可用，无法完成签到')
        raw = payload.get('payload') or payload.get('qrPayload') or payload.get('qrId')
        if not raw:
            raise ValueError('请提供二维码内容或二维码 ID')
        if isinstance(raw, str) and raw.strip() and not raw.startswith('field-ops://'):
            # 直接给二维码 ID 时也要走第七轮的归属校验，不能绕过签名。
            record = next((item for item in getattr(self.store, 'qr_codes', [])
                           if item.get('id') == raw.strip()), None)
            if record is None:
                raise LookupError('二维码不存在')
            visible = getattr(self.store, '_visible', None)
            if callable(visible) and not visible(scope, record):
                raise PermissionError('无权访问该二维码')
            qr = deepcopy(record)
        else:
            qr = resolver(raw, scope, recorded=False)
        task_id = _text(payload.get('taskId'), 40, True)
        task = self._task(scope, task_id)
        targets = set(task.get('targets') or [])
        if targets and qr.get('target') not in targets:
            raise ValueError('二维码目标不属于该巡检任务')
        item_id = _text(payload.get('itemId'), 40)
        items = task.get('items') or []
        if item_id and not any(item.get('id') == item_id for item in items):
            raise ValueError('巡检项不属于该任务')
        if not item_id:
            target = qr.get('target')
            matched = next((item for item in items if target and target in (task.get('targets') or [])), None)
            item_id = matched.get('id', '') if matched else ''
        position = payload.get('position')
        if position is not None and not isinstance(position, (str, dict)):
            raise ValueError('位置格式无效')
        if isinstance(position, dict):
            position = {
                'lat': position.get('lat'),
                'lng': position.get('lng'),
                'label': _text(position.get('label'), 120),
            }
        else:
            position = _text(position, 160)
        record = {
            'id': uuid4().hex[:12],
            'ownerUserId': scope.get('userId') or '',
            'qrId': qr.get('id', ''),
            'taskId': task_id,
            'itemId': item_id,
            'target': qr.get('target', ''),
            'targetKind': qr.get('kind', ''),
            'label': qr.get('label') or qr.get('target', ''),
            'regionId': task.get('region', ''),
            'siteId': task.get('site', ''),
            'position': position,
            'operator': scope.get('name') or scope.get('userId') or '',
            'offline': bool(payload.get('offline')),
            'at': now_ms(),
        }
        with self.lock:
            self.data['checkins'].append(record)
            if len(self.data['checkins']) > 2000:
                self.data['checkins'] = self.data['checkins'][-2000:]
            self.save('checkins')
        self._record(scope, 'field.r8.checkin', record['id'], detail=task_id)
        return deepcopy(record)

    # ---------- 巡检项跳过 ----------
    def skip_item(self, scope, task_id, item_id, reason):
        """跳过巡检项：必检项必须给出原因，普通项允许跳过。"""
        task = self._task(scope, task_id)
        item = next((row for row in (task.get('items') or [])
                     if row.get('id') == item_id), None)
        if item is None:
            raise LookupError('巡检项不存在')
        if task.get('status') == 'done':
            raise ValueError('已完成的任务不能再跳过巡检项')
        reason = _text(reason, 200)
        if bool(item.get('required', item.get('requirePhoto', False))) and not reason:
            raise ValueError('必检项跳过必须填写原因')
        if not reason:
            raise ValueError('请填写跳过原因，便于后续复核')
        updater = getattr(self.store, 'update_item', None)
        if not callable(updater):
            raise LookupError('第七轮巡检模块不可用，无法更新巡检项')
        updater(task_id, item_id, {'status': 'skipped', 'note': reason}, scope)
        record = {
            'id': uuid4().hex[:12],
            'ownerUserId': scope.get('userId') or '',
            'taskId': task_id,
            'itemId': item_id,
            'reason': reason,
            'operator': scope.get('name') or scope.get('userId') or '',
            'at': now_ms(),
        }
        with self.lock:
            self.data['checkins'].append({**record, 'kind': 'skip'})
            self.save('checkins')
        self._record(scope, 'field.r8.skip', item_id, detail=reason)
        return {'taskId': task_id, 'itemId': item_id, 'status': 'skipped',
                'reason': reason, 'at': record['at']}

    # ---------- 照片标注 ----------
    def annotate_photo(self, scope, photo_id, payload):
        """现场照片标注：区域框、问题标签、严重程度、备注与关联设备。"""
        if not isinstance(payload, dict):
            raise ValueError('标注参数格式无效')
        getter = getattr(self.store, 'get_photo', None)
        if not callable(getter):
            raise LookupError('第七轮照片模块不可用，无法标注')
        photo = getter(photo_id, scope)
        if photo is None:
            raise LookupError('现场照片不存在')
        regions = payload.get('regions')
        if regions is None:
            regions = []
        if not isinstance(regions, (list, tuple)):
            raise ValueError('标注区域格式无效')
        boxes = []
        for item in regions:
            if not isinstance(item, dict):
                raise ValueError('标注区域格式无效')
            box = {}
            for key in ('x', 'y', 'w', 'h'):
                value = _integer(item.get(key, 0), '标注' + key, 0, 100000, default=0)
                box[key] = value
            label = _text(item.get('label'), 40)
            if label:
                box['label'] = label
            boxes.append(box)
        if len(boxes) > 16:
            raise ValueError('标注区域过多')
        severity = _text(payload.get('severity'), 20) or 'medium'
        if severity not in ('low', 'medium', 'high'):
            raise ValueError('严重程度无效')
        annotation = {
            'id': uuid4().hex[:12],
            'ownerUserId': scope.get('userId') or '',
            'photoId': photo_id,
            'regions': boxes,
            'tags': _as_list(payload.get('tags'), 16, 32),
            'severity': severity,
            'note': _text(payload.get('note'), 500),
            'relatedDeviceId': _text(payload.get('relatedDeviceId'), 96),
            'relatedTaskId': _text(payload.get('relatedTaskId'), 40),
            'relatedEventId': _text(payload.get('relatedEventId'), 96),
            'operator': scope.get('name') or scope.get('userId') or '',
            'createdAt': now_ms(),
            'updatedAt': now_ms(),
        }
        with self.lock:
            existing = next((row for row in self.data['annotations']
                             if row.get('photoId') == photo_id and not row.get('deletedAt')
                             and self._owns(scope, row)), None)
            if existing is not None:
                annotation['id'] = existing['id']
                annotation['createdAt'] = existing.get('createdAt', now_ms())
                index = self.data['annotations'].index(existing)
                self.data['annotations'][index] = annotation
            else:
                self.data['annotations'].append(annotation)
            self.save('annotations')
        self._record(scope, 'field.r8.annotate', photo_id, detail=severity)
        return deepcopy(annotation)

    def list_annotations(self, scope, photo_id=None):
        rows = self._visible(scope, 'annotations')
        if photo_id:
            rows = [row for row in rows if row.get('photoId') == photo_id]
        return [deepcopy(row) for row in rows]

    # ---------- 异常升级 ----------
    def _sensor_snapshot(self, scope, task):
        """取与巡检目标相关的传感器读数（只读）。"""
        try:
            snapshot = self.runtime.snapshot(scope) if self.runtime else {}
        except Exception:
            return []
        targets = set(task.get('targets') or [])
        rows = []
        for sensor in snapshot.get('sensors') or []:
            if targets and sensor.get('id') not in targets:
                continue
            readings = {key: value for key, value in (sensor.get('readings') or {}).items()
                        if value is not None}
            rows.append({
                'sensorId': sensor.get('id', ''),
                'readings': readings,
                'fresh': bool(sensor.get('fresh')),
                'seenAt': sensor.get('seen', 0),
            })
        return rows

    def escalate(self, scope, task_id, item_id, payload):
        """异常一键转告警或工单，载荷携带照片、传感器读数与 AI 事件上下文。"""
        if not isinstance(payload, dict):
            raise ValueError('升级参数格式无效')
        task = self._task(scope, task_id)
        item = next((row for row in (task.get('items') or [])
                     if row.get('id') == item_id), None)
        if item is None:
            raise LookupError('巡检项不存在')
        kind = _text(payload.get('kind'), 16) or 'ticket'
        if kind not in ('alert', 'ticket'):
            raise ValueError('升级目标只能是告警或工单')
        photo_ids = _as_list(payload.get('photoIds'), 16, 40)
        if not photo_ids and isinstance(item.get('photos'), list):
            photo_ids = [str(pid) for pid in item['photos'] if isinstance(pid, str)][:16]
        for photo_id in photo_ids:
            self._photo(scope, photo_id)
        event_ids = _as_list(payload.get('eventIds'), 16, 40)
        if event_ids:
            if self.vision_confidence is None:
                raise LookupError('视觉事件模块不可用，无法校验关联事件')
            for event_id in event_ids:
                self.vision_confidence.event_detail(scope, event_id)
        severity = _text(payload.get('severity'), 20) or 'medium'
        if severity not in ('low', 'medium', 'high'):
            raise ValueError('严重程度无效')
        note = _text(payload.get('note'), 500)
        context = {
            'taskId': task_id,
            'taskName': task.get('name', ''),
            'itemId': item_id,
            'itemLabel': item.get('label', ''),
            'photoIds': photo_ids,
            'eventIds': event_ids,
            'readings': self._sensor_snapshot(scope, task),
            'region': task.get('region', ''),
            'site': task.get('site', ''),
            'severity': severity,
            'note': note,
        }
        record = {
            'id': uuid4().hex[:12],
            'ownerUserId': scope.get('userId') or '',
            'kind': kind,
            'refId': '',
            'taskId': task_id,
            'itemId': item_id,
            'context': context,
            'operator': scope.get('name') or scope.get('userId') or '',
            'status': 'created',
            'createdAt': now_ms(),
        }
        message = ('巡检异常：' + str(task.get('name', '')) + ' / ' + str(item.get('label', ''))
                   + '（' + severity + '）')
        if note:
            message += ' ' + note
        created = None
        if kind == 'alert' and self.platform is not None:
            raiser = getattr(self.platform, 'raise_alert', None)
            if callable(raiser):
                level = {'low': 'info', 'medium': 'warning', 'high': 'critical'}[severity]
                created = raiser(level, 'field-ops', message,
                                 ref='inspection:' + item_id,
                                 owner_user_id=scope.get('userId') or '')
            else:
                raise LookupError('告警服务不可用，异常尚未转成告警')
        elif kind == 'ticket' and self.platform is not None:
            if self.operations is not None:
                created = self.operations.save_ticket(scope, {
                    'title': message, 'type': 'inspection',
                    'priority': {'low': 'low', 'medium': 'normal', 'high': 'high'}[severity],
                    'deviceRole': item.get('target') or (task.get('targets') or [''])[0],
                    'description': note or message,
                    'relatedEvents': event_ids,
                })
            for holder in (self.platform, self.runtime):
                if created is not None:
                    break
                creator = getattr(holder, 'create_ticket', None) if holder is not None else None
                if callable(creator):
                    try:
                        created = creator({
                            'title': message,
                            'type': 'inspection',
                            'priority': severity,
                            'ownerUserId': scope.get('userId') or '',
                            'ref': 'inspection:' + item_id,
                        })
                    except Exception:
                        created = None
                    if created is not None:
                        break
        if isinstance(created, dict):
            record['refId'] = str(created.get('id') or created.get('alertId') or '')
        elif created is not None:
            record['refId'] = str(created)
        if not record['refId']:
            raise LookupError('目标服务未返回记录编号，请检查告警或工单服务')
        with self.lock:
            self.data['escalations'].append(record)
            self.save('escalations')
        self._record(scope, 'field.r8.escalate', item_id, detail=kind)
        result = deepcopy(record)
        return result

    # ---------- 任务详情与报告 ----------
    def task_detail(self, scope, task_id):
        """在第七轮任务基础上补路线顺序、必检项、时间窗与签到记录。"""
        task = deepcopy(self._task(scope, task_id))
        route = self._route_for_task(task)
        if route is not None and not self._owns(scope, route):
            route = None
        targets = set(task.get('targets') or [])
        items = task.get('items') or []
        route_stops = route.get('stops') if route else []
        for item in items:
            item_id = item.get('id', '')
            item['checkins'] = [deepcopy(row) for row in self._visible(scope, 'checkins')
                                if row.get('taskId') == task_id
                                and row.get('itemId') == item_id
                                and row.get('kind') != 'skip']
            item['skipRecords'] = [deepcopy(row) for row in self.data['checkins']
                                   if row.get('taskId') == task_id
                                   and row.get('itemId') == item_id
                                   and row.get('kind') == 'skip'
                                   and self._owns(scope, row)]
            item['required'] = bool(item.get('required', item.get('requirePhoto', False)))
            matched = None
            for stop in route_stops:
                if stop['targetId'] == item.get('target') or (
                        not item.get('target') and len(targets) == 1
                        and stop['targetId'] in targets):
                    matched = stop
                    break
            if matched is not None:
                item['order'] = matched['order']
                item['timeWindow'] = matched['timeWindow']
                item['required'] = matched['required']
        task['route'] = deepcopy(route) if route else None
        task['routeStops'] = deepcopy(route_stops)
        task['checkins'] = [deepcopy(row) for row in self._visible(scope, 'checkins')
                            if row.get('taskId') == task_id and row.get('kind') != 'skip']
        task['escalations'] = [deepcopy(row) for row in self._visible(scope, 'escalations')
                               if row.get('taskId') == task_id]
        task['progress'] = self.report(scope, task_id)
        return task

    def report(self, scope, task_id):
        """巡检报告：完成率、异常项、超时项、照片数量、负责人、生成时间与数据范围。"""
        task = self._task(scope, task_id)
        items = task.get('items') or []
        total = len(items)
        done = sum(1 for item in items if item.get('status') in (
            'ok', 'abnormal', 'out_of_range', 'missing_photo', 'skipped'))
        abnormal = sum(1 for item in items if item.get('status') in ('abnormal', 'out_of_range'))
        overdue = sum(1 for item in items if item.get('status') == 'overdue')
        if task.get('status') == 'overdue':
            overdue = max(overdue, 1)
        photo_ids = set()
        for item in items:
            for pid in item.get('photos') or []:
                if isinstance(pid, str):
                    photo_ids.add(pid)
        photo_count = len(photo_ids)
        checkins = [row for row in self._visible(scope, 'checkins')
                    if row.get('taskId') == task_id and row.get('kind') != 'skip']
        escalations = [row for row in self._visible(scope, 'escalations')
                       if row.get('taskId') == task_id]
        now = now_ms()
        completion = round(done / total * 100, 1) if total else 0.0
        overdue_flag = bool(task.get('dueAt') and task.get('dueAt') < now
                            and task.get('status') != 'done')
        return {
            'taskId': task_id,
            'taskName': task.get('name', ''),
            'region': task.get('region', ''),
            'site': task.get('site', ''),
            'status': task.get('status', ''),
            'assignee': task.get('assignee', ''),
            'responsible': task.get('assignee', ''),
            'ownerUserId': task.get('ownerUserId', ''),
            'createdBy': task.get('createdBy', ''),
            'totalItems': total,
            'completedItems': done,
            'completionRate': completion,
            'abnormalItems': abnormal,
            'overdueItems': overdue,
            'overdue': overdue_flag,
            'photoCount': photo_count,
            'checkinCount': len(checkins),
            'escalationCount': len(escalations),
            'skippedItems': sum(1 for item in items if item.get('status') == 'skipped'),
            'dueAt': task.get('dueAt'),
            'startedAt': task.get('startedAt'),
            'completedAt': task.get('completedAt'),
            'generatedAt': now,
            'scope': '我的设备' if not scope.get('admin') else '全部设备',
            'dataRange': {'start': task.get('createdAt'), 'end': now},
        }


def register_field_ops_api_r8(app, runtime, platform, directory):
    """注册第八轮现场作业闭环路由；重复注册直接返回已有实例。"""
    existing = app.extensions.get('revc_field_ops_r8')
    if existing is not None:
        return existing

    modules = app.extensions.get('revc_round7_modules', {})
    store = modules.get('field_ops') if isinstance(modules, dict) else None
    if store is None:
        raise RuntimeError('第七轮现场作业模块不可用，第八轮现场作业闭环无法注册')

    service = FieldOpsR8(store, runtime, platform, directory)
    service.operations = modules.get('operations')
    if service.operations is None:
        service.operations = app.extensions.get('revc_operations')
    service.vision_confidence = (app.extensions.get('revc_vision_r8') or {}).get('confidence')
    app.extensions['revc_field_ops_r8'] = service

    from flask import jsonify, request

    def current():
        from flask import current_app
        getter = current_app.extensions.get('revc_current_account')
        item = getter() if callable(getter) else None
        return item or {}

    def call(permission, task):
        account = current()
        if not account.get('id'):
            return jsonify(error='请重新登录', code='UNAUTHORIZED'), 401
        scope = accounts.scope_of(account)
        allowed = accounts.can(account, permission)
        if not allowed and permission == 'report:export':
            allowed = accounts.can(account, 'field:manage')
        if not allowed:
            platform.record_audit(scope.get('name', ''), 'permission_denied', permission,
                                   'denied', source=request.path)
            return jsonify(error='无权执行该操作，请联系管理员开通权限。', code='FORBIDDEN'), 403
        try:
            result = task(scope, account)
            return jsonify(result) if isinstance(result, dict) else result
        except PermissionError as error:
            platform.record_audit(scope.get('name', ''), 'resource_access_denied',
                                   request.path, 'denied')
            return jsonify(error=str(error), code='FORBIDDEN'), 403
        except LookupError as error:
            platform.record_audit(scope.get('name', ''), 'resource_missing',
                                   request.path, 'not_found')
            return jsonify(error=str(error), code='NOT_FOUND'), 404
        except (ValueError, TypeError) as error:
            return jsonify(error=str(error), code='BAD_REQUEST'), 400
        except Exception:
            platform.record_audit(scope.get('name', ''), 'field_ops_request_failed',
                                   request.path, 'error')
            return jsonify(error='现场作业服务暂时不可用，请稍后重试。', code='INTERNAL_ERROR'), 500

    def body():
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            raise ValueError('请求参数格式无效')
        return data

    @app.get('/api/r8/field-ops/routes')
    def r8_field_routes():
        def task(scope, account):
            rows = service.list_routes(scope)
            return {'items': rows, 'total': len(rows)}
        return call('field:manage', task)

    @app.post('/api/r8/field-ops/routes')
    def r8_field_route_create():
        def task(scope, account):
            return service.create_route(scope, body())
        return call('field:manage', task)

    @app.patch('/api/r8/field-ops/routes/<route_id>')
    def r8_field_route_update(route_id):
        def task(scope, account):
            return service.update_route(scope, route_id, body())
        return call('field:manage', task)

    @app.delete('/api/r8/field-ops/routes/<route_id>')
    def r8_field_route_delete(route_id):
        def task(scope, account):
            data = request.get_json(silent=True) or {}
            return service.delete_route(scope, route_id, data.get('confirmed') is True)
        return call('field:manage', task)

    @app.get('/api/r8/field-ops/tasks/<task_id>')
    def r8_field_task_detail(task_id):
        def task(scope, account):
            return service.task_detail(scope, task_id)
        return call('field:manage', task)

    @app.post('/api/r8/field-ops/checkin')
    def r8_field_checkin():
        def task(scope, account):
            return service.checkin(scope, body())
        return call('field:manage', task)

    @app.post('/api/r8/field-ops/tasks/<task_id>/items/<item_id>/skip')
    def r8_field_item_skip(task_id, item_id):
        def task(scope, account):
            return service.skip_item(scope, task_id, item_id, body().get('reason'))
        return call('field:manage', task)

    @app.post('/api/r8/field-ops/photos/<photo_id>/annotate')
    def r8_field_photo_annotate(photo_id):
        def task(scope, account):
            return service.annotate_photo(scope, photo_id, body())
        return call('field:manage', task)

    @app.post('/api/r8/field-ops/tasks/<task_id>/items/<item_id>/escalate')
    def r8_field_item_escalate(task_id, item_id):
        def task(scope, account):
            return service.escalate(scope, task_id, item_id, body())
        return call('field:manage', task)

    @app.get('/api/r8/field-ops/tasks/<task_id>/report')
    def r8_field_task_report(task_id):
        def task(scope, account):
            return service.report(scope, task_id)
        return call('report:export', task)

    @app.get('/api/r8/field-ops/annotations')
    def r8_field_annotations():
        def task(scope, account):
            rows = service.list_annotations(scope, request.args.get('photoId'))
            return {'items': rows, 'total': len(rows)}
        return call('field:manage', task)

    return service
