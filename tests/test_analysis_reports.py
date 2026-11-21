"""数据分析与报表接口契约：前端视图依赖的字段口径在此固定。"""
from pathlib import Path
import sys
import tempfile
import unittest

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'tools'))
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))
sys.path.insert(0, str(PROJECT / 'tests'))
import runtime as console
import server
import platform_store as console_platform
from legacy_admin import login_admin

ORIGIN = 'http://localhost'
PASSWORD = 'unit-test-console-pass'


class FakeRuntime:
    """带一条传感器曲线的最小快照，用于校验异常与健康度口径。"""

    def __init__(self):
        now = 1_700_000_000_000
        points = [[now - (9 - index) * 15000, 26.0 + index * 0.4] for index in range(10)]
        self.snapshot_result = {
            'now': now,
            'devices': [{
                'role': 'relay-1', 'name': '排风扇', 'kind': 'relay', 'state': 'on',
                'seen': now - 1000, 'connected': True, 'configured': True, 'fresh': True,
                'timing': {'intervalCount': 4, 'p95GapMs': 15000},
            }],
            'sensors': [{
                'id': 'air-1', 'connector': 'J7', 'address': '10.0.0.5', 'seen': now - 1000,
                'fresh': True, 'count': 10,
                'readings': {'temperature': 29.2, 'humidity': 55},
                'series': {'temperature': points, 'humidity': points},
                'timing': {'intervalCount': 4, 'p95GapMs': 15000},
            }],
            'sensorLink': True, 'sensorsConfigured': True, 'events': [],
        }
        self.profiles = {'relay-1'}

    def snapshot(self):
        return self.snapshot_result

    def rules_payload(self):
        return {'rules': [], 'error': None, 'events': []}


class ReportsContractTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        platform = console_platform.PlatformStore(Path(self.tmp.name))
        platform.enable_admin_two_factor(recovery_codes=['legacy-analysis-recovery-code'])
        self.rt = FakeRuntime()
        self.client = server.create_app(self.rt, PASSWORD, platform=platform).test_client()
        response = login_admin(self.client, PASSWORD, platform)
        self.assertEqual(response.status_code, 200)

    def tearDown(self):
        self.tmp.cleanup()

    def get(self, path):
        return self.client.get(path, headers={'Origin': ORIGIN})

    def post(self, path, body):
        session = self.client.get('/api/session', headers={'Origin': ORIGIN}).get_json()
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': session.get('csrf', '')}
        return self.client.post(path, json=body, headers=headers)

    def test_anomalies_endpoint_returns_items_list(self):
        payload = self.get('/api/anomalies').get_json()
        self.assertIn('items', payload)
        self.assertIsInstance(payload['items'], list)
        for item in payload['items']:
            self.assertIn('id', item)
            self.assertIn('condition', item)
            self.assertIn('startedAt', item)
            self.assertIn('advice', item)

    def test_health_endpoint_returns_items_list(self):
        payload = self.get('/api/health').get_json()
        self.assertIn('items', payload)
        self.assertIsInstance(payload['items'], list)
        for item in payload['items']:
            self.assertIn('role', item)
            self.assertIn('status', item)
            self.assertIn('advice', item)

    def test_report_schedule_round_trip(self):
        body = {'type': 'daily', 'range': '24h', 'at': '08:00', 'device': 'air-1', 'metric': 'temperature'}
        created = self.post('/api/reports/schedule', body).get_json()
        self.assertEqual(created['type'], 'daily')
        self.assertEqual(created['range'], '24h')
        self.assertEqual(created['at'], '08:00')
        self.assertIn('id', created)
        payload = self.get('/api/reports').get_json()
        self.assertIn('schedules', payload)
        self.assertTrue(any(item['id'] == created['id'] for item in payload['schedules']))

    def test_report_schedule_rejects_unknown_type(self):
        self.assertEqual(self.post('/api/reports/schedule', {'type': 'manual'}).status_code, 400)

    def test_report_run_accepts_known_formats_only(self):
        for kind in ('csv', 'excel', 'pdf'):
            body = {'type': kind, 'range': '24h', 'metric': 'temperature'}
            response = self.post('/api/reports/run', body)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.get_json()['format'], kind)
        self.assertEqual(self.post('/api/reports/run', {'type': 'manual'}).status_code, 400)

    def test_reports_payload_lists_runs(self):
        body = {'type': 'csv', 'range': '7d', 'metric': 'temperature'}
        self.post('/api/reports/run', body)
        payload = self.get('/api/reports').get_json()
        self.assertIn('runs', payload)
        self.assertTrue(payload['runs'])
        self.assertIn('format', payload['runs'][0])


if __name__ == '__main__':
    unittest.main()
