"""Read or switch a commissioned ESP8266 on its own local MQTT route."""

import argparse
from contextlib import contextmanager, nullcontext
import ipaddress
import json
import os
from pathlib import Path
from queue import Empty, Queue
import re
import sys
import time
from uuid import uuid4

import paho.mqtt.client as mqtt


PROFILE_DIR = Path(os.environ.get(
    'ACTUATOR_PROFILE_DIR',
    Path(__file__).resolve().parents[1] / '.dev' / 'actuators',
))
LAN = tuple(map(ipaddress.ip_network, ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8')))
ROLE_RE = re.compile(r'[a-z][a-z0-9_]{0,31}')


SINGLE = 'revc-single-topic-v1'


class SharedControlRouteError(RuntimeError):
    """The role's MQTT command would reach more than one physical board."""


def require_dedicated_route(profile):
    if profile.get('shared_control_route', False) is not False:
        raise SharedControlRouteError('Multiple boards share this control route.')


def normalize_profile(role, raw):
    profile = dict(raw)
    if not isinstance(role, str) or not ROLE_RE.fullmatch(role) or profile['role'] != role:
        raise ValueError('role mismatch')
    host = profile.get('host')
    if not isinstance(host, str) or not host:
        raise ValueError('缺少 MQTT 地址')
    try:
        address = ipaddress.ip_address(host)
    except ValueError as error:
        raise ValueError('MQTT 地址不是合法 IP') from error
    if not any(address in subnet for subnet in LAN):
        raise ValueError('expected a local IPv4 broker')
    protocol = profile.get('protocol')
    if protocol == SINGLE:
        channel = profile.get('channel')
        if not isinstance(channel, str) or not channel:
            raise ValueError('缺少专属通道')
        if any(profile.get(key, channel) != channel for key in ('status_topic', 'control_topic')):
            raise ValueError('one board must use one exact topic')
        profile.update(status_topic=channel, control_topic=channel)
        topics = [channel]
    elif protocol == 'zhny-legacy':
        missing = [k for k in ('status_topic', 'auto_topic', 'control_topic') if not profile.get(k)]
        if missing:
            raise ValueError('缺少订阅主题：' + '、'.join(missing))
        topics = [profile[k] for k in ('status_topic', 'auto_topic', 'control_topic')]
        if len(set(topics)) != 3:
            raise ValueError('expected distinct legacy topics')
    else:
        raise ValueError('unsupported protocol')
    if any(not isinstance(t, str) or not t or any(c in t for c in '\x00+#') for t in topics):
        raise ValueError('expected exact topics')
    if type(profile.get('shared_control_route', False)) is not bool:
        raise ValueError('invalid control route flag')
    if not profile.get('device_id') or not profile.get('username') or type(profile.get('active_low')) is not bool:
        raise ValueError('incomplete board profile')
    return profile


def load_profile(role):
    if not isinstance(role, str) or not ROLE_RE.fullmatch(role):
        raise ValueError('unknown role')
    raw = json.loads((PROFILE_DIR / (role + '.json')).read_text(encoding='utf-8-sig'))
    profile = normalize_profile(role, raw)
    password = (PROFILE_DIR / (role + '.password')).read_text(encoding='utf-8-sig').rstrip('\r\n')
    if not password:
        raise ValueError('missing credential')
    return profile, password


def read_report(message, profile):
    if message.retain or message.topic != profile['status_topic'] or len(message.payload) > 8192:
        return None
    try:
        item = json.loads(message.payload)
    except (ValueError, UnicodeError, RecursionError):
        return None
    if not isinstance(item, dict) or item.get('device_id') != profile['device_id']:
        return None
    output = item.get('output')
    state = item.get('state')
    if not isinstance(output, dict) or state not in ('on', 'off') or type(item.get('auto_mode')) is not bool:
        return None
    if type(output.get('gpio')) is not int or output['gpio'] != profile['gpio'] or output.get('active_low') is not profile['active_low']:
        return None
    expected = int((state == 'on') != profile['active_low'])
    if type(output.get('level')) is not int or output['level'] != expected:
        return None
    report = dict(state=state, mode='auto' if item['auto_mode'] else 'manual', gpio=output['gpio'], level=expected)
    if profile.get('protocol') == SINGLE:
        session = item.get('session')
        seq = item.get('seq')
        reply = item.get('reply_to')
        if (item.get('kind') != 'status' or not isinstance(session, str) or not re.fullmatch(r'[a-f0-9]{16}', session)
                or type(seq) is not int or not 0 <= seq <= 0xffffffff
                or (reply is not None and (not isinstance(reply, str) or not re.fullmatch(r'[a-f0-9]{32}', reply)))):
            return None
        report.update(session=session, seq=seq, reply_to=reply)
        # Board-side clock passed through for arrival-vs-generation diagnostics; the
        # console uses it only to count backwards steps, never to infer reboots.
        uptime = item.get('uptime_ms')
        if type(uptime) is int and 0 <= uptime <= 0xffffffff:
            report['uptime_ms'] = uptime
    return report


def wait_item(queue, end, permit):
    if permit is None:
        return queue.get(timeout=max(0, end - time.monotonic()))
    while True:
        permit.check()
        remaining = end - time.monotonic()
        if remaining <= 0:
            raise Empty
        try:
            value = queue.get(timeout=min(remaining, 0.1))
        except Empty:
            continue
        permit.check()
        return value


def wait_report(events, after, *, state=None, manual=False, match=None, timeout=15, permit=None):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            received, report = wait_item(events, end, permit)
        except Empty:
            break
        if received < after or (state is not None and report['state'] != state) or (manual and report['mode'] != 'manual'):
            continue
        if not match or all(report.get(key) == value for key, value in match.items()):
            return report
    raise TimeoutError('no matching fresh board status')


@contextmanager
def connection(profile, password, *, permit=None):
    events = Queue()
    ready = Queue()
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id='relay-maint-' + uuid4().hex[:12], reconnect_on_failure=False)
    client.connect_timeout = 4
    client.username_pw_set(profile['username'], password)

    def on_connect(c, userdata, flags, reason, props):
        if reason.is_failure or c.subscribe(profile['status_topic'], qos=1)[0] != mqtt.MQTT_ERR_SUCCESS:
            ready.put(False)

    def on_subscribe(c, userdata, mid, reasons, props):
        ready.put(bool(reasons) and all(not reason.is_failure for reason in reasons))

    def on_message(c, userdata, msg):
        report = read_report(msg, profile)
        if report is not None:
            events.put((time.monotonic(), report))

    client.on_connect = on_connect
    client.on_subscribe = on_subscribe
    client.on_message = on_message
    if permit is not None:
        permit.check()
    client.connect(profile['host'], profile['port'], keepalive=20)
    client.loop_start()
    try:
        try:
            subscribed = wait_item(ready, time.monotonic() + 5, permit)
        except Empty:
            raise TimeoutError('subscription timed out') from None
        if not subscribed:
            raise RuntimeError('broker declined subscription')
        yield client, events
    finally:
        client.disconnect()
        client.loop_stop()


def send(client, profile, route, fields, *, permit=None):
    require_dedicated_route(profile)
    payload = json.dumps({**fields, 'target_device_id': profile['device_id']})
    with permit.publishing() if permit is not None else nullcontext():
        receipt = client.publish(profile[route], payload, qos=1, retain=False)
    if permit is None:
        receipt.wait_for_publish(timeout=4)
    else:
        end = time.monotonic() + 4
        while not receipt.is_published() and (remaining := end - time.monotonic()) > 0:
            permit.check()
            receipt.wait_for_publish(timeout=min(remaining, 0.1))
        permit.check()
    if not receipt.is_published():
        raise TimeoutError('broker confirmation timed out')
    return time.monotonic()


def operate(profile, password, action, *, permit=None):
    if action not in ('status', 'on', 'off'):
        raise ValueError('unknown action')
    if action != 'status':
        require_dedicated_route(profile)
    options = {'permit': permit} if permit is not None else {}
    with connection(profile, password, **options) as (client, events):
        current = wait_report(events, time.monotonic(), **options)
        if action == 'status':
            return current
        if profile.get('protocol') == SINGLE:
            command_id = uuid4().hex
            seq = current['seq'] + 1
            match = dict(reply_to=command_id, seq=seq, session=current['session'])
            start = time.monotonic()
            send(client, profile, 'control_topic', dict(kind='command', command=action, command_id=command_id,
                                                       seq=seq, session=current['session']), **options)
            return wait_report(events, start, state=action, manual=True, match=match, **options)
        if current['mode'] != 'manual':
            after = send(client, profile, 'auto_topic', {'auto_mode': False}, **options)
            wait_report(events, after, manual=True, **options)
        after = send(client, profile, 'control_topic', {'command': action}, **options)
        return wait_report(events, after, state=action, manual=True, **options)


def format_report(role, report, *, shared=False):
    label = f"{role} (shared route)" if shared else role
    return f"{label}  {report['mode']}  {report['state']}  GPIO{report['gpio']}={report['level']}"


def watch(profile, password):
    started = time.monotonic()
    with connection(profile, password) as (_, events):
        while True:
            report = wait_report(events, started)
            print(time.strftime('%H:%M:%S'), format_report(profile['role'], report, shared=profile.get('shared_control_route', False)), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('role')
    parser.add_argument('action', choices=('status', 'watch', 'off', 'on'))
    args = parser.parse_args()
    try:
        profile, password = load_profile(args.role)
        if args.action == 'watch':
            watch(profile, password)
            return 0
        result = operate(profile, password, args.action)
    except KeyboardInterrupt:
        return 0
    except SharedControlRouteError:
        print(f'{args.role}: multiple boards share this MQTT route. Only status and watch are available.', file=sys.stderr)
        return 2
    except FileNotFoundError:
        print('No local commissioning profile or credential for this role.', file=sys.stderr)
        return 2
    except (OSError, RuntimeError, ValueError, KeyError, TypeError) as error:
        print(f'Board state unconfirmed ({type(error).__name__}). Run status to check.', file=sys.stderr)
        return 1
    print(format_report(args.role, result, shared=profile.get('shared_control_route', False)))
    return 0


if __name__ == '__main__':
    sys.exit(main())
