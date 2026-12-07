"""第七轮现场作业回归：二维码、扫码隔离、现场照片、巡检状态机与导出。

二维码图形部分使用与第三方编码器逐位比对得到的金样例，
避免编码器被误改后仍能自洽却扫不出来。
"""
from pathlib import Path
import base64
import csv
import io
import json
import atexit
import os
import sys
import tempfile
import unittest
import zlib

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'tools'))
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))

import accounts
import field_ops as fo

# 服务端状态目录指到临时位置，避免测试写进真实部署目录。
_STATE_DIR = tempfile.mkdtemp(prefix='field-ops-test-')
atexit.register(lambda: __import__('shutil').rmtree(_STATE_DIR, ignore_errors=True))
os.environ['CONSOLE_STATE_DIR'] = _STATE_DIR

import platform_store  # noqa: E402  必须在设置状态目录之后导入
import server  # noqa: E402


# ISO/IEC 18004 附录示例的生成多项式系数，用于固定 Reed-Solomon 实现。
RS_GENERATOR_10 = [1, 216, 194, 159, 111, 199, 94, 95, 113, 157, 193]
RS_GENERATOR_16 = [1, 59, 13, 104, 189, 68, 209, 30, 8, 163, 65, 41, 229, 98, 50, 36, 59]

# 与 segno 1.6.6（error=M, mode=byte, micro=False）逐位一致的 v1 矩阵。
GOLDEN_HELLO = (
    '111111101101001111111',
    '100000100110101000001',
    '101110100111101011101',
    '101110101001001011101',
    '101110101000101011101',
    '100000101011001000001',
    '111111101010101111111',
    '000000001111100000000',
    '100010111111011111001',
    '000111001011100101111',
    '101100101011001110010',
    '111001000100011010000',
    '001011100100111000110',
    '000000001110111001011',
    '111111101100110001010',
    '100000100001100100010',
    '101110101001001110101',
    '101110100001100001011',
    '101110100111001111000',
    '100000100100011000000',
    '111111101000111110101',
)

# 已对齐填充字节后，v1-M 的全部 26 个码字（16 数据 + 10 纠错）。
GOLDEN_HELLO_CODEWORDS = [
    0x40, 0x54, 0x84, 0x54, 0xC4, 0xC4, 0xF0, 0xEC, 0x11, 0xEC, 0x11, 0xEC,
    0x11, 0xEC, 0x11, 0xEC, 0x23, 0x73, 0x23, 0x99, 0xEC, 0x08, 0xC9, 0xF7,
    0x37, 0xDF,
]


def make_png(width=48, height=32):
    """构造真实 PNG 字节，不依赖 Pillow，便于验证魔数与文件大小。"""
    def chunk(kind, data):
        body = kind + data
        return len(data).to_bytes(4, 'big') + body + zlib.crc32(body).to_bytes(4, 'big')
    header = width.to_bytes(4, 'big') + height.to_bytes(4, 'big') + bytes([8, 2, 0, 0, 0])
    raw = b''.join(b'\x00' + bytes([30, 60, 40]) * width for _ in range(height))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header)
            + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b''))


PNG_BYTES = make_png()
PNG_B64 = base64.b64encode(PNG_BYTES).decode('ascii')


def scope_for(user_id, role='sub_user', name=''):
    return accounts.scope_of({'id': user_id, 'role': role, 'name': name or user_id})


class QrEncoderTest(unittest.TestCase):
    def test_galois_field_tables_are_inverses(self):
        for value in range(1, 256):
            self.assertEqual(fo._GF_EXP[fo._GF_LOG[value]], value)
        self.assertEqual(fo._gf_mul(0x57, 0x83), 0x31)
        self.assertEqual(fo._gf_mul(0, 123), 0)

    def test_galois_multiply_matches_independent_implementation(self):
        """查表法与逐位移位法互为交叉验证，避免建表错误被自洽掩盖。"""
        def reference(left, right):
            result = 0
            for _ in range(8):
                if right & 1:
                    result ^= left
                right >>= 1
                left <<= 1
                if left & 0x100:
                    left ^= 0x11D
            return result
        for left in (0x01, 0x57, 0x83, 0xC1, 0xFF, 0x02, 0x87):
            for right in (0x01, 0x57, 0x83, 0xC1, 0xFF, 0x02, 0x87):
                self.assertEqual(fo._gf_mul(left, right), reference(left, right),
                                 f'0x{left:02X}*0x{right:02X}')

    def test_reed_solomon_generator_matches_standard_example(self):
        self.assertEqual(fo._rs_generator(10), RS_GENERATOR_10)
        self.assertEqual(fo._rs_generator(16), RS_GENERATOR_16)

    def test_hello_matrix_matches_third_party_encoder(self):
        matrix = fo.qr_matrix('HELLO')
        rendered = tuple(''.join('1' if cell else '0' for cell in row) for row in matrix)
        self.assertEqual(rendered, GOLDEN_HELLO)

    def test_codewords_match_third_party_encoder(self):
        data = fo._qr_encode_data('HELLO', 1)
        self.assertEqual(fo._qr_interleave(data, 1), GOLDEN_HELLO_CODEWORDS)

    def test_byte_aligned_stream_does_not_add_extra_pad_codeword(self):
        """位流已对齐到码字边界时不能额外插入 0x00，否则填充与纠错全错位。"""
        data = fo._qr_encode_data('x' * 40, 3)
        self.assertEqual(len(data), 44)
        self.assertEqual(data[41], 0x80)
        self.assertEqual(data[42], 0xEC)
        self.assertEqual(data[43], 0x11)

    def test_version_selection_covers_long_and_utf8_payloads(self):
        cases = [('a', 1), ('x' * 40, 3), ('y' * 80, 5),
                 ('z' * 120, 7), ('q' * 200, 10), ('温室-01', 1)]
        for text, version in cases:
            with self.subTest(text=text[:8]):
                matrix = fo.qr_matrix(text)
                self.assertEqual(len(matrix), 17 + 4 * version)

    def test_finder_and_timing_patterns(self):
        matrix = fo.qr_matrix('field-ops://device/dev-001')
        size = len(matrix)
        for row, col in ((0, 0), (0, size - 1), (size - 1, 0)):
            self.assertTrue(matrix[row][col])
        for index in range(8, size - 8):
            self.assertEqual(matrix[6][index], index % 2 == 0)
            self.assertEqual(matrix[index][6], index % 2 == 0)
        self.assertTrue(matrix[size - 8][8], '固定暗模块必须为真')

    def test_over_capacity_raises_clear_error(self):
        with self.assertRaises(ValueError) as caught:
            fo.qr_matrix('w' * 250)
        self.assertIn('过长', str(caught.exception))

    def test_svg_is_self_contained_and_escapes_title(self):
        svg = fo.qr_svg('HELLO', title='温室 "A" <一号>')
        self.assertIn('<svg xmlns="http://www.w3.org/2000/svg"', svg)
        self.assertIn('<path fill="#10261d"', svg)
        self.assertIn('viewBox="0 0 232 232"', svg)
        self.assertNotIn('<一号>', svg)
        self.assertIn('&lt;一号&gt;', svg)
        self.assertIn('&quot;A&quot;', svg)


class StoreTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.directory = Path(self.tmp.name)
        self.audits = []
        self.store = fo.FieldOpsStore(self.directory, audit=self.audit)
        self.store.load()
        self.admin = scope_for('admin', 'admin', '管理员')
        self.alice = scope_for('u-alice', 'sub_user', 'alice')
        self.bob = scope_for('u-bob', 'sub_user', 'bob')

    def tearDown(self):
        self.tmp.cleanup()

    def audit(self, actor, action, target, result, source='field_ops', detail=''):
        self.audits.append(dict(actor=actor, action=action, target=target,
                                result=result, source=source, detail=detail))

    def qr_for_alice(self, target='dev-001'):
        return self.store.create_qr({'kind': 'device', 'target': target,
                                     'label': '温室一号补光灯'}, self.alice)

    def task_for_alice(self, **overrides):
        payload = dict(name='夜间巡检', region='一号温室',
                       items=[{'kind': 'led_switch', 'label': '补光灯开关', 'requirePhoto': True},
                              {'kind': 'sensor_reading', 'label': '空气温度', 'expected': '18-30'}])
        payload.update(overrides)
        return self.store.create_task(payload, self.alice)

    def photo_for_alice(self, related_id='dev-001', related_type='device'):
        return self.store.add_photo({
            'relatedType': related_type, 'relatedId': related_id,
            'contentType': 'image/png', 'filename': '现场.png', 'data': PNG_B64,
            'note': '补光灯已关闭', 'tags': ['夜间', '  夜间  ', '巡检'],
            'location': '一号温室 A 区',
        }, self.alice)


class QrStoreTest(StoreTestCase):
    def test_create_qr_binds_owner_and_returns_signed_payload(self):
        record = self.qr_for_alice()
        self.assertEqual(record['ownerUserId'], 'u-alice')
        self.assertIn('field-ops://device/dev-001?q=', record['payload'])
        self.assertIn('&s=', record['payload'])
        self.assertIn('<svg', record['svg'])
        self.assertEqual(self.store.list_qr(self.alice)['total'], 1)
        self.assertEqual(self.store.list_qr(self.admin)['total'], 1)
        self.assertEqual(self.store.list_qr(self.bob)['total'], 0)

    def test_qr_validation_rejects_unknown_kind_and_empty_target(self):
        with self.assertRaises(ValueError):
            self.store.create_qr({'kind': 'unknown', 'target': 'x'}, self.alice)
        with self.assertRaises(ValueError):
            self.store.create_qr({'kind': 'device', 'target': '   '}, self.alice)

    def test_scan_records_actor_and_time(self):
        record = self.qr_for_alice()
        result = self.store.resolve_scan(record['payload'], self.alice, client_id='phone-1')
        self.assertEqual(result['target'], 'dev-001')
        self.assertEqual(result['scan']['scannedBy'], 'alice')
        self.assertEqual(result['scanCount'], 1)
        self.assertIsNotNone(result['lastScanAt'])
        scans = self.store.list_scans(self.alice)
        self.assertEqual(len(scans['items']), 1)
        self.assertEqual(scans['items'][0]['clientId'], 'phone-1')
        self.assertEqual(self.store.list_scans(self.bob)['items'], [])

    def test_scan_tampered_signature_is_rejected(self):
        record = self.qr_for_alice()
        tampered = record['payload'][:-4] + '0000'
        with self.assertRaises(PermissionError):
            self.store.resolve_scan(tampered, self.alice)

    def test_scan_other_users_qr_is_forbidden(self):
        record = self.qr_for_alice()
        with self.assertRaises(PermissionError) as caught:
            self.store.resolve_scan(record['payload'], self.bob)
        self.assertIn('无权', str(caught.exception))

    def test_direct_target_scan_cannot_bypass_isolation(self):
        self.qr_for_alice()
        with self.assertRaises(PermissionError):
            self.store.resolve_scan('field-ops://device/dev-001', self.bob)

    def test_admin_can_scan_and_view_everything(self):
        record = self.qr_for_alice()
        result = self.store.resolve_scan(record['payload'], self.admin)
        self.assertEqual(result['target'], 'dev-001')

    def test_svg_access_is_scoped(self):
        record = self.qr_for_alice()
        self.assertIn('<svg', self.store.qr_svg_for(record['id'], self.alice))
        with self.assertRaises(PermissionError):
            self.store.qr_svg_for(record['id'], self.bob)
        with self.assertRaises(fo.NotFound):
            self.store.qr_svg_for('missing-id', self.alice)

    def test_delete_qr_is_scoped(self):
        record = self.qr_for_alice()
        with self.assertRaises(PermissionError):
            self.store.delete_qr(record['id'], self.bob)
        self.assertTrue(self.store.delete_qr(record['id'], self.alice)['deleted'])
        self.assertEqual(self.store.list_qr(self.alice)['total'], 0)

    def test_offline_batch_is_idempotent_by_client_id(self):
        record = self.qr_for_alice()
        items = [{'clientId': 'offline-1', 'payload': record['payload']},
                 {'clientId': 'offline-2', 'payload': record['payload']}]
        first = self.store.sync_scans(self.alice, items)
        self.assertEqual(len(first['accepted']), 2)
        self.assertEqual(first['duplicated'], [])
        second = self.store.sync_scans(self.alice, items)
        self.assertEqual(len(second['accepted']), 0)
        self.assertEqual(sorted(second['duplicated']), ['offline-1', 'offline-2'])
        self.assertEqual(len(self.store.list_scans(self.alice)['items']), 2)

    def test_offline_batch_reports_rejections_without_failing_batch(self):
        record = self.qr_for_alice()
        items = [{'clientId': 'ok-1', 'payload': record['payload']},
                 {'payload': record['payload']},
                 {'clientId': 'bad-1', 'payload': 'field-ops://device/none'}]
        result = self.store.sync_scans(self.alice, items)
        self.assertEqual(len(result['accepted']), 1)
        self.assertEqual(len(result['rejected']), 2)
        reasons = ' '.join(item['reason'] for item in result['rejected'])
        self.assertIn('clientId', reasons)

    def test_offline_batch_does_not_leak_other_users_targets(self):
        record = self.qr_for_alice()
        result = self.store.sync_scans(self.bob, [{'clientId': 'x', 'payload': record['payload']}])
        self.assertEqual(result['accepted'], [])
        self.assertIn('无权', result['rejected'][0]['reason'])

    def test_signing_key_persists_but_is_never_in_payloads(self):
        record = self.qr_for_alice()
        key_path = self.directory / 'field-signing.key'
        self.assertTrue(key_path.exists())
        secret = key_path.read_bytes()
        self.assertNotIn(secret.hex(), json.dumps(record))
        reopened = fo.FieldOpsStore(self.directory)
        reopened.load()
        self.assertTrue(reopened.unsign(record['id'], 'u-alice',
                                        record['payload'].split('&s=')[1]))
        self.assertEqual(reopened.list_qr(self.alice)['total'], 1)


class PhotoStoreTest(StoreTestCase):
    def test_upload_stores_file_and_metadata(self):
        record = self.photo_for_alice()
        self.assertEqual(record['relatedType'], 'device')
        self.assertEqual(record['contentType'], 'image/png')
        self.assertEqual(record['size'], len(PNG_BYTES))
        self.assertEqual(record['tags'], ['夜间', '巡检'])
        self.assertEqual(len(record['sha256']), 64)
        self.assertNotIn('fileName', record)
        data, mime, filename = self.store.photo_bytes(record['id'], self.alice)
        self.assertEqual(data, PNG_BYTES)
        self.assertEqual(mime, 'image/png')
        self.assertEqual(filename, '现场.png')

    def test_photo_list_is_scoped_and_admin_sees_all(self):
        self.photo_for_alice()
        self.store.add_photo({'relatedType': 'device', 'relatedId': 'dev-bob',
                              'contentType': 'image/png', 'data': PNG_B64}, self.bob)
        self.assertEqual(self.store.list_photos(self.alice)['total'], 1)
        self.assertEqual(self.store.list_photos(self.bob)['total'], 1)
        self.assertEqual(self.store.list_photos(self.admin)['total'], 2)

    def test_photo_rejects_unsupported_type(self):
        with self.assertRaises(ValueError) as caught:
            self.store.add_photo({'relatedType': 'device', 'relatedId': 'd1',
                                  'contentType': 'image/gif', 'filename': 'a.gif',
                                  'data': PNG_B64}, self.alice)
        self.assertIn('JPEG', str(caught.exception))

    def test_photo_rejects_invalid_base64_and_empty_body(self):
        with self.assertRaises(ValueError):
            self.store.add_photo({'relatedType': 'device', 'relatedId': 'd1',
                                  'contentType': 'image/png', 'data': 'not-base64!!'}, self.alice)
        with self.assertRaises(ValueError):
            self.store.add_photo({'relatedType': 'device', 'relatedId': 'd1',
                                  'contentType': 'image/png', 'data': ''}, self.alice)

    def test_photo_rejects_oversized_payload(self):
        big = base64.b64encode(b'\xff\xd8\xff\xe0' + b'0' * (fo.PHOTO_MAX_BYTES + 1)).decode('ascii')
        with self.assertRaises(ValueError) as caught:
            self.store.add_photo({'relatedType': 'device', 'relatedId': 'd1',
                                  'contentType': 'image/jpeg', 'data': big}, self.alice)
        self.assertIn('8MB', str(caught.exception))

    def test_photo_rejects_content_mismatch_with_magic_bytes(self):
        with self.assertRaises(ValueError) as caught:
            self.store.add_photo({'relatedType': 'device', 'relatedId': 'd1',
                                  'contentType': 'image/jpeg', 'filename': 'a.jpg',
                                  'data': PNG_B64}, self.alice)
        self.assertIn('不一致', str(caught.exception))

    def test_photo_requires_known_related_type(self):
        with self.assertRaises(ValueError):
            self.store.add_photo({'relatedType': 'stranger', 'relatedId': 'd1',
                                  'contentType': 'image/png', 'data': PNG_B64}, self.alice)
        with self.assertRaises(ValueError):
            self.store.add_photo({'relatedType': 'device', 'relatedId': '',
                                  'contentType': 'image/png', 'data': PNG_B64}, self.alice)

    def test_soft_delete_hides_from_list_and_blocks_file_access(self):
        record = self.photo_for_alice()
        result = self.store.delete_photo(record['id'], self.alice)
        self.assertTrue(result['deleted'])
        self.assertEqual(self.store.list_photos(self.alice)['total'], 0)
        self.assertEqual(self.store.list_photos(self.admin, include_deleted=True)['total'], 1)
        with self.assertRaises(fo.NotFound):
            self.store.photo_bytes(record['id'], self.alice)
        self.assertTrue((self.directory / 'photos' / f"{record['id']}.png").exists(),
                        '软删除不应立刻抹掉原图，需保留审计线索')

    def test_delete_other_users_photo_is_forbidden(self):
        record = self.photo_for_alice()
        with self.assertRaises(PermissionError):
            self.store.delete_photo(record['id'], self.bob)
        with self.assertRaises(PermissionError):
            self.store.photo_bytes(record['id'], self.bob)

    def test_photo_on_other_users_inspection_item_is_forbidden(self):
        task = self.task_for_alice()
        item_id = task['items'][0]['id']
        with self.assertRaises(PermissionError):
            self.store.add_photo({'relatedType': 'inspection_item', 'relatedId': item_id,
                                  'contentType': 'image/png', 'data': PNG_B64}, self.bob)

    def test_thumbnail_returns_image_or_falls_back_to_original(self):
        record = self.photo_for_alice()
        data, mime, _ = self.store.photo_bytes(record['id'], self.alice, thumb=True)
        # 装了 Pillow 就出 JPEG 缩略图，没装则原样回退，两种都不能报错。
        if data.startswith(b'\xff\xd8\xff'):
            self.assertEqual(mime, 'image/jpeg')
            self.assertTrue(data.endswith(b'\xff\xd9'), 'JPEG 缩略图应当完整')
        else:
            self.assertEqual(data, PNG_BYTES)
            self.assertEqual(mime, 'image/png')


class InspectionStoreTest(StoreTestCase):
    def test_plan_creates_tasks_with_independent_items(self):
        plan = self.store.create_plan({
            'name': '每日巡检', 'period': 'daily', 'region': '一号温室',
            'items': [{'kind': 'photo', 'label': '现场拍照'},
                      {'kind': 'led_switch', 'label': '补光灯状态'}],
        }, self.alice)
        self.assertEqual(plan['period'], 'daily')
        task = self.store.create_task({'planId': plan['id']}, self.alice)
        self.assertEqual(task['name'], '每日巡检')
        self.assertEqual(task['planId'], plan['id'])
        self.assertEqual(task['status'], 'pending')
        self.assertNotEqual(task['items'][0]['id'], plan['items'][0]['id'])
        self.assertEqual(task['items'][0]['requirePhoto'], True)

    def test_plan_validation(self):
        with self.assertRaises(ValueError):
            self.store.create_plan({'name': '', 'items': []}, self.alice)
        with self.assertRaises(ValueError):
            self.store.create_plan({'name': 'x', 'period': 'hourly', 'items': []}, self.alice)
        with self.assertRaises(ValueError):
            self.store.create_plan({'name': 'x', 'period': 'daily', 'items': []}, self.alice)
        with self.assertRaises(ValueError):
            self.store.create_plan({'name': 'x', 'items': [{'kind': 'bad', 'label': 'y'}]}, self.alice)
        with self.assertRaises(ValueError):
            self.store.create_plan({'name': 'x', 'items': [{'kind': 'photo', 'label': ''}]}, self.alice)

    def test_disabled_plan_cannot_create_task(self):
        plan = self.store.create_plan({'name': 'p', 'enabled': False,
                                       'items': [{'kind': 'photo', 'label': 'x'}]}, self.alice)
        with self.assertRaises(ValueError):
            self.store.create_task({'planId': plan['id']}, self.alice)

    def test_state_machine_happy_path(self):
        task = self.task_for_alice()
        for item in task['items']:
            self.store.update_item(task['id'], item['id'],
                                   {'status': 'ok', 'value': '正常'}, self.alice)
        started = self.store.update_task_state(task['id'], 'start', self.alice)
        self.assertEqual(started['status'], 'in_progress')
        paused = self.store.update_task_state(task['id'], 'pause', self.alice)
        self.assertEqual(paused['status'], 'paused')
        resumed = self.store.update_task_state(task['id'], 'resume', self.alice)
        self.assertEqual(resumed['status'], 'in_progress')
        done = self.store.update_task_state(task['id'], 'complete', self.alice)
        self.assertEqual(done['status'], 'done')
        self.assertIsNotNone(done['completedAt'])
        actions = [entry['action'] for entry in done['history']]
        self.assertEqual(actions, ['create', 'start', 'pause', 'resume', 'complete'])

    def test_illegal_transitions_are_rejected(self):
        task = self.task_for_alice()
        with self.assertRaises(ValueError):
            self.store.update_task_state(task['id'], 'pause', self.alice)
        with self.assertRaises(ValueError):
            self.store.update_task_state(task['id'], 'resume', self.alice)
        self.store.update_task_state(task['id'], 'start', self.alice)
        with self.assertRaises(ValueError):
            self.store.update_task_state(task['id'], 'start', self.alice)
        with self.assertRaises(ValueError):
            self.store.update_task_state(task['id'], 'explode', self.alice)

    def test_cancelled_task_is_terminal(self):
        task = self.task_for_alice()
        self.store.update_task_state(task['id'], 'cancel', self.alice)
        with self.assertRaises(ValueError):
            self.store.update_task_state(task['id'], 'start', self.alice)
        with self.assertRaises(ValueError):
            self.store.update_item(task['id'], task['items'][0]['id'],
                                   {'value': 'x'}, self.alice)

    def test_complete_blocked_while_items_pending(self):
        task = self.task_for_alice()
        with self.assertRaises(ValueError) as caught:
            self.store.update_task_state(task['id'], 'complete', self.alice)
        self.assertIn('仍有巡检项未完成', str(caught.exception))

    def test_missing_photo_auto_flag(self):
        task = self.task_for_alice()
        item_id = task['items'][0]['id']
        updated = self.store.update_item(task['id'], item_id,
                                         {'value': '关闭', 'status': 'ok'}, self.alice)
        self.assertEqual(updated['status'], 'missing_photo')
        progress = self.store.task_progress(task['id'], self.alice)
        self.assertEqual(progress['missingPhoto'], 1)

    def test_photo_satisfies_required_item(self):
        task = self.task_for_alice()
        item_id = task['items'][0]['id']
        photo = self.photo_for_alice(related_id=item_id, related_type='inspection_item')
        updated = self.store.update_item(task['id'], item_id,
                                         {'status': 'ok', 'value': '关闭',
                                          'photos': [photo['id']]}, self.alice)
        self.assertEqual(updated['status'], 'ok')
        self.assertEqual(updated['photos'], [photo['id']])

    def test_item_cannot_reference_other_users_photo(self):
        task = self.task_for_alice()
        other = self.store.add_photo({'relatedType': 'device', 'relatedId': 'dev-bob',
                                      'contentType': 'image/png', 'data': PNG_B64}, self.bob)
        with self.assertRaises(PermissionError):
            self.store.update_item(task['id'], task['items'][0]['id'],
                                   {'photos': [other['id']]}, self.alice)

    def test_item_status_and_kind_validation(self):
        task = self.task_for_alice()
        with self.assertRaises(ValueError):
            self.store.update_item(task['id'], task['items'][0]['id'],
                                   {'status': 'whatever'}, self.alice)
        with self.assertRaises(fo.NotFound):
            self.store.update_item(task['id'], 'missing-item', {'value': 'x'}, self.alice)

    def test_out_of_range_item_is_counted(self):
        task = self.task_for_alice()
        self.store.update_item(task['id'], task['items'][1]['id'],
                               {'status': 'out_of_range', 'value': '41.2'}, self.alice)
        progress = self.store.task_progress(task['id'], self.alice)
        self.assertEqual(progress['outOfRange'], 1)
        self.assertEqual(progress['checked'], 1)

    def test_overdue_marks_only_open_tasks_and_is_idempotent(self):
        task = self.task_for_alice(dueAt=fo.now_ms() - 1000)
        done = self.task_for_alice(name='已完成')
        for item in done['items']:
            self.store.update_item(done['id'], item['id'], {'status': 'skipped'}, self.alice)
        self.store.update_task_state(done['id'], 'complete', self.alice)
        self.assertTrue(self.store.mark_overdue())
        self.assertEqual(self.store.get_task(task['id'], self.alice)['status'], 'overdue')
        self.assertEqual(self.store.get_task(done['id'], self.alice)['status'], 'done')
        self.assertFalse(self.store.mark_overdue())
        history = self.store.get_task(task['id'], self.alice)['history']
        self.assertEqual(sum(1 for entry in history if entry['action'] == 'overdue'), 1)

    def test_task_list_scoping_and_filters(self):
        self.task_for_alice()
        self.store.create_task({'name': 'bob 任务', 'region': '二号温室',
                                'items': [{'kind': 'photo', 'label': 'x'}]}, self.bob)
        self.assertEqual(self.store.list_tasks(self.alice)['total'], 1)
        self.assertEqual(self.store.list_tasks(self.bob)['total'], 1)
        self.assertEqual(self.store.list_tasks(self.admin)['total'], 2)
        self.assertEqual(self.store.list_tasks(self.admin, region='二号温室')['total'], 1)
        self.assertEqual(self.store.list_tasks(self.alice, status='cancelled')['total'], 0)

    def test_task_detail_is_scoped(self):
        task = self.task_for_alice()
        with self.assertRaises(PermissionError):
            self.store.get_task(task['id'], self.bob)
        with self.assertRaises(fo.NotFound):
            self.store.get_task('missing-task', self.alice)
        with self.assertRaises(PermissionError):
            self.store.update_task_state(task['id'], 'start', self.bob)

    def test_plan_delete_is_scoped(self):
        plan = self.store.create_plan({'name': 'p',
                                       'items': [{'kind': 'photo', 'label': 'x'}]}, self.alice)
        with self.assertRaises(PermissionError):
            self.store.delete_plan(plan['id'], self.bob)
        self.assertTrue(self.store.delete_plan(plan['id'], self.alice)['deleted'])

    def test_audit_trail_covers_sensitive_actions(self):
        self.qr_for_alice()
        self.photo_for_alice()
        task = self.task_for_alice()
        self.store.update_task_state(task['id'], 'start', self.alice)
        self.store.export_csv(task['id'], self.alice)
        actions = [entry['action'] for entry in self.audits]
        for expected in ('field.qr.create', 'field.photo.upload',
                         'field.task.create', 'field.task.start', 'field.task.export_csv'):
            self.assertIn(expected, actions)


class ExportTest(StoreTestCase):
    def test_csv_is_bom_utf8_and_contains_item_rows(self):
        task = self.task_for_alice()
        self.store.update_item(task['id'], task['items'][0]['id'],
                               {'value': '关闭', 'note': '灯泡老化'}, self.alice)
        raw = self.store.export_csv(task['id'], self.alice)
        self.assertTrue(raw.startswith(b'\xef\xbb\xbf'))
        text = raw.decode('utf-8-sig')
        rows = list(csv.reader(io.StringIO(text)))
        self.assertIn('巡检任务', rows[0])
        self.assertIn('夜间巡检', rows[0])
        self.assertIn(fo.INSPECTION_CSV_HEADER, rows)
        flat = '\n'.join(','.join(row) for row in rows)
        self.assertIn('补光灯开关', flat)
        self.assertIn('missing_photo', flat)
        self.assertIn('灯泡老化', flat)

    def test_pdf_is_multi_object_document_with_cjk_font(self):
        task = self.task_for_alice()
        pdf = self.store.export_pdf(task['id'], self.alice)
        self.assertTrue(pdf.startswith(b'%PDF-1.4'))
        self.assertTrue(pdf.rstrip().endswith(b'%%EOF'))
        self.assertIn(b'/Type /Catalog', pdf)
        self.assertIn(b'/UniGB-UCS2-H', pdf)
        self.assertIn(b'/STSong-Light', pdf)
        self.assertIn(b'startxref', pdf)
        # 中文必须以 UTF-16BE 十六进制串出现，不能退化成占位符。
        expected = ('<' + (b'\xfe\xff' + '巡检任务：夜间巡检'.encode('utf-16-be')).hex() + '>').encode()
        self.assertIn(expected, pdf)

    def test_pdf_paginates_long_task(self):
        pdf = fo.build_pdf([f'第 {index} 行' for index in range(120)], title='分页')
        self.assertEqual(pdf.count(b'/Type /Page '), 3)
        self.assertIn(b'/Count 3', pdf)

    def test_export_is_scoped(self):
        task = self.task_for_alice()
        with self.assertRaises(PermissionError):
            self.store.export_csv(task['id'], self.bob)
        with self.assertRaises(PermissionError):
            self.store.export_pdf(task['id'], self.bob)
        self.assertTrue(self.store.export_csv(task['id'], self.admin))


class ApiRuntime:
    """最小运行时：现场作业接口不依赖设备数据，这里只保留装配所需的形状。"""

    def __init__(self):
        self.profiles = set()
        self.devices = {}

    def snapshot(self, scope=None):
        return {'now': 0, 'devices': [], 'sensors': [], 'sensorLink': False,
                'sensorsConfigured': False, 'events': []}

    def rules_payload(self):
        return {'rules': [], 'error': None, 'events': []}

    def owner_of(self, role):
        return ''


ORIGIN = 'http://localhost'
ADMIN_PASSWORD = 'unit-test-field-admin'
SUB_PASSWORD = 'unit-test-field-sub'


class FieldOpsApiTest(unittest.TestCase):
    """走真实 server.create_app，验证第七轮装配路径与权限闸门。"""

    def setUp(self):
        self.platform = platform_store.PlatformStore(Path(_STATE_DIR) / 'platform')
        self.platform.enable_admin_two_factor(recovery_codes=['legacy-field-ops-recovery-code'])
        self.platform.load()
        self.client = server.create_app(ApiRuntime(), ADMIN_PASSWORD,
                                       platform=self.platform).test_client()
        self.assertEqual(self.login('admin', ADMIN_PASSWORD).status_code, 200)

    def tearDown(self):
        self.client.delete_cookie('revc_console')

    def login(self, username, password):
        if username == 'admin':
            from legacy_admin import login_admin
            return login_admin(self.client, password, self.platform)
        return self.client.post('/api/login', json={'username': username, 'password': password},
                                headers={'Origin': ORIGIN})

    def session_info(self):
        return self.client.get('/api/session', headers={'Origin': ORIGIN}).get_json()

    def post(self, path, body):
        info = self.session_info()
        headers = {'Origin': ORIGIN, 'X-Console-CSRF': info.get('csrf', '')}
        return self.client.post(path, json=body, headers=headers)

    def get(self, path):
        return self.client.get(path, headers={'Origin': ORIGIN})

    def make_sub_user(self, name, permissions):
        response = self.post('/api/users', {'name': name, 'displayName': name,
                                            'role': 'sub_user', 'password': SUB_PASSWORD,
                                            'permissions': permissions})
        self.assertEqual(response.status_code, 200, response.get_json())
        return response.get_json()['id']

    def login_sub_user(self, name):
        self.client.delete_cookie('revc_console')
        self.assertEqual(self.login(name, SUB_PASSWORD).status_code, 200)
        changed = self.post('/api/me/password', {'currentPassword': SUB_PASSWORD,
                                                 'password': 'changed-field-pass'})
        self.assertEqual(changed.status_code, 200, changed.get_json())
        self.client.delete_cookie('revc_console')
        self.assertEqual(self.login(name, 'changed-field-pass').status_code, 200)

    def test_module_is_registered_by_round7_assembly(self):
        modules = server.create_app(ApiRuntime(), ADMIN_PASSWORD,
                                    platform=self.platform).extensions.get('revc_round7_modules', {})
        self.assertIn('field_ops', modules)
        self.assertIsNotNone(modules['field_ops'])

    def test_qr_lifecycle_over_http(self):
        created = self.post('/api/field-ops/qr', {'kind': 'device', 'target': 'dev-http',
                                                   'label': '一号温室补光灯'})
        self.assertEqual(created.status_code, 200, created.get_json())
        payload = created.get_json()
        self.assertIn('payload', payload)
        listed = self.get('/api/field-ops/qr').get_json()
        self.assertGreaterEqual(listed['total'], 1)
        svg = self.get(f"/api/field-ops/qr/{payload['id']}.svg")
        self.assertEqual(svg.status_code, 200)
        self.assertEqual(svg.mimetype, 'image/svg+xml')
        self.assertIn('<svg', svg.get_data(as_text=True))
        scanned = self.post('/api/field-ops/scan', {'payload': payload['payload'],
                                                    'clientId': 'phone-http'})
        self.assertEqual(scanned.status_code, 200, scanned.get_json())
        self.assertEqual(scanned.get_json()['target'], 'dev-http')
        removed = self.client.delete(f"/api/field-ops/qr/{payload['id']}",
                                     json={},
                                     headers={'Origin': ORIGIN,
                                              'X-Console-CSRF': self.session_info().get('csrf', '')})
        self.assertEqual(removed.status_code, 200)

    def test_write_without_permission_is_forbidden(self):
        # 子用户默认没有 field:manage，任何现场作业写操作都必须被服务端拒绝。
        self.make_sub_user('no-field-user', ['device:control'])
        self.login_sub_user('no-field-user')
        response = self.post('/api/field-ops/qr', {'kind': 'device', 'target': 'dev-x'})
        self.assertEqual(response.status_code, 403)
        payload = response.get_json()
        self.assertEqual(payload.get('code'), 'FORBIDDEN')
        # 拒绝文案与 server.require_perm 一致，不得回传权限名或中文标签。
        self.assertEqual(payload.get('error'), '无权执行该操作，请联系管理员开通权限。')
        self.assertNotIn('field:manage', payload['error'])
        self.assertNotIn('现场作业、摄像头与运维管理', payload['error'])
        with self.platform.lock:
            audit = list(self.platform.audit)
        self.assertTrue(any(
            item.get('actor') == 'no-field-user'
            and item.get('action') == 'permission_denied'
            and item.get('target') == 'field:manage'
            and item.get('result') == 'denied'
            and item.get('source') == '/api/field-ops/qr'
            for item in audit))

    def test_granted_sub_user_can_still_create_qr(self):
        self.make_sub_user('granted-field-user', ['field:manage'])
        self.login_sub_user('granted-field-user')
        created = self.post('/api/field-ops/qr', {'kind': 'device', 'target': 'dev-granted'})
        self.assertEqual(created.status_code, 200, created.get_json())
        self.assertEqual(created.get_json()['target'], 'dev-granted')

    def test_sub_user_cannot_read_other_users_qr(self):
        self.make_sub_user('owner-user', ['field:manage'])
        self.make_sub_user('other-user', ['field:manage'])
        self.login_sub_user('owner-user')
        created = self.post('/api/field-ops/qr', {'kind': 'device', 'target': 'dev-owner'})
        self.assertEqual(created.status_code, 200, created.get_json())
        payload = created.get_json()
        self.client.delete_cookie('revc_console')
        self.login_sub_user('other-user')
        self.assertEqual(self.get('/api/field-ops/qr').get_json()['total'], 0)
        blocked = self.post('/api/field-ops/scan', {'payload': payload['payload']})
        self.assertEqual(blocked.status_code, 403)
        self.assertIn('无权', blocked.get_json()['error'])

    def test_photo_upload_and_download_over_http(self):
        created = self.post('/api/field-ops/photos', {
            'relatedType': 'device', 'relatedId': 'dev-http',
            'contentType': 'image/png', 'filename': '现场.png', 'data': PNG_B64,
        })
        self.assertEqual(created.status_code, 200, created.get_json())
        photo_id = created.get_json()['id']
        listed = self.get('/api/field-ops/photos?relatedId=dev-http').get_json()
        self.assertGreaterEqual(listed['total'], 1)
        original = self.get(f'/api/field-ops/photos/{photo_id}/file')
        self.assertEqual(original.status_code, 200)
        self.assertEqual(original.mimetype, 'image/png')
        self.assertEqual(original.get_data(), PNG_BYTES)

    def test_inspection_flow_and_exports_over_http(self):
        plan = self.post('/api/field-ops/inspection/plans', {
            'name': 'HTTP 巡检', 'period': 'daily',
            'items': [{'kind': 'led_switch', 'label': '补光灯', 'requirePhoto': True}]})
        self.assertEqual(plan.status_code, 200, plan.get_json())
        task = self.post('/api/field-ops/inspection/tasks', {'planId': plan.get_json()['id']})
        self.assertEqual(task.status_code, 200, task.get_json())
        task_id = task.get_json()['id']
        started = self.post(f'/api/field-ops/inspection/tasks/{task_id}/state', {'action': 'start'})
        self.assertEqual(started.status_code, 200, started.get_json())
        self.assertEqual(started.get_json()['status'], 'in_progress')
        detail = self.get(f'/api/field-ops/inspection/tasks/{task_id}').get_json()
        self.assertIn('progress', detail)
        self.assertEqual(detail['progress']['total'], 1)
        csv_response = self.get(f'/api/field-ops/inspection/tasks/{task_id}/export.csv')
        self.assertEqual(csv_response.status_code, 200)
        self.assertTrue(csv_response.get_data().startswith(b'\xef\xbb\xbf'))
        pdf_response = self.get(f'/api/field-ops/inspection/tasks/{task_id}/export.pdf')
        self.assertEqual(pdf_response.status_code, 200)
        self.assertTrue(pdf_response.get_data().startswith(b'%PDF'))

    def test_export_requires_report_permission(self):
        self.make_sub_user('export-user', ['field:manage'])
        self.login_sub_user('export-user')
        task = self.post('/api/field-ops/inspection/tasks', {
            'name': '导出校验', 'items': [{'kind': 'photo', 'label': '拍照'}]})
        self.assertEqual(task.status_code, 200, task.get_json())
        task_id = task.get_json()['id']
        denied = self.get(f'/api/field-ops/inspection/tasks/{task_id}/export.csv')
        self.assertEqual(denied.status_code, 403)
        self.assertEqual(denied.get_json().get('code'), 'FORBIDDEN')

    def test_unknown_task_returns_404(self):
        response = self.get('/api/field-ops/inspection/tasks/missing-id')
        self.assertEqual(response.status_code, 404)
        self.assertEqual(response.get_json().get('code'), 'NOT_FOUND')

    def test_bad_input_returns_400(self):
        response = self.post('/api/field-ops/qr', {'kind': 'nope', 'target': 'x'})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.get_json().get('code'), 'BAD_REQUEST')


if __name__ == '__main__':
    unittest.main()
