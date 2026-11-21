"""第八轮视觉智能：可信度评分、LED 状态机、火焰分级、去重与复核闭环回归测试。"""
import ast
from pathlib import Path
import sys
import tempfile
import unittest

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))
sys.path.insert(0, str(PROJECT / 'tests'))

import platform_store
import vision
from vision_confidence import VisionConfidence

ADMIN_SCOPE = {'userId': 'admin', 'admin': True, 'role': 'admin', 'name': 'admin'}
OTHER_SCOPE = {'userId': 'other', 'admin': False, 'role': 'operator', 'name': 'other'}
BASE_TIME = vision.now_ms()


class VisionConfidenceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.platform = platform_store.PlatformStore(Path(self.tmp.name) / 'platform')
        self.store = vision.VisionStore(Path(self.tmp.name) / 'vision')
        self.store.attach(self.platform, None)
        self.store.load()
        self.trust = VisionConfidence(self.store)

    def tearDown(self):
        self.tmp.cleanup()

    # ---------- 辅助 ----------
    def create_camera(self, **overrides):
        payload = {'name': '育苗区摄像头', 'protocol': 'usb', 'regionId': 'area-a',
                   'width': 640, 'height': 480, 'status': 'online'}
        payload.update(overrides)
        return self.store.add_camera(ADMIN_SCOPE, payload)

    def create_model(self, **overrides):
        payload = {'name': '火焰检测模型', 'version': '1.0.0', 'classes': ['flame', 'led'],
                   'inputSize': 640, 'device': 'cpu'}
        payload.update(overrides)
        return self.store.add_model(ADMIN_SCOPE, payload)

    def create_event(self, **overrides):
        camera = self.create_camera()
        payload = {'cameraId': camera['id'], 'category': 'flame', 'confidence': 0.85,
                   'startedAt': BASE_TIME}
        payload.update(overrides)
        return self.store.add_event(ADMIN_SCOPE, payload)

    # ---------- 可信度评分 ----------
    def test_score_reflects_every_factor(self):
        strong = self.trust.score({
            'confidence': 0.92, 'durationMs': 6000, 'areaRatio': 0.12,
            'inWatchRegion': True, 'historyCount': 0, 'brightness': 0.55, 'stable': True})
        weak = self.trust.score({
            'confidence': 0.22, 'durationMs': 200, 'areaRatio': 0.004,
            'inWatchRegion': False, 'historyCount': 6, 'brightness': 0.01, 'stable': False})
        self.assertGreater(strong['score'], weak['score'])
        self.assertGreater(strong['score'], 0.8)
        self.assertLess(weak['score'], 0.3)
        for name in ('confidence', 'duration', 'areaRatio', 'regionMatch', 'light',
                     'historyRate', 'stability'):
            self.assertIn(name, strong['factors'])
            factor = strong['factors'][name]
            self.assertIn('score', factor)
            self.assertIn('note', factor)
            self.assertTrue(factor['note'])
            self.assertGreaterEqual(factor['score'], 0.0)
            self.assertLessEqual(factor['score'], 1.0)

    def test_each_factor_alone_changes_the_score(self):
        base = {'confidence': 0.6, 'durationMs': 3000, 'areaRatio': 0.05,
                'inWatchRegion': True, 'historyCount': 0, 'brightness': 0.5, 'stable': True}
        baseline = self.trust.score(base)['score']
        variants = {
            'confidence': {'confidence': 0.1},
            'duration': {'durationMs': 100},
            'areaRatio': {'areaRatio': 0.001},
            'regionMatch': {'inWatchRegion': False},
            'light': {'brightness': 0.01},
            'historyRate': {'historyCount': 8},
            'stability': {'stable': False},
        }
        for name, override in variants.items():
            weaker = dict(base)
            weaker.update(override)
            self.assertLess(self.trust.score(weaker)['score'], baseline, name)

    def test_missing_detection_data_is_not_invented(self):
        result = self.trust.score({})
        self.assertEqual(result['factors']['confidence']['score'], 0.0)
        self.assertIsNone(result['factors']['confidence']['value'])
        self.assertIn('缺少', result['factors']['confidence']['note'])
        self.assertIn('缺少', result['factors']['light']['note'])
        with self.assertRaises(ValueError):
            self.trust.score('not-a-context')

    def test_area_factor_derives_ratio_from_bbox(self):
        derived = self.trust.score({'bbox': {'x': 0, 'y': 0, 'w': 320, 'h': 240},
                                    'frameWidth': 640, 'frameHeight': 480})
        self.assertAlmostEqual(derived['factors']['areaRatio']['value'], 0.25, places=4)

    # ---------- LED 状态机 ----------
    def test_led_stage_keeps_unknown_without_light_evidence(self):
        self.assertEqual(self.trust.led_stage('unknown', {}, 0, False), 'unknown')
        self.assertEqual(self.trust.led_stage('unknown', {'brightness': None}, 900, True),
                         'unknown')

    def test_led_stage_progresses_from_suspect_to_confirmed(self):
        stage = self.trust.led_stage('unknown', {'brightness': 0.8}, 0, True)
        self.assertEqual(stage, 'suspected_on')
        self.assertEqual(self.trust.led_stage(stage, {'brightness': 0.8}, 2500, True),
                         'confirmed_on')
        # 时长不足或相邻帧不稳定时维持疑似
        self.assertEqual(self.trust.led_stage('suspected_on', {'brightness': 0.8}, 500, True),
                         'suspected_on')
        self.assertEqual(self.trust.led_stage('suspected_on', {'brightness': 0.8}, 2500, False),
                         'suspected_on')
        # 灭灯同样走疑似 → 确认
        self.assertEqual(self.trust.led_stage('unknown', {'brightness': 0.1}, 0, True),
                         'suspected_off')
        self.assertEqual(self.trust.led_stage('suspected_off', {'brightness': 0.1}, 2500, True),
                         'confirmed_off')

    def test_led_stage_conflict_and_consecutive_loss_go_lost(self):
        # 证据冲突：显式状态与亮度互相矛盾
        self.assertEqual(
            self.trust.led_stage('suspected_on', {'ledState': 'on', 'brightness': 0.1},
                                  3000, True),
            'lost')
        # 连续丢失两次 → lost
        self.assertEqual(self.trust.led_stage('confirmed_on', {'missingCount': 2}, 100, False),
                         'lost')
        # 单帧漏检不推翻已确认状态
        self.assertEqual(self.trust.led_stage('confirmed_on', {'missingCount': 1}, 100, False),
                         'confirmed_on')
        # 证据不足且尚未确认 → 回到 unknown
        self.assertEqual(self.trust.led_stage('suspected_on', {'missingCount': 1}, 100, False),
                         'unknown')

    def test_led_stage_rejects_invalid_state(self):
        with self.assertRaises(ValueError):
            self.trust.led_stage('unknown', {'ledState': 'blinking'}, 0, True)

    # ---------- 火焰分级 ----------
    def test_flame_grade_transitions(self):
        self.assertEqual(self.trust.flame_grade({'confidence': 0.3, 'hitCount': 5,
                                                 'durationMs': 5000}), 'suspect')
        self.assertEqual(self.trust.flame_grade({'confidence': 0.9, 'hitCount': 1,
                                                 'durationMs': 5000}), 'suspect')
        self.assertEqual(self.trust.flame_grade({'confidence': 0.9, 'hitCount': 4,
                                                 'durationMs': 800}), 'sustained')
        self.assertEqual(self.trust.flame_grade({'confidence': 0.9, 'hitCount': 4,
                                                 'durationMs': 3000}), 'confirmed')
        self.assertEqual(self.trust.flame_grade({'confidence': 0.9, 'hitCount': 4,
                                                 'durationMs': 3000, 'present': False}),
                         'recovered')
        self.assertEqual(self.trust.flame_grade({'confidence': 0.9, 'hitCount': 4,
                                                 'durationMs': 3000,
                                                 'reviewOutcome': 'false_positive'}),
                         'false_alarm')
        # 区域不匹配时不得判为确认
        self.assertEqual(self.trust.flame_grade({'confidence': 0.9, 'hitCount': 4,
                                                 'durationMs': 3000,
                                                 'inWatchRegion': False}), 'sustained')

    # ---------- 去重去抖 ----------
    def test_dedup_key_distinguishes_camera_category_region_and_led_state(self):
        base = self.trust.dedup_key('cam-1', 'led', 'area-a', 'on')
        self.assertEqual(base, self.trust.dedup_key('cam-1', 'led', 'area-a', 'on'))
        self.assertNotEqual(base, self.trust.dedup_key('cam-1', 'led', 'area-a', 'off'))
        self.assertNotEqual(base, self.trust.dedup_key('cam-2', 'led', 'area-a', 'on'))
        self.assertNotEqual(base, self.trust.dedup_key('cam-1', 'flame', 'area-a', 'on'))
        self.assertNotEqual(base, self.trust.dedup_key('cam-1', 'led', 'area-b', 'on'))
        # 非 LED 类别不带状态
        self.assertEqual(self.trust.dedup_key('cam-1', 'flame', 'area-a', 'on'),
                         self.trust.dedup_key('cam-1', 'flame', 'area-a', None))

    def test_should_merge_respects_window_and_ongoing_event(self):
        key = self.trust.dedup_key('cam-1', 'flame', 'area-a')
        events = [{'id': 'e1', 'dedupKey': key, 'startedAt': BASE_TIME,
                   'endedAt': BASE_TIME + 1000, 'createdAt': BASE_TIME}]
        hit = self.trust.should_merge(events, key, 30000, now=BASE_TIME + 2000)
        self.assertIsNotNone(hit)
        self.assertEqual(hit['id'], 'e1')
        self.assertIsNone(self.trust.should_merge(events, key, 30000, now=BASE_TIME + 60000))
        ongoing = [{'id': 'e2', 'dedupKey': key, 'startedAt': BASE_TIME, 'endedAt': 0,
                    'createdAt': BASE_TIME}]
        self.assertIsNotNone(self.trust.should_merge(ongoing, key, 1000,
                                                     now=BASE_TIME + 999999))
        self.assertIsNone(self.trust.should_merge(events, 'other-key', 30000, now=BASE_TIME))
        with self.assertRaises(ValueError):
            self.trust.should_merge('not-a-list', key, 30000)

    def test_record_detection_keeps_single_record_for_same_event(self):
        camera = self.create_camera()
        first = self.trust.record_detection(ADMIN_SCOPE, {
            'cameraId': camera['id'], 'category': 'flame', 'confidence': 0.9,
            'durationMs': 1000, 'hitCount': 2, 'startedAt': BASE_TIME,
            'endedAt': BASE_TIME + 1000, 'now': BASE_TIME + 1000})
        second = self.trust.record_detection(ADMIN_SCOPE, {
            'cameraId': camera['id'], 'category': 'flame', 'confidence': 0.92,
            'durationMs': 2000, 'hitCount': 3, 'startedAt': BASE_TIME,
            'endedAt': BASE_TIME + 2000, 'now': BASE_TIME + 2000})
        self.assertEqual(first['id'], second['id'])
        self.assertEqual(len(self.store.data['events']), 1)
        self.assertEqual(second['mergedCount'], 1)
        self.assertEqual(second['endedAt'], BASE_TIME + 2000)
        self.assertEqual(second['durationMs'], 2000)
        # 合并后累计持续 2 秒、命中 5 帧，已达到火焰确认条件
        self.assertEqual(second['grade'], 'confirmed')
        self.assertEqual(second['hitCount'], 5)
        # 超出合并窗口后另起一条事件
        third = self.trust.record_detection(ADMIN_SCOPE, {
            'cameraId': camera['id'], 'category': 'flame', 'confidence': 0.92,
            'durationMs': 2000, 'hitCount': 3, 'startedAt': BASE_TIME + 600000,
            'endedAt': BASE_TIME + 602000, 'now': BASE_TIME + 602000})
        self.assertNotEqual(third['id'], first['id'])
        self.assertEqual(len(self.store.data['events']), 2)

    # ---------- 可信度落字段 ----------
    def test_apply_trust_fills_event_fields(self):
        camera = self.create_camera()
        event = self.store.add_event(ADMIN_SCOPE, {'cameraId': camera['id'],
                                                   'category': 'flame', 'confidence': 0.9,
                                                   'startedAt': BASE_TIME})
        context = {'confidence': 0.9, 'durationMs': 3000, 'hitCount': 4, 'areaRatio': 0.08,
                   'inWatchRegion': True, 'brightness': 0.5, 'stable': True, 'historyCount': 0}
        result = self.trust.apply_trust(event, context)
        self.assertIs(result, event)
        self.assertGreater(event['confidenceScore'], 0.5)
        self.assertEqual(event['grade'], 'confirmed')
        self.assertEqual(event['riskLevel'], 'high')
        self.assertTrue(event['dedupKey'])
        self.assertTrue(event['eventKey'])

    def test_apply_trust_fills_led_stage(self):
        camera = self.create_camera()
        event = self.store.add_event(ADMIN_SCOPE, {'cameraId': camera['id'], 'category': 'led',
                                                   'ledState': 'on', 'confidence': 0.8})
        context = {'confidence': 0.8, 'brightness': 0.8, 'previousStage': 'suspected_on',
                   'elapsedMs': 3000, 'stable': True, 'durationMs': 3000}
        self.trust.apply_trust(event, context)
        self.assertEqual(event['ledStage'], 'confirmed_on')
        self.assertEqual(event['grade'], 'confirmed')
        self.assertEqual(event['riskLevel'], 'medium')

    # ---------- 复核闭环 ----------
    def test_review_queue_lists_pending_events(self):
        event = self.create_event()
        queue = self.trust.review_queue(ADMIN_SCOPE)
        self.assertIn(event['id'], [item['id'] for item in queue])
        self.trust.submit_review(ADMIN_SCOPE, event['id'], 'confirmed')
        queue = self.trust.review_queue(ADMIN_SCOPE)
        self.assertNotIn(event['id'], [item['id'] for item in queue])

    def test_submit_review_writes_record_and_updates_event(self):
        camera = self.create_camera()
        model = self.create_model()
        event = self.store.add_event(ADMIN_SCOPE, {
            'cameraId': camera['id'], 'category': 'flame', 'confidence': 0.85,
            'modelId': model['id']})
        updated = self.trust.submit_review(ADMIN_SCOPE, event['id'], 'confirmed',
                                           '确认为真实火焰', True)
        self.assertEqual(updated['status'], 'confirmed')
        self.assertEqual(updated['reviewState'], 'reviewed')
        self.assertEqual(len(self.store.data['review_records']), 1)
        record = self.store.data['review_records'][0]
        self.assertEqual(record['eventId'], event['id'])
        self.assertEqual(record['outcome'], 'confirmed')
        self.assertEqual(record['modelId'], model['id'])
        self.assertEqual(record['category'], 'flame')
        self.assertEqual(record['cameraId'], camera['id'])
        self.assertEqual(record['reviewer'], 'admin')
        self.assertTrue(record['intoTraining'])
        self.assertEqual(record['ownerUserId'], 'admin')
        # 审计写入且不含凭据
        audits = [item for item in self.platform.audit
                  if item.get('action') == 'vision_event_review']
        self.assertEqual(len(audits), 1)
        self.assertEqual(audits[0]['target'], event['id'])
        for key in audits[0]:
            self.assertNotIn('password', key.lower())
            self.assertNotIn('token', key.lower())
        # 训练集
        training = self.trust.training_set(ADMIN_SCOPE)
        self.assertEqual(len(training), 1)
        self.assertEqual(training[0]['eventId'], event['id'])

    def test_observing_review_keeps_event_open(self):
        event = self.create_event()
        updated = self.trust.submit_review(ADMIN_SCOPE, event['id'], 'observing', '继续观察')
        self.assertEqual(updated['reviewState'], 'observing')
        self.assertEqual(updated['status'], 'detected')
        self.assertIn(event['id'], [item['id'] for item in self.trust.review_queue(ADMIN_SCOPE)])

    def test_review_rejects_invalid_outcome_and_protects_ownership(self):
        event = self.create_event()
        with self.assertRaises(ValueError):
            self.trust.submit_review(ADMIN_SCOPE, event['id'], 'maybe')
        with self.assertRaises(LookupError):
            self.trust.submit_review(ADMIN_SCOPE, 'not-exist-id', 'confirmed')
        # 越权：他人账户不能复核别人的事件
        with self.assertRaises(PermissionError):
            self.trust.submit_review(OTHER_SCOPE, event['id'], 'confirmed')
        # 越权同样返回 403 语义，不泄露事件内容
        with self.assertRaises(PermissionError):
            self.trust.event_detail(OTHER_SCOPE, event['id'])

    def test_review_records_are_scoped_to_owner(self):
        camera = self.create_camera()
        # 该账户自己的摄像头，事件归属自己
        other_camera = self.store.add_camera(OTHER_SCOPE, {'name': '乙的摄像头',
                                                           'protocol': 'usb',
                                                           'regionId': 'area-b'})
        event = self.store.add_event(OTHER_SCOPE, {'cameraId': other_camera['id'],
                                                   'category': 'flame', 'confidence': 0.4})
        self.trust.submit_review(OTHER_SCOPE, event['id'], 'false_positive', '误报')
        self.assertEqual(len(self.trust.training_set(OTHER_SCOPE)), 0)
        self.assertTrue(camera['id'])
        self.assertEqual(len(self.trust.review_queue(ADMIN_SCOPE)),
                         len([row for row in self.store.data['events']
                              if row.get('reviewState') in (None, 'pending', 'observing')]))

    # ---------- 状态机与详情 ----------
    def test_update_status_follows_fixed_state_machine(self):
        event = self.create_event()
        updated = self.trust.update_status(ADMIN_SCOPE, event['id'], 'false_positive', '确认误报')
        self.assertEqual(updated['status'], 'false_positive')
        self.assertEqual(updated['reviewState'], 'reviewed')
        back = self.trust.update_status(ADMIN_SCOPE, event['id'], 'detected')
        self.assertEqual(back['status'], 'detected')
        self.assertEqual(back['reviewState'], 'pending')
        with self.assertRaises(ValueError):
            self.trust.update_status(ADMIN_SCOPE, event['id'], 'changed')
        with self.assertRaises(LookupError):
            self.trust.update_status(ADMIN_SCOPE, 'not-exist-id', 'confirmed')
        audits = [item for item in self.platform.audit
                  if item.get('action') == 'vision_event_status']
        self.assertEqual(len(audits), 2)

    def test_event_detail_returns_reviews_and_media_metadata(self):
        event = self.create_event()
        self.trust.submit_review(ADMIN_SCOPE, event['id'], 'confirmed', '属实')
        self.store.data['event_media'].append({
            'id': 'media-1', 'ownerUserId': 'admin', 'eventId': event['id'],
            'kind': 'snapshot', 'path': 'snapshots/1.jpg', 'sizeBytes': 2048,
            'sha256': 'f' * 64, 'contentType': 'image/jpeg', 'createdAt': BASE_TIME,
            'data': b'raw-bytes-should-not-leak'})
        # 不写盘：媒体记录的字节字段只存在于内存态，详情接口必须剔除。
        detail = self.trust.event_detail(ADMIN_SCOPE, event['id'])
        self.assertEqual(detail['id'], event['id'])
        self.assertEqual(len(detail['reviews']), 1)
        self.assertEqual(len(detail['media']), 1)
        self.assertEqual(detail['media'][0]['kind'], 'snapshot')
        self.assertNotIn('data', detail['media'][0])

    def test_list_events_supports_filters(self):
        camera = self.create_camera()
        flame = self.store.add_event(ADMIN_SCOPE, {'cameraId': camera['id'],
                                                   'category': 'flame', 'confidence': 0.9})
        self.store.add_event(ADMIN_SCOPE, {'cameraId': camera['id'], 'category': 'smoke',
                                           'confidence': 0.3})
        self.trust.apply_trust(flame, {'confidence': 0.9, 'durationMs': 3000, 'hitCount': 4})
        items = self.trust.list_events(ADMIN_SCOPE, {'category': 'flame'})
        self.assertEqual([item['id'] for item in items], [flame['id']])
        self.assertEqual(len(self.trust.list_events(ADMIN_SCOPE, {'cameraId': camera['id']})), 2)
        self.assertEqual(len(self.trust.list_events(ADMIN_SCOPE, {'minConfidence': 0.5})), 1)
        self.assertEqual(len(self.trust.list_events(ADMIN_SCOPE, {'limit': 1})), 1)
        with self.assertRaises(ValueError):
            self.trust.list_events(ADMIN_SCOPE, {'status': 'not-a-status'})
        with self.assertRaises(ValueError):
            self.trust.list_events(ADMIN_SCOPE, {'category': 'not-a-category'})
        with self.assertRaises(ValueError):
            self.trust.list_events(ADMIN_SCOPE, {'limit': 501})

    # ---------- 统计 ----------
    def test_statistics_covers_three_dimensions(self):
        camera = self.create_camera()
        model = self.create_model()
        other_model = self.create_model(name='另一个模型')
        events = [
            self.store.add_event(ADMIN_SCOPE, {'cameraId': camera['id'], 'category': 'flame',
                                               'modelId': model['id'], 'confidence': 0.9}),
            self.store.add_event(ADMIN_SCOPE, {'cameraId': camera['id'], 'category': 'flame',
                                               'modelId': model['id'], 'confidence': 0.5}),
            self.store.add_event(ADMIN_SCOPE, {'cameraId': camera['id'], 'category': 'smoke',
                                               'modelId': other_model['id'], 'confidence': 0.7}),
            self.store.add_event(ADMIN_SCOPE, {'cameraId': camera['id'], 'category': 'smoke',
                                               'modelId': other_model['id'], 'confidence': 0.1}),
        ]
        self.trust.submit_review(ADMIN_SCOPE, events[0]['id'], 'confirmed')
        self.trust.submit_review(ADMIN_SCOPE, events[1]['id'], 'false_positive')
        self.trust.submit_review(ADMIN_SCOPE, events[2]['id'], 'missed')
        stats = self.trust.statistics(ADMIN_SCOPE)
        for key in ('modelId', 'category', 'cameraId'):
            self.assertIn(key, stats)
        flame = stats['category']['flame']
        self.assertEqual(flame['total'], 2)
        self.assertEqual(flame['confirmed'], 1)
        self.assertEqual(flame['falsePositive'], 1)
        self.assertEqual(flame['missed'], 0)
        self.assertAlmostEqual(flame['falsePositiveRate'], 0.5)
        self.assertAlmostEqual(flame['falseNegativeRate'], 0.0)
        self.assertAlmostEqual(flame['avgConfidence'], 0.7, places=3)
        smoke = stats['category']['smoke']
        self.assertEqual(smoke['missed'], 1)
        self.assertAlmostEqual(smoke['falseNegativeRate'], 0.5)
        self.assertEqual(stats['modelId'][model['id']]['total'], 2)
        self.assertEqual(stats['modelId'][other_model['id']]['total'], 2)
        self.assertEqual(stats['cameraId'][camera['id']]['total'], 4)

    def test_statistics_returns_zero_when_no_events(self):
        stats = self.trust.statistics(ADMIN_SCOPE)
        self.assertEqual(stats['category'], {})
        self.assertEqual(stats['modelId'], {})
        self.assertEqual(stats['cameraId'], {})

    # ---------- 依赖与落盘 ----------
    def test_module_only_uses_standard_library_and_vision(self):
        source = (PROJECT / 'apps' / 'monitor-web' / 'vision_confidence.py').read_text(
            encoding='utf-8')
        tree = ast.parse(source)
        modules = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                modules.update(alias.name.split('.')[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                modules.add(node.module.split('.')[0])
        self.assertEqual(modules - {'hashlib', 'uuid', 'vision'}, set())

    def test_review_records_persist_to_disk(self):
        event = self.create_event()
        self.trust.submit_review(ADMIN_SCOPE, event['id'], 'confirmed', '属实')
        target = Path(self.tmp.name) / 'vision' / 'vision-review-records.json'
        self.assertTrue(target.is_file())
        reloaded = vision.VisionStore(Path(self.tmp.name) / 'vision')
        reloaded.load()
        self.assertEqual(len(reloaded.data['review_records']), 1)
        self.assertEqual(reloaded.data['review_records'][0]['eventId'], event['id'])


if __name__ == '__main__':
    unittest.main()
