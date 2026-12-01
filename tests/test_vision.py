"""第七轮视觉智能：权限、归属隔离、降级与复核的回归测试。"""
from pathlib import Path
import io
import subprocess
import sys
import tempfile
import json
import unittest
from unittest.mock import patch

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'tools'))
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))
sys.path.insert(0, str(PROJECT / 'tests'))

import server
import platform_store
import vision
from vision_api import register_vision_api
from test_r7_operations import FakeRuntime
from legacy_admin import login_admin

ORIGIN = 'http://localhost'
PASSWORD = 'unit-test-console-pass'
ADMIN_SCOPE = {'userId': 'admin', 'admin': True, 'role': 'admin', 'name': 'admin'}
BASE_TIME = 1795220000000


class VisionApiTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.runtime = FakeRuntime(BASE_TIME)
        self.platform = platform_store.PlatformStore(Path(self.tmp.name) / 'platform')
        self.platform.enable_admin_two_factor(recovery_codes=['legacy-vision-recovery-code'])
        # create_app 内部已装配第七轮模块，这里把状态目录指到临时目录，
        # 避免测试数据落到本机默认状态目录。
        self.app = server.create_app(self.runtime, PASSWORD, platform=self.platform,
                                     state_dir=self.tmp.name)
        self.directory = Path(self.tmp.name) / 'vision'
        self.store = register_vision_api(self.app, self.runtime, self.platform, self.directory)
        # 重复注册同一应用时直接返回已有实例，不重复挂载路由。
        self.assertIs(self.store, self.app.extensions['revc_vision'])
        self.client = self.app.test_client()
        login = login_admin(self.client, PASSWORD, self.platform)
        self.assertEqual(login.status_code, 200, login.get_json())
        self.headers = self.session_headers(self.client)

    def tearDown(self):
        self.tmp.cleanup()

    # ---------- 辅助 ----------
    @staticmethod
    def session_headers(client):
        info = client.get('/api/session', headers={'Origin': ORIGIN}).get_json()
        return {'Origin': ORIGIN, 'X-Console-CSRF': (info or {}).get('csrf', '')}

    def request(self, method, path, body=None, client=None, headers=None):
        target = client or self.client
        head = self.headers if headers is None else headers
        return getattr(target, method)(path, json=body, headers=head)

    def make_sub_user(self, name, permissions):
        created = self.request('post', '/api/users', {
            'name': name, 'role': 'sub_user', 'password': 'synthetic-vision-pass',
            'permissions': permissions})
        self.assertEqual(created.status_code, 200, created.get_json())
        user_id = created.get_json()['id']
        client = self.app.test_client()
        login = client.post('/api/login',
                            json={'username': name, 'password': 'synthetic-vision-pass'},
                            headers={'Origin': ORIGIN})
        self.assertEqual(login.status_code, 200)
        headers = self.session_headers(client)
        changed = client.post('/api/me/password',
                              json={'currentPassword': 'synthetic-vision-pass',
                                    'password': 'synthetic-vision-pass2'},
                              headers=headers)
        self.assertEqual(changed.status_code, 200, changed.get_json())
        return client, self.session_headers(client), user_id

    def create_camera(self, **overrides):
        payload = {'name': '育苗区摄像头', 'protocol': 'rtsp', 'url': 'rtsp://192.168.1.20/stream',
                   'regionId': 'area-a', 'siteId': 'site-1', 'width': 1920, 'height': 1080,
                   'fps': 25, 'timeSync': 'ntp', 'recording': 'event', 'status': 'online'}
        payload.update(overrides)
        response = self.request('post', '/api/r7/vision/cameras', payload)
        self.assertEqual(response.status_code, 200, response.get_json())
        return response.get_json()

    def create_model(self, **overrides):
        payload = {'name': 'YOLOv8 火焰检测', 'version': '1.0.0', 'classes': ['flame', 'person'],
                   'inputSize': 640, 'device': 'cpu'}
        payload.update(overrides)
        response = self.request('post', '/api/r7/vision/models', payload)
        self.assertEqual(response.status_code, 200, response.get_json())
        return response.get_json()

    # ---------- 用例 ----------
    def test_camera_crud_requires_confirmation_on_delete(self):
        camera = self.create_camera()
        self.assertEqual(camera['ownerUserId'], 'admin')
        self.assertEqual(camera['status'], 'online')
        self.assertEqual(self.client.get('/api/r7/vision/cameras').get_json()['total'], 1)
        patched = self.request('patch', '/api/r7/vision/cameras/' + camera['id'],
                               {'name': '育苗区摄像头-改'})
        self.assertEqual(patched.status_code, 200, patched.get_json())
        self.assertEqual(patched.get_json()['name'], '育苗区摄像头-改')
        pending = self.request('delete', '/api/r7/vision/cameras/' + camera['id'], {})
        self.assertEqual(pending.status_code, 400)
        removed = self.request('delete', '/api/r7/vision/cameras/' + camera['id'], {'confirmed': True})
        self.assertEqual(removed.status_code, 200, removed.get_json())
        self.assertEqual(self.client.get('/api/r7/vision/cameras').get_json()['total'], 0)

    def test_camera_payload_validation_reports_400(self):
        missing_name = self.request('post', '/api/r7/vision/cameras', {'protocol': 'rtsp'})
        self.assertEqual(missing_name.status_code, 400)
        bad_protocol = self.request('post', '/api/r7/vision/cameras',
                                     {'name': 'x', 'protocol': 'ftp'})
        self.assertEqual(bad_protocol.status_code, 400)
        missing_url = self.request('post', '/api/r7/vision/cameras',
                                   {'name': 'x', 'protocol': 'rtsp'})
        self.assertEqual(missing_url.status_code, 400)
        missing = self.request('patch', '/api/r7/vision/cameras/not-exists', {'name': 'x'})
        self.assertEqual(missing.status_code, 404)

    def test_subuser_cannot_see_other_account_cameras(self):
        client_a, headers_a, user_a = self.make_sub_user('vision-owner', ['field:manage'])
        client_b, headers_b, user_b = self.make_sub_user('vision-other', ['field:manage'])
        created = self.request('post', '/api/r7/vision/cameras',
                               {'name': '甲的摄像头', 'protocol': 'usb'},
                               client=client_a, headers=headers_a)
        self.assertEqual(created.status_code, 200, created.get_json())
        camera_id = created.get_json()['id']
        self.assertEqual(created.get_json()['ownerUserId'], user_a)
        self.assertEqual(client_b.get('/api/r7/vision/cameras').get_json()['total'], 0)
        self.assertEqual(client_a.get('/api/r7/vision/cameras').get_json()['total'], 1)
        self.assertNotEqual(user_a, user_b)

    def test_cross_account_access_returns_403_not_404(self):
        client_a, headers_a, _ = self.make_sub_user('vision-owner-2', ['field:manage'])
        client_b, headers_b, _ = self.make_sub_user('vision-other-2', ['field:manage'])
        camera_id = self.request('post', '/api/r7/vision/cameras',
                                 {'name': '甲的摄像头', 'protocol': 'usb'},
                                 client=client_a, headers=headers_a).get_json()['id']
        patched = client_b.patch('/api/r7/vision/cameras/' + camera_id, json={'name': '越权修改'},
                                 headers=headers_b)
        self.assertEqual(patched.status_code, 403)
        removed = client_b.delete('/api/r7/vision/cameras/' + camera_id, json={'confirmed': True},
                                  headers=headers_b)
        self.assertEqual(removed.status_code, 403)
        stream = client_b.get('/api/r7/vision/cameras/' + camera_id + '/stream')
        self.assertEqual(stream.status_code, 403)
        owner_stream = client_a.get('/api/r7/vision/cameras/' + camera_id + '/stream')
        self.assertEqual(owner_stream.status_code, 200)

    def test_model_assets_require_system_manage(self):
        client, headers, _ = self.make_sub_user('vision-model-user', ['field:manage'])
        denied = self.request('post', '/api/r7/vision/models',
                              {'name': '火焰模型', 'version': '1.0.0'},
                              client=client, headers=headers)
        self.assertEqual(denied.status_code, 403)
        model = self.create_model()
        self.assertEqual(model['runtimeStatus'], 'not_loaded')
        self.assertEqual(model['classes'], ['flame', 'person'])
        denied_delete = self.request('delete', '/api/r7/vision/models/' + model['id'],
                                     {'confirmed': True}, client=client, headers=headers)
        self.assertEqual(denied_delete.status_code, 403)
        pending = self.request('delete', '/api/r7/vision/models/' + model['id'], {})
        self.assertEqual(pending.status_code, 400)
        removed = self.request('delete', '/api/r7/vision/models/' + model['id'], {'confirmed': True})
        self.assertEqual(removed.status_code, 200, removed.get_json())
        self.assertEqual(self.client.get('/api/r7/vision/models').get_json()['total'], 0)

    def test_model_multipart_upload_records_weights_size(self):
        blob = b'synthetic-weights-payload'
        response = self.client.post('/api/r7/vision/models', data={
            'name': '上传权重模型', 'version': '2.0.0', 'classes': 'flame,person',
            'confidenceThreshold': '0.6',
            'weights': (io.BytesIO(blob), 'model.onnx'),
        }, headers={'Origin': ORIGIN, 'X-Console-CSRF': self.headers['X-Console-CSRF']},
            content_type='multipart/form-data')
        self.assertEqual(response.status_code, 200, response.get_json())
        model = response.get_json()
        self.assertEqual(model['weightsSize'], len(blob))
        self.assertEqual(model['classes'], ['flame', 'person'])
        self.assertAlmostEqual(model['confidenceThreshold'], 0.6)
        self.assertTrue(model['weightsFile'].endswith('.onnx'))
        self.assertTrue((self.directory / model['weightsFile']).is_file())

    def test_overview_reports_missing_runtime_without_fake_detections(self):
        self.create_camera()
        self.create_model()
        response = self.client.get('/api/r7/vision/overview')
        self.assertEqual(response.status_code, 200)
        payload = response.get_json()
        for key in ('cameras', 'models', 'events', 'summary', 'inference', 'stats'):
            self.assertIn(key, payload)
        inference = payload['inference']
        self.assertNotIn('detections', inference)
        self.assertEqual(payload['events'], [])
        self.assertEqual(payload['stats']['events']['total'], 0)
        if not vision.VisionEngine.available_runtimes():
            self.assertFalse(inference['ready'])
            self.assertIn('未安装推理运行时', inference['reason'])
            self.assertEqual(inference['runtimes'], [])

    def test_inference_event_requires_online_camera_and_runtime(self):
        camera = self.create_camera(name='离线摄像头', status='offline')
        model = self.create_model()
        with self.assertRaises(ValueError):
            self.store.add_inference_event(camera['id'], model['id'],
                                           {'category': 'flame', 'confidence': 0.9})
        self.request('patch', '/api/r7/vision/cameras/' + camera['id'], {'status': 'online'})
        if not vision.VisionEngine.available_runtimes():
            with self.assertRaises(ValueError):
                self.store.add_inference_event(camera['id'], model['id'],
                                               {'category': 'flame', 'confidence': 0.9})
        self.assertEqual(self.client.get('/api/r7/vision/events').get_json()['total'], 0)

    def test_event_review_transitions_between_decisions(self):
        camera = self.create_camera()
        event = self.store.add_event(ADMIN_SCOPE, {
            'cameraId': camera['id'], 'category': 'flame', 'confidence': 0.88,
            'bbox': {'x': 10, 'y': 20, 'w': 100, 'h': 80},
            'startedAt': BASE_TIME, 'endedAt': BASE_TIME + 5000})
        self.assertEqual(event['source'], 'manual')
        self.assertEqual(event['durationMs'], 5000)
        self.assertEqual(event['bbox']['w'], 100)
        for decision in ('confirmed', 'false_positive', 'false_negative'):
            response = self.request('post', '/api/r7/vision/events/' + event['id'] + '/review',
                                    {'decision': decision, 'note': '复核说明'})
            self.assertEqual(response.status_code, 200, response.get_json())
            self.assertEqual(response.get_json()['status'], decision)
        invalid = self.request('post', '/api/r7/vision/events/' + event['id'] + '/review',
                                {'decision': 'maybe'})
        self.assertEqual(invalid.status_code, 400)
        missing = self.request('post', '/api/r7/vision/events/not-exists/review',
                                {'decision': 'confirmed'})
        self.assertEqual(missing.status_code, 404)

    def test_review_requires_permission_and_event_ownership(self):
        camera = self.create_camera()
        event = self.store.add_event(ADMIN_SCOPE, {'cameraId': camera['id'], 'category': 'smoke',
                                                   'confidence': 0.4})
        client, headers, _ = self.make_sub_user('vision-reviewer', ['field:manage'])
        denied = self.request('post', '/api/r7/vision/events/' + event['id'] + '/review',
                              {'decision': 'confirmed'}, client=client, headers=headers)
        self.assertEqual(denied.status_code, 403)
        client, headers, _ = self.make_sub_user('vision-reviewer-2', ['alert:acknowledge'])
        forbidden = self.request('post', '/api/r7/vision/events/' + event['id'] + '/review',
                                 {'decision': 'confirmed'}, client=client, headers=headers)
        self.assertEqual(forbidden.status_code, 403)

    def test_events_query_supports_status_camera_and_limit(self):
        camera = self.create_camera()
        first = self.store.add_event(ADMIN_SCOPE, {'cameraId': camera['id'], 'category': 'led',
                                                    'ledState': 'on', 'confidence': 0.7})
        self.store.add_event(ADMIN_SCOPE, {'cameraId': camera['id'], 'category': 'flame',
                                           'confidence': 0.9})
        self.request('post', '/api/r7/vision/events/' + first['id'] + '/review',
                     {'decision': 'confirmed'})
        listed = self.client.get('/api/r7/vision/events?status=confirmed').get_json()
        self.assertEqual(listed['total'], 1)
        self.assertEqual(listed['items'][0]['id'], first['id'])
        filtered = self.client.get('/api/r7/vision/events?cameraId=' + camera['id'] + '&limit=1')
        self.assertEqual(filtered.get_json()['total'], 1)
        everything = self.client.get('/api/r7/vision/events').get_json()
        self.assertEqual(len(everything['items']), 2)
        invalid = self.client.get('/api/r7/vision/events?status=not-a-status')
        self.assertEqual(invalid.status_code, 400)

    def test_persistence_survives_new_store_instance(self):
        camera = self.create_camera()
        model = self.create_model()
        reloaded = vision.VisionStore(self.directory)
        reloaded.attach(self.platform, self.runtime)
        reloaded.load()
        cameras = reloaded.list_cameras(ADMIN_SCOPE)
        models = reloaded.list_models(ADMIN_SCOPE)
        self.assertEqual(len(cameras), 1)
        self.assertEqual(cameras[0]['id'], camera['id'])
        self.assertEqual(len(models), 1)
        self.assertEqual(models[0]['id'], model['id'])

    def test_stream_endpoint_explains_why_stream_is_unavailable(self):
        camera = self.create_camera(status='offline')
        response = self.client.get('/api/r7/vision/cameras/' + camera['id'] + '/stream')
        self.assertEqual(response.status_code, 200)
        payload = response.get_json()
        self.assertFalse(payload['available'])
        self.assertIn('状态', payload['reason'])
        self.request('patch', '/api/r7/vision/cameras/' + camera['id'], {'status': 'online'})
        ready = self.client.get('/api/r7/vision/cameras/' + camera['id'] + '/stream').get_json()
        self.assertTrue(ready['available'])
        self.assertEqual(ready['url'], 'rtsp://192.168.1.20/stream')

    def test_camera_registration_rejects_url_userinfo(self):
        endpoint = '/api/r7/vision/cameras'
        for url in ('rtsp://u:p@cam.example.invalid/path', 'rtsp://u@cam.example.invalid/path',
                    'rtsp://:p@cam.example.invalid/path', '//u:p@cam.example.invalid/path',
                    'rtsp://@cam.example.invalid/path'):
            with self.subTest(url=url):
                response = self.request('post', endpoint, {'name': 'test', 'protocol': 'rtsp', 'url': url})
                self.assertEqual(response.status_code, 400)
                self.assertIn('摄像头取流凭据仅写入 VM2 私有 preview-sources.json', response.get_json()['error'])
                self.assertNotIn('u:p', response.get_data(as_text=True))
        self.assertEqual(self.client.get(endpoint).get_json()['total'], 0)
        self.assertFalse((self.store.directory / 'vision-cameras.json').exists())

    def test_camera_update_rejects_url_userinfo_without_mutating_state(self):
        camera = self.create_camera()
        endpoint = '/api/r7/vision/cameras/' + camera['id']
        state = self.store.directory / 'vision-cameras.json'
        before = state.read_bytes()
        response = self.request('patch', endpoint, {
            'name': 'must not be saved', 'url': 'rtsp://u:p@cam.example.invalid/path',
        })
        self.assertEqual(response.status_code, 400)
        self.assertIn('摄像头取流凭据仅写入 VM2 私有 preview-sources.json', response.get_json()['error'])
        self.assertNotIn('u:p', response.get_data(as_text=True))
        self.assertEqual(self.store.get_camera(ADMIN_SCOPE, camera['id']), camera)
        self.assertEqual(state.read_bytes(), before)

    def test_legacy_camera_userinfo_is_masked_in_camera_responses(self):
        camera = self.create_camera()
        camera_id = camera['id']
        state = self.store.directory / 'vision-cameras.json'
        legacy_url = 'rtsp://u:p@[2001:db8::1]:8554/path?profile=low'
        masked = 'rtsp://***@[2001:db8::1]:8554/path?profile=low'
        state.write_text(json.dumps([dict(camera, url=legacy_url)]), encoding='utf-8')
        original = state.read_bytes()
        self.store.load()

        base = '/api/r7/vision/cameras'
        endpoints = (
            (base, lambda body: body['items'][0]),
            ('/api/r7/vision/overview', lambda body: body['cameras'][0]),
            (f'{base}/{camera_id}/stream', lambda body: body),
        )
        for endpoint, select in endpoints:
            with self.subTest(endpoint=endpoint):
                response = self.client.get(endpoint)
                self.assertEqual(response.status_code, 200)
                self.assertNotIn('u:p', response.get_data(as_text=True))
                self.assertEqual(select(response.get_json())['url'], masked)
        self.assertEqual(state.read_bytes(), original)

        for method, endpoint, body in (
            ('patch', f'{base}/{camera_id}', {'name': 'renamed'}),
            ('post', f'/api/r8/vision/cameras/{camera_id}/recording', {'recordingPolicy': 'event'}),
        ):
            with self.subTest(endpoint=endpoint):
                response = self.request(method, endpoint, body)
                self.assertEqual(response.status_code, 200)
                self.assertNotIn('u:p', response.get_data(as_text=True))
                self.assertEqual(response.get_json()['url'], masked)
                self.assertEqual(json.loads(state.read_text(encoding='utf-8'))[0]['url'], legacy_url)

    def test_camera_url_without_userinfo_preserves_address_and_validation(self):
        base = '/api/r7/vision/cameras'
        url = 'rtsp://cam.example.invalid:8554/path@low?profile=x%40y'
        camera = self.create_camera(url=url)
        self.assertEqual(camera['url'], url)
        self.assertEqual(self.client.get(base).get_json()['items'][0]['url'], url)
        endpoint = f"{base}/{camera['id']}"
        updated_url = 'rtsp://cam.example.invalid:8554/updated'
        response = self.request('patch', endpoint, {'url': updated_url})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()['url'], updated_url)
        self.assertEqual(self.client.get(endpoint + '/stream').get_json()['url'], updated_url)
        for protocol in ('rtsp', 'onvif', 'lan'):
            with self.subTest(protocol=protocol):
                response = self.request('post', base, {'name': 'test', 'protocol': protocol, 'url': ''})
                self.assertEqual(response.status_code, 400)
        for url in ('', 'rtsp://cam.example.invalid/' + 'x' * 401):
            with self.subTest(length=len(url)):
                self.assertEqual(self.request('patch', endpoint, {'url': url}).status_code, 400)
        self.assertEqual(self.client.get(endpoint + '/stream').get_json()['url'], updated_url)

    def test_managed_camera_preview_keeps_rtsp_credentials_server_side(self):
        camera = self.create_camera(status='unknown')
        camera_url = '/api/r7/vision/cameras/' + camera['id']
        source = 'rtsp://test-user:test-password@192.0.2.10/stream'
        (self.store.directory / 'preview-sources.json').write_text(
            json.dumps({camera['id']: source}), encoding='utf-8')
        response = self.client.get(camera_url + '/stream')
        self.assertEqual(response.get_json(), {
            'available': True, 'format': 'mjpeg', 'url': camera_url + '/live.mjpeg',
        })
        denied = self.client.application.test_client().get(camera_url + '/live.mjpeg')
        self.assertEqual(denied.status_code, 401)
        with patch('camera_preview.CameraPreview.stream', return_value=('test frame', 200)) as stream:
            self.assertEqual(self.client.get(camera_url + '/live.mjpeg').status_code, 200)
            stream.assert_called_once_with(source)

    def test_preview_health_reports_only_real_frames_and_can_recover(self):
        camera = self.create_camera(status='unknown')
        endpoint = '/api/r7/vision/cameras/' + camera['id'] + '/preview-health'
        self.assertEqual(self.client.get(endpoint).get_json(), {'sample': None})
        (self.store.directory / 'preview-sources.json').write_text(
            json.dumps({camera['id']: 'rtsp://synthetic:synthetic@192.0.2.10/stream'}),
            encoding='utf-8',
        )
        good = subprocess.CompletedProcess([], 0, b'\xff\xd8frame\xff\xd9')
        empty = subprocess.CompletedProcess([], 0, b'')
        anonymous = self.app.test_client()
        with patch('camera_preview.shutil.which', return_value='ffmpeg'), patch(
            'camera_preview.subprocess.run', side_effect=[good, empty, good]
        ) as decode, patch('camera_preview.monotonic') as clock, patch('camera_preview.time') as now:
            denied = anonymous.get(endpoint)
            self.assertEqual(denied.status_code, 401)
            decode.assert_not_called()

            clock.return_value, now.return_value = 100, 1234
            first = self.client.get(endpoint)
            self.assertEqual(first.headers['Cache-Control'], 'no-store')
            self.assertEqual(first.get_json(), {'sample': {'status': 'online', 'lastFrameAt': 1234000}})
            self.assertEqual(self.client.get(endpoint).get_json(), first.get_json())
            self.assertEqual(decode.call_count, 1)

            clock.return_value, now.return_value = 131, 1265
            self.assertEqual(self.client.get(endpoint).get_json(), {
                'sample': {'status': 'offline', 'lastFrameAt': 1234000},
            })
            clock.return_value, now.return_value = 162, 1296
            self.assertEqual(self.client.get(endpoint).get_json(), {
                'sample': {'status': 'online', 'lastFrameAt': 1296000},
            })
            self.assertEqual(self.store.get_camera(ADMIN_SCOPE, camera['id'])['status'], 'unknown')

    def test_write_requires_csrf_token(self):
        response = self.client.post('/api/r7/vision/cameras',
                                     json={'name': 'x', 'protocol': 'usb'},
                                     headers={'Origin': ORIGIN})
        self.assertEqual(response.status_code, 403)

    def test_engine_debounce_confirms_led_and_flame_rules(self):
        camera = self.create_camera(name='引擎摄像头', status='online', regionId='fire')
        model = self.create_model(classes=['led', 'flame'], confidenceThreshold=0.5)
        engine = self.store.engine
        led_detections = [{'category': 'led', 'label': 'led', 'confidence': 0.9,
                            'ledState': 'on', 'bbox': {'x': 1, 'y': 2, 'w': 3, 'h': 4}}]
        engine.detector = lambda camera_arg, prepared: led_detections
        for index in range(2):
            frame = {'timestamp': BASE_TIME + index * 100, 'width': 640, 'height': 480}
            result = engine.process(camera['id'], frame, scope=ADMIN_SCOPE)
            self.assertEqual(result['events'], [])
        confirmed = engine.process(camera['id'],
                                   {'timestamp': BASE_TIME + 200, 'width': 640, 'height': 480},
                                   scope=ADMIN_SCOPE)
        self.assertEqual(len(confirmed['events']), 1)
        self.assertEqual(confirmed['events'][0]['status'], 'detected')
        self.assertEqual(confirmed['events'][0]['ledState'], 'on')
        self.assertEqual(confirmed['events'][0]['source'], 'inference')
        self.assertEqual(confirmed['events'][0]['ruleId'], 'led-state-debounce')
        held = engine.process(camera['id'],
                              {'timestamp': BASE_TIME + 300, 'width': 640, 'height': 480},
                              scope=ADMIN_SCOPE)
        self.assertEqual(held['events'], [])
        sustained = engine.process(camera['id'],
                                   {'timestamp': BASE_TIME + 2400, 'width': 640, 'height': 480},
                                   scope=ADMIN_SCOPE)
        self.assertEqual(len(sustained['events']), 1)
        self.assertEqual(sustained['events'][0]['status'], 'sustained')
        flame_detections = [{'category': 'flame', 'label': 'flame', 'confidence': 0.95,
                             'region': 'fire', 'bbox': {'x': 5, 'y': 6, 'w': 7, 'h': 8}}]
        engine.detector = lambda camera_arg, prepared: flame_detections
        for offset in (0, 400, 900):
            frame = {'timestamp': BASE_TIME + 10000 + offset, 'width': 640, 'height': 480}
            engine.process(camera['id'], frame, scope=ADMIN_SCOPE)
        flame_event = engine.process(camera['id'],
                                     {'timestamp': BASE_TIME + 12000, 'width': 640, 'height': 480},
                                     scope=ADMIN_SCOPE)
        self.assertEqual(len(flame_event['events']), 1)
        self.assertEqual(flame_event['events'][0]['status'], 'confirmed')
        self.assertEqual(flame_event['events'][0]['ruleId'], 'flame-multi-frame')
        engine.detector = lambda camera_arg, prepared: [
            {'category': 'flame', 'label': 'flame', 'confidence': 0.2, 'region': 'fire'},
            {'category': 'flame', 'label': 'flame', 'confidence': 0.95, 'region': 'seedling'}]
        ignored = engine.process(camera['id'],
                                 {'timestamp': BASE_TIME + 20000, 'width': 640, 'height': 480},
                                 scope=ADMIN_SCOPE)
        self.assertEqual(ignored['events'], [])
        self.assertTrue(model['id'])

    def test_engine_without_runtime_produces_no_events(self):
        camera = self.create_camera(name='无运行时摄像头', status='online')
        self.create_model()
        engine = self.store.engine
        engine.detector = None
        frame = {'timestamp': BASE_TIME, 'width': 640, 'height': 480}
        result = engine.process(camera['id'], frame, scope=ADMIN_SCOPE)
        if not vision.VisionEngine.available_runtimes():
            self.assertFalse(result['ready'])
            self.assertIn('未安装推理运行时', result['reason'])
            self.assertEqual(result['events'], [])
            self.assertNotIn('detections', result)
        self.assertEqual(self.client.get('/api/r7/vision/events').get_json()['total'], 0)


if __name__ == '__main__':
    unittest.main()
