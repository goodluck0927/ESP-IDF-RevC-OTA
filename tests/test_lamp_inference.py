"""Regression coverage for the two-lamp state tracker with synthetic detections."""
from pathlib import Path
from threading import Lock
from types import SimpleNamespace
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'apps' / 'monitor-web'))
from lamp_inference import LampInference, LampTracker
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'deploy' / 'hosts'))
from vision_yolo_gateway import has_emitting_core


REGIONS = {'lamp1': [0.0, 0.0, 0.4, 1.0], 'lamp2': [0.6, 0.0, 1.0, 1.0]}


def detection(lamp, state):
    return {
        'label': f'bulb_{state}',
        'bbox': [0.1, 0.1, 0.3, 0.5] if lamp == 1 else [0.7, 0.1, 0.9, 0.5],
        'confidence': 0.85,
    }


class LampInferenceTest(unittest.TestCase):
    def test_four_lamp_combinations_require_three_consistent_detections(self):
        for states in [('off', 'off'), ('on', 'off'), ('off', 'on'), ('on', 'on')]:
            with self.subTest(states=states):
                tracker = LampTracker(REGIONS)
                detections = [detection(lamp, state) for lamp, state in enumerate(states, 1)]
                for _ in range(2):
                    observations, changes = tracker.update(detections)
                    self.assertEqual([row['state'] for row in observations], ['unknown', 'unknown'])
                    self.assertEqual(changes, [])
                    self.assertEqual([row['reason'] for row in observations], ['stabilizing', 'stabilizing'])
                observations, changes = tracker.update(detections)
                self.assertEqual(tuple(row['state'] for row in observations), states)
                self.assertEqual(changes, [])

    def test_missing_occluded_and_conflicting_boxes_do_not_count_as_off(self):
        out_of_region = {**detection(1, 'on'), 'bbox': [0.45, 0.1, 0.55, 0.5]}
        scenarios = [
            ([], ['no_detection', 'no_detection']),
            ([out_of_region], ['outside_region', 'outside_region']),
            ([detection(1, 'occluded')], ['occluded', 'outside_region']),
            ([detection(1, 'on'), detection(1, 'off')], ['conflicting_detections', 'outside_region']),
            ([{**detection(1, 'off'), 'label': 'bulb'}], ['state_unclassified', 'outside_region']),
        ]
        for detections, reasons in scenarios:
            with self.subTest(detections=detections):
                tracker = LampTracker(REGIONS)
                for _ in range(3):
                    tracker.update([detection(1, 'on'), detection(2, 'on')])
                for _ in range(3):
                    observations, changes = tracker.update(detections)
                    self.assertEqual([row['state'] for row in observations], ['unknown', 'unknown'])
                    self.assertEqual([row['reason'] for row in observations], reasons)
                    self.assertEqual(changes, [])


    def test_same_lamp_with_clear_confidence_margin_can_be_confirmed(self):
        on = detection(1, 'on')
        off = {**detection(1, 'off'), 'confidence': 0.45, 'bbox': [0.101, 0.101, 0.301, 0.501]}
        tracker = LampTracker(REGIONS)
        for _ in range(2):
            lamps, events = tracker.update([off, on])
            self.assertEqual(lamps[0]['reason'], 'stabilizing')
            self.assertFalse(events)
        lamps, events = tracker.update([off, on])
        self.assertEqual(lamps[0]['state'], 'on')
        self.assertFalse(events)

    def test_separate_boxes_close_scores_and_occlusion_stay_unknown(self):
        on = detection(1, 'on')
        cases = (
            {**detection(1, 'off'), 'confidence': 0.4, 'bbox': [0.31, 0.1, 0.39, 0.5]},
            {**detection(1, 'off'), 'confidence': 0.75},
            {**detection(1, 'occluded'), 'confidence': 0.4},
        )
        for other in cases:
            with self.subTest(other=other):
                tracker = LampTracker(REGIONS)
                for _ in range(3):
                    lamps, events = tracker.update([on, other])
                    self.assertEqual(lamps[0]['reason'], 'conflicting_detections')
                    self.assertFalse(events)


    def test_wrong_frame_size_clears_previous_confirmation(self):
        engine = LampInference.__new__(LampInference)
        engine.camera_id = 'test-camera'
        engine.model_version = 'test-model'
        engine.frame_size = [1920, 1080]
        engine.lock = Lock()
        engine.tracker = LampTracker(REGIONS)
        on = detection(1, 'on')
        off = detection(1, 'off')
        for _ in range(3):
            engine.tracker.update([on])
        engine.preview = SimpleNamespace(source=lambda _: 'test-source')
        engine.store = Mock()
        engine.store.find_camera_raw.return_value = {'enabled': True}
        engine.store.find_model_raw.return_value = {'rolloutState': 'active', 'runtimeStatus': 'ready'}
        engine._get_model = Mock(return_value='test-model-id')
        engine._predict = Mock(side_effect=[(704, 576, [off]), *[(1920, 1080, [off])] * 3])
        with patch('lamp_inference.jpeg_frames', return_value=(b'jpeg' for _ in range(4))), \
                patch.object(engine, '_publish', wraps=engine._publish) as publish:
            engine._run_stream('test-source')
        self.assertEqual(publish.call_args_list[0].args, ('calibration_mismatch',))
        self.assertFalse(publish.call_args_list[0].kwargs['calibrated'])
        self.assertEqual(publish.call_args_list[1].kwargs['lamps'][0]['state'], 'unknown')
        self.assertEqual(publish.call_args_list[3].kwargs['lamps'][0]['state'], 'off')
        engine.store.add_inference_event.assert_not_called()

    def test_lit_core_requires_localized_light_inside_the_bulb(self):
        try:
            import numpy as np
        except ImportError:
            self.skipTest('NumPy is installed on the inference gateway')
        box = [0.3, 0.2, 0.6, 0.7]
        off = np.full((100, 100, 3), 170, dtype=np.uint8)
        lit = off.copy()
        lit[45:70, 33:57] = 254
        self.assertTrue(has_emitting_core(lit, box))
        self.assertFalse(has_emitting_core(off, box))
        self.assertFalse(has_emitting_core(np.full_like(off, 254), box))
        self.assertFalse(has_emitting_core(lit, [0.29, 0.6, 0.33, 0.7]))
