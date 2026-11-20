"""Pure shadow evaluator for future rule leases, holds, cooldowns, and conflicts."""
from math import isfinite


MAX_LEASE_MS = 15000
COMPARISONS = {
    'gt': lambda value, threshold: value > threshold,
    'gte': lambda value, threshold: value >= threshold,
    'lt': lambda value, threshold: value < threshold,
    'lte': lambda value, threshold: value <= threshold,
    'eq': lambda value, threshold: value == threshold,
}


class RuleValidationError(ValueError):
    pass


class LeaseConflict(ValueError):
    pass


def _number(value, name, minimum, maximum):
    if type(value) not in (int, float) or not isfinite(value) or not minimum <= value <= maximum:
        raise RuleValidationError(f'{name} is invalid')
    return value


def validate_shadow_rule(rule):
    if not isinstance(rule, dict):
        raise RuleValidationError('rule must be an object')
    if not isinstance(rule.get('id'), str) or not rule['id']:
        raise RuleValidationError('rule id is invalid')
    if type(rule.get('enabled')) is not bool:
        raise RuleValidationError('enabled is invalid')
    if rule.get('match') not in ('all', 'any'):
        raise RuleValidationError('match is invalid')
    conditions = rule.get('conditions')
    if not isinstance(conditions, list) or not 1 <= len(conditions) <= 8:
        raise RuleValidationError('conditions are invalid')
    for condition in conditions:
        if not isinstance(condition, dict) or not isinstance(condition.get('field'), str):
            raise RuleValidationError('condition is invalid')
        if condition.get('op') not in COMPARISONS:
            raise RuleValidationError('condition op is invalid')
        _number(condition.get('value'), 'condition value', -1e12, 1e12)
    _number(rule.get('hold_ms'), 'hold_ms', 0, 24 * 60 * 60 * 1000)
    _number(rule.get('cooldown_ms'), 'cooldown_ms', 0, 7 * 24 * 60 * 60 * 1000)
    _number(rule.get('priority', 0), 'priority', -1_000_000, 1_000_000)
    actions = rule.get('actions')
    if not isinstance(actions, list) or not actions:
        raise RuleValidationError('actions are invalid')
    output_states = {}
    for action in actions:
        if not isinstance(action, dict) or action.get('type') not in ('alarm', 'set_output'):
            raise RuleValidationError('action is invalid')
        if action['type'] == 'set_output':
            if not isinstance(action.get('target_id'), str) or not action['target_id']:
                raise RuleValidationError('action target is invalid')
            if action.get('state') not in ('on', 'off'):
                raise RuleValidationError('action state is invalid')
            output_states.setdefault(action['target_id'], set()).add(action['state'])
    if any(len(states) > 1 for states in output_states.values()):
        raise RuleValidationError('one rule cannot request on and off for one target')
    return rule


def _condition_matches(condition, readings):
    value = readings.get(condition['field'])
    if type(value) not in (int, float) or not isfinite(value):
        return False
    return COMPARISONS[condition['op']](value, condition['value'])


def rule_matches(rule, readings):
    results = [_condition_matches(condition, readings) for condition in rule['conditions']]
    return all(results) if rule['match'] == 'all' else any(results)


def new_shadow_state(rules):
    return {
        rule['id']: {
            'since_ms': None,
            'last_triggered_ms': None,
            'latched': False,
            'last_sample_id': None,
        }
        for rule in rules
    }


def evaluate_shadow_rules(rules, readings, now_ms, state=None, sample_id=None):
    """Return proposed actions only; this function never sends device commands."""
    validated = [validate_shadow_rule(rule) for rule in rules]
    state = new_shadow_state(validated) if state is None else state
    proposals = []
    events = []
    for rule in validated:
        item = state.setdefault(rule['id'], {
            'since_ms': None,
            'last_triggered_ms': None,
            'latched': False,
            'last_sample_id': None,
        })
        if sample_id is not None and item['last_sample_id'] == sample_id:
            continue
        item['last_sample_id'] = sample_id
        matched = rule['enabled'] and rule_matches(rule, readings)
        if not matched:
            item.update(since_ms=None, latched=False)
            continue
        if item['since_ms'] is None:
            item['since_ms'] = now_ms
        held = now_ms - item['since_ms'] >= rule['hold_ms']
        cooled = (
            item['last_triggered_ms'] is None
            or now_ms - item['last_triggered_ms'] >= rule['cooldown_ms']
        )
        if not held or item['latched'] or not cooled:
            continue
        item.update(last_triggered_ms=now_ms, latched=True)
        for action in rule['actions']:
            proposals.append({**action, 'rule_id': rule['id'], 'priority': rule.get('priority', 0)})
        events.append({'rule_id': rule['id'], 'status': 'triggered', 'at_ms': now_ms})
    return arbitrate_actions(proposals), events, state


def arbitrate_actions(proposals):
    outputs = {}
    for proposal in proposals:
        if proposal.get('type') == 'set_output':
            outputs.setdefault(proposal['target_id'], []).append(proposal)

    blocked_targets = set()
    selected = []
    selected_proposals = []
    for target_id, actions in outputs.items():
        maximum = max(action['priority'] for action in actions)
        top = [action for action in actions if action['priority'] == maximum]
        if len({action['state'] for action in top}) > 1:
            blocked_targets.add(target_id)
            continue
        chosen = top[0]
        selected.append({k: v for k, v in chosen.items() if k != 'priority'})
        selected_proposals.append(chosen)

    result = []
    for proposal in proposals:
        if proposal.get('type') == 'alarm':
            result.append({k: v for k, v in proposal.items() if k != 'priority'})
        elif proposal['target_id'] not in blocked_targets and proposal in selected_proposals:
            result.append({k: v for k, v in proposal.items() if k != 'priority'})
    return result


def expire_leases(leases, now_ms):
    return {
        target_id: lease
        for target_id, lease in leases.items()
        if lease['expires_ms'] > now_ms
    }


def request_lease(leases, *, target_id, owner_id, lease_id, mode, now_ms, ttl_ms, operation):
    if operation not in ('set', 'renew'):
        raise LeaseConflict('lease operation is invalid')
    if not all(isinstance(value, str) and value for value in (target_id, owner_id, lease_id, mode)):
        raise LeaseConflict('lease identity is invalid')
    if type(ttl_ms) is not int or not 1 <= ttl_ms <= MAX_LEASE_MS:
        raise LeaseConflict('lease ttl is invalid')
    active = expire_leases(leases, now_ms)
    current = active.get(target_id)
    if current and (current['owner_id'] != owner_id or current['lease_id'] != lease_id):
        raise LeaseConflict('target already has an active lease')
    if operation == 'renew' and current is None:
        raise LeaseConflict('lease to renew has expired')
    active[target_id] = {
        'owner_id': owner_id,
        'lease_id': lease_id,
        'mode': mode,
        'expires_ms': now_ms + ttl_ms,
    }
    return active
