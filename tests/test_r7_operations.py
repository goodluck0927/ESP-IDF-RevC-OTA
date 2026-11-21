"""第七轮能耗、温室策略与运维接口的独立契约测试。"""
from pathlib import Path
import sys
import tempfile
import unittest

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'tools'))
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))

import operations_store
import platform_store


class FakeRuntime:
    def __init__(self, now):
        self.devices = {
            'mine': {'role': 'mine', 'name': '补光灯', 'state': 'on', 'connected': True, 'seen': now},
            'other': {'role': 'other', 'name': '他人风机', 'state': 'off', 'connected': True, 'seen': now},
        }
        self.profiles = dict(self.devices)
        self.owners = {'mine': 'user-1', 'other': 'user-2'}
        self.events = [
            {'role': 'mine', 'action': 'off', 'at': now - 7200000, 'ok': True},
            {'role': 'mine', 'action': 'on', 'at': now - 3600000, 'ok': True},
        ]
        self.commands = []
        self.now = now

    def owner_of(self, role):
        return self.owners.get(role, '')

    def owner_of_sensor(self, sensor):
        return 'user-1' if sensor == 'sensor-1' else ''

    def command(self, role, action):
        self.commands.append((role, action))

    def snapshot(self, scope=None):
        devices = list(self.devices.values())
        if scope and not scope.get('admin'):
            devices = [device for device in devices if self.owner_of(device['role']) == scope['userId']]
        sensors = []
        if not scope or scope.get('admin') or scope.get('userId') == 'user-1':
            sensors = [{'id': 'sensor-1', 'seen': self.now, 'fresh': True, 'readings': {'temperature': 33, 'humidity': 55},
                        'series': {'temperature': [[self.now - 60000, 30], [self.now - 30000, 31], [self.now, 32]],
                                   'humidity': [[self.now - 60000, 60], [self.now - 30000, 58], [self.now, 55]]}}]
        return {'devices': devices, 'sensors': sensors}


class OperationsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.now = 1795220000000
        self.runtime = FakeRuntime(self.now)
        self.platform = platform_store.PlatformStore(Path(self.tmp.name) / 'platform')
        self.store = operations_store.OperationsStore(Path(self.tmp.name) / 'operations')
        self.store.attach(self.platform, self.runtime)
        self.store.load()
        self.admin = {'userId': 'admin', 'name': 'admin', 'role': 'admin', 'admin': True}
        self.user = {'userId': 'user-1', 'name': 'user-1', 'role': 'sub_user', 'admin': False}
        self.other = {'userId': 'user-2', 'name': 'user-2', 'role': 'sub_user', 'admin': False}

    def tearDown(self):
        self.tmp.cleanup()

    def energy(self, role='mine'):
        return self.store.save_energy_profile(self.admin, {
            'deviceRole': role, 'deviceType': 'led', 'ratedPowerW': 1000,
            'flowLpm': 10, 'energyPrice': 0.8, 'waterPrice': 4,
            'energyBudgetKwh': 0.5, 'waterBudgetL': 100,
        })

    def strategy(self, scope=None, name='高温补风', state='on'):
        return self.store.create_strategy(scope or self.user, {
            'name': name, 'crop': '番茄', 'stage': '开花期', 'region': 'A 区',
            'targets': {'temperature': {'min': 18, 'max': 28}},
            'actions': [{'kind': 'ventilation', 'deviceRole': 'mine', 'state': state}],
            'priority': 60, 'cooldownSeconds': 300,
        })

    def test_usage_uses_real_events_and_marks_estimate(self):
        self.energy()
        summary = self.store.energy_summary(self.admin, self.now - 7200000, self.now)
        row = summary['items'][0]
        self.assertEqual(row['onMs'], 3600000)
        self.assertEqual(row['energyKwh'], 1)
        self.assertEqual(row['waterL'], 600)
        self.assertEqual(row['coverage'], 1)
        self.assertTrue(summary['estimated'])
        self.assertTrue(any(item['reason'] == 'energy_budget' for item in summary['reminders']))

    def test_unknown_usage_is_not_counted_as_on(self):
        self.runtime.events = []
        self.runtime.devices['mine']['state'] = 'unknown'
        self.energy()
        row = self.store.energy_summary(self.admin, self.now - 3600000, self.now)['items'][0]
        self.assertEqual(row['energyKwh'], 0)
        self.assertEqual(row['coverage'], 0)
        self.assertEqual(row['unknownMs'], 3600000)

    def test_subuser_cannot_read_or_change_other_device_profile(self):
        item = self.energy('other')
        self.assertEqual(self.store.energy_payload(self.user)['items'], [])
        with self.assertRaises(PermissionError):
            self.store.find('energy', item['id'], self.user)
        with self.assertRaises(PermissionError):
            self.store.save_energy_profile(self.user, {'deviceRole': 'other', 'ratedPowerW': 1})

    def test_strategy_draft_publish_edit_and_rollback(self):
        item = self.strategy()
        self.assertEqual(item['status'], 'draft')
        self.assertEqual(item['ownerUserId'], 'user-1')
        self.assertEqual(self.store.evaluate_strategy(item, self.user)['status'], 'draft_or_disabled')
        with self.assertRaises(ValueError):
            self.store.publish_strategy(self.user, item['id'])
        published = self.store.publish_strategy(self.user, item['id'], confirmed=True)
        self.assertEqual(published['currentVersion'], 1)
        self.store.update_strategy(self.user, item['id'], {'name': '新草稿', 'targets': {'temperature': {'min': 20, 'max': 24}}})
        restored = self.store.rollback_strategy(self.user, item['id'], 1, confirmed=True)
        self.assertEqual(restored['name'], '高温补风')
        self.assertEqual(restored['status'], 'published')

    def test_simulation_never_calls_real_device(self):
        item = self.strategy()
        result = self.store.simulate_strategy(self.user, item['id'])
        self.assertEqual(result['status'], 'would_execute')
        self.assertTrue(result['draftPreview'])
        self.assertTrue(all(command['status'] == 'preview_only' for command in result['commands']))
        self.assertEqual(self.runtime.commands, [])

    def test_conflicting_published_strategy_is_reported(self):
        first = self.strategy(name='开启')
        self.store.publish_strategy(self.user, first['id'], confirmed=True)
        second = self.strategy(name='关闭', state='off')
        conflicts = self.store.conflicts(self.user, second['id'])
        self.assertEqual(len(conflicts['items']), 1)
        self.assertEqual(conflicts['items'][0]['deviceRole'], 'mine')

    def test_strategy_isolation(self):
        item = self.strategy()
        with self.assertRaises(PermissionError):
            self.store.simulate_strategy(self.other, item['id'])
        self.assertEqual(self.store.strategies_payload(self.other)['items'], [])

    def test_ticket_lifecycle_and_isolation(self):
        item = self.store.save_ticket(self.user, {'title': '检查补光灯', 'deviceRole': 'mine', 'priority': 'high', 'dueAt': self.now - 1})
        self.assertEqual(item['status'], 'pending')
        updated = self.store.save_ticket(self.user, {'status': 'processing', 'assignee': '值班员', 'note': '已到场'}, item['id'])
        self.assertEqual(updated['status'], 'processing')
        self.assertEqual(len(updated['notes']), 1)
        self.assertEqual(self.store.tickets_payload(self.user)['overdue'], 1)
        with self.assertRaises(PermissionError):
            self.store.save_ticket(self.other, {'status': 'resolved'}, item['id'])
        self.assertEqual(self.store.delete_ticket(self.user, item['id'], confirmed=True)['status'], 'closed')

    def test_calibration_records_coefficients_but_does_not_rewrite_sensor(self):
        item = self.store.add_calibration(self.user, {'sensorId': 'sensor-1', 'field': 'temperature', 'rawValue': 24, 'referenceValue': 25})
        self.assertEqual(item['offset'], 1)
        self.assertFalse(self.store.calibrations_payload(self.user)['applied'])
        with self.assertRaises(PermissionError):
            self.store.add_calibration(self.other, {'sensorId': 'sensor-1', 'field': 'temperature', 'rawValue': 1, 'referenceValue': 2})

    def test_analysis_uses_actual_sensor_samples(self):
        analysis = self.store.advanced_analysis(self.user)
        self.assertAlmostEqual(analysis['correlations'][0]['coefficient'], -0.9934)
        self.assertEqual(analysis['correlations'][0]['samples'], 3)
        self.assertEqual(analysis['forecasts'][0]['field'], 'temperature')
        self.assertNotEqual(analysis['correlations'][0]['coefficient'], 0)

    def test_map_dashboard_and_health_are_scoped(self):
        self.store.save_region(self.user, {'name': '育苗区', 'deviceRole': 'mine', 'position': {'x': 20, 'y': 30}})
        self.store.save_dashboard(self.user, {'name': '我的看板', 'widgets': [{'type': 'device', 'deviceRole': 'mine'}]})
        self.assertEqual(len(self.store.map_payload(self.user)['regions']), 1)
        self.assertEqual(self.store.map_payload(self.user)['unmapped'], [])
        self.assertEqual(len(self.store.dashboards_payload(self.user)['items']), 1)
        health = self.store.health_payload(self.user)
        self.assertTrue(all(row['ownerUserId'] == 'user-1' for row in health['items']))
        with self.assertRaises(PermissionError):
            self.store.save_dashboard(self.user, {'name': '非法看板', 'widgets': [{'type': 'device', 'deviceRole': 'other'}]})

    def test_persistent_store_reloads(self):
        item = self.energy()
        reloaded = operations_store.OperationsStore(self.store.directory)
        reloaded.attach(self.platform, self.runtime)
        reloaded.load()
        self.assertEqual(reloaded.energy_payload(self.admin)['items'][0]['id'], item['id'])


if __name__ == '__main__':
    unittest.main()
