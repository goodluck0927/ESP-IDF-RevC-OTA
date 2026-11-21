"""第八轮视觉媒体模块：SHA-256 校验、短期授权链接、保留策略与存储不足有序处理。"""
from pathlib import Path
import base64
import hashlib
import sys
import tempfile
import unittest
import zlib

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'tools'))
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))

import accounts
import field_ops
import vision
from vision_media import MediaSigner, VisionMedia

DAY_MS = 24 * 60 * 60 * 1000


def make_png(width=16, height=12):
    """构造真实 PNG 字节，不依赖 Pillow。"""
    def chunk(kind, data):
        body = kind + data
        return len(data).to_bytes(4, 'big') + body + zlib.crc32(body).to_bytes(4, 'big')

    header = width.to_bytes(4, 'big') + height.to_bytes(4, 'big') + bytes([8, 2, 0, 0, 0])
    raw = b''.join(b'\x00' + bytes([30, 60, 40]) * width for _ in range(height))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header)
            + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b''))


PNG_BYTES = make_png()
CLIP_BYTES = b'\x00\x00\x00\x18ftypmp42-synthetic-clip-bytes'


def scope_for(user_id, role='sub_user', name=''):
    return accounts.scope_of({'id': user_id, 'role': role, 'name': name or user_id})


class FakePlatform:
    """最小平台替身：只记录审计条目，便于断言审计口径。"""

    def __init__(self, sink):
        self.sink = sink

    def record_audit(self, actor, action, target, result='success', source='', detail=''):
        entry = {'actor': actor, 'action': action, 'target': target, 'result': result,
                 'source': source, 'detail': detail}
        self.sink.append(entry)
        return entry


class MediaSignerTest(unittest.TestCase):
    def setUp(self):
        self.clock = 1800000000000
        self.signer = MediaSigner(b'unit-test-media-signing-key-32-bytes',
                                  now_ms=lambda: self.clock)

    def test_issue_and_verify_return_signed_claims(self):
        token = self.signer.issue('photo-123', 'user-alice')
        self.assertEqual(self.signer.verify(token), {
            'resourceId': 'photo-123', 'ownerUserId': 'user-alice',
            'expiresAt': self.clock + 300000})

    def test_expired_token_is_rejected(self):
        token = self.signer.issue('photo-123', 'user-alice', ttl_seconds=30)
        self.clock += 30001
        with self.assertRaises(PermissionError):
            self.signer.verify(token)

    def test_tampered_signature_is_rejected(self):
        token = self.signer.issue('photo-123', 'user-alice')
        payload, signature = token.rsplit('.', 1)
        replacement = ('0' if signature[0] != '0' else '1') + signature[1:]
        with self.assertRaises(PermissionError):
            self.signer.verify(f'{payload}.{replacement}')

    def test_owner_claim_cannot_be_swapped(self):
        token = self.signer.issue('photo-123', 'user-alice')
        expires_at = self.signer.verify(token)['expiresAt']
        forged = self.signer.token_at('photo-123', 'user-bob', expires_at)
        with self.assertRaises(PermissionError):
            self.signer.verify_for(forged, 'user-alice')
        # 同一资源按另一归属重新签发的令牌不能冒充原令牌的 owner。
        self.assertNotEqual(forged, token)

    def test_ttl_must_be_between_30_and_3600_seconds(self):
        for ttl in (0, 29, 3601, -1):
            with self.subTest(ttl=ttl), self.assertRaises(ValueError):
                self.signer.issue('photo-123', 'user-alice', ttl_seconds=ttl)


class MediaTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.directory = Path(self.tmp.name)
        self.audits = []
        self.store = vision.VisionStore(self.directory)
        self.store.attach(FakePlatform(self.audits), None)
        self.store.load()
        self.media = VisionMedia(self.store)
        self.admin = scope_for('admin', 'admin', '管理员')
        self.alice = scope_for('u-alice', 'sub_user', 'alice')
        self.bob = scope_for('u-bob', 'sub_user', 'bob')
        (self.directory / 'media').mkdir(parents=True, exist_ok=True)

    def tearDown(self):
        self.tmp.cleanup()

    # ---------- 辅助 ----------
    def add_event(self, scope=None, **overrides):
        payload = {'category': 'flame', 'status': 'detected', 'riskLevel': 'low'}
        payload.update(overrides)
        return self.store.add_event(scope or self.alice, payload)

    def write_media(self, name, data):
        target = self.directory / 'media' / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        return target

    def register(self, scope=None, **overrides):
        payload = {'kind': 'snapshot', 'path': 'media/sample.png',
                   'contentType': 'image/png'}
        payload.update(overrides)
        return self.media.register(scope or self.alice, payload)
class RegisterTest(MediaTestCase):
    def test_field_ops_key_is_reused_even_when_local_key_exists(self):
        field = field_ops.FieldOpsStore(self.directory)
        field.load()
        self.store.field_ops = field
        local_key = b'local-only-vision-media-key-32-bytes'
        (self.directory / 'vision-media-signing.key').write_bytes(local_key)
        self.assertEqual(self.media.signing_key, field.signing_key)
        self.assertNotEqual(self.media.signing_key, local_key)

        event = self.add_event()
        self.write_media('sample.png', PNG_BYTES)
        record = self.register(eventId=event['id'])
        token = self.media.issue_link(self.alice, record['id'])['token']
        shared_signer = MediaSigner(store=field, directory=self.directory,
                                    now_ms=vision.now_ms)
        claims = shared_signer.verify(token)
        self.assertEqual(claims['resourceId'], record['id'])
        self.assertEqual(claims['ownerUserId'], 'u-alice')

    def test_register_records_real_size_and_sha256(self):
        event = self.add_event()
        self.write_media('sample.png', PNG_BYTES)
        record = self.register(eventId=event['id'])
        self.assertEqual(record['sha256'], hashlib.sha256(PNG_BYTES).hexdigest())
        self.assertEqual(record['sizeBytes'], len(PNG_BYTES))
        self.assertEqual(record['contentType'], 'image/png')
        self.assertEqual(record['kind'], 'snapshot')
        self.assertEqual(record['eventId'], event['id'])
        self.assertEqual(record['ownerUserId'], 'u-alice')
        self.assertEqual(record['retentionDays'], 7)
        self.assertIn(record['id'], [row['id'] for row in self.store.data['event_media']])

    def test_register_persists_to_disk(self):
        event = self.add_event()
        self.write_media('sample.png', PNG_BYTES)
        record = self.register(eventId=event['id'])
        saved = (self.directory / 'vision-event-media.json').read_text(encoding='utf-8')
        self.assertIn(record['id'], saved)
        self.assertIn(record['sha256'], saved)

    def test_register_rejects_unknown_kind_and_missing_file(self):
        with self.assertRaises(ValueError):
            self.register(kind='nope')
        with self.assertRaises(LookupError):
            self.register(path='media/not-there.png')

    def test_register_rejects_foreign_or_unknown_event(self):
        alice_event = self.add_event(self.alice)
        with self.assertRaises(PermissionError):
            self.register(self.bob, eventId=alice_event['id'])
        with self.assertRaises(LookupError):
            self.register(eventId='no-such-event')

    def test_register_accepts_inline_base64_payload(self):
        event = self.add_event()
        record = self.media.register(self.alice, {
            'eventId': event['id'], 'kind': 'thumbnail', 'contentType': 'image/png',
            'data': base64.b64encode(PNG_BYTES).decode('ascii')})
        self.assertEqual(record['sha256'], hashlib.sha256(PNG_BYTES).hexdigest())
        self.assertTrue((self.directory / record['path']).is_file())

    def test_register_rejects_path_outside_allowed_root(self):
        with self.assertRaises(ValueError):
            self.register(path='../../etc/passwd')

    def test_sha256_of_missing_file_raises_lookup_error(self):
        with self.assertRaises(LookupError):
            self.media.sha256_of('media/missing.png')
        self.write_media('sample.png', PNG_BYTES)
        self.assertEqual(self.media.sha256_of('media/sample.png'),
                         hashlib.sha256(PNG_BYTES).hexdigest())

    def test_signing_key_is_persisted_locally_and_not_hardcoded(self):
        key = self.media.signing_key
        self.assertGreaterEqual(len(key), 32)
        key_file = self.directory / 'vision-media-signing.key'
        self.assertTrue(key_file.is_file())
        self.assertEqual(key_file.read_bytes(), key)
        source = (PROJECT / 'apps' / 'monitor-web' / 'vision_media.py').read_text(encoding='utf-8')
        self.assertNotIn(key.hex(), source)


class LinkTest(MediaTestCase):
    def setUp(self):
        super().setUp()
        self.event = self.add_event()
        self.write_media('sample.png', PNG_BYTES)
        self.record = self.register(eventId=self.event['id'])

    def test_issue_link_returns_short_lived_signed_url(self):
        link = self.media.issue_link(self.alice, self.record['id'])
        self.assertEqual(link['mediaId'], self.record['id'])
        self.assertIn(link['token'], link['url'])
        self.assertTrue(link['url'].startswith('/api/r8/vision/media/'))
        self.assertGreater(link['expiresAt'], 0)
        self.assertLessEqual(link['expiresAt'] - vision.now_ms(), 300 * 1000)
        verified = self.media.verify_token(link['token'])
        self.assertEqual(verified['mediaId'], self.record['id'])
        self.assertEqual(verified['ownerUserId'], 'u-alice')

    def test_ttl_must_stay_within_30_to_3600_seconds(self):
        for ttl in (29, 3601, 0, -10):
            with self.assertRaises(ValueError):
                self.media.issue_link(self.alice, self.record['id'], ttl_seconds=ttl)
        self.assertEqual(self.media.issue_link(self.alice, self.record['id'], 30)['ttlSeconds'], 30)
        self.assertEqual(self.media.issue_link(self.alice, self.record['id'], 3600)['ttlSeconds'], 3600)

    def test_token_is_bound_to_media_owner_and_expiry(self):
        link = self.media.issue_link(self.alice, self.record['id'])
        claims = self.media.verify_token(link['token'])
        media_id = claims['mediaId']
        expires_at = claims['expiresAt']
        signature = link['token'].rsplit('.', 1)[1]
        forged_owner = self.media.token_at(media_id, 'u-bob', expires_at)
        with self.assertRaises(PermissionError):
            self.media.verify_token(forged_owner)
        forged_media = self.media.token_at('0' * 12, 'u-alice', expires_at)
        with self.assertRaises(PermissionError):
            self.media.verify_token(forged_media)
        with self.assertRaises(PermissionError):
            self.media.verify_token(f'{media_id}.{expires_at}.{"0" * 64}')
        with self.assertRaises(PermissionError):
            self.media.verify_token('not-a-token')

    def test_expired_token_is_rejected(self):
        expired_at = vision.now_ms() - 1000
        token = self.media.token_at(self.record['id'], 'u-alice', expired_at)
        with self.assertRaises(PermissionError):
            self.media.verify_token(token)

    def test_legacy_three_part_token_still_verifies(self):
        token = self.media.legacy_token_at(self.record['id'], 'u-alice',
                                           vision.now_ms() + 30000)
        self.assertEqual(self.media.verify_token(token)['mediaId'], self.record['id'])

    def test_read_media_requires_valid_token(self):
        with self.assertRaises(PermissionError):
            self.media.read_media(self.alice, self.record['id'])
        link = self.media.issue_link(self.alice, self.record['id'])
        data, content_type, filename = self.media.read_media(self.alice, self.record['id'],
                                                             token=link['token'])
        self.assertEqual(data, PNG_BYTES)
        self.assertEqual(content_type, 'image/png')
        self.assertEqual(filename, 'sample.png')

    def test_read_media_rejects_other_users_media(self):
        with self.assertRaises(PermissionError):
            self.media.read_media(self.bob, self.record['id'], token='x.y.z')
        with self.assertRaises(PermissionError):
            self.media.issue_link(self.bob, self.record['id'])

    def test_read_media_missing_file_raises_lookup_error(self):
        link = self.media.issue_link(self.alice, self.record['id'])
        (self.directory / 'media' / 'sample.png').unlink()
        with self.assertRaises(LookupError):
            self.media.read_media(self.alice, self.record['id'], token=link['token'])

    def test_audit_never_records_token_text(self):
        link = self.media.issue_link(self.alice, self.record['id'])
        self.media.read_media(self.alice, self.record['id'], token=link['token'])
        actions = [entry['action'] for entry in self.audits]
        self.assertIn('vision_media_link_issue', actions)
        self.assertIn('vision_media_read', actions)
        self.assertNotIn(link['token'], repr(self.audits))


class ListingTest(MediaTestCase):
    def test_list_media_is_scoped_and_filterable(self):
        event_a = self.add_event(self.alice)
        event_b = self.add_event(self.alice, category='person')
        self.write_media('a.png', PNG_BYTES)
        self.write_media('b.png', PNG_BYTES)
        first = self.register(eventId=event_a['id'], path='media/a.png')
        second = self.media.register(self.alice, {'eventId': event_b['id'], 'kind': 'clip',
                                                  'path': 'media/b.png', 'contentType': 'image/png'})
        self.assertEqual(len(self.media.list_media(self.alice)), 2)
        self.assertEqual(len(self.media.list_media(self.bob)), 0)
        self.assertEqual(len(self.media.list_media(self.admin)), 2)
        self.assertEqual([row['id'] for row in
                          self.media.list_media(self.alice, event_id=event_a['id'])],
                         [first['id']])
        self.assertEqual([row['id'] for row in self.media.list_media(self.alice, kind='clip')],
                         [second['id']])
        with self.assertRaises(ValueError):
            self.media.list_media(self.alice, kind='nope')
class PolicyTest(MediaTestCase):
    def test_set_policy_writes_single_default_record(self):
        record = self.media.set_policy(self.admin, {'snapshotDays': 14, 'clipDays': 5,
                                                    'recordingDays': 90,
                                                    'lowSpaceThreshold': 20,
                                                    'notifyThreshold': 35,
                                                    'autoCleanup': False})
        self.assertEqual(record['id'], 'default')
        self.assertEqual(record['snapshotDays'], 14)
        self.assertEqual(record['clipDays'], 5)
        self.assertEqual(record['recordingDays'], 90)
        self.assertEqual(record['ownerUserId'], 'admin')
        self.assertEqual(len(self.store.data['storage_policy']), 1)
        again = self.media.set_policy(self.admin, {'snapshotDays': 21})
        self.assertEqual(again['snapshotDays'], 21)
        self.assertEqual(len(self.store.data['storage_policy']), 1)
        self.assertEqual(self.media.policy(self.admin)['snapshotDays'], 21)

    def test_policy_validation(self):
        with self.assertRaises(ValueError):
            self.media.set_policy(self.admin, {'snapshotDays': 0})
        with self.assertRaises(ValueError):
            self.media.set_policy(self.admin, {'lowSpaceThreshold': 0})
        with self.assertRaises(ValueError):
            self.media.set_policy(self.admin, {'lowSpaceThreshold': 40, 'notifyThreshold': 10})
        with self.assertRaises(ValueError):
            self.media.set_policy(self.admin, {'autoCleanup': 'yes'})

    def test_default_policy_tiers_follow_media_kind(self):
        event = self.add_event()
        self.write_media('sample.png', PNG_BYTES)
        snapshot = self.register(eventId=event['id'])
        clip = self.media.register(self.alice, {'eventId': event['id'], 'kind': 'clip',
                                                'path': 'media/sample.png',
                                                'contentType': 'image/png'})
        recording = self.media.register(self.alice, {'eventId': event['id'], 'kind': 'recording',
                                                     'path': 'media/sample.png',
                                                     'contentType': 'image/png'})
        self.assertEqual(snapshot['retentionDays'], 7)
        self.assertEqual(clip['retentionDays'], 3)
        self.assertEqual(recording['retentionDays'], 30)


class RetentionTest(MediaTestCase):
    def make_media(self, kind='clip', risk='low', days=1, age_days=10):
        event = self.add_event()
        name = f'{kind}-{risk}.bin'
        path = self.write_media(name, CLIP_BYTES)
        record = self.media.register(self.alice, {'eventId': event['id'], 'kind': kind,
                                                  'path': f'media/{name}',
                                                  'contentType': 'video/mp4',
                                                  'riskLevel': risk,
                                                  'retentionDays': days})
        created = vision.now_ms() - age_days * DAY_MS
        for row in self.store.data['event_media']:
            if row['id'] == record['id']:
                row['createdAt'] = created
                row['expiresAt'] = created + days * DAY_MS
        return record, path

    def test_expired_low_risk_media_is_cleaned(self):
        record, path = self.make_media()
        result = self.media.apply_retention(self.alice)
        self.assertEqual(result['expired'], 1)
        self.assertEqual(result['cleaned'], 1)
        self.assertEqual(result['protectedSkipped'], 0)
        self.assertEqual(result['freedBytes'], len(CLIP_BYTES))
        self.assertFalse(path.exists())
        self.assertEqual(self.media.list_media(self.alice), [])
        stored = next(row for row in self.store.data['event_media'] if row['id'] == record['id'])
        self.assertTrue(stored['deletedAt'])
        self.assertEqual(stored['deletedBy'], 'retention')
        self.assertEqual(stored['sha256'], hashlib.sha256(CLIP_BYTES).hexdigest())

    def test_high_risk_media_is_protected_from_auto_delete(self):
        record, path = self.make_media(risk='high')
        result = self.media.apply_retention(self.alice)
        self.assertEqual(result['cleaned'], 0)
        self.assertEqual(result['skipped'], 1)
        self.assertEqual(result['protectedSkipped'], 1)
        self.assertTrue(path.exists())
        self.assertEqual(len(self.media.list_media(self.alice)), 1)

    def test_confirmed_flame_event_media_is_protected(self):
        event = self.add_event(self.alice, category='flame', status='confirmed')
        self.write_media('flame.bin', CLIP_BYTES)
        record = self.media.register(self.alice, {'eventId': event['id'], 'kind': 'clip',
                                                  'path': 'media/flame.bin',
                                                  'contentType': 'video/mp4',
                                                  'retentionDays': 1})
        for row in self.store.data['event_media']:
            if row['id'] == record['id']:
                row['createdAt'] = vision.now_ms() - 10 * DAY_MS
                row['expiresAt'] = row['createdAt'] + DAY_MS
        result = self.media.apply_retention(self.alice)
        self.assertEqual(result['cleaned'], 0)
        self.assertEqual(result['protectedSkipped'], 1)
        self.assertTrue((self.directory / 'media' / 'flame.bin').exists())

    def test_unexpired_media_is_untouched(self):
        record, path = self.make_media(days=30, age_days=1)
        result = self.media.apply_retention(self.alice)
        self.assertEqual(result['expired'], 0)
        self.assertEqual(result['cleaned'], 0)
        self.assertTrue(path.exists())

    def test_auto_cleanup_switch_is_respected(self):
        self.make_media()
        self.media.set_policy(self.admin, {'autoCleanup': False})
        result = self.media.apply_retention(self.alice)
        self.assertEqual(result['cleaned'], 0)
        self.assertFalse(result['autoCleanup'])
        self.assertTrue((self.directory / 'media' / 'clip-low.bin').exists())


class StorageStatusTest(MediaTestCase):
    def test_storage_status_uses_real_size_bytes(self):
        event = self.add_event()
        self.write_media('sample.png', PNG_BYTES)
        self.register(eventId=event['id'])
        status = self.media.storage_status(self.alice)
        self.assertEqual(status['mediaCount'], 1)
        self.assertEqual(status['mediaBytes'], len(PNG_BYTES))
        self.assertEqual(status['byKind']['snapshot']['bytes'], len(PNG_BYTES))
        self.assertEqual(status['byKind']['snapshot']['count'], 1)
        self.assertEqual(status['retentionDays'], {'snapshot': 7, 'clip': 3, 'recording': 30})
        self.assertGreaterEqual(status['expectedRetentionDays'], 0)
        self.assertIn(status['capacity']['source'], ('filesystem', 'unknown'))
        if status['capacity']['source'] == 'filesystem':
            self.assertFalse(status['estimated'])
            self.assertGreater(status['capacity']['totalBytes'], 0)
        else:
            self.assertTrue(status['estimated'])
            self.assertIsNone(status['capacity']['totalBytes'])

    def test_storage_status_is_scoped(self):
        event = self.add_event(self.alice)
        self.write_media('sample.png', PNG_BYTES)
        self.register(eventId=event['id'])
        self.assertEqual(self.media.storage_status(self.bob)['mediaCount'], 0)
        self.assertEqual(self.media.storage_status(self.admin)['mediaCount'], 1)


class LowSpaceTest(MediaTestCase):
    def prepare(self):
        event = self.add_event(self.alice)
        self.write_media('clip.bin', CLIP_BYTES)
        self.write_media('shot.png', PNG_BYTES)
        clip = self.media.register(self.alice, {'eventId': event['id'], 'kind': 'clip',
                                                'path': 'media/clip.bin',
                                                'contentType': 'video/mp4',
                                                'retentionDays': 1})
        shot = self.media.register(self.alice, {'eventId': event['id'], 'kind': 'snapshot',
                                                'path': 'media/shot.png',
                                                'contentType': 'image/png',
                                                'riskLevel': 'high',
                                                'retentionDays': 1})
        for row in self.store.data['event_media']:
            if row['id'] == clip['id']:
                row['createdAt'] = vision.now_ms() - 5 * DAY_MS
                row['expiresAt'] = row['createdAt'] + DAY_MS
        camera_always = self.store.add_camera(self.admin, {
            'name': '持续录制摄像头', 'protocol': 'usb', 'recordingPolicy': 'always'})
        camera_event = self.store.add_camera(self.admin, {
            'name': '事件录制摄像头', 'protocol': 'usb', 'recordingPolicy': 'event'})
        return clip, shot, camera_always, camera_event

    def test_low_space_handling_follows_the_fixed_order(self):
        self.prepare()
        result = self.media.handle_low_space(self.admin)
        names = [step['name'] for step in result['steps']]
        self.assertEqual(names, ['notify_admin', 'clean_clips', 'restrict_recording',
                                  'keep_snapshots'])
        self.assertEqual([step['step'] for step in result['steps']], [1, 2, 3, 4])

    def test_step_one_notifies_admin_via_system_events(self):
        self.prepare()
        result = self.media.handle_low_space(self.admin)
        step = result['steps'][0]
        self.assertTrue(step['notified'])
        types = [row['type'] for row in self.store.data['system_events']]
        self.assertIn('storage_low', types)
        stored = next(row for row in self.store.data['system_events']
                      if row['id'] == step['systemEventId'])
        self.assertEqual(stored['ownerUserId'], 'admin')
        self.assertNotIn('token', repr(stored).lower())

    def test_step_two_cleans_plain_clips_but_keeps_snapshots(self):
        clip, shot, _, _ = self.prepare()
        result = self.media.handle_low_space(self.admin)
        step = result['steps'][1]
        self.assertEqual(step['deleted'], 1)
        self.assertEqual(step['freedBytes'], len(CLIP_BYTES))
        self.assertFalse((self.directory / 'media' / 'clip.bin').exists())
        self.assertTrue((self.directory / 'media' / 'shot.png').exists())
        self.assertEqual(len(self.media.list_media(self.admin)), 1)

    def test_step_three_restricts_continuous_recording(self):
        _, _, camera_always, camera_event = self.prepare()
        result = self.media.handle_low_space(self.admin)
        step = result['steps'][2]
        self.assertEqual(step['downgraded'], [camera_always['id']])
        cameras = {row['id']: row for row in self.store.data['cameras']}
        self.assertEqual(cameras[camera_always['id']]['recordingPolicy'], 'event')
        self.assertEqual(cameras[camera_event['id']]['recordingPolicy'], 'event')
        types = [row['type'] for row in self.store.data['system_events']]
        self.assertIn('recording_restricted', types)

    def test_step_four_keeps_snapshots_and_metadata(self):
        clip, shot, _, _ = self.prepare()
        result = self.media.handle_low_space(self.admin)
        step = result['steps'][3]
        self.assertEqual(step['status'], 'kept')
        self.assertEqual(step['keptMedia'], 1)
        self.assertEqual(step['keptBytes'], len(PNG_BYTES))
        self.assertEqual(step['keptEvents'], 1)
        self.assertTrue((self.directory / 'media' / 'shot.png').exists())
        stored = next(row for row in self.store.data['event_media'] if row['id'] == shot['id'])
        self.assertEqual(stored['sha256'], hashlib.sha256(PNG_BYTES).hexdigest())

    def test_low_space_handling_writes_audit_without_credentials(self):
        self.prepare()
        self.media.handle_low_space(self.admin)
        actions = [entry['action'] for entry in self.audits]
        self.assertIn('vision_storage_low_space_notify', actions)
        self.assertIn('vision_storage_low_space_handle', actions)
        self.assertNotIn('vision-media-signing', repr(self.audits))


if __name__ == '__main__':
    unittest.main()
