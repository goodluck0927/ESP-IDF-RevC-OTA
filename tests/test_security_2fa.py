"""二因素认证与本地备份的安全边界测试。

覆盖：动态码校验、恢复码一次性、登录挑战流程、密钥不外泄，
以及备份口令校验与密文完整性。
"""
from pathlib import Path
import sys
import tempfile
import unittest

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))
import platform_store as console_platform
import security
import server

ORIGIN = 'http://localhost'
PASSWORD = 'unit-test-console-pass'


class TwoFactorTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.platform = console_platform.PlatformStore(Path(self.tmp.name))
        self.client = server.create_app(object(), PASSWORD, platform=self.platform).test_client()

    def tearDown(self):
        self.tmp.cleanup()

    def login_admin(self):
        return self.client.post('/api/login', json={'username': 'admin', 'password': PASSWORD},
                                headers={'Origin': ORIGIN})

    def create_sub_user(self, name='sub-2fa'):
        self.complete_admin_setup()
        session = self.client.get('/api/session', headers={'Origin': ORIGIN}).get_json()
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': session.get('csrf', '')}
        return self.client.post('/api/users', json={
            'name': name, 'displayName': '二因素账户', 'role': 'sub_user',
            'password': 'SubPass!270', 'permissions': ['device:control'],
        }, headers=headers)

    def complete_admin_setup(self):
        """旧流程测试先通过真实接口完成管理员强制开通。"""
        session = self.client.get('/api/session', headers={'Origin': ORIGIN}).get_json()
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': session.get('csrf', '')}
        prepared = self.client.post('/api/me/two-factor', json={}, headers=headers)
        self.assertEqual(prepared.status_code, 200, prepared.get_json())
        confirmed = self.client.post('/api/me/two-factor', json={
            'code': security.totp(prepared.get_json()['secret']),
        }, headers=headers)
        self.assertEqual(confirmed.status_code, 200, confirmed.get_json())

    def test_totp_accepts_current_code_and_rejects_wrong(self):
        secret = security.new_totp_secret()
        code = security.totp(secret)
        self.assertTrue(security.verify_totp(secret, code))
        self.assertFalse(security.verify_totp(secret, '000000' if code != '000000' else '111111'))

    def test_totp_rejects_malformed_code(self):
        secret = security.new_totp_secret()
        self.assertFalse(security.verify_totp(secret, ''))
        self.assertFalse(security.verify_totp(secret, 'abcdef'))
        self.assertFalse(security.verify_totp(secret, '12345'))

    def test_recovery_code_is_single_use(self):
        codes = security.new_recovery_codes()
        holder = {'recoveryCodeHashes': [security.hash_recovery(code) for code in codes]}
        self.assertTrue(security.consume_recovery(holder, codes[0]))
        self.assertFalse(security.consume_recovery(holder, codes[0]))

    def test_login_with_two_factor_requires_second_step(self):
        self.assertEqual(self.login_admin().status_code, 200)
        self.create_sub_user()
        secret = self.enable_sub_two_factor()
        # 使用独立客户端，避免管理员会话干扰子用户登录流程的断言。
        sub_client = server.create_app(object(), PASSWORD, platform=self.platform).test_client()
        reply = sub_client.post('/api/login', json={'username': 'sub-2fa', 'password': 'SubPass!270'},
                                headers={'Origin': ORIGIN})
        self.assertEqual(reply.status_code, 200)
        self.assertTrue(reply.get_json().get('twoFactorRequired'))
        session = sub_client.get('/api/session', headers={'Origin': ORIGIN}).get_json()
        self.assertIsNone(session.get('user'))

        # 挑战状态下的错误验证码不得建立会话。
        bad = sub_client.post('/api/login/two-factor', json={'code': '000000'},
                              headers={'Origin': ORIGIN})
        self.assertEqual(bad.status_code, 401)
        self.assertIsNone(sub_client.get('/api/session', headers={'Origin': ORIGIN}).get_json().get('user'))

        # 正确动态码完成挑战，建立完整会话。
        good = sub_client.post('/api/login/two-factor', json={'code': security.totp(secret)},
                               headers={'Origin': ORIGIN})
        self.assertEqual(good.status_code, 200)
        established = sub_client.get('/api/session', headers={'Origin': ORIGIN}).get_json()
        self.assertEqual(established.get('user'), 'sub-2fa')

    def enable_sub_two_factor(self):
        """管理员为子用户开通二因素，返回 TOTP 密钥。"""
        users = self.client.get('/api/users', headers={'Origin': ORIGIN}).get_json()
        target = next(item for item in users['users'] if item['name'] == 'sub-2fa')
        session = self.client.get('/api/session', headers={'Origin': ORIGIN}).get_json()
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': session.get('csrf', '')}
        reply = self.client.post(f"/api/users/{target['id']}/two-factor", json={}, headers=headers)
        self.assertEqual(reply.status_code, 200)
        return reply.get_json()['secret']

    def test_two_factor_secret_never_appears_in_account_list(self):
        self.assertEqual(self.login_admin().status_code, 200)
        self.create_sub_user()
        users = self.client.get('/api/users', headers={'Origin': ORIGIN}).get_json()
        target = next(item for item in users['users'] if item['name'] == 'sub-2fa')
        session = self.client.get('/api/session', headers={'Origin': ORIGIN}).get_json()
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': session.get('csrf', '')}
        reply = self.client.post(f"/api/users/{target['id']}/two-factor", json={}, headers=headers)
        self.assertEqual(reply.status_code, 200)
        payload = reply.get_json()
        self.assertTrue(payload['secret'])
        self.assertEqual(len(payload['recoveryCodes']), 8)
        refreshed = self.client.get('/api/users', headers=headers).get_json()
        refreshed_target = next(item for item in refreshed['users'] if item['name'] == 'sub-2fa')
        self.assertNotIn('twoFactorSecret', refreshed_target)
        self.assertNotIn('recoveryCodeHashes', refreshed_target)

    def test_backup_requires_strong_password_and_detects_tampering(self):
        blob = security.encrypt_backup(b'payload', 'a-strong-backup-pass')
        self.assertEqual(security.decrypt_backup(blob, 'a-strong-backup-pass'), b'payload')
        with self.assertRaises(ValueError):
            security.decrypt_backup(blob, 'another-strong-pass')
        with self.assertRaises(ValueError):
            security.encrypt_backup(b'payload', 'short')

    def test_backup_ciphertext_differs_for_same_input(self):
        first = security.encrypt_backup(b'payload', 'a-strong-backup-pass')
        second = security.encrypt_backup(b'payload', 'a-strong-backup-pass')
        self.assertNotEqual(first, second)

    def test_admin_setup_requires_totp_before_enabling_and_protects_writes(self):
        login = self.login_admin()
        self.assertTrue(login.get_json()['twoFactorSetupRequired'])
        csrf = login.get_json()['csrf']
        denied = self.client.post('/api/settings', json={'sound': False},
                                  headers={'Origin': ORIGIN, 'X-Console-CSRF': csrf})
        self.assertEqual(denied.status_code, 403)
        self.assertEqual(denied.get_json()['code'], 'TWO_FACTOR_SETUP_REQUIRED')
        prepared = self.client.post('/api/me/two-factor', json={},
                                    headers={'Origin': ORIGIN, 'X-Console-CSRF': csrf})
        self.assertEqual(prepared.status_code, 200)
        self.assertFalse(prepared.get_json()['enabled'])
        secret = prepared.get_json()['secret']
        self.assertFalse(self.platform.admin_two_factor()['enabled'])
        bad = self.client.post('/api/me/two-factor', json={'code': '000000'},
                               headers={'Origin': ORIGIN, 'X-Console-CSRF': csrf})
        self.assertEqual(bad.status_code, 403)
        self.assertFalse(self.platform.admin_two_factor()['enabled'])
        confirmed = self.client.post('/api/me/two-factor', json={'code': security.totp(secret)},
                                     headers={'Origin': ORIGIN, 'X-Console-CSRF': csrf})
        self.assertEqual(confirmed.status_code, 200)
        self.assertTrue(confirmed.get_json()['enabled'])
        self.assertFalse(self.client.get('/api/session').get_json()['twoFactorSetupRequired'])
        self.assertEqual(self.client.post('/api/settings', json={'sound': False},
                                          headers={'Origin': ORIGIN, 'X-Console-CSRF': csrf}).status_code, 200)
        disabled = self.client.delete('/api/me/two-factor', json={'code': security.totp(secret)},
                                      headers={'Origin': ORIGIN, 'X-Console-CSRF': csrf})
        self.assertEqual(disabled.status_code, 403)
        self.assertTrue(self.platform.admin_two_factor()['enabled'])

    def test_admin_setup_can_be_cancelled_without_changing_login(self):
        login = self.login_admin()
        csrf = login.get_json()['csrf']
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': csrf}
        prepared = self.client.post('/api/me/two-factor', json={}, headers=headers)
        self.assertEqual(prepared.status_code, 200)
        cancelled = self.client.delete('/api/me/two-factor', json={'cancel': True}, headers=headers)
        self.assertEqual(cancelled.status_code, 200)
        self.assertFalse(self.platform.admin_two_factor()['pending'])
        fresh_client = server.create_app(object(), PASSWORD, platform=self.platform).test_client()
        fresh = fresh_client.post('/api/login', json={'username': 'admin', 'password': PASSWORD},
                                  headers={'Origin': ORIGIN})
        self.assertFalse(fresh.get_json().get('twoFactorRequired', False))
        self.assertTrue(fresh.get_json()['twoFactorSetupRequired'])


if __name__ == '__main__':
    unittest.main()
