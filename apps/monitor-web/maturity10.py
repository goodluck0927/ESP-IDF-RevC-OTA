"""第十轮：隔离备份演练与显式视觉恢复编排。

本模块不实现后台守护、生产恢复或跨站点灾备。备份正文与口令只在单次
操作中存在内存或隔离临时目录，持久化记录只含公开的任务元数据。
"""
from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import hmac
import json
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import tempfile
import threading
import time
from uuid import uuid4

from governance import PROTECTED_FILES
import security


MAX_RECORDS = 200
RTO_TARGET_MS = 5 * 60 * 1000
CONFIG_PATHS = {
    'sites.json', 'plugins.json', 'rules.json', 'schedules.json',
    'notifications.json', 'operations.json', 'energy.json', 'platform.json',
    'governance.json', 'fields.json',
}
RTO_RPO = {
    'services': {
        'coreMonitoring': {'rtoTargetMs': RTO_TARGET_MS, 'rpoTargetMs': 60 * 1000},
        'deviceControl': {'rtoTargetMs': RTO_TARGET_MS, 'rpoTargetMs': 60 * 1000},
        'vision': {'rtoTargetMs': 10 * 60 * 1000, 'rpoTargetMs': 60 * 1000},
    },
    'data': {
        'realtime': {'rpoTargetMs': 60 * 1000},
        'history': {'rpoTargetMs': 24 * 60 * 60 * 1000},
    },
    'coreMonitoring': {'rtoTargetMs': RTO_TARGET_MS, 'rpoTargetMs': 60 * 1000},
    'deviceControl': {'rtoTargetMs': RTO_TARGET_MS, 'rpoTargetMs': 60 * 1000},
    'vision': {'rtoTargetMs': 10 * 60 * 1000, 'rpoTargetMs': 60 * 1000},
    'realtimeRpoMs': 60 * 1000,
    'historyRpoMs': 24 * 60 * 60 * 1000,
    'description': ('核心监控/设备控制 RTO 5 分钟，视觉 RTO 10 分钟；'
                    '实时数据 RPO 1 分钟，历史数据 RPO 24 小时'),
}
SENSITIVE_KEYS = frozenset({
    'password', 'passwordhash', 'twofactorsecret', 'recoverycodehashes',
    'token', 'secret', 'privatekey', 'apikey', 'mqttpassword', 'files',
    'contents', 'decrypted', 'plaintext', 'session', 'credential',
})
PUBLIC_TASK_FIELDS = frozenset({
    'id', 'kind', 'status', 'target', 'reason', 'actorId', 'actor',
    'createdAt', 'updatedAt', 'startedAt', 'finishedAt', 'helper', 'ok',
    'unresolvedReason', 'timeline', 'detail',
})
PUBLIC_DRILL_FIELDS = frozenset({
    'id', 'file', 'scope', 'startedAt', 'finishedAt', 'durationMs', 'status',
    'restoredCount', 'skippedCount', 'restored', 'skipped', 'failedSteps',
    'dataLoss', 'dataLossNote', 'rtoTargetMs', 'rtoMet', 'productionWritten',
    'isolation', 'checksum', 'fileCount', 'verifiedAt', 'recommendations',
    'actorId', 'actor',
})
PUBLIC_OVERVIEW_KEYS = frozenset({
    'rtoRpo', 'policies', 'tasks', 'recentTasks', 'drills', 'recentDrills',
    'limits', 'productionRestore', 'automaticRecovery',
})


class RecoveryUnavailable(RuntimeError):
    """The real R8 recovery helper is not available."""


class RecoveryOperationError(RuntimeError):
    """A helper ran but did not establish recovery; retain a reportable result."""


def _now_ms():
    return int(time.time() * 1000)


def _text(value, label, maximum=300, required=False):
    if not isinstance(value, str):
        if value is None and not required:
            return ''
        raise ValueError(label + '格式无效')
    value = value.strip()
    if required and not value:
        raise ValueError('请提供' + label)
    if len(value) > maximum:
        raise ValueError(label + '长度超出限制')
    return value


def _public(value):
    """Allow-list primitive report fields; never return decrypted backup contents."""
    if isinstance(value, dict):
        result = {}
        for key, item in value.items():
            key = str(key)
            if key.lower() in SENSITIVE_KEYS or any(
                    marker in key.lower() for marker in ('password', 'secret', 'credential')):
                continue
            result[key] = _public(item)
        return result
    if isinstance(value, (list, tuple)):
        return [_public(item) for item in value]
    if isinstance(value, bool) or value is None or isinstance(value, (str, int)):
        return value
    if isinstance(value, float):
        return value if value == value and abs(value) != float('inf') else None
    return str(value)[:500]


def _safe_error(error, fallback='操作未完成，请检查服务状态后重试'):
    if isinstance(error, (ValueError, TypeError, LookupError, PermissionError,
                          RecoveryUnavailable, RecoveryOperationError)):
        return str(error)[:500]
    return fallback


def _public_json(value, label='备份配置'):
    if isinstance(value, float) and (value != value or abs(value) == float('inf')):
        raise ValueError(label + '不能包含非有限数值')
    if isinstance(value, dict):
        result = {}
        for key, item in value.items():
            if not isinstance(key, str) or '\x00' in key:
                raise ValueError(label + '键名无效')
            result[key] = _public_json(item, label)
        return result
    if isinstance(value, list):
        return [_public_json(item, label) for item in value]
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    raise ValueError(label + '必须是可序列化的 JSON 值')


def _canonical_json(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False,
                      sort_keys=True, separators=(',', ':')).encode('utf-8')


def _safe_relative_path(relative):
    if not isinstance(relative, str) or not relative or relative != relative.strip():
        raise ValueError('备份文件路径无效')
    if len(relative) > 240 or '\x00' in relative or '\\' in relative:
        raise ValueError('备份文件路径必须是以 / 分隔的相对路径')
    if PureWindowsPath(relative).is_absolute() or PureWindowsPath(relative).drive:
        raise ValueError('备份文件不允许绝对路径或盘符路径')
    path = PurePosixPath(relative)
    if path.is_absolute() or any(part in ('', '.', '..') for part in path.parts):
        raise ValueError('备份文件路径不能包含绝对路径或 .. 路径穿越')
    if '//' in relative or relative != path.as_posix():
        raise ValueError('备份文件路径不允许空段或非规范路径')
    relative = path.as_posix()
    normalized = path.as_posix()
    if not normalized.lower().endswith('.json'):
        raise ValueError('恢复演练只允许 JSON 配置文件：' + normalized)
    return normalized


def _configuration_path(relative):
    normalized = relative.lower()
    if normalized in CONFIG_PATHS:
        return True
    if normalized.startswith('r10/'):
        return False
    return normalized.startswith(('r7/', 'r9/')) and normalized != 'platform/users.json'


def _atomic_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.tmp')
    with temporary.open('w', encoding='utf-8', newline='\n') as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2, allow_nan=False)
        stream.write('\n')
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)


class MaturityRecoveryStore:
    """Bounded, thread-safe metadata for manual R10 verification and recovery."""

    def __init__(self, directory, governance, app=None, limit=MAX_RECORDS):
        self.directory = Path(directory)
        self.governance = governance
        self.app = app
        self.limit = min(max(int(limit), 1), MAX_RECORDS)
        self.lock = threading.RLock()
        self.data = {'tasks': [], 'drills': []}
        self.load()

    def load(self):
        with self.lock:
            for collection in ('tasks', 'drills'):
                try:
                    value = json.loads((self.directory / (collection + '.json'))
                                       .read_text(encoding='utf-8-sig'))
                except (OSError, ValueError, UnicodeError):
                    value = []
                if not isinstance(value, list):
                    value = []
                self.data[collection] = [_public(row) for row in value[-self.limit:]
                                         if isinstance(row, dict)]

    def _append(self, collection, item):
        fields = PUBLIC_DRILL_FIELDS if collection == 'drills' else PUBLIC_TASK_FIELDS
        sanitized = {key: _public(value) for key, value in item.items() if key in fields}
        with self.lock:
            self.data[collection].append(sanitized)
            self.data[collection] = self.data[collection][-self.limit:]
            _atomic_json(self.directory / (collection + '.json'), self.data[collection])

    def _record(self, collection, item):
        """A failed metadata write is a failed operation, not a false success."""
        try:
            self._append(collection, item)
        except OSError as error:
            raise RecoveryOperationError('恢复演练元数据无法持久化') from error

    def _governance_records(self):
        backups = getattr(self.governance, 'data', {}).get('backups', [])
        if not isinstance(backups, list):
            raise ValueError('治理备份记录格式无效')
        return [row for row in backups if isinstance(row, dict)]

    def _backup_path(self, file_name):
        if not isinstance(file_name, str) or not file_name or file_name != file_name.strip():
            raise ValueError('请选择 R7 加密备份文件')
        if Path(file_name).name != file_name or '/' in file_name or '\\' in file_name:
            raise ValueError('备份文件只允许备份目录内的 .revbak 文件名')
        if not file_name.endswith('.revbak') or len(file_name) > 200:
            raise ValueError('备份文件必须是 .revbak 文件')
        root = Path(self.governance.backup_dir).resolve()
        path = (root / file_name).resolve()
        try:
            path.relative_to(root)
        except ValueError as error:
            raise ValueError('备份文件必须位于 R7 备份目录内') from error
        if not path.is_file() or path.is_symlink():
            raise LookupError('R7 加密备份文件不存在')
        records = [row for row in self._governance_records() if row.get('file') == file_name]
        if not records:
            raise LookupError('该文件不在 R7 备份记录中')
        checksum = next((row.get('checksum') for row in reversed(records)
                         if isinstance(row.get('checksum'), str)), None)
        return path, checksum

    @staticmethod
    def _validate_payload(payload):
        if not isinstance(payload, dict) or not isinstance(payload.get('files'), dict):
            raise ValueError('备份 JSON 缺少有效的 files 字典')
        files = {}
        for relative, content in payload['files'].items():
            relative = _safe_relative_path(relative)
            files[relative] = _public_json(content)
        return files

    def verify_backup(self, scope, file_name, password):
        if not isinstance(password, str) or not password:
            raise ValueError('请输入备份口令')
        path, recorded_checksum = self._backup_path(file_name)
        encrypted = path.read_bytes()
        checksum = hashlib.sha256(encrypted).hexdigest()
        if recorded_checksum is not None and not hmac.compare_digest(recorded_checksum, checksum):
            raise ValueError('备份文件 SHA-256 与 R7 当前记录不一致，文件可能已变更')
        decrypted = security.decrypt_backup(encrypted, password)
        try:
            payload = json.loads(decrypted.decode('utf-8'))
        except (ValueError, UnicodeError) as error:
            raise ValueError('备份解密成功，但正文不是有效 UTF-8 JSON') from error
        files = self._validate_payload(payload)
        result = {
            'ok': True,
            'file': file_name,
            'checksum': checksum,
            'fileCount': len(files),
            'bytes': len(decrypted),
            'encryptedBytes': len(encrypted),
            'verifiedAt': _now_ms(),
        }
        self._record('tasks', self._task(scope, kind='backup_verify',
                                         status='passed', target=file_name,
                                         detail={'checksum': checksum,
                                                 'fileCount': len(files),
                                                 'bytes': len(decrypted)}))
        return result

    @staticmethod
    def _task(scope, kind, status, target='', detail=None, reason=''):
        now = _now_ms()
        scope = scope or {}
        item = {
            'id': uuid4().hex,
            'kind': kind,
            'status': status,
            'target': str(target)[:200],
            'reason': str(reason)[:300],
            'actorId': str(scope.get('userId', '')),
            'actor': str(scope.get('name', '')),
            'createdAt': now,
            'updatedAt': now,
            'detail': _public(detail or {}),
        }
        return item

    def run_drill(self, scope, file_name, password, confirmed=False, selection='full'):
        if confirmed is not True:
            raise ValueError('恢复演练需要 confirmed=true 的明确确认')
        if selection not in ('full', 'config'):
            raise ValueError('恢复演练 scope 只能是 full 或 config')
        started = time.monotonic()
        started_at = _now_ms()
        drill_id = uuid4().hex
        report = {
            'id': drill_id,
            'file': file_name,
            'scope': selection,
            'startedAt': started_at,
            'finishedAt': started_at,
            'durationMs': 0,
            'status': 'failed',
            'restoredCount': 0,
            'skippedCount': 0,
            'restored': [],
            'skipped': [],
            'failedSteps': [],
            'dataLoss': None,
            'dataLossNote': '隔离演练未读取生产实时数据与备份外历史数据，无法量化数据丢失',
            'rtoTargetMs': RTO_TARGET_MS,
            'rtoMet': None,
            'productionWritten': False,
            'isolation': 'TemporaryDirectory',
        }
        # Verify separately from the timed drill so the RTO measurement describes
        # the isolated materialization/readback phase, rather than UI/decrypt latency.
        verification = self.verify_backup(scope, file_name, password)
        try:
            path, unused_checksum = self._backup_path(file_name)
            decrypted = security.decrypt_backup(path.read_bytes(), password)
            payload = json.loads(decrypted.decode('utf-8'))
            files = self._validate_payload(payload)
            report['checksum'] = verification['checksum']
            report['fileCount'] = verification['fileCount']
            report['verifiedAt'] = verification['verifiedAt']
            self._materialize_and_compare(files, selection, report)
        except Exception as error:
            report['failedSteps'].append({
                'step': 'isolated_restore', 'path': '',
                'reason': _safe_error(error, '隔离恢复演练未完成，请查看服务日志'),
            })
        finished_at = _now_ms()
        duration_ms = int((time.monotonic() - started) * 1000)
        report['finishedAt'] = max(finished_at, started_at)
        report['durationMs'] = duration_ms
        report['rtoMet'] = not report['failedSteps'] and duration_ms <= RTO_TARGET_MS
        if report['failedSteps']:
            report['status'] = 'failed'
        else:
            report['status'] = 'passed'
            if report['skippedCount']:
                report['dataLossNote'] += ('；保护文件或 config 范围外文件被明确跳过，'
                                           '本次演练不代表这些文件已恢复')
        report['recommendations'] = self._recommendations(report)
        report['actorId'] = str(scope.get('userId', ''))
        report['actor'] = str(scope.get('name', ''))
        # Only metadata is written. Plaintext temporary files are deleted by the
        # TemporaryDirectory context before this method returns.
        self._record('drills', report)
        return report

    def _materialize_and_compare(self, files, selection, report):
        with tempfile.TemporaryDirectory(prefix='revc-r10-drill-') as temporary_directory:
            root = Path(temporary_directory).resolve()
            # Use a child rather than the supplied TemporaryDirectory path itself
            # for path containment checks, including symlinked system temp dirs.
            restore_root = root / 'restore'
            restore_root.mkdir()
            for relative, content in files.items():
                if relative in PROTECTED_FILES:
                    report['skipped'].append({'path': relative, 'reason': '审计保护文件，保留生产账户'})
                    report['skippedCount'] += 1
                    continue
                if selection == 'config' and not _configuration_path(relative):
                    report['skipped'].append({'path': relative, 'reason': 'config 演练范围之外的 JSON 文件'})
                    report['skippedCount'] += 1
                    continue
                target = (restore_root / relative).resolve()
                try:
                    target.relative_to(restore_root.resolve())
                except ValueError:
                    report['failedSteps'].append({'step': 'path_containment', 'path': relative,
                                                  'reason': '目标路径逃逸隔离目录'})
                    continue
                if target.is_symlink() or target.parent.is_symlink():
                    report['failedSteps'].append({'step': 'symlink_check', 'path': relative,
                                                  'reason': '隔离目录不允许符号链接'})
                    continue
                try:
                    expected = _canonical_json(content)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(expected)
                    actual = target.read_bytes()
                    if actual != expected:
                        raise ValueError('回读 canonical JSON 字节不一致')
                    decoded = json.loads(actual.decode('utf-8'))
                    if decoded != content or hashlib.sha256(actual).digest() != hashlib.sha256(expected).digest():
                        raise ValueError('回读 JSON 值或 SHA-256 不一致')
                    report['restored'].append({'path': relative,
                                               'bytes': len(actual),
                                               'sha256': hashlib.sha256(actual).hexdigest()})
                    report['restoredCount'] += 1
                except (OSError, ValueError, UnicodeError) as error:
                    report['failedSteps'].append({'step': 'isolated_file_compare', 'path': relative,
                                                  'reason': _safe_error(error)})
            report['restored'].sort(key=lambda row: row['path'])
            report['skipped'].sort(key=lambda row: row['path'])

    @staticmethod
    def _recommendations(report):
        recommendations = [
            '定期使用真实 R7 加密备份复测隔离恢复，并保留报告时间戳与 SHA-256',
            '另行制定并验证跨站点副本和实时/历史数据 RPO；本演练不证明数据灾备能力',
        ]
        if report['status'] == 'failed':
            recommendations.insert(0, '先修复失败步骤并重新演练，不要将本次结果视为可恢复')
        if report['skippedCount']:
            recommendations.append('对保护文件与范围外跳过项建立独立备份和人工恢复流程')
        if not report['rtoMet']:
            recommendations.append('隔离恢复实测耗时未达到 5 分钟 RTO，请优化介质、流程与资源配置')
        else:
            recommendations.append('本次 RTO 仅为隔离文件演练实测，不代表完整业务切换耗时')
        return recommendations

    def overview(self):
        with self.lock:
            tasks = deepcopy([{key: value for key, value in row.items()
                               if key in PUBLIC_TASK_FIELDS} for row in self.data['tasks']])
            drills = deepcopy([{key: value for key, value in row.items()
                                if key in PUBLIC_DRILL_FIELDS} for row in self.data['drills']])
        return {
            'rtoRpo': deepcopy(RTO_RPO),
            'policies': deepcopy(RTO_RPO),
            'tasks': list(reversed(tasks)),
            'recentTasks': list(reversed(tasks)),
            'drills': list(reversed(drills)),
            'recentDrills': list(reversed(drills)),
            'limits': {'tasks': self.limit, 'drills': self.limit},
            'productionRestore': False,
            'automaticRecovery': False,
        }

    def _vision_helper(self):
        if self.app is None:
            return None
        state = self.app.extensions.get('revc_vision_r8') or {}
        helper = state.get('runtime')
        if helper is None:
            pair = state.get('helpers', {}).get('runtime')
            helper = pair[0] if isinstance(pair, (tuple, list)) and pair else None
        return helper

    def _ensure_camera(self, scope, camera_id):
        helper = self._vision_helper()
        if helper is None:
            raise RecoveryUnavailable('第八轮 VisionRuntime helper 不可用，未执行恢复')
        # camera_diagnostics is the authoritative R8 scoped-visibility check.
        # Do not access a raw camera record to bypass ownership boundaries.
        diagnostics = getattr(helper, 'camera_diagnostics', None)
        if not callable(diagnostics):
            raise RecoveryUnavailable('第八轮摄像头诊断 helper 不可用，未执行恢复')
        try:
            rows = diagnostics(scope)
        except (PermissionError, LookupError):
            raise
        if not isinstance(rows, list) or not any(
                isinstance(row, dict) and row.get('cameraId') == camera_id for row in rows):
            raise LookupError('摄像头不存在或当前账户不可见')
        return helper, next(row for row in rows
                            if isinstance(row, dict) and row.get('cameraId') == camera_id)

    def recover_action(self, scope, kind, camera_id, confirmed=False, reason=''):
        if confirmed is not True:
            raise ValueError('恢复操作需要 confirmed=true 的明确确认')
        if kind not in ('camera', 'inference'):
            raise ValueError('恢复操作 kind 只能是 camera 或 inference')
        camera_id = _text(camera_id, '摄像头 ID', 96, required=True)
        reason = _text(reason, '恢复原因', 300, required=True)
        helper, diagnostics = self._ensure_camera(scope, camera_id)
        started_at = _now_ms()
        task = self._task(scope, kind, 'unresolved', camera_id, reason=reason)
        task.update(startedAt=started_at, finishedAt=started_at, timeline=[],
                    helper='VisionRuntime.health_record' if kind == 'camera' else 'VisionRuntime.resume')
        task['timeline'].append({'step': 'detected', 'at': started_at, 'status': 'detected',
                                 'detail': {'healthState': diagnostics.get('healthState', 'unknown'),
                                            'lastFrameAt': diagnostics.get('lastFrameAt', 0)}})
        try:
            if kind == 'camera':
                method = getattr(helper, 'health_record', None)
                if not callable(method):
                    raise RecoveryUnavailable('第八轮摄像头健康 helper 不可用，未执行恢复')
                outcome = method(scope, camera_id)
                if not isinstance(outcome, dict):
                    raise RecoveryOperationError('摄像头健康 helper 未返回有效健康记录')
                health_state = outcome.get('healthState') or outcome.get('status') or 'unknown'
                recovered = health_state == 'online'
                task['detail'] = {
                    'healthState': health_state,
                    'lastFrameAt': outcome.get('lastFrameAt', 0),
                    'recoveryMs': outcome.get('recoveryMs', 0),
                    'note': 'health_record 空采样重新检测；未建立真实连接探针时保持 unknown/unresolved',
                }
            else:
                method = getattr(helper, 'resume', None)
                if not callable(method):
                    raise RecoveryUnavailable('第八轮推理恢复 helper 不可用，未执行恢复')
                outcome = method(scope, camera_id)
                if not isinstance(outcome, dict):
                    raise RecoveryOperationError('推理恢复 helper 未返回有效结果')
                # "resumed" only acknowledges the request; running + a ready real
                # runtime is the only accepted evidence of recovery.
                health_state = outcome.get('state', 'unknown')
                recovered = health_state == 'running' and outcome.get('runtimeReady') is True
                task['detail'] = {
                    'state': health_state,
                    'runtimeReady': outcome.get('runtimeReady') is True,
                    'resumedCount': outcome.get('resumedCount', 0),
                    'resumedJobs': _public(outcome.get('resumedJobs', [])),
                    'note': 'resume 提交请求不等于真实推理恢复；须同时满足 running 和 runtimeReady',
                }
            task['timeline'].append({'step': 'attempted', 'at': _now_ms(),
                                     'status': 'attempted', 'detail': task['detail']})
            task['status'] = 'recovered' if recovered else 'unresolved'
            task['timeline'].append({'step': task['status'], 'at': _now_ms(),
                                     'status': task['status'],
                                     'detail': {'healthState': health_state}})
            if not recovered:
                task['unresolvedReason'] = (
                    '真实摄像头链路健康状态不是 online' if kind == 'camera'
                    else '推理运行时未 ready 或任务未处于 running；未宣称恢复成功')
            task['ok'] = recovered
            task['finishedAt'] = _now_ms()
            task['updatedAt'] = task['finishedAt']
            self._record('tasks', task)
            return task
        except RecoveryUnavailable:
            raise
        except Exception as error:
            task['status'] = 'unresolved'
            task['ok'] = False
            task['unresolvedReason'] = _safe_error(error)
            task['timeline'].append({'step': 'attempted', 'at': _now_ms(),
                                     'status': 'failed', 'detail': {'error': task['unresolvedReason']}})
            task['timeline'].append({'step': 'unresolved', 'at': _now_ms(),
                                     'status': 'unresolved',
                                     'detail': {'error': task['unresolvedReason']}})
            task['finishedAt'] = _now_ms()
            task['updatedAt'] = task['finishedAt']
            self._record('tasks', task)
            raise RecoveryOperationError(task['unresolvedReason']) from error
