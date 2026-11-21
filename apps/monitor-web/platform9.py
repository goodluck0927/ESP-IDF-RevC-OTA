"""Ninth-round organization, site, area and authorization hierarchy."""
from copy import deepcopy
from hashlib import sha256
from math import isfinite
from pathlib import Path
import json
import threading
import time
from uuid import uuid4

import accounts


SITE_TYPES = ('greenhouse', 'plastic_house', 'workshop', 'campus', 'lab', 'warehouse', 'custom')
RESOURCE_KINDS = ('site', 'area', 'device', 'camera', 'export', 'control', 'model')
GRANT_SCOPES = ('read', 'control', 'manage')
ASSET_KINDS = ('device', 'sensor')
METRICS = ('temperature', 'humidity', 'illuminance', 'co2', 'soil')
METRIC_FIELDS = {'soil': ('soil', 'soil_moisture', 'soil_temperature')}
METRIC_UNITS = {'temperature': '°C', 'humidity': '%RH', 'illuminance': 'lx',
                'co2': 'ppm', 'soil': '%', 'soil_moisture': '%', 'soil_temperature': '°C'}
COLLECTIONS = {
    'organizations': 'organizations.json',
    'sites': 'sites.json',
    'areas': 'areas.json',
    'assets': 'assets.json',
    'grants': 'grants.json',
    'migrations': 'migrations.json',
}


def now_ms():
    return int(time.time() * 1000)


def text(value, limit=120, required=False):
    if value is None:
        value = ''
    if not isinstance(value, str):
        raise ValueError('文本字段格式无效')
    value = value.strip()
    if required and not value:
        raise ValueError('必填内容不能为空')
    return value[:limit]


def _public(row, **extra):
    if not isinstance(row, dict):
        return None
    result = deepcopy(row)
    result.update(extra)
    return result


def _identifier(value, label='资源 ID'):
    value = text(value, 65, True)
    if len(value) > 64 or any(ord(char) < 32 for char in value):
        raise ValueError(label + '格式无效')
    return value


def _number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    value = float(value)
    return value if isfinite(value) else None


def _round(value):
    return round(value, 3)


class PlatformHierarchyStore:
    def __init__(self, directory, platform=None, runtime=None):
        self.directory = Path(directory)
        self.directory.mkdir(parents=True, exist_ok=True)
        self.platform = platform
        self.runtime = runtime
        self.lock = threading.RLock()
        self.data = {name: [] for name in COLLECTIONS}

    def load(self):
        with self.lock:
            for name, filename in COLLECTIONS.items():
                try:
                    value = json.loads((self.directory / filename).read_text(encoding='utf-8-sig'))
                except (OSError, ValueError, UnicodeError):
                    value = []
                self.data[name] = value if isinstance(value, list) else []

    def save(self, name):
        target = self.directory / COLLECTIONS[name]
        temporary = target.with_suffix('.json.tmp')
        temporary.write_text(json.dumps(self.data[name], ensure_ascii=False, indent=2) + '\n',
                              encoding='utf-8')
        temporary.replace(target)

    def audit(self, scope, action, target, result='success'):
        if self.platform:
            self.platform.record_audit(scope.get('name', ''), action, target, result,
                                       source='r9-platform')

    def _organization(self, organization_id=''):
        rows = self.data['organizations']
        if organization_id:
            item = next((row for row in rows if row.get('id') == organization_id), None)
        else:
            item = next((row for row in rows if row.get('default')), None) or (rows[0] if rows else None)
        if item is None:
            raise LookupError('组织不存在，请先初始化平台层级')
        return item

    def _site(self, site_id):
        item = next((row for row in self.data['sites'] if row.get('id') == site_id), None)
        if item is None:
            raise LookupError('站点不存在')
        return item

    def _area(self, area_id):
        item = next((row for row in self.data['areas'] if row.get('id') == area_id), None)
        if item is None:
            raise LookupError('区域不存在')
        return item

    def _grants(self, scope):
        if scope.get('admin'):
            return list(self.data['grants'])
        user_id = scope.get('userId')
        now = now_ms()
        return [row for row in self.data['grants']
                if row.get('userId') == user_id and not row.get('revokedAt')
                and row.get('scope') in GRANT_SCOPES
                and isinstance(row.get('expiresAt'), (int, float))
                and row.get('expiresAt', 0) > now]

    def _authorized_site_ids(self, scope):
        if scope.get('admin'):
            return {row.get('id') for row in self.data['sites']}
        result = set()
        for grant in self._grants(scope):
            if grant.get('kind') == 'site':
                result.add(grant.get('resourceId'))
            elif grant.get('kind') == 'area':
                area = self._find_row(self.data['areas'], grant.get('resourceId'))
                if area:
                    result.add(area.get('siteId'))
        return {item for item in result if item}

    @staticmethod
    def _find_row(rows, row_id):
        return next((row for row in rows if row.get('id') == row_id), None)

    def can_access_site(self, scope, site_id):
        return site_id in self._authorized_site_ids(scope)

    def can_access_area(self, scope, area_id):
        area = self._area(area_id)
        if scope.get('admin'):
            return True
        for grant in self._grants(scope):
            if grant.get('kind') == 'area' and grant.get('resourceId') == area_id:
                return True
            if grant.get('kind') == 'site' and grant.get('resourceId') == area.get('siteId'):
                return True
        return False

    def _authorized_area_ids(self, scope, site_id=None):
        if scope.get('admin'):
            return {row['id'] for row in self.data['areas']
                    if not site_id or row.get('siteId') == site_id}
        whole_sites = {row.get('resourceId') for row in self._grants(scope)
                       if row.get('kind') == 'site'}
        return {row['id'] for row in self.data['areas']
                if (not site_id or row.get('siteId') == site_id)
                and (row.get('siteId') in whole_sites
                     or any(row.get('id') == grant.get('resourceId')
                            for grant in self._grants(scope) if grant.get('kind') == 'area'))}

    def _authorized_sites(self, scope):
        return [row for row in self.data['sites'] if row.get('id') in self._authorized_site_ids(scope)]

    def _require_asset_scope(self, scope, site_id, area_id):
        if scope.get('admin'):
            return
        # 资源写操作只接受目标站点的站点级 control/manage，区域授权不能外溢。
        if not any(grant.get('resourceId') == site_id and grant.get('scope') in ('control', 'manage')
                   for grant in self._grants(scope) if grant.get('kind') == 'site'):
            raise PermissionError('绑定或解绑资源需要目标站点的 control 或 manage 授权')

    def _snapshot(self, scope):
        try:
            result = self.runtime.snapshot(scope)
        except AttributeError:
            result = {'devices': (self.runtime.devices_payload(scope) or {}).get('devices', []),
                      'sensors': []}
        if not isinstance(result, dict):
            raise ValueError('运行时快照格式无效')
        return result

    def _owner(self, kind, resource_id, resource=None, scope=None):
        resource = resource if isinstance(resource, dict) else {}
        if resource.get('ownerUserId') is not None:
            return str(resource.get('ownerUserId') or '')
        owners = getattr(self.runtime, 'owners', {})
        if isinstance(owners, dict):
            nested = owners.get(kind + 's')
            if isinstance(nested, dict) and resource_id in nested:
                return str(nested.get(resource_id) or '')
            # 第七轮测试替身采用扁平的设备 owners；真实运行时采用嵌套表。
            if kind == 'device' and 'devices' not in owners and resource_id in owners:
                return str(owners.get(resource_id) or '')
        method = getattr(self.runtime, 'owner_of' if kind == 'device' else 'owner_of_sensor', None)
        if callable(method):
            owner = method(resource_id)
            if owner is not None:
                return str(owner or '')
        if scope and not scope.get('admin'):
            # snapshot(scope) 已完成 owner 过滤；未知归属不能借此跨用户授权。
            return scope.get('userId', '')
        return ''

    def _resources(self, scope, snapshot=None):
        snapshot = snapshot if snapshot is not None else self._snapshot(scope)
        # devices_payload 提供真实 ownerUserId；第七轮替身没有该方法，直接使用 snapshot。
        try:
            device_items = (self.runtime.devices_payload(scope) or {}).get('devices', [])
        except AttributeError:
            device_items = snapshot.get('devices') or []
        device_by_id = {row.get('role'): row for row in device_items if isinstance(row, dict)}
        resources = {}
        for kind, key in (('device', 'devices'), ('sensor', 'sensors')):
            for item in snapshot.get(key) or []:
                if not isinstance(item, dict):
                    continue
                resource_id = item.get('role') if kind == 'device' else item.get('id')
                if not isinstance(resource_id, str) or not resource_id:
                    continue
                source = device_by_id.get(resource_id, item) if kind == 'device' else item
                resources[(kind, resource_id)] = dict(
                    item, ownerUserId=self._owner(kind, resource_id, source, scope))
        return resources

    def _asset(self, kind, resource_id):
        return next((row for row in self.data['assets']
                     if row.get('resourceKind') == kind and row.get('resourceId') == resource_id), None)

    def _visible_assets(self, scope, snapshot=None, kind=''):
        resources = self._resources(scope, snapshot)
        result = []
        for row in self.data['assets']:
            key = (row.get('resourceKind'), row.get('resourceId'))
            resource = resources.get(key)
            if resource is None or (kind and key[0] != kind):
                continue
            owner = resource.get('ownerUserId', '')
            if row.get('ownerUserId', '') != owner:
                continue
            if not scope.get('admin') and not accounts.owns(scope, owner):
                continue
            if not self.can_access_area(scope, row.get('areaId', '')):
                continue
            result.append((row, resource))
        return result

    def bind_asset(self, scope, payload):
        kind = payload.get('resourceKind')
        if kind not in ASSET_KINDS:
            raise ValueError('资源类型仅支持 device 或 sensor')
        resource_id = _identifier(payload.get('resourceId'))
        site_id = _identifier(payload.get('siteId'), '站点 ID')
        area_id = _identifier(payload.get('areaId'), '区域 ID')
        with self.lock:
            area = self._area(area_id)
            if area.get('siteId') != site_id:
                raise ValueError('区域必须属于目标站点')
            self._site(site_id)
            if not self.can_access_area(scope, area_id):
                raise PermissionError('无权绑定到该区域')
            self._require_asset_scope(scope, site_id, area_id)
            resource = self._resources(scope).get((kind, resource_id))
            if resource is None:
                raise LookupError('资源不存在或当前用户不可见')
            owner = resource.get('ownerUserId', '')
            if not scope.get('admin') and not accounts.owns(scope, owner):
                raise PermissionError('不能绑定其他用户的资源')
            row = self._asset(kind, resource_id)
            if row is None:
                row = {'resourceKind': kind, 'resourceId': resource_id, 'createdAt': now_ms()}
                self.data['assets'].append(row)
            row.update(siteId=site_id, areaId=area_id, ownerUserId=owner, updatedAt=now_ms())
            self.save('assets')
        self.audit(scope, 'asset_bind', kind + ':' + resource_id)
        return _public(row)

    def unbind_asset(self, scope, kind, resource_id, confirmed=False):
        if kind not in ASSET_KINDS:
            raise ValueError('资源类型仅支持 device 或 sensor')
        resource_id = _identifier(resource_id)
        if not confirmed:
            raise ValueError('解绑资源需要二次确认')
        with self.lock:
            row = self._asset(kind, resource_id)
            if row is None:
                raise LookupError('资源尚未绑定')
            self._area(row.get('areaId', ''))
            self._require_asset_scope(scope, row.get('siteId', ''), row.get('areaId', ''))
            resource = self._resources(scope).get((kind, resource_id))
            if resource is None:
                raise LookupError('资源不存在或当前用户不可见')
            owner = resource.get('ownerUserId', '')
            if not scope.get('admin') and (not accounts.owns(scope, owner)
                                           or row.get('ownerUserId', '') != owner):
                raise PermissionError('不能解绑其他用户的资源')
            self.data['assets'].remove(row)
            self.save('assets')
        self.audit(scope, 'asset_unbind', kind + ':' + resource_id)
        return {'ok': True, 'resourceKind': kind, 'resourceId': resource_id}

    def initialize(self, scope, payload=None):
        payload = payload if isinstance(payload, dict) else {}
        with self.lock:
            if self.data['organizations']:
                raise ValueError('平台层级已初始化')
            organization = {
                'id': uuid4().hex[:12],
                'name': text(payload.get('organizationName') or '默认组织', 80, True),
                'default': True,
                'timezone': text(payload.get('timezone') or 'Asia/Shanghai', 40),
                'createdAt': now_ms(),
            }
            site = {
                'id': uuid4().hex[:12],
                'organizationId': organization['id'],
                'name': text(payload.get('siteName') or '默认站点', 80, True),
                'type': payload.get('siteType') if payload.get('siteType') in SITE_TYPES else 'greenhouse',
                'default': True,
                'location': text(payload.get('location'), 160),
                'areaSizeM2': payload.get('areaSizeM2') if isinstance(payload.get('areaSizeM2'), (int, float)) and payload.get('areaSizeM2') >= 0 else 0,
                'ownerName': text(payload.get('ownerName'), 60),
                'timezone': organization['timezone'],
                'status': 'active',
                'createdAt': now_ms(),
            }
            area = {
                'id': uuid4().hex[:12],
                'organizationId': organization['id'],
                'siteId': site['id'],
                'parentId': '',
                'name': '默认区域',
                'floorplan': '',
                'createdAt': now_ms(),
            }
            self.data['organizations'].append(organization)
            self.data['sites'].append(site)
            self.data['areas'].append(area)
            for name in COLLECTIONS:
                self.save(name)
        self.audit(scope, 'platform_initialize', organization['id'])
        return {'organization': _public(organization), 'site': _public(site), 'area': _public(area)}

    def hierarchy_payload(self, scope):
        if not self.data['organizations']:
            return {'initialized': False, 'organizations': [], 'sites': [], 'areas': []}
        site_ids = self._authorized_site_ids(scope)
        sites = [_public(row) for row in self.data['sites'] if row.get('id') in site_ids]
        area_ids = self._authorized_area_ids(scope)
        areas = [_public(row) for row in self.data['areas'] if row.get('id') in area_ids]
        return {
            'initialized': True,
            'organizations': [_public(row) for row in self.data['organizations']],
            'sites': sites,
            'areas': areas,
        }

    def save_site(self, scope, payload, site_id=None, *, allow_create=False):
        name = text(payload.get('name'), 80, True)
        site_type = payload.get('type', 'greenhouse')
        if site_type not in SITE_TYPES:
            raise ValueError('站点类型无效')
        with self.lock:
            if site_id:
                row = self._site(site_id)
                if not self.can_access_site(scope, site_id):
                    raise PermissionError('无权查看该站点')
            else:
                if not allow_create and not scope.get('admin'):
                    raise PermissionError('缺少创建站点权限')
                organization = self._organization(payload.get('organizationId'))
                row = {
                    'id': uuid4().hex[:12], 'organizationId': organization['id'],
                    'default': False, 'status': 'active', 'createdAt': now_ms(),
                }
                self.data['sites'].append(row)
            row.update(name=name, type=site_type,
                       location=text(payload.get('location'), 160),
                       areaSizeM2=payload.get('areaSizeM2') if isinstance(payload.get('areaSizeM2'), (int, float)) and payload.get('areaSizeM2') >= 0 else row.get('areaSizeM2', 0),
                       ownerName=text(payload.get('ownerName'), 60),
                       timezone=text(payload.get('timezone') or row.get('timezone') or 'Asia/Shanghai', 40),
                       status=text(payload.get('status') or 'active', 20),
                       updatedAt=now_ms())
            self.save('sites')
        self.audit(scope, 'site_save', row['id'])
        return _public(row)

    def save_area(self, scope, payload, area_id=None):
        with self.lock:
            site = self._site(payload.get('siteId', '') if not area_id else self._area(area_id).get('siteId'))
            site_id = site['id']
            if not self.can_access_site(scope, site_id):
                raise PermissionError('无权管理该站点区域')
            parent_id = text(payload.get('parentId'), 32)
            if parent_id:
                parent = self._area(parent_id)
                if parent.get('siteId') != site_id:
                    raise ValueError('父级区域必须属于同一站点')
            if area_id:
                row = self._area(area_id)
                if row.get('siteId') != site_id:
                    raise ValueError('区域站点不匹配')
            else:
                row = {'id': uuid4().hex[:12], 'organizationId': site['organizationId'],
                       'siteId': site_id, 'createdAt': now_ms()}
                self.data['areas'].append(row)
            row.update(name=text(payload.get('name'), 80, True), parentId=parent_id,
                       floorplan=text(payload.get('floorplan'), 500),
                       position=payload.get('position') if isinstance(payload.get('position'), dict) else {},
                       updatedAt=now_ms())
            self.save('areas')
        self.audit(scope, 'area_save', row['id'])
        return _public(row)

    def grant(self, scope, payload):
        user_id = text(payload.get('userId'), 64, True)
        kind = payload.get('kind')
        grant_scope = payload.get('scope')
        if kind not in RESOURCE_KINDS or grant_scope not in GRANT_SCOPES:
            raise ValueError('授权类型或范围无效')
        if not scope.get('admin'):
            raise PermissionError('仅组织管理员可授权')
        resource_id = text(payload.get('resourceId'), 64, required=True)
        if kind == 'site':
            self._site(resource_id)
        elif kind == 'area':
            self._area(resource_id)
        expires_at = int(payload.get('expiresAt') or 0)
        if expires_at and expires_at <= now_ms():
            raise ValueError('授权到期时间必须晚于当前时间')
        row = {'id': uuid4().hex[:12], 'userId': user_id, 'kind': kind,
               'resourceId': resource_id, 'scope': grant_scope, 'expiresAt': expires_at,
               'createdAt': now_ms(), 'createdBy': scope.get('userId', '')}
        with self.lock:
            self.data['grants'].append(row)
            self.save('grants')
        self.audit(scope, 'authorization_grant', row['id'])
        return _public(row)

    def revoke_grant(self, scope, grant_id, confirmed=False):
        if not confirmed:
            raise ValueError('撤销授权需要二次确认')
        if not scope.get('admin'):
            raise PermissionError('仅组织管理员可撤销授权')
        with self.lock:
            row = self._find_row(self.data['grants'], grant_id)
            if row is None:
                raise LookupError('授权不存在')
            row['expiresAt'] = now_ms()
            row['revokedAt'] = now_ms()
            self.save('grants')
        self.audit(scope, 'authorization_revoke', grant_id)
        return {'ok': True, 'id': grant_id}

    def grants_payload(self, scope, user_id=''):
        if not scope.get('admin') and user_id and user_id != scope.get('userId'):
            raise PermissionError('无权查看其他用户授权')
        rows = [deepcopy(row) for row in self.data['grants']
                if (scope.get('admin') or row.get('userId') == scope.get('userId'))
                and (not user_id or row.get('userId') == user_id)]
        rows.sort(key=lambda row: row.get('createdAt') or 0, reverse=True)
        return {'grants': rows, 'total': len(rows)}

    def migrate_default_hierarchy(self, scope, confirmed=False):
        if not confirmed:
            raise ValueError('层级迁移需要二次确认')
        if not scope.get('admin'):
            raise PermissionError('仅管理员可执行迁移')
        with self.lock:
            if not self.data['organizations']:
                raise ValueError('请先初始化组织、站点和默认区域')
            organization = self._organization()
            site = next((row for row in self.data['sites'] if row.get('default')), None)
            if site is None:
                raise ValueError('默认站点不存在')
            area = next((row for row in self.data['areas'] if row.get('siteId') == site['id']), None)
            if area is None:
                raise ValueError('默认区域不存在')
            devices = [resource for (kind, _), resource in
                       self._resources({'admin': True, 'userId': ''}).items() if kind == 'device']
            changes = []
            success = failed = skipped = 0
            before_assets = deepcopy(self.data['assets'])
            owners = deepcopy(getattr(self.runtime, 'owners', {}))
            for device in devices:
                resource_id = device.get('role')
                owner = device.get('ownerUserId', '')
                try:
                    if not resource_id or not owner:
                        raise ValueError('设备缺少 ID 或原始 owner')
                    existing = self._asset('device', resource_id)
                    if existing is not None:
                        if (existing.get('siteId'), existing.get('areaId'), existing.get('ownerUserId')) != (site['id'], area['id'], owner):
                            raise ValueError('设备已有关联，不能用默认迁移覆盖')
                        skipped += 1
                        continue
                    row = {'resourceKind': 'device', 'resourceId': resource_id,
                           'siteId': site['id'], 'areaId': area['id'], 'ownerUserId': owner,
                           'createdAt': now_ms(), 'updatedAt': now_ms(), 'source': 'default-migration'}
                    changes.append({'before': None, 'after': deepcopy(row)})
                    self.data['assets'].append(row)
                    success += 1
                except (TypeError, ValueError):
                    failed += 1
            migration_id = uuid4().hex[:12]
            snapshot = {'migrationId': migration_id, 'organizationId': organization['id'],
                        'siteId': site['id'], 'areaId': area['id'], 'at': now_ms(),
                        'beforeAssets': before_assets, 'changes': changes,
                        'originalOwners': owners}
            checksum = sha256(json.dumps(snapshot, ensure_ascii=False, sort_keys=True,
                                         separators=(',', ':')).encode('utf-8')).hexdigest()
            report = {
                'id': migration_id, 'organizationId': organization['id'], 'siteId': site['id'],
                'areaId': area['id'], 'at': now_ms(),
                'success': success, 'failed': failed, 'skipped': skipped,
                'total': len(devices), 'checksum': checksum,
                'checksumAlgorithm': 'sha256',
                'rollbackFile': COLLECTIONS['migrations'],
                'rollbackSnapshot': snapshot,
                'historyMigrated': False,
                'note': '仅保存当前设备挂载关联，不迁移历史数据，不修改 runtime owners',
            }
            snapshot['migrationId'] = report['id']
            self.data['migrations'].append(report)
            self.save('assets')
            self.save('migrations')
        self.audit(scope, 'hierarchy_migration', report['id'])
        return _public(report)

    def _alerts(self, scope):
        items = (self.platform.alerts_payload(scope) or {}).get('items', [])
        return [row for row in items if isinstance(row, dict)
                and row.get('status') in ('new', 'acknowledged', 'processing')]

    def overview(self, scope):
        sites = self._authorized_sites(scope)
        area_ids = self._authorized_area_ids(scope)
        areas = [row for row in self.data['areas'] if row.get('id') in area_ids]
        snapshot = self._snapshot(scope)
        assets = self._visible_assets(scope, snapshot)
        devices = [(row, resource) for row, resource in assets if row.get('resourceKind') == 'device']
        linked_ids = {(row.get('resourceKind'), row.get('resourceId')) for row, _ in assets}
        alerts = self._alerts(scope)
        rows = []
        for site in sites:
            site_area_ids = {row['id'] for row in areas if row.get('siteId') == site['id']}
            site_devices = [(row, resource) for row, resource in devices if row.get('areaId') in site_area_ids]
            site_sources = {resource_id for kind, resource_id in linked_ids
                            if any(row.get('areaId') in site_area_ids and row.get('resourceId') == resource_id
                                   and row.get('resourceKind') == kind for row, _ in assets)}
            site_alerts = [row for row in alerts if row.get('source') in site_sources]
            count = len(site_devices)
            online = sum(1 for row, resource in site_devices
                         if resource.get('connected') is True or resource.get('fresh') is True)
            online_rate = online / count if count else 0
            penalty = sum({'critical': 25, 'warning': 10, 'info': 5}.get(row.get('level'), 10)
                          for row in site_alerts)
            health = max(0, round(online_rate * 100 - penalty)) if count else None
            rows.append(_public(site, areaCount=len(site_area_ids), deviceCount=count,
                                onlineCount=online, onlineRate=online_rate,
                                alertCount=len(site_alerts), healthScore=health,
                                healthStatus=('unknown' if health is None else
                                              'good' if health >= 80 else 'warning' if health >= 50 else 'critical')))
        return {
            'initialized': bool(self.data['organizations']),
            'totalSites': len(sites), 'totalAreas': len(areas),
            'totalDevices': len(devices),
            'visibleDeviceCount': len(snapshot.get('devices') or []) if scope.get('admin') else len(devices),
            'totalAlerts': sum(1 for row in alerts if row.get('source') in
                               {resource_id for _, resource_id in linked_ids}),
            'sites': rows,
            'scope': 'organization' if scope.get('admin') else 'authorized-sites',
        }

    @staticmethod
    def _samples(sensor, metric):
        field = next((name for name in METRIC_FIELDS.get(metric, (metric,))
                      if name in (sensor.get('series') or {})), metric)
        readings = sensor.get('series') or {}
        raw = readings.get(field)
        if not isinstance(raw, (list, tuple)):
            raw = []
        values = []
        latest_at = None
        latest = None
        for point in raw:
            if not isinstance(point, (list, tuple)) or len(point) < 2:
                continue
            value = _number(point[1])
            timestamp = _number(point[0])
            if value is None or timestamp is None:
                continue
            values.append(value)
            if timestamp >= (latest_at if latest_at is not None else float('-inf')):
                latest_at, latest = timestamp, value
        if not values:
            current = sensor.get('readings')
            value = _number(current.get(field)) if isinstance(current, dict) else None
            if value is not None:
                values, latest = [value], value
                latest_at = _number(sensor.get('seen')) or 0
        units = sensor.get('units') or sensor.get('unit')
        unit = units.get(field, '') if isinstance(units, dict) else units if isinstance(units, str) else ''
        return values, latest, latest_at, unit or METRIC_UNITS.get(field, '')

    def comparison(self, scope, metrics=None):
        if metrics is None:
            metrics = ['temperature', 'humidity', 'illuminance', 'co2']
        if not isinstance(metrics, (list, tuple)):
            raise ValueError('metrics 必须是数组')
        if len(metrics) > len(METRICS):
            raise ValueError('metrics 数量超出限制')
        normalized = []
        for metric in metrics:
            if not isinstance(metric, str) or len(metric) > 32 or metric not in METRICS:
                raise ValueError('指标无效，仅支持 temperature、humidity、illuminance、co2、soil')
            if metric not in normalized:
                normalized.append(metric)
        if not normalized:
            raise ValueError('metrics 至少包含一个有效指标')
        snapshot = self._snapshot(scope)
        assets = [(row, resource) for row, resource in self._visible_assets(scope, snapshot, 'sensor')]
        area_ids = self._authorized_area_ids(scope)
        items = []
        for site in self._authorized_sites(scope):
            site_area_ids = {row['id'] for row in self.data['areas']
                             if row.get('id') in area_ids and row.get('siteId') == site['id']}
            sensors = [resource for row, resource in assets if row.get('areaId') in site_area_ids]
            values = {}
            for metric in normalized:
                samples = []
                latest = None
                latest_at = -1
                units = set()
                for sensor in sensors:
                    numbers, sensor_latest, timestamp, unit = self._samples(sensor, metric)
                    samples.extend(numbers)
                    if unit:
                        units.add(unit)
                    if sensor_latest is not None and timestamp >= (latest_at if latest_at is not None else float('-inf')):
                        latest_at, latest = timestamp, sensor_latest
                values[metric] = {'latest': _round(latest) if latest is not None else None,
                                  'average': _round(sum(samples) / len(samples)) if samples else None,
                                  'missing': not samples, 'sampleCount': len(samples),
                                  'unit': next(iter(units)) if len(units) == 1 else ''}
            items.append(_public(site, metrics=values))
        return {'metrics': normalized, 'sites': items}
