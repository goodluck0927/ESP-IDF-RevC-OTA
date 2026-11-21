"""第八轮视觉智能与现场作业接口的端到端集成测试。

通过真实 create_app 装配验证：模块注册、权限闸门、归属隔离、
规则链高风险约束、设备真实状态视图与推理降级路径。
"""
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
from test_r7_operations import FakeRuntime
from legacy_admin import login_admin

PASSWORD = 'r8-test-console-pass'
ORIGIN = 'http://localhost'


class Round8ApiTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.runtime = FakeRuntime(1795220000000)
        self.platform = platform_store.PlatformStore(Path(self.tmp.name) / 'platform')
        self.platform.enable_admin_two_factor(recovery_codes=['legacy-r8-api-recovery-code'])
        self.app = server.create_app(self.runtime, PASSWORD, platform=self.platform,
                                     state_dir=self.tmp.name)
        self.client = self.app.test_client()
        login = login_admin(self.client, PASSWORD, self.platform)
        self.assertEqual(login.status_code, 200, login.get_json())
        self.headers = self.session_headers(self.client)

    def tearDown(self):
        self.tmp.cleanup()

    @staticmethod
    def session_headers(client):
        info = client.get('/api/session', headers={'Origin': ORIGIN}).get_json()
        return {'Origin': ORIGIN, 'X-Console-CSRF': (info or {}).get('csrf', '')}

    def get(self, path):
        return self.client.get(path, headers={'Origin': ORIGIN})

    def post(self, path, body):
        return self.client.post(path, json=body, headers=self.headers)

    def test_modules_registered(self):
        self.assertEqual(self.app.extensions.get('revc_round8_errors') or {}, {})
        modules = self.app.extensions.get('revc_round8') or {}
        self.assertIn('vision', modules)
        self.assertIn('field_ops', modules)
        state = self.app.extensions.get('revc_vision_r8') or {}
        for key in ('runtime', 'confidence', 'media', 'rules'):
            self.assertIsNotNone(state['helpers'][key][0], key)

    def test_vision_read_endpoints(self):
        paths = [
            '/api/r8/vision/cameras/diagnostics',
            '/api/r8/vision/inference/metrics',
            '/api/r8/vision/jobs',
            '/api/r8/vision/models/versions',
            '/api/r8/vision/events',
            '/api/r8/vision/review/queue',
            '/api/r8/vision/statistics',
            '/api/r8/vision/media',
            '/api/r8/vision/storage',
            '/api/r8/vision/system-events',
            '/api/r8/vision/rules',
            '/api/r8/vision/truth',
            '/api/r8/vision/truth/mine',
        ]
        for path in paths:
            response = self.get(path)
            self.assertEqual(response.status_code, 200, path)

    def test_read_requires_login(self):
        client = self.app.test_client()
        response = client.get('/api/r8/vision/truth', headers={'Origin': ORIGIN})
        self.assertEqual(response.status_code, 401)

    def test_truth_reports_unknown_without_camera(self):
        response = self.get('/api/r8/vision/truth/mine')
        self.assertEqual(response.status_code, 200)
        body = response.get_json()
        self.assertEqual(body['consistency']['status'], 'unknown')
        self.assertEqual(body['vision']['state'], None)
        self.assertEqual(body['cameras'], [])
        # 没有视觉结论时绝不能给出 mismatch 或伪造检测结果。
        self.assertEqual(body['risk']['level'], 'low')

    def test_truth_marks_mismatch_with_bound_camera(self):
        camera = self.post('/api/r7/vision/cameras', {
            'name': '育苗区摄像头', 'protocol': 'rtsp', 'url': 'rtsp://192.168.1.20/stream',
            'regionId': 'area-a', 'deviceRole': 'mine', 'status': 'online',
        })
        self.assertEqual(camera.status_code, 200, camera.get_json())
        event = self.post('/api/r7/vision/events', {
            'category': 'led', 'cameraId': camera.get_json()['id'],
            'ledState': 'off', 'confidence': 0.92, 'status': 'confirmed',
        })
        self.assertEqual(event.status_code, 200, event.get_json())
        self.runtime.devices['mine']['seen'] = 1795232000000
        self.runtime.devices['mine']['fresh'] = True
        detail = self.get('/api/r8/vision/truth/mine')
        self.assertEqual(detail.status_code, 200)
        body = detail.get_json()
        self.assertEqual(body['vision']['state'], 'off')
        self.assertEqual(body['consistency']['status'], 'mismatch')
        overview = self.get('/api/r8/vision/truth').get_json()
        self.assertEqual(overview['summary']['mismatch'], 1)
        # 人工判为误报后，不再把这条结论当作控制与实际不一致。
        review = self.post(f"/api/r8/vision/events/{event.get_json()['id']}/review",
                           {'outcome': 'false_positive'})
        self.assertEqual(review.status_code, 200, review.get_json())
        after = self.get('/api/r8/vision/truth/mine').get_json()
        self.assertEqual(after['consistency']['status'], 'unknown')

    def test_vision_rule_high_risk_requires_cooldown_and_ack(self):
        bad = self.post('/api/r8/vision/rules', {
            'name': '火焰直接控制', 'conditions': {'categories': ['flame']},
            'actions': [{'kind': 'relay', 'target': 'mine', 'requireDeviceAck': False}],
        })
        self.assertEqual(bad.status_code, 400)
        good = self.post('/api/r8/vision/rules', {
            'name': '火焰高风险告警', 'categories': ['flame'],
            'conditions': {'categories': ['flame'], 'minConfidence': 0.6},
            'actions': [{'kind': 'relay', 'target': 'mine', 'cooldownMs': 60000}],
        })
        self.assertEqual(good.status_code, 200, good.get_json())
        rule = good.get_json()
        self.assertTrue(rule['actions'][0]['requireDeviceAck'])
        self.assertEqual(rule['actions'][0]['cooldownMs'], 60000)
        listed = self.get('/api/r8/vision/rules').get_json()
        self.assertEqual(listed['total'], 1)
        deleted = self.client.delete(f"/api/r8/vision/rules/{rule['id']}",
                                     json={'confirmed': True}, headers=self.headers)
        self.assertEqual(deleted.status_code, 200)

    def test_vision_rule_confirm_is_idempotent_and_update_keeps_match(self):
        good = self.post('/api/r8/vision/rules', {
            'name': '火焰高风险告警', 'categories': ['flame'],
            'actions': [{'kind': 'alert', 'idempotencyKey': 'flame-alert'}],
        }).get_json()
        self.assertEqual(good['requireDeviceAck'], False)
        empty = self.client.patch('/api/r8/vision/rules/' + good['id'],
                                  json={'conditions': {'categories': []}},
                                  headers=self.headers)
        self.assertEqual(empty.status_code, 400)
        self.client.patch('/api/r8/vision/rules/' + good['id'],
                          json={'enabled': False}, headers=self.headers)
        rules = self.app.extensions['revc_vision_r8']['rules']
        with self.assertRaises(ValueError):
            rules.confirm({'userId': 'admin', 'name': 'admin', 'admin': True},
                           good['id'], 'event-1')
        self.client.patch('/api/r8/vision/rules/' + good['id'],
                          json={'enabled': True}, headers=self.headers)
        first = rules.confirm({'userId': 'admin', 'name': 'admin', 'admin': True},
                              good['id'], 'event-1')
        second = rules.confirm({'userId': 'admin', 'name': 'admin', 'admin': True},
                               good['id'], 'event-1')
        self.assertTrue(second['replayed'])
        self.assertEqual(second['firedCount'], first['firedCount'])

    def test_degrade_keeps_video_and_writes_system_event(self):
        result = self.post('/api/r8/vision/inference/degrade', {'reason': '冒烟测试'})
        self.assertEqual(result.status_code, 200, result.get_json())
        body = result.get_json()
        self.assertTrue(body['degraded'])
        self.assertTrue(body['videoRetained'])
        events = self.get('/api/r8/vision/system-events').get_json()
        self.assertGreaterEqual(events['total'], 1)
        resumed = self.post('/api/r8/vision/inference/resume', {})
        self.assertEqual(resumed.status_code, 200, resumed.get_json())

    def test_field_routes_and_report(self):
        created = self.post('/api/r8/field-ops/routes', {
            'name': '一号温室晨检',
            'stops': [{'targetId': 'mine', 'label': '补光灯', 'order': 1, 'required': True,
                       'timeWindow': {'start': '08:00', 'end': '08:20'}}],
        })
        self.assertEqual(created.status_code, 200, created.get_json())
        route = created.get_json()
        self.assertEqual(route['stops'][0]['order'], 1)
        listed = self.get('/api/r8/field-ops/routes')
        self.assertEqual(listed.status_code, 200)
        self.assertEqual(listed.get_json()['total'], 1)
        task = self.post('/api/field-ops/inspection/tasks', {
            'name': '晨检任务', 'targets': ['mine'],
            'items': [{'kind': 'device_status', 'label': '检查设备状态', 'expected': '在线'}],
        })
        self.assertEqual(task.status_code, 200, task.get_json())
        task_id = task.get_json()['id']
        detail = self.get(f'/api/r8/field-ops/tasks/{task_id}')
        self.assertEqual(detail.status_code, 200, detail.get_json())
        self.assertIsNotNone(detail.get_json().get('route'))
        report = self.get(f'/api/r8/field-ops/tasks/{task_id}/report')
        self.assertEqual(report.status_code, 200, report.get_json())
        body = report.get_json()
        self.assertEqual(body['totalItems'], 1)
        self.assertEqual(body['completionRate'], 0.0)
        self.assertEqual(body['photoCount'], 0)
        # 必检项没有原因时不允许跳过。
        item_id = detail.get_json()['items'][0]['id']
        rejected = self.post(f'/api/r8/field-ops/tasks/{task_id}/items/{item_id}/skip', {'reason': ''})
        self.assertEqual(rejected.status_code, 400)
        skipped = self.post(f'/api/r8/field-ops/tasks/{task_id}/items/{item_id}/skip',
                            {'reason': '现场断电检修，无法检查'})
        self.assertEqual(skipped.status_code, 200, skipped.get_json())
        final = self.get(f'/api/r8/field-ops/tasks/{task_id}/report').get_json()
        self.assertEqual(final['skippedItems'], 1)


if __name__ == '__main__':
    unittest.main()
