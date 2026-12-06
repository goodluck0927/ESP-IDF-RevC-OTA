# -*- coding: utf-8 -*-
"""首轮业务影响测试补缺（2026-12-01 测试活动）。

现有套件已覆盖匿名保护、8 次锁定、2FA 两步、跨账号设备控制 403、
隔离恢复演练与坏备份拒绝（test_monitor_web / test_security_2fa /
test_multi_account / test_maturity10_recovery）。本文件只补两处缺口：

1. /api/alerts 的跨账号可见性——overview 级隔离已有 test_platform9，
   告警列表接口与跨账号确认（acknowledge）无直接断言。
2. 真实备份恢复后的业务对象抽检——隔离演练已证明生产不被写入，
   但未断言「设备归属 + 自动规则」在恢复副本中可读。
"""
from pathlib import Path
import json
import shutil
import sys
import tempfile
import time
import unittest

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'tools'))
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))
sys.path.insert(0, str(PROJECT / 'tests'))

import runtime as console
import governance as governance_module
import platform_store
import security
import server
from legacy_admin import login_admin
from test_r7_operations import FakeRuntime

ORIGIN = 'http://localhost'
PASSWORD = 'unit-test-console-pass'
SUB_PASSWORD = 'unit-test-sub-pass'
BACKUP_PASSWORD = 'unit-test-backup-pass-1234'
ADMIN_SCOPE = {'userId': 'admin', 'name': 'admin', 'admin': True}


class Round1TestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = Path(self.tmp.name) / 'state'
        self.runtime = FakeRuntime(int(time.time() * 1000))
        self.platform = platform_store.PlatformStore(Path(self.tmp.name) / 'platform')
        self.platform.enable_admin_two_factor(recovery_codes=['round1-test-recovery-code'])
        self.app = server.create_app(self.runtime, PASSWORD, platform=self.platform,
                                     state_dir=self.state)
        self.client = self.app.test_client()
        reply = login_admin(self.client, PASSWORD, self.platform)
        self.assertEqual(reply.status_code, 200, reply.get_json())
        self.headers = {'Origin': ORIGIN, 'X-Console-CSRF': reply.get_json()['csrf']}

    def tearDown(self):
        self.tmp.cleanup()

    def request(self, method, path, body=None, headers=None):
        return getattr(self.client, method)(path, json=body, headers=headers or self.headers)

    def create_sub_user(self, name, permissions):
        response = self.request('post', '/api/users', {
            'name': name, 'displayName': name, 'role': 'sub_user',
            'password': SUB_PASSWORD, 'permissions': permissions,
            'mustChangePassword': False,
        })
        self.assertEqual(response.status_code, 200, response.get_json())
        return response.get_json()

    def sub_client(self, name):
        client = self.app.test_client()
        reply = client.post('/api/login', json={'username': name, 'password': SUB_PASSWORD},
                            headers={'Origin': ORIGIN})
        self.assertEqual(reply.status_code, 200, reply.get_json())
        info = client.get('/api/session', headers={'Origin': ORIGIN}).get_json()
        return client, {'Origin': ORIGIN, 'X-Console-CSRF': info.get('csrf', '')}


class Round1AlertVisibilityTest(Round1TestCase):
    """关键告警必须在归属账号下可见，且其他账号无法读取或确认。"""

    def test_alert_is_visible_to_owner_only_and_acknowledge_is_isolated(self):
        alice = self.create_sub_user('round1-alice', ['alert:acknowledge'])
        bob = self.create_sub_user('round1-bob', ['alert:acknowledge'])
        raised = self.platform.raise_alert('critical', 'round1-test', '关键告警：设备异常',
                                           ref='device:round1', owner_user_id=alice['id'])
        self.assertTrue(raised['id'])

        alice_client, alice_headers = self.sub_client('round1-alice')
        alice_alerts = alice_client.get('/api/alerts', headers={'Origin': ORIGIN}).get_json()
        self.assertEqual([item['id'] for item in alice_alerts['items']], [raised['id']])
        self.assertEqual(alice_alerts['items'][0]['ownerUserId'], alice['id'])

        # 其他账号：列表不可见。
        bob_client, bob_headers = self.sub_client('round1-bob')
        bob_alerts = bob_client.get('/api/alerts', headers={'Origin': ORIGIN}).get_json()
        self.assertEqual(bob_alerts['items'], [])

        # 关键失败用例：其他账号跨账号确认同一告警 → 403，且不改变告警状态。
        denied = bob_client.post('/api/alerts/%s/acknowledge' % raised['id'], json={},
                                 headers=bob_headers)
        self.assertEqual(denied.status_code, 403)
        after = self.platform.alerts_payload(ADMIN_SCOPE)['items']
        self.assertEqual(after[0]['status'], 'new')

        # 归属账号确认成功；管理员仍可见全部。
        accepted = alice_client.post('/api/alerts/%s/acknowledge' % raised['id'], json={},
                                     headers=alice_headers)
        self.assertEqual(accepted.status_code, 200, accepted.get_json())
        admin_view = self.client.get('/api/alerts', headers={'Origin': ORIGIN}).get_json()
        self.assertEqual(admin_view['items'][0]['status'], 'acknowledged')


class Round1RestoreSpotCheckTest(Round1TestCase):
    """隔离副本中恢复真实备份后，设备归属与自动规则必须可读。"""

    def setUp(self):
        super().setUp()
        # 用真实 ConsoleRuntime（rules/owners 落盘到状态目录）替换 FakeRuntime，
        # 再重新创建应用，使备份收集能覆盖业务对象文件。平台库放在状态目录内，
        # 与生产布局一致（platform/users.json 属受保护文件，恢复时必须跳过）。
        self.tmp2 = tempfile.TemporaryDirectory()
        self.state = Path(self.tmp2.name) / 'state'
        self.state.mkdir(parents=True, exist_ok=True)
        profile = {'role': 'lamp1'}
        self.runtime = console.ConsoleRuntime(
            {'lamp1': (profile, 'fixture')},
            sensor_config={'endpoints': [{'id': '1-9600-1', 'fields': ['temperature']}]})
        self.runtime.load_devices(self.state / 'devices.json')
        self.runtime.load_rules(self.state / 'rules.json')
        self.runtime.devices['lamp1'].update(connected=True, state='off', seen=console.now_ms())
        self.platform = platform_store.PlatformStore(self.state / 'platform')
        self.platform.enable_admin_two_factor(recovery_codes=['round1-test-recovery-code'])
        self.app = server.create_app(self.runtime, PASSWORD, platform=self.platform,
                                     state_dir=self.state)
        self.client = self.app.test_client()
        reply = login_admin(self.client, PASSWORD, self.platform)
        self.assertEqual(reply.status_code, 200, reply.get_json())
        self.headers = {'Origin': ORIGIN, 'X-Console-CSRF': reply.get_json()['csrf']}

    def tearDown(self):
        self.tmp2.cleanup()
        super().tearDown()

    def test_restored_copy_keeps_device_ownership_and_rule_readable(self):
        # 业务对象：一条自动规则 + 一个账号的设备归属。
        rule = {'sensor': 'temperature', 'operator': '>', 'threshold': 25,
                'target': 'lamp1', 'action': 'on', 'enabled': True}
        created = self.request('post', '/api/rules', rule)
        self.assertEqual(created.status_code, 200, created.get_json())
        owner = self.create_sub_user('round1-owner', [])
        transferred = self.request('post', '/api/devices/lamp1/owner',
                                   {'ownerUserId': owner['id']})
        self.assertEqual(transferred.status_code, 200, transferred.get_json())
        self.assertEqual(transferred.get_json()['ownerUserId'], owner['id'])

        # 真实备份（加密 revbak，收集状态目录全部 JSON，脱敏后落盘）。
        backup = self.request('post', '/api/r7/governance/backups',
                              {'password': BACKUP_PASSWORD})
        self.assertEqual(backup.status_code, 200, backup.get_json())
        file_name = backup.get_json()['file']

        # 隔离副本：把整个状态目录复制到独立目录，用新的 GovernanceStore 恢复。
        isolated = Path(self.tmp2.name) / 'isolated-state'
        shutil.copytree(self.state, isolated)
        store = governance_module.GovernanceStore(isolated / 'governance')
        store.state_root = isolated
        store.load()
        result = store.restore_backup(ADMIN_SCOPE, file_name, BACKUP_PASSWORD, confirmed=True)
        self.assertTrue(result['ok'], result)
        self.assertGreater(len(result['restored']), 0)
        self.assertIn('platform/users.json', result['skipped'])  # 凭据文件受保护不恢复

        # 只读取恢复动作真正写回的文件（受保护文件按设计跳过，不在其中）。
        restored_files = {}
        for relative in result['restored']:
            path = isolated / relative
            if path.suffix == '.json':
                restored_files[relative] = json.loads(path.read_text(encoding='utf-8-sig'))

        def find_rule_files():
            return [content for content in restored_files.values()
                    if isinstance(content, list)
                    and any(isinstance(row, dict) and row.get('target') == 'lamp1'
                            and row.get('threshold') == 25 for row in content)]

        self.assertTrue(find_rule_files(), '恢复副本中未找到自动规则')
        owners = [content for name, content in restored_files.items()
                  if name.endswith('owners.json')]
        self.assertTrue(any(isinstance(content, dict)
                            and content.get('devices', {}).get('lamp1') == owner['id']
                            for content in owners), '恢复副本中未找到设备归属')

        # 恢复写回的文件不得包含口令散列（备份收集时已脱敏）。
        for name, content in restored_files.items():
            self.assertNotIn('passwordHash', json.dumps(content, ensure_ascii=False),
                             '%s 恢复后仍含凭据字段' % name)


if __name__ == '__main__':
    unittest.main()
