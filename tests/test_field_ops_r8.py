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

PASSWORD = 'r8-field-test-pass'
ORIGIN = 'http://localhost'
PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='


class FieldOpsR8ApiTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.runtime = FakeRuntime(1795220000000)
        self.platform = platform_store.PlatformStore(Path(self.tmp.name) / 'platform')
        self.platform.enable_admin_two_factor(recovery_codes=['legacy-field-r8-recovery-code'])
        self.app = server.create_app(self.runtime, PASSWORD, platform=self.platform,
                                     state_dir=self.tmp.name)
        self.client = self.app.test_client()
        response = login_admin(self.client, PASSWORD, self.platform)
        self.assertEqual(response.status_code, 200, response.get_json())
        info = self.client.get('/api/session', headers={'Origin': ORIGIN}).get_json()
        self.headers = {'Origin': ORIGIN, 'X-Console-CSRF': info['csrf']}
        self.task = self.post('/api/field-ops/inspection/tasks', {
            'name': '一号温室晨检', 'targets': ['mine'], 'assignee': '值班员',
            'items': [
                {'kind': 'device_status', 'label': '检查补光灯', 'requirePhoto': True},
                {'kind': 'led_switch', 'label': '确认 LED 状态', 'target': 'mine'},
            ],
        }).get_json()

    def tearDown(self):
        self.tmp.cleanup()

    def post(self, path, body, client=None):
        return (client or self.client).post(path, json=body, headers=self.headers)

    def get(self, path):
        return self.client.get(path, headers={'Origin': ORIGIN})

    def photo(self):
        response = self.post('/api/field-ops/photos', {
            'relatedType': 'device', 'relatedId': 'mine', 'contentType': 'image/png',
            'filename': 'inspection.png', 'data': PNG_1PX, 'note': '现场检查',
        })
        self.assertEqual(response.status_code, 200, response.get_json())
        return response.get_json()

    def test_route_order_window_update_and_soft_delete(self):
        response = self.post('/api/r8/field-ops/routes', {
            'name': '晨检路线', 'responsible': '值班员',
            'stops': [
                {'targetId': 'other', 'label': '第二站', 'order': 2},
                {'targetId': 'mine', 'label': '第一站', 'order': 1,
                 'timeWindow': {'start': '08:00', 'end': '08:30'}},
            ],
        })
        self.assertEqual(response.status_code, 200, response.get_json())
        route = response.get_json()
        self.assertEqual([stop['targetId'] for stop in route['stops']], ['mine', 'other'])
        updated = self.client.patch('/api/r8/field-ops/routes/' + route['id'],
                                    json={'name': '已调整路线', 'enabled': False}, headers=self.headers)
        self.assertEqual(updated.status_code, 200)
        self.assertFalse(updated.get_json()['enabled'])
        rejected = self.client.delete('/api/r8/field-ops/routes/' + route['id'],
                                      json={'confirmed': False}, headers=self.headers)
        self.assertEqual(rejected.status_code, 400)
        deleted = self.client.delete('/api/r8/field-ops/routes/' + route['id'],
                                     json={'confirmed': True}, headers=self.headers)
        self.assertEqual(deleted.status_code, 200)
        self.assertEqual(self.get('/api/r8/field-ops/routes').get_json()['total'], 0)

    def test_signed_checkin_and_report(self):
        qr = self.post('/api/field-ops/qr', {
            'kind': 'device', 'target': 'mine', 'label': '补光灯巡检点',
        }).get_json()
        response = self.post('/api/r8/field-ops/checkin', {
            'payload': qr['payload'], 'taskId': self.task['id'],
            'itemId': self.task['items'][0]['id'],
            'position': {'lat': 31.2, 'lng': 121.5, 'label': '一号温室'},
        })
        self.assertEqual(response.status_code, 200, response.get_json())
        checkin = response.get_json()
        self.assertEqual(checkin['target'], 'mine')
        self.assertEqual(checkin['operator'], 'admin')
        detail = self.get('/api/r8/field-ops/tasks/' + self.task['id']).get_json()
        self.assertEqual(len(detail['checkins']), 1)
        report = self.get('/api/r8/field-ops/tasks/' + self.task['id'] + '/report').get_json()
        self.assertEqual(report['checkinCount'], 1)
        self.assertEqual(report['responsible'], '值班员')
        self.assertEqual(report['totalItems'], 2)

    def test_skip_requires_reason_and_completes_report(self):
        item = self.task['items'][0]
        path = '/api/r8/field-ops/tasks/%s/items/%s/skip' % (self.task['id'], item['id'])
        rejected = self.post(path, {'reason': ''})
        self.assertEqual(rejected.status_code, 400)
        response = self.post(path, {'reason': '现场停电检修'})
        self.assertEqual(response.status_code, 200, response.get_json())
        report = self.get('/api/r8/field-ops/tasks/' + self.task['id'] + '/report').get_json()
        self.assertEqual(report['skippedItems'], 1)
        self.assertEqual(report['completionRate'], 50.0)

    def test_photo_annotation_persists_regions(self):
        photo = self.photo()
        response = self.post('/api/r8/field-ops/photos/' + photo['id'] + '/annotate', {
            'regions': [{'x': 10, 'y': 20, 'w': 100, 'h': 80, 'label': '灯珠'}],
            'tags': ['LED异常'], 'severity': 'high', 'note': '需现场复核', 'relatedDeviceId': 'mine',
        })
        self.assertEqual(response.status_code, 200, response.get_json())
        annotation = response.get_json()
        self.assertEqual(annotation['regions'][0]['label'], '灯珠')
        service = self.app.extensions['revc_field_ops_r8']
        self.assertEqual(service.list_annotations({'admin': True}, photo['id'])[0]['severity'], 'high')

    def test_escalation_creates_real_alert_with_context(self):
        photo = self.photo()
        camera = self.post('/api/r7/vision/cameras', {
            'name': '现场复核摄像头', 'protocol': 'rtsp', 'url': 'rtsp://127.0.0.1/live',
            'deviceRole': 'mine',
        }).get_json()
        event = self.post('/api/r7/vision/events', {
            'category': 'led', 'cameraId': camera['id'], 'ledState': 'off',
            'confidence': 0.91, 'status': 'confirmed',
        }).get_json()
        item = self.task['items'][0]
        response = self.post('/api/r8/field-ops/tasks/%s/items/%s/escalate' % (self.task['id'], item['id']), {
            'kind': 'alert', 'severity': 'high', 'photoIds': [photo['id']],
            'eventIds': [event['id']], 'note': '现场确认灯具异常',
        })
        self.assertEqual(response.status_code, 200, response.get_json())
        escalation = response.get_json()
        self.assertEqual(escalation['status'], 'created', escalation)
        self.assertTrue(escalation['refId'])
        self.assertEqual(escalation['context']['photoIds'], [photo['id']])
        report = self.get('/api/r8/field-ops/tasks/' + self.task['id'] + '/report').get_json()
        self.assertEqual(report['escalationCount'], 1)

    def test_escalation_creates_ticket_and_rejects_unknown_event(self):
        item = self.task['items'][1]
        path = '/api/r8/field-ops/tasks/%s/items/%s/escalate' % (self.task['id'], item['id'])
        rejected = self.post(path, {'kind': 'alert', 'eventIds': ['not-an-event']})
        self.assertEqual(rejected.status_code, 404)
        response = self.post(path, {'kind': 'ticket', 'priority': 'high', 'note': '需要维修'})
        self.assertEqual(response.status_code, 200, response.get_json())
        created = response.get_json()
        self.assertEqual(created['status'], 'created')
        tickets = self.get('/api/r7/tickets').get_json()['items']
        ticket = next(ticket for ticket in tickets if ticket['id'] == created['refId'])
        self.assertEqual(ticket['type'], 'inspection')
        self.assertEqual(ticket['deviceRole'], 'mine')

    def test_checkin_rejects_target_outside_task(self):
        qr = self.post('/api/field-ops/qr', {'kind': 'device', 'target': 'other'}).get_json()
        response = self.post('/api/r8/field-ops/checkin', {
            'payload': qr['payload'], 'taskId': self.task['id'],
        })
        self.assertEqual(response.status_code, 400)

    def test_endpoints_require_login(self):
        response = self.app.test_client().get('/api/r8/field-ops/routes', headers={'Origin': ORIGIN})
        self.assertEqual(response.status_code, 401)


if __name__ == '__main__':
    unittest.main()
