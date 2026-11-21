"""第七轮系统治理回归：多站点、插件开关与加密备份恢复。"""
from pathlib import Path
import sys
import tempfile
import unittest

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'tools'))
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))
sys.path.insert(0, str(PROJECT / 'tests'))

import platform_store
import security
import server
from test_r7_operations import FakeRuntime
from legacy_admin import login_admin

ORIGIN = 'http://localhost'
PASSWORD = 'unit-test-console-pass'
BACKUP_PASSWORD = 'unit-test-backup-pass-1234'


class GovernanceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = Path(self.tmp.name) / 'state'
        self.state.mkdir(parents=True, exist_ok=True)
        self.runtime = FakeRuntime(1795220000000)
        self.platform = platform_store.PlatformStore(Path(self.tmp.name) / 'platform')
        self.platform.enable_admin_two_factor(recovery_codes=['legacy-governance-recovery-code'])
        self.app = server.create_app(self.runtime, PASSWORD, platform=self.platform, state_dir=self.state)
        self.client = self.app.test_client()
        reply = login_admin(self.client, PASSWORD, self.platform)
        self.assertEqual(reply.status_code, 200)

    def tearDown(self):
        self.tmp.cleanup()

    def request(self, method, path, body=None):
        info = self.client.get('/api/session').get_json()
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': info.get('csrf', '')}
        return getattr(self.client, method)(path, json=body, headers=headers)

    def set_account(self, account):
        self.app.extensions['revc_current_account'] = lambda: account

    def test_site_crud_and_owner_scope(self):
        created = self.request('post', '/api/r7/governance/sites', {'name': '一号温室', 'code': 'GH-1'})
        self.assertEqual(created.status_code, 200)
        site = created.get_json()
        self.assertEqual(site['name'], '一号温室')
        listing = self.client.get('/api/r7/governance/sites').get_json()
        self.assertEqual(listing['total'], 1)
        updated = self.request('patch', '/api/r7/governance/sites/' + site['id'], {'name': '一号温室改造'})
        self.assertEqual(updated.get_json()['name'], '一号温室改造')
        pending = self.request('delete', '/api/r7/governance/sites/' + site['id'], {})
        self.assertEqual(pending.status_code, 400)
        removed = self.request('delete', '/api/r7/governance/sites/' + site['id'], {'confirmed': True})
        self.assertEqual(removed.status_code, 200)

    def test_sub_user_cannot_see_or_delete_other_site(self):
        created = self.request('post', '/api/r7/governance/sites', {'name': '管理员站点'})
        site_id = created.get_json()['id']
        account = {'id': 'sub-1', 'name': 'sub-1', 'role': 'sub_user', 'permissions': ['device:read', 'device:update']}
        self.set_account(account)
        listing = self.client.get('/api/r7/governance/sites').get_json()
        self.assertEqual(listing['total'], 0)
        response = self.request('delete', '/api/r7/governance/sites/' + site_id, {'confirmed': True})
        self.assertEqual(response.status_code, 403)

    def test_core_plugin_cannot_be_disabled_and_switch_blocks_module(self):
        plugins = self.client.get('/api/r7/governance/plugins').get_json()['plugins']
        core = next(item for item in plugins if item['id'] == 'realtime')
        self.assertTrue(core['core'])
        blocked = self.request('post', '/api/r7/governance/plugins/realtime/toggle', {'enabled': False})
        self.assertEqual(blocked.status_code, 400)
        toggled = self.request('post', '/api/r7/governance/plugins/operations/toggle', {'enabled': False})
        entry = next(item for item in toggled.get_json()['plugins'] if item['id'] == 'operations')
        self.assertFalse(entry['enabled'])
        summary = self.client.get('/api/r7/energy/summary')
        self.assertEqual(summary.status_code, 403)
        self.assertEqual(summary.get_json().get('code'), 'FEATURE_DISABLED')

    def test_plugin_state_visible_to_every_signed_in_account(self):
        account = {'id': 'sub-1', 'name': 'sub-1', 'role': 'sub_user', 'permissions': []}
        self.set_account(account)
        response = self.client.get('/api/r7/governance/plugins/state')
        self.assertEqual(response.status_code, 200)
        self.assertIn('realtime', response.get_json()['plugins'])

    def test_backup_is_encrypted_and_excludes_credentials(self):
        platform_dir = self.state / 'platform'
        platform_dir.mkdir(parents=True, exist_ok=True)
        raw_users = '[{"id":"u1","name":"u1","passwordHash":"HASH-VALUE","twoFactorSecret":"SECRET-VALUE"}]'
        (platform_dir / 'users.json').write_text(raw_users, encoding='utf-8')
        created = self.request('post', '/api/r7/governance/backups', {'password': BACKUP_PASSWORD})
        self.assertEqual(created.status_code, 200)
        record = created.get_json()
        self.assertTrue(record['file'].endswith('.revbak'))
        path = self.state / 'governance' / 'backups' / record['file']
        self.assertTrue(path.is_file())
        raw = path.read_bytes()
        self.assertNotIn(b'HASH-VALUE', raw)
        self.assertNotIn(b'SECRET-VALUE', raw)
        with self.assertRaises(ValueError):
            security.decrypt_backup(raw, 'wrong-backup-password')
        plain = security.decrypt_backup(raw, BACKUP_PASSWORD).decode('utf-8')
        self.assertNotIn('HASH-VALUE', plain)
        self.assertNotIn('SECRET-VALUE', plain)
        self.assertIn('platform/users.json', plain)

    def test_backup_requires_admin_and_restore_requires_confirmation(self):
        account = {'id': 'sub-1', 'name': 'sub-1', 'role': 'sub_user', 'permissions': []}
        self.set_account(account)
        denied = self.request('post', '/api/r7/governance/backups', {'password': BACKUP_PASSWORD})
        self.assertEqual(denied.status_code, 403)
        self.set_account({'id': 'admin', 'name': 'admin', 'role': 'admin', 'permissions': []})
        platform_dir = self.state / 'platform'
        platform_dir.mkdir(parents=True, exist_ok=True)
        raw_users = '[{"id":"u1","name":"u1","passwordHash":"HASH-VALUE"}]'
        (platform_dir / 'users.json').write_text(raw_users, encoding='utf-8')
        created = self.request('post', '/api/r7/governance/backups', {'password': BACKUP_PASSWORD})
        record = created.get_json()
        unconfirmed = self.request('post', '/api/r7/governance/backups/restore', {'file': record['file'], 'password': BACKUP_PASSWORD})
        self.assertEqual(unconfirmed.status_code, 400)
        restored = self.request('post', '/api/r7/governance/backups/restore', {'file': record['file'], 'password': BACKUP_PASSWORD, 'confirmed': True})
        self.assertEqual(restored.status_code, 200)
        body = restored.get_json()
        self.assertIn('platform/users.json', body['skipped'])
        self.assertTrue(body['ok'])

    def test_backup_password_length_is_enforced(self):
        response = self.request('post', '/api/r7/governance/backups', {'password': 'short'})
        self.assertEqual(response.status_code, 400)


if __name__ == '__main__':
    unittest.main()
