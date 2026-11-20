"""Web console regression: auth gates around the API, command delegation, and sensor ingest rules."""
from pathlib import Path
from io import BytesIO
import os
import ssl
import sys
import tempfile
import unittest
from unittest.mock import patch

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'tools'))
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))
import relay
import runtime as console
import server
from ota_proxy import OtaGateway, OtaProxyError, build_multipart

ORIGIN = 'http://localhost'
PASSWORD = 'unit-test-console-pass'


class FakeRuntime:
    def __init__(self, snapshot=None, event=None, error=None):
        self.snapshot_result = snapshot if snapshot is not None else {
            'now': 1, 'devices': [], 'sensors': [], 'sensorLink': False,
            'sensorsConfigured': False, 'events': []}
        self.event = event
        self.error = error
        self.calls = []

    def snapshot(self):
        self.calls.append(('snapshot',))
        return self.snapshot_result

    def command(self, role, action):
        self.calls.append(('command', role, action))
        if self.error is not None:
            raise self.error
        return self.event

    def rules_payload(self):
        return {'rules': [], 'error': None, 'events': []}

    def add_rule(self, item):
        self.calls.append(('add_rule', item))
        return {'id': 'new-rule', **item}

    def update_rule(self, rule_id, enabled):
        self.calls.append(('update_rule', rule_id, enabled))

    def delete_rule(self, rule_id):
        self.calls.append(('delete_rule', rule_id))


class FakeOta:
    def __init__(self):
        self.calls = []

    def publish(self, manifest, image):
        self.calls.append(('publish', manifest.read(), image.read()))
        return {'release_id': 'rel-test', 'stored': True, 'state': 'ready'}

    def activate(self, release_id, payload):
        self.calls.append(('activate', release_id, payload))
        return {'activation_id': payload['activation_id'], 'status': 'activated'}

    def activation(self, activation_id):
        self.calls.append(('activation', activation_id))
        return {'activation_id': activation_id, 'status': 'activated'}

    def active(self, target):
        self.calls.append(('active', target))
        return {'release_id': 'rel-test', 'version': '1.2.3', **target, 'artifact_type': 'application'}

    def reports(self, release_id):
        self.calls.append(('reports', release_id))
        return {'release_id': release_id, 'reports': [{'status': 'applied'}]}


class AuthFlowTest(unittest.TestCase):
    def setUp(self):
        self.rt = FakeRuntime()
        self.client = server.create_app(self.rt, PASSWORD).test_client()

    def post(self, path, body, origin=ORIGIN, csrf=None, form=None):
        headers = {}
        if origin is not None:
            headers['Origin'] = origin
        if csrf is not None:
            headers['X-Console-CSRF'] = csrf
        kwargs = {'headers': headers}
        if form is not None:
            kwargs['data'] = form
        else:
            kwargs['json'] = body
        return self.client.post(path, **kwargs)

    def login(self, origin=ORIGIN, **changes):
        body = {'username': 'admin', 'password': PASSWORD}
        body.update(changes)
        return self.post('/api/login', body, origin=origin)

    def test_anonymous_session_is_public_but_data_is_protected(self):
        self.assertEqual(self.client.get('/api/session').get_json(), {'user': None})
        response = self.client.get('/api/dashboard')
        self.assertEqual(response.status_code, 401)
        self.assertEqual(self.rt.calls, [])

    def test_login_rejects_wrong_credentials_and_malformed_payloads(self):
        self.assertEqual(self.login(password='wrong-password-x').status_code, 401)
        self.assertEqual(self.login(username='root').status_code, 401)
        for body in ({'username': 'admin'}, {'username': '', 'password': PASSWORD},
                     [1, 2], {'username': 'a' * 257, 'password': PASSWORD}):
            with self.subTest(body=body):
                self.assertEqual(self.post('/api/login', body).status_code, 400)

    def test_login_survives_refresh_in_same_session(self):
        first = self.login()
        self.assertEqual(first.status_code, 200)
        csrf = first.get_json()['csrf']
        self.assertEqual(first.get_json(), {'user': 'admin', 'csrf': csrf})
        refreshed = self.client.get('/api/session')
        self.assertEqual(refreshed.get_json(), {'user': 'admin', 'csrf': csrf})
        dashboard = self.client.get('/api/dashboard')
        self.assertEqual(dashboard.status_code, 200)
        self.assertEqual(dashboard.get_json(), self.rt.snapshot_result)

    def test_logout_invalidates_session(self):
        csrf = self.login().get_json()['csrf']
        self.assertEqual(self.post('/api/logout', {}, csrf=csrf).status_code, 200)
        self.assertEqual(self.client.get('/api/session').get_json(), {'user': None})
        response = self.post('/api/devices/lamp1/command', {'action': 'on'}, csrf=csrf)
        self.assertEqual(response.status_code, 401)
        self.assertEqual(self.rt.calls, [])

    def test_posts_require_same_origin_and_json(self):
        self.assertEqual(self.login(origin=None).status_code, 403)
        self.assertEqual(self.login(origin='http://evil.example').status_code, 403)
        self.assertEqual(self.login(origin='http://localhost:80').status_code, 403)
        response = self.client.post('/api/login', data={'username': 'admin', 'password': PASSWORD},
                                    headers={'Origin': ORIGIN})
        self.assertEqual(response.status_code, 403)

    def test_forwarded_https_origin_matches_reverse_proxy(self):
        response = self.client.post(
            '/api/login',
            json={'username': 'admin', 'password': PASSWORD},
            headers={'Origin': 'https://localhost', 'X-Forwarded-Proto': 'https'},
        )
        self.assertEqual(response.status_code, 200)
        response = self.client.post(
            '/api/login',
            json={'username': 'admin', 'password': PASSWORD},
            headers={'Origin': 'https://evil.example', 'X-Forwarded-Proto': 'https'},
        )
        self.assertEqual(response.status_code, 403)

    def test_command_requires_session_then_csrf(self):
        path = '/api/devices/lamp1/command'
        anonymous = self.post(path, {'action': 'on'})
        self.assertEqual(anonymous.status_code, 401)
        csrf = self.login().get_json()['csrf']
        self.assertEqual(self.post(path, {'action': 'on'}, origin=None).status_code, 403)
        self.assertEqual(self.post(path, {'action': 'on'}).status_code, 403)
        self.assertEqual(self.post(path, {'action': 'on'}, csrf='not-the-csrf').status_code, 403)
        self.assertEqual(self.rt.calls, [])
        accepted = self.post(path, {'action': 'on'}, csrf=csrf)
        self.assertEqual(accepted.status_code, 200)
        self.assertEqual(self.rt.calls, [('command', 'lamp1', 'on')])


class CommandDelegationTest(unittest.TestCase):
    event = {'role': 'lamp1', 'action': 'on', 'ok': True, 'at': 123, 'elapsed': 9, 'seq': 7}

    def command(self, error=None, event=None, path='/api/devices/lamp1/command', body=None):
        rt = FakeRuntime(event=self.event if event is None else event, error=error)
        client = server.create_app(rt, PASSWORD).test_client()
        login = client.post('/api/login', json={'username': 'admin', 'password': PASSWORD},
                            headers={'Origin': ORIGIN})
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': login.get_json()['csrf']}
        payload = {'action': 'on'} if body is None else body
        return client.post(path, json=payload, headers=headers), rt

    def test_valid_command_delegated_with_matching_ack(self):
        response, rt = self.command()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), self.event)
        self.assertEqual(rt.calls, [('command', 'lamp1', 'on')])

    def test_unknown_role_or_action_rejected_before_runtime(self):
        cases = [('/api/devices/pump/command', {'action': 'on'}),
                 ('/api/devices/lamp1/command', {'action': 'toggle'}),
                 ('/api/devices/lamp1/command', {'action': None}),
                 ('/api/devices/lamp1/command', 'not-a-dict')]
        for path, body in cases:
            with self.subTest(path=path, body=body):
                response, rt = self.command(path=path, body=body)
                self.assertEqual(response.status_code, 400)
                self.assertEqual(rt.calls, [])

    def test_runtime_failures_surface_as_error_statuses(self):
        cases = [(TimeoutError('未收到匹配的设备回执，请查看实时状态'), 504, '未收到匹配的设备回执，请查看实时状态'),
                 (RuntimeError('设备近期没有上报，请等它上线后再操作'), 409, '设备近期没有上报，请等它上线后再操作'),
                 (ValueError('broken profile'), 409, '设备档案不可用，请检查本机配置'),
                 (OSError('no route'), 409, '设备档案不可用，请检查本机配置'),
                 (KeyError('lamp1'), 409, '设备档案不可用，请检查本机配置')]
        for error, status, message in cases:
            with self.subTest(error=type(error).__name__):
                response, rt = self.command(error=error)
                self.assertEqual(response.status_code, status)
                self.assertEqual(response.get_json(), {'error': message})
                self.assertEqual(rt.calls, [('command', 'lamp1', 'on')])


class LoginThrottleTest(unittest.TestCase):
    def test_eight_failures_lock_out_the_ninth_attempt(self):
        client = server.create_app(FakeRuntime(), PASSWORD).test_client()
        for _ in range(8):
            response = client.post('/api/login', json={'username': 'admin', 'password': 'wrong-password'},
                                   headers={'Origin': ORIGIN})
            self.assertEqual(response.status_code, 401)
        throttled = client.post('/api/login', json={'username': 'admin', 'password': PASSWORD},
                                headers={'Origin': ORIGIN})
        self.assertEqual(throttled.status_code, 429)


class OtaApiTest(unittest.TestCase):
    def setUp(self):
        self.ota = FakeOta()
        self.client = server.create_app(FakeRuntime(), PASSWORD, self.ota).test_client()
        login = self.client.post('/api/login', json={'username': 'admin', 'password': PASSWORD},
                                 headers={'Origin': ORIGIN})
        self.headers = {'Origin': ORIGIN, 'X-Console-CSRF': login.get_json()['csrf']}

    def test_upload_is_authenticated_and_forwarded_as_two_files(self):
        def body():
            return {
                'manifest': (BytesIO(b'{"schema_version":1}'), 'release.json'),
                'image': (BytesIO(b'firmware-image'), 'app.bin'),
            }
        anonymous_client = server.create_app(FakeRuntime(), PASSWORD).test_client()
        anonymous = anonymous_client.post('/api/ota/releases', data=body(), content_type='multipart/form-data',
                                          headers={'Origin': ORIGIN})
        self.assertEqual(anonymous.status_code, 401)
        response = self.client.post('/api/ota/releases', data=body(), content_type='multipart/form-data',
                                    headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.ota.calls[0], ('publish', b'{"schema_version":1}', b'firmware-image'))

    def test_upload_rejects_missing_fields_bad_origin_and_bad_csrf(self):
        def missing():
            return {'manifest': (BytesIO(b'{}'), 'release.json')}
        def body():
            return {
                'manifest': (BytesIO(b'{}'), 'release.json'),
                'image': (BytesIO(b'image'), 'app.bin'),
            }
        self.assertEqual(self.client.post('/api/ota/releases', data=missing(), content_type='multipart/form-data',
                                          headers=self.headers).status_code, 400)
        wrong_origin = dict(self.headers, Origin='http://evil.example')
        self.assertEqual(self.client.post('/api/ota/releases', data=body(), content_type='multipart/form-data',
                                          headers=wrong_origin).status_code, 403)
        wrong_csrf = dict(self.headers, **{'X-Console-CSRF': 'wrong'})
        self.assertEqual(self.client.post('/api/ota/releases', data=body(), content_type='multipart/form-data',
                                          headers=wrong_csrf).status_code, 403)

    def test_activation_and_status_routes_forward_without_upstream_secrets(self):
        payload = {'activation_id': '123e4567-e89b-42d3-a456-426614174000'}
        response = self.client.post('/api/ota/releases/rel-test/activate', json=payload, headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.client.get('/api/ota/activations/123e4567-e89b-42d3-a456-426614174000').status_code, 200)
        query = '/api/ota/active?chip=esp32c3&board_id=revc-v1&partition_layout=legacy-c3-4m-v1'
        self.assertEqual(self.client.get(query).status_code, 200)
        self.assertEqual(self.client.get('/api/ota/releases/rel-test/reports').status_code, 200)
        self.assertEqual([call[0] for call in self.ota.calls], ['activate', 'activation', 'active', 'reports'])

    def test_upstream_failures_are_structured(self):
        self.ota.publish = lambda *_: (_ for _ in ()).throw(OtaProxyError(409, 'RELEASE_CONFLICT', 'release exists'))
        body = {
            'manifest': (BytesIO(b'{}'), 'release.json'),
            'image': (BytesIO(b'image'), 'app.bin'),
        }
        response = self.client.post('/api/ota/releases', data=body, content_type='multipart/form-data',
                                    headers=self.headers)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.get_json(), {'error': 'release exists', 'code': 'RELEASE_CONFLICT'})


class OtaMultipartTest(unittest.TestCase):
    def test_console_env_file_is_loaded_without_overriding_explicit_values(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'console.env'
            path.write_text(
                'OTA_BASE_URL=https://192.0.2.1:8433\n'
                'CONSOLE_PORT=6000\n'
                'INVALID LINE\n',
                encoding='utf-8',
            )
            with patch.dict(os.environ, {'CONSOLE_PORT': '5173'}, clear=False):
                server.load_console_env(path)
                self.assertEqual(os.environ.get('OTA_BASE_URL'), 'https://192.0.2.1:8433')
                self.assertEqual(os.environ.get('CONSOLE_PORT'), '5173')

    def test_manifest_part_has_no_content_type_and_file_is_named_app_bin(self):
        boundary, body = build_multipart('{}', b'image', boundary='test-boundary')
        self.assertIn(b'name="manifest"\r\n\r\n{}', body)
        self.assertIn(b'name="file"; filename="app.bin"', body)
        self.assertNotIn(b'name="manifest"; filename=', body)
        self.assertTrue(body.endswith(b'--test-boundary--\r\n'))

    def test_gateway_rejects_non_origin_and_remote_plain_http(self):
        with self.assertRaises(ValueError):
            OtaGateway('https://example.com/path', 'unused')
        with self.assertRaises(ValueError):
            OtaGateway('http://example.com', 'unused')

    def test_https_context_keeps_trust_checks_but_allows_non_strict_ca_profiles(self):
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.verify_flags |= ssl.VERIFY_X509_STRICT
        with patch('ota_proxy.ssl.create_default_context', return_value=context):
            gateway = OtaGateway('https://example.com', 'unused')
        self.assertIs(gateway.ssl_context, context)
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(context.check_hostname)
        self.assertEqual(context.verify_flags & ssl.VERIFY_X509_STRICT, 0)

    def test_service_token_file_allows_trailing_newline_but_rejects_internal_whitespace(self):
        with tempfile.TemporaryDirectory() as directory:
            token_file = Path(directory) / 'service.token'
            token_file.write_text('service-token-value\n', encoding='utf-8')
            gateway = OtaGateway('https://example.com', token_file)
            self.assertEqual(gateway.token, 'service-token-value')
            token_file.write_text('service token value\n', encoding='utf-8')
            with self.assertRaises(OtaProxyError):
                _ = gateway.token

    def test_active_target_does_not_require_release_id(self):
        gateway = OtaGateway('https://example.com', 'unused')
        captured = {}
        gateway.request = lambda method, path, query=None: captured.update(method=method, path=path, query=query)
        gateway.active({
            'chip': 'esp32c3',
            'board_id': 'revc-v1',
            'partition_layout': 'legacy-c3-4m-v1',
        })
        self.assertEqual(captured['path'], '/internal/v1/ota/active')
        self.assertEqual(captured['query']['artifact_type'], 'application')


class SensorIngestTest(unittest.TestCase):
    SOURCE = 'fixture-source'

    def setUp(self):
        self.rt = console.ConsoleRuntime({}, sensor_config={
            'topic': 'fixture/telemetry', 'source': self.SOURCE, 'username': 'fixture-user',
            'password_file': 'fixture-password.txt', 'ca_file': 'fixture-ca.pem',
            'host': 'fixture.invalid', 'port': 8883})

    def item(self, source=SOURCE, port=1, baud=9600, address=5, values=None, quality=None, **extra):
        body = {'source_id': source, 'replayed': False, 'schema_version': 1,
                'bus': {'port': port, 'baudrate': baud, 'address': address},
                'values': {'temperature': 25.5, 'humidity': 60} if values is None else values,
                'quality': {'temperature': 'good', 'humidity': 'good'} if quality is None else quality}
        body.update(extra)
        body.setdefault('device_id', f'{source}/modbus/{port}/{baud}/{address}')
        return body

    def receive(self, item, arrival=1000):
        self.rt.receive_sensor(item, self.SOURCE, arrival)

    def test_wrong_source_replay_or_schema_dropped(self):
        missing_replay = self.item()
        del missing_replay['replayed']
        variants = [('foreign source', self.item(source='other-source')),
                    ('foreign source_id', self.item(source_id='other-id')),
                    ('replayed', self.item(replayed=True)),
                    ('replayed null', self.item(replayed=None)),
                    ('replayed missing', missing_replay),
                    ('old schema', self.item(schema_version=2)),
                    ('future schema', self.item(schema_version=0)),
                    ('device_id mismatch', self.item(device_id=f'{self.SOURCE}/modbus/9/9600/5'))]
        for name, variant in variants:
            with self.subTest(variant=name):
                self.receive(variant)
                self.assertEqual(self.rt.sensors, {})

    def test_malformed_envelopes_dropped(self):
        bool_port = self.item()
        bool_port['bus'] = {'port': True, 'baudrate': 9600, 'address': 5}
        bool_port['device_id'] = f'{self.SOURCE}/modbus/True/9600/5'
        variants = [('port out of range', self.item(port=4)),
                    ('port zero', self.item(port=0)),
                    ('address zero', self.item(address=0)),
                    ('address too high', self.item(address=248)),
                    ('baud zero', self.item(baud=0)),
                    ('bool port', bool_port),
                    ('non-dict bus', self.item(bus='oops')),
                    ('non-dict values', self.item(values='oops')),
                    ('non-dict quality', self.item(quality='oops')),
                    ('no known fields', self.item(values={'ph': 7}))]
        for name, variant in variants:
            with self.subTest(variant=name):
                self.receive(variant)
                self.assertEqual(self.rt.sensors, {})

    def test_bad_quality_and_unusable_values_are_nulled(self):
        item = self.item(values={'temperature': float('inf'), 'humidity': 55, 'co2': 'x',
                                 'illuminance': 1e12, 'soil_temperature': float('nan'),
                                 'soil_moisture': -5.5, 'ph': 7},
                         quality={'temperature': 'good', 'humidity': 'good', 'co2': 'good',
                                  'illuminance': 'good', 'soil_temperature': 'good',
                                  'soil_moisture': 'uncalibrated'})
        self.receive(item)
        self.assertEqual(self.rt.sensors['1-9600-5']['readings'],
                         {'temperature': None, 'humidity': 55, 'co2': None, 'illuminance': None,
                          'soil_temperature': None, 'soil_moisture': None})

    def test_two_endpoints_are_isolated(self):
        self.receive(self.item(port=1, address=5, values={'temperature': 20}), 1000)
        self.receive(self.item(port=1, address=5, values={'temperature': 21}), 2000)
        self.receive(self.item(port=2, address=5, values={'temperature': 30}), 1500)
        self.receive(self.item(port=3, address=7, values={'humidity': 70}), 1600)
        sensors = {s['id']: s for s in self.rt.snapshot()['sensors']}
        self.assertEqual(set(sensors), {'1-9600-5', '2-9600-5', '3-9600-7'})
        self.assertEqual(sensors['1-9600-5']['count'], 2)
        self.assertEqual(sensors['1-9600-5']['readings'], {'temperature': 21})
        self.assertEqual(sensors['2-9600-5']['readings'], {'temperature': 30})
        self.assertEqual(sensors['3-9600-7']['readings'], {'humidity': 70})
        self.assertEqual([sensors[key]['connector'] for key in ('1-9600-5', '2-9600-5', '3-9600-7')],
                         ['J7', 'J9', 'J11'])

    def test_series_coalesce_within_bucket_and_drop_outside_history(self):
        start = (console.now_ms() // 4000 + 1) * 4000
        stale = start - 610000
        self.receive(self.item(values={'temperature': 19}), stale)
        self.receive(self.item(values={'temperature': 20}), start + 100)
        self.receive(self.item(values={'temperature': 21}), start + 200)
        self.receive(self.item(values={'temperature': 22}), start + 4100)
        series = self.rt.snapshot()['sensors'][0]['series']
        self.assertEqual(series['temperature'], [[start + 200, 21], [start + 4100, 22]])

    def test_endpoint_capacity_is_capped_at_32(self):
        spots = [(port, address) for address in range(1, 15) for port in (1, 2, 3)]
        for port, address in spots[:32]:
            self.receive(self.item(port=port, address=address), 1000)
        extra_port, extra_address = spots[32]
        self.receive(self.item(port=extra_port, address=extra_address), 2000)
        self.assertEqual(len(self.rt.sensors), 32)

    def test_device_freshness_and_configured_flags(self):
        rt = console.ConsoleRuntime({'fan': ({'channel': 'fixture/fan'}, 'fixture-password')})
        with rt.lock:
            rt.devices['fan'].update(connected=True, state='on', seen=console.now_ms())
            rt.devices['lamp2'].update(connected=True, state='off', seen=console.now_ms() - 16000)
        devices = {d['role']: d for d in rt.snapshot()['devices']}
        self.assertTrue(devices['fan']['fresh'])
        self.assertTrue(devices['fan']['configured'])
        self.assertFalse(devices['lamp2']['fresh'])
        self.assertFalse(devices['lamp1']['fresh'])
        self.assertFalse(devices['lamp1']['configured'])
        self.assertFalse(rt.snapshot()['sensorsConfigured'])

    def test_sensor_freshness_requires_live_link(self):
        arrival = console.now_ms()
        self.receive(self.item(values={'temperature': 20}), arrival)
        self.assertFalse(self.rt.snapshot()['sensors'][0]['fresh'])
        self.rt.sensor_link = True
        snapshot = self.rt.snapshot()
        self.assertTrue(snapshot['sensors'][0]['fresh'])
        self.assertTrue(snapshot['sensorsConfigured'])


class RuntimeCommandTest(unittest.TestCase):
    def setUp(self):
        self.profile = {'protocol': relay.SINGLE, 'role': 'fan', 'channel': 'fixture/fan',
                        'device_id': 'fixture-fan', 'client_id': 'fixture-client-fan',
                        'board_mac': '02-00-00-00-00-01', 'username': 'fixture-user',
                        'host': '127.0.0.1', 'port': 1883}
        self.password = 'fixture-password'
        self.rt = console.ConsoleRuntime({'fan': (self.profile, self.password)})
        operate_patch = patch.object(console.relay, 'operate')
        self.operate = operate_patch.start()
        self.addCleanup(operate_patch.stop)
        enrollments = patch.object(console, 'read_profiles',
                                   return_value={'fan': (self.profile, self.password)})
        enrollments.start()
        self.addCleanup(enrollments.stop)

    def fresh(self, age=0):
        with self.rt.lock:
            self.rt.devices['fan'].update(connected=True, state='off', seen=console.now_ms() - age)

    def test_unconfigured_role_rejected_without_sending(self):
        with self.assertRaises(ValueError):
            self.rt.command('lamp1', 'on')
        self.operate.assert_not_called()

    def test_offline_or_stale_device_never_sends(self):
        with self.subTest(state='offline'):
            with self.assertRaisesRegex(RuntimeError, '设备近期没有上报'):
                self.rt.command('fan', 'on')
        with self.subTest(state='stale'):
            self.fresh(age=16000)
            with self.assertRaisesRegex(RuntimeError, '设备近期没有上报'):
                self.rt.command('fan', 'on')
        self.operate.assert_not_called()

    def test_busy_role_lock_rejects_without_sending(self):
        self.fresh()
        self.rt.command_locks['fan'].acquire()
        try:
            with self.assertRaisesRegex(RuntimeError, '上一条指令'):
                self.rt.command('fan', 'off')
        finally:
            self.rt.command_locks['fan'].release()
        self.operate.assert_not_called()

    def test_reenrolled_or_shared_route_never_sends(self):
        self.fresh()
        changed = patch.object(console, 'read_profiles',
                               return_value={'fan': ({**self.profile, 'channel': 'fixture/other'}, self.password)})
        with changed, self.assertRaisesRegex(RuntimeError, '设备绑定已更换'):
            self.rt.command('fan', 'on')
        shared = patch.object(console, 'read_profiles',
                              side_effect=relay.SharedControlRouteError('fixture shared route'))
        with shared, self.assertRaises(RuntimeError):
            self.rt.command('fan', 'on')
        self.operate.assert_not_called()

    def test_acknowledged_command_records_success_event(self):
        self.fresh()
        self.operate.return_value = {'state': 'on', 'seq': 9}
        event = self.rt.command('fan', 'on')
        self.operate.assert_called_once_with(self.profile, self.password, 'on')
        self.assertEqual((event['role'], event['action'], event['ok'], event['seq']), ('fan', 'on', True, 9))
        self.assertIsInstance(event['elapsed'], int)
        self.assertIs(self.rt.events[0], event)
        self.operate.return_value = {'state': 'off', 'seq': 10}
        second = self.rt.command('fan', 'off')
        self.assertEqual((second['seq'], second['ok']), (10, True))

    def test_unacknowledged_command_times_out_and_logs_failure(self):
        self.fresh()
        self.operate.side_effect = OSError('fixture broker unreachable')
        with self.assertRaisesRegex(TimeoutError, '未收到匹配的设备回执'):
            self.rt.command('fan', 'on')
        failure = self.rt.events[0]
        self.assertEqual((failure['role'], failure['action'], failure['ok']), ('fan', 'on', False))
        self.operate.side_effect = None
        self.operate.return_value = {'state': 'off', 'seq': 11}
        self.assertTrue(self.rt.command('fan', 'off')['ok'])


class RuntimeTimingContractTest(unittest.TestCase):
    """The dashboard's cadence lines need intervalCount/p95GapMs and relay session facts."""

    SOURCE = 'fixture-source'

    def setUp(self):
        self.rt = console.ConsoleRuntime({'fan': ({'channel': 'fixture/fan'}, 'fixture-password')})

    def item(self, port=1, address=5, values=None):
        return {'source_id': self.SOURCE, 'replayed': False, 'schema_version': 1,
                'bus': {'port': port, 'baudrate': 9600, 'address': address},
                'values': {'temperature': 25.5} if values is None else values,
                'quality': {k: 'good' for k in (values or {'temperature': 1})},
                'device_id': f'{self.SOURCE}/modbus/{port}/9600/{address}'}

    def test_relay_timing_tracks_pace_sessions_and_backsteps(self):
        reports = [
            ({'state': 'off', 'session': 'a'*16, 'uptime_ms': 1000}, 10_000),
            ({'state': 'off', 'session': 'a'*16, 'uptime_ms': 2000}, 11_000),
            ({'state': 'off', 'session': 'a'*16, 'uptime_ms': 1500}, 21_000),  # board clock steps back
            ({'state': 'off', 'session': 'b'*16, 'uptime_ms': 2500}, 22_000),  # MQTT session rebuilt
        ]
        for report, arrival in reports:
            self.rt.note_relay('fan', report, arrival)
        device = {d['role']: d for d in self.rt.snapshot()['devices']}['fan']
        self.assertEqual(device['count'], 4)
        self.assertEqual(device['timing'],
                         {'intervalCount': 3, 'p95GapMs': 10_000, 'sessionChanges': 1, 'uptimeBacksteps': 1})

    def test_relay_timing_degrades_without_reports(self):
        device = {d['role']: d for d in self.rt.snapshot()['devices']}['fan']
        self.assertEqual(device['timing'],
                         {'intervalCount': 0, 'sessionChanges': 0, 'uptimeBacksteps': 0})

    def test_relay_without_session_or_uptime_stays_factual(self):
        for arrival in (10_000, 11_000):
            self.rt.note_relay('fan', {'state': 'off'}, arrival)
        timing = {d['role']: d for d in self.rt.snapshot()['devices']}['fan']['timing']
        self.assertEqual((timing['intervalCount'], timing['p95GapMs']), (1, 1_000))
        self.assertEqual((timing['sessionChanges'], timing['uptimeBacksteps']), (0, 0))

    def test_sensor_timing_tracks_arrival_intervals(self):
        for arrival in (1_000, 3_200, 4_100):
            self.rt.receive_sensor(self.item(), self.SOURCE, arrival)
        timing = self.rt.snapshot()['sensors'][0]['timing']
        self.assertEqual(timing, {'intervalCount': 2, 'p95GapMs': 2_200})

    def test_sensor_timing_absent_until_second_sample(self):
        self.rt.receive_sensor(self.item(), self.SOURCE, 1_000)
        self.assertEqual(self.rt.snapshot()['sensors'][0]['timing'], {'intervalCount': 0})


class RuleChainViewTest(unittest.TestCase):
    def test_rule_chain_source_is_wired_into_dashboard(self):
        component = (PROJECT / 'apps/monitor-web/src/views/RuleChain.vue').read_text(encoding='utf-8')
        dashboard = (PROJECT / 'apps/monitor-web/src/views/Dashboard.vue').read_text(encoding='utf-8')
        self.assertIn("await api('rules'", component)
        self.assertIn("await api(`rules/${rule.id}`", component)
        self.assertIn("id: 'rules', name: '规则链'", dashboard)
        self.assertIn('<RuleChain v-if="current === \'rules\'"', dashboard)


class RuleApiTest(unittest.TestCase):
    def setUp(self):
        self.rt = FakeRuntime()
        self.client = server.create_app(self.rt, PASSWORD).test_client()
        login = self.client.post('/api/login', json={'username': 'admin', 'password': PASSWORD},
                                 headers={'Origin': ORIGIN})
        self.headers = {'Origin': ORIGIN, 'X-Console-CSRF': login.get_json()['csrf']}

    def test_rule_crud_requires_auth_and_csrf(self):
        anonymous = server.create_app(self.rt, PASSWORD).test_client()
        self.assertEqual(anonymous.get('/api/rules').status_code, 401)
        self.assertEqual(self.client.post('/api/rules', json={}, headers={'Origin': ORIGIN}).status_code, 403)
        payload = {'sensor': 'temperature', 'operator': '>', 'threshold': 25, 'target': 'fan',
                   'action': 'off', 'enabled': True}
        response = self.client.post('/api/rules', json=payload, headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.rt.calls, [('add_rule', payload)])

    def test_rule_toggle_and_delete_delegate_to_runtime(self):
        self.assertEqual(self.client.patch('/api/rules/rule-1', json={'enabled': False},
                                           headers={'Origin': ORIGIN}).status_code, 403)
        self.assertEqual(self.client.delete('/api/rules/rule-1', json={},
                                            headers={'Origin': ORIGIN}).status_code, 403)
        self.assertEqual(self.rt.calls, [])
        self.client.patch('/api/rules/rule-1', json={'enabled': False}, headers=self.headers)
        self.assertEqual(self.rt.calls, [('update_rule', 'rule-1', False)])
        self.client.delete('/api/rules/rule-1', json={}, headers=self.headers)
        self.assertEqual(self.rt.calls, [('update_rule', 'rule-1', False), ('delete_rule', 'rule-1')])


class AutomationExecutionTest(unittest.TestCase):
    def setUp(self):
        profile = {'protocol': relay.SINGLE, 'role': 'fan', 'channel': 'fixture/fan',
                   'device_id': 'fixture-fan', 'client_id': 'fixture-client-fan',
                   'board_mac': '02-00-00-00-00-01', 'username': 'fixture-user',
                   'host': '127.0.0.1', 'port': 1883}
        self.rt = console.ConsoleRuntime({'fan': (profile, 'fixture-password')})
        self.rt.rule_file = Path(PROJECT / '.dev/monitor-web/test-rules.json')
        self.rt.rule_file.unlink(missing_ok=True)
        self.rt.save_rules()
        self.rt.rules = [console.ConsoleRuntime.clean_rule({
            'id': 'hot', 'sensor': 'temperature', 'operator': '>=', 'threshold': 30,
            'target': 'fan', 'action': 'off', 'enabled': True})]
        operate_patch = patch.object(console.relay, 'operate')
        self.operate = operate_patch.start()
        self.addCleanup(operate_patch.stop)
        profiles_patch = patch.object(console, 'read_profiles', return_value={'fan': (profile, 'fixture-password')})
        profiles_patch.start()
        self.addCleanup(profiles_patch.stop)

    def receive(self, temperature):
        self.rt.receive_sensor({
            'source_id': 'fixture-source', 'replayed': False, 'schema_version': 1,
            'bus': {'port': 1, 'baudrate': 9600, 'address': 5},
            'values': {'temperature': temperature}, 'quality': {'temperature': 'good'},
            'device_id': 'fixture-source/modbus/1/9600/5'}, 'fixture-source', console.now_ms())

    def test_matching_sample_triggers_device_command(self):
        self.rt.devices['fan'].update(connected=True, state='off', seen=console.now_ms())
        self.operate.return_value = {'state': 'off', 'seq': 3, 'session': 'a'*16}
        self.receive(30.5)
        self.operate.assert_called_once()
        self.assertEqual(self.rt.rule_events[0]['target'], 'fan')
        self.assertTrue(self.rt.rule_events[0]['ok'])

    def test_non_matching_sample_does_not_trigger(self):
        self.receive(29.5)
        self.operate.assert_not_called()
        self.assertEqual(list(self.rt.rule_events), [])

    def test_failed_ack_is_recorded_without_silently_succeeding(self):
        self.rt.devices['fan'].update(connected=True, state='off', seen=console.now_ms())
        self.operate.side_effect = OSError('fixture failure')
        self.receive(31)
        self.assertFalse(self.rt.rule_events[0]['ok'])


if __name__ == '__main__':
    unittest.main()
