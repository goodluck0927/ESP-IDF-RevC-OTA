"""Single-topic commands must be addressed, and only their matching status completes a switch."""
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


class SingleChannelTest(unittest.TestCase):
    profile = dict(role='lamp2', protocol=relay.SINGLE, channel='example/one', username='local', host='127.0.0.1',
                   device_id='fixture-lamp', active_low=True, gpio=0, port=1883)
    state = dict(kind='status', device_id='fixture-lamp', session='a'*16, seq=4, state='off', auto_mode=False,
                 output=dict(gpio=0, level=1, active_low=True))

    def test_one_exact_topic_for_both_directions(self):
        p = relay.normalize_profile('lamp2', self.profile)
        self.assertEqual(p['status_topic'], p['control_topic'])
        for overrides in (dict(channel='a/#'), dict(control_topic='example/two'), dict(role='lamp1')):
            with self.subTest(overrides=overrides), self.assertRaises(ValueError):
                relay.normalize_profile('lamp2', {**self.profile, **overrides})

    def test_echo_and_invalid_envelopes_do_not_count_as_reports(self):
        p = relay.normalize_profile('lamp2', self.profile)
        def read(**changes):
            message = SimpleNamespace(topic=p['channel'], retain=False, payload=json.dumps({**self.state, **changes}).encode())
            return relay.read_report(message, p)
        self.assertEqual(read()['session'], self.state['session'])
        for changes in (dict(kind='command'), dict(device_id='other'), dict(seq=True), dict(session=''), dict(reply_to='wrong')):
            with self.subTest(changes=changes):
                self.assertIsNone(read(**changes))

    def test_uptime_passes_through_only_when_a_bounded_integer(self):
        p = relay.normalize_profile('lamp2', self.profile)
        def read(**changes):
            message = SimpleNamespace(topic=p['channel'], retain=False, payload=json.dumps({**self.state, **changes}).encode())
            return relay.read_report(message, p)
        self.assertEqual(read(uptime_ms=1234)['uptime_ms'], 1234)
        self.assertNotIn('uptime_ms', read())  # legacy boards omit the board clock
        for bad in (dict(uptime_ms=-1), dict(uptime_ms=True), dict(uptime_ms=2**32), dict(uptime_ms='9000')):
            with self.subTest(bad=bad):
                self.assertNotIn('uptime_ms', read(**bad))

    def test_switch_waits_for_current_command_reply(self):
        p = relay.normalize_profile('lamp2', self.profile)
        start = dict(state='off', mode='manual', gpio=0, level=1, session='a'*16, seq=4, reply_to=None)
        events = Queue()
        events.put((101, start))
        client = Mock()
        def publish(topic, payload, **options):
            self.assertEqual(topic, p['channel'])
            self.assertEqual(options, dict(qos=1, retain=False))
            item = json.loads(payload)
            self.assertEqual((item['target_device_id'], item['kind'], item['command'], item['session'], item['seq']),
                             ('fixture-lamp', 'command', 'on', 'a'*16, 5))
            correct = {**start, 'state':'on', 'level':0, 'seq':5, 'reply_to':item['command_id']}
            for change in (dict(reply_to=None), dict(session='b'*16), dict(seq=1), dict(reply_to='0'*32), {}):
                events.put((102, {**correct, **change}))
            receipt = Mock(); receipt.is_published.return_value = True
            return receipt
        client.publish.side_effect = publish
        with patch.object(relay,'connection',return_value=nullcontext((client, events))), patch.object(relay.time,'monotonic',return_value=100):
            acknowledged = relay.operate(p, 'fixture-only', 'on')
        self.assertTrue(events.empty())
        self.assertEqual((acknowledged['seq'], acknowledged['session']), (5, 'a'*16))
        client.publish.assert_called_once()


if __name__ == '__main__':
    unittest.main()
