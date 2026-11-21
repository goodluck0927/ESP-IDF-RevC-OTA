"""第八轮视觉运行时：链路诊断、录像策略、存储统计、推理服务工程化的回归测试。

覆盖 docs/r8-vision-contract.md 第 3.1 节 `class VisionRuntime`：
- camera_health：写入/更新、断线计数、重连退避、恢复耗时与系统事件；
- 录像策略：策略写回、时间段/保留天数校验、系统事件；
- 存储统计：真实汇总 event_media.sizeBytes、估算口径标注；
- 推理任务与性能面板：创建、更新、指标记录与聚合；
- 热加载 / 灰度 / 回滚：无运行时时如实失败、版本记录与回滚守卫；
- 降级 / 恢复：暂停推理任务、保留实时视频、系统事件。
"""
from pathlib import Path
import sys
import tempfile
import unittest

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))

import vision
from vision_runtime import VisionRuntime

ADMIN = {'userId': 'admin', 'admin': True, 'role': 'admin', 'name': 'admin'}
USER_A = {'userId': 'user-a', 'admin': False, 'role': 'operator', 'name': 'user-a'}
USER_B = {'userId': 'user-b', 'admin': False, 'role': 'operator', 'name': 'user-b'}
BASE_TIME = 1795220000000


def make_camera(store, scope, **overrides):
    payload = {'name': '育苗区摄像头', 'protocol': 'rtsp',
               'url': 'rtsp://192.168.1.20/stream', 'status': 'online'}
    payload.update(overrides)
    return store.add_camera(scope, payload)


def make_model(store, scope, **overrides):
    payload = {'name': 'YOLO11 火焰检测', 'version': '1.0.0', 'classes': ['flame', 'person'],
               'inputSize': 640, 'device': 'cpu'}
    payload.update(overrides)
    return store.add_model(scope, payload)


class VisionRuntimeBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.directory = Path(self.tmp.name) / 'vision'
        self.store = vision.VisionStore(self.directory)
        self.store.load()
        self.runtime = VisionRuntime(self.store)

    def tearDown(self):
        self.tmp.cleanup()

    def health_for(self, camera_id):
        return next((row for row in self.store.data['camera_health']
                     if row.get('cameraId') == camera_id), None)


class HealthTest(VisionRuntimeBase):
    def test_health_record_creates_row_and_diagnostics(self):
        camera = make_camera(self.store, ADMIN)
        record = self.runtime.health_record(ADMIN, camera['id'], {
            'status': 'online', 'latencyMs': 12.5, 'fps': 25, 'dropRate': 1.5,
            'frameAt': BASE_TIME, 'recoveryMs': 300})
        self.assertEqual(record['ownerUserId'], 'admin')
        self.assertEqual(record['cameraId'], camera['id'])
        self.assertEqual(record['protocol'], 'rtsp')
        self.assertEqual(record['status'], 'online')
        self.assertEqual(record['latencyMs'], 12.5)
        self.assertEqual(record['fps'], 25)
        self.assertEqual(record['dropRate'], 1.5)
        self.assertEqual(record['lastFrameAt'], BASE_TIME)
        self.assertEqual(record['recoveryMs'], 300)
        self.assertEqual(record['nextRetryInMs'], 0)
        self.assertEqual(record['disconnectCount'], 0)
        self.assertEqual(record['consecutiveFailures'], 0)
        rows = self.runtime.list_health(ADMIN)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['id'], record['id'])
        diagnostics = self.runtime.camera_diagnostics(ADMIN)
        self.assertEqual(len(diagnostics), 1)
        row = diagnostics[0]
        for key in ('cameraId', 'healthState', 'lastFrameAt', 'nextRetryInMs',
                    'disconnectCount', 'recoveryMs', 'status'):
            self.assertIn(key, row)
        self.assertEqual(row['healthState'], 'online')
        self.assertEqual(row['lastFrameAt'], BASE_TIME)
        self.assertEqual(row['status'], 'online')
        self.assertEqual(self.store.find_camera_raw(camera['id'])['healthState'], 'online')

    def test_disconnect_and_recovery_are_tracked(self):
        camera = make_camera(self.store, ADMIN)
        self.runtime.health_record(ADMIN, camera['id'], {'status': 'online'})
        first = self.runtime.health_record(ADMIN, camera['id'], {
            'status': 'offline', 'error': '连接超时'})
        self.assertEqual(first['status'], 'offline')
        self.assertEqual(first['disconnectCount'], 1)
        self.assertEqual(first['consecutiveFailures'], 1)
        self.assertEqual(first['nextRetryInMs'], 5000)
        self.assertEqual(first['error'], '连接超时')
        second = self.runtime.health_record(ADMIN, camera['id'], {'status': 'offline'})
        self.assertEqual(second['disconnectCount'], 1)
        self.assertEqual(second['consecutiveFailures'], 2)
        self.assertEqual(second['nextRetryInMs'], 10000)
        recovered = self.runtime.health_record(ADMIN, camera['id'], {
            'status': 'online', 'recoveryMs': 4200})
        self.assertEqual(recovered['consecutiveFailures'], 0)
        self.assertEqual(recovered['nextRetryInMs'], 0)
        self.assertEqual(recovered['recoveryMs'], 4200)
        kinds = [item['kind'] for item in self.store.data['system_events']]
        self.assertIn('camera_disconnected', kinds)
        self.assertIn('camera_recovered', kinds)
        for event in self.store.data['system_events']:
            self.assertEqual(event['ownerUserId'], 'admin')
        self.assertGreater(self.store.find_camera_raw(camera['id'])['lastRecoverAt'], 0)

    def test_health_sample_validation(self):
        camera = make_camera(self.store, ADMIN)
        with self.assertRaises(ValueError):
            self.runtime.health_record(ADMIN, camera['id'], {'status': 'maybe'})
        with self.assertRaises(ValueError):
            self.runtime.health_record(ADMIN, camera['id'], {'latencyMs': -1})
        with self.assertRaises(ValueError):
            self.runtime.health_record(ADMIN, camera['id'], {'fps': 1000})
        with self.assertRaises(ValueError):
            self.runtime.health_record(ADMIN, camera['id'], 'not-a-dict')
        with self.assertRaises(LookupError):
            self.runtime.health_record(ADMIN, 'missing-camera', {'status': 'online'})

    def test_health_ownership_is_enforced(self):
        camera = make_camera(self.store, USER_A)
        record = self.runtime.health_record(USER_A, camera['id'], {'status': 'online'})
        self.assertEqual(record['ownerUserId'], 'user-a')
        with self.assertRaises(PermissionError):
            self.runtime.health_record(USER_B, camera['id'], {'status': 'online'})
        self.assertEqual(len(self.runtime.list_health(USER_A)), 1)
        self.assertEqual(len(self.runtime.list_health(USER_B)), 0)
        self.assertEqual(len(self.runtime.camera_diagnostics(USER_B)), 0)
        self.assertEqual(len(self.runtime.list_health(ADMIN)), 1)


class RecordingAndStorageTest(VisionRuntimeBase):
    def test_set_recording_policy_writes_back_and_audits(self):
        camera = make_camera(self.store, ADMIN)
        result = self.runtime.set_recording_policy(ADMIN, camera['id'], {
            'recordingPolicy': 'scheduled', 'recordingWindow': '22:00-06:00',
            'retentionDays': 30})
        self.assertEqual(result['recordingPolicy'], 'scheduled')
        self.assertEqual(result['recordingWindow'], '22:00-06:00')
        self.assertEqual(result['retentionDays'], 30)
        self.assertEqual(result['recording'], 'always')
        events = [item for item in self.store.data['system_events']
                  if item['kind'] == 'recording_policy_change']
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]['ownerUserId'], 'admin')
        self.assertEqual(result['systemEventId'], events[0]['id'])
        for payload in ({'recordingPolicy': 'sometimes'},
                        {'retentionDays': 0},
                        {'retentionDays': 400},
                        {'recordingWindow': '99:00-01:00'},
                        {'recordingWindow': 'not-a-window'}):
            with self.assertRaises(ValueError):
                self.runtime.set_recording_policy(ADMIN, camera['id'], payload)

    def test_recording_overview_groups_policies(self):
        first = make_camera(self.store, ADMIN)
        second = make_camera(self.store, USER_A, name='乙的摄像头', protocol='usb', url='')
        self.runtime.set_recording_policy(ADMIN, first['id'], {'recordingPolicy': 'always'})
        self.runtime.set_recording_policy(USER_A, second['id'], {
            'recordingPolicy': 'event', 'retentionDays': 14})
        overview = self.runtime.recording_overview(ADMIN)
        self.assertEqual(overview['total'], 2)
        self.assertEqual(overview['byPolicy']['always'], 1)
        self.assertEqual(overview['byPolicy']['event'], 1)
        self.assertEqual(overview['enabled'], 2)
        self.assertEqual(overview['alwaysOn'], 1)
        self.assertEqual(overview['retention']['maxDays'], 14)
        self.assertIn('估算', overview['estimateNote'])
        scoped = self.runtime.recording_overview(USER_A)
        self.assertEqual(scoped['total'], 1)
        self.assertEqual(scoped['cameras'][0]['cameraId'], second['id'])

    def test_storage_stats_uses_real_media_sizes_and_marks_estimate(self):
        self.store.data['event_media'] = [
            {'id': 'm1', 'ownerUserId': 'admin', 'kind': 'snapshot',
             'sizeBytes': 1000, 'retentionDays': 7, 'createdAt': vision.now_ms()},
            {'id': 'm2', 'ownerUserId': 'admin', 'kind': 'clip',
             'sizeBytes': 3000, 'retentionDays': 3, 'createdAt': vision.now_ms()},
            {'id': 'm3', 'ownerUserId': 'user-a', 'kind': 'clip',
             'sizeBytes': 5000, 'retentionDays': 1, 'createdAt': vision.now_ms()},
        ]
        stats = self.runtime.storage_stats(ADMIN)
        self.assertEqual(stats['mediaCount'], 3)
        self.assertEqual(stats['usedBytes'], 9000)
        self.assertEqual(stats['byKind']['clip']['bytes'], 8000)
        self.assertEqual(stats['byKind']['snapshot']['count'], 1)
        self.assertTrue(stats['estimated'])
        self.assertIn('估算', stats['estimateNote'])
        self.assertEqual(stats['estimatedRetentionBasis'], 'media_retention')
        self.assertLessEqual(stats['estimatedRetentionDays'], 1)
        scoped = self.runtime.storage_stats(USER_A)
        self.assertEqual(scoped['mediaCount'], 1)
        self.assertEqual(scoped['usedBytes'], 5000)
        empty = self.runtime.storage_stats(USER_B)
        self.assertEqual(empty['mediaCount'], 0)
        self.assertEqual(empty['usedBytes'], 0)
        self.assertIsNone(empty['estimatedRetentionDays'])
        self.assertEqual(empty['estimatedRetentionBasis'], 'unknown')

    def test_storage_stats_without_disk_usage_is_explicitly_estimated(self):
        self.runtime._disk_usage = lambda: None
        stats = self.runtime.storage_stats(ADMIN)
        self.assertIsNone(stats['capacity'])
        self.assertEqual(stats['remainingBytes'], 0)
        self.assertTrue(stats['estimated'])
        self.assertIn('估算', stats['estimateNote'])


class InferenceJobTest(VisionRuntimeBase):
    def test_create_and_update_job(self):
        camera = make_camera(self.store, ADMIN)
        model = make_model(self.store, ADMIN)
        job = self.runtime.create_job(ADMIN, {
            'cameraId': camera['id'], 'modelId': model['id'], 'inputSize': 640,
            'confidence': 0.6, 'nms': 0.45, 'intervalMs': 500,
            'roi': {'x': 1, 'y': 2, 'w': 100, 'h': 80},
            'classSwitches': {'flame': True, 'person': False}, 'device': 'cpu'})
        self.assertEqual(job['ownerUserId'], 'admin')
        self.assertEqual(job['cameraId'], camera['id'])
        self.assertEqual(job['modelId'], model['id'])
        self.assertEqual(job['inputSize'], 640)
        self.assertAlmostEqual(job['confidence'], 0.6)
        self.assertEqual(job['classSwitches'], {'flame': True, 'person': False})
        self.assertEqual(job['roi']['w'], 100)
        self.assertIn(job['state'], ('running', 'stopped'))
        if not vision.VisionEngine.available_runtimes():
            self.assertEqual(job['state'], 'stopped')
            self.assertFalse(job['runtimeReady'])
            self.assertIn('推理运行时不可用', job['note'])
        updated = self.runtime.update_job(ADMIN, job['id'], {
            'intervalMs': 1000, 'classSwitches': ['flame'], 'state': 'running'})
        self.assertEqual(updated['intervalMs'], 1000)
        self.assertEqual(updated['classSwitches'], {'flame': True})
        self.assertEqual(updated['state'], 'running')
        self.assertEqual(len(self.runtime.list_jobs(ADMIN)), 1)
        with self.assertRaises(ValueError):
            self.runtime.create_job(ADMIN, {'cameraId': camera['id'], 'modelId': model['id'],
                                            'confidence': 2})
        with self.assertRaises(ValueError):
            self.runtime.create_job(ADMIN, {'cameraId': camera['id'], 'modelId': model['id'],
                                            'intervalMs': 10})
        with self.assertRaises(LookupError):
            self.runtime.create_job(ADMIN, {'cameraId': 'nope', 'modelId': model['id']})
        with self.assertRaises(LookupError):
            self.runtime.update_job(ADMIN, 'missing', {'intervalMs': 1000})

    def test_record_metrics_and_panel(self):
        camera = make_camera(self.store, ADMIN)
        model = make_model(self.store, ADMIN)
        job = self.runtime.create_job(ADMIN, {'cameraId': camera['id'], 'modelId': model['id']})
        first = self.runtime.record_inference_metrics(ADMIN, job['id'], {
            'fps': 20, 'latencyMs': 40, 'cpuPercent': 30, 'memoryMb': 512})
        self.assertEqual(first['fps'], 20)
        self.assertEqual(first['latencyMs'], 40)
        self.assertEqual(first['avgLatencyMs'], 40)
        self.assertEqual(first['sampleCount'], 1)
        second = self.runtime.record_inference_metrics(ADMIN, job['id'], {
            'fps': 24, 'latencyMs': 60, 'errorCount': 1, 'restartCount': 1})
        self.assertEqual(second['avgLatencyMs'], 50)
        self.assertEqual(second['errorCount'], 1)
        self.assertEqual(second['restartCount'], 1)
        panel = self.runtime.inference_metrics(ADMIN)
        self.assertEqual(panel['jobs']['total'], 1)
        self.assertEqual(panel['throughput']['avgLatencyMs'], 50)
        self.assertEqual(panel['throughput']['avgFps'], 24)
        self.assertEqual(panel['errors']['errorCount'], 1)
        self.assertEqual(panel['errors']['restartCount'], 1)
        self.assertEqual(panel['models'][0]['modelId'], model['id'])
        self.assertIn('runtime', panel)
        self.assertIn('ready', panel['runtime'])
        with self.assertRaises(ValueError):
            self.runtime.record_inference_metrics(ADMIN, job['id'], {'cpuPercent': 150})
        with self.assertRaises(ValueError):
            self.runtime.record_inference_metrics(ADMIN, job['id'], {'latencyMs': -1})

    def test_jobs_follow_camera_ownership(self):
        camera = make_camera(self.store, USER_A)
        model = make_model(self.store, ADMIN)
        job = self.runtime.create_job(USER_A, {'cameraId': camera['id'], 'modelId': model['id']})
        self.assertEqual(job['ownerUserId'], 'user-a')
        self.assertEqual(len(self.runtime.list_jobs(USER_A)), 1)
        self.assertEqual(len(self.runtime.list_jobs(USER_B)), 0)
        self.assertEqual(len(self.runtime.list_jobs(ADMIN)), 1)
        with self.assertRaises(PermissionError):
            self.runtime.update_job(USER_B, job['id'], {'intervalMs': 1000})
        with self.assertRaises(PermissionError):
            self.runtime.record_inference_metrics(USER_B, job['id'], {'fps': 10})


class ModelReleaseTest(VisionRuntimeBase):
    def test_hot_load_fails_without_runtime_and_records_version(self):
        model = make_model(self.store, ADMIN)
        result = self.runtime.hot_load(ADMIN, model['id'])
        versions = self.runtime.list_model_versions(ADMIN)
        self.assertEqual(len(versions), 1)
        record = versions[0]
        self.assertEqual(record['modelId'], model['id'])
        self.assertEqual(record['ownerUserId'], 'admin')
        for key in ('version', 'checksum', 'rolloutState', 'loadedAt', 'status', 'note'):
            self.assertIn(key, record)
        self.assertEqual(record['version'], '1.0.0')
        if not vision.VisionEngine.available_runtimes():
            self.assertFalse(result['ready'])
            self.assertEqual(result['status'], 'failed')
            self.assertEqual(result['runtimeStatus'], 'failed')
            self.assertIn('未安装推理运行时', result['reason'])
            self.assertEqual(record['status'], 'failed')
            stored = self.store.find_model_raw(model['id'])
            self.assertEqual(stored['runtimeStatus'], 'failed')
            self.assertIn('未安装推理运行时', stored['lastError'])
            events = [item for item in self.store.data['system_events']
                      if item['kind'] == 'model_hot_load']
            self.assertEqual(len(events), 1)
            self.assertEqual(events[0]['level'], 'error')
            self.assertIn('未安装推理运行时', events[0]['message'])
        self.assertEqual(self.runtime.list_model_versions(USER_A), [])

    def test_hot_load_reports_missing_weights_even_with_injected_runtime(self):
        model = make_model(self.store, ADMIN)
        self.store.engine.detector = lambda camera, prepared: []
        result = self.runtime.hot_load(ADMIN, model['id'])
        self.assertFalse(result['ready'])
        self.assertEqual(result['status'], 'failed')
        self.assertIn('权重文件不存在', result['reason'])
        self.assertEqual(self.store.find_model_raw(model['id'])['runtimeStatus'], 'failed')

    def test_set_rollout_switches_canary_and_records_version(self):
        model = make_model(self.store, ADMIN)
        result = self.runtime.set_rollout(ADMIN, model['id'], 'canary', 25)
        self.assertEqual(result['rolloutState'], 'canary')
        self.assertEqual(result['canaryPercent'], 25)
        self.assertEqual(result['versionRecord']['status'], 'rollout')
        active = self.runtime.set_rollout(ADMIN, model['id'], 'active', 50)
        self.assertEqual(active['rolloutState'], 'active')
        self.assertEqual(active['canaryPercent'], 0)
        disabled = self.runtime.set_rollout(ADMIN, model['id'], 'disabled')
        self.assertEqual(disabled['rolloutState'], 'disabled')
        self.assertEqual(len(self.runtime.list_model_versions(ADMIN)), 3)
        with self.assertRaises(ValueError):
            self.runtime.set_rollout(ADMIN, model['id'], 'maybe', 10)
        with self.assertRaises(ValueError):
            self.runtime.set_rollout(ADMIN, model['id'], 'canary', 101)
        with self.assertRaises(ValueError):
            self.runtime.set_rollout(ADMIN, model['id'], 'canary', -1)
        with self.assertRaises(ValueError):
            self.runtime.set_rollout(ADMIN, model['id'], 'canary')

    def test_rollback_requires_parent_and_released_version(self):
        parent = make_model(self.store, ADMIN, name='父版本', version='1.0.0')
        child = make_model(self.store, ADMIN, name='子版本', version='2.0.0',
                           parentModelId=parent['id'])
        orphan = make_model(self.store, ADMIN, name='无父版本', version='3.0.0')
        with self.assertRaises(ValueError) as no_parent:
            self.runtime.rollback_model(ADMIN, orphan['id'])
        self.assertIn('parentModelId', str(no_parent.exception))
        with self.assertRaises(ValueError) as no_release:
            self.runtime.rollback_model(ADMIN, child['id'])
        self.assertIn('可回滚版本', str(no_release.exception))
        child_bad = make_model(self.store, ADMIN, name='坏父版本', version='4.0.0',
                               parentModelId='missing-model')
        with self.assertRaises(ValueError) as missing:
            self.runtime.rollback_model(ADMIN, child_bad['id'])
        self.assertIn('父版本', str(missing.exception))
        self.runtime.hot_load(ADMIN, parent['id'])
        result = self.runtime.rollback_model(ADMIN, child['id'])
        self.assertEqual(result['rolledBackTo']['modelId'], parent['id'])
        self.assertEqual(self.store.find_model_raw(child['id'])['rolloutState'], 'disabled')
        self.assertEqual(self.store.find_model_raw(parent['id'])['rolloutState'], 'active')
        kinds = [item['kind'] for item in self.store.data['system_events']]
        self.assertIn('model_rollback', kinds)
        self.assertGreaterEqual(len(self.runtime.list_model_versions(ADMIN)), 2)


class DegradeTest(VisionRuntimeBase):
    def test_degrade_pauses_jobs_and_keeps_video(self):
        camera = make_camera(self.store, ADMIN)
        other = make_camera(self.store, ADMIN, name='另一个摄像头')
        model = make_model(self.store, ADMIN)
        job = self.runtime.create_job(ADMIN, {'cameraId': camera['id'], 'modelId': model['id'],
                                              'state': 'running'})
        other_job = self.runtime.create_job(ADMIN, {'cameraId': other['id'],
                                                    'modelId': model['id'], 'state': 'running'})
        result = self.runtime.degrade(ADMIN, 'GPU 资源不足', camera['id'])
        self.assertTrue(result['degraded'])
        self.assertTrue(result['videoRetained'])
        self.assertIn(job['id'], result['pausedJobs'])
        self.assertNotIn(other_job['id'], result['pausedJobs'])
        paused = self.runtime.store.find('inference_jobs', job['id'], ADMIN)
        self.assertEqual(paused['state'], 'paused')
        self.assertIn('GPU 资源不足', paused['note'])
        running = self.runtime.store.find('inference_jobs', other_job['id'], ADMIN)
        self.assertEqual(running['state'], 'running')
        # 实时视频能力不受影响：摄像头仍然是启用状态，未改状态为 offline。
        stored = self.store.find_camera_raw(camera['id'])
        self.assertTrue(stored['enabled'])
        self.assertEqual(stored['status'], 'online')
        self.assertEqual(stored['healthState'], 'degraded')
        events = [item for item in self.runtime.system_events(ADMIN)
                  if item['kind'] == 'inference_degraded']
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]['level'], 'warning')
        self.assertEqual(events[0]['ownerUserId'], 'admin')
        self.assertEqual(events[0]['cameraId'], camera['id'])

    def test_resume_restores_paused_jobs(self):
        camera = make_camera(self.store, ADMIN)
        model = make_model(self.store, ADMIN)
        job = self.runtime.create_job(ADMIN, {'cameraId': camera['id'], 'modelId': model['id'],
                                              'state': 'running'})
        self.runtime.degrade(ADMIN, '链路抖动', camera['id'])
        result = self.runtime.resume(ADMIN, camera['id'])
        self.assertTrue(result['resumed'])
        self.assertIn(job['id'], result['resumedJobs'])
        restored = self.runtime.store.find('inference_jobs', job['id'], ADMIN)
        if vision.VisionEngine.available_runtimes():
            self.assertEqual(restored['state'], 'running')
        else:
            self.assertEqual(restored['state'], 'stopped')
            self.assertFalse(result['runtimeReady'])
        self.assertFalse(self.store.find_camera_raw(camera['id'])['inferenceDegraded'])
        kinds = [item['kind'] for item in self.runtime.system_events(ADMIN)]
        self.assertIn('inference_resumed', kinds)

    def test_degrade_global_scope_and_permission(self):
        camera_a = make_camera(self.store, USER_A)
        camera_b = make_camera(self.store, USER_B)
        model = make_model(self.store, ADMIN)
        job_a = self.runtime.create_job(USER_A, {'cameraId': camera_a['id'],
                                                 'modelId': model['id'], 'state': 'running'})
        job_b = self.runtime.create_job(USER_B, {'cameraId': camera_b['id'],
                                                 'modelId': model['id'], 'state': 'running'})
        result = self.runtime.degrade(USER_A, '资源紧张')
        self.assertIn(job_a['id'], result['pausedJobs'])
        self.assertNotIn(job_b['id'], result['pausedJobs'])
        with self.assertRaises(PermissionError):
            self.runtime.degrade(USER_B, '越权操作', camera_a['id'])
        with self.assertRaises(ValueError):
            self.runtime.degrade(ADMIN, '   ')
        with self.assertRaises(LookupError):
            self.runtime.degrade(ADMIN, '摄像头不存在', 'missing-camera')

    def test_system_events_limit_and_visibility(self):
        camera = make_camera(self.store, USER_A)
        self.runtime.degrade(USER_A, '降级演练', camera['id'])
        self.runtime.resume(USER_A, camera['id'])
        rows = self.runtime.system_events(USER_A)
        self.assertEqual(len(rows), 2)
        self.assertEqual(self.runtime.system_events(USER_B), [])
        self.assertEqual(len(self.runtime.system_events(ADMIN)), 2)
        self.assertEqual(len(self.runtime.system_events(ADMIN, limit=1)), 1)
        with self.assertRaises(ValueError):
            self.runtime.system_events(ADMIN, limit=0)

    def test_persistence_roundtrip(self):
        camera = make_camera(self.store, ADMIN)
        model = make_model(self.store, ADMIN)
        self.runtime.health_record(ADMIN, camera['id'], {'status': 'online'})
        self.runtime.create_job(ADMIN, {'cameraId': camera['id'], 'modelId': model['id']})
        self.runtime.hot_load(ADMIN, model['id'])
        reloaded = vision.VisionStore(self.directory).load()
        runtime = VisionRuntime(reloaded)
        self.assertEqual(len(runtime.list_health(ADMIN)), 1)
        self.assertEqual(len(runtime.list_jobs(ADMIN)), 1)
        self.assertEqual(len(runtime.list_model_versions(ADMIN)), 1)
        self.assertTrue(runtime.system_events(ADMIN))


if __name__ == '__main__':
    unittest.main()
