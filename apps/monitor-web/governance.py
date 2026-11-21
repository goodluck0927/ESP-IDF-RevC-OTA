"""第七轮系统治理：多站点、插件注册表与加密备份恢复。

全部使用 Python 标准库。备份文件以口令派生密钥加密并带完整性校验，
导出内容不包含口令哈希、二因素密钥、恢复码与令牌。
"""
import hashlib
import json
import threading
from pathlib import Path
from uuid import uuid4

import accounts
import security

COLLECTIONS = {
    'sites': 'sites.json',
    'plugins': 'plugins.json',
    'backups': 'backups.json',
}

# 插件注册表：登记控制台已经具备的能力，开关状态保存在本机。
# core 为真的插件不允许停用——实时监控与设备控制必须始终可用。
PLUGIN_MANIFESTS = (
    {'id': 'realtime', 'name': '实时监控', 'group': '核心能力', 'core': True,
     'description': '设备总览、关键指标、区域视图与当前告警。'},
    {'id': 'deviceControl', 'name': '设备控制', 'group': '核心能力', 'core': True,
     'description': '继电器开关、命令下发与设备回报跟踪。'},
    {'id': 'analysis', 'name': '数据分析', 'group': '业务能力', 'core': False,
     'description': '历史曲线、对比分析与报表导出。'},
    {'id': 'automation', 'name': '自动化中心', 'group': '业务能力', 'core': False,
     'description': '规则链、场景、定时计划与通知策略。'},
    {'id': 'ota', 'name': 'OTA 升级', 'group': '业务能力', 'core': False,
     'description': '固件发布、激活与升级报告。'},
    {'id': 'users', 'name': '用户管理', 'group': '系统治理', 'core': False,
     'description': '子用户、权限、设备归属与会话。'},
    {'id': 'twoFactor', 'name': '两步验证', 'group': '系统治理', 'core': False,
     'description': '登录动态码与一次性恢复码。'},
    {'id': 'vision', 'name': '视觉智能', 'group': '现场作业', 'core': False,
     'description': '摄像头登记、YOLO11 模型资产与视觉事件。'},
    {'id': 'fieldOps', 'name': '现场作业', 'group': '现场作业', 'core': False,
     'description': '二维码定位、现场拍照与巡检任务。'},
    {'id': 'operations', 'name': '运营与维护', 'group': '运营运维', 'core': False,
     'description': '能耗用水、温室策略、工单与设备健康度。'},
    {'id': 'backup', 'name': '备份与恢复', 'group': '系统治理', 'core': False,
     'description': '加密备份、校验与配置恢复。'},
)

CORE_PLUGIN_IDS = tuple(item['id'] for item in PLUGIN_MANIFESTS if item['core'])

# 恢复时永远跳过的文件：账户文件含口令哈希，备份里已剔除凭据，
# 覆盖它会让现有子用户无法登录。
PROTECTED_FILES = frozenset({'platform/users.json', 'platform/admin-two-factor.json'})

# 备份时永远剔除的字段：这些属于凭据，不能进入导出文件。
SECRET_FIELDS = ('passwordHash', 'twoFactorSecret', 'recoveryCodeHashes',
                  'token', 'secret', 'privateKey', 'apiKey', 'mqttPassword')


def _now_ms():
    import time
    return int(time.time() * 1000)


def _text(value, limit=120, required=False):
    if value is None:
        value = ''
    if not isinstance(value, str):
        raise ValueError('文本字段格式无效')
    value = value.strip()
    if required and not value:
        raise ValueError('必填内容不能为空')
    return value[:limit]


def _strip_secrets(value):
    """递归移除凭据字段，保证备份文件里没有口令、令牌或私钥。"""
    if isinstance(value, dict):
        return {key: _strip_secrets(item) for key, item in value.items()
                if key not in SECRET_FIELDS}
    if isinstance(value, list):
        return [_strip_secrets(item) for item in value]
    return value


class GovernanceStore:
    """多站点、插件开关与备份记录。"""

    def __init__(self, directory):
        self.directory = Path(directory)
        self.backup_dir = self.directory / 'backups'
        # 状态根目录，用于备份收集与恢复写入；由注册函数注入。
        self.state_root = None
        self.lock = threading.RLock()
        self.data = {name: [] for name in COLLECTIONS}
        self.platform = None
        self.runtime = None
        self.unavailable = {}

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
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_suffix('.json.tmp')
        temporary.write_text(json.dumps(self.data[collection], ensure_ascii=False, indent=2) + '\n',
                             encoding='utf-8')
        temporary.replace(target)

    def audit(self, scope, action, target, result='success'):
        if self.platform:
            self.platform.record_audit(scope.get('name', ''), action, target, result, source='r7-governance')

    # ---------- 多站点 ----------
    def save_site(self, scope, payload, site_id=None):
        name = _text(payload.get('name'), 60, required=True)
        code = _text(payload.get('code'), 32)
        location = _text(payload.get('location'), 120)
        timezone = _text(payload.get('timezone'), 40)
        note = _text(payload.get('note'), 300)
        with self.lock:
            if site_id:
                item = self._find_site(site_id, scope)
            else:
                item = {'id': uuid4().hex[:12], 'ownerUserId': scope.get('userId', ''),
                        'createdAt': _now_ms()}
                self.data['sites'].append(item)
            item.update(name=name, code=code, location=location, timezone=timezone,
                        note=note, updatedAt=_now_ms())
            self.save('sites')
        self.audit(scope, 'site_save', item['id'])
        return dict(item)

    def delete_site(self, scope, site_id, confirmed=False):
        if not confirmed:
            raise ValueError('删除站点需要二次确认')
        with self.lock:
            item = self._find_site(site_id, scope)
            self.data['sites'] = [row for row in self.data['sites'] if row['id'] != item['id']]
            self.save('sites')
        self.audit(scope, 'site_delete', item['id'])
        return {'ok': True}

    def _find_site(self, site_id, scope):
        item = next((row for row in self.data['sites'] if row.get('id') == site_id), None)
        if not item:
            raise LookupError('站点不存在')
        if not accounts.owns(scope, item.get('ownerUserId')):
            raise PermissionError('无权查看该站点')
        return item

    def sites_payload(self, scope):
        rows = [dict(item) for item in self.data['sites'] if accounts.owns(scope, item.get('ownerUserId'))]
        return {'sites': rows, 'total': len(rows)}

    # ---------- 插件 ----------
    def plugin_states(self):
        with self.lock:
            saved = {row.get('id'): row for row in self.data['plugins'] if isinstance(row, dict)}
        states = {}
        for manifest in PLUGIN_MANIFESTS:
            row = saved.get(manifest['id'], {})
            states[manifest['id']] = bool(row.get('enabled', True))
        return states

    def set_plugin(self, scope, plugin_id, enabled):
        if plugin_id not in CORE_PLUGIN_IDS and plugin_id not in {item['id'] for item in PLUGIN_MANIFESTS}:
            raise LookupError('插件不存在')
        if plugin_id in CORE_PLUGIN_IDS:
            raise ValueError('核心能力不允许停用')
        with self.lock:
            row = next((item for item in self.data['plugins'] if item.get('id') == plugin_id), None)
            if row is None:
                row = {'id': plugin_id}
                self.data['plugins'].append(row)
            row['enabled'] = bool(enabled)
            row['updatedAt'] = _now_ms()
            self.save('plugins')
        self.audit(scope, 'plugin_toggle', plugin_id)
        return self.plugins_payload(scope)

    def plugins_payload(self, scope):
        states = self.plugin_states()
        unavailable = dict(getattr(self, 'unavailable', {}) or {})
        items = []
        for manifest in PLUGIN_MANIFESTS:
            items.append({
                'id': manifest['id'],
                'name': manifest['name'],
                'group': manifest['group'],
                'description': manifest['description'],
                'core': manifest['core'],
                'enabled': states.get(manifest['id'], True),
                'available': manifest['id'] not in unavailable,
                'unavailableReason': unavailable.get(manifest['id'], ''),
            })
        return {'plugins': items}

    # ---------- 备份与恢复 ----------
    def collect_state(self):
        """收集状态目录里的 JSON 配置，脱敏后再进入备份文件。"""
        import time
        root = self.state_root
        payload = {'version': 1, 'createdAt': _now_ms(),
                   'createdAtText': time.strftime('%Y-%m-%d %H:%M:%S'), 'files': {}}
        if not root or not Path(root).exists():
            return payload
        root = Path(root)
        for path in sorted(root.rglob('*.json')):
            relative = path.relative_to(root).as_posix()
            if relative.startswith('r7/governance/backups/'):
                continue
            try:
                data = json.loads(path.read_text(encoding='utf-8-sig'))
            except (OSError, ValueError, UnicodeError):
                continue
            payload['files'][relative] = _strip_secrets(data)
        return payload

    def create_backup(self, scope, password):
        import time
        payload = self.collect_state()
        raw = json.dumps(payload, ensure_ascii=False, indent=2).encode('utf-8')
        encrypted = security.encrypt_backup(raw, password)
        name = f"backup-{time.strftime('%Y%m%d-%H%M%S')}-{uuid4().hex[:6]}.revbak"
        self.backup_dir.mkdir(parents=True, exist_ok=True)
        (self.backup_dir / name).write_bytes(encrypted)
        item = {
            'id': uuid4().hex[:12],
            'file': name,
            'size': len(encrypted),
            'checksum': hashlib.sha256(encrypted).hexdigest(),
            'createdAt': _now_ms(),
            'createdBy': scope.get('name', ''),
            'fileCount': len(payload['files']),
        }
        with self.lock:
            self.data['backups'].append(item)
            self.save('backups')
        self.audit(scope, 'backup_create', name)
        return dict(item)

    def backups_payload(self, scope):
        rows = []
        for item in self.data['backups']:
            path = self.backup_dir / str(item.get('file', ''))
            rows.append({
                'id': item.get('id'),
                'file': item.get('file'),
                'size': item.get('size'),
                'checksum': item.get('checksum'),
                'createdAt': item.get('createdAt'),
                'createdBy': item.get('createdBy'),
                'fileCount': item.get('fileCount'),
                'available': path.is_file(),
            })
        rows.sort(key=lambda row: row.get('createdAt') or 0, reverse=True)
        return {'backups': rows}

    def restore_backup(self, scope, file_name, password, confirmed=False):
        if not confirmed:
            raise ValueError('恢复配置需要二次确认')
        name = Path(str(file_name or '')).name
        if not name:
            raise ValueError('请选择备份文件')
        path = self.backup_dir / name
        if not path.is_file():
            raise LookupError('备份文件不存在')
        raw = security.decrypt_backup(path.read_bytes(), password)
        try:
            payload = json.loads(raw.decode('utf-8'))
        except (ValueError, UnicodeError) as error:
            raise ValueError('备份文件内容无效') from error
        files = payload.get('files')
        if not isinstance(files, dict):
            raise ValueError('备份文件内容无效')
        root = Path(self.state_root)
        restored = []
        skipped = []
        for relative, content in files.items():
            target = (root / relative).resolve()
            try:
                normalized = target.relative_to(root.resolve()).as_posix().casefold()
            except ValueError:
                skipped.append(relative)
                continue
            if normalized in PROTECTED_FILES:
                # Backups must never overwrite account credentials or the administrator's 2FA state.
                skipped.append(relative)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(json.dumps(content, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
            restored.append(relative)
        self.reload_state()
        self.audit(scope, 'backup_restore', name)
        return {'ok': True, 'restored': sorted(restored), 'skipped': sorted(skipped),
                'createdAt': payload.get('createdAt')}

    def reload_state(self):
        """备份恢复后重新载入运行时与平台状态，使改动立即生效。"""
        self.load()
        runtime = self.runtime
        if runtime is None:
            return
        for method in ('load_devices', 'load_rules'):
            target = getattr(runtime, method, None)
            if target is None:
                continue
            source = getattr(runtime, 'registry' if method == 'load_devices' else 'rule_file', None)
            if not source:
                continue
            try:
                if method == 'load_devices':
                    target(source)
                else:
                    target(source)
            except Exception:  # pragma: no cover - 恢复失败不应中断接口
                continue
        if self.platform is not None:
            try:
                self.platform.load()
            except Exception:  # pragma: no cover
                pass


def register_governance_api(app, runtime, platform, directory, state_root=None):
    """注册多站点、插件与备份接口；重复注册时复用已有实例。"""
    existing = app.extensions.get('revc_governance')
    if existing is not None:
        return existing
    from flask import jsonify, request

    store = GovernanceStore(directory)
    store.attach(platform, runtime)
    store.state_root = Path(state_root) if state_root else None
    store.load()
    app.extensions['revc_governance'] = store

    def current():
        from flask import current_app
        return current_app.extensions['revc_current_account']()

    def scope():
        return accounts.scope_of(current())

    def guard(permission):
        account = current()
        if not accounts.can(account, permission):
            platform.record_audit(account.get('name', ''), 'permission_denied', permission,
                                  'denied', source=request.path)
            return None, (jsonify(error='无权执行该操作，请联系管理员开通权限。', code='FORBIDDEN'), 403)
        return accounts.scope_of(account), None

    def call(permission, task):
        scope_value, denied = guard(permission)
        if denied:
            return denied
        try:
            result = task(scope_value)
            return jsonify(result) if isinstance(result, dict) else result
        except PermissionError as error:
            platform.record_audit(scope_value.get('name', ''), 'resource_access_denied',
                                  request.path, 'denied')
            return jsonify(error=str(error), code='FORBIDDEN'), 403
        except LookupError as error:
            return jsonify(error=str(error), code='NOT_FOUND'), 404
        except (ValueError, TypeError) as error:
            return jsonify(error=str(error), code='BAD_REQUEST'), 400

    def body():
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            raise ValueError('请求参数格式无效')
        return data

    @app.get('/api/r7/governance/sites')
    def governance_sites():
        return call('device:read', store.sites_payload)

    @app.post('/api/r7/governance/sites')
    def governance_create_site():
        return call('device:update', lambda scope_value: store.save_site(scope_value, body()))

    @app.patch('/api/r7/governance/sites/<site_id>')
    def governance_update_site(site_id):
        return call('device:update',
                    lambda scope_value: store.save_site(scope_value, body(), site_id))

    @app.delete('/api/r7/governance/sites/<site_id>')
    def governance_delete_site(site_id):
        return call('device:update',
                    lambda scope_value: store.delete_site(scope_value, site_id, body().get('confirmed') is True))

    @app.get('/api/r7/governance/plugins')
    def governance_plugins():
        return call('system:manage', store.plugins_payload)

    @app.get('/api/r7/governance/plugins/state')
    def governance_plugin_state():
        """所有登录账户都可读取的开关状态，仅用于隐藏导航入口，不含敏感信息。"""
        return jsonify({'plugins': store.plugin_states()})

    @app.post('/api/r7/governance/plugins/<plugin_id>/toggle')
    def governance_toggle_plugin(plugin_id):
        return call('system:manage',
                    lambda scope_value: store.set_plugin(scope_value, plugin_id,
                                                        body().get('enabled') is True))

    @app.get('/api/r7/governance/backups')
    def governance_backups():
        return call('system:manage', store.backups_payload)

    @app.post('/api/r7/governance/backups')
    def governance_create_backup():
        return call('system:manage',
                    lambda scope_value: store.create_backup(scope_value, body().get('password', '')))

    @app.post('/api/r7/governance/backups/restore')
    def governance_restore_backup():
        data = body()
        return call('system:manage',
                    lambda scope_value: store.restore_backup(scope_value, data.get('file', ''),
                                                             data.get('password', ''),
                                                             data.get('confirmed') is True))

    # 其他模块通过扩展查询开关状态，实现「可快速停用且不影响实时监控」。
    app.extensions['revc_plugin_enabled'] = lambda plugin_id: store.plugin_states().get(plugin_id, True)
    return store
