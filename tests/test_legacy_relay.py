"""Legacy relay reports are the only confirmation available before M2 firmware."""
from contextlib import nullcontext
import json
from pathlib import Path
from queue import Queue
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import relay


class RelayEvidenceTest(unittest.TestCase):
    profile = dict(device_id='example-node', status_topic='example/status', control_topic='example/control', gpio=0, active_low=True)

    def message(self, *, retain=False, topic='example/status', **changes):
        body = dict(device_id='example-node', state='off', auto_mode=False, output=dict(gpio=0, level=1, active_low=True))
        return SimpleNamespace(topic=topic, retain=retain, payload=json.dumps({**body, **changes}).encode())

    def test_target_pin_and_nonretained_status_required(self):
        report = relay.read_report(self.message(), self.profile)
        self.assertEqual(report, dict(state='off', mode='manual', gpio=0, level=1))
        for amendment in [dict(retain=True), dict(topic='example/other'), dict(device_id='other-node'), dict(state='on'),
                          dict(auto_mode=0), dict(output=dict(gpio=2, level=1, active_low=True))]:
            with self.subTest(amendment=amendment):
                self.assertIsNone(relay.read_report(self.message(**amendment), self.profile))

    def test_drop_observations_from_before_send_or_wrong_mode(self):
        events = Queue()
        for t, mode, state in [(9, 'manual', 'on'), (11, 'auto', 'on'), (13, 'manual', 'off')]:
            events.put((t, dict(state=state, mode=mode)))
        with self.assertRaises(TimeoutError):
            relay.wait_report(events, 10, state='on', manual=True, timeout=0.03)

    def test_missing_manual_confirmation_prevents_energizing(self):
        with patch.object(relay, 'connection', return_value=nullcontext((Mock(), Queue()))), \
             patch.object(relay, 'wait_report', side_effect=[dict(mode='auto'), TimeoutError()]), \
             patch.object(relay, 'send') as send:
            with self.assertRaises(TimeoutError):
                relay.operate(self.profile, 'test-only', 'on')
            self.assertEqual(send.call_count, 1)
            self.assertEqual(send.call_args.args[2:], ('auto_topic', {'auto_mode': False}))

    def test_publish_exact_target_and_never_retain(self):
        client = Mock()
        client.publish.return_value.is_published.return_value = True
        relay.send(client, self.profile, 'control_topic', {'command': 'off'})
        (topic, body), options = client.publish.call_args
        self.assertEqual(topic, self.profile['control_topic'])
        self.assertEqual(json.loads(body), {'target_device_id': self.profile['device_id'], 'command': 'off'})
        self.assertEqual(options, dict(qos=1, retain=False))

    def test_shared_route_stops_both_controls_before_connect_or_publish(self):
        profile = {**self.profile, 'shared_control_route': True}
        with patch.object(relay, 'connection') as connection:
            for action in ('off', 'on'):
                with self.subTest(action=action), self.assertRaises(relay.SharedControlRouteError):
                    relay.operate(profile, 'test-only', action)
            connection.assert_not_called()
        client = Mock()
        with self.assertRaises(relay.SharedControlRouteError):
            relay.send(client, profile, 'control_topic', {'command': 'off'})
        client.publish.assert_not_called()

    def test_shared_route_still_allows_passive_status(self):
        expected = dict(mode='manual', state='off')
        with patch.object(relay, 'connection', return_value=nullcontext((Mock(), Queue()))), \
             patch.object(relay, 'wait_report', return_value=expected), patch.object(relay, 'send') as send:
            self.assertEqual(relay.operate({**self.profile, 'shared_control_route': True}, 'test-only', 'status'), expected)
            send.assert_not_called()

    def test_no_toggle(self):
        with self.assertRaises(ValueError):
            relay.operate(self.profile, 'test-only', 'toggle')


if __name__ == '__main__':
    unittest.main()
