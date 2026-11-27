"""Live views of enrolled relay reports and the gateway's exact telemetry subscription."""
from collections import deque, OrderedDict
from datetime import datetime, timezone
from hashlib import sha256
from math import ceil, isfinite
from pathlib import Path
from queue import Empty, Full, Queue
import re
import json
import logging
import os
import sys
import threading
import time
from uuid import uuid4

import paho.mqtt.client as mqtt

from automation_control import ControlModeConflict

PROJECT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(PROJECT / 'tools'))
import relay

ROLE_RE = re.compile(r'[a-z][a-z0-9_]{0,31}')
MAX_DEVICES = 64
FIELDS = ('temperature', 'humidity', 'illuminance', 'co2', 'soil_temperature', 'soil_moisture')
OPERATORS = ('>', '<', '>=', '<=', '=')
FRESH_MS = 15000
HISTORY_MS = 10 * 60 * 1000
# Observed arrival intervals kept per device for the frontend cadence line (p95).
# This measures when reports reach this console, not when the board generated them.
PACE_WINDOW = 60
log = logging.getLogger('revc.console')


MQTT_LINK_MARKERS = ('subscription timed out', 'broker declined subscription', 'broker confirmation timed out')

# 待判定规则的样本队列上限：每端点只保留一条最新样本，队列本身再设上限，
# 避免 MQTT 接收线程在规则执行长时间阻塞时被积压样本淹没。
PENDING_RULE_SAMPLES = 32
HISTORY_QUEUE_SIZE = 4096
HISTORY_WRITE_BATCH = 128


class SensorHistoryStore:
    """Persist accepted telemetry to PostgreSQL without blocking MQTT ingest."""

    schema_sql = """
        CREATE TABLE IF NOT EXISTS sensor_history (
            id BIGSERIAL PRIMARY KEY,
            message_hash CHAR(64) NOT NULL UNIQUE,
            endpoint TEXT NOT NULL,
            source_id TEXT NOT NULL,
            device_id TEXT NOT NULL,
            received_at TIMESTAMPTZ NOT NULL,
            received_at_ms BIGINT NOT NULL,
            temperature DOUBLE PRECISION,
            humidity DOUBLE PRECISION,
            illuminance DOUBLE PRECISION,
            co2 DOUBLE PRECISION,
            soil_temperature DOUBLE PRECISION,
            soil_moisture DOUBLE PRECISION,
            raw JSONB NOT NULL,
            recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
    """
    insert_sql = """
        INSERT INTO sensor_history (
            message_hash, endpoint, source_id, device_id, received_at, received_at_ms,
            temperature, humidity, illuminance, co2, soil_temperature, soil_moisture, raw
        ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb)
        ON CONFLICT (message_hash) DO NOTHING
    """

    def __init__(self, dsn, connect=None, queue_size=HISTORY_QUEUE_SIZE):
        self.dsn = dsn
        self.connect = connect or self.default_connect
        self.items = Queue(maxsize=queue_size)
        self.stopping = threading.Event()
        self.running = False
        self._thread = None

    @classmethod
    def from_env(cls, env=None):
        source = env if env is not None else os.environ
        dsn_file = source.get('CONSOLE_HISTORY_DSN_FILE')
        dsn = None
        if dsn_file:
            try:
                dsn = Path(dsn_file).read_text(encoding='utf-8-sig').strip()
            except OSError as error:
                log.warning('Sensor history DSN file unavailable: %s', error)
        dsn = dsn or source.get('CONSOLE_HISTORY_DSN')
        return cls(dsn) if dsn else None

    @staticmethod
    def default_connect(dsn):
        import psycopg
        return psycopg.connect(dsn)

    def start(self):
        if self.running:
            return
        self.stopping.clear()
        self.running = True
        self._thread = threading.Thread(
            target=self.run, name='revc-sensor-history', daemon=True)
        self._thread.start()

    def stop(self, timeout=5):
        self.stopping.set()
        thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout)

    def record(self, endpoint, source, device_id, arrival, readings, raw):
        try:
            if not self.running or self.stopping.is_set():
                return
            item = {
                'message_hash': self.message_hash(endpoint, arrival, raw),
                'endpoint': endpoint,
                'source': source,
                'device_id': device_id,
                'arrival': arrival,
                'readings': dict(readings),
                'raw': self.canonical_json(raw),
            }
            self.items.put_nowait(item)
        except (TypeError, ValueError) as error:
            log.warning('Sensor history sample is not JSON serializable: %s', error)
        except Full:
            log.warning('Sensor history queue is full; one sample was dropped')

    @staticmethod
    def canonical_json(raw):
        return json.dumps(raw, ensure_ascii=False, sort_keys=True,
                          separators=(',', ':'), allow_nan=False)

    @staticmethod
    def message_hash(endpoint, arrival, raw):
        canonical = json.dumps(raw, ensure_ascii=False, sort_keys=True,
                               separators=(',', ':'), allow_nan=False)
        material = f'{endpoint}\n{arrival}\n{canonical}'.encode('utf-8')
        return sha256(material).hexdigest()

    def run(self):
        while not self.stopping.is_set():
            try:
                item = self.items.get(timeout=0.2)
            except Empty:
                continue
            batch = [item]
            while len(batch) < HISTORY_WRITE_BATCH:
                try:
                    batch.append(self.items.get_nowait())
                except Empty:
                    break
            try:
                self.write(batch)
            except Exception as error:
                log.warning('Sensor history write failed; will retry: %s', error)
                for pending in batch:
                    try:
                        self.items.put_nowait(pending)
                    except Full:
                        log.warning('Sensor history retry queue is full; one sample was dropped')
                self.stopping.wait(1)
        self.running = False

    def write(self, batch):
        rows = [self.row(item) for item in batch]
        with self.connect(self.dsn) as connection:
            with connection.cursor() as cursor:
                cursor.execute(self.schema_sql)
                cursor.executemany(self.insert_sql, rows)
            connection.commit()

    @staticmethod
    def row(item):
        readings = item['readings']
        received_at = datetime.fromtimestamp(item['arrival'] / 1000, timezone.utc)
        return (
            item['message_hash'], item['endpoint'], item['source'], item['device_id'],
            received_at, item['arrival'], readings.get('temperature'),
            readings.get('humidity'), readings.get('illuminance'), readings.get('co2'),
            readings.get('soil_temperature'), readings.get('soil_moisture'), item['raw'],
        )


class RuleSampleWorker:
    """把「按到达样本判定规则」从 MQTT 接收路径挪到单一常驻工作线程。

    MQTT on_message 只负责解析与入库，规则判定与设备指令的执行全部交给这个线程，
    因此 relay.operate 最长 15 秒的等待不会堵住 broker 的接收循环。
    待判定样本按端点去重：同一端点只保留最新一条（最新值覆盖旧值），队列有界，
    满了以后先丢弃最早的端点，始终不重放积压。
    """

    def __init__(self, runtime, fresh_ms=FRESH_MS):
        self.runtime = runtime
        self.fresh_ms = fresh_ms
        self._cond = threading.Condition()
        # 以端点 ID 为键的有序表：同一端点只保留最新一条，且更新后落到队尾，
        # 队列始终按到达顺序判定，顺序不会被跨端点的到达次序颠倒。
        self._pending = OrderedDict()
        self._thread = None
        self.stopping = False
        self.running = False

    def start(self):
        """启动工作线程；重复启动是安全的。"""
        with self._cond:
            if self.running:
                return
            self.stopping = False
            self.running = True
            self._cond.notify_all()
        threading.Thread(target=self.run, name='revc-rule-sample', daemon=True).start()

    def submit(self, endpoint, arrival, readings, generation=None):
        """投递一条待判定样本；同端点的旧样本被最新值取代，不排队重放。

        更新采用「移除旧条目后追加到队尾」，而不是原地替换：原地替换会把该端点
        插回更早的位置，让其余端点样本的到达先后被颠倒，最终动作可能被一条
        较旧的样本改写。移到队尾后，队列始终按到达顺序判定，最新值最后生效。
        """
        with self._cond:
            if self._should_stop() or not self.running:
                # 线程尚未启动或已停止：投递后无人消费，直接拒绝而不是无限堆积。
                return
            # 重新赋值会把该端点移到队尾，实现「最新值取代旧值且保持到达顺序」。
            # 注意 OrderedDict 的赋值不会改变已有键的位置，必须显式 move_to_end。
            self._pending[endpoint] = {'endpoint': endpoint, 'arrival': arrival, 'readings': dict(readings),
                                       'generation': generation}
            self._pending.move_to_end(endpoint)
            while len(self._pending) > PENDING_RULE_SAMPLES:
                self._pending.popitem(last=False)
            self._cond.notify_all()

    def _should_stop(self):
        return self.stopping or self.runtime.stopping.is_set()

    def pending_snapshot(self):
        """当前等待判定的样本，供自检与测试观察队列是否被有界约束。"""
        with self._cond:
            return [dict(item) for item in self._pending.values()]

    def _execute(self, item):
        now = now_ms()
        if item['arrival'] + self.fresh_ms < now:
            # 入队后滞留过久的样本不再判定：设备状态已变化，旧读数只会误触发。
            return
        endpoint = item['endpoint']
        with self.runtime.lock:
            rules = tuple(self.runtime.clean_rule(rule) for rule in self.runtime.rules if rule['enabled'])
        if not rules:
            return

        def abort():
            # 指令执行可能长时间阻塞：每次真正下发前都重新确认工作线程仍在运行，
            # 且样本在等待期间没有过期，避免阻塞结束后继续执行过期动作。
            return self._should_stop() or item['arrival'] + self.fresh_ms < now_ms()

        self.runtime.evaluate_rules(rules, item['readings'], item['arrival'], endpoint,
                                    should_stop=abort, generation=item['generation'])

    def stop(self):
        """停止工作线程并清空待判定样本；重复调用是安全的。"""
        with self._cond:
            self.stopping = True
            self.running = False
            self._pending.clear()
            self._cond.notify_all()

    def join(self, timeout=None):
        thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout)

    def run(self):
        with self._cond:
            self._thread = threading.current_thread()
        while not self._should_stop():
            with self._cond:
                if self._should_stop():
                    self._pending.clear()
                    return
                if not self._pending:
                    # 空闲时等待而不是空转，有新样本时由 submit 唤醒。
                    self._cond.wait(timeout=0.2)
                    continue
                _, item = self._pending.popitem(last=False)
            self._execute(item)
        self.stop()


class CommandTimeout(TimeoutError):
    """设备控制失败且带有明确的超时阶段码，供接口层区分“未送达”与“未回报”。"""

    def __init__(self, message, code):
        super().__init__(message)
        self.code = code


def classify_command_failure(error):
    """把底层链路异常映射为阶段码、文案和事件标记。"""
    text = str(error)
    if any(marker in text for marker in MQTT_LINK_MARKERS):
        return ('MQTT_DELIVERY_TIMEOUT', 'MQTT 未送达设备，请检查网关与设备连接后再操作', 'mqtt_delivery_failed')
    if isinstance(error, TimeoutError):
        return ('DEVICE_ACK_TIMEOUT', '设备已接收但未回报执行结果，请查看操作记录，不要重复提交', 'device_ack_timeout')
    if isinstance(error, OSError):
        return ('MQTT_DELIVERY_TIMEOUT', 'MQTT 未送达设备，请检查网关与设备连接后再操作', 'mqtt_delivery_failed')
    return ('DEVICE_PROFILE_UNAVAILABLE', '设备档案不可用，请检查本机配置', 'device_profile_unavailable')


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
    try:
        roles = sorted(path.name[:-5] for path in relay.PROFILE_DIR.glob('*.json'))
    except OSError as error:
        raise ValueError('设备档案目录不可用') from error
    for role in roles:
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
        self.command_locks = {role: threading.Lock() for role in profiles}
        self.stopping = threading.Event()
        # 归属表：role/endpoint -> owner_user_id。空串表示归管理员所有，
        # 未显式指派的资源默认只有管理员可见，避免历史设备意外泄露给子用户。
        self.owners = {'devices': {}, 'sensors': {}}
        self.deleted_devices = {}
        self.owners_file = None
        self.devices = {role: self._device_from_profile(role, profile)
                        for role, (profile, _) in profiles.items()}
        # Per-role cadence facts, kept out of snapshot() payloads: only the derived
        # timing object below is exposed. Session changes and uptime backsteps are
        # stated as counts, never interpreted as power loss or reboots.
        self.relay_pace = {role: dict(gaps=deque(maxlen=PACE_WINDOW), session_changes=0,
                                      uptime_backsteps=0, last_session=None, last_uptime=None)
                           for role in profiles}
        self.sensor_gaps = {}
        self.sensors = {}
        self.sensor_endpoints = self.configured_sensor_endpoints(sensor_config)
        self.sensor_link = False
        self.history_store = None
        # 生产接入路径上的规则判定工作线程：只在显式启用时承载在线样本，
        # 直接调用 receive_sensor 的既有调用方与测试仍保持同步判定行为。
        self.automation_control = None
        self.rule_worker = RuleSampleWorker(self)
        self.rule_worker_active = False
        self.events = deque(maxlen=48)
        self.rules = []
        self.rule_events = deque(maxlen=48)
        self.rule_file = None
        self.rule_error = None
        self.registry = None

    def load_devices(self, path):
        self.registry = Path(path)
        self.owners_file = self.registry.with_name('owners.json')
        self.load_owners()
        self.load_deleted_devices()

    def load_deleted_devices(self):
        """恢复窗口内的软删除设备在启动时重新载入，避免重启后丢失恢复入口。"""
        try:
            raw = json.loads(self.registry.read_text(encoding='utf-8-sig')) if self.registry else []
        except (OSError, ValueError, UnicodeError):
            return
        if not isinstance(raw, list):
            return
        with self.lock:
            for item in raw:
                if isinstance(item, dict) and isinstance(item.get('role'), str) and item.get('deletedAt'):
                    self.deleted_devices[item['role']] = dict(item)

    def load_owners(self):
        """读取归属表；文件缺失或损坏时退回「全部归管理员」的安全默认值。"""
        if not self.owners_file:
            return
        try:
            raw = json.loads(self.owners_file.read_text(encoding='utf-8-sig'))
        except (FileNotFoundError, OSError, ValueError, UnicodeError):
            return
        if not isinstance(raw, dict):
            return
        devices = raw.get('devices')
        sensors = raw.get('sensors')
        if isinstance(devices, dict):
            self.owners['devices'] = {k: str(v) for k, v in devices.items() if isinstance(v, str)}
        if isinstance(sensors, dict):
            self.owners['sensors'] = {k: str(v) for k, v in sensors.items() if isinstance(v, str)}

    def save_owners(self):
        if not self.owners_file:
            return
        try:
            self.owners_file.parent.mkdir(parents=True, exist_ok=True)
            temporary = self.owners_file.with_suffix('.json.tmp')
            temporary.write_text(json.dumps(self.owners, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
            temporary.replace(self.owners_file)
        except OSError as error:
            raise RuntimeError(f'归属表保存失败：{error}') from error

    def owner_of(self, role):
        """返回设备归属账户 ID；空串代表归管理员所有。"""
        with self.lock:
            return self.owners['devices'].get(role, '')

    def owner_of_sensor(self, endpoint):
        with self.lock:
            return self.owners['sensors'].get(endpoint, '')

    def assign_owner(self, kind, key, user_id):
        """把设备或采集端点指派给某个账户；传空串表示置为未归属。"""
        if kind not in ('devices', 'sensors'):
            raise ValueError('归属对象类型无效')
        with self.lock:
            table = self.owners[kind]
            if user_id:
                table[key] = user_id
            else:
                table.pop(key, None)
            self.save_owners()
        return user_id

    def visible_roles(self, scope):
        """按请求范围返回可见设备 ID 集合。"""
        if scope is None or scope.get('admin'):
            return None
        with self.lock:
            owner = scope.get('userId') or ''
            return {role for role in self.devices if self.owners['devices'].get(role, '') == owner}

    def devices_for_owner(self, user_id):
        """列出归属于某个账户的设备 ID。"""
        with self.lock:
            return [role for role in self.devices if self.owners['devices'].get(role, '') == (user_id or '')]

    def visible_sensors(self, scope):
        if scope is None or scope.get('admin'):
            return None
        with self.lock:
            owner = scope.get('userId') or ''
            return {endpoint for endpoint in self.sensors if self.owners['sensors'].get(endpoint, '') == owner}

    def read_registry(self):
        try:
            raw = json.loads(self.registry.read_text(encoding='utf-8-sig'))
            if not isinstance(raw, list):
                raise ValueError('设备索引必须是数组')
        except FileNotFoundError:
            return {}
        except (OSError, ValueError, UnicodeError) as error:
            raise RuntimeError(f'设备索引读取失败：{error}') from error
        registry = {}
        for index, item in enumerate(raw):
            if not isinstance(item, dict) or not isinstance(item.get('role'), str):
                raise ValueError(f'第 {index + 1} 台设备格式无效')
            registry[item['role']] = dict(item)
        return registry

    def write_registry(self, registry):
        if not self.registry:
            return
        try:
            self.registry.parent.mkdir(parents=True, exist_ok=True)
            temporary = self.registry.with_suffix('.json.tmp')
            temporary.write_text(json.dumps([registry[role] for role in sorted(registry)],
                                            ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
            temporary.replace(self.registry)
        except OSError as error:
            raise RuntimeError(f'设备索引保存失败：{error}') from error

    def devices_payload(self, scope=None):
        with self.lock:
            devices = [dict(device, timing=dict(device.get('timing', {}))) for device in self.devices.values()]
            for device in devices:
                device['ownerUserId'] = self.owners['devices'].get(device['role'], '')
            if scope is not None and not scope.get('admin'):
                owner = scope.get('userId') or ''
                devices = [d for d in devices if d['ownerUserId'] == owner]
        return dict(devices=devices, error=None)

    def _device_from_profile(self, role, profile):
        return dict(role=role, name=profile.get('name') or role,
                    configured=True, connected=False, state=None, seen=None, count=0,
                    location=self._device_location(profile.get('location')),
                    region=profile.get('region') or '',
                    ownerUserId=self.owners['devices'].get(role, ''))

    @staticmethod
    def _device_location(raw):
        """位置是可选信息：缺失或非法时返回 None，设备仍可通过列表查看。"""
        if not isinstance(raw, dict):
            return None
        try:
            x = float(raw['x'])
            y = float(raw['y'])
        except (KeyError, TypeError, ValueError):
            return None
        if not (0 <= x <= 1 and 0 <= y <= 1):
            return None
        return {'x': x, 'y': y}

    def add_device(self, item, owner_user_id=''):
        if not isinstance(item, dict):
            raise ValueError('设备登记必须是对象')
        role = item.get('role')
        name = item.get('name', role)
        if not isinstance(role, str) or not ROLE_RE.fullmatch(role):
            raise ValueError('设备 ID 需为 1-32 位小写字母、数字或下划线，并以字母开头')
        if not isinstance(name, str) or not name.strip() or len(name.strip()) > 48:
            raise ValueError('设备名称需为 1-48 个字符')
        location = self._device_location(item.get('location'))
        if item.get('location') is not None and location is None:
            raise ValueError('位置坐标无效，需为 0-1 之间的归一化 x 与 y')
        region = item.get('region')
        if region is not None and (not isinstance(region, str) or len(region.strip()) > 32):
            raise ValueError('区域名称无效')
        tags = item.get('tags')
        if tags is not None and (not isinstance(tags, list) or len(tags) > 8
                                 or any(not isinstance(tag, str) or len(tag.strip()) > 16 for tag in tags)):
            raise ValueError('设备标签无效：最多 8 个，每个不超过 16 个字符')
        raw = {**item, 'role': role, 'name': name.strip()}
        # 登记表单可能省略可选项：补齐协议、通道与电平默认值，
        # 避免字段缺失在校验阶段变成 500，而不是可读的业务提示。
        raw.setdefault('protocol', relay.SINGLE)
        raw.setdefault('active_low', False)
        if raw.get('protocol') == relay.SINGLE:
            raw.setdefault('status_topic', raw.get('channel'))
            raw.setdefault('control_topic', raw.get('channel'))
        raw.setdefault('shared_control_route', False)
        if 'gpio' in raw:
            try:
                raw['gpio'] = int(raw['gpio'])
            except (TypeError, ValueError):
                raise ValueError('GPIO 必须是 0-40 的整数')
        if location is not None:
            raw['location'] = location
        if isinstance(region, str) and region.strip():
            raw['region'] = region.strip()
        profile = relay.normalize_profile(role, raw)

        with self.lock:
            registry = self.read_registry()
            if role in registry or role in self.profiles:
                raise RuntimeError('设备 ID 已存在')
            if len(registry) >= MAX_DEVICES:
                raise RuntimeError('设备数量已达上限')
            overlapping = [other for other, (existing, _) in self.profiles.items()
                           if any(existing.get(key) == profile.get(key) for key in
                                  ('channel', 'device_id', 'client_id', 'board_mac'))]
            if overlapping:
                raise RuntimeError('新设备与既有设备路由或身份重叠')
            password = item.get('password')
            if not isinstance(password, str) or not password or len(password) > 256:
                raise ValueError('请输入设备 MQTT 密码')
            relay.PROFILE_DIR.mkdir(parents=True, exist_ok=True)
            (relay.PROFILE_DIR / f'{role}.json').write_text(
                json.dumps(profile, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
            (relay.PROFILE_DIR / f'{role}.password').write_text(password + '\n', encoding='utf-8')
            registry[role] = dict(role=role, name=profile['name'],
                                  location=profile.get('location'), region=profile.get('region') or '',
                                  tags=[tag.strip() for tag in (tags or []) if tag.strip()],
                                  group=item.get('group') if isinstance(item.get('group'), str) else '')
            self.write_registry(registry)
            self.profiles[role] = (profile, password)
            self.devices[role] = self._device_from_profile(role, profile)
            self.owners['devices'][role] = owner_user_id or ''
            self.save_owners()
            self.command_locks.setdefault(role, threading.Lock())
            self.relay_pace.setdefault(role, dict(gaps=deque(maxlen=PACE_WINDOW), session_changes=0,
                                                   uptime_backsteps=0, last_session=None, last_uptime=None))
            threading.Thread(target=self.watch_relay, args=(role,), daemon=True).start()
        return self.devices_payload()

    def delete_device(self, role, soft=True):
        """默认软删除：停用连接但保留档案，管理员可在恢复期内还原。"""
        if not isinstance(role, str) or not ROLE_RE.fullmatch(role):
            raise ValueError('设备 ID 无效')
        with self.lock:
            if role not in self.profiles:
                raise ValueError('设备不存在')
            registry = self.read_registry()
            self.profiles.pop(role, None)
            self.devices.pop(role, None)
            self.command_locks.pop(role, None)
            self.relay_pace.pop(role, None)
            if soft:
                # 软删除保留档案文件与密码，恢复时无需重新登记即可重新接入。
                entry = dict(registry.get(role) or dict(role=role, name=role))
                entry['deletedAt'] = now_ms()
                registry[role] = entry
                self.write_registry(registry)
                self.deleted_devices[role] = entry
            else:
                (relay.PROFILE_DIR / f'{role}.json').unlink(missing_ok=True)
                (relay.PROFILE_DIR / f'{role}.password').unlink(missing_ok=True)
                registry.pop(role, None)
                self.write_registry(registry)
                self.deleted_devices.pop(role, None)
            self.rules = [rule for rule in self.rules if rule['target'] != role]
            self.save_rules()
        return self.devices_payload()

    def restore_device(self, role):
        """管理员在恢复期内还原被软删除的设备。"""
        if not isinstance(role, str) or not ROLE_RE.fullmatch(role):
            raise ValueError('设备 ID 无效')
        with self.lock:
            registry = self.read_registry()
            entry = registry.get(role)
            if not entry or not entry.get('deletedAt'):
                raise ValueError('设备不在恢复期内')
            try:
                profile, password = relay.load_profile(role)
            except FileNotFoundError as error:
                raise RuntimeError('设备档案已不可用，无法恢复') from error
            entry = dict(entry)
            entry.pop('deletedAt', None)
            registry[role] = entry
            self.write_registry(registry)
            self.profiles[role] = (profile, password)
            self.devices[role] = self._device_from_profile(role, profile)
            self.command_locks.setdefault(role, threading.Lock())
            self.relay_pace.setdefault(role, dict(gaps=deque(maxlen=PACE_WINDOW), session_changes=0,
                                                   uptime_backsteps=0, last_session=None, last_uptime=None))
            self.deleted_devices.pop(role, None)
            threading.Thread(target=self.watch_relay, args=(role,), daemon=True).start()
        return self.devices_payload()

    def deleted_devices_payload(self, scope=None):
        """恢复窗口内的软删除设备，仅管理员可见。"""
        with self.lock:
            items = []
            for role, entry in self.deleted_devices.items():
                owner = self.owners['devices'].get(role, '')
                if scope is not None and not scope.get('admin') and owner != (scope.get('userId') or ''):
                    continue
                items.append(dict(entry, role=role, ownerUserId=owner))
            return dict(items=items, error=None)

    def start(self, async_rules=True):
        """启动后台线程。async_rules=True 时启用规则判定工作线程（生产接入路径）。

        直接调用 receive_sensor 的既有调用方与测试不受影响，仍然同步判定规则。
        工作线程必须先于传感器订阅线程启动：否则 MQTT 首批样本到达时工作线程
        尚未就绪，投递会被直接丢弃。
        """
        for role in self.profiles:
            threading.Thread(target=self.watch_relay, args=(role,), daemon=True).start()
        if async_rules:
            self.rule_worker_active = True
            self.rule_worker.start()
        if self.sensor_config:
            threading.Thread(target=self.watch_sensors, daemon=True).start()

    def stop(self):
        """停掉后台线程：先标记整体停止，再停规则判定工作线程。

        顺序不能反过来：先清空 rule_worker_active 会留下一个窗口，期间 MQTT
        接收线程会退回同步判定，正是本次要消除的阻塞路径。
        """
        self.stopping.set()
        self.rule_worker.stop()
        self.rule_worker_active = False
        if self.history_store is not None:
            self.history_store.stop()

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
                # 加载既有规则时只校验采集端点的格式，不要求端点此刻已有读数：
                # 服务刚启动、尚未收到遥测时按“端点不存在”丢规则会把旧绑定全部清掉。
                sensor_error = self.sensor_endpoint_format_error(item.get('sensorId'))
                if sensor_error:
                    errors.append(f'第 {index + 1} 条{sensor_error}')
                    continue
                parsed.append(self.clean_rule(item))
        self.rule_error = '; '.join(errors) if errors else None
        self.rules = parsed
        self._drop_missing_rule_targets()

    def _drop_missing_rule_targets(self):
        with self.lock:
            self.rules = [rule for rule in self.rules if rule['target'] in self.profiles]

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

    def rule_validation_error(self, item, *, require_id=False):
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
        if not isinstance(item.get('target'), str) or item['target'] not in self.profiles:
            return '目标设备无效'
        if item.get('action') not in ('on', 'off'):
            return '执行动作无效'
        if type(item.get('enabled')) is not bool:
            return '启用状态无效'
        # sensorId 为可选的采集端点：缺省、null 或空串都表示沿用旧行为
        # （任一端点上报即触发）；一旦填写就必须是本机正在采集的真实端点 ID，
        # 否则这条规则永远不会触发。
        if 'sensorId' in item and item.get('sensorId') is not None and not isinstance(item['sensorId'], str):
            return '采集端点无效'
        if item.get('ownerUserId') is not None and not isinstance(item.get('ownerUserId'), str):
            return '规则归属无效'
        return None

    @classmethod
    def configured_sensor_endpoints(cls, config):
        """Read the private inventory without creating synthetic readings."""
        entries = config.get('endpoints', []) if isinstance(config, dict) else []
        endpoints = {}
        if not isinstance(entries, list):
            return endpoints
        for entry in entries[:32]:
            if not isinstance(entry, dict):
                continue
            endpoint_id = entry.get('id')
            fields = entry.get('fields')
            if not isinstance(endpoint_id, str) or not endpoint_id or cls.sensor_endpoint_format_error(endpoint_id):
                continue
            if not isinstance(fields, list):
                continue
            valid_fields = [field for field in FIELDS if field in fields]
            if valid_fields:
                port, _, address = map(int, endpoint_id.split('-'))
                endpoints[endpoint_id] = dict(id=endpoint_id, connector={1:'J7', 2:'J9', 3:'J11'}[port],
                                              address=address, fields=valid_fields)
        return endpoints

    def sensor_endpoint_error(self, sensor_id, field):
        """A binding must point to a known endpoint that provides the condition field."""
        if not sensor_id:
            return None
        error = self.sensor_endpoint_format_error(sensor_id)
        if error:
            return error
        with self.lock:
            observed = self.sensors.get(sensor_id, {})
            registered = self.sensor_endpoints.get(sensor_id, {})
            if field in observed.get('readings', {}) or field in registered.get('fields', []):
                return None
        return f'采集端点无效：{sensor_id} 不存在或不提供当前条件字段'

    @staticmethod
    def sensor_endpoint_format_error(sensor_id):
        """采集端点 ID 格式校验：只检查端口、波特率与地址的取值，不要求已有读数。"""
        if not sensor_id:
            return None
        # 采集端点 ID 由 receive_sensor 按 "端口-波特率-地址" 拼装，逐段转整数再比较，
        # 与 ingest 的 port ∈ {1,2,3}、baud > 0、1 <= address <= 247 保持一致。
        # 用 str.isascii() 排除非 ASCII 数字（str.isdigit 会放行 '²' 这类上标，
        # 它们转 int 会抛 ValueError），并限制段长避免超长数字串的解析开销。
        parts = sensor_id.split('-')
        if len(parts) != 3 or not all(1 <= len(part) <= 7 and part.isascii() and part.isdigit()
                                      for part in parts):
            return f'采集端点无效：{sensor_id} 不是本机正在采集的端点'
        port, baud, address = (int(part) for part in parts)
        if (port not in (1, 2, 3) or baud <= 0 or not 1 <= address <= 247
                or sensor_id != f'{port}-{baud}-{address}'):
            return f'采集端点无效：{sensor_id} 不是本机正在采集的端点'
        return None

    @staticmethod
    def clean_rule(item):
        # sensorId 缺省、null 与空串统一规范化为空串：旧规则不带端点绑定，
        # 界面据此识别为“任一端点触发”的历史来源。
        return dict(id=item['id'], sensor=item['sensor'], operator=item['operator'],
                    threshold=item['threshold'], target=item['target'], action=item['action'],
                    enabled=item['enabled'], ownerUserId=item.get('ownerUserId', ''),
                    sensorId=item.get('sensorId') or '')

    def watch_relay(self, role):
        while not self.stopping.is_set():
            # 设备可能在监听期间被删除，先确认档案仍在再建立连接。
            with self.lock:
                entry = self.profiles.get(role)
            if entry is None:
                return
            profile, password = entry
            try:
                with relay.connection(profile, password) as (client, reports):
                    with self.lock:
                        device = self.devices.get(role)
                        if device is None:
                            return
                        device['connected'] = True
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
                    device = self.devices.get(role)
                    if device is not None:
                        device['connected'] = False
            self.stopping.wait(2)

    def note_relay(self, role, report, arrival):
        """Fold one accepted relay report into state, arrival cadence and session facts."""
        with self.lock:
            device = self.devices.get(role)
            pace = self.relay_pace.get(role)
            if device is None or pace is None:
                # 设备已删除，迟到的上报直接丢弃，避免后台线程抛 KeyError。
                return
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
        if self.history_store is not None:
            self.history_store.record(endpoint, source, item.get('device_id'), arrival,
                                      readings, item)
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
            stored_readings = dict(readings)
            generation = None
            if self.automation_control is not None:
                generation = self.automation_control.automatic_generation()
                if generation is None:
                    return
            if self.rule_worker_active:
                # 生产接入路径把规则判定交给常驻工作线程：接收线程只投递一条
                # 最新样本，不执行设备指令，因此单次回执等待不会拖慢后续采样。
                self.rule_worker.submit(endpoint, arrival, stored_readings, generation)
                return
            rule_snapshot = tuple(self.clean_rule(rule) for rule in self.rules if rule['enabled'])
        if rule_snapshot:
            self.evaluate_rules(rule_snapshot, stored_readings, arrival, endpoint, generation=generation)

    def evaluate_rules(self, rules, readings, arrival, endpoint='', should_stop=None, generation=None):
        """按到达的采集端点判定规则：sensorId 为空的旧规则任一端点上报即可触发。

        should_stop 是异步路径在每次下发指令前重新确认的回调：设备回执等待可能
        长达数秒，期间工作线程可能已停止、样本可能已过期，此时应跳过后续指令。
        """
        for rule in rules:
            if should_stop is not None and should_stop():
                return
            if rule.get('sensorId') and rule['sensorId'] != endpoint:
                continue
            value = readings.get(rule['sensor'])
            if value is None:
                continue
            if not self.compare(value, rule['operator'], rule['threshold']):
                continue
            try:
                if self.automation_control is None:
                    event = self.command(rule['target'], rule['action'])
                else:
                    permit = self.automation_control.admit(automatic=True, generation=generation)
                    event = self.command(rule['target'], rule['action'], permit=permit)
            except ControlModeConflict:
                # A mode change intentionally skips rule actions without recording a device failure.
                return
            except Exception:
                record = dict(id=rule['id'], sensor=rule['sensor'], value=value,
                              operator=rule['operator'], threshold=rule['threshold'],
                              target=rule['target'], action=rule['action'], at=arrival,
                              ok=False, seq=None, sensorId=endpoint)
                with self.lock:
                    self.rule_events.appendleft(record)
                continue
            record = dict(id=rule['id'], sensor=rule['sensor'], value=value,
                          operator=rule['operator'], threshold=rule['threshold'],
                          target=rule['target'], action=rule['action'], at=arrival,
                          ok=bool(event.get('ok')), seq=event.get('seq'),
                          sensorId=endpoint)
            with self.lock:
                self.rule_events.appendleft(record)

    def snapshot(self, scope=None):
        now = now_ms()
        with self.lock:
            devices = []
            for d in self.devices.values():
                if scope is not None and not scope.get('admin'):
                    owner = self.owners['devices'].get(d['role'], '')
                    if owner != (scope.get('userId') or ''):
                        continue
                pace = self.relay_pace[d['role']]
                devices.append(dict(d, fresh=bool(d['connected'] and d['seen'] and now-d['seen'] <= FRESH_MS),
                                    timing={**timing_of(pace['gaps']), 'sessionChanges': pace['session_changes'],
                                            'uptimeBacksteps': pace['uptime_backsteps']}))
            sensors = [dict(s, fresh=self.sensor_link and now-s['seen'] <= FRESH_MS, readings=dict(s['readings']),
                            series={k:[p for p in points if p[0] >= now-HISTORY_MS] for k,points in s['series'].items()},
                            timing=timing_of(self.sensor_gaps.get(s['id'], ())))
                       for s in self.sensors.values()]
            endpoints = list(self.sensor_endpoints.values())
            if scope is not None and not scope.get('admin'):
                owner = scope.get('userId') or ''
                sensors = [s for s in sensors if self.owners['sensors'].get(s['id'], '') == owner]
                endpoints = [s for s in endpoints if self.owners['sensors'].get(s['id'], '') == owner]
            rules = list(self.rules)
            events = list(self.events)
            rule_events = list(self.rule_events)
            if scope is not None and not scope.get('admin'):
                owner = scope.get('userId') or ''
                rules = [r for r in rules if r.get('ownerUserId', '') == owner]
                visible_roles = {d['role'] for d in devices}
                events = [e for e in events if e.get('role') in visible_roles]
                rule_events = self.visible_rule_events(rule_events, rules, owner)
            return dict(now=now, devices=devices, sensors=sensors, sensorEndpoints=endpoints, sensorLink=self.sensor_link,
                        sensorsConfigured=self.sensor_config is not None, events=events,
                        rules=rules, ruleError=self.rule_error,
                        ruleEvents=rule_events)

    def rules_payload(self, scope=None):
        with self.lock:
            rules = list(self.rules)
            events = list(self.rule_events)
            if scope is not None and not scope.get('admin'):
                owner = scope.get('userId') or ''
                rules = [r for r in rules if r.get('ownerUserId', '') == owner]
                events = self.visible_rule_events(events, rules, owner)
            return dict(rules=rules, error=self.rule_error, events=events)

    def visible_rule_events(self, events, rules, owner):
        allowed = {rule['id'] for rule in rules}
        return [event if self.owners['sensors'].get(event.get('sensorId')) == owner
                else {key: value for key, value in event.items() if key != 'sensorId'}
                for event in events if event.get('id') in allowed]

    def add_rule(self, item, owner_user_id=''):
        error = self.rule_validation_error(item)
        if error:
            raise ValueError(error)
        # 新建规则时按真实采集快照校验端点：不存在的端点会让规则永不触发。
        sensor_error = self.sensor_endpoint_error(item.get('sensorId'), item['sensor'])
        if sensor_error:
            raise ValueError(sensor_error)
        rule = self.clean_rule({**item, 'id': uuid4().hex, 'ownerUserId': owner_user_id or ''})
        with self.lock:
            if len(self.rules) >= 64:
                raise RuntimeError('规则数量已达上限')
            self.rules = [*self.rules, rule]
        self.save_rules()
        return rule

    def find_rule(self, rule_id):
        with self.lock:
            return next((rule for rule in self.rules if rule['id'] == rule_id), None)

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

    def command(self, role, action, *, permit=None):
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
                options = {'permit': permit} if permit is not None else {}
                report = relay.operate(profile, password, action, **options)
            except ControlModeConflict:
                raise
            except ValueError:
                with self.lock:
                    self.events.appendleft(dict(role=role, action=action, at=now_ms(), ok=False,
                                               error='device_profile_unavailable'))
                raise
            except (RuntimeError, OSError) as exc:
                code, message, event_error = classify_command_failure(exc)
                with self.lock:
                    self.events.appendleft(dict(role=role, action=action, at=now_ms(), ok=False,
                                               error=event_error))
                if code == 'DEVICE_PROFILE_UNAVAILABLE':
                    raise ValueError(message) from exc
                raise CommandTimeout(message, code) from exc
            event = dict(role=role, action=report['state'], at=now_ms(), ok=True,
                         elapsed=round(1000*(time.monotonic()-start)), seq=report['seq'])
            with self.lock:
                self.events.appendleft(event)
            return event
        finally:
            lock.release()
