"""R10 recovery: real R7 backups, isolated drills, and honest R8 helper outcomes."""
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'tools'))
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))
sys.path.insert(0, str(PROJECT / 'tests'))

from governance import GovernanceStore
import maturity10
from maturity10 import MaturityRecoveryStore, RecoveryUnavailable
from maturity10_api import register_maturity10_recovery_api
import platform_store
import security
import server
from test_r7_operations import FakeRuntime
from werkzeug.security import generate_password_hash, check_password_hash


# Keep test fixtures away from repeated large OpenSSL scrypt allocations on this
# Windows host. Backup encryption still uses production security.encrypt_backup.
def test_password_hash(password, **kwargs):
    return generate_password_hash(password, method='pbkdf2:sha256:1000')


def test_password_matches(stored, candidate):
    if stored.startswith('pbkdf2:sha256:1000$'):
        return check_password_hash(stored, candidate)
    raise ValueError('unexpected production hash in test fixture')


patch('server.generate_password_hash', test_password_hash).start()
patch('server.check_password_hash', test_password_matches).start()
unittest.addModuleCleanup(patch.stopall)


ORIGIN = 'http://localhost'
PASSWORD = 'unit-test-console-pass'
BACKUP_PASSWORD = 'unit-test-backup-pass-1234'
ADMIN_SCOPE = {'userId': 'admin', 'name': 'admin', 'admin': True}


class FakeVisionRuntime:
    def __init__(self, camera_health='online', runtime_ready=True):
        self.camera_health = camera_health
        self.runtime_ready = runtime_ready
        self.cameras = [{'cameraId': 'camera-1', 'ownerUserId': 'admin', 'healthState': 'offline'},
                        {'cameraId': 'camera-other', 'ownerUserId': 'other', 'healthState': 'offline'}]
        self.health_calls = []
        self.resume_calls = []

    def camera_diagnostics(self, scope):
        rows = [row for row in self.cameras
                if scope.get('admin') or row['ownerUserId'] == scope.get('userId')]
        return deepcopy(rows)

    def health_record(self, scope, camera_id):
        self.health_calls.append((deepcopy(scope), camera_id))
        if not any(row['cameraId'] == camera_id for row in self.camera_diagnostics(scope)):
            raise LookupError('摄像头不存在')
        return {'cameraId': camera_id, 'healthState': self.camera_health,
                'lastFrameAt': 1234 if self.camera_health == 'online' else 0}

    def resume(self, scope, camera_id):
        self.resume_calls.append((deepcopy(scope), camera_id))
        if not any(row['cameraId'] == camera_id for row in self.camera_diagnostics(scope)):
            raise LookupError('摄像头不存在')
        return {'resumed': True, 'resumedCount': 1, 'resumedJobs': ['job-1'],
                'state': 'running' if self.runtime_ready else 'stopped',
                'runtimeReady': self.runtime_ready}


class MaturityRecoveryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = Path(self.tmp.name) / 'state'
        self.state.mkdir(parents=True, exist_ok=True)
        self.runtime = FakeRuntime(1795220000000)
        self.platform = platform_store.PlatformStore(Path(self.tmp.name) / 'platform')
        self.platform.enable_admin_two_factor(recovery_codes=['test-only-recovery-code'])
        self.app = server.create_app(self.runtime, PASSWORD, platform=self.platform, state_dir=self.state)
        self.governance = self.app.extensions['revc_governance']
        self.store = register_maturity10_recovery_api(self.app, self.runtime, self.platform,
                                                      self.state / 'r10')
        self.client = self.app.test_client()
        reply = self.client.post('/api/login', json={'username': 'admin', 'password': PASSWORD},
                                 headers={'Origin': ORIGIN})
        self.assertEqual(reply.status_code, 200)
        if reply.get_json().get('twoFactorRequired'):
            reply = self.client.post('/api/login/two-factor',
                                     json={'code': 'test-only-recovery-code'},
                                     headers={'Origin': ORIGIN})
            self.assertEqual(reply.status_code, 200, reply.get_json())

    def tearDown(self):
        self.tmp.cleanup()

    def request(self, method, path, body=None, client=None):
        client = client or self.client
        info = client.get('/api/session').get_json()
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': info.get('csrf', '')}
        return getattr(client, method)(path, json=body, headers=headers)

    def backup(self):
        response = self.request('post', '/api/r7/governance/backups', {'password': BACKUP_PASSWORD})
        self.assertEqual(response.status_code, 200, response.get_json())
        return response.get_json()['file']

    def direct_backup(self, payload):
        directory = Path(self.tmp.name) / 'direct-governance'
        governance = GovernanceStore(directory)
        name = 'direct.revbak'
        directory.mkdir(parents=True, exist_ok=True)
        governance.backup_dir.mkdir(parents=True, exist_ok=True)
        encrypted = security.encrypt_backup(
            json.dumps(payload, ensure_ascii=False).encode('utf-8'), BACKUP_PASSWORD)
        (governance.backup_dir / name).write_bytes(encrypted)
        governance.data['backups'].append({'file': name,
                                           'checksum': hashlib.sha256(encrypted).hexdigest()})
        return MaturityRecoveryStore(Path(self.tmp.name) / 'direct-r10', governance), name

    def verify(self, file_name, password=BACKUP_PASSWORD):
        return self.request('post', '/api/r10/recovery/backups/verify',
                            {'file': file_name, 'password': password})

    def drill(self, file_name, password=BACKUP_PASSWORD, **extra):
        data = {'file': file_name, 'password': password, 'confirmed': True, 'scope': 'full'}
        data.update(extra)
        return self.request('post', '/api/r10/recovery/drills', data)

    def test_real_r7_backup_verify_drill_is_isolated_and_metadata_bounded(self):
        protected = self.state / 'platform' / 'users.json'
        protected.parent.mkdir(parents=True, exist_ok=True)
        protected.write_text('[{"id":"admin","passwordHash":"production-only"}]', encoding='utf-8')
        original = (self.state / 'r7' / 'governance' / 'sites.json')
        original.parent.mkdir(parents=True, exist_ok=True)
        original.write_text('[{"name":"production-site"}]', encoding='utf-8')
        file_name = self.backup()
        original.write_text('[{"name":"changed-after-backup"}]', encoding='utf-8')
        protected.write_text('[{"id":"admin","passwordHash":"keep-production"}]', encoding='utf-8')
        verified = self.verify(file_name)
        self.assertEqual(verified.status_code, 200, verified.get_json())
        result = verified.get_json()
        self.assertTrue(result['ok'])
        self.assertEqual(result['checksum'], hashlib.sha256(
            (self.governance.backup_dir / file_name).read_bytes()).hexdigest())
        self.assertGreater(result['fileCount'], 0)
        self.assertGreater(result['bytes'], 0)
        self.assertIsInstance(result['verifiedAt'], int)
        self.assertNotIn('files', result)
        response = self.drill(file_name)
        self.assertEqual(response.status_code, 200, response.get_json())
        report = response.get_json()
        self.assertEqual(report['status'], 'passed', report)
        self.assertEqual(report['productionWritten'], False)
        self.assertEqual(report['isolation'], 'TemporaryDirectory')
        self.assertGreater(report['restoredCount'], 0)
        self.assertIn('platform/users.json', [row['path'] for row in report['skipped']])
        self.assertIs(report['rtoMet'], report['durationMs'] <= 300000)
        self.assertEqual(report['rtoTargetMs'], 300000)
        self.assertIsNone(report['dataLoss'])
        self.assertTrue(report['dataLossNote'])
        self.assertEqual(original.read_text(encoding='utf-8'), '[{"name":"changed-after-backup"}]')
        self.assertEqual(protected.read_text(encoding='utf-8'),
                         '[{"id":"admin","passwordHash":"keep-production"}]')
        overview = self.client.get('/api/r10/recovery/overview')
        self.assertEqual(overview.status_code, 200)
        body = overview.get_json()
        self.assertEqual(body['rtoRpo']['vision']['rtoTargetMs'], 600000)
        self.assertEqual(body['rtoRpo']['realtimeRpoMs'], 60000)
        self.assertEqual(body['rtoRpo']['historyRpoMs'], 86400000)
        self.assertTrue(body['recentDrills'])
        for collection in ('tasks', 'drills'):
            raw = (self.store.directory / (collection + '.json')).read_text(encoding='utf-8')
            self.assertNotIn(BACKUP_PASSWORD, raw)
            self.assertNotIn('production-site', raw)
            self.assertNotIn('passwordHash', raw)
        reloaded = MaturityRecoveryStore(self.store.directory,
                                         self.app.extensions['revc_governance'])
        self.assertEqual(len(reloaded.data['drills']), 1)
        bounded = MaturityRecoveryStore(Path(self.tmp.name) / 'bounded',
                                        self.app.extensions['revc_governance'], limit=2)
        for index in range(4):
            bounded._record('tasks', {'id': str(index), 'status': 'passed'})
        self.assertEqual([row['id'] for row in bounded.data['tasks']], ['2', '3'])

    def test_wrong_password_and_unconfirmed_do_not_create_a_drill(self):
        file_name = self.backup()
        self.assertEqual(self.verify(file_name, 'wrong-backup-password').status_code, 400)
        denied = self.drill(file_name, confirmed=False)
        self.assertEqual(denied.status_code, 400)
        wrong = self.drill(file_name, 'wrong-backup-password')
        self.assertEqual(wrong.status_code, 400)
        self.assertEqual(self.store.data['drills'], [])

    def test_traversal_absolute_path_and_bad_json_are_rejected_before_any_write(self):
        # Strict shape validation rejects empty segments (e.g. folder//bad.json).
        for path in ('../outside.json', 'nested/../../outside.json', '/absolute.json',
                     'C:/outside.json', '..\\outside.json', 'folder//bad.json'):
            with self.subTest(path=path):
                store, file_name = self.direct_backup({'version': 1, 'files': {path: {'safe': True}}})
                with self.assertRaises(ValueError):
                    store.verify_backup(ADMIN_SCOPE, file_name, BACKUP_PASSWORD)
                self.assertFalse((Path(self.tmp.name) / 'outside.json').exists())
        store, file_name = self.direct_backup({'version': 1, 'files': []})
        with self.assertRaises(ValueError):
            store.verify_backup(ADMIN_SCOPE, file_name, BACKUP_PASSWORD)
        with self.assertRaises(ValueError):
            store.verify_backup(ADMIN_SCOPE, '../backup.revbak', BACKUP_PASSWORD)

    def test_checksum_must_match_current_r7_record(self):
        file_name = self.backup()
        governance = self.app.extensions['revc_governance']
        governance.data['backups'][-1]['checksum'] = '0' * 64
        response = self.verify(file_name)
        self.assertEqual(response.status_code, 400)
        self.assertIn('SHA-256', response.get_json()['error'])

    def test_drill_reports_file_failure_and_measures_rto_instead_of_passing(self):
        store, file_name = self.direct_backup({'files': {'config.json': {'enabled': True}}})
        with patch.object(maturity10.time, 'monotonic', side_effect=[100.0, 401.0]):
            report = store.run_drill(ADMIN_SCOPE, file_name, BACKUP_PASSWORD, True, 'full')
        self.assertEqual(report['durationMs'], 301000)
        self.assertFalse(report['rtoMet'])
        self.assertTrue(any('RTO' in row for row in report['recommendations']))
        with patch.object(maturity10.time, 'monotonic', side_effect=[100.0, 100.01]):
            report = store.run_drill(ADMIN_SCOPE, file_name, BACKUP_PASSWORD, True, 'full')
        self.assertEqual(report['durationMs'], 10)
        self.assertTrue(report['rtoMet'])
        real_read_bytes = Path.read_bytes
        def fail_temp_read(self):
            if 'revc-r10-drill-' in str(self):
                raise OSError('simulated readback failure')
            return real_read_bytes(self)

        with patch('maturity10.Path.read_bytes', fail_temp_read):
            report = store.run_drill(ADMIN_SCOPE, file_name, BACKUP_PASSWORD, True, 'full')
        self.assertEqual(report['status'], 'failed')
        self.assertTrue(report['failedSteps'])
        self.assertFalse(report['rtoMet'])
        self.assertEqual(report['restoredCount'], 0)
        self.assertEqual(store.data['drills'][-1]['status'], 'failed')

    def test_admin_manage_permission_and_authentication_are_enforced(self):
        file_name = self.backup()
        self.app.extensions['revc_current_account'] = lambda: None
        for path in ('/api/r10/recovery/overview',):
            self.assertEqual(self.client.get(path).status_code, 401)
        self.assertEqual(self.verify(file_name).status_code, 401)
        self.assertEqual(self.drill(file_name).status_code, 401)
        self.assertEqual(self.request('post', '/api/r10/recovery/actions', {
            'kind': 'camera', 'cameraId': 'camera-1', 'confirmed': True, 'reason': 'manual'
        }).status_code, 401)
        self.app.extensions['revc_current_account'] = lambda: {
            'id': 'ordinary', 'name': 'ordinary', 'role': 'operator',
            'permissions': [],
        }
        denied = self.client.get('/api/r10/recovery/overview')
        self.assertEqual(denied.status_code, 403)
        payload = denied.get_json()
        self.assertEqual(payload.get('code'), 'FORBIDDEN')
        self.assertEqual(payload.get('error'), '无权执行该操作，请联系管理员开通权限。')
        self.assertNotIn('system:manage', payload['error'])
        self.assertEqual(self.verify(file_name).status_code, 403)
        self.assertEqual(self.drill(file_name).status_code, 403)
        self.assertEqual(self.request('post', '/api/r10/recovery/actions', {
            'kind': 'camera', 'cameraId': 'camera-1', 'confirmed': True, 'reason': 'manual'
        }).status_code, 403)
        self.app.extensions['revc_current_account'] = lambda: {
            'id': 'delegate', 'name': 'delegate', 'role': 'sub_user',
            'permissions': ['system:manage'],
        }
        self.assertEqual(self.client.get('/api/r10/recovery/overview').status_code, 200)
        self.assertEqual(self.verify(file_name).status_code, 200)
        self.app.extensions['revc_current_account'] = lambda: {
            'id': 'limited', 'name': 'limited', 'role': 'admin', 'permissions': [],
        }
        self.assertEqual(self.client.get('/api/r10/recovery/overview').status_code, 200)
        with patch('maturity10_api.accounts.can', return_value=False):
            self.assertEqual(self.client.get('/api/r10/recovery/overview').status_code, 403)
        anonymous = server.Flask(__name__ + 'isolated')
        anonymous.config.update(TESTING=True, SECRET_KEY='test-only')
        governance = GovernanceStore(Path(self.tmp.name) / 'unauth-governance')
        anonymous.extensions['revc_governance'] = governance
        register_maturity10_recovery_api(anonymous, self.runtime, self.platform, Path(self.tmp.name) / 'r10-unauth')
        self.assertEqual(anonymous.test_client().get('/api/r10/recovery/overview').status_code, 401)
        self.assertEqual(anonymous.test_client().post('/api/r10/recovery/backups/verify', json={
            'file': file_name, 'password': BACKUP_PASSWORD
        }).status_code, 401)

    def test_missing_helper_is_503_and_no_fake_recovery_task(self):
        self.app.extensions['revc_vision_r8'] = {'runtime': None, 'helpers': {'runtime': (None, 'missing')}}
        response = self.request('post', '/api/r10/recovery/actions', {
            'kind': 'camera', 'cameraId': 'camera-1', 'confirmed': True, 'reason': '链路检查'
        })
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.get_json()['code'], 'RECOVERY_HELPER_UNAVAILABLE')
        self.assertFalse(response.get_json()['ok'])
        self.assertEqual(self.store.data['tasks'], [])

    def test_camera_and_inference_timelines_use_real_helper_outcomes(self):
        helper = FakeVisionRuntime()
        self.app.extensions['revc_vision_r8'] = {'runtime': helper}
        response = self.request('post', '/api/r10/recovery/actions', {
            'kind': 'camera', 'cameraId': 'camera-1', 'confirmed': True, 'reason': '断线后人工检测'
        })
        self.assertEqual(response.status_code, 200, response.get_json())
        body = response.get_json()
        self.assertEqual(body['status'], 'recovered')
        self.assertTrue(body['ok'])
        self.assertEqual([row['step'] for row in body['timeline']],
                         ['detected', 'attempted', 'recovered'])
        self.assertEqual(helper.health_calls[0][1], 'camera-1')
        response = self.request('post', '/api/r10/recovery/actions', {
            'kind': 'inference', 'cameraId': 'camera-1', 'confirmed': True, 'reason': '降级后人工恢复'
        })
        body = response.get_json()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(body['status'], 'recovered')
        self.assertTrue(body['detail']['runtimeReady'])
        self.assertEqual([row['step'] for row in body['timeline']],
                         ['detected', 'attempted', 'recovered'])
        helper.camera_health = 'unknown'
        response = self.request('post', '/api/r10/recovery/actions', {
            'kind': 'camera', 'cameraId': 'camera-1', 'confirmed': True, 'reason': '无真实探针'
        })
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()['status'], 'unresolved')
        self.assertFalse(response.get_json()['ok'])
        helper.runtime_ready = False
        response = self.request('post', '/api/r10/recovery/actions', {
            'kind': 'inference', 'cameraId': 'camera-1', 'confirmed': True, 'reason': '运行时仍不可用'
        })
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()['status'], 'unresolved')
        self.assertFalse(response.get_json()['ok'])
        self.assertFalse(response.get_json()['detail']['runtimeReady'])
        self.assertEqual([row['step'] for row in response.get_json()['timeline']],
                         ['detected', 'attempted', 'unresolved'])
        camera_calls = helper.camera_diagnostics
        helper.camera_diagnostics = lambda scope: camera_calls({**scope, 'admin': False,
                                                                 'userId': 'ordinary'})
        missing = self.request('post', '/api/r10/recovery/actions', {
            'kind': 'camera', 'cameraId': 'camera-other', 'confirmed': True, 'reason': '不存在的摄像头'
        })
        self.assertEqual(missing.status_code, 404)
        unconfirmed = self.request('post', '/api/r10/recovery/actions', {
            'kind': 'camera', 'cameraId': 'camera-1', 'confirmed': False, 'reason': '未确认'
        })
        self.assertEqual(unconfirmed.status_code, 400)


if __name__ == '__main__':
    unittest.main()
