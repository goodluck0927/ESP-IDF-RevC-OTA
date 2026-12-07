"""安全审查整改回归：跨租户越权修复与 TOTP 防重放。

覆盖 2026-12 安全审查的 Flask 侧发现：
H-1 transfer_device 仅管理员；H-2 场景冲突按租户过滤；H-3 健康度按租户过滤；
M-1 报表计划/运行记录按租户过滤；L-F2 同一 TOTP 验证码不可重放。
"""
from pathlib import Path
import sys
import tempfile
import unittest

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'tools'))
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))
sys.path.insert(0, str(PROJECT / 'tests'))

import security
import server
import platform_store
from legacy_admin import login_admin

ORIGIN = 'http://localhost'
ADMIN_PASSWORD = 'unit-test-admin-pass'
SUB_PASSWORD = 'unit-test-sub-pass'


class ScopedRuntime:
    """带归属表的最小运行时：snapshot 按 scope 过滤设备，模拟真实 ConsoleRuntime。"""

    def __init__(self):
        self.profiles = {'mine', 'other'}
        self.devices = {
            'mine': dict(role='mine', name='我的设备', kind='relay'),
            'other': dict(role='other', name='他人设备', kind='relay'),
        }
        self.owners = {'devices': {'mine': '', 'other': ''}, 'sensors': {}}

    def owner_of(self, role):
        return self.owners['devices'].get(role, '')

    def assign_owner(self, kind, key, user_id):
        self.owners[kind][key] = user_id
        return user_id

    def add_device(self, item, owner_user_id=''):
        role = item['role']
        self.devices[role] = dict(role=role, name=item.get('name', role), kind='relay')
        self.owners['devices'][role] = owner_user_id
        return {'devices': list(self.devices.values()), 'error': None}

    def snapshot(self, scope=None):
        now = 1_700_000_000_000
        devices = []
        for device in self.devices.values():
            owner = self.owners['devices'].get(device['role'], '')
            if scope is not None and not scope.get('admin') and owner != scope.get('userId'):
                continue
            devices.append(dict(device, ownerUserId=owner, seen=now - 1000, fresh=True,
                                timing={'intervalCount': 4, 'p95GapMs': 15000}))
        return {'now': now, 'devices': devices, 'sensors': [], 'events': []}


class SecurityFixRegressionTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.platform = platform_store.PlatformStore(Path(self.tmp.name))
        self.platform.enable_admin_two_factor(recovery_codes=['legacy-security-fix-recovery-code'])
        self.platform.load()
        self.runtime = ScopedRuntime()
        self.app = server.create_app(self.runtime, ADMIN_PASSWORD, platform=self.platform,
                                     state_dir=Path(self.tmp.name) / 'features')
        self.client = self.app.test_client()
        self.assertEqual(self.login('admin', ADMIN_PASSWORD).status_code, 200)
        self.sub1_id = self.create_user('sub-1', ['system:manage', 'report:export'])
        self.sub2_id = self.create_user('sub-2', [])
        self.runtime.owners['devices']['mine'] = self.sub1_id
        self.runtime.owners['devices']['other'] = self.sub2_id

    def tearDown(self):
        self.tmp.cleanup()

    def create_user(self, name, permissions):
        reply = self.post('/api/users', {
            'name': name, 'displayName': name, 'role': 'sub_user',
            'password': SUB_PASSWORD, 'mustChangePassword': False,
            'permissions': permissions,
        })
        self.assertEqual(reply.status_code, 200, reply.get_json())
        return reply.get_json()['id']

    def login(self, username, password):
        if username == 'admin':
            return login_admin(self.client, password, self.platform)
        return self.client.post('/api/login', json={'username': username, 'password': password},
                                headers={'Origin': ORIGIN})

    def logout(self):
        info = self.client.get('/api/session', headers={'Origin': ORIGIN}).get_json()
        if info.get('csrf'):
            self.post('/api/logout', {})
        self.client.delete_cookie('revc_console')

    def post(self, path, body):
        info = self.client.get('/api/session', headers={'Origin': ORIGIN}).get_json()
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': info.get('csrf', '')}
        return self.client.post(path, json=body, headers=headers)

    def get(self, path):
        return self.client.get(path, headers={'Origin': ORIGIN})

    def test_permission_denial_does_not_expose_permission_names_or_labels(self):
        self.logout()
        self.assertEqual(self.login('sub-2', SUB_PASSWORD).status_code, 200)
        cases = (
            ('GET', '/api/audit', None, 'audit:read', '查看审计日志'),
            ('GET', '/api/webhooks', None, 'system:manage', '系统设置'),
            ('GET', '/api/settings', None, 'system:manage', '系统设置'),
            ('POST', '/api/devices', {'role': 'denied-device'}, 'device:create', '添加设备'),
            ('POST', '/api/users', {
                'name': 'denied-user', 'role': 'sub_user', 'password': SUB_PASSWORD,
                'mustChangePassword': False, 'permissions': [],
            }, 'user:create', '创建用户'),
        )
        for method, path, body, permission, label in cases:
            with self.subTest(permission=permission):
                response = self.get(path) if method == 'GET' else self.post(path, body)
                self.assertEqual(response.status_code, 403)
                payload = response.get_json()
                self.assertEqual(payload.get('code'), 'FORBIDDEN')
                self.assertEqual(payload.get('error'), '无权执行该操作，请联系管理员开通权限。')
                self.assertNotIn(permission, payload['error'])
                self.assertNotIn(label, payload['error'])
                with self.platform.lock:
                    audit = list(self.platform.audit)
                self.assertTrue(any(
                    item.get('actor') == 'sub-2'
                    and item.get('action') == 'permission_denied'
                    and item.get('target') == permission
                    and item.get('result') == 'denied'
                    and item.get('source') == path
                    for item in audit))

    def test_admin_and_granted_accounts_retain_access(self):
        self.assertEqual(self.get('/api/settings').status_code, 200)
        created = self.post('/api/devices', {'role': 'admin-device', 'name': '管理员测试设备'})
        self.assertEqual(created.status_code, 200, created.get_json())
        self.assertEqual(self.runtime.owners['devices']['admin-device'], 'admin')
        granted_id = self.create_user('device-creator', ['device:create'])
        self.logout()
        self.assertEqual(self.login('device-creator', SUB_PASSWORD).status_code, 200)
        created = self.post('/api/devices', {'role': 'granted-device', 'name': '授权测试设备'})
        self.assertEqual(created.status_code, 200, created.get_json())
        self.assertEqual(self.runtime.owners['devices']['granted-device'], granted_id)
        self.logout()
        self.assertEqual(self.login('sub-1', SUB_PASSWORD).status_code, 200)
        self.assertEqual(self.get('/api/settings').status_code, 200)

    # ---------- H-1：设备归属转移仅管理员 ----------

    def test_delegated_system_manage_cannot_transfer_device(self):
        self.logout()
        self.assertEqual(self.login('sub-1', SUB_PASSWORD).status_code, 200)
        response = self.post('/api/devices/other/owner', {'ownerUserId': self.sub1_id})
        self.assertEqual(response.status_code, 403)
        self.assertEqual(response.get_json().get('code'), 'FORBIDDEN')
        # 归属保持不变：未发生跨租户移交。
        self.assertEqual(self.runtime.owners['devices']['other'], self.sub2_id)
        with self.platform.lock:
            audit = list(self.platform.audit)
        self.assertTrue(any(item.get('action') == 'permission_denied' for item in audit))

    def test_admin_transfer_still_works(self):
        response = self.post('/api/devices/other/owner', {'ownerUserId': self.sub1_id})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.runtime.owners['devices']['other'], self.sub1_id)

    # ---------- H-2：场景冲突仅统计当前账户范围内的场景 ----------

    def add_scene(self, name, owner_id, device, targets):
        return self.platform.add_scene(
            {'name': name,
             'conditions': [{'field': 'temperature', 'operator': '>', 'value': 30}],
             'actions': [{'kind': 'device', 'device': device, 'target': target}
                         for target in targets],
             'strategy': {'mode': 'immediate'}},
            owner_user_id=owner_id)

    def test_scene_conflicts_filtered_by_owner(self):
        # 冲突判定要求两场景存在相同动作，且后一场景同时含相反动作。
        self.add_scene('s1-on', self.sub1_id, 'mine', ['on'])
        self.add_scene('s1-mixed', self.sub1_id, 'mine', ['on', 'off'])
        self.add_scene('s2-mixed', self.sub2_id, 'mine', ['on', 'off'])
        pairs = {(item['first'], item['second'])
                 for item in self.get('/api/scenes/conflicts').get_json()['items']}
        # 管理员可以看到跨租户场景之间的冲突组合。
        self.assertIn(('s1-on', 's1-mixed'), pairs)
        self.assertIn(('s1-on', 's2-mixed'), pairs)
        self.logout()
        self.assertEqual(self.login('sub-1', SUB_PASSWORD).status_code, 200)
        items = self.get('/api/scenes/conflicts').get_json()['items']
        # 子用户只看到自己场景之间的冲突，不出现与他人场景的组合。
        self.assertEqual({(item['first'], item['second']) for item in items},
                         {('s1-on', 's1-mixed')})

    # ---------- H-3：健康度清单仅包含当前账户设备 ----------

    def test_health_items_filtered_by_owner(self):
        admin_roles = {item['role'] for item in self.get('/api/health').get_json()['items']}
        self.assertEqual(admin_roles, {'mine', 'other'})
        self.logout()
        self.assertEqual(self.login('sub-1', SUB_PASSWORD).status_code, 200)
        roles = [item['role'] for item in self.get('/api/health').get_json()['items']]
        self.assertEqual(roles, ['mine'])

    # ---------- M-1：报表计划与运行记录按租户隔离 ----------

    def test_report_schedules_scoped_and_legacy_admin_only(self):
        # 直接注入一条旧版无归属的遗留计划与他人的计划。
        with self.platform.lock:
            self.platform.report_schedules.append(
                dict(id='legacy-schedule', type='weekly', range='7d', at='08:00',
                     enabled=True, createdAt=0, lastRun=None, status='待执行'))
            self.platform.report_schedules.append(
                dict(id='peer-schedule', type='weekly', range='7d', at='09:00',
                     enabled=True, ownerUserId=self.sub2_id, createdAt=0, lastRun=None, status='待执行'))
        # 管理员范围覆盖全部计划（含遗留无归属条目）。
        admin_ids = {item['id'] for item in self.get('/api/reports').get_json()['schedules']}
        self.assertEqual({'legacy-schedule', 'peer-schedule'}, admin_ids)
        self.logout()
        self.assertEqual(self.login('sub-1', SUB_PASSWORD).status_code, 200)
        created = self.post('/api/reports/schedule',
                            {'type': 'daily', 'range': '24h', 'at': '08:00', 'metric': 'temperature'})
        self.assertEqual(created.status_code, 200, created.get_json())
        self.assertEqual(created.get_json()['ownerUserId'], self.sub1_id)
        mine = self.post('/api/reports/run', {'type': 'csv', 'range': '24h', 'metric': 'temperature'})
        self.assertEqual(mine.status_code, 200, mine.get_json())
        payload = self.get('/api/reports').get_json()
        # 子用户只见自己的计划与运行记录：遗留条目与他人的条目都不可见。
        schedule_ids = {item['id'] for item in payload['schedules']}
        self.assertEqual(schedule_ids, {created.get_json()['id']})
        run_owners = {item.get('ownerUserId') for item in payload['runs']}
        self.assertEqual(run_owners, {self.sub1_id})

    # ---------- L-F2：TOTP 验证码一次性使用 ----------

    def test_totp_code_rejected_on_replay(self):
        import time as time_module
        secret = security.new_totp_secret()
        base = int(time_module.time())
        code = security.totp(secret, at=base)
        self.assertTrue(security.verify_totp_once('user-a', secret, code, at=base))
        self.assertFalse(security.verify_totp_once('user-a', secret, code, at=base))
        # 不同账户使用同一验证器互不影响（各自独立计数）。
        self.assertTrue(security.verify_totp_once('user-b', secret, code, at=base))
        # 下一个时间步的新验证码可以继续使用；轮换密钥后计数重新开始。
        next_code = security.totp(secret, at=base + 30)
        self.assertTrue(security.verify_totp_once('user-a', secret, next_code, at=base + 30))
        rotated = security.new_totp_secret()
        rotated_code = security.totp(rotated, at=base)
        self.assertTrue(security.verify_totp_once('user-a', rotated, rotated_code, at=base))


if __name__ == '__main__':
    unittest.main()
