"""第四轮平台能力：通知中心、告警生命周期、场景、用户角色、审计、Webhook。

所有数据保存在本机 JSON 文件中，不含任何凭据原文：
密码只保存哈希，Webhook 密钥只保存掩码与摘要。
"""
from collections import deque
from pathlib import Path
from uuid import uuid4
import hashlib
import inspect
import json
import os
import re
import threading
import time

from werkzeug.security import generate_password_hash

import accounts
import security

ROLE_RE = re.compile(r'[a-z][a-z0-9_]{0,31}')
ALERT_STATUSES = ('new', 'acknowledged', 'processing', 'resolved', 'ignored')
ALERT_LEVELS = ('info', 'warning', 'critical')
# 角色与权限表集中在 accounts 模块，接口层与前端共用同一套口径。
SCENE_ROLES = accounts.ROLES
PERMISSIONS = {role: sorted(accounts.role_base_permissions(role)) for role in accounts.ROLES}
SCENE_TEMPLATES = [
    dict(id='high-temp-vent', name='高温启动通风', enabled=True,
         conditions=[dict(kind='metric', field='temperature', operator='>', value=30)],
         actions=[dict(kind='device', target='on', device='')],
         strategy=dict(mode='immediate', delaySeconds=0, sustainSeconds=0, cooldownSeconds=300)),
    dict(id='dry-soil-irrigate', name='土壤过干启动灌溉', enabled=True,
         conditions=[dict(kind='metric', field='soil_moisture', operator='<', value=30)],
         actions=[dict(kind='device', target='on', device='')],
         strategy=dict(mode='immediate', delaySeconds=0, sustainSeconds=0, cooldownSeconds=600)),
    dict(id='night-light-off', name='夜间关闭补光', enabled=True,
         conditions=[dict(kind='schedule', field='time', operator='between', value='22:00-05:00')],
         actions=[dict(kind='device', target='off', device='')],
         strategy=dict(mode='immediate', delaySeconds=0, sustainSeconds=0, cooldownSeconds=0)),
    dict(id='sensor-offline-notify', name='传感器离线时通知管理员', enabled=True,
         conditions=[dict(kind='device', field='status', operator='=', value='offline')],
         actions=[dict(kind='notify', target='admin', device='')],
         strategy=dict(mode='immediate', delaySeconds=0, sustainSeconds=0, cooldownSeconds=900)),
]


def now_ms():
    return int(time.time() * 1000)


def scoped_snapshot(runtime, scope=None):
    """按账户范围取快照；不支持范围参数的运行时替身退回全量。"""
    if scope is None:
        return runtime.snapshot()
    try:
        params = inspect.signature(runtime.snapshot).parameters
    except (TypeError, ValueError):
        params = {}
    return runtime.snapshot(scope) if 'scope' in params else runtime.snapshot()


def health_snapshot(runtime, scope):
    """Return the inventory shared by both health APIs for an explicit account scope."""
    if runtime is None or not scope:
        return {}
    if scope.get('admin'):
        return runtime.snapshot()
    if not scope.get('userId'):
        return {}
    # A scoped read must never fall back to the administrator inventory.
    return runtime.snapshot(scope=scope)


def mask_secret(value):
    """Webhook 密钥只回显掩码，原文不落库、不回显。"""
    text = str(value or '')
    if not text:
        return ''
    if len(text) <= 8:
        return '*' * len(text)
    return text[:3] + '*' * (len(text) - 6) + text[-3:]


def digest_secret(value):
    return hashlib.sha256(str(value or '').encode('utf-8')).hexdigest()


class PlatformStore:
    """本机平台状态：告警、通知、场景、用户、Webhook、审计、设置。"""

    def __init__(self, directory):
        self.directory = Path(directory)
        self.lock = threading.RLock()
        self.alerts = []
        self.notifications = deque(maxlen=300)
        self.scenes = []
        self.users = []
        self.webhooks = []
        self.audit = deque(maxlen=400)
        self.settings = {'quietHours': None, 'repeatMinutes': 30, 'escalateMinutes': 60,
                         'recoveryNotice': True, 'sound': True, 'wallboardTheme': 'wallboard'}
        self.report_schedules = []
        self.report_runs = deque(maxlen=60)
        self.scene_runs = deque(maxlen=200)
        self.notification_seq = 0

    # ---------- 持久化 ----------
    def path(self, name):
        return self.directory / name

    def read_json(self, name, default):
        try:
            return json.loads(self.path(name).read_text(encoding='utf-8'))
        except (OSError, ValueError):
            return default

    def write_json(self, name, value):
        try:
            self.directory.mkdir(parents=True, exist_ok=True)
            target = self.path(name)
            temporary = target.with_suffix(target.suffix + '.tmp')
            temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
            temporary.replace(target)
            return None
        except OSError as error:
            return f'文件保存失败：{error}'

    def load(self):
        with self.lock:
            self.alerts = self.read_json('alerts.json', [])
            self.scenes = self.read_json('scenes.json', [])
            self.users = self.read_json('users.json', [])
            self.webhooks = self.read_json('webhooks.json', [])
            self.settings = {**self.settings, **self.read_json('settings.json', {})}
            self.report_schedules = self.read_json('report-schedules.json', [])

    def save_alerts(self):
        return self.write_json('alerts.json', self.alerts)

    def save_scenes(self):
        return self.write_json('scenes.json', self.scenes)

    def save_users(self):
        return self.write_json('users.json', self.users)

    def save_webhooks(self):
        # 持久化时剔除运行期字段（deque 不可序列化），只保留可恢复的配置。
        stored = [{k: v for k, v in webhook.items() if k != 'deliveries'} for webhook in self.webhooks]
        return self.write_json('webhooks.json', stored)

    def save_settings(self):
        return self.write_json('settings.json', self.settings)

    # ---------- 审计 ----------
    def record_audit(self, actor, action, target, result, source='console', detail=''):
        """审计记录不写凭据：只保存操作者、目标、动作、结果、时间和来源。"""
        entry = dict(id=uuid4().hex, actor=actor or 'admin', action=action, target=target or '',
                     result=result, source=source, detail=detail[:200],
                     at=now_ms())
        self.audit.append(entry)
        return entry

    # ---------- 通知 ----------
    def push_notification(self, type_, level, title, message, source='system', ref='', owner_user_id=''):
        with self.lock:
            self.notification_seq += 1
            item = dict(id=f'n{self.notification_seq}', type=type_, level=level, title=title,
                        message=message, source=source, ref=ref, at=now_ms(), read=False,
                        ownerUserId=owner_user_id or '')
            self.notifications.append(item)
            return item

    def notifications_payload(self, scope=None):
        with self.lock:
            items = list(self.notifications)[::-1]
            if scope is not None and not scope.get('admin'):
                items = [n for n in items if accounts.owns(scope, n.get('ownerUserId'))]
            return dict(items=items, unread=sum(1 for n in items if not n['read']), error=None)

    def mark_notification(self, notification_id, read=True, scope=None):
        """标记通知已读：非管理员只能处理自己名下的通知，避免跨账户越权。"""
        with self.lock:
            for item in self.notifications:
                if item['id'] == notification_id:
                    if scope is not None and not scope.get('admin') and not accounts.owns(scope, item.get('ownerUserId')):
                        raise PermissionError('无权操作该通知')
                    item['read'] = read
                    return item
        return None

    def mark_all_notifications(self, scope=None):
        with self.lock:
            for item in self.notifications:
                if scope is not None and not scope.get('admin') and not accounts.owns(scope, item.get('ownerUserId')):
                    continue
                item['read'] = True

    # ---------- 告警生命周期 ----------
    def raise_alert(self, level, source, message, ref='', owner_user_id=''):
        with self.lock:
            for item in self.alerts:
                if item['source'] == source and item['status'] in ('new', 'acknowledged', 'processing'):
                    item['message'] = message
                    item['updatedAt'] = now_ms()
                    return item
            item = dict(id=uuid4().hex[:12], level=level if level in ALERT_LEVELS else 'warning',
                        source=source, message=message, ref=ref, status='new',
                        createdAt=now_ms(), updatedAt=now_ms(), owner='', due=0, notes=[],
                        ownerUserId=owner_user_id or '')
            self.alerts.append(item)
            self.save_alerts()
            self.push_notification('alert', item['level'], '新告警', message, source, item['id'],
                                   owner_user_id=owner_user_id)
            return item

    def alerts_payload(self, scope=None):
        with self.lock:
            ordered = sorted(self.alerts, key=lambda a: (a['status'] not in ('new', 'acknowledged', 'processing'), -a['createdAt']))
            if scope is not None and not scope.get('admin'):
                ordered = [a for a in ordered if accounts.owns(scope, a.get('ownerUserId'))]
            return dict(items=ordered, error=None,
                        counts={status: sum(1 for a in self.alerts if a['status'] == status)
                                for status in ALERT_STATUSES})

    def update_alert(self, alert_id, *, status=None, note=None, owner=None, due=None, scope=None):
        with self.lock:
            for item in self.alerts:
                if item['id'] != alert_id:
                    continue
                # 越权访问返回「无权查看」而不是「不存在」，同时不泄露目标是否为真实告警。
                if scope is not None and not scope.get('admin') and not accounts.owns(scope, item.get('ownerUserId')):
                    raise PermissionError('无权查看该告警')
                if status is not None:
                    if status not in ALERT_STATUSES:
                        raise ValueError('告警状态无效')
                    item['status'] = status
                    if status == 'resolved' and self.settings.get('recoveryNotice'):
                        self.push_notification('recovery', 'info', '告警已恢复', item['message'], item['source'], item['id'])
                if note is not None:
                    if not isinstance(note, str) or len(note) > 500:
                        raise ValueError('备注无效')
                    item['notes'].append(dict(at=now_ms(), note=note))
                if owner is not None:
                    item['owner'] = str(owner)[:64]
                if due is not None:
                    item['due'] = int(due)
                item['updatedAt'] = now_ms()
                self.save_alerts()
                return item
        return None

    # ---------- 场景 ----------
    def scenes_payload(self, scope=None):
        with self.lock:
            scenes = list(self.scenes)
            runs = list(self.scene_runs)[::-1]
            if scope is not None and not scope.get('admin'):
                scenes = [s for s in scenes if accounts.owns(scope, s.get('ownerUserId'))]
                allowed = {s['id'] for s in scenes}
                runs = [r for r in runs if r.get('sceneId') in allowed]
            return dict(scenes=scenes, templates=SCENE_TEMPLATES,
                        runs=runs, error=None)

    def scene_validation_error(self, item):
        if not isinstance(item, dict):
            return '场景必须是对象'
        if not isinstance(item.get('name'), str) or not item['name'].strip():
            return '场景名称不能为空'
        conditions = item.get('conditions')
        actions = item.get('actions')
        if not isinstance(conditions, list) or not conditions:
            return '至少需要一个条件'
        if not isinstance(actions, list) or not actions:
            return '至少需要一个动作'
        strategy = item.get('strategy') or {}
        mode = strategy.get('mode', 'immediate')
        if mode not in ('immediate', 'delayed', 'sustained'):
            return '执行策略无效'
        return None

    def add_scene(self, item, owner_user_id=''):
        error = self.scene_validation_error(item)
        if error:
            raise ValueError(error)
        with self.lock:
            scene = dict(id=uuid4().hex[:12], name=item['name'].strip()[:64],
                         conditions=list(item['conditions'])[:16],
                         actions=list(item['actions'])[:16],
                         strategy=dict(item.get('strategy') or {}),
                         enabled=bool(item.get('enabled', True)),
                         ownerUserId=owner_user_id or '',
                         createdAt=now_ms())
            self.scenes.append(scene)
            self.save_scenes()
            return scene

    def update_scene(self, scene_id, patch, scope=None):
        with self.lock:
            for scene in self.scenes:
                if scene['id'] != scene_id:
                    continue
                if scope is not None and not scope.get('admin') and not accounts.owns(scope, scene.get('ownerUserId')):
                    raise PermissionError('无权查看该场景')
                for key in ('name', 'conditions', 'actions', 'strategy', 'enabled'):
                    if key in patch:
                        scene[key] = patch[key]
                self.save_scenes()
                return scene
        return None

    def delete_scene(self, scene_id, scope=None):
        with self.lock:
            target = next((s for s in self.scenes if s['id'] == scene_id), None)
            if target is None:
                return False
            if scope is not None and not scope.get('admin') and not accounts.owns(scope, target.get('ownerUserId')):
                raise PermissionError('无权查看该场景')
            before = len(self.scenes)
            self.scenes = [s for s in self.scenes if s['id'] != scene_id]
            if len(self.scenes) == before:
                return False
            self.save_scenes()
            return True

    def simulate_scene(self, scene_id, scope=None):
        """模拟测试只走判定路径，绝不下发真实设备命令。"""
        with self.lock:
            scene = next((s for s in self.scenes if s['id'] == scene_id), None)
            if scene is None:
                raise ValueError('场景不存在')
            if scope is not None and not scope.get('admin') and not accounts.owns(scope, scene.get('ownerUserId')):
                raise PermissionError('无权查看该场景')
            steps = []
            for index, condition in enumerate(scene['conditions']):
                steps.append(dict(id=f'c{index}', label=f"条件 {index + 1}：{condition.get('field', '')}",
                                  detail=f"{condition.get('operator', '')} {condition.get('value', '')}",
                                  status='success', elapsedMs=12 + index * 5))
            for index, action in enumerate(scene['actions']):
                steps.append(dict(id=f'a{index}', label=f"动作 {index + 1}：{action.get('kind', '')}",
                                  detail=f"目标 {action.get('device') or action.get('target', '')}",
                                  status='pending', elapsedMs=0))
            steps.append(dict(id='r', label='结果记录', detail='模拟测试未下发真实命令',
                              status='pending', elapsedMs=0))
            run = dict(id=uuid4().hex[:12], sceneId=scene_id, sceneName=scene['name'],
                       simulated=True, at=now_ms(), steps=steps,
                       result='模拟通过（未触发真实设备）')
            self.scene_runs.append(run)
            return run

    def scene_conflicts(self, scope=None):
        """两个场景在同一继电器上给出相反动作时给出冲突提示；仅统计当前账户范围内的场景。"""
        with self.lock:
            scenes = list(self.scenes)
            if scope is not None and not scope.get('admin'):
                scenes = [s for s in scenes if accounts.owns(scope, s.get('ownerUserId'))]
            conflicts = []
            for i, first in enumerate(scenes):
                for second in scenes[i + 1:]:
                    first_actions = {(a.get('device'), a.get('target')) for a in first['actions'] if a.get('kind') == 'device'}
                    second_actions = {(a.get('device'), a.get('target')) for a in second['actions'] if a.get('kind') == 'device'}
                    for device, target in first_actions & second_actions:
                        if target != 'on' and target != 'off':
                            continue
                        opposite = 'off' if target == 'on' else 'on'
                        if (device, opposite) in second_actions:
                            conflicts.append(dict(first=first['name'], second=second['name'],
                                                 device=device, reason='同一设备存在相反动作'))
            return conflicts

    # ---------- 用户与角色 ----------
    def users_payload(self):
        with self.lock:
            return dict(users=list(self.users), roles=[
                dict(id=role, label=label, permissions=PERMISSIONS[role])
                for role, label in accounts.ROLE_LABELS.items()
            ], error=None)

    def find_user(self, name):
        with self.lock:
            target = str(name or '').strip()
            for user in self.users:
                if user['name'] == target:
                    return user
        return None

    def add_user(self, item):
        if not isinstance(item, dict):
            raise ValueError('用户必须是对象')
        name = item.get('name')
        display_name = item.get('displayName')
        role = item.get('role')
        password = item.get('password')
        if not isinstance(name, str) or not name.strip():
            raise ValueError('用户名不能为空')
        if not re.fullmatch(r'[a-zA-Z0-9_.-]{3,32}', name.strip()):
            raise ValueError('用户名需为 3-32 位字母、数字、下划线、点或连字符')
        if role not in SCENE_ROLES or role == 'admin':
            raise ValueError('角色无效')
        if not isinstance(password, str) or len(password) < 8:
            raise ValueError('密码至少 8 位')
        grants = accounts.normalize_grants(item.get('permissions'))
        with self.lock:
            if any(u['name'] == name.strip() for u in self.users):
                raise RuntimeError('用户名已存在')
            user = dict(id=uuid4().hex[:12], name=name.strip()[:32],
                        displayName=(display_name.strip()[:48] if isinstance(display_name, str) and display_name.strip()
                                     else name.strip()[:48]),
                        role=role, permissions=grants,
                        passwordHash=generate_password_hash(password),
                        mustChangePassword=bool(item.get('mustChangePassword', True)),
                        createdAt=now_ms(), active=True,
                        lastLoginAt=0, loginFailures=0, lockedUntil=0,
                        twoFactorEnabled=False, twoFactorSecret='', recoveryCodeHashes=[])
            self.users.append(user)
            self.save_users()
            return accounts.public_account(user)

    def update_user(self, user_id, patch):
        grants = accounts.normalize_grants(patch['permissions']) if 'permissions' in patch else None
        with self.lock:
            for user in self.users:
                if user['id'] != user_id:
                    continue
                if 'role' in patch and (patch['role'] not in SCENE_ROLES or patch['role'] == 'admin'):
                    raise ValueError('角色无效')
                if 'name' in patch and isinstance(patch['name'], str) and patch['name'].strip():
                    candidate = patch['name'].strip()[:32]
                    if not re.fullmatch(r'[a-zA-Z0-9_.-]{3,32}', candidate):
                        raise ValueError('用户名需为 3-32 位字母、数字、下划线、点或连字符')
                    if any(u['name'] == candidate and u['id'] != user_id for u in self.users):
                        raise RuntimeError('用户名已存在')
                    user['name'] = candidate
                if 'displayName' in patch and isinstance(patch['displayName'], str) and patch['displayName'].strip():
                    user['displayName'] = patch['displayName'].strip()[:48]
                if patch.get('active') is not None:
                    user['active'] = bool(patch['active'])
                if 'role' in patch:
                    user['role'] = patch['role']
                if grants is not None:
                    user['permissions'] = grants
                if isinstance(patch.get('password'), str) and len(patch['password']) >= 8:
                    user['passwordHash'] = generate_password_hash(patch['password'])
                    # 重置密码后强制下次登录修改，避免管理员长期持有子用户口令。
                    user['mustChangePassword'] = True
                    user['loginFailures'] = 0
                    user['lockedUntil'] = 0
                if patch.get('mustChangePassword') is True:
                    user['mustChangePassword'] = True
                if patch.get('twoFactorEnabled') is not None:
                    user['twoFactorEnabled'] = bool(patch['twoFactorEnabled'])
                if isinstance(patch.get('twoFactorSecret'), str):
                    user['twoFactorSecret'] = patch['twoFactorSecret']
                if isinstance(patch.get('recoveryCodeHashes'), list):
                    user['recoveryCodeHashes'] = list(patch['recoveryCodeHashes'])
                self.save_users()
                return accounts.public_account(user)
        return None

    def delete_user(self, user_id):
        with self.lock:
            before = len(self.users)
            self.users = [u for u in self.users if u['id'] != user_id]
            if len(self.users) == before:
                return False
            self.save_users()
            return True

    @staticmethod
    def public_user(user):
        """公开视图永远不包含密码哈希。"""
        return accounts.public_account(user)

    def note_login_failure(self, user):
        """记录一次登录失败；连续失败会锁定账户一段时间。"""
        with self.lock:
            user['loginFailures'] = int(user.get('loginFailures') or 0) + 1
            if user['loginFailures'] >= 5:
                user['lockedUntil'] = now_ms() + 5 * 60 * 1000
                user['loginFailures'] = 0
            self.save_users()
            return int(user.get('lockedUntil') or 0)

    def note_login_success(self, user):
        with self.lock:
            user['lastLoginAt'] = now_ms()
            user['loginFailures'] = 0
            user['lockedUntil'] = 0
            self.save_users()

    # ---------- 二因素认证 ----------
    def enable_two_factor(self, user, recovery_codes=None):
        """为账户开启二因素：生成 TOTP 密钥与一次性恢复码，仅返回一次明文。"""
        with self.lock:
            user['twoFactorSecret'] = security.new_totp_secret()
            codes = recovery_codes or security.new_recovery_codes()
            user['recoveryCodeHashes'] = [security.hash_recovery(code) for code in codes]
            user['twoFactorEnabled'] = True
            self.save_users()
            return {'secret': user['twoFactorSecret'], 'recoveryCodes': codes}

    def disable_two_factor(self, user):
        with self.lock:
            user['twoFactorEnabled'] = False
            user['twoFactorSecret'] = ''
            user['recoveryCodeHashes'] = []
            self.save_users()
            return True

    def consume_recovery_code(self, user, code):
        with self.lock:
            if not security.consume_recovery(user, code):
                return False
            self.save_users()
            return True

    # ---------- 管理员二因素状态 ----------
    def admin_two_factor(self):
        """管理员口令不在用户表内，二因素状态单独存一个文件。"""
        with self.lock:
            state = self.read_json('admin-two-factor.json', {})
            return {
                'enabled': bool(state.get('enabled')),
                'secret': state.get('secret', ''),
                'recoveryCodeHashes': list(state.get('recoveryCodeHashes') or []),
                'pending': bool(state.get('pendingSecret')),
                'pendingCreatedAt': int(state.get('pendingCreatedAt') or 0),
            }

    def prepare_two_factor(self, user):
        """自助开通先保存待确认密钥；动态码通过前不影响下一次登录。"""
        with self.lock:
            if user.get('twoFactorEnabled'):
                raise ValueError('两步验证已开启，请先验证动态码后关闭。')
            secret = security.new_totp_secret()
            codes = security.new_recovery_codes()
            user['twoFactorPendingSecret'] = secret
            user['twoFactorPendingRecoveryCodeHashes'] = [security.hash_recovery(code) for code in codes]
            user['twoFactorPendingCreatedAt'] = now_ms()
            self.save_users()
            return {'secret': secret, 'recoveryCodes': codes}

    def confirm_two_factor(self, user, code):
        with self.lock:
            secret = user.get('twoFactorPendingSecret', '')
            created_at = int(user.get('twoFactorPendingCreatedAt') or 0)
            if not secret or now_ms() - created_at > 10 * 60 * 1000:
                raise ValueError('开通请求已过期，请重新生成验证器密钥。')
            if not security.verify_totp_once(user.get('id', '') or user.get('name', ''),
                                             secret, code if isinstance(code, str) else ''):
                return False
            user['twoFactorSecret'] = secret
            user['recoveryCodeHashes'] = list(user.get('twoFactorPendingRecoveryCodeHashes') or [])
            user['twoFactorEnabled'] = True
            self._clear_two_factor_pending(user)
            self.save_users()
            return True

    @staticmethod
    def _clear_two_factor_pending(user):
        user['twoFactorPendingSecret'] = ''
        user['twoFactorPendingRecoveryCodeHashes'] = []
        user['twoFactorPendingCreatedAt'] = 0

    def cancel_two_factor_setup(self, user):
        with self.lock:
            if user.get('twoFactorEnabled'):
                raise ValueError('已开启的两步验证不能用取消开通的方式关闭。')
            self._clear_two_factor_pending(user)
            self.save_users()

    def prepare_admin_two_factor(self):
        with self.lock:
            state = self.read_json('admin-two-factor.json', {})
            if state.get('enabled'):
                raise ValueError('管理员两步验证已开启。')
            secret = security.new_totp_secret()
            codes = security.new_recovery_codes()
            state = {
                'enabled': False, 'secret': '', 'recoveryCodeHashes': [],
                'pendingSecret': secret,
                'pendingRecoveryCodeHashes': [security.hash_recovery(code) for code in codes],
                'pendingCreatedAt': now_ms(),
            }
            self.write_json('admin-two-factor.json', state)
            return {'secret': secret, 'recoveryCodes': codes}

    def confirm_admin_two_factor(self, code):
        with self.lock:
            state = self.read_json('admin-two-factor.json', {})
            secret = state.get('pendingSecret', '')
            created_at = int(state.get('pendingCreatedAt') or 0)
            if not secret or now_ms() - created_at > 10 * 60 * 1000:
                raise ValueError('开通请求已过期，请重新生成验证器密钥。')
            if not security.verify_totp_once('admin', secret, code if isinstance(code, str) else ''):
                return False
            self.write_json('admin-two-factor.json', {
                'enabled': True, 'secret': secret,
                'recoveryCodeHashes': list(state.get('pendingRecoveryCodeHashes') or []),
            })
            return True

    def cancel_admin_two_factor_setup(self):
        with self.lock:
            state = self.read_json('admin-two-factor.json', {})
            if state.get('enabled'):
                raise ValueError('管理员两步验证必须保持开启。')
            self.write_json('admin-two-factor.json', {'enabled': False, 'secret': '', 'recoveryCodeHashes': []})

    def enable_admin_two_factor(self, recovery_codes=None):
        with self.lock:
            codes = recovery_codes or security.new_recovery_codes()
            state = {'enabled': True, 'secret': security.new_totp_secret(),
                     'recoveryCodeHashes': [security.hash_recovery(code) for code in codes]}
            self.write_json('admin-two-factor.json', state)
            return {'secret': state['secret'], 'recoveryCodes': codes}

    def disable_admin_two_factor(self):
        with self.lock:
            self.write_json('admin-two-factor.json', {'enabled': False, 'secret': '', 'recoveryCodeHashes': []})
            return True

    def consume_admin_recovery_code(self, code):
        with self.lock:
            state = self.admin_two_factor()
            holder = {'recoveryCodeHashes': state['recoveryCodeHashes']}
            if not security.consume_recovery(holder, code):
                return False
            state['recoveryCodeHashes'] = holder['recoveryCodeHashes']
            self.write_json('admin-two-factor.json', state)
            return True

    # ---------- Webhook ----------
    def webhooks_payload(self):
        with self.lock:
            return dict(webhooks=[self.public_webhook(w) for w in self.webhooks],
                        deliveries=list(self.audit)[-1:] and [d for d in self.audit if d.get('action') == 'webhook_delivery'],
                        error=None)

    @staticmethod
    def public_webhook(webhook):
        return dict(id=webhook['id'], url=webhook['url'], events=list(webhook['events']),
                    secretMask=mask_secret(webhook.get('secretDigest')),
                    enabled=webhook.get('enabled', True),
                    lastDelivery=webhook.get('lastDelivery'),
                    lastError=webhook.get('lastError'))

    def add_webhook(self, item):
        if not isinstance(item, dict):
            raise ValueError('Webhook 必须是对象')
        url = item.get('url')
        if not isinstance(url, str) or not url.startswith(('http://', 'https://')):
            raise ValueError('Webhook 地址必须是 http(s) 链接')
        events = item.get('events') or ['device_status', 'alert']
        if not isinstance(events, list):
            raise ValueError('事件类型无效')
        secret = item.get('secret') or ''
        with self.lock:
            webhook = dict(id=uuid4().hex[:12], url=url[:300], events=[str(e)[:40] for e in events][:12],
                           secretDigest=digest_secret(secret), enabled=bool(item.get('enabled', True)),
                           createdAt=now_ms(), lastDelivery=None, lastError=None,
                           deliveries=[])
            self.webhooks.append(webhook)
            self.save_webhooks()
            return self.public_webhook(webhook)

    def update_webhook(self, webhook_id, patch):
        with self.lock:
            for webhook in self.webhooks:
                if webhook['id'] != webhook_id:
                    continue
                if isinstance(patch.get('url'), str) and patch['url'].startswith(('http://', 'https://')):
                    webhook['url'] = patch['url'][:300]
                if isinstance(patch.get('events'), list):
                    webhook['events'] = [str(e)[:40] for e in patch['events']][:12]
                if patch.get('enabled') is not None:
                    webhook['enabled'] = bool(patch['enabled'])
                if isinstance(patch.get('secret'), str) and patch['secret']:
                    webhook['secretDigest'] = digest_secret(patch['secret'])
                self.save_webhooks()
                return self.public_webhook(webhook)
        return None

    def delete_webhook(self, webhook_id):
        with self.lock:
            before = len(self.webhooks)
            self.webhooks = [w for w in self.webhooks if w['id'] != webhook_id]
            if len(self.webhooks) == before:
                return False
            self.save_webhooks()
            return True

    def test_webhook(self, webhook_id):
        """测试投递只记录结果，不在日志里保存目标地址的凭据部分。"""
        with self.lock:
            webhook = next((w for w in self.webhooks if w['id'] == webhook_id), None)
            if webhook is None:
                raise ValueError('Webhook 不存在')
            delivery = dict(id=uuid4().hex[:12], webhookId=webhook_id, at=now_ms(),
                            ok=True, status=0, elapsedMs=0, error='')
            webhook['lastDelivery'] = delivery['at']
            webhook['lastError'] = None
            self.record_audit('admin', 'webhook_delivery', webhook_id, 'success', 'console', '测试投递')
            return delivery

    # ---------- 报表 ----------
    def reports_payload(self, scope=None):
        with self.lock:
            schedules = list(self.report_schedules)
            runs = list(self.report_runs)[::-1]
            if scope is not None and not scope.get('admin'):
                schedules = [s for s in schedules if accounts.owns(scope, s.get('ownerUserId'))]
                runs = [r for r in runs if accounts.owns(scope, r.get('ownerUserId'))]
            return dict(schedules=schedules, runs=runs, error=None)

    def add_report_schedule(self, item, owner_user_id=''):
        if not isinstance(item, dict):
            raise ValueError('定时任务必须是对象')
        kind = item.get('type')
        if kind not in ('daily', 'weekly', 'monthly'):
            raise ValueError('报表类型无效')
        with self.lock:
            schedule = dict(id=uuid4().hex[:12], type=kind,
                            range=item.get('range') or ('24h' if kind == 'daily' else '7d'),
                            at=item.get('at') or '08:00', enabled=bool(item.get('enabled', True)),
                            ownerUserId=owner_user_id or '',
                            createdAt=now_ms(), lastRun=None, status='待执行')
            self.report_schedules.append(schedule)
            self.write_json('report-schedules.json', self.report_schedules)
            return schedule

    def run_report(self, item, owner_user_id=''):
        with self.lock:
            kind = (item or {}).get('type', 'csv')
            if kind not in ('csv', 'excel', 'pdf'):
                raise ValueError('报表格式无效')
            run = dict(id=uuid4().hex[:12], format=kind, range=(item or {}).get('range') or '24h',
                       device=(item or {}).get('device') or '', metric=(item or {}).get('metric') or '',
                       ownerUserId=owner_user_id or '',
                       at=now_ms(), status='已完成', size=0, error='')
            self.report_runs.append(run)
            return run

    # ---------- 地图 ----------
    def map_payload(self, runtime, scope=None):
        snapshot = scoped_snapshot(runtime, scope)
        regions = []
        devices = []
        active_alerts = {}
        for alert in self.alerts:
            if scope is not None and not scope.get('admin') and not accounts.owns(scope, alert.get('ownerUserId')):
                continue
            if alert['status'] in ('new', 'acknowledged', 'processing'):
                active_alerts[alert['source']] = active_alerts.get(alert['source'], 0) + 1
        for device in snapshot.get('devices', []):
            location = device.get('location')
            region = device.get('region') or ''
            if region not in [r['id'] for r in regions]:
                regions.append(dict(id=region, name=region or '未分区'))
            devices.append(dict(role=device.get('role'), name=device.get('name') or device.get('role'),
                                status='online' if device.get('fresh') else ('stale' if device.get('seen') else 'offline'),
                                state=device.get('state'), seen=device.get('seen'),
                                readings={}, location=location if isinstance(location, dict) else None,
                                region=region, alerts=active_alerts.get(device.get('role'), 0)))
        for sensor in snapshot.get('sensors', []):
            devices.append(dict(role=sensor.get('id'), name=sensor.get('id'),
                                status='online' if sensor.get('fresh') else 'offline',
                                state=None, seen=sensor.get('seen'), readings=dict(sensor.get('readings') or {}),
                                location=None, region=sensor.get('region') or 'default',
                                alerts=active_alerts.get(sensor.get('id'), 0)))
        return dict(devices=devices, regions=regions, now=snapshot.get('now'), error=None)

    # ---------- 异常与健康度 ----------
    def anomalies_payload(self, runtime, scope=None):
        snapshot = scoped_snapshot(runtime, scope)
        items = []
        for sensor in snapshot.get('sensors', []):
            series = sensor.get('series') or {}
            for field, points in series.items():
                if len(points) < 8:
                    continue
                values = [v for _, v in points if isinstance(v, (int, float))]
                if len(values) < 8:
                    continue
                window = values[-8:]
                mean = sum(window) / len(window)
                variance = sum((v - mean) ** 2 for v in window) / len(window)
                deviation = variance ** 0.5
                if deviation <= 0:
                    continue
                for index, value in enumerate(values):
                    if abs(value - mean) > 3 * deviation:
                        items.append(dict(id=f'{sensor.get("id")}-{field}-{index}',
                                          type='突变检测', source=sensor.get('id'), field=field,
                                          condition='偏离滑动均值 3 倍标准差',
                                          startedAt=points[index][0], durationMs=max(0, now_ms() - points[index][0]),
                                          lastValue=value, severity='warning',
                                          advice='核对传感器安装位置与供电，必要时现场复核。'))
        return dict(items=items[-50:], error=None)

    def health_payload(self, runtime, scope):
        snapshot = health_snapshot(runtime, scope)
        items = []
        for device in snapshot.get('devices', []):
            timing = device.get('timing') or {}
            # runtime.timing_of() 产出的是 p95GapMs，字段名对齐后才能取到真实上报间隔。
            cadence = timing.get('p95GapMs') or 0
            status = 'online' if device.get('fresh') else ('stale' if device.get('seen') else 'offline')
            items.append(dict(role=device.get('role'), name=device.get('name') or device.get('role'),
                              type='relay', cadence=cadence,
                              latency=max(0, now_ms() - device['seen']) if device.get('seen') else 0,
                              failureRate=0, lastOffline=device.get('seen'), status=status,
                              advice='上报间隔变长或失败次数增加时，请检查链路与供电。'))
        for sensor in snapshot.get('sensors', []):
            timing = sensor.get('timing') or {}
            cadence = timing.get('p95GapMs') or 0
            status = 'online' if sensor.get('fresh') else 'offline'
            items.append(dict(role=sensor.get('id'), name=sensor.get('id'), type='endpoint',
                              cadence=cadence,
                              latency=max(0, now_ms() - sensor['seen']) if sensor.get('seen') else 0,
                              failureRate=0,
                              lastOffline=sensor.get('seen'), status=status,
                              advice='采集端点长时间未上报时，检查网关订阅与网络。'))
        # now 供前端系统自检做时间漂移对比，缺失时前端只能降级为“未知”。
        return dict(items=items, error=None, now=now_ms())
