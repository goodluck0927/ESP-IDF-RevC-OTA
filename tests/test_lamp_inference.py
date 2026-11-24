"""Regression coverage for the two-lamp state tracker with synthetic detections."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'apps' / 'monitor-web'))
from lamp_inference import LampTracker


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
                observations, changes = tracker.update(detections)
                self.assertEqual(tuple(row['state'] for row in observations), states)
                self.assertEqual(changes, [])

    def test_missing_occluded_and_conflicting_boxes_do_not_count_as_off(self):
        scenarios = [[], [detection(1, 'occluded')], [detection(1, 'on'), detection(1, 'off')]]
        for detections in scenarios:
            with self.subTest(detections=detections):
                tracker = LampTracker(REGIONS)
                for _ in range(3):
                    tracker.update([detection(1, 'on'), detection(2, 'on')])
                for _ in range(3):
                    observations, changes = tracker.update(detections)
                    self.assertEqual([row['state'] for row in observations], ['unknown', 'unknown'])
                    self.assertEqual(changes, [])
