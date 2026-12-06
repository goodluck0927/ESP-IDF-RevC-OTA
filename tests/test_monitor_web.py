"""Web console regression: auth gates around the API, command delegation, and sensor ingest rules."""
from pathlib import Path
from contextlib import nullcontext
from http.cookies import SimpleCookie
from io import BytesIO
from queue import Queue
import os
import ssl
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import MagicMock, Mock, patch

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'tools'))
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))
sys.path.insert(0, str(PROJECT / 'tests'))
import relay
import runtime as console
import server
import security
from automation_control import AutomationControl, ControlModeConflict
import platform_store as console_platform
from ota_proxy import OtaGateway, OtaProxyError, build_multipart
from legacy_admin import login_admin

ORIGIN = 'http://localhost'
PASSWORD = 'unit-test-console-pass'


def prepared_platform():
    platform = console_platform.PlatformStore(Path(tempfile.mkdtemp()))
    platform.enable_admin_two_factor(recovery_codes=['legacy-monitor-web-recovery-code'])
    return platform


class FakeRuntime:
    def __init__(self, snapshot=None, event=None, error=None):
        self.snapshot_result = snapshot if snapshot is not None else {
            'now': 1, 'devices': [], 'sensors': [], 'sensorLink': False,
            'sensorsConfigured': False, 'events': []}
        self.event = event
        self.error = error
        self.calls = []
        # 采集端点归属表：用于非管理员绑定端点的可见性校验。
        self.sensor_owners = {}
        self.profiles = {'lamp1'}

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

    def owner_of_sensor(self, endpoint):
        return self.sensor_owners.get(endpoint, '')

    def add_rule(self, item, owner_user_id=''):
        self.calls.append(('add_rule', item, owner_user_id))
        return {'id': 'new-rule', **item}

    def find_rule(self, rule_id):
        if rule_id == 'rule-1':
            return {'id': 'rule-1', 'target': 'fan', 'ownerUserId': 'admin'}
        return None

    def update_rule(self, rule_id, enabled):
        self.calls.append(('update_rule', rule_id, enabled))

    def delete_rule(self, rule_id):
        self.calls.append(('delete_rule', rule_id))

    def devices_payload(self):
        return {'devices': [], 'error': None}

    def add_device(self, item, owner_user_id=''):
        self.calls.append(('add_device', item, owner_user_id))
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

    def activation(self, activation_id):
        self.calls.append(('activation', activation_id))
        return {'activation_id': activation_id, 'status': 'activated'}

    def active(self, target):
        self.calls.append(('active', target))
        return {'release_id': 'rel-test', 'version': '1.2.3', **target, 'artifact_type': 'application'}

    def reports(self, release_id, device_id=None):
        self.calls.append(('reports', release_id, device_id))
        return {'release_id': release_id, 'reports': [{'status': 'applied'}]}


class AuthFlowTest(unittest.TestCase):
    def setUp(self):
        self.rt = FakeRuntime()
        self.platform = prepared_platform()
        self.client = server.create_app(self.rt, PASSWORD, platform=self.platform).test_client()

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
        if origin == ORIGIN and not changes:
            return login_admin(self.client, PASSWORD, self.platform)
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
        body = first.get_json()
        self.assertEqual(body['user'], 'admin')
        self.assertEqual(body['role'], 'admin')
        self.assertEqual(body['isAdmin'], True)
        refreshed = self.client.get('/api/session')
        self.assertEqual(refreshed.get_json()['csrf'], csrf)
        dashboard = self.client.get('/api/dashboard')
        self.assertEqual(dashboard.status_code, 200)
        self.assertEqual(dashboard.get_json(), dict(self.rt.snapshot_result, automationControlEnabled=False))

    def test_session_capacity_evicts_least_recently_used(self):
        app = self.client.application
        dashboard = '/api/dashboard'
        idle_clients = []
        with patch.object(server, 'time', wraps=time) as clock:
            clock.monotonic.return_value = 100
            self.assertEqual(self.login().status_code, 200)
            self.assertEqual(self.client.get(dashboard).status_code, 200)
            for index in range(65):
                clock.monotonic.return_value = 101 + 2 * index
                idle = app.test_client()
                self.assertEqual(login_admin(idle, PASSWORD, self.platform).status_code, 200)
                idle_clients.append(idle)
                if index == 1:
                    # Continue using the original session after the first two idle logins.
                    clock.monotonic.return_value += 1
                    self.assertEqual(self.client.get(dashboard).status_code, 200)

            self.assertEqual(self.client.get(dashboard).status_code, 200)
            listing = self.client.get('/api/me/sessions')
            self.assertEqual(listing.status_code, 200)
            self.assertEqual(len(listing.get_json()['items']), 64)
            for idle in idle_clients[:2]:
                self.assertEqual(idle.get(dashboard).status_code, 401)
            self.assertEqual(idle_clients[2].get(dashboard).status_code, 200)

    def test_security_headers_and_cache_policy_are_present(self):
        response = self.client.get('/api/session')
        expected = {
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Referrer-Policy': 'no-referrer',
            'Strict-Transport-Security': 'max-age=31536000',
        }
        for name, value in expected.items():
            self.assertEqual(response.headers.get(name), value)
        self.assertIn("frame-ancestors 'none'", response.headers['Content-Security-Policy'])
        self.assertIn("object-src 'none'", response.headers['Content-Security-Policy'])
        self.assertIn('camera=()', response.headers['Permissions-Policy'])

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

    def test_default_origin_ignores_untrusted_forwarded_proto(self):
        with patch.dict(os.environ):
            os.environ.pop('CONSOLE_TRUST_PROXY_HEADERS', None)
            app = server.create_app(self.rt, PASSWORD, platform=self.platform)
        with app.test_request_context(base_url=ORIGIN, headers={'X-Forwarded-Proto': 'https'}):
            self.assertEqual(server.request_origin(), ORIGIN)
        response = app.test_client().post('/api/login', json={}, headers={
            'Origin': 'https://localhost', 'X-Forwarded-Proto': 'https',
        })
        self.assertEqual(response.status_code, 403)

    def test_forwarded_https_origin_matches_reverse_proxy(self):
        for trust in ('0', '1'):
            with self.subTest(trust=trust):
                with patch.dict(os.environ, {'CONSOLE_TRUST_PROXY_HEADERS': trust}):
                    app = server.create_app(self.rt, PASSWORD, platform=self.platform)
                client = app.test_client()
                origin = 'https://localhost' if trust == '1' else ORIGIN
                body = {'username': 'admin', 'password': PASSWORD}
                for request_origin, expected in ((origin, 200), ('https://evil.example', 403)):
                    response = client.post('/api/login', json=body, headers={
                        'Origin': request_origin, 'X-Forwarded-Proto': 'https',
                    })
                    self.assertEqual(response.status_code, expected)

    def test_auth_cookie_secure_attributes(self):
        for trust, force, proto, secure in (
            ('0', '0', None, False),
            ('0', '0', 'https', False),
            ('1', '0', 'https', True),
            ('1', '0', 'http', False),
            ('0', '1', None, True),
        ):
            with self.subTest(trust=trust, force=force, proto=proto):
                with patch.dict(os.environ, {'CONSOLE_TRUST_PROXY_HEADERS': trust,
                                             'CONSOLE_COOKIE_SECURE': force}):
                    app = server.create_app(self.rt, PASSWORD, platform=self.platform)
                client = app.test_client()
                headers = {'Origin': 'https://localhost' if trust == '1' and proto == 'https' else ORIGIN}
                if proto is not None:
                    headers['X-Forwarded-Proto'] = proto

                def assert_cookie(response, name, deleted=False):
                    self.assertEqual(response.status_code, 200)
                    cookies = SimpleCookie()
                    for header in response.headers.getlist('Set-Cookie'):
                        cookies.load(header)
                    self.assertIn(name, cookies)
                    cookie = cookies[name]
                    self.assertEqual(bool(cookie['secure']), secure)
                    self.assertTrue(cookie['httponly'])
                    self.assertEqual(cookie['samesite'], 'Strict')
                    self.assertEqual(cookie['path'], '/')
                    self.assertEqual(cookie['max-age'] == '0', deleted)

                challenge = client.post('/api/login', headers=headers,
                                        json={'username': 'admin', 'password': PASSWORD})
                assert_cookie(challenge, server.TWO_FACTOR_COOKIE)
                secret = self.platform.admin_two_factor()['secret']
                # 同一矩阵内多次登录会落在同一时间步：允许测试复用当前验证码。
                security.reset_totp_replay('admin', secret)
                code = security.totp(secret)
                session = client.post('/api/login/two-factor', headers=headers, json={'code': code})
                assert_cookie(session, server.COOKIE)
                assert_cookie(session, server.TWO_FACTOR_COOKIE, deleted=True)
                logout = client.post('/api/logout', json={}, headers={
                    **headers, 'X-Console-CSRF': session.get_json()['csrf'],
                })
                assert_cookie(logout, server.COOKIE, deleted=True)

    def test_auth_cookie_secure_on_direct_tls(self):
        # 直连 HTTPS（未经反向代理）时即使未配置 CONSOLE_COOKIE_SECURE 也必须带 Secure。
        with patch.dict(os.environ, {'CONSOLE_TRUST_PROXY_HEADERS': '0', 'CONSOLE_COOKIE_SECURE': '0'}):
            app = server.create_app(self.rt, PASSWORD, platform=self.platform)
        client = app.test_client()
        challenge = client.post('https://localhost/api/login',
                                json={'username': 'admin', 'password': PASSWORD},
                                headers={'Origin': 'https://localhost'})
        self.assertEqual(challenge.status_code, 200)
        cookies = SimpleCookie()
        for header in challenge.headers.getlist('Set-Cookie'):
            cookies.load(header)
        self.assertIn(server.TWO_FACTOR_COOKIE, cookies)
        self.assertTrue(bool(cookies[server.TWO_FACTOR_COOKIE]['secure']))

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

    def test_device_registry_requires_session_and_csrf(self):
        anonymous = self.post('/api/devices', {'role': 'pump1'})
        self.assertEqual(anonymous.status_code, 401)
        csrf = self.login().get_json()['csrf']
        self.assertEqual(self.post('/api/devices', {'role': 'pump1'}, csrf='bad').status_code, 403)
        response = self.post('/api/devices', {'role': 'pump1'}, csrf=csrf)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.rt.calls, [('add_device', {'role': 'pump1'}, 'admin')])

    def test_device_delete_requires_session_and_csrf(self):
        csrf = self.login().get_json()['csrf']
        response = self.client.delete('/api/devices/pump1', headers={
            'Origin': ORIGIN, 'X-Console-CSRF': csrf}, json={})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.rt.calls, [('delete_device', 'pump1')])


class CommandDelegationTest(unittest.TestCase):
    event = {'role': 'lamp1', 'action': 'on', 'ok': True, 'at': 123, 'elapsed': 9, 'seq': 7}

    def command(self, error=None, event=None, path='/api/devices/lamp1/command', body=None):
        rt = FakeRuntime(event=self.event if event is None else event, error=error)
        platform = prepared_platform()
        client = server.create_app(rt, PASSWORD, platform=platform).test_client()
        login = login_admin(client, PASSWORD, platform)
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': login.get_json()['csrf']}
        payload = {'action': 'on'} if body is None else body
        return client.post(path, json=payload, headers=headers), rt

    def test_valid_command_delegated_with_matching_ack(self):
        response, rt = self.command()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), self.event)
        self.assertEqual(response.headers.get('X-Console-Replayed'), 'false')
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
        cases = [(TimeoutError('未收到匹配的设备回执，请查看实时状态'), 504, '未收到匹配的设备回执，请查看实时状态', 'DEVICE_ACK_TIMEOUT'),
                 (RuntimeError('设备近期没有上报，请等它上线后再操作'), 409, '设备近期没有上报，请等它上线后再操作', 'DEVICE_CONFLICT'),
                 (ValueError('broken profile'), 409, '设备档案不可用，请检查本机配置', 'DEVICE_PROFILE_UNAVAILABLE'),
                 (OSError('no route'), 409, '设备档案不可用，请检查本机配置', 'DEVICE_PROFILE_UNAVAILABLE'),
                 (KeyError('lamp1'), 409, '设备档案不可用，请检查本机配置', 'DEVICE_PROFILE_UNAVAILABLE')]
        for error, status, message, code in cases:
            with self.subTest(error=type(error).__name__):
                response, rt = self.command(error=error)
                self.assertEqual(response.status_code, status)
                self.assertEqual(response.get_json(), {'error': message, 'code': code})
                self.assertEqual(rt.calls, [('command', 'lamp1', 'on')])


class AutomationControlApiTest(unittest.TestCase):
    def setUp(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.platform = console_platform.PlatformStore(directory / 'platform')
        self.platform.enable_admin_two_factor()
        self.runtime = FakeRuntime(event={'ok': True})
        self.runtime.profiles.add('lamp2')
        self.app = server.create_app(self.runtime, PASSWORD, platform=self.platform, state_dir=directory / 'state')
        self.client = self.app.test_client()
        login = login_admin(self.client, PASSWORD, self.platform)
        self.headers = {'Origin': ORIGIN, 'X-Console-CSRF': login.get_json()['csrf']}

    def set_mode(self, enabled):
        return self.client.put('/api/automation-control', json={'enabled': enabled}, headers=self.headers)

    def command(self, role):
        return self.client.post(f'/api/devices/{role}/command', json={'action': 'on'}, headers=self.headers)

    def test_mode_is_global_persisted_and_enforced_for_manual_commands(self):
        self.assertIs(self.client.get('/api/dashboard').get_json()['automationControlEnabled'], False)
        self.assertEqual(self.set_mode(True).get_json(), {'enabled': True})
        self.assertIs(AutomationControl(self.platform.directory).get(), True)
        self.assertIs(self.client.get('/api/dashboard').get_json()['automationControlEnabled'], True)
        self.runtime.calls.clear()
        for role in ('lamp1', 'lamp2'):
            response = self.command(role)
            self.assertEqual(response.status_code, 409)
            self.assertEqual(response.get_json()['code'], 'AUTOMATION_CONTROL_ENABLED')
        self.assertEqual(self.runtime.calls, [])
        self.assertEqual(self.set_mode(False).get_json(), {'enabled': False})
        for role in ('lamp1', 'lamp2'):
            self.assertEqual(self.command(role).status_code, 200)
        self.assertEqual(self.runtime.calls, [('command', 'lamp1', 'on'), ('command', 'lamp2', 'on')])

    def test_mode_requires_settings_permission_and_csrf(self):
        self.assertEqual(self.set_mode(1).status_code, 400)
        self.assertEqual(self.client.put('/api/automation-control', json={'enabled': True},
                                         headers={'Origin': ORIGIN}).status_code, 403)
        account = {'name': 'relay-operator', 'role': 'operator', 'password': 'fixture-password-123'}
        created = self.client.post('/api/users', json=account, headers=self.headers)
        self.assertEqual(created.status_code, 200)
        operator = self.app.test_client()
        login = operator.post('/api/login', json={'username': account['name'], 'password': account['password']},
                              headers={'Origin': ORIGIN})
        self.assertEqual(login.status_code, 200)
        refused = operator.put('/api/automation-control', json={'enabled': True},
                               headers={'Origin': ORIGIN, 'X-Console-CSRF': login.get_json()['csrf']})
        self.assertEqual(refused.status_code, 403)
        self.assertIs(AutomationControl(self.platform.directory).get(), False)

    def test_mode_change_succeeds_while_a_command_is_in_flight(self):
        def command_in_progress(role, action):
            response = self.set_mode(True)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.get_json(), {'enabled': True})
            return {'ok': True}

        with patch.object(self.runtime, 'command', side_effect=command_in_progress):
            self.assertEqual(self.command('lamp1').status_code, 200)
        self.assertEqual(self.command('lamp1').get_json()['code'], 'AUTOMATION_CONTROL_ENABLED')

    def test_cancelled_manual_operation_ends_without_waiting_for_initial_report(self):
        profile = {'role': 'lamp1'}
        runtime = console.ConsoleRuntime({'lamp1': (profile, 'fixture')})
        runtime.devices['lamp1'].update(connected=True, state='off', seen=console.now_ms())
        app = server.create_app(runtime, PASSWORD, platform=self.platform,
                                state_dir=self.platform.directory.parent / 'state')
        self.client = app.test_client()
        self.headers['X-Console-CSRF'] = login_admin(self.client, PASSWORD, self.platform).get_json()['csrf']
        waiting = threading.Event()
        result = Queue()
        client = Mock()

        class ReportQueue(Queue):
            def get(self, *args, **kwargs):
                waiting.set()
                return super().get(*args, **kwargs)

        with patch.object(relay, 'connection', return_value=nullcontext((client, ReportQueue()))), \
                patch.object(relay, 'require_dedicated_route'), \
                patch.object(console, 'read_profiles', return_value=runtime.profiles):
            def request_command():
                with app.test_client(use_cookies=False) as control_client:
                    cookie = self.client.get_cookie(server.COOKIE)
                    headers = {**self.headers, 'Cookie': f'{cookie.key}={cookie.value}'}
                    result.put(control_client.post('/api/devices/lamp1/command', json={'action': 'on'}, headers=headers))

            worker = threading.Thread(target=request_command, daemon=True)
            worker.start()
            self.assertTrue(waiting.wait(2))
            self.assertEqual(self.set_mode(True).status_code, 200)
            response = result.get(timeout=2)
            worker.join(timeout=2)
            self.assertEqual(response.status_code, 409)
            self.assertEqual(response.get_json()['code'], 'CONTROL_MODE_CHANGED')
            client.publish.assert_not_called()
            self.assertEqual(list(runtime.events), [])

    def test_legacy_second_publish_is_cancelled_after_first_handoff(self):
        mode = AutomationControl(self.platform.directory)
        mode.set(True)
        permit = mode.admit(automatic=True)
        client = Mock()
        profile = {'device_id': 'fixture', 'auto_topic': 'fixture/auto', 'control_topic': 'fixture/control'}
        reports = Queue()
        reports.put((time.monotonic() + 1, {'mode': 'auto'}))
        receipt_wait = threading.Event()
        done = Queue()

        def publish(*_args, **_kwargs):
            receipt_wait.set()
            return client.receipt

        client.receipt.is_published.return_value = True
        client.publish.side_effect = publish

        def operate():
            try:
                relay.operate(profile, 'fixture', 'on', permit=permit)
            except ControlModeConflict as error:
                done.put(error.code)

        with patch.object(relay, 'connection', return_value=nullcontext((client, reports))), \
                patch.object(relay, 'require_dedicated_route'):
            worker = threading.Thread(target=operate, daemon=True)
            worker.start()
            self.assertTrue(receipt_wait.wait(2))
            mode.set(False)
            mode.set(True)
            self.assertEqual(done.get(timeout=2), 'CONTROL_MODE_CHANGED')
            worker.join(timeout=2)
        client.publish.assert_called_once()
        self.assertEqual(client.publish.call_args.args[0], profile['auto_topic'])

    def test_corrupt_mode_pauses_manual_controls_until_repaired(self):
        AutomationControl(self.platform.directory).path.write_text('invalid', encoding='utf-8')
        app = server.create_app(self.runtime, PASSWORD, platform=self.platform,
                                state_dir=self.platform.directory.parent / 'state')
        self.client = app.test_client()
        login = login_admin(self.client, PASSWORD, self.platform)
        self.headers['X-Console-CSRF'] = login.get_json()['csrf']
        self.assertIsNone(self.client.get('/api/dashboard').get_json()['automationControlEnabled'])
        response = self.command('lamp1')
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.get_json()['code'], 'CONTROL_MODE_UNAVAILABLE')
        self.assertEqual(self.set_mode(False).status_code, 200)
        self.assertEqual(self.command('lamp1').status_code, 200)


class LoginThrottleTest(unittest.TestCase):
    SOURCE_A = '192.0.2.10'
    SOURCE_B = '192.0.2.20'
    RATE_LIMITED = {'error': '尝试次数过多，请稍后再试'}

    def setUp(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.platform = console_platform.PlatformStore(directory / 'platform')
        self.app = server.create_app(FakeRuntime(), PASSWORD, platform=self.platform,
                                     state_dir=directory / 'features')
        self.client = self.app.test_client()

    def login(self, username, password='incorrect-fixture-password', *, address=SOURCE_A, forwarded=None):
        headers = {'Origin': ORIGIN}
        if forwarded is not None:
            headers['X-Forwarded-For'] = forwarded
        return self.client.post('/api/login', json={'username': username, 'password': password},
                                headers=headers, environ_overrides={'REMOTE_ADDR': address})

    def assert_rate_limited(self, response):
        self.assertEqual(response.status_code, 429)
        self.assertEqual(response.get_json(), self.RATE_LIMITED)

    def test_eight_failures_lock_out_the_ninth_attempt(self):
        for username in ('admin', ' admin ') * 4:
            self.assertEqual(self.login(username).status_code, 401)
        self.assert_rate_limited(self.login('admin', PASSWORD))
        self.assert_rate_limited(self.login('admin', PASSWORD, address=self.SOURCE_B))

    def test_address_limit_leaves_another_source_free_to_log_in(self):
        for index in range(20):
            response = self.login(f'missing-{index}', forwarded=f'198.51.100.{index + 1}')
            self.assertEqual(response.status_code, 401)
        self.assert_rate_limited(self.login('missing-next', forwarded='198.51.100.100'))
        response = self.login('admin', PASSWORD, address=self.SOURCE_B, forwarded=self.SOURCE_A)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()['user'], 'admin')
        self.assert_rate_limited(self.login('missing-after-success'))

    def test_username_limit_leaves_another_account_free_to_log_in(self):
        self.platform.add_user({'name': 'operator', 'role': 'sub_user', 'password': PASSWORD})
        for _ in range(8):
            self.assertEqual(self.login('admin').status_code, 401)
        self.assert_rate_limited(self.login('admin', PASSWORD))
        response = self.login('operator', PASSWORD)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()['user'], 'operator')
        self.assert_rate_limited(self.login('admin', PASSWORD))

    def test_global_limit_expires_at_the_sliding_window_boundary(self):
        with patch.object(server, 'time', wraps=time) as clock:
            clock.monotonic.return_value = 100
            for address in (self.SOURCE_A, self.SOURCE_B):
                for index in range(20):
                    self.assertEqual(self.login(f'missing-{index}', address=address).status_code, 401)
            clock.monotonic.return_value = 159.9
            self.assert_rate_limited(self.login('admin', PASSWORD, address='192.0.2.30'))
            clock.monotonic.return_value = 160
            self.assertEqual(self.login('admin', PASSWORD, address='192.0.2.30').status_code, 200)

    def test_sub_user_five_minute_lock_still_applies(self):
        self.platform.add_user({'name': 'operator', 'role': 'sub_user', 'password': PASSWORD})
        for _ in range(5):
            self.assertEqual(self.login('operator').status_code, 401)
        response = self.login('operator', PASSWORD, address=self.SOURCE_B)
        self.assertEqual(response.status_code, 429)
        self.assertEqual(response.get_json()['code'], 'ACCOUNT_LOCKED')


class OtaApiTest(unittest.TestCase):
    def setUp(self):
        self.ota = FakeOta()
        self.platform = prepared_platform()
        self.client = server.create_app(FakeRuntime(), PASSWORD, self.ota,
                                        platform=self.platform).test_client()
        login = login_admin(self.client, PASSWORD, self.platform)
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
        url = '/api/ota/releases/rel-test/reports'
        self.assertEqual(self.client.get(url).status_code, 200)
        self.assertEqual(self.client.get(f'{url}?device_id=dev-1').status_code, 200)
        self.assertIn(('reports', 'rel-test', 'dev-1'), self.ota.calls)
        self.assertEqual(self.client.get(f'{url}?device_id=dev-1&device_id=dev-2').status_code, 400)
        self.assertEqual([call[0] for call in self.ota.calls], ['activate', 'activation', 'active', 'reports', 'reports'])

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
        for strict in (True, False):
            with self.subTest(strict=strict), patch.dict(os.environ):
                context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                # Exercise both an interpreter without strict defaults and one with them.
                strict_flag = ssl.VERIFY_X509_STRICT
                if strict:
                    context.verify_flags &= ~strict_flag
                    os.environ.pop('OTA_TLS_X509_STRICT', None)
                    warning_log = self.assertNoLogs('ota_proxy', level='WARNING')
                else:
                    context.verify_flags |= strict_flag
                    os.environ['OTA_TLS_X509_STRICT'] = '0'
                    warning_log = self.assertLogs('ota_proxy', level='WARNING')
                other_flags = context.verify_flags & ~strict_flag
                with patch('ota_proxy.ssl.create_default_context', return_value=context) as create_context:
                    with warning_log as messages:
                        gateway = OtaGateway('https://example.com', 'unused', 'site-ca.crt')
                create_context.assert_called_once_with(cafile='site-ca.crt')
                self.assertIs(gateway.ssl_context, context)
                self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
                self.assertTrue(context.check_hostname)
                self.assertEqual(context.verify_flags & ~strict_flag, other_flags)
                self.assertEqual(bool(context.verify_flags & strict_flag), strict)
                if not strict:
                    self.assertEqual(messages.output, [
                        'WARNING:ota_proxy:OTA_TLS_X509_STRICT=0 disables strict X.509 checks for OTA HTTPS',
                    ])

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
        devices = {d['role']: d for d in rt.snapshot()['devices']}
        self.assertTrue(devices['fan']['fresh'])
        self.assertTrue(devices['fan']['configured'])
        self.assertFalse(rt.snapshot()['sensorsConfigured'])

    def test_sensor_freshness_requires_live_link(self):
        arrival = console.now_ms()
        self.receive(self.item(values={'temperature': 20}), arrival)
        self.assertFalse(self.rt.snapshot()['sensors'][0]['fresh'])
        self.rt.sensor_link = True
        snapshot = self.rt.snapshot()
        self.assertTrue(snapshot['sensors'][0]['fresh'])
        self.assertTrue(snapshot['sensorsConfigured'])


class SensorHistoryStoreTest(unittest.TestCase):
    SOURCE = 'fixture-source'

    def setUp(self):
        self.rt = console.ConsoleRuntime({}, sensor_config={
            'topic': 'fixture/telemetry', 'source': self.SOURCE, 'username': 'fixture-user',
            'password_file': 'fixture-password.txt', 'ca_file': 'fixture-ca.pem',
            'host': 'fixture.invalid', 'port': 8883})
        self.store = console.SensorHistoryStore('postgresql://history.invalid/revc')
        self.store.running = True
        self.rt.history_store = self.store
        self.addCleanup(self.store.stop, 0.1)

    def item(self, **extra):
        body = {'source_id': self.SOURCE, 'replayed': False, 'schema_version': 1,
                'bus': {'port': 2, 'baudrate': 9600, 'address': 3},
                'values': {'illuminance': 123},
                'quality': {'illuminance': 'good'},
                'device_id': f'{self.SOURCE}/modbus/2/9600/3'}
        body.update(extra)
        return body

    def receive(self, item, arrival=1000):
        self.rt.receive_sensor(item, self.SOURCE, arrival)

    def test_valid_sensor_is_queued_and_invalid_sensor_is_not(self):
        self.receive(self.item(), 1000)
        queued = self.store.items.get(timeout=1)
        self.assertEqual(queued['endpoint'], '2-9600-3')
        self.assertEqual(queued['source'], self.SOURCE)
        self.assertEqual(queued['arrival'], 1000)
        self.assertEqual(queued['readings'], {'illuminance': 123})
        self.assertEqual(queued['message_hash'],
                         console.SensorHistoryStore.message_hash('2-9600-3', 1000, self.item()))
        self.receive(self.item(source_id='other-id'), 2000)
        self.assertTrue(self.store.items.empty())

    def test_non_json_raw_payload_does_not_break_ingest(self):
        self.receive(self.item(unusable=float('nan')), 1000)
        self.assertEqual(self.rt.sensors['2-9600-3']['readings'], {'illuminance': 123})
        self.assertTrue(self.store.items.empty())

    def test_write_creates_schema_and_inserts_one_row_per_sample(self):
        connection = MagicMock()
        connection.__enter__.return_value = connection
        cursor = connection.cursor().__enter__.return_value
        connect = MagicMock(return_value=connection)
        store = console.SensorHistoryStore('postgresql://history.invalid/revc', connect=connect)
        self.receive(self.item(), 1000)
        item = self.store.items.get(timeout=1)
        store.write([item])
        connect.assert_called_once_with('postgresql://history.invalid/revc')
        cursor.execute.assert_called_once_with(console.SensorHistoryStore.schema_sql)
        rows = cursor.executemany.call_args[0][1]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0][0], item['message_hash'])
        self.assertEqual(rows[0][1:5],
                         ('2-9600-3', self.SOURCE, f'{self.SOURCE}/modbus/2/9600/3',
                          rows[0][4]))
        self.assertEqual(rows[0][5], item['arrival'])
        self.assertEqual(rows[0][6:12], (None, None, 123, None, None, None))
        self.assertEqual(rows[0][12], item['raw'])
        connection.commit.assert_called_once_with()

    def test_worker_thread_stops_cleanly_when_idle(self):
        connection = MagicMock()
        connection.__enter__.return_value = connection
        store = console.SensorHistoryStore(
            'postgresql://history.invalid/revc',
            connect=MagicMock(return_value=connection))
        store.start()
        self.assertTrue(store.running)
        store.stop(1)
        self.assertFalse(store.running)
        self.assertFalse(store._thread.is_alive())


class RuntimeDeviceRegistryTest(unittest.TestCase):
    def profile(self, role):
        return {
            'role': role,
            'name': f'动态设备 {role}',
            'protocol': relay.SINGLE,
            'host': '127.0.0.1',
            'port': 1883,
            'channel': f'site/{role}/status',
            'device_id': f'fixture-{role}',
            'client_id': f'fixture-client-{role}',
            'board_mac': f'02-00-00-00-00-{ord(role[0]):02x}',
            'username': 'fixture-user',
            'password': 'fixture-password',
            'gpio': 0,
            'active_low': True,
        }

    def test_devices_can_be_added_and_deleted_without_a_fixed_role_list(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(relay, 'PROFILE_DIR', root / 'actuators'), \
                    patch.object(console.ConsoleRuntime, 'watch_relay'):
                runtime = console.ConsoleRuntime({})
                runtime.load_devices(root / 'devices.json')

                added = runtime.add_device(self.profile('pump1'))
                self.assertEqual([device['role'] for device in added['devices']], ['pump1'])
                self.assertTrue((root / 'actuators' / 'pump1.json').is_file())
                self.assertTrue((root / 'actuators' / 'pump1.password').is_file())

                second = runtime.add_device(self.profile('vent2'))
                self.assertEqual({device['role'] for device in second['devices']}, {'pump1', 'vent2'})

                removed = runtime.delete_device('pump1')
                self.assertEqual([device['role'] for device in removed['devices']], ['vent2'])
                self.assertTrue((root / 'actuators' / 'pump1.json').exists())
                self.assertTrue((root / 'devices.json').read_text(encoding='utf-8').find('deletedAt') >= 0)

                restored = runtime.restore_device('pump1')
                self.assertEqual({device['role'] for device in restored['devices']}, {'pump1', 'vent2'})
                removed = runtime.delete_device('pump1', soft=False)
                self.assertFalse((root / 'actuators' / 'pump1.json').exists())

                (root / 'devices.json').unlink()
                removed = runtime.delete_device('vent2')
                self.assertEqual(removed['devices'], [])
                self.assertTrue((root / 'actuators' / 'vent2.json').exists())
                with self.assertRaises(ValueError):
                    runtime.delete_device('vent2')
                self.assertTrue((root / 'actuators' / 'vent2.json').exists())

    def test_relay_watch_survives_device_deletion(self):
        """设备在监听期间被删除时，后台线程不应抛 KeyError。"""
        profile = {
            'protocol': relay.SINGLE,
            'role': 'fan',
            'channel': 'fixture/fan',
            'device_id': 'fixture-fan',
            'client_id': 'fixture-client-fan',
            'board_mac': '02-00-00-00-00-01',
            'username': 'fixture-user',
            'password': 'fixture-password',
            'gpio': 0,
            'active_low': True,
        }
        runtime = console.ConsoleRuntime({'fan': (profile, 'fixture-password')})
        runtime.stopping.set()

    def test_add_device_rejects_incomplete_profile_with_readable_error(self):
        """缺少协议或通道时返回可读错误，而不是抛 KeyError 变成 500。"""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(relay, 'PROFILE_DIR', root / 'actuators'), \
                    patch.object(console.ConsoleRuntime, 'watch_relay'):
                runtime = console.ConsoleRuntime({})
                runtime.load_devices(root / 'devices.json')

                # 缺 protocol 与 channel：应抛出 ValueError（映射为 HTTP 400）。
                with self.assertRaises(ValueError):
                    runtime.add_device({
                        'role': 'pump1', 'name': '水泵', 'host': '127.0.0.1',
                        'port': 1883, 'device_id': 'd1', 'client_id': 'c1',
                        'board_mac': '02-00-00-00-00-01', 'username': 'u',
                        'password': 'p', 'gpio': 0,
                    })

                # 只缺 protocol：补齐默认值后应可登记。
                added = runtime.add_device({
                    'role': 'pump2', 'name': '水泵 2', 'host': '127.0.0.1',
                    'port': 1883, 'channel': 'site/pump2/status',
                    'device_id': 'd2', 'client_id': 'c2',
                    'board_mac': '02-00-00-00-00-02', 'username': 'u',
                    'password': 'p', 'gpio': 0,
                })
                self.assertEqual([device['role'] for device in added['devices']], ['pump2'])

                # 非法 host 应给出可读提示。
                with self.assertRaises(ValueError):
                    runtime.add_device({
                        'role': 'pump3', 'name': '水泵 3', 'host': 'not-an-ip',
                        'port': 1883, 'channel': 'site/pump3/status',
                        'device_id': 'd3', 'client_id': 'c3',
                        'board_mac': '02-00-00-00-00-03', 'username': 'u',
                        'password': 'p', 'gpio': 0,
                    })

        # 设备已被删除：监听循环应直接退出，而不是抛 KeyError。
        runtime.devices.pop('fan', None)
        runtime.profiles.pop('fan', None)
        runtime.watch_relay('fan')

        # 迟到的上报在设备消失后应被丢弃。
        runtime.note_relay('fan', {'state': 'on', 'session': 1}, console.now_ms())

    def test_relay_watch_marks_connected_only_for_live_devices(self):
        """连接建立与断开都只作用于仍然存在的设备。"""
        profile = {
            'protocol': relay.SINGLE,
            'role': 'fan',
            'channel': 'fixture/fan',
            'device_id': 'fixture-fan',
            'client_id': 'fixture-client-fan',
            'board_mac': '02-00-00-00-00-01',
            'username': 'fixture-user',
            'password': 'fixture-password',
            'gpio': 0,
            'active_low': True,
        }
        runtime = console.ConsoleRuntime({'fan': (profile, 'fixture-password')})
        runtime.stopping.set()

        class FakeClient:
            def is_connected(self):
                return False

        class FakeConnection:
            def __enter__(self):
                return FakeClient(), None

            def __exit__(self, *exc):
                return False

        with patch.object(relay, 'connection', lambda *args: FakeConnection()):
            runtime.watch_relay('fan')
        self.assertFalse(runtime.devices['fan']['connected'])

        runtime.devices.pop('fan')
        with patch.object(relay, 'connection', lambda *args: FakeConnection()):
            runtime.watch_relay('fan')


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
        with self.assertRaisesRegex(TimeoutError, 'MQTT 未送达'):
            self.rt.command('fan', 'on')
        failure = self.rt.events[0]
        self.assertEqual((failure['role'], failure['action'], failure['ok']), ('fan', 'on', False))
        self.assertEqual(failure['error'], 'mqtt_delivery_failed')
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
    def test_rule_chain_source_is_wired_into_automation(self):
        component = (PROJECT / 'apps/monitor-web/src/views/RuleChain.vue').read_text(encoding='utf-8')
        automation = (PROJECT / 'apps/monitor-web/src/views/SceneView.vue').read_text(encoding='utf-8')
        self.assertIn("await api('rules'", component)
        # 规则编辑改为“待提交暂存 + PATCH”模式，调用带变更 ID 与启用状态。
        self.assertIn("await api(`rules/${change.id}`", component)
        self.assertIn("id: 'rules'", automation)
        self.assertRegex(automation, r'<RuleChain\s+v-else-if="section === \'rules\'"')


class RuleApiTest(unittest.TestCase):
    def setUp(self):
        self.rt = FakeRuntime()
        self.platform = prepared_platform()
        self.client = server.create_app(self.rt, PASSWORD, platform=self.platform).test_client()
        login = login_admin(self.client, PASSWORD, self.platform)
        self.headers = {'Origin': ORIGIN, 'X-Console-CSRF': login.get_json()['csrf']}

    def test_rule_crud_requires_auth_and_csrf(self):
        anonymous = server.create_app(self.rt, PASSWORD).test_client()
        self.assertEqual(anonymous.get('/api/rules').status_code, 401)
        self.assertEqual(self.client.post('/api/rules', json={}, headers={'Origin': ORIGIN}).status_code, 403)
        payload = {'sensor': 'temperature', 'operator': '>', 'threshold': 25, 'target': 'fan',
                   'action': 'off', 'enabled': True}
        response = self.client.post('/api/rules', json=payload, headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.rt.calls, [('add_rule', payload, 'admin')])

    def test_rule_toggle_and_delete_delegate_to_runtime(self):
        self.assertEqual(self.client.patch('/api/rules/rule-1', json={'enabled': False},
                                           headers={'Origin': ORIGIN}).status_code, 403)
        self.assertEqual(self.client.delete('/api/rules/rule-1', json={},
                                            headers={'Origin': ORIGIN}).status_code, 403)

    def test_real_runtime_validates_rules_without_crashing(self):
        """回归：规则校验必须使用实例的设备档案，不能因引用 self 而崩溃。"""
        profile = {
            'protocol': relay.SINGLE, 'role': 'fan', 'channel': 'fixture/fan',
            'device_id': 'fixture-fan', 'client_id': 'fixture-client-fan',
            'board_mac': '02-00-00-00-00-01', 'username': 'fixture-user',
            'password': 'fixture-password', 'gpio': 0, 'active_low': True,
        }
        runtime = console.ConsoleRuntime({'fan': (profile, 'fixture-password')})
        valid = {'sensor': 'temperature', 'operator': '>', 'threshold': 25,
                 'target': 'fan', 'action': 'off', 'enabled': True}
        self.assertIsNone(runtime.rule_validation_error(valid))
        invalid = dict(valid, target='missing-device')
        self.assertEqual(runtime.rule_validation_error(invalid), '目标设备无效')
        self.assertEqual(self.rt.calls, [])
        self.client.patch('/api/rules/rule-1', json={'enabled': False}, headers=self.headers)
        self.assertEqual(self.rt.calls, [('update_rule', 'rule-1', False)])
        self.client.delete('/api/rules/rule-1', json={}, headers=self.headers)
        self.assertEqual(self.rt.calls, [('update_rule', 'rule-1', False), ('delete_rule', 'rule-1')])

    def test_rule_sensor_id_rejects_non_string_without_server_error(self):
        """回归：数组/对象 sensorId 不能进入归属表查找，否则 unhashable 会变成 500。"""
        payload = {'sensor': 'temperature', 'operator': '>', 'threshold': 25, 'target': 'fan',
                   'action': 'off', 'enabled': True}
        for sensor_id in ([1, 2], {'id': '1-9600-5'}, 12, 1.5):
            with self.subTest(sensorId=sensor_id):
                response = self.client.post('/api/rules', json={**payload, 'sensorId': sensor_id},
                                            headers=self.headers)
                self.assertEqual(response.status_code, 400)
                self.assertIn('采集端点无效', response.get_json()['error'])
        self.assertEqual(self.rt.calls, [])

    def test_rule_sensor_id_accepts_empty_values_as_legacy(self):
        """缺省、null 与空串都视为旧规则：任一端点上报即触发，不应被拒绝。"""
        payload = {'sensor': 'temperature', 'operator': '>', 'threshold': 25, 'target': 'fan',
                   'action': 'off', 'enabled': True}
        for sensor_id in (None, ''):
            with self.subTest(sensorId=sensor_id):
                response = self.client.post('/api/rules', json={**payload, 'sensorId': sensor_id},
                                            headers=self.headers)
                self.assertEqual(response.status_code, 200)
        # 缺省 sensorId 时请求体里完全没有该字段。
        response = self.client.post('/api/rules', json=payload, headers=self.headers)
        self.assertEqual(response.status_code, 200)

    def test_non_admin_cannot_bind_endpoint_outside_own_visibility(self):
        """非管理员只能绑定归属自己的采集端点，越权端点按 403 拒绝。"""
        created = self.client.post('/api/users', json={'name': 'sensor-op', 'role': 'operator',
                                                       'password': 'secret-pass-123'}, headers=self.headers)
        self.assertEqual(created.status_code, 200)
        user_id = created.get_json()['id']
        self.rt.sensor_owners['1-9600-5'] = 'someone-else'
        self.rt.sensor_owners['2-9600-6'] = user_id

        login = self.client.post('/api/login', json={'username': 'sensor-op', 'password': 'secret-pass-123'},
                                 headers={'Origin': ORIGIN})
        self.assertEqual(login.status_code, 200)
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': login.get_json()['csrf']}
        # 新建子用户处于强制改密状态：先走本人改密接口，再做写操作。
        changed = self.client.post('/api/me/password',
                                   json={'currentPassword': 'secret-pass-123', 'password': 'secret-pass-456'},
                                   headers=headers)
        self.assertEqual(changed.status_code, 200)
        self.assertEqual(self.client.get('/api/session').get_json()['mustChangePassword'], False)
        payload = {'sensor': 'temperature', 'operator': '>', 'threshold': 25, 'target': 'fan',
                   'action': 'off', 'enabled': True}

        denied = self.client.post('/api/rules', json={**payload, 'sensorId': '1-9600-5'}, headers=headers)
        self.assertEqual(denied.status_code, 403)
        self.assertEqual(denied.get_json()['code'], 'FORBIDDEN')
        self.assertEqual(self.rt.calls, [])

        allowed = self.client.post('/api/rules', json={**payload, 'sensorId': '2-9600-6'}, headers=headers)
        self.assertEqual(allowed.status_code, 200)
        self.assertEqual(self.rt.calls, [('add_rule', {**payload, 'sensorId': '2-9600-6'}, user_id)])

    def test_admin_can_bind_any_endpoint(self):
        self.rt.sensor_owners['1-9600-5'] = 'someone-else'
        payload = {'sensor': 'temperature', 'operator': '>', 'threshold': 25, 'target': 'fan',
                   'action': 'off', 'enabled': True, 'sensorId': '1-9600-5'}
        response = self.client.post('/api/rules', json=payload, headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.rt.calls, [('add_rule', payload, 'admin')])


class NonblockingSensorIngestTest(unittest.TestCase):
    """生产接入路径：规则判定交给常驻工作线程，MQTT 接收线程不被设备回执阻塞。

    回归背景：broker 日志显示控制台 PUBACK 延迟中位数 13 秒、最大 24 秒，网关在
    18:53:23 被超时断开。规则在 MQTT on_message 里同步调用 relay.operate，而单次
    回执等待最长约 15 秒，接收循环因此被长时间堵住。这里用阻塞式 mock 复现该路径。
    """

    SOURCE = 'fixture-source'

    def setUp(self):
        self.profile = {'protocol': relay.SINGLE, 'role': 'fan', 'channel': 'fixture/fan',
                        'device_id': 'fixture-fan', 'client_id': 'fixture-client-fan',
                        'board_mac': '02-00-00-00-00-01', 'username': 'fixture-user',
                        'host': '127.0.0.1', 'port': 1883}
        self.rt = console.ConsoleRuntime({'fan': (self.profile, 'fixture-password')})
        self.rt.rules = [console.ConsoleRuntime.clean_rule({
            'id': 'hot', 'sensor': 'temperature', 'operator': '>=', 'threshold': 30,
            'target': 'fan', 'action': 'off', 'enabled': True})]
        self.rt.devices['fan'].update(connected=True, state='off', seen=console.now_ms())
        operate_patch = patch.object(console.relay, 'operate')
        self.operate = operate_patch.start()
        self.addCleanup(operate_patch.stop)
        profiles_patch = patch.object(console, 'read_profiles',
                                     return_value={'fan': (self.profile, 'fixture-password')})
        profiles_patch.start()
        self.addCleanup(profiles_patch.stop)
        # 这些用例只关心规则工作线程，不建立真实继电器订阅。
        watch_patch = patch.object(console.ConsoleRuntime, 'watch_relay', lambda self, role: None)
        watch_patch.start()
        self.addCleanup(watch_patch.stop)
        self.addCleanup(self.rt.stop)

    def tearDown(self):
        self.rt.stop()
        self.rt.rule_worker.join(2)

    @staticmethod
    def wait_until(predicate, timeout=5.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return True
            time.sleep(0.01)
        return False

    def block_on_command(self):
        """让 relay.operate 阻塞在回执等待，并在进入时置位 entered。

        返回的 entered 事件把「工作线程已取出样本并开始执行指令」变成确定信号，
        测试据此判断何时可以继续喂后续样本，避免依赖线程调度时序。
        """
        entered = threading.Event()
        release = threading.Event()

        def _operate(*_args):
            entered.set()
            release.wait(10)
            return {'state': 'off', 'seq': 1, 'session': 'a' * 16}

        self.operate.side_effect = _operate
        # 无论断言是否成功，都要放行阻塞中的指令，避免工作线程悬挂到超时。
        self.addCleanup(release.set)
        return entered, release

    def item(self, port=1, address=5, temperature=31):
        return {'source_id': self.SOURCE, 'replayed': False, 'schema_version': 1,
                'bus': {'port': port, 'baudrate': 9600, 'address': address},
                'values': {'temperature': temperature},
                'quality': {'temperature': 'good'},
                'device_id': f'{self.SOURCE}/modbus/{port}/9600/{address}'}

    def receive(self, item, arrival=None):
        self.rt.receive_sensor(item, self.SOURCE,
                               arrival if arrival is not None else console.now_ms())

    def test_pending_latest_supersedes_older_and_keeps_arrival_order(self):
        """同端点只保留最新值，且更新后落到队尾，不颠倒其余端点的到达顺序。"""
        worker = console.RuleSampleWorker(self.rt)
        worker.running = True  # 只验证投递语义，不启动线程
        worker.submit('2-9600-1', 1_000, {'temperature': 31})
        worker.submit('2-9600-3', 2_000, {'temperature': 31})
        worker.submit('2-9600-1', 3_000, {'temperature': 33})
        pending = worker.pending_snapshot()
        self.assertEqual([item['endpoint'] for item in pending], ['2-9600-3', '2-9600-1'])
        self.assertEqual(pending[-1]['readings'], {'temperature': 33})

    def test_pending_queue_is_bounded_per_endpoint(self):
        """待判定队列有界：超出上限后丢弃最早的端点，不无限堆积。"""
        worker = console.RuleSampleWorker(self.rt)
        worker.running = True
        for address in range(1, 41):
            worker.submit(f'2-9600-{address}', address * 10, {'temperature': 31})
        pending = worker.pending_snapshot()
        self.assertEqual(len(pending), console.PENDING_RULE_SAMPLES)
        self.assertEqual([item['endpoint'] for item in pending][0], '2-9600-9')

    def test_relay_wait_does_not_block_later_samples(self):
        """核心回归：设备回执阻塞时，两个端点的读数仍被接收线程立即更新。"""
        entered, release = self.block_on_command()
        self.rt.start()
        self.receive(self.item(port=2, address=1, temperature=31))
        # 工作线程已取出第一条样本并阻塞在回执等待，接收线程随后仍能立即入库。
        self.assertTrue(entered.wait(5), '工作线程未开始执行第一条样本')
        self.receive(self.item(port=2, address=3, temperature=31))
        sensors = {s['id']: s for s in self.rt.snapshot()['sensors']}
        self.assertEqual(set(sensors), {'2-9600-1', '2-9600-3'})
        self.assertEqual(sensors['2-9600-3']['readings'], {'temperature': 31})
        # 第二条样本留在队列里等待判定，接收线程没有退回同步执行。
        self.assertEqual([item['endpoint'] for item in self.rt.rule_worker.pending_snapshot()],
                         ['2-9600-3'])
        release.set()
        self.assertTrue(self.wait_until(lambda: len(self.rt.rule_events) == 2),
                        '工作线程未在回执释放后继续判定')
        self.assertEqual(self.operate.call_count, 2)
        for event in self.rt.rule_events:
            self.assertTrue(event['ok'])

    def test_latest_value_supersedes_pending_older_values(self):
        """回执阻塞期间，同端点的新值覆盖队列里的旧值，判定只用最新值。"""
        entered, release = self.block_on_command()
        self.rt.start()
        self.receive(self.item(port=2, address=1, temperature=31))  # 先占用工作线程
        self.assertTrue(entered.wait(5), '工作线程未开始执行第一条样本')
        self.receive(self.item(port=2, address=3, temperature=31))
        self.receive(self.item(port=2, address=3, temperature=34))  # 覆盖尚未判定的旧值
        pending = self.rt.rule_worker.pending_snapshot()
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]['readings'], {'temperature': 34})
        release.set()
        self.assertTrue(self.wait_until(lambda: len(self.rt.rule_events) == 2))
        self.assertEqual(self.rt.rule_events[0]['value'], 34)

    def test_endpoint_scoped_rule_only_triggers_bound_endpoint(self):
        """端点绑定在异步路径上保持一致：只对绑定端点下发指令。"""
        self.rt.rules = [console.ConsoleRuntime.clean_rule({
            'id': 'scoped', 'sensor': 'temperature', 'operator': '>=', 'threshold': 30,
            'target': 'fan', 'action': 'off', 'enabled': True, 'sensorId': '2-9600-3'})]
        entered, release = self.block_on_command()
        self.rt.start()
        self.receive(self.item(port=2, address=1, temperature=40))  # 未绑定，不应下发
        self.receive(self.item(port=2, address=3, temperature=31))  # 绑定，应下发
        # 工作线程跳过未绑定端点后，正阻塞在绑定端点的指令上。
        self.assertTrue(entered.wait(5), '工作线程未对绑定端点下发指令')
        self.assertEqual(self.rt.rule_worker.pending_snapshot(), [])
        release.set()
        self.assertTrue(self.wait_until(lambda: len(self.rt.rule_events) == 1))
        self.assertEqual(self.operate.call_count, 1)
        self.assertEqual(self.rt.rule_events[0]['sensorId'], '2-9600-3')

    def test_stale_pending_sample_is_skipped(self):
        """滞留过久的样本不再判定，避免用过期读数触发设备动作。"""
        worker = console.RuleSampleWorker(self.rt, fresh_ms=100)
        worker.start()
        worker.submit('2-9600-1', console.now_ms() - 5_000, {'temperature': 31})
        # 等工作线程真正消费掉这条过期样本，再确认它没有下发指令。
        self.assertTrue(self.wait_until(lambda: not worker.pending_snapshot()))
        self.operate.assert_not_called()
        self.assertEqual(list(self.rt.rule_events), [])
        worker.stop()
        worker.join(2)

    def test_blocking_command_rechecks_expiry_before_next_command(self):
        """一条阻塞指令结束后，若样本已过期，不再下发同批的后续指令。"""
        self.rt.rules = [
            console.ConsoleRuntime.clean_rule({'id': 'hot', 'sensor': 'temperature', 'operator': '>=',
                                               'threshold': 30, 'target': 'fan', 'action': 'off',
                                               'enabled': True}),
            console.ConsoleRuntime.clean_rule({'id': 'humid', 'sensor': 'humidity', 'operator': '>=',
                                               'threshold': 50, 'target': 'fan', 'action': 'off',
                                               'enabled': True})]
        entered, release = self.block_on_command()
        worker = console.RuleSampleWorker(self.rt, fresh_ms=100)
        worker.start()
        arrival = console.now_ms()
        worker.submit('2-9600-1', arrival, {'temperature': 31, 'humidity': 60})
        self.assertTrue(entered.wait(5), '工作线程未开始执行第一条指令')
        # 等到样本在回执等待期间彻底过期，再放行，确保第二次下发前会命中过期检查。
        self.assertTrue(self.wait_until(lambda: console.now_ms() >= arrival + worker.fresh_ms + 50))
        release.set()
        worker.join(3)
        self.assertEqual(self.operate.call_count, 1)
        self.assertEqual(len(self.rt.rule_events), 1)

    def test_stop_clears_pending_and_deactivates_worker(self):
        """关闭时清空待判定样本并停掉工作线程，不再消费后续投递。"""
        entered, release = self.block_on_command()
        self.rt.start()
        self.receive(self.item(port=2, address=1, temperature=31))
        self.assertTrue(entered.wait(5), '工作线程未开始执行第一条样本')
        self.receive(self.item(port=2, address=3, temperature=31))
        self.assertEqual(len(self.rt.rule_worker.pending_snapshot()), 1)
        self.rt.stop()
        self.rt.rule_worker.join(2)
        self.assertEqual(self.rt.rule_worker.pending_snapshot(), [])
        self.assertFalse(self.rt.rule_worker_active)
        self.rt.receive_sensor(self.item(port=2, address=5, temperature=31), self.SOURCE,
                               console.now_ms())
        self.assertEqual(self.rt.rule_worker.pending_snapshot(), [])
        release.set()

    def test_start_launches_rule_worker_before_sensor_subscription(self):
        """工作线程必须先于 MQTT 订阅启动，否则首批样本会被投递时直接丢弃。"""
        order = []
        runtime = console.ConsoleRuntime({'fan': (self.profile, 'fixture-password')},
                                         sensor_config={'topic': 'fixture/telemetry',
                                                        'source': self.SOURCE})
        self.addCleanup(runtime.stopping.set)
        with patch.object(console.ConsoleRuntime, 'watch_relay', lambda self, role: None), \
                patch.object(console.ConsoleRuntime, 'watch_sensors',
                             lambda self: order.append('sensors')), \
                patch.object(console.RuleSampleWorker, 'start', lambda self: order.append('worker')):
            runtime.start()
        self.assertEqual(order, ['worker', 'sensors'])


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

    def test_rule_commands_require_current_automatic_mode(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory)
            platform = console_platform.PlatformStore(state / 'platform')
            server.create_app(self.rt, PASSWORD, platform=platform, state_dir=state)
            mode = self.rt.automation_control
            self.assertIs(mode.get(), True)  # Preserve already enabled rules on the first upgrade.
            self.assertIs(AutomationControl(platform.directory, default=False).get(), True)
            self.rt.devices['fan'].update(connected=True, state='off', seen=console.now_ms())
            self.operate.return_value = {'state': 'off', 'seq': 3, 'session': 'a' * 16}
            old_generation = mode.automatic_generation()
            mode.set(False)
            self.receive(31)
            self.assertEqual(self.rt.snapshot()['sensors'][0]['readings']['temperature'], 31)
            self.operate.assert_not_called()
            mode.set(True)
            self.rt.evaluate_rules(self.rt.rules, {'temperature': 31}, console.now_ms(), generation=old_generation)
            self.operate.assert_not_called()
            self.assertEqual(list(self.rt.rule_events), [])
            self.receive(32)
            self.operate.assert_called_once()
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

    def test_cold_sensor_inventory_is_scoped_without_synthetic_readings(self):
        runtime = console.ConsoleRuntime(self.rt.profiles, sensor_config={'endpoints': [
            {'id': '1-9600-7', 'fields': ['illuminance']},
            {'id': '1-9600-8', 'fields': ['illuminance']},
        ]})
        runtime.assign_owner('sensors', '1-9600-8', 'fixture-child')
        admin = runtime.snapshot()
        child = runtime.snapshot({'admin': False, 'userId': 'fixture-child'})
        self.assertEqual(admin['sensors'], [])
        self.assertEqual(child['sensors'], [])
        self.assertEqual([sensor['id'] for sensor in admin['sensorEndpoints']], ['1-9600-7', '1-9600-8'])
        self.assertEqual([sensor['id'] for sensor in child['sensorEndpoints']], ['1-9600-8'])
        rule = dict(sensor='illuminance', operator='<', threshold=20, target='fan',
                    action='on', enabled=True, sensorId='1-9600-8')
        self.assertEqual(runtime.add_rule(rule)['sensorId'], '1-9600-8')
        with self.assertRaises(ValueError):
            runtime.add_rule(dict(rule, sensor='temperature'))
        with self.assertRaises(ValueError):
            runtime.add_rule(dict(rule, sensorId='1-9600-9'))

    def test_rule_events_record_the_actual_triggering_endpoint(self):
        """回执如实记录触发端点：绑定规则与历史规则均记录实际来源。"""
        self.rt.devices['fan'].update(connected=True, state='off', seen=console.now_ms())
        self.operate.return_value = {'state': 'off', 'seq': 3, 'session': 'a'*16}
        # receive() 的总线 fixture 对应端点 1-9600-5，绑定其它端点的规则不应触发。
        self.rt.rules = [
            console.ConsoleRuntime.clean_rule({
                'id': 'legacy', 'sensor': 'temperature', 'operator': '>=', 'threshold': 30,
                'target': 'fan', 'action': 'off', 'enabled': True}),
            console.ConsoleRuntime.clean_rule({
                'id': 'bound-other', 'sensor': 'temperature', 'operator': '>=', 'threshold': 30,
                'target': 'fan', 'action': 'off', 'enabled': True, 'sensorId': '2-9600-6'}),
            console.ConsoleRuntime.clean_rule({
                'id': 'bound-same', 'sensor': 'temperature', 'operator': '>=', 'threshold': 30,
                'target': 'fan', 'action': 'off', 'enabled': True, 'sensorId': '1-9600-5'}),
        ]
        self.receive(30.5)
        triggered = {event['id']: event for event in self.rt.rule_events}
        self.assertEqual(set(triggered), {'legacy', 'bound-same'})
        self.assertEqual(triggered['legacy']['sensorId'], '1-9600-5')
        self.assertEqual(triggered['bound-same']['sensorId'], '1-9600-5')
        self.assertEqual(self.operate.call_count, 2)


class PlatformApiTest(unittest.TestCase):
    """第四轮平台能力：地图、通知、告警生命周期、场景、用户、审计、Webhook。"""

    def setUp(self):
        self.rt = FakeRuntime()
        self.platform = console_platform.PlatformStore(Path(tempfile.mkdtemp()))
        self.platform.enable_admin_two_factor(recovery_codes=['legacy-platform-api-recovery-code'])
        self.client = server.create_app(self.rt, PASSWORD, platform=self.platform).test_client()
        login_admin(self.client, PASSWORD, self.platform)
        self.csrf = self.client.get('/api/session').get_json()['csrf']

    def post(self, path, body=None):
        return self.client.post(path, json=body if body is not None else {},
                                headers={'Origin': ORIGIN, 'X-Console-CSRF': self.csrf})

    def test_map_and_notification_centre_require_authentication(self):
        anonymous = server.create_app(self.rt, PASSWORD,
                                       platform=console_platform.PlatformStore(Path(tempfile.mkdtemp()))).test_client()
        self.assertEqual(anonymous.get('/api/map').status_code, 401)
        self.assertEqual(anonymous.get('/api/notifications').status_code, 401)
        self.assertEqual(anonymous.get('/api/alerts').status_code, 401)

    def test_alert_lifecycle_moves_through_confirmed_processing_and_resolved(self):
        alert = self.platform.raise_alert('warning', 'sensor-a', '温度超过阈值')
        self.assertEqual(alert['status'], 'new')
        acknowledged = self.post(f"/api/alerts/{alert['id']}/acknowledge", {'note': '已安排处理', 'owner': 'admin'})
        self.assertEqual(acknowledged.status_code, 200)
        self.assertEqual(acknowledged.get_json()['status'], 'acknowledged')
        processing = self.post(f"/api/alerts/{alert['id']}/status", {'status': 'processing'})
        self.assertEqual(processing.get_json()['status'], 'processing')
        resolved = self.post(f"/api/alerts/{alert['id']}/status", {'status': 'resolved'})
        self.assertEqual(resolved.get_json()['status'], 'resolved')
        self.assertTrue(resolved.get_json()['notes'])

    def test_notification_centre_reports_unread_and_marks_read(self):
        self.platform.push_notification('alert', 'warning', '新告警', '设备离线')
        payload = self.client.get('/api/notifications').get_json()
        self.assertEqual(payload['unread'], 1)
        notification_id = payload['items'][0]['id']
        self.assertEqual(self.post(f'/api/notifications/{notification_id}/read').status_code, 200)
        self.assertEqual(self.client.get('/api/notifications').get_json()['unread'], 0)

    def test_scene_creation_validation_and_simulated_test_never_commands_devices(self):
        invalid = self.post('/api/scenes', {'name': ''})
        self.assertEqual(invalid.status_code, 400)
        created = self.post('/api/scenes', {
            'name': '高温启动通风',
            'conditions': [{'kind': 'metric', 'field': 'temperature', 'operator': '>', 'value': 30}],
            'actions': [{'kind': 'device', 'target': 'on', 'device': 'lamp1'}],
            'strategy': {'mode': 'immediate'},
        })
        self.assertEqual(created.status_code, 200)
        scene_id = created.get_json()['id']
        run = self.post(f'/api/scenes/{scene_id}/test')
        self.assertEqual(run.status_code, 200)
        self.assertTrue(run.get_json()['simulated'])
        self.assertNotIn(('command', 'lamp1', 'on'), self.rt.calls)

    def test_user_roles_and_audit_never_expose_password_material(self):
        created = self.post('/api/users', {'name': 'operator1', 'role': 'operator', 'password': 'secret-pass-123'})
        self.assertEqual(created.status_code, 200)
        body = created.get_json()
        self.assertNotIn('password', body)
        self.assertNotIn('passwordHash', body)
        self.assertEqual(body['role'], 'operator')
        roles = self.client.get('/api/users').get_json()['roles']
        self.assertEqual([r['id'] for r in roles],
                         ['admin', 'sub_user', 'viewer', 'operator', 'auditor'])
        self.assertIn('device:control', next(r for r in roles if r['id'] == 'operator')['permissions'])
        self.post('/api/users', {'name': 'admin2', 'role': 'admin', 'password': 'secret-pass-123'})
        audit = self.client.get('/api/audit').get_json()['items']
        self.assertTrue(any(item['action'] == 'user_create' for item in audit))
        self.assertNotIn('secret-pass-123', str(audit))

    def test_webhook_secret_is_masked_and_never_returned_in_clear(self):
        created = self.post('/api/webhooks', {'url': 'https://example.test/hook', 'secret': 'topsecret123'})
        self.assertEqual(created.status_code, 200)
        body = created.get_json()
        self.assertNotIn('secretDigest', body)
        self.assertNotIn('topsecret123', str(body))
        self.assertTrue(body['secretMask'].count('*') > 0)

    def test_anomalies_health_and_reports_expose_readable_facts(self):
        self.assertIn('items', self.client.get('/api/anomalies').get_json())
        self.assertIn('items', self.client.get('/api/health').get_json())
        scheduled = self.post('/api/reports/schedule', {'type': 'daily', 'at': '08:00'})
        self.assertEqual(scheduled.status_code, 200)
        self.assertEqual(scheduled.get_json()['type'], 'daily')
        run = self.post('/api/reports/run', {'type': 'csv', 'range': '24h'})
        self.assertEqual(run.get_json()['status'], '已完成')

    def test_map_payload_carries_optional_location_and_region(self):
        runtime = FakeRuntime(snapshot={
            'now': 1,
            'devices': [{'role': 'lamp1', 'name': '补光灯', 'fresh': True, 'seen': 1,
                          'state': 'on', 'location': {'x': 0.2, 'y': 0.8}, 'region': '温室A'}],
            'sensors': [], 'sensorLink': False, 'sensorsConfigured': False, 'events': [],
        })
        client = server.create_app(runtime, PASSWORD,
                                   platform=console_platform.PlatformStore(Path(tempfile.mkdtemp()))).test_client()
        client.post('/api/login', json={'username': 'admin', 'password': PASSWORD}, headers={'Origin': ORIGIN})
        payload = client.get('/api/map').get_json()
        device = payload['devices'][0]
        self.assertEqual(device['location'], {'x': 0.2, 'y': 0.8})
        self.assertEqual(device['region'], '温室A')
        self.assertEqual(device['status'], 'online')
        self.assertTrue(any(region['id'] == '温室A' for region in payload['regions']))

    def test_device_location_is_optional_and_invalid_coordinates_are_rejected(self):
        runtime = console.ConsoleRuntime({}, sensor_config=None)
        runtime.load_devices(Path(tempfile.mkdtemp()) / 'devices.json')
        with self.assertRaises(ValueError):
            runtime.add_device({
                'role': 'lamp1', 'name': '补光灯', 'host': '127.0.0.1', 'port': 1883,
                'protocol': 'single', 'channel': 'revc/lamp1', 'device_id': 'lamp1',
                'client_id': 'lamp1', 'board_mac': '52:54:00:00:00:01', 'username': 'u',
                'password': 'device-pass-123', 'location': {'x': 4, 'y': 0.5},
            })

    def test_device_without_location_still_appears_in_map(self):
        runtime = FakeRuntime(snapshot={
            'now': 1,
            'devices': [{'role': 'lamp1', 'name': '补光灯', 'fresh': False, 'seen': None,
                          'state': None, 'location': None, 'region': ''}],
            'sensors': [], 'sensorLink': False, 'sensorsConfigured': False, 'events': [],
        })
        client = server.create_app(runtime, PASSWORD,
                                   platform=console_platform.PlatformStore(Path(tempfile.mkdtemp()))).test_client()
        client.post('/api/login', json={'username': 'admin', 'password': PASSWORD}, headers={'Origin': ORIGIN})
        device = client.get('/api/map').get_json()['devices'][0]
        self.assertIsNone(device['location'])
        self.assertEqual(device['status'], 'offline')


if __name__ == '__main__':
    unittest.main()
