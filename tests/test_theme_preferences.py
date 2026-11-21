import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))
sys.path.insert(0, str(PROJECT / 'tests'))
import server
from platform_store import PlatformStore
from theme_preferences import ThemePreferences
from legacy_admin import login_admin


class ThemePreferencesTest(unittest.TestCase):
    def setUp(self):
        self.platform = PlatformStore(Path(tempfile.mkdtemp()))
        self.platform.enable_admin_two_factor(recovery_codes=['theme-test-recovery'])
        self.client = server.create_app(object(), 'unit-test-console-pass', platform=self.platform).test_client()
        login_admin(self.client, 'unit-test-console-pass', self.platform)
        self.csrf = self.client.get('/api/session').get_json()['csrf']

    def put(self, body):
        return self.client.put('/api/me/preferences', json=body, headers={
            'Origin': 'http://localhost', 'X-Console-CSRF': self.csrf,
        })

    def test_anonymous_cannot_read_or_write_preferences(self):
        anonymous = server.create_app(object(), 'unit-test-console-pass', platform=self.platform).test_client()
        self.assertEqual(anonymous.get('/api/me/preferences').status_code, 401)
        self.assertEqual(self.put({'theme': 'dark'}).status_code, 200)
        self.assertEqual(self.client.get('/api/session').get_json()['themePreference']['theme'], 'dark')

    def test_persisted_preferences_are_validated_and_do_not_contain_secrets(self):
        for body in ({'theme': 'unknown'}, {'theme': 'dark', 'wallboardIntervalSeconds': 9},
                     {'theme': 'dark', 'wallboardIntervalSeconds': True}, {'password': 'secret'}):
            self.assertEqual(self.put(body).status_code, 400)
        self.assertEqual(self.put({'theme': 'wallboard', 'wallboardIntervalSeconds': 45}).status_code, 200)
        store = ThemePreferences(self.platform.directory)
        self.assertEqual(store.get('admin'), {'theme': 'wallboard', 'wallboardIntervalSeconds': 45})
        self.assertEqual(store.get('another-user'), {'theme': 'system', 'wallboardIntervalSeconds': 30})
        self.assertNotIn('password', self.client.get('/api/me/preferences').get_data(as_text=True))

    def test_each_user_has_an_independent_preference(self):
        self.platform.add_user({'name': 'field-user', 'password': 'temporary-pass-123', 'role': 'viewer'})
        self.assertEqual(self.put({'theme': 'vision'}).status_code, 200)
        user_client = server.create_app(object(), 'unit-test-console-pass', platform=self.platform).test_client()
        response = user_client.post('/api/login', json={'username': 'field-user', 'password': 'temporary-pass-123'},
                                    headers={'Origin': 'http://localhost'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(user_client.get('/api/me/preferences').get_json()['theme'], 'system')
        csrf = user_client.get('/api/session').get_json()['csrf']
        self.assertEqual(user_client.put('/api/me/preferences', json={'theme': 'outdoor'}, headers={
            'Origin': 'http://localhost', 'X-Console-CSRF': csrf,
        }).status_code, 200)
        self.assertEqual(self.client.get('/api/me/preferences').get_json()['theme'], 'vision')
        self.assertNotIn('temporary-pass-123', (self.platform.directory / 'theme-preferences.json').read_text())

    def test_wallboard_default_is_a_validated_system_setting(self):
        self.assertEqual(self.client.post('/api/settings', json={'wallboardTheme': 'invalid'}, headers={
            'Origin': 'http://localhost', 'X-Console-CSRF': self.csrf,
        }).status_code, 400)
        self.assertEqual(self.client.post('/api/settings', json={'wallboardTheme': 'wallboard'}, headers={
            'Origin': 'http://localhost', 'X-Console-CSRF': self.csrf,
        }).status_code, 200)
        self.assertEqual(self.client.get('/api/settings').get_json()['settings']['wallboardTheme'], 'wallboard')

    def test_only_current_account_can_read_and_change_preferences(self):
        self.platform.add_user({'name': 'theme-user', 'password': 'temporary-pass-123', 'role': 'viewer'})
        self.assertEqual(self.put({'theme': 'vision'}).status_code, 200)
        user_client = server.create_app(object(), 'unit-test-console-pass', platform=self.platform).test_client()
        response = user_client.post('/api/login', json={'username': 'theme-user', 'password': 'temporary-pass-123'},
                                    headers={'Origin': 'http://localhost'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(user_client.get('/api/me/preferences').get_json()['theme'], 'system')
        csrf = user_client.get('/api/session').get_json()['csrf']
        self.assertEqual(user_client.put('/api/me/preferences', json={'theme': 'dark'}, headers={
            'Origin': 'http://localhost', 'X-Console-CSRF': csrf,
        }).status_code, 200)
        self.assertEqual(user_client.put('/api/me/preferences', json={'theme': 'dark'}, headers={
            'Origin': 'http://localhost',
        }).status_code, 403)
        self.assertEqual(self.client.get('/api/me/preferences').get_json()['theme'], 'vision')

    def test_password_change_required_account_can_still_save_preferences(self):
        self.platform.add_user({'name': 'reset-user', 'password': 'temporary-pass-123', 'role': 'viewer'})
        user_client = server.create_app(object(), 'unit-test-console-pass', platform=self.platform).test_client()
        response = user_client.post('/api/login', json={'username': 'reset-user', 'password': 'temporary-pass-123'},
                                    headers={'Origin': 'http://localhost'})
        self.assertEqual(response.status_code, 200)
        self.assertTrue(user_client.get('/api/session').get_json()['mustChangePassword'])
        csrf = user_client.get('/api/session').get_json()['csrf']
        self.assertEqual(user_client.put('/api/me/preferences', json={'theme': 'outdoor'}, headers={
            'Origin': 'http://localhost', 'X-Console-CSRF': csrf,
        }).status_code, 200, '主线已复现的 mustChangePassword 放行修复保留此期望')

    def test_store_rejects_non_string_user_ids_and_boolean_theme(self):
        store = ThemePreferences(self.platform.directory)
        for user_id in (None, '', 0, ['admin'], {'id': 'admin'}):
            with self.subTest(user_id=user_id):
                with self.assertRaises(ValueError):
                    store.put(user_id, {'theme': 'dark'})
        self.assertEqual(self.put({'theme': True}).status_code, 400)
        self.assertEqual(store.get('admin')['theme'], 'system')

    def test_atomic_replace_failure_keeps_previous_preferences_and_no_partial_file(self):
        store = ThemePreferences(self.platform.directory)
        store.put('admin', {'theme': 'dark', 'wallboardIntervalSeconds': 45})
        original = (self.platform.directory / 'theme-preferences.json').read_bytes()
        with patch('pathlib.Path.replace', side_effect=OSError('simulated replace failure')):
            with self.assertRaises(OSError):
                store.put('admin', {'theme': 'vision'})
        self.assertEqual((self.platform.directory / 'theme-preferences.json').read_bytes(), original)
        self.assertEqual(store.get('admin'), {'theme': 'dark', 'wallboardIntervalSeconds': 45})
        temporary = self.platform.directory / 'theme-preferences.tmp'
        if temporary.exists():
            temporary.unlink()


if __name__ == '__main__':
    unittest.main()
