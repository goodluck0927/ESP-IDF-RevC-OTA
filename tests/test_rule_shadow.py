import sys
import unittest
from pathlib import Path


PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / 'apps' / 'monitor-web'))

from rule_shadow import (  # noqa: E402
    LeaseConflict,
    RuleValidationError,
    evaluate_shadow_rules,
    expire_leases,
    request_lease,
    validate_shadow_rule,
)


def output_rule(rule_id, state, priority=10, hold_ms=1000, cooldown_ms=5000):
    return {
        'id': rule_id,
        'enabled': True,
        'match': 'all',
        'conditions': [{'field': 'temperature', 'op': 'gte', 'value': 30}],
        'hold_ms': hold_ms,
        'cooldown_ms': cooldown_ms,
        'actions': [{'type': 'set_output', 'target_id': 'fan-shadow', 'state': state}],
        'priority': priority,
    }


class RuleShadowTest(unittest.TestCase):
    def test_hold_cooldown_trigger_once_recover_and_persist(self):
        rule = output_rule('hot', 'on', hold_ms=1000, cooldown_ms=5000)
        actions, events, state = evaluate_shadow_rules(
            [rule], {'temperature': 31}, 1000, sample_id='sample-1')
        self.assertEqual(actions, [])
        actions, events, state = evaluate_shadow_rules(
            [rule], {'temperature': 31}, 2000, state, 'sample-2')
        self.assertEqual(len(actions), 1)
        self.assertEqual(events[0]['status'], 'triggered')
        actions, _, state = evaluate_shadow_rules(
            [rule], {'temperature': 31}, 3000, state, 'sample-3')
        self.assertEqual(actions, [])
        evaluate_shadow_rules([rule], {'temperature': 29}, 4000, state, 'sample-4')
        actions, _, state = evaluate_shadow_rules(
            [rule], {'temperature': 31}, 5000, state, 'sample-5')
        self.assertEqual(actions, [])
        actions, _, state = evaluate_shadow_rules(
            [rule], {'temperature': 31}, 7000, state, 'sample-6')
        self.assertEqual(len(actions), 1)
        self.assertEqual(state['hot']['last_triggered_ms'], 7000)

    def test_equal_priority_opposite_actions_block_all(self):
        rules = [output_rule('turn-on', 'on', priority=10), output_rule('turn-off', 'off', priority=10)]
        _, _, state = evaluate_shadow_rules(rules, {'temperature': 31}, 1000, sample_id='sample-1')
        actions, _, _ = evaluate_shadow_rules(rules, {'temperature': 31}, 2000, state, 'sample-2')
        self.assertEqual(actions, [])

    def test_higher_priority_wins_opposite_action(self):
        rules = [output_rule('turn-on', 'on', priority=10), output_rule('turn-off', 'off', priority=20)]
        _, _, state = evaluate_shadow_rules(rules, {'temperature': 31}, 1000, sample_id='sample-1')
        actions, _, _ = evaluate_shadow_rules(rules, {'temperature': 31}, 2000, state, 'sample-2')
        self.assertEqual(actions, [{
            'type': 'set_output',
            'target_id': 'fan-shadow',
            'state': 'off',
            'rule_id': 'turn-off',
        }])

    def test_same_rule_cannot_request_on_and_off(self):
        rule = output_rule('invalid', 'on')
        rule['actions'].append({'type': 'set_output', 'target_id': 'fan-shadow', 'state': 'off'})
        with self.assertRaisesRegex(RuleValidationError, 'on and off'):
            validate_shadow_rule(rule)

    def test_lease_set_renew_and_expiry(self):
        leases = request_lease({}, target_id='fan-shadow', owner_id='rules', lease_id='lease-a',
                               mode='server_auto', now_ms=1000, ttl_ms=5000, operation='set')
        with self.assertRaises(LeaseConflict):
            request_lease(leases, target_id='fan-shadow', owner_id='other', lease_id='lease-b',
                          mode='server_auto', now_ms=2000, ttl_ms=5000, operation='set')
        renewed = request_lease(leases, target_id='fan-shadow', owner_id='rules', lease_id='lease-a',
                                mode='server_auto', now_ms=5000, ttl_ms=5000, operation='renew')
        self.assertEqual(renewed['fan-shadow']['expires_ms'], 10000)
        self.assertEqual(expire_leases(renewed, 10000), {})
        with self.assertRaises(LeaseConflict):
            request_lease({}, target_id='fan-shadow', owner_id='rules', lease_id='lease-a',
                          mode='server_auto', now_ms=10000, ttl_ms=5000, operation='renew')


if __name__ == '__main__':
    unittest.main()
