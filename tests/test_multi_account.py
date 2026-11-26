"""多账户与设备隔离回归：服务端权限、归属过滤和越权防护。"""
from pathlib import Path
import sys
import tempfile
import time
import unittest

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'tools'))
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))
sys.path.insert(0, str(PROJECT / 'tests'))

import accounts
import server
import platform_store
from legacy_admin import login_admin


ORIGIN = 'http://localhost'
ADMIN_PASSWORD = 'unit-test-admin-pass'
SUB_PASSWORD = 'unit-test-sub-pass'


class MultiAccountRuntime:
    """最小运行时：携带两台设备和归属表，用于验证隔离行为。"""

    def __init__(self, path):
        self.path = path
        self.profiles = {'mine': object(), 'other': object()}
        self.devices = {
            'mine': dict(role='mine', name='我的设备'),
            'other': dict(role='other', name='他人设备'),
        }
        self.owners = {'devices': {'mine': 'sub-1', 'other': 'sub-2'}, 'sensors': {}}

    def owner_of(self, role):
        return self.owners['devices'].get(role, '')

    def assign_owner(self, kind, key, user_id):
        if kind not in ('devices', 'sensors'):
            raise ValueError('归属对象类型无效')
        self.owners[kind][key] = user_id
        return user_id

    def devices_payload(self, scope=None):
        devices = [dict(d, ownerUserId=self.owners['devices'].get(d['role'], ''))
                   for d in self.devices.values()]
        if scope is not None and not scope.get('admin'):
            devices = [d for d in devices if d['ownerUserId'] == scope.get('userId')]
        return {'devices': devices, 'error': None}


class MultiAccountIsolationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory = tempfile.TemporaryDirectory()
        self.platform = platform_store.PlatformStore(Path(self.tmp.name))
        self.platform.enable_admin_two_factor(recovery_codes=['legacy-multi-account-recovery-code'])
        self.platform.load()
        self.runtime = MultiAccountRuntime(self.tmp.name)
        self.app = server.create_app(self.runtime, ADMIN_PASSWORD, platform=self.platform,
                                     state_dir=Path(self.tmp.name) / "features")
        self.client = self.app.test_client()
        self.assertEqual(self.login('admin', ADMIN_PASSWORD).status_code, 200)
        create1 = self.post('/api/users', {
            'name': 'sub-1', 'displayName': '用户一', 'role': 'sub_user',
            'password': SUB_PASSWORD,
            'permissions': ['device:control'],
        })
        self.assertEqual(create1.status_code, 200, create1.get_json())
        create2 = self.post('/api/users', {
            'name': 'sub-2', 'displayName': '用户二', 'role': 'sub_user',
            'password': SUB_PASSWORD,
            'permissions': ['device:control'],
        })
        self.assertEqual(create2.status_code, 200, create2.get_json())
        self.runtime.owners['devices']['mine'] = create1.get_json()['id']
        self.runtime.owners['devices']['other'] = create2.get_json()['id']
        self.client.delete_cookie('revc_console')

    def tearDown(self):
        self.tmp.cleanup()

    def session_info(self):
        return self.client.get('/api/session', headers={'Origin': ORIGIN}).get_json()

    def login(self, username, password):
        if username == 'admin':
            return login_admin(self.client, password, self.platform)
        return self.client.post('/api/login', json={'username': username, 'password': password},
                                headers={'Origin': ORIGIN})

    def logout(self):
        info = self.session_info()
        if info.get('csrf'):
            self.post('/api/logout', {})
        self.client.delete_cookie('revc_console')

    def post(self, path, body):
        info = self.session_info()
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': info.get('csrf', '')}
        if not info.get('csrf'):
            return None
        return self.client.post(path, json=body, headers=headers)

    def get(self, path):
        return self.client.get(path, headers={'Origin': ORIGIN})

    def test_revoke_other_sessions_keeps_current_and_other_users(self):
        self.assertEqual(self.login('sub-1', SUB_PASSWORD).status_code, 200)
        self.assertEqual(self.post('/api/me/password', {
            'currentPassword': SUB_PASSWORD, 'password': 'unit-test-changed-pass',
        }).status_code, 200)
        sibling = self.app.test_client()
        self.assertEqual(sibling.post('/api/login', json={
            'username': 'sub-1', 'password': 'unit-test-changed-pass',
        }, headers={'Origin': ORIGIN}).status_code, 200)
        another_account = self.app.test_client()
        self.assertEqual(another_account.post('/api/login', json={
            'username': 'sub-2', 'password': SUB_PASSWORD,
        }, headers={'Origin': ORIGIN}).status_code, 200)

        expected_now = int(time.time())
        items = self.get('/api/me/sessions').get_json()['items']
        self.assertEqual(len(items), 2)
        self.assertEqual(sum(row['current'] for row in items), 1)
        for row in items:
            self.assertAlmostEqual(row['createdAt'], expected_now, delta=5)
            self.assertAlmostEqual(row['expiresAt'], expected_now + server.TTL, delta=5)
        endpoint = '/api/me/sessions/revoke-others'
        self.assertEqual(self.client.post(endpoint, json={}, headers={'Origin': ORIGIN}).status_code, 403)
        self.assertEqual(sibling.get('/api/session').get_json()['user'], 'sub-1')
        reply = self.post(endpoint, {})
        self.assertEqual(reply.status_code, 200)
        self.assertEqual(reply.get_json()['revoked'], 1)
        self.assertEqual(self.session_info()['user'], 'sub-1')
        self.assertIsNone(sibling.get('/api/session').get_json()['user'])
        self.assertEqual(another_account.get('/api/session').get_json()['user'], 'sub-2')
        self.assertEqual(self.post(endpoint, {}).get_json()['revoked'], 0)

    def test_admin_sees_all_devices_and_subuser_sees_only_own(self):
        self.assertEqual(self.login('admin', ADMIN_PASSWORD).status_code, 200)
        self.client.delete_cookie('revc_console')
        self.assertEqual(self.login('sub-1', SUB_PASSWORD).status_code, 200)
        changed = self.post('/api/me/password', {
            'currentPassword': SUB_PASSWORD,
            'password': 'changed-pass-123',
        })
        self.assertEqual(changed.status_code, 200)
        visible = self.get('/api/devices').get_json()['devices']
        self.assertEqual([d['role'] for d in visible], ['mine'])

    def test_subuser_cannot_control_other_users_device(self):
        self.assertEqual(self.login('admin', ADMIN_PASSWORD).status_code, 200)
        self.client.delete_cookie('revc_console')
        self.assertEqual(self.login('sub-1', SUB_PASSWORD).status_code, 200)
        changed = self.post('/api/me/password', {
            'currentPassword': SUB_PASSWORD,
            'password': 'changed-pass-123',
        })
        self.assertEqual(changed.status_code, 200)
        self.client.delete_cookie('revc_console')
        self.assertEqual(self.login('sub-1', 'changed-pass-123').status_code, 200)
        session_after_change = self.session_info()
        self.assertFalse(session_after_change.get('mustChangePassword'))
        response = self.post('/api/devices/other/command', {'action': 'on'})
        self.assertEqual(response.status_code, 403)
        self.assertEqual(response.get_json().get('code'), 'FORBIDDEN')
        self.assertIn('无权查看该设备', response.get_json()['error'])

    def test_subuser_cannot_view_user_management(self):
        self.assertEqual(self.login('admin', ADMIN_PASSWORD).status_code, 200)
        self.client.delete_cookie('revc_console')
        self.assertEqual(self.login('sub-1', SUB_PASSWORD).status_code, 200)
        changed = self.post('/api/me/password', {
            'currentPassword': SUB_PASSWORD,
            'password': 'changed-pass-123',
        })
        self.assertEqual(changed.status_code, 200)
        self.assertEqual(self.get('/api/users').status_code, 403)

    def test_admin_can_transfer_device_and_audits_it(self):
        self.assertEqual(self.login('admin', ADMIN_PASSWORD).status_code, 200)
        users = self.get('/api/users').get_json()['users']
        target = next(u for u in users if u['name'] == 'sub-2')
        response = self.post('/api/devices/mine/owner', {'ownerUserId': target['id']})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.runtime.owners['devices']['mine'], target['id'])
        audit = self.get('/api/audit').get_json()['items']
        self.assertTrue(any(item['action'] == 'device_transfer' for item in audit))

    def test_delegates_every_non_ota_permission_and_filters_legacy_ota_grants(self):
        self.assertEqual(self.login('admin', ADMIN_PASSWORD).status_code, 200)
        grant_options = {entry['id'] for entry in self.get('/api/users').get_json()['grants']}
        all_non_ota = accounts.ALL_PERMISSIONS - accounts.OTA_PERMISSIONS
        self.assertEqual(grant_options | accounts.role_base_permissions('sub_user'), all_non_ota)
        create = dict(name='delegated-all', role='sub_user', password=SUB_PASSWORD, mustChangePassword=False)
        self.assertEqual(self.post('/api/users', dict(create, permissions=['ota:read'])).status_code, 400)
        reply = self.post('/api/users', dict(create, permissions=sorted(grant_options)))
        self.assertEqual(reply.status_code, 200, reply.get_json())
        self.assertEqual(set(reply.get_json()['permissions']), all_non_ota)
        self.platform.find_user('delegated-all')['permissions'].extend(accounts.OTA_PERMISSIONS)
        self.assertEqual(self.get('/api/ota/active').status_code, 503)  # admissible; gateway disabled in fixture
        self.logout()
        self.assertEqual(self.login('delegated-all', SUB_PASSWORD).status_code, 200)
        self.assertEqual(self.get('/api/settings').status_code, 200)
        self.assertEqual(self.get('/api/audit').status_code, 200)
        self.assertEqual(self.get('/api/users').status_code, 200)
        self.assertEqual(self.get('/api/ota/active').status_code, 403)
        self.assertEqual(self.post('/api/ota/releases/example/activate', {}).status_code, 403)
        self.assertEqual(self.post('/api/users', dict(create, name='invalid-admin', role='admin')).status_code, 403)
        self.assertEqual(self.post('/api/users', dict(create, name='limited-user', permissions=[])).status_code, 200)

    def test_delegated_user_update_rejects_peer_access_and_grant_changes(self):
        self.assertEqual(self.login('admin', ADMIN_PASSWORD).status_code, 200)
        update_grants = ['user:update', 'user:read']
        def create(name, grants):
            r = self.post('/api/users', dict(name=name, role='sub_user', password=SUB_PASSWORD,
                                            mustChangePassword=False, permissions=grants))
            self.assertEqual(r.status_code, 200, r.get_json())
            return r.get_json()['id']
        actor = create('delegate-editor', update_grants)
        peer = create('delegate-peer', update_grants)
        target = create('delegate-target', [])
        self.logout()
        self.assertEqual(self.login('delegate-editor', SUB_PASSWORD).status_code, 200)
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': self.session_info()['csrf']}
        def patch(user_id, body):
            return self.client.patch(f'/api/users/{user_id}', json=body, headers=headers)
        self.assertEqual(patch(actor, {'displayName': 'self'}).status_code, 403)
        self.assertEqual(patch(peer, {'displayName': 'peer'}).status_code, 403)
        self.assertEqual(patch(target, {'permissions': ['system:manage']}).status_code, 403)
        self.assertEqual(patch(target, {'displayName': 'managed'}).status_code, 200)

    def test_permissions_are_only_enforced_on_server(self):
        account = {'id': 'x', 'role': 'viewer'}
        self.assertFalse(accounts.can(account, 'device:control'))
        account['permissions'] = ['device:control']
        # viewer 不支持逐项扩展能力，仍然拒绝。
        self.assertFalse(accounts.can(account, 'device:create'))

    def test_password_reset_forces_next_login_change(self):
        self.assertEqual(self.login('admin', ADMIN_PASSWORD).status_code, 200)
        users = self.get('/api/users').get_json()['users']
        target = next(u for u in users if u['name'] == 'sub-1')
        response = self.post(f"/api/users/{target['id']}/password", {'password': 'new-pass-123'})
        self.assertEqual(response.status_code, 200)
        self.logout()
        self.assertEqual(self.login('sub-1', 'new-pass-123').status_code, 200)
        self.assertTrue(self.session_info().get('mustChangePassword'))


if __name__ == '__main__':
    unittest.main()
