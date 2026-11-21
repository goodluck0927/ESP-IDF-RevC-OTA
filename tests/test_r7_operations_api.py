"""第七轮运维接口在真实登录、CSRF 与账户范围闸门下的回归。"""
from pathlib import Path
import sys
import tempfile
import unittest

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'tools'))
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))
sys.path.insert(0, str(PROJECT / 'tests'))

import server
import platform_store
from operations_api import register_operations_api
from test_r7_operations import FakeRuntime
from legacy_admin import login_admin

ORIGIN = 'http://localhost'
PASSWORD = 'unit-test-console-pass'


class OperationsApiTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.runtime = FakeRuntime(1795220000000)
        self.platform = platform_store.PlatformStore(Path(self.tmp.name) / 'platform')
        self.platform.enable_admin_two_factor(recovery_codes=['legacy-operations-recovery-code'])
        self.app = server.create_app(self.runtime, PASSWORD, platform=self.platform,
                                    state_dir=Path(self.tmp.name) / 'r7')
        register_operations_api(self.app, self.runtime, self.platform, Path(self.tmp.name) / 'operations')
        self.client = self.app.test_client()
        self.assertEqual(login_admin(self.client, PASSWORD, self.platform).status_code, 200)

    def tearDown(self):
        self.tmp.cleanup()

    def request(self, method, path, body=None):
        info = self.client.get('/api/session').get_json()
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': info.get('csrf', '')}
        return getattr(self.client, method)(path, json=body, headers=headers)

    def test_empty_collections_and_analysis(self):
        for path in ('/api/r7/energy/profiles', '/api/r7/energy/summary', '/api/r7/strategies', '/api/r7/tickets', '/api/r7/calibrations', '/api/r7/health', '/api/r7/map', '/api/r7/dashboards', '/api/r7/analysis/advanced', '/api/r7/overview'):
            response = self.client.get(path)
            self.assertEqual(response.status_code, 200, (path, response.get_json()))

    def test_write_requires_csrf(self):
        response = self.client.post('/api/r7/energy/profiles', json={'deviceRole': 'mine'}, headers={'Origin': ORIGIN})
        self.assertEqual(response.status_code, 403)

    def test_energy_profile_crud(self):
        response = self.request('post', '/api/r7/energy/profiles', {'deviceRole': 'mine', 'ratedPowerW': 120, 'energyPrice': 0.8})
        self.assertEqual(response.status_code, 200, response.get_json())
        profile_id = response.get_json()['id']
        summary = self.client.get('/api/r7/energy/summary').get_json()
        self.assertTrue(summary['estimated'])
        self.assertEqual(summary['items'][0]['deviceRole'], 'mine')
        self.assertEqual(self.request('patch', '/api/r7/energy/profiles/' + profile_id, {'ratedPowerW': 130}).get_json()['ratedPowerW'], 130)
        self.assertEqual(self.request('delete', '/api/r7/energy/profiles/' + profile_id, {}).status_code, 200)

    def test_strategy_requires_confirmation_to_publish(self):
        response = self.request('post', '/api/r7/strategies', {'name': '高温通风', 'crop': '番茄', 'targets': {'temperature': {'min': 20, 'max': 28}}, 'actions': [{'kind': 'ventilation', 'deviceRole': 'mine', 'state': 'on'}]})
        self.assertEqual(response.status_code, 200, response.get_json())
        strategy_id = response.get_json()['id']
        self.assertEqual(self.request('post', f'/api/r7/strategies/{strategy_id}/publish', {}).status_code, 400)
        self.assertEqual(self.request('post', f'/api/r7/strategies/{strategy_id}/publish', {'confirmed': True}).get_json()['status'], 'published')
        self.assertEqual(self.request('post', f'/api/r7/strategies/{strategy_id}/simulate', {}).status_code, 200)

    def test_missing_resource_and_foreign_device_are_not_successful(self):
        self.assertEqual(self.request('post', '/api/r7/energy/profiles', {'deviceRole': 'not-exists', 'ratedPowerW': 1}).status_code, 404)
        self.assertEqual(self.request('patch', '/api/r7/tickets/not-exists', {'title': 'x'}).status_code, 404)

    def test_anonymous_and_missing_permission_are_denied(self):
        anonymous = self.app.test_client()
        self.assertEqual(anonymous.get('/api/r7/overview').status_code, 401)
        original = self.app.extensions['revc_current_account']
        self.app.extensions['revc_current_account'] = lambda: {'id': 'user-1', 'name': 'user-1', 'role': 'sub_user', 'permissions': []}
        try:
            self.assertEqual(self.request('post', '/api/r7/energy/profiles', {'deviceRole': 'mine'}).status_code, 403)
        finally:
            self.app.extensions['revc_current_account'] = original

    def test_foreign_resource_id_is_denied(self):
        created = self.request('post', '/api/r7/tickets', {'title': '他人设备维护', 'deviceRole': 'other'}).get_json()
        self.app.extensions['revc_current_account'] = lambda: {'id': 'user-1', 'name': 'user-1', 'role': 'sub_user', 'permissions': ['alert:acknowledge']}
        response = self.request('patch', '/api/r7/tickets/' + created['id'], {'status': 'resolved'})
        self.assertEqual(response.status_code, 403)

    def test_real_subuser_session_owns_created_ticket(self):
        created_user = self.request('post', '/api/users', {'name': 'r7-user', 'role': 'sub_user', 'password': 'synthetic-r7-pass',
                                                          'permissions': ['device:update', 'alert:acknowledge']})
        self.assertEqual(created_user.status_code, 200, created_user.get_json())
        self.runtime.owners['mine'] = created_user.get_json()['id']
        sub = self.app.test_client()
        self.assertEqual(sub.post('/api/login', json={'username': 'r7-user', 'password': 'synthetic-r7-pass'}, headers={'Origin': ORIGIN}).status_code, 200)
        info = sub.get('/api/session').get_json()
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': info['csrf']}
        self.assertEqual(sub.post('/api/me/password', json={'currentPassword': 'synthetic-r7-pass', 'password': 'changed-r7-pass'}, headers=headers).status_code, 200)
        info = sub.get('/api/session').get_json()
        headers['X-Console-CSRF'] = info['csrf']
        response = sub.post('/api/r7/tickets', json={'title': '我的巡检工单', 'deviceRole': 'mine', 'ownerUserId': 'someone-else'}, headers=headers)
        self.assertEqual(response.status_code, 200, response.get_json())
        ticket = response.get_json()
        self.assertEqual(ticket['ownerUserId'], created_user.get_json()['id'])
        other = self.app.test_client()
        self.assertEqual(login_admin(other, PASSWORD, self.platform).status_code, 200)
        self.request('post', '/api/users', {'name': 'r7-other', 'role': 'sub_user', 'password': 'synthetic-r7-pass', 'permissions': ['alert:acknowledge']})
        other = self.app.test_client()
        other.post('/api/login', json={'username': 'r7-other', 'password': 'synthetic-r7-pass'}, headers={'Origin': ORIGIN})
        info = other.get('/api/session').get_json()
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': info['csrf']}
        other.post('/api/me/password', json={'currentPassword': 'synthetic-r7-pass', 'password': 'changed-r7-pass'}, headers=headers)
        info = other.get('/api/session').get_json()
        headers['X-Console-CSRF'] = info['csrf']
        response = other.patch('/api/r7/tickets/' + ticket['id'], json={'status': 'resolved'}, headers=headers)
        self.assertEqual(response.status_code, 403)


if __name__ == '__main__':
    unittest.main()
