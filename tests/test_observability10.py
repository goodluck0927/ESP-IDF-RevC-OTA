from pathlib import Path
import sys
import tempfile
import unittest

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'tools'))
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))
sys.path.insert(0, str(PROJECT / 'tests'))

import platform_store
import server
from observability10 import percentile, validate_metrics
from test_r7_operations import FakeRuntime


ORIGIN = 'http://localhost'
PASSWORD = 'unit-test-console-pass'


class ObservabilityTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.runtime = FakeRuntime(1795220000000)
        self.platform = platform_store.PlatformStore(Path(self.tmp.name) / 'platform')
        self.app = server.create_app(self.runtime, PASSWORD, platform=self.platform,
                                     state_dir=Path(self.tmp.name) / 'state')
        self.client = self.app.test_client()
        self.assertEqual(self.client.post('/api/login', json={'username': 'admin', 'password': PASSWORD},
                                         headers={'Origin': ORIGIN}).status_code, 200)

    def tearDown(self):
        self.tmp.cleanup()

    def test_health_has_real_devices_and_no_invented_inference_score(self):
        reply = self.client.get('/api/r10/observability/overview')
        self.assertEqual(reply.status_code, 200, reply.get_json())
        body = reply.get_json()
        dimensions = body['health']['dimensions']
        self.assertEqual(dimensions['devices']['total'], 2)
        self.assertEqual(dimensions['devices']['online'], 2)
        self.assertIsNone(dimensions['inference']['score'])
        self.assertIsNone(body['requests']['retryRate'])
        self.assertEqual(body['capacity']['devices'], 2)
        self.assertIsNone(body['capacity']['hostResources']['cpuPercent'])

    def test_request_metrics_report_actual_status_and_percentiles(self):
        self.client.get('/api/r10/observability/health')
        self.client.get('/api/r10/observability/health')
        body = self.client.get('/api/r10/observability/overview').get_json()
        self.assertGreaterEqual(body['requests']['sampleCount'], 2)
        self.assertIsNotNone(body['requests']['latencyMs']['p95'])
        self.assertEqual(body['requests']['errorRate'], 0)

    def test_empty_fleet_does_not_score_as_perfect(self):
        self.runtime.devices = {}
        self.runtime.snapshot = lambda scope=None: {'devices': [], 'sensors': [], 'sensorLink': False}
        body = self.client.get('/api/r10/observability/health').get_json()
        self.assertIsNone(body['dimensions']['devices']['score'])
        self.assertIsNone(body['dimensions']['data']['score'])

    def test_sub_user_cannot_read_global_operational_metrics(self):
        self.app.extensions['revc_current_account'] = lambda: {
            'id': 'u1', 'name': 'u1', 'role': 'sub_user', 'permissions': ['device:read'],
        }
        self.assertEqual(self.client.get('/api/r10/observability/overview').status_code, 403)

    def test_security_checks_do_not_call_unknown_a_pass(self):
        body = self.client.get('/api/r10/observability/security').get_json()
        self.assertTrue(any(item['status'] == 'unknown' for item in body['items']))
        self.assertTrue(any(item['id'] == 'admin-two-factor' and item['status'] == 'warning'
                            for item in body['items']))

    def test_lifecycle_never_auto_deletes_audit(self):
        body = self.client.get('/api/r10/observability/lifecycle').get_json()
        audit = next(item for item in body['items'] if item['kind'] == 'audit')
        self.assertIn('不提供自动删除', audit['action'])
        self.assertFalse(body['automaticCleanup'])

    def test_numeric_helpers_and_metric_validation(self):
        self.assertEqual(percentile([1, 2, 3, 4], .5), 2.5)
        self.assertIsNone(percentile([], .95))
        self.assertIsNone(validate_metrics({})['precision'])
        with self.assertRaises(ValueError):
            validate_metrics({'precision': 1.1})
        with self.assertRaises(ValueError):
            validate_metrics({'latencyMs': -1})


if __name__ == '__main__':
    unittest.main()
