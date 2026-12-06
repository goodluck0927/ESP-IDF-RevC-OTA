"""Health inventory isolation and greenhouse strategy permissions."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))

from legacy_admin import login_admin
from platform_store import PlatformStore
from runtime import ConsoleRuntime, now_ms
from server import create_app

ORIGIN = 'http://localhost'
PASSWORD = 'synthetic-ci-password'
HEALTH_ROUTES = {'/api/health': 'role', '/api/r7/health': 'id'}


class HealthAuthorizationTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        directory = Path(temporary.name)
        self.relays = {f'relay{i}' for i in range(1, 8)}
        self.sensor = '1-9600-1'
        self.runtime = ConsoleRuntime({role: ({}, {}) for role in sorted(self.relays)})
        self.runtime.receive_sensor({
            'schema_version': 1, 'source_id': 'fixture', 'replayed': False,
            'device_id': 'fixture/modbus/1/9600/1',
            'bus': {'port': 1, 'baudrate': 9600, 'address': 1},
            'values': {'temperature': 24}, 'quality': {'temperature': 'good'},
        }, 'fixture', now_ms())
        self.platform = PlatformStore(directory / 'platform')
        self.platform.enable_admin_two_factor(recovery_codes=['synthetic-ci-recovery-code'])
        self.app = create_app(self.runtime, PASSWORD, platform=self.platform,
                              state_dir=directory / 'features')
        self.admin = self.app.test_client()
        self.assertEqual(login_admin(self.admin, PASSWORD, self.platform).status_code, 200)
        account = self.platform.add_user({'name': 'fixture-reader', 'role': 'sub_user',
                                          'password': PASSWORD, 'mustChangePassword': False})
        self.reader_id = account['id']
        self.reader = self.app.test_client()
        response = self.reader.post('/api/login', json={'username': 'fixture-reader', 'password': PASSWORD},
                                    headers={'Origin': ORIGIN})
        self.assertEqual(response.status_code, 200, response.get_json())

    def health_items(self, client, path):
        response = client.get(path)
        self.assertEqual(response.status_code, 200, response.get_json())
        return response.get_json()['items']

    def request(self, client, method, path, body=None):
        csrf = client.get('/api/session').get_json()['csrf']
        return client.open(path, method=method, json=body,
                           headers={'Origin': ORIGIN, 'X-Console-CSRF': csrf})

    def test_health_empty_in_both_versions_without_assigned_devices(self):
        for path, id_key in HEALTH_ROUTES.items():
            with self.subTest(path=path):
                self.assertEqual(self.health_items(self.reader, path), [])
                self.assertEqual({item[id_key] for item in self.health_items(self.admin, path)},
                                 self.relays | {self.sensor})

    def test_health_both_versions_limit_inventory_to_assigned_resources(self):
        self.runtime.assign_owner('devices', 'relay1', self.reader_id)
        self.runtime.assign_owner('devices', 'relay2', 'other-account')
        self.runtime.assign_owner('sensors', self.sensor, self.reader_id)
        for path, id_key in HEALTH_ROUTES.items():
            with self.subTest(path=path):
                self.assertEqual({item[id_key] for item in self.health_items(self.reader, path)},
                                 {'relay1', self.sensor})

    def test_strategy_actions_require_publish_permission_before_store_calls(self):
        created = self.request(self.admin, 'POST', '/api/r7/strategies', {
            'name': 'Fixture', 'crop': 'Tomato',
            'targets': {'temperature': {'min': 20, 'max': 28}},
            'actions': [{'kind': 'ventilation', 'deviceRole': 'relay1', 'state': 'on'}],
        })
        self.assertEqual(created.status_code, 200, created.get_json())
        path = '/api/r7/strategies/' + created.get_json()['id']
        operations = self.app.extensions['revc_operations']
        for method, suffix, store_method, body in (
            ('POST', 'publish', 'publish_strategy', {'confirmed': True}),
            ('POST', 'simulate', 'simulate_strategy', {}),
            ('GET', 'conflicts', 'conflicts', None),
        ):
            with self.subTest(suffix=suffix):
                endpoint = f'{path}/{suffix}'
                with patch.object(operations, store_method, wraps=getattr(operations, store_method)) as task:
                    denied = self.request(self.reader, method, endpoint, body)
                    self.assertEqual(denied.status_code, 403, denied.get_json())
                    self.assertEqual(denied.get_json()['code'], 'FORBIDDEN')
                    task.assert_not_called()
                    allowed = self.request(self.admin, method, endpoint, body)
                    self.assertEqual(allowed.status_code, 200, allowed.get_json())
                    task.assert_called_once()
