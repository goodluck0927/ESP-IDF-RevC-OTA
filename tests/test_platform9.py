"""第九轮资源关联、授权范围、迁移与真实数据聚合回归。"""
from copy import deepcopy
from pathlib import Path
import sys
import tempfile
import time
import unittest

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'tools'))
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))
sys.path.insert(0, str(PROJECT / 'tests'))

import platform9
import platform_store
import server
from test_r7_operations import FakeRuntime


ORIGIN = 'http://localhost'
ADMIN_PASSWORD = 'unit-test-admin-pass'
SUB_PASSWORD = 'unit-test-sub-pass'


class Platform9Test(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = Path(self.tmp.name) / 'state'
        self.runtime = FakeRuntime(int(time.time() * 1000))
        self.platform = platform_store.PlatformStore(Path(self.tmp.name) / 'platform')
        self.platform.enable_admin_two_factor(recovery_codes=['r9-test-recovery-code'])
        self.app = server.create_app(self.runtime, ADMIN_PASSWORD, platform=self.platform,
                                     state_dir=self.state)
        self.client = self.app.test_client()
        login = self.login('admin', ADMIN_PASSWORD)
        self.assertEqual(login.status_code, 200)
        if login.get_json().get('twoFactorRequired'):
            login = self.client.post('/api/login/two-factor', json={'code': 'r9-test-recovery-code'},
                                     headers={'Origin': ORIGIN})
            self.assertEqual(login.status_code, 200, login.get_json())
        self.store = self.app.extensions['revc_round9']['platform']

    def tearDown(self):
        self.tmp.cleanup()

    def login(self, username, password):
        return self.client.post('/api/login', json={'username': username, 'password': password},
                                headers={'Origin': ORIGIN})

    def request(self, method, path, body=None, client=None):
        client = client or self.client
        info = client.get('/api/session', headers={'Origin': ORIGIN}).get_json() or {}
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': info.get('csrf', '')}
        return getattr(client, method)(path, json=body, headers=headers)

    def initialize(self):
        return self.request('post', '/api/r9/platform/initialize', {
            'organizationName': '默认组织', 'siteName': '一号温室', 'siteType': 'greenhouse',
        })

    def create_sub_user(self, name, permissions=None):
        return self.request('post', '/api/users', {
            'name': name, 'displayName': name, 'role': 'sub_user', 'password': SUB_PASSWORD,
            'permissions': permissions or [],
        })

    def create_area(self, site_id, name='二区'):
        return self.request('post', '/api/r9/platform/areas', {'siteId': site_id, 'name': name})

    def grant(self, user_id, kind, resource_id, scope='read', expires_at=None):
        return self.request('post', '/api/r9/platform/grants', {
            'userId': user_id, 'kind': kind, 'resourceId': resource_id, 'scope': scope,
            'expiresAt': expires_at if expires_at is not None else int(time.time() * 1000) + 3600_000,
        })

    def account(self, user_id='user-1', permissions=None):
        return {'id': user_id, 'name': user_id, 'role': 'sub_user',
                'permissions': permissions if permissions is not None else ['device:update', 'report:export']}

    def use_account(self, account):
        self.app.extensions['revc_current_account'] = lambda: account

    def test_module_registered_and_anonymous_csrf_gates(self):
        self.assertIn('platform', self.app.extensions['revc_round9'])
        self.assertEqual(self.initialize().status_code, 200)
        response = self.client.post('/api/r9/platform/assets', json={}, headers={'Origin': ORIGIN})
        self.assertEqual(response.status_code, 403)
        self.client.delete_cookie('revc_console')
        response = self.client.get('/api/r9/platform/hierarchy', headers={'Origin': ORIGIN})
        self.assertEqual(response.status_code, 401)
        response = self.client.post('/api/r9/platform/assets', json={}, headers={'Origin': ORIGIN})
        self.assertEqual(response.status_code, 401)

    def test_migration_is_idempotent_and_preserves_owner_and_rollback_snapshot(self):
        created = self.initialize()
        self.assertEqual(created.status_code, 200, created.get_json())
        owners = deepcopy(self.runtime.owners)
        response = self.request('post', '/api/r9/platform/migrate', {'confirmed': True})
        self.assertEqual(response.status_code, 200, response.get_json())
        report = response.get_json()
        self.assertEqual((report['success'], report['failed'], report['skipped'], report['total']), (2, 0, 0, 2))
        self.assertEqual(len(report['checksum']), 64)
        self.assertEqual(len(report['rollbackSnapshot']['changes']), 2)
        self.assertEqual(report['rollbackSnapshot']['beforeAssets'], [])
        self.assertEqual(report['rollbackSnapshot']['originalOwners'], owners)
        self.assertFalse(report['historyMigrated'])
        first_assets = deepcopy(self.store.data['assets'])
        self.assertEqual({row['ownerUserId'] for row in first_assets}, {'user-1', 'user-2'})
        self.assertTrue(all(row['resourceKind'] == 'device' for row in first_assets))
        again = self.request('post', '/api/r9/platform/migrate', {'confirmed': True})
        self.assertEqual(again.status_code, 200)
        self.assertEqual((again.get_json()['success'], again.get_json()['skipped']), (0, 2))
        self.assertEqual(self.store.data['assets'], first_assets)
        self.assertEqual(self.runtime.owners, owners)
        reloaded = platform9.PlatformHierarchyStore(self.state / 'platform9')
        reloaded.load()
        self.assertEqual(reloaded.data['assets'], first_assets)
        overview = self.client.get('/api/r9/platform/overview', headers={'Origin': ORIGIN}).get_json()
        self.assertEqual((overview['totalSites'], overview['totalAreas'], overview['totalDevices']), (1, 1, 2))
        self.assertEqual(overview['visibleDeviceCount'], 2)
        self.assertEqual((overview['sites'][0]['deviceCount'], overview['sites'][0]['onlineCount']), (2, 2))

    def test_overview_uses_only_linked_devices_and_related_alerts(self):
        self.assertEqual(self.initialize().status_code, 200)
        second = self.request('post', '/api/r9/platform/sites', {'name': '空站点', 'type': 'lab'}).get_json()
        site_id = self.store.data['sites'][0]['id']
        area_id = self.store.data['areas'][0]['id']
        self.platform.raise_alert('warning', 'unlinked', '不应计入', owner_user_id='user-1')
        self.platform.raise_alert('critical', 'mine', '关联告警', owner_user_id='user-1')
        self.platform.raise_alert('warning', 'other', '其他设备告警', owner_user_id='user-2')
        overview = self.client.get('/api/r9/platform/overview', headers={'Origin': ORIGIN}).get_json()
        self.assertEqual(overview['totalDevices'], 0)
        self.assertEqual(overview['totalAlerts'], 0)
        self.assertIsNone(overview['sites'][0]['healthScore'])
        self.assertEqual(overview['sites'][0]['healthStatus'], 'unknown')
        empty = next(row for row in overview['sites'] if row['id'] == second['id'])
        self.assertIsNone(empty['healthScore'])
        response = self.request('post', '/api/r9/platform/assets', {
            'resourceKind': 'device', 'resourceId': 'mine', 'siteId': site_id, 'areaId': area_id,
        })
        self.assertEqual(response.status_code, 200, response.get_json())
        overview = self.client.get('/api/r9/platform/overview', headers={'Origin': ORIGIN}).get_json()
        row = next(row for row in overview['sites'] if row['id'] == site_id)
        self.assertEqual((row['deviceCount'], row['onlineCount'], row['onlineRate']), (1, 1, 1))
        self.assertEqual(row['alertCount'], 1)
        self.assertEqual(row['healthScore'], 75)
        self.assertEqual(overview['totalDevices'], 1)
        self.assertEqual(overview['visibleDeviceCount'], 2)
        self.runtime.devices['mine']['connected'] = False
        overview = self.client.get('/api/r9/platform/overview', headers={'Origin': ORIGIN}).get_json()
        self.assertEqual(overview['sites'][0]['onlineCount'], 0)
        self.assertEqual(overview['sites'][0]['onlineRate'], 0)

    def test_comparison_real_series_latest_units_and_missing(self):
        self.assertEqual(self.initialize().status_code, 200)
        site_id = self.store.data['sites'][0]['id']
        area_id = self.store.data['areas'][0]['id']
        path = '/api/r9/platform/comparison?metrics=temperature,humidity,soil'
        response = self.client.get(path, headers={'Origin': ORIGIN})
        self.assertEqual(response.status_code, 200)
        self.assertTrue(all(row['metrics']['temperature']['missing'] for row in response.get_json()['sites']))
        response = self.request('post', '/api/r9/platform/assets', {
            'resourceKind': 'sensor', 'resourceId': 'sensor-1', 'siteId': site_id, 'areaId': area_id,
        })
        self.assertEqual(response.status_code, 200, response.get_json())
        response = self.client.get(path, headers={'Origin': ORIGIN})
        metric = response.get_json()['sites'][0]['metrics']['temperature']
        self.assertEqual((metric['latest'], metric['average'], metric['sampleCount']), (32, 31, 3))
        self.assertFalse(metric['missing'])
        self.assertEqual(metric['unit'], '°C')
        humidity = response.get_json()['sites'][0]['metrics']['humidity']
        self.assertEqual((humidity['latest'], humidity['average'], humidity['sampleCount']), (55, 57.667, 3))
        soil = response.get_json()['sites'][0]['metrics']['soil']
        self.assertTrue(soil['missing'])
        self.assertEqual(soil['sampleCount'], 0)
        self.runtime.snapshot = lambda scope=None: {
            'devices': [], 'sensors': [{'id': 'sensor-1', 'readings': {'temperature': 21}, 'series': {}}],
        }
        metric = self.client.get('/api/r9/platform/comparison?metrics=temperature',
                                 headers={'Origin': ORIGIN}).get_json()['sites'][0]['metrics']['temperature']
        self.assertEqual((metric['latest'], metric['average'], metric['sampleCount']), (21, 21, 1))

    def test_area_grant_restricts_hierarchy_overview_and_comparison(self):
        self.assertEqual(self.initialize().status_code, 200)
        site_id = self.store.data['sites'][0]['id']
        area_id = self.store.data['areas'][0]['id']
        other_area = self.create_area(site_id).get_json()
        for resource_kind, resource_id in (('device', 'mine'), ('sensor', 'sensor-1')):
            self.assertEqual(self.request('post', '/api/r9/platform/assets', {
                'resourceKind': resource_kind, 'resourceId': resource_id,
                'siteId': site_id, 'areaId': area_id,
            }).status_code, 200)
        self.assertEqual(self.request('post', '/api/r9/platform/assets', {
            'resourceKind': 'device', 'resourceId': 'other', 'siteId': site_id, 'areaId': other_area['id'],
        }).status_code, 200)
        self.assertEqual(self.grant('user-1', 'area', area_id).status_code, 200)
        self.use_account(self.account())
        hierarchy = self.client.get('/api/r9/platform/hierarchy', headers={'Origin': ORIGIN}).get_json()
        self.assertEqual([row['id'] for row in hierarchy['sites']], [site_id])
        self.assertEqual([row['id'] for row in hierarchy['areas']], [area_id])
        overview = self.client.get('/api/r9/platform/overview', headers={'Origin': ORIGIN}).get_json()
        self.assertEqual((overview['totalDevices'], overview['sites'][0]['deviceCount']), (1, 1))
        self.assertEqual(overview['sites'][0]['areaCount'], 1)
        comparison = self.client.get('/api/r9/platform/comparison?metrics=temperature',
                                     headers={'Origin': ORIGIN}).get_json()
        self.assertEqual(comparison['sites'][0]['metrics']['temperature']['sampleCount'], 3)
        self.assertTrue(self.store.can_access_site(accounts_scope('user-1'), site_id))
        self.assertTrue(self.store.can_access_area(accounts_scope('user-1'), area_id))
        self.assertFalse(self.store.can_access_area(accounts_scope('user-1'), other_area['id']))
        for row in self.store.data['grants']:
            row['expiresAt'] = 1
        hierarchy = self.client.get('/api/r9/platform/hierarchy', headers={'Origin': ORIGIN}).get_json()
        self.assertEqual(hierarchy['sites'], [])
        self.assertEqual(hierarchy['areas'], [])
        self.assertFalse(self.store.can_access_site(accounts_scope('user-1'), site_id))

    def test_site_grant_sees_whole_site_and_revocation_is_immediate(self):
        self.assertEqual(self.initialize().status_code, 200)
        site_id = self.store.data['sites'][0]['id']
        other_area = self.create_area(site_id).get_json()
        grant = self.grant('user-1', 'site', site_id, 'control')
        self.assertEqual(grant.status_code, 200)
        scope = accounts_scope('user-1')
        self.assertTrue(self.store.can_access_area(scope, other_area['id']))
        self.assertTrue(self.store.can_access_area(scope, self.store.data['areas'][0]['id']))
        self.assertEqual(self.request('delete', '/api/r9/platform/grants/' + grant.get_json()['id'],
                                      {'confirmed': True}).status_code, 200)
        self.assertFalse(self.store.can_access_site(scope, site_id))
        self.assertFalse(self.store.can_access_area(scope, other_area['id']))

    def test_binding_requires_owner_device_update_and_site_manage_scope(self):
        self.assertEqual(self.initialize().status_code, 200)
        site_id = self.store.data['sites'][0]['id']
        area_id = self.store.data['areas'][0]['id']
        other_area = self.create_area(site_id).get_json()
        body = {'resourceKind': 'device', 'resourceId': 'mine', 'siteId': site_id, 'areaId': area_id}
        self.use_account(self.account('user-1', []))
        self.assertEqual(self.request('post', '/api/r9/platform/assets', body).status_code, 403)
        self.use_account(self.account())
        self.assertEqual(self.request('post', '/api/r9/platform/assets', body).status_code, 403)
        self.use_account({'id': 'admin', 'name': 'admin', 'role': 'admin', 'permissions': []})
        self.grant('user-1', 'site', site_id, 'read')
        self.use_account(self.account())
        self.assertEqual(self.request('post', '/api/r9/platform/assets', body).status_code, 403)
        self.use_account({'id': 'admin', 'name': 'admin', 'role': 'admin', 'permissions': []})
        self.grant('user-1', 'area', area_id, 'manage')
        self.use_account(self.account())
        self.assertEqual(self.request('post', '/api/r9/platform/assets', body).status_code, 403)
        self.use_account({'id': 'admin', 'name': 'admin', 'role': 'admin', 'permissions': []})
        self.grant('user-1', 'site', site_id, 'manage')
        self.use_account(self.account())
        self.assertEqual(self.request('post', '/api/r9/platform/assets', body).status_code, 200)
        self.assertEqual(self.request('post', '/api/r9/platform/assets',
                                      dict(body, resourceId='other')).status_code, 404)
        self.use_account({'id': 'admin', 'name': 'admin', 'role': 'admin', 'permissions': []})
        self.grant('user-1', 'area', other_area['id'], 'manage')
        restricted_site = self.request('post', '/api/r9/platform/sites', {'name': '未授权站点', 'type': 'lab'}).get_json()
        restricted_area = self.create_area(restricted_site['id']).get_json()
        self.grant('user-1', 'area', restricted_area['id'], 'manage')
        self.use_account(self.account())
        self.assertEqual(self.request('post', '/api/r9/platform/assets',
                                      dict(body, siteId=restricted_site['id'],
                                           areaId=restricted_area['id'])).status_code, 403)
        self.assertEqual(self.request('post', '/api/r9/platform/assets',
                                      dict(body, areaId=other_area['id'])).status_code, 200)
        self.assertEqual(self.request('delete', '/api/r9/platform/assets/device/mine', {}).status_code, 400)
        self.assertEqual(self.request('delete', '/api/r9/platform/assets/device/mine',
                                      {'confirmed': True}).status_code, 200)
        self.assertEqual(self.store.data['assets'], [])

    def test_grants_are_readable_by_owner_without_user_read_and_cannot_cross_user(self):
        self.assertEqual(self.initialize().status_code, 200)
        user = self.create_sub_user('grant-user', ['field:manage'])
        self.assertEqual(user.status_code, 200, user.get_json())
        user_id = user.get_json()['id']
        self.assertEqual(self.grant(user_id, 'site', self.store.data['sites'][0]['id']).status_code, 200)
        sub = self.app.test_client()
        self.assertEqual(sub.post('/api/login', json={'username': 'grant-user', 'password': SUB_PASSWORD},
                                  headers={'Origin': ORIGIN}).status_code, 200)
        response = sub.get('/api/r9/platform/grants', headers={'Origin': ORIGIN})
        self.assertEqual(response.status_code, 200, response.get_json())
        self.assertEqual([row['userId'] for row in response.get_json()['grants']], [user_id])
        response = sub.get('/api/r9/platform/grants?userId=another-user', headers={'Origin': ORIGIN})
        self.assertEqual(response.status_code, 403)
        admin = self.client.get('/api/r9/platform/grants?userId=' + user_id, headers={'Origin': ORIGIN})
        self.assertEqual(admin.status_code, 200)
        self.assertEqual(admin.get_json()['total'], 1)
        self.use_account(self.account('user-1', []))
        self.assertEqual(self.request('post', '/api/r9/platform/sites', {'name': '越权站点'}).status_code, 403)
        self.assertEqual(self.request('delete', '/api/r9/platform/grants/not-exists',
                                      {'confirmed': True}).status_code, 403)

    def test_invalid_metrics_and_resource_payloads_are_rejected(self):
        self.assertEqual(self.initialize().status_code, 200)
        for query in ('metrics=unknown', 'metrics=' + 'a' * 65, 'metrics=temperature,,humidity',
                      'metrics=temperature,humidity,illuminance,co2,soil,temperature'):
            response = self.client.get('/api/r9/platform/comparison?' + query, headers={'Origin': ORIGIN})
            self.assertEqual(response.status_code, 400, query)
        self.assertEqual(self.request('post', '/api/r9/platform/assets', {
            'resourceKind': 'camera', 'resourceId': 'mine', 'siteId': 'x', 'areaId': 'y',
        }).status_code, 400)
        self.assertEqual(self.request('post', '/api/r9/platform/migrate', {}).status_code, 400)


def accounts_scope(user_id):
    return {'userId': user_id, 'admin': False, 'role': 'sub_user', 'name': user_id}


if __name__ == '__main__':
    unittest.main()
