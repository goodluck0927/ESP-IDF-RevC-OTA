"""第五轮：请求可靠性与安全边界。

覆盖：唯一请求 ID 的幂等回放、各写接口的频率限制、超时阶段码区分、敏感信息脱敏。
响应体契约保持与旧版一致，回放状态通过响应头 ``X-Console-Replayed`` 暴露。
"""
from pathlib import Path
from io import BytesIO
import sys
import tempfile
import unittest
from unittest.mock import patch

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'tools'))
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))
sys.path.insert(0, str(PROJECT / 'tests'))
import relay
import runtime as console
import server
import platform_store
from legacy_admin import login_admin

ORIGIN = 'http://localhost'
PASSWORD = 'unit-test-console-pass'


class FakeRuntime:
    """记录调用次数，并可注入一次性失败。"""

    def __init__(self, event=None, error=None):
        self.event = event or {'role': 'lamp1', 'action': 'on', 'ok': True, 'at': 1, 'elapsed': 7, 'seq': 3}
        self.error = error
        self.calls = []
        self.profiles = {'lamp1'}

    def snapshot(self):
        self.calls.append(('snapshot',))
        return {'now': 1, 'devices': [], 'sensors': [], 'sensorLink': False,
                'sensorsConfigured': False, 'events': []}

    def command(self, role, action):
        self.calls.append(('command', role, action))
        if self.error is not None:
            raise self.error
        return self.event

    def rules_payload(self):
        return {'rules': [], 'error': None, 'events': []}

    def add_rule(self, item, owner_user_id=''):
        self.calls.append(('add_rule', item, owner_user_id))
        return {'id': 'new-rule', **item}

    def update_rule(self, rule_id, enabled):
        self.calls.append(('update_rule', rule_id, enabled))

    def delete_rule(self, rule_id):
        self.calls.append(('delete_rule', rule_id))

    def devices_payload(self):
        return {'devices': [], 'error': None}

    def add_device(self, item):
        self.calls.append(('add_device', item))
        return {'devices': [{'role': 'pump1', 'name': '水泵'}], 'error': None}

    def delete_device(self, role):
        self.calls.append(('delete_device', role))
        return {'devices': [], 'error': None}


class FakeOta:
    def __init__(self):
        self.calls = []

    def publish(self, manifest, image):
        self.calls.append(('publish', manifest.read(), image.read()))
        return {'release_id': 'rel-test', 'stored': True, 'state': 'ready'}

    def activate(self, release_id, payload):
        self.calls.append(('activate', release_id, payload))
        return {'activation_id': payload['activation_id'], 'status': 'activated'}


class ConsoleTestCase(unittest.TestCase):
    """提供登录后的客户端与临时平台存储，避免污染本机真实数据。"""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.rt = FakeRuntime()
        self.platform = platform_store.PlatformStore(Path(self.directory.name))
        self.platform.enable_admin_two_factor(recovery_codes=['legacy-reliability-recovery-code'])
        self.client = server.create_app(self.rt, PASSWORD, platform=self.platform).test_client()
        login = login_admin(self.client, PASSWORD, self.platform)
        self.csrf = login.get_json()['csrf']

    def headers(self, request_id=None, csrf=None):
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': self.csrf if csrf is None else csrf}
        if request_id is not None:
            headers['X-Console-Request-ID'] = request_id
        return headers

    def command(self, request_id=None, action='on'):
        return self.client.post('/api/devices/lamp1/command', json={'action': action},
                                headers=self.headers(request_id))

    def login_client(self, runtime=None):
        client = server.create_app(runtime or self.rt, PASSWORD, platform=self.platform).test_client()
        login = login_admin(client, PASSWORD, self.platform)
        csrf = login.get_json()['csrf']
        return client, {'Origin': ORIGIN, 'X-Console-CSRF': csrf}


class IdempotentCommandTest(ConsoleTestCase):
    """同一请求 ID 重复提交时不得重复下发设备指令。"""

    def test_repeated_request_id_replays_without_repeating_the_command(self):
        request_id = 'req_replay_0001'
        first = self.command(request_id)
        self.assertEqual(first.status_code, 200)
        self.assertEqual(first.get_json(), self.rt.event)
        self.assertEqual(first.headers.get('X-Console-Replayed'), 'false')
        self.assertEqual(first.headers.get('X-Console-Request-ID'), request_id)
        self.assertEqual(self.rt.calls, [('command', 'lamp1', 'on')])

        second = self.command(request_id)
        self.assertEqual(second.status_code, 200)
        self.assertEqual(second.get_json(), self.rt.event)
        self.assertEqual(second.headers.get('X-Console-Replayed'), 'true')
        self.assertEqual(second.headers.get('X-Console-Request-ID'), request_id)
        self.assertEqual(self.rt.calls, [('command', 'lamp1', 'on')], '重放不得再次下发指令')

    def test_distinct_request_ids_execute_each_time(self):
        self.assertEqual(self.command('req_first_00001').status_code, 200)
        self.assertEqual(self.command('req_second_0001').status_code, 200)
        self.assertEqual(self.rt.calls, [('command', 'lamp1', 'on'), ('command', 'lamp1', 'on')])

    def test_invalid_request_ids_are_never_replayed(self):
        for request_id in ('short', 'has space', 'bad!chars', ''):
            with self.subTest(request_id=request_id):
                response = self.command(request_id)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.headers.get('X-Console-Replayed'), 'false')
        self.assertEqual(len(self.rt.calls), 4, '非法请求 ID 必须各自真实执行')

    def test_replayed_response_body_matches_the_first_response(self):
        request_id = 'req_body_match_1'
        first = self.command(request_id)
        second = self.command(request_id)
        self.assertEqual(second.get_json(), first.get_json())

    def test_failed_command_is_not_cached_for_replay(self):
        failing = FakeRuntime(error=TimeoutError('设备已接收但未回报执行结果'))
        client, headers = self.login_client(failing)
        headers['X-Console-Request-ID'] = 'req_failed_0001'
        first = client.post('/api/devices/lamp1/command', json={'action': 'on'}, headers=headers)
        self.assertEqual(first.status_code, 504)
        second = client.post('/api/devices/lamp1/command', json={'action': 'on'}, headers=headers)
        self.assertEqual(second.status_code, 504)
        self.assertEqual(second.headers.get('X-Console-Replayed'), 'false')
        self.assertEqual(len(failing.calls), 2, '失败的调用不应被缓存为成功结果')

    def test_rule_creation_is_idempotent_for_the_same_request_id(self):
        request_id = 'req_rule_000001'
        first = self.client.post('/api/rules', json={'name': '夜间补光'},
                                 headers=self.headers(request_id))
        second = self.client.post('/api/rules', json={'name': '夜间补光'},
                                  headers=self.headers(request_id))
        self.assertEqual(first.status_code, 200)
        self.assertEqual(second.status_code, 200)
        self.assertEqual(first.get_json(), second.get_json())
        self.assertEqual(second.headers.get('X-Console-Replayed'), 'true')
        self.assertEqual(len([call for call in self.rt.calls if call[0] == 'add_rule']), 1)


class RateLimitTest(ConsoleTestCase):
    """各写接口按预算限流，超出返回 429 与明确错误码。"""

    def test_device_command_budget_is_enforced(self):
        limit = server.RATE_LIMITS['device_command'][0]
        for index in range(limit):
            response = self.command('req_limit_%04d' % index)
            self.assertEqual(response.status_code, 200)
        throttled = self.command('req_limit_over')
        self.assertEqual(throttled.status_code, 429)
        self.assertEqual(throttled.get_json()['code'], 'RATE_LIMITED')
        self.assertEqual(len(self.rt.calls), limit, '被限流的请求不得下发指令')

    def test_replayed_request_does_not_consume_extra_budget(self):
        limit = server.RATE_LIMITS['device_command'][0]
        request_id = 'req_budget_same'
        for _ in range(limit + 2):
            response = self.command(request_id)
            self.assertEqual(response.status_code, 200)
        self.assertEqual(len(self.rt.calls), 1)

    def test_write_endpoints_each_enforce_their_budget(self):
        cases = [
            ('rules', '/api/rules', {'name': 'rule'}, server.RATE_LIMITS['rules'][0]),
            ('scenes', '/api/scenes', {'name': 'scene'}, server.RATE_LIMITS['scenes'][0]),
            ('webhooks', '/api/webhooks', {'url': 'http://127.0.0.1/hook'}, server.RATE_LIMITS['webhooks'][0]),
            ('settings', '/api/settings', {'repeatMinutes': 30}, server.RATE_LIMITS['settings'][0]),
        ]
        for name, path, body, limit in cases:
            with self.subTest(endpoint=name):
                client, headers = self.login_client()
                for _ in range(limit):
                    response = client.post(path, json=body, headers=headers)
                    self.assertNotEqual(response.status_code, 429)
                throttled = client.post(path, json=body, headers=headers)
                self.assertEqual(throttled.status_code, 429)
                self.assertEqual(throttled.get_json()['code'], 'RATE_LIMITED')

    def test_ota_upload_budget_is_enforced(self):
        ota = FakeOta()
        ota_client = server.create_app(self.rt, PASSWORD, ota, platform=self.platform).test_client()
        login = login_admin(ota_client, PASSWORD, self.platform)
        ota_headers = {'Origin': ORIGIN, 'X-Console-CSRF': login.get_json()['csrf']}
        limit = server.RATE_LIMITS['ota'][0]

        def upload():
            return {'manifest': (BytesIO(b'{}'), 'release.json'),
                    'image': (BytesIO(b'image'), 'app.bin')}

        for _ in range(limit):
            response = ota_client.post('/api/ota/releases', data=upload(),
                                       content_type='multipart/form-data', headers=ota_headers)
            self.assertEqual(response.status_code, 200)
        throttled = ota_client.post('/api/ota/releases', data=upload(),
                                    content_type='multipart/form-data', headers=ota_headers)
        self.assertEqual(throttled.status_code, 429)
        self.assertEqual(throttled.get_json()['code'], 'RATE_LIMITED')

    def test_rate_limited_response_keeps_the_body_contract(self):
        limit = server.RATE_LIMITS['device_command'][0]
        for index in range(limit):
            self.command('req_contract_%04d' % index)
        throttled = self.command('req_contract_over')
        payload = throttled.get_json()
        self.assertEqual(sorted(payload), ['code', 'error'])
        self.assertEqual(payload['code'], 'RATE_LIMITED')
        self.assertTrue(payload['error'])


class CommandFailureCodeTest(ConsoleTestCase):
    """超时文案必须区分“未送达”“未回报”和档案不可用。"""

    def test_timeout_stage_code_is_forwarded_from_the_runtime(self):
        cases = [
            (console.CommandTimeout('设备已接收但未回报执行结果，请查看操作记录，不要重复提交', 'DEVICE_ACK_TIMEOUT'), 504),
            (console.CommandTimeout('MQTT 未送达设备，请检查网关与设备连接后再操作', 'MQTT_DELIVERY_TIMEOUT'), 504),
        ]
        for error, status in cases:
            with self.subTest(code=error.code):
                client, headers = self.login_client(FakeRuntime(error=error))
                response = client.post('/api/devices/lamp1/command', json={'action': 'on'}, headers=headers)
                self.assertEqual(response.status_code, status)
                self.assertEqual(response.get_json()['code'], error.code)
                self.assertEqual(response.get_json()['error'], str(error))

    def test_plain_timeout_defaults_to_device_ack_timeout(self):
        client, headers = self.login_client(FakeRuntime(error=TimeoutError('未收到匹配的设备回执，请查看实时状态')))
        response = client.post('/api/devices/lamp1/command', json={'action': 'on'}, headers=headers)
        self.assertEqual(response.status_code, 504)
        self.assertEqual(response.get_json()['code'], 'DEVICE_ACK_TIMEOUT')

    def test_conflict_and_profile_failures_use_their_own_codes(self):
        cases = [(RuntimeError('这台设备正在等待上一条指令的回执'), 409, 'DEVICE_CONFLICT'),
                 (ValueError('broken profile'), 409, 'DEVICE_PROFILE_UNAVAILABLE')]
        for error, status, code in cases:
            with self.subTest(code=code):
                client, headers = self.login_client(FakeRuntime(error=error))
                response = client.post('/api/devices/lamp1/command', json={'action': 'on'}, headers=headers)
                self.assertEqual(response.status_code, status)
                self.assertEqual(response.get_json()['code'], code)


class SensitiveTextTest(unittest.TestCase):
    """日志与诊断输出中的凭据必须脱敏。"""

    def test_credentials_are_redacted(self):
        text = server.sensitive_text('password=hunter2 token: abc123 secret=xyz api_key=k-1')
        self.assertNotIn('hunter2', text)
        self.assertNotIn('abc123', text)
        self.assertNotIn('xyz', text)
        self.assertNotIn('k-1', text)
        self.assertEqual(text.count('[REDACTED]'), 4)

    def test_normal_text_is_untouched(self):
        text = server.sensitive_text('设备 lamp1 已连接，温度 25.5')
        self.assertEqual(text, '设备 lamp1 已连接，温度 25.5')

    def test_mqtt_password_is_redacted(self):
        text = server.sensitive_text('mqtt_password: s3cr3t')
        self.assertNotIn('s3cr3t', text)

    def test_bearer_scheme_token_is_redacted(self):
        # 只遮住 "Bearer" 会把真正的 Token 留在日志里。
        text = server.sensitive_text('Authorization: Bearer abc.def.ghi')
        self.assertNotIn('abc.def.ghi', text)
        self.assertNotIn('Bearer abc', text)


class WriteRequestGuardTest(ConsoleTestCase):
    """写操作的来源与内容类型校验要给出可执行的错误原因。"""

    def test_missing_content_type_reports_format_error(self):
        response = self.client.post('/api/devices/lamp1/command', data='action=on',
                                    headers={'Origin': ORIGIN, 'X-Console-CSRF': self.csrf})
        self.assertEqual(response.status_code, 403)
        message = response.get_json()['error']
        self.assertIn('Content-Type', message)
        self.assertNotIn('请求来源无效', message)

    def test_foreign_origin_reports_source_error(self):
        response = self.client.post('/api/devices/lamp1/command', json={'action': 'on'},
                                    headers={'Origin': 'http://evil.example', 'X-Console-CSRF': self.csrf})
        self.assertEqual(response.status_code, 403)
        message = response.get_json()['error']
        self.assertIn('请求来源无效', message)
        self.assertNotIn('Content-Type', message)


class RuntimeStageClassificationTest(unittest.TestCase):
    """运行期必须区分“命令未送达”和“设备已接收但未回报”。"""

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
        with self.rt.lock:
            self.rt.devices['fan'].update(connected=True, state='off', seen=console.now_ms())

    def stage_of(self, error):
        self.operate.side_effect = error
        with self.assertRaises(console.CommandTimeout) as caught:
            self.rt.command('fan', 'on')
        return caught.exception.code

    def test_broker_link_failures_are_reported_as_not_delivered(self):
        for error in (TimeoutError('subscription timed out'),
                      TimeoutError('broker confirmation timed out'),
                      RuntimeError('broker declined subscription'),
                      OSError('broker unreachable')):
            with self.subTest(error=str(error)):
                self.assertEqual(self.stage_of(error), 'MQTT_DELIVERY_TIMEOUT')
                self.assertEqual(self.rt.events[0]['error'], 'mqtt_delivery_failed')

    def test_missing_device_report_is_reported_as_no_ack(self):
        self.assertEqual(self.stage_of(TimeoutError('no matching fresh board status')), 'DEVICE_ACK_TIMEOUT')
        self.assertEqual(self.rt.events[0]['error'], 'device_ack_timeout')

    def test_broken_profile_is_not_reported_as_a_timeout(self):
        self.operate.side_effect = ValueError('role mismatch')
        with self.assertRaises(ValueError):
            self.rt.command('fan', 'on')
        self.assertEqual(self.rt.events[0]['error'], 'device_profile_unavailable')


class RequestIdContractTest(unittest.TestCase):
    """请求 ID 的格式约束必须与服务端一致。"""

    def test_valid_request_ids_are_accepted(self):
        for request_id in ('req_12345678', 'A' * 128, 'a-b_C-1234'):
            with self.subTest(request_id=request_id):
                self.assertTrue(server.REQUEST_ID_RE.fullmatch(request_id))

    def test_invalid_request_ids_are_rejected(self):
        for request_id in ('', 'short', 'has space', 'bad!chars', 'A' * 129, 'x' * 7):
            with self.subTest(request_id=request_id):
                self.assertIsNone(server.REQUEST_ID_RE.fullmatch(request_id))


if __name__ == '__main__':
    unittest.main()
