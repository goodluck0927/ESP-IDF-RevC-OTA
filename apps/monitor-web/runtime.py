"""Live views of enrolled relay reports and the gateway's exact telemetry subscription."""
from collections import deque
from math import ceil, isfinite
from pathlib import Path
from queue import Empty
import json
import logging
import sys
import threading
import time
from uuid import uuid4

import paho.mqtt.client as mqtt

PROJECT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(PROJECT / 'tools'))
import relay

ROLES = ('lamp1', 'lamp2', 'fan')
FIELDS = ('temperature', 'humidity', 'illuminance', 'co2', 'soil_temperature', 'soil_moisture')
OPERATORS = ('>', '<', '>=', '<=', '=')
FRESH_MS = 15000
HISTORY_MS = 10 * 60 * 1000
# Observed arrival intervals kept per device for the frontend cadence line (p95).
# This measures when reports reach this console, not when the board generated them.
PACE_WINDOW = 60
log = logging.getLogger('revc.console')


def now_ms():
    return time.time_ns() // 1_000_000


def timing_of(gaps):
    """Nearest-rank p95 of observed arrival intervals; intervalCount 0 degrades on the frontend."""
    if not gaps:
        return dict(intervalCount=0)
    ordered = sorted(gaps)
    rank = min(len(ordered), max(1, ceil(len(ordered) * 0.95)))
    return dict(intervalCount=len(ordered), p95GapMs=ordered[rank - 1])


def read_profiles():
    profiles = {}
    for role in ROLES:
        try:
            profile, password = relay.load_profile(role)
        except FileNotFoundError:
            continue
        if profile['protocol'] != relay.SINGLE:
            continue
        relay.require_dedicated_route(profile)
        profiles[role] = (profile, password)
    for field in ('channel', 'device_id', 'client_id', 'board_mac'):
        if len({p[field] for p, _ in profiles.values()}) != len(profiles):
            raise ValueError('Relay enrollments overlap')
    return profiles


class ConsoleRuntime:
    def __init__(self, profiles, sensor_config=None):
        self.profiles = profiles
        self.sensor_config = sensor_config
        self.lock = threading.RLock()
        self.command_locks = {role: threading.Lock() for role in ROLES}
        self.stopping = threading.Event()
        self.devices = {role: dict(role=role, configured=role in profiles, connected=False,
                                   state=None, seen=None, count=0) for role in ROLES}
        # Per-role cadence facts, kept out of snapshot() payloads: only the derived
        # timing object below is exposed. Session changes and uptime backsteps are
        # stated as counts, never interpreted as power loss or reboots.
        self.relay_pace = {role: dict(gaps=deque(maxlen=PACE_WINDOW), session_changes=0,
                                      uptime_backsteps=0, last_session=None, last_uptime=None)
                           for role in ROLES}
        self.sensor_gaps = {}
        self.sensors = {}
        self.sensor_link = False
        self.events = deque(maxlen=48)
        self.rules = []
        self.rule_events = deque(maxlen=48)
        self.rule_file = None
        self.rule_error = None

    def start(self):
        for role in self.profiles:
            threading.Thread(target=self.watch_relay, args=(role,), daemon=True).start()
        if self.sensor_config:
            threading.Thread(target=self.watch_sensors, daemon=True).start()

    def load_rules(self, path):
        """Load persisted rules; invalid contents are kept visible instead of silently erased."""
        self.rule_file = Path(path)
        self.rule_error = None
        try:
            raw = json.loads(self.rule_file.read_text(encoding='utf-8-sig'))
        except FileNotFoundError:
            self.save_rules()
            return
        except (OSError, ValueError, UnicodeError) as error:
            self.rule_error = f'规则文件读取失败：{error}'
            return
        if not isinstance(raw, list):
            self.rule_error = '规则文件必须是数组'
            return
        errors = []
        parsed = []
        for index, item in enumerate(raw):
            error = self.rule_validation_error(item, require_id=True)
            if error:
                errors.append(f'第 {index + 1} 条{error}')
            else:
                parsed.append(self.clean_rule(item))
        self.rule_error = '; '.join(errors) if errors else None
        self.rules = parsed

    def save_rules(self):
        if not self.rule_file:
            return
        try:
            self.rule_file.parent.mkdir(parents=True, exist_ok=True)
            temporary = self.rule_file.with_suffix(self.rule_file.suffix + '.tmp')
            temporary.write_text(json.dumps(self.rules, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
            temporary.replace(self.rule_file)
        except OSError as error:
            self.rule_error = f'规则文件保存失败：{error}'

    @staticmethod
    def rule_validation_error(item, *, require_id=False):
        if not isinstance(item, dict):
            return '必须是对象'
        if require_id and (not isinstance(item.get('id'), str) or not item['id']):
            return '缺少规则 ID'
        if item.get('sensor') not in FIELDS:
            return '条件字段无效'
        if item.get('operator') not in OPERATORS:
            return '比较符无效'
        if type(item.get('threshold')) not in (int, float) or not isfinite(item['threshold']):
            return '阈值无效'
        if item.get('target') not in ROLES:
            return '目标设备无效'
        if item.get('action') not in ('on', 'off'):
            return '执行动作无效'
        if type(item.get('enabled')) is not bool:
            return '启用状态无效'
        return None

    @staticmethod
    def clean_rule(item):
        return dict(id=item['id'], sensor=item['sensor'], operator=item['operator'],
                    threshold=item['threshold'], target=item['target'], action=item['action'],
                    enabled=item['enabled'])

    def watch_relay(self, role):
        profile, password = self.profiles[role]
        while not self.stopping.is_set():
            try:
                with relay.connection(profile, password) as (client, reports):
                    with self.lock:
                        self.devices[role]['connected'] = True
                    while client.is_connected() and not self.stopping.is_set():
                        try:
                            _, report = reports.get(timeout=1)
                        except Empty:
                            continue
                        self.note_relay(role, report, now_ms())
            except (OSError, RuntimeError, ValueError) as error:
                log.debug('Relay subscription retry: %s', type(error).__name__)
            finally:
                with self.lock:
                    self.devices[role]['connected'] = False
            self.stopping.wait(2)

    def note_relay(self, role, report, arrival):
        """Fold one accepted relay report into state, arrival cadence and session facts."""
        with self.lock:
            device = self.devices[role]
            pace = self.relay_pace[role]
            if device['seen'] and arrival > device['seen']:
                pace['gaps'].append(arrival - device['seen'])
            session = report.get('session')
            if pace['last_session'] is not None and session != pace['last_session']:
                pace['session_changes'] += 1
            pace['last_session'] = session
            uptime = report.get('uptime_ms')
            if uptime is not None:
                if pace['last_uptime'] is not None and uptime < pace['last_uptime']:
                    pace['uptime_backsteps'] += 1
                pace['last_uptime'] = uptime
            device.update(state=report['state'], seen=arrival)
            device['count'] += 1

    def watch_sensors(self):
        cfg = self.sensor_config
        while not self.stopping.is_set():
            client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id='revc-view-'+uuid4().hex[:12], protocol=mqtt.MQTTv5)
            try:
                def on_connect(c, _u, _f, reason, _props):
                    if not reason.is_failure:
                        c.subscribe(cfg['topic'], qos=1)

                def on_subscribe(_c, _u, _mid, reasons, _props):
                    with self.lock:
                        self.sensor_link = bool(reasons) and all(not r.is_failure for r in reasons)

                def on_disconnect(*_):
                    with self.lock:
                        self.sensor_link = False

                def on_message(_client, _userdata, msg):
                    if msg.topic == cfg['topic'] and not msg.retain and not msg.dup and len(msg.payload) <= 16384:
                        try:
                            self.receive_sensor(json.loads(msg.payload), cfg['source'], now_ms())
                        except (ValueError, UnicodeError, RecursionError):
                            pass

                client.on_connect, client.on_subscribe = on_connect, on_subscribe
                client.on_message, client.on_disconnect = on_message, on_disconnect
                if any(c in cfg['topic'] for c in '+#\x00'):
                    raise ValueError('Expected exact telemetry topic')
                client.username_pw_set(cfg['username'], Path(cfg['password_file']).read_text(encoding='utf-8-sig').strip())
                client.tls_set(ca_certs=cfg['ca_file'])
                client.connect_timeout = 4
                client.connect(cfg['host'], cfg['port'], keepalive=25)
                while not self.stopping.is_set() and client.loop(timeout=1) == mqtt.MQTT_ERR_SUCCESS:
                    pass
            except (OSError, ValueError, KeyError) as error:
                log.debug('Sensor subscription retry: %s', type(error).__name__)
            finally:
                client.disconnect()
                with self.lock:
                    self.sensor_link = False
            self.stopping.wait(3)

    def receive_sensor(self, item, source, arrival):
        if not isinstance(item, dict) or item.get('source_id') != source or item.get('replayed') is not False or item.get('schema_version') != 1:
            return
        bus, values, quality = (item.get(k) for k in ('bus', 'values', 'quality'))
        if not all(isinstance(v, dict) for v in (bus, values, quality)):
            return
        port, baud, address = (bus.get(k) for k in ('port', 'baudrate', 'address'))
        if not all(type(v) is int for v in (port, baud, address)) or port not in (1, 2, 3) or not 1 <= address <= 247 or baud <= 0:
            return
        if item.get('device_id') != f'{source}/modbus/{port}/{baud}/{address}':
            return
        endpoint = f'{port}-{baud}-{address}'
        readings = {}
        for field in FIELDS:
            if field in values:
                value = values[field]
                readings[field] = value if quality.get(field) == 'good' and type(value) in (int, float) and abs(value) < 1e12 and isfinite(value) else None
        if not readings:
            return
        rule_snapshot = None
        with self.lock:
            sensor = self.sensors.get(endpoint)
            if sensor is None:
                if len(self.sensors) >= 32:
                    return
                self.sensors[endpoint] = dict(id=endpoint, connector={1:'J7',2:'J9',3:'J11'}[port], address=address,
                                               readings={}, series={}, seen=arrival, count=0)
            elif arrival > sensor['seen']:
                self.sensor_gaps.setdefault(endpoint, deque(maxlen=PACE_WINDOW)).append(arrival - sensor['seen'])
            sensor = self.sensors[endpoint]
            sensor.update(seen=arrival, readings=readings, count=sensor['count']+1)
            for field, value in readings.items():
                points = sensor['series'].setdefault(field, deque(maxlen=151))
                if points and points[-1][0] // 4000 == arrival // 4000:
                    points[-1] = [arrival, value]
                else:
                    points.append([arrival, value])
            rule_snapshot = tuple(self.clean_rule(rule) for rule in self.rules if rule['enabled'])
            stored_readings = dict(readings)
        if rule_snapshot:
            self.evaluate_rules(rule_snapshot, stored_readings, arrival)

    def evaluate_rules(self, rules, readings, arrival):
        for rule in rules:
            value = readings.get(rule['sensor'])
            if value is None:
                continue
            if not self.compare(value, rule['operator'], rule['threshold']):
                continue
            try:
                event = self.command(rule['target'], rule['action'])
            except Exception:
                record = dict(id=rule['id'], sensor=rule['sensor'], value=value,
                              operator=rule['operator'], threshold=rule['threshold'],
                              target=rule['target'], action=rule['action'], at=arrival,
                              ok=False, seq=None)
                with self.lock:
                    self.rule_events.appendleft(record)
                continue
            record = dict(id=rule['id'], sensor=rule['sensor'], value=value,
                          operator=rule['operator'], threshold=rule['threshold'],
                          target=rule['target'], action=rule['action'], at=arrival,
                          ok=bool(event.get('ok')), seq=event.get('seq'))
            with self.lock:
                self.rule_events.appendleft(record)

    def snapshot(self):
        now = now_ms()
        with self.lock:
            devices = []
            for d in self.devices.values():
                pace = self.relay_pace[d['role']]
                devices.append(dict(d, fresh=bool(d['connected'] and d['seen'] and now-d['seen'] <= FRESH_MS),
                                    timing={**timing_of(pace['gaps']), 'sessionChanges': pace['session_changes'],
                                            'uptimeBacksteps': pace['uptime_backsteps']}))
            sensors = [dict(s, fresh=self.sensor_link and now-s['seen'] <= FRESH_MS, readings=dict(s['readings']),
                            series={k:[p for p in points if p[0] >= now-HISTORY_MS] for k,points in s['series'].items()},
                            timing=timing_of(self.sensor_gaps.get(s['id'], ())))
                       for s in self.sensors.values()]
            return dict(now=now, devices=devices, sensors=sensors, sensorLink=self.sensor_link,
                        sensorsConfigured=self.sensor_config is not None, events=list(self.events),
                        rules=list(self.rules), ruleError=self.rule_error,
                        ruleEvents=list(self.rule_events))

    def rules_payload(self):
        with self.lock:
            return dict(rules=list(self.rules), error=self.rule_error, events=list(self.rule_events))

    def add_rule(self, item):
        error = self.rule_validation_error(item)
        if error:
            raise ValueError(error)
        rule = self.clean_rule({**item, 'id': uuid4().hex})
        with self.lock:
            if len(self.rules) >= 64:
                raise RuntimeError('规则数量已达上限')
            self.rules = [*self.rules, rule]
        self.save_rules()
        return rule

    def update_rule(self, rule_id, enabled):
        if type(enabled) is not bool:
            raise ValueError('启用状态无效')
        with self.lock:
            if not any(rule['id'] == rule_id for rule in self.rules):
                raise ValueError('规则不存在')
            self.rules = [rule if rule['id'] != rule_id else {**rule, 'enabled': enabled}
                          for rule in self.rules]
        self.save_rules()

    def delete_rule(self, rule_id):
        with self.lock:
            if not any(rule['id'] == rule_id for rule in self.rules):
                raise ValueError('规则不存在')
            self.rules = [rule for rule in self.rules if rule['id'] != rule_id]
        self.save_rules()

    @staticmethod
    def compare(value, operator, threshold):
        return {'>': value > threshold, '<': value < threshold,
                '>=': value >= threshold, '<=': value <= threshold,
                '=': value == threshold}[operator]

    def command(self, role, action):
        if role not in self.profiles or action not in ('on', 'off'):
            raise ValueError('设备或操作无效')
        lock = self.command_locks[role]
        if not lock.acquire(blocking=False):
            raise RuntimeError('这台设备正在等待上一条指令的回执')
        try:
            profile, password = self.profiles[role]
            if read_profiles().get(role) != (profile, password):
                raise RuntimeError('设备绑定已更换，请重启本机监控台以使用新绑定')
            with self.lock:
                d = self.devices[role]
                if not d['connected'] or not d['seen'] or now_ms()-d['seen'] > FRESH_MS:
                    raise RuntimeError('设备近期没有上报，请等它上线后再操作')
            start = time.monotonic()
            try:
                report = relay.operate(profile, password, action)
            except (RuntimeError, OSError, ValueError) as exc:
                with self.lock:
                    self.events.appendleft(dict(role=role, action=action, at=now_ms(), ok=False))
                raise TimeoutError('未收到匹配的设备回执，请查看实时状态') from exc
            event = dict(role=role, action=report['state'], at=now_ms(), ok=True,
                         elapsed=round(1000*(time.monotonic()-start)), seq=report['seq'])
            with self.lock:
                self.events.appendleft(event)
            return event
        finally:
            lock.release()
