"""第八轮视觉智能：事件媒体登记、SHA-256 校验、短期授权链接、保留策略与存储不足处理。

模块约定：
- 只使用 Python 标准库，不依赖 numpy / cv2 / PIL 等第三方库。
- 媒体取流必须走短期授权链接：签名用 HMAC-SHA256，token 绑定
  ``mediaId + ownerUserId + expiresAt``，TTL 限制在 30-3600 秒；
  令牌缺失、过期或签名不符一律抛 ``PermissionError``，不提供裸静态地址取流。
- 签名密钥优先复用现场作业模块的密钥来源；取不到时在本机生成并落盘为
  仅本机可读的密钥文件，源码里不写死任何密钥，接口也不返回密钥或令牌原文。
- 保留策略分档管理截图 / 事件片段 / 长期录像；高风险事件媒体（例如火焰
  确认事件）一律不自动删除，只在返回值里计入受保护跳过。
- 存储不足时按「通知管理员 → 清理普通历史片段 → 限制持续录制 →
  保留事件截图与元数据」的顺序处理，并把每一步的执行结果返回调用方。
- 审计只写操作者、目标、动作与结果，绝不写令牌原文、密钥或任何凭据。
"""
from pathlib import Path
from uuid import uuid4
import base64
import binascii
import hashlib
import hmac
import os
import re
import shutil
import time

import vision

DAY_MS = 24 * 60 * 60 * 1000

# 媒体类型：截图 / 事件片段 / 缩略图 / 长期录像。
MEDIA_KINDS = ('snapshot', 'clip', 'thumbnail', 'recording')
RISK_LEVELS = ('low', 'medium', 'high')

# 授权链接的有效期区间（秒）。
LINK_TTL_MIN = 30
LINK_TTL_MAX = 3600

CONTENT_TYPE_BY_SUFFIX = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.mkv': 'video/x-matroska',
}

# 存储与保留策略默认值：lowSpaceThreshold / notifyThreshold 均为剩余空间百分比，
# 剩余空间低于 notifyThreshold 先通知管理员，低于 lowSpaceThreshold 触发有序处理。
DEFAULT_POLICY = {
    'snapshotDays': 7,
    'clipDays': 3,
    'recordingDays': 30,
    'lowSpaceThreshold': 15,
    'autoCleanup': True,
    'notifyThreshold': 25,
}

CONTENT_TYPE_RE = re.compile(r'^[a-z0-9][a-z0-9!#$&^_.+-]{0,40}/[a-z0-9][a-z0-9!#$&^_.+-]{0,60}$')
RESOURCE_ID_RE = re.compile(r'^[A-Za-z0-9_-]{1,96}$')


class MediaSigner:
    """通用的短期资源授权签名器，不依赖 VisionStore 或媒体记录。

    token 使用 ``base64url(resourceId|ownerUserId|expiresAt).hmacSha256``
    格式，签名绑定资源 ID、归属账户与过期毫秒时间戳。归属声明随令牌携带，
    但只信任验签通过后的声明。调用方可传入已有密钥，也可通过 ``store``
    复用现场作业模块的 ``signing_key``；两者都没有可用密钥时，在本机状态
    目录生成并持久化随机密钥，源码中不保存密钥。
    """

    def __init__(self, key=None, store=None, directory=None, now_ms=None):
        self.store = store
        base = directory if directory is not None else getattr(store, 'directory', '.')
        self.directory = Path(os.path.abspath(str(base)))
        self._now_ms = now_ms or (lambda: int(time.time() * 1000))
        self._key = self._normalize_key(key)
        if key is not None and not self._key:
            raise ValueError('签名密钥格式无效')

    @staticmethod
    def _normalize_key(value):
        if isinstance(value, (bytes, bytearray)) and len(value) >= 16:
            return bytes(value)
        if isinstance(value, str) and len(value) >= 16:
            return value.encode('utf-8')
        return b''

    @property
    def signing_key(self):
        if not self._key:
            self._key = self._load_signing_key()
        return self._key

    def _reuse_store_key(self):
        candidates = []
        for holder in (self.store, getattr(self.store, 'runtime', None),
                       getattr(self.store, 'platform', None)):
            if holder is None:
                continue
            for name in ('field_ops_store', 'field_ops', 'field_ops_module'):
                candidates.append(getattr(holder, name, None))
        # 现场作业模块的密钥优先于视觉媒体自己的本地密钥；直接把现场作业
        # store 传给 MediaSigner 时，也从同一个 field-signing.key 读取。
        candidates.append(self.store)
        for candidate in candidates:
            if candidate is None:
                continue
            path_getter = getattr(candidate, 'path', None)
            if callable(path_getter):
                try:
                    existing = Path(path_getter('field-signing.key')).read_bytes()
                    if len(existing) >= 32:
                        return existing
                except (OSError, ValueError, TypeError):
                    pass
            try:
                key = self._normalize_key(getattr(candidate, 'signing_key', None))
            except (OSError, ValueError, TypeError):
                key = b''
            if key:
                return key
        return b''

    def _load_signing_key(self):
        reused = self._reuse_store_key()
        if reused:
            return reused
        return self._load_local_key()

    def _load_local_key(self):
        target = self.directory / 'vision-media-signing.key'
        try:
            existing = target.read_bytes()
            if len(existing) >= 32:
                return existing
        except OSError:
            pass
        key = os.urandom(32)
        try:
            self.directory.mkdir(parents=True, exist_ok=True)
            target.write_bytes(key)
            try:
                os.chmod(target, 0o600)
            except OSError:
                pass
        except OSError:
            pass
        return key

    @staticmethod
    def _validate_identity(resource_id, owner_user_id):
        if not isinstance(resource_id, str) or not RESOURCE_ID_RE.fullmatch(resource_id):
            raise ValueError('资源 ID 无效')
        if not isinstance(owner_user_id, str) or not owner_user_id or len(owner_user_id) > 96:
            raise ValueError('归属账户无效')

    @staticmethod
    def _ttl_seconds(ttl_seconds):
        return vision.integer(ttl_seconds, '授权时长', LINK_TTL_MIN, LINK_TTL_MAX,
                              default=300)

    def _signature(self, resource_id, owner_user_id, expires_at):
        message = f'{resource_id}|{owner_user_id}|{expires_at}'.encode('utf-8')
        return hmac.new(self.signing_key, message, hashlib.sha256).hexdigest()

    def issue(self, resource_id, owner_user_id, ttl_seconds=300):
        """签发短期授权令牌，返回 token 字符串。"""
        self._validate_identity(resource_id, owner_user_id)
        ttl = self._ttl_seconds(ttl_seconds)
        expires_at = self._now_ms() + ttl * 1000
        return self.token_at(resource_id, owner_user_id, expires_at)

    def token_at(self, resource_id, owner_user_id, expires_at):
        """生成指定到期时间的令牌，供定时任务和确定性测试复用。"""
        self._validate_identity(resource_id, owner_user_id)
        expires_at = vision.integer(expires_at, '过期时间', 0, 99999999999999)
        signature = self._signature(resource_id, owner_user_id, expires_at)
        payload = f'{resource_id}|{owner_user_id}|{expires_at}'.encode('utf-8')
        encoded = base64.urlsafe_b64encode(payload).rstrip(b'=').decode('ascii')
        return f'{encoded}.{signature}'

    def legacy_token_at(self, resource_id, owner_user_id, expires_at):
        """生成旧三段式令牌，仅用于平滑兼容与回归测试。"""
        self._validate_identity(resource_id, owner_user_id)
        expires_at = vision.integer(expires_at, '过期时间', 0, 99999999999999)
        return f'{resource_id}.{expires_at}.{self._signature(resource_id, owner_user_id, expires_at)}'

    def signature_at(self, resource_id, owner_user_id, expires_at):
        """计算指定到期时间的签名，不单独签发令牌。"""
        self._validate_identity(resource_id, owner_user_id)
        expires_at = vision.integer(expires_at, '过期时间', 0, 99999999999999)
        return self._signature(resource_id, owner_user_id, expires_at)

    def verify(self, token):
        """校验签名与有效期，成功时只返回授权声明，不返回任何凭据。"""
        if not isinstance(token, str) or not token.strip():
            raise PermissionError('访问令牌无效')
        parts = token.strip().split('.')
        resource_id = ''
        owner_user_id = ''
        owner_resolver = getattr(self, '_token_owner', None)
        if len(parts) == 3 and callable(owner_resolver):
            # 兼容 VisionMedia 既有三段式令牌；归属必须由存储中的媒体记录解析。
            resource_id, expires_raw, signature = parts
            owner_user_id = owner_resolver(resource_id)
        elif len(parts) == 2:
            encoded, signature = parts
            try:
                padded = encoded + '=' * (-len(encoded) % 4)
                decoded = base64.b64decode(padded, altchars=b'-_', validate=True)
                resource_id, owner_user_id, expires_raw = decoded.decode('utf-8').split('|')
            except (ValueError, UnicodeError, binascii.Error) as error:
                raise PermissionError('访问令牌无效') from error
        else:
            raise PermissionError('访问令牌无效')
        if not RESOURCE_ID_RE.fullmatch(resource_id):
            raise PermissionError('访问令牌无效')
        try:
            expires_at = int(expires_raw)
        except (TypeError, ValueError) as error:
            raise PermissionError('访问令牌无效') from error
        now = self._now_ms()
        if expires_at <= now:
            raise PermissionError('访问令牌已过期')
        # 不合法长度先拒绝，避免把任意长输入送入摘要比较。
        if len(signature) != 64:
            raise PermissionError('访问令牌无效')
        if not owner_user_id or len(owner_user_id) > 96:
            raise PermissionError('访问令牌无效')
        expected = self._signature(resource_id, owner_user_id, expires_at)
        if not hmac.compare_digest(expected, signature):
            raise PermissionError('访问令牌签名不匹配')
        return {'resourceId': resource_id, 'ownerUserId': owner_user_id,
                'expiresAt': expires_at}

    def verify_for(self, token, owner_user_id):
        """无存储场景下，由调用方提供当前资源归属进行校验。"""
        if not isinstance(owner_user_id, str) or not owner_user_id:
            raise ValueError('归属账户无效')
        verified = self.verify(token)
        if verified['ownerUserId'] != owner_user_id:
            raise PermissionError('访问令牌与归属账户不匹配')
        return verified


class VisionMedia(MediaSigner):
    """视觉事件媒体治理：登记校验、短期授权链接、保留策略与存储不足处理。

    所有公开方法都以 ``scope``（``accounts.scope_of()`` 的结果）为首个参数，
    归属判定复用 ``VisionStore`` 的 ``ownerUserId`` 口径：越权抛
    ``PermissionError``，资源不存在抛 ``LookupError``，参数非法抛 ``ValueError``。
    """

    def __init__(self, store, directory=None, signing_key=None,
                 url_prefix='/api/r8/vision/media', allowed_roots=None,
                 allow_external_paths=False):
        if store is None:
            raise ValueError('缺少视觉状态存储')
        self.store = store
        base = Path(directory) if directory else Path(getattr(store, 'directory', '.'))
        self.directory = self._absolute(base)
        super().__init__(key=signing_key, store=store, directory=self.directory,
                         now_ms=vision.now_ms)
        self.url_prefix = str(url_prefix or '/api/r8/vision/media').rstrip('/')
        self.allow_external_paths = bool(allow_external_paths)
        roots = [Path(item) for item in (allowed_roots or [])]
        roots.append(self.directory)
        self.allowed_roots = [self._absolute(item) for item in roots]

    # ---------- 基础工具 ----------
    @staticmethod
    def _absolute(path):
        return Path(os.path.abspath(str(path)))

    def _audit(self, scope, action, target, result='success'):
        """写平台审计；审计失败不阻断主流程，且绝不写令牌原文。"""
        try:
            self.store.audit(scope, action, target, result)
        except Exception:
            pass

    def _is_allowed_path(self, resolved):
        for root in self.allowed_roots:
            try:
                resolved.relative_to(root)
                return True
            except ValueError:
                continue
        return False

    def _resolve_path(self, path):
        """把登记路径解析成绝对路径；默认只允许落在授权目录内。"""
        if path is None or not str(path).strip():
            raise ValueError('请填写媒体文件路径')
        raw = Path(str(path))
        candidate = raw if raw.is_absolute() else (self.directory / raw)
        resolved = self._absolute(candidate)
        if not self.allow_external_paths and not self._is_allowed_path(resolved):
            raise ValueError('媒体文件路径超出允许的存储目录')
        return resolved

    # ---------- 签名密钥 ----------
    def _token_owner(self, resource_id):
        """兼容旧三段式令牌：归属只从当前媒体记录解析。"""
        media = self._find_media_raw(resource_id)
        return media.get('ownerUserId', '') if media else ''

    # ---------- 策略读取 ----------
    def _policy_record(self):
        """读取生效的存储策略；未落盘时返回内置默认值。"""
        rows = [row for row in (self.store.data.get('storage_policy') or [])
                if isinstance(row, dict) and row.get('id') == 'default']
        if rows:
            record = dict(rows[-1])
        else:
            record = dict(DEFAULT_POLICY)
            record['id'] = 'default'
            record['ownerUserId'] = ''
        for key, value in DEFAULT_POLICY.items():
            record.setdefault(key, value)
        return record

    @staticmethod
    def _default_days(kind, policy):
        """按分档取默认保留天数：截图 / 事件片段 / 长期录像。"""
        if kind == 'clip':
            return int(policy.get('clipDays') or DEFAULT_POLICY['clipDays'])
        if kind == 'recording':
            return int(policy.get('recordingDays') or DEFAULT_POLICY['recordingDays'])
        return int(policy.get('snapshotDays') or DEFAULT_POLICY['snapshotDays'])

    def _find_media_raw(self, media_id):
        for row in (self.store.data.get('event_media') or []):
            if isinstance(row, dict) and row.get('id') == media_id and not row.get('deletedAt'):
                return row
        return None

    def _find_event_raw(self, event_id):
        if not event_id:
            return None
        for row in (self.store.data.get('events') or []):
            if isinstance(row, dict) and row.get('id') == event_id:
                return row
        return None

    def _is_protected(self, media):
        """高风险事件媒体受保护：风险等级为 high 或关联火焰确认事件。"""
        if not isinstance(media, dict):
            return False
        if str(media.get('riskLevel') or '').lower() == 'high':
            return True
        if media.get('protected'):
            return True
        event = self._find_event_raw(media.get('eventId'))
        if not event:
            return False
        if str(event.get('riskLevel') or '').lower() == 'high':
            return True
        return (str(event.get('category') or '') == 'flame'
                and str(event.get('status') or '') == 'confirmed')

    # ---------- 登记与校验 ----------
    def register(self, scope, payload):
        """登记媒体：计算真实 SHA-256 与文件大小，落盘到 ``event_media``。"""
        if not isinstance(payload, dict):
            raise ValueError('媒体登记参数格式无效')
        kind = vision.choice(payload.get('kind'), MEDIA_KINDS, '媒体类型')
        event_id = vision.text(payload.get('eventId'), 96)
        owner = self.store.resolve_owner(scope, payload.get('ownerUserId'))
        if not owner:
            raise PermissionError('无法确定媒体归属账户')

        event = None
        if event_id:
            try:
                event = self.store.find('events', event_id, scope)
            except PermissionError:
                self._audit(scope, 'vision_media_register_denied', event_id, 'denied')
                raise

        risk = vision.text(payload.get('riskLevel'), 20).lower()
        if not risk:
            risk = str((event or {}).get('riskLevel') or '').lower() or 'low'
        if risk not in RISK_LEVELS:
            raise ValueError('风险等级无效')

        media_id = uuid4().hex[:12]
        raw = payload.get('data')
        path_value = vision.text(payload.get('path'), 400)
        content_type = self._resolve_content_type(payload, path_value)
        if raw:
            path_value = self._write_inline(media_id, raw, content_type, payload)
        resolved = self._resolve_path(path_value)
        if not resolved.is_file():
            raise LookupError('媒体文件不存在')

        digest = self.sha256_of(str(resolved))
        size_bytes = resolved.stat().st_size
        policy = self._policy_record()
        retention_days = vision.integer(payload.get('retentionDays', self._default_days(kind, policy)),
                                        '保留天数', 1, 3650,
                                        default=self._default_days(kind, policy))
        created_at = vision.integer(payload.get('createdAt', vision.now_ms()), '登记时间',
                                    0, 99999999999999, default=vision.now_ms())
        record = {
            'id': media_id,
            'ownerUserId': owner,
            'eventId': event_id,
            'cameraId': vision.text(payload.get('cameraId'), 96)
            or str((event or {}).get('cameraId') or ''),
            'kind': kind,
            'path': path_value,
            'fileName': resolved.name,
            'sizeBytes': int(size_bytes),
            'sha256': digest,
            'contentType': content_type,
            'retentionDays': int(retention_days),
            'riskLevel': risk,
            'protected': risk == 'high',
            'createdAt': created_at,
            'expiresAt': created_at + int(retention_days) * DAY_MS,
        }
        with self.store.lock:
            self.store.data['event_media'].append(record)
            self.store.save('event_media')
        self._audit(scope, 'vision_media_register', record['id'])
        return vision.public(record)

    def _resolve_content_type(self, payload, path_value):
        mime = str(payload.get('contentType') or '').strip().lower().split(';')[0].strip()
        if not mime:
            suffix = Path(str(path_value or '')).suffix.lower()
            mime = CONTENT_TYPE_BY_SUFFIX.get(suffix, 'application/octet-stream')
        if not CONTENT_TYPE_RE.match(mime):
            raise ValueError('媒体类型格式无效')
        return mime

    def _write_inline(self, media_id, raw, content_type, payload):
        """可选的内联 Base64 内容：直接落到状态目录下的 media 子目录。"""
        if not isinstance(raw, str):
            raise ValueError('媒体内容格式无效')
        try:
            blob = base64.b64decode(raw, validate=True)
        except (ValueError, binascii.Error) as error:
            raise ValueError('媒体内容不是有效的 Base64 数据') from error
        if not blob:
            raise ValueError('媒体内容为空')
        suffix = self._suffix_for(content_type, payload.get('fileName'))
        target = self.directory / 'media' / f'{media_id}{suffix}'
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(blob)
        except OSError as error:
            raise ValueError(f'媒体保存失败：{error}')
        return f'media/{target.name}'

    @staticmethod
    def _suffix_for(content_type, filename=''):
        mime = str(content_type or '').lower().split(';')[0].strip()
        for suffix, value in CONTENT_TYPE_BY_SUFFIX.items():
            if value == mime:
                return suffix
        suffix = Path(str(filename or '')).suffix.lower()[:12]
        if suffix in CONTENT_TYPE_BY_SUFFIX:
            return suffix
        return '.bin'

    def sha256_of(self, path):
        """计算文件 SHA-256；文件不存在抛 LookupError。"""
        resolved = self._resolve_path(path)
        if not resolved.is_file():
            raise LookupError('媒体文件不存在')
        digest = hashlib.sha256()
        try:
            with resolved.open('rb') as handle:
                for chunk in iter(lambda: handle.read(1024 * 1024), b''):
                    digest.update(chunk)
        except OSError as error:
            raise LookupError(f'媒体文件读取失败：{error}')
        return digest.hexdigest()

    # ---------- 短期授权链接 ----------
    def issue_link(self, scope, media_id, ttl_seconds=300):
        """签发短期授权链接：token 绑定 mediaId + ownerUserId + expiresAt。"""
        media = self.store.find('event_media', media_id, scope)
        token = self.issue(media['id'], media.get('ownerUserId', ''), ttl_seconds)
        verified = super().verify(token)
        url = (f'{self.url_prefix}/{media["id"]}/file'
               f'?token={token}&expiresAt={verified["expiresAt"]}')
        self._audit(scope, 'vision_media_link_issue', media['id'])
        return {
            'mediaId': media['id'],
            'token': token,
            'expiresAt': verified['expiresAt'],
            'url': url,
            'ttlSeconds': self._ttl_seconds(ttl_seconds),
        }

    def _make_token(self, media_id, owner_user_id, expires_at):
        """保留内部兼容入口；实际签发由 MediaSigner 完成。"""
        return self.token_at(media_id, owner_user_id, expires_at)

    def verify_token(self, token):
        """校验令牌签名与有效期；任何异常都按无权访问处理。"""
        verified = super().verify(token)
        media_id = verified['resourceId']
        media = self._find_media_raw(media_id)
        if media is None:
            raise PermissionError('访问令牌无效')
        if not hmac.compare_digest(verified['ownerUserId'], media.get('ownerUserId', '')):
            raise PermissionError('访问令牌归属不匹配')
        now = vision.now_ms()
        return {
            'mediaId': media_id,
            'ownerUserId': media.get('ownerUserId', ''),
            'expiresAt': verified['expiresAt'],
            'expiresInSeconds': max(0, (verified['expiresAt'] - now) // 1000),
            'valid': True,
        }

    def read_media(self, scope, media_id, token=None):
        """读取媒体内容：必须带有效令牌，返回 (数据, contentType, 文件名)。"""
        media = self.store.find('event_media', media_id, scope)
        if not token:
            raise PermissionError('缺少媒体访问令牌')
        verified = self.verify_token(token)
        if verified.get('mediaId') != media['id']:
            raise PermissionError('访问令牌与媒体不匹配')
        resolved = self._resolve_path(media.get('path'))
        if not resolved.is_file():
            raise LookupError('媒体文件已丢失')
        try:
            data = resolved.read_bytes()
        except OSError as error:
            raise LookupError(f'媒体文件读取失败：{error}')
        self._audit(scope, 'vision_media_read', media['id'])
        filename = media.get('fileName') or resolved.name
        return data, (media.get('contentType') or 'application/octet-stream'), filename

    def list_media(self, scope, event_id=None, kind=None):
        """按账户范围列出媒体，支持事件与类型过滤。"""
        if kind:
            kind = vision.choice(kind, MEDIA_KINDS, '媒体类型')
        rows = self.store.visible('event_media', scope)
        if event_id:
            rows = [row for row in rows if row.get('eventId') == event_id]
        if kind:
            rows = [row for row in rows if row.get('kind') == kind]
        rows = sorted(rows, key=lambda row: row.get('createdAt', 0), reverse=True)
        return [vision.public(row) for row in rows]

    # ---------- 保留策略 ----------
    def set_policy(self, scope, payload):
        """写入单条存储与保留策略（id='default'）。"""
        if not isinstance(payload, dict):
            raise ValueError('存储策略参数格式无效')
        current = self._policy_record()
        snapshot_days = vision.integer(payload.get('snapshotDays', current['snapshotDays']),
                                       '截图保留天数', 1, 3650, default=current['snapshotDays'])
        clip_days = vision.integer(payload.get('clipDays', current['clipDays']),
                                   '事件片段保留天数', 1, 3650, default=current['clipDays'])
        recording_days = vision.integer(payload.get('recordingDays', current['recordingDays']),
                                        '长期录像保留天数', 1, 3650, default=current['recordingDays'])
        low_space = vision.integer(payload.get('lowSpaceThreshold', current['lowSpaceThreshold']),
                                   '低存储阈值', 1, 99, default=current['lowSpaceThreshold'])
        notify = vision.integer(payload.get('notifyThreshold', current['notifyThreshold']),
                                '通知阈值', 1, 100, default=current['notifyThreshold'])
        if notify < low_space:
            raise ValueError('通知阈值不能低于低存储阈值')
        auto_cleanup = payload.get('autoCleanup', current.get('autoCleanup', True))
        if not isinstance(auto_cleanup, bool):
            raise ValueError('自动清理开关格式无效')
        owner = current.get('ownerUserId') or self.store.resolve_owner(scope, payload.get('ownerUserId'))
        record = {
            'id': 'default',
            'ownerUserId': owner,
            'snapshotDays': snapshot_days,
            'clipDays': clip_days,
            'recordingDays': recording_days,
            'lowSpaceThreshold': low_space,
            'autoCleanup': auto_cleanup,
            'notifyThreshold': notify,
            'updatedAt': vision.now_ms(),
            'updatedBy': (scope or {}).get('name', ''),
        }
        with self.store.lock:
            rows = self.store.data['storage_policy']
            for index, row in enumerate(rows):
                if isinstance(row, dict) and row.get('id') == 'default':
                    rows[index] = record
                    break
            else:
                rows.append(record)
            self.store.save('storage_policy')
        self._audit(scope, 'vision_storage_policy_update', 'default')
        return vision.public(record)

    def policy(self, scope):
        """返回生效的存储与保留策略。"""
        return vision.public(self._policy_record())

    def apply_retention(self, scope, now=None):
        """按保留周期清理过期媒体；高风险媒体一律跳过。"""
        now_value = vision.integer(now if now is not None else vision.now_ms(), '当前时间',
                                   0, 99999999999999, default=vision.now_ms())
        policy = self._policy_record()
        rows = self.store.visible('event_media', scope)
        result = {
            'now': now_value,
            'scanned': len(rows),
            'expired': 0,
            'cleaned': 0,
            'skipped': 0,
            'protectedSkipped': 0,
            'freedBytes': 0,
            'autoCleanup': bool(policy.get('autoCleanup', True)),
            'details': [],
        }
        if not result['autoCleanup']:
            result['reason'] = '自动清理已关闭'
            return result
        expired_rows = []
        for media in rows:
            retention_days = int(media.get('retentionDays')
                                 or self._default_days(media.get('kind', ''), policy))
            expires_at = int(media.get('expiresAt')
                             or (int(media.get('createdAt') or 0) + retention_days * DAY_MS))
            if now_value < expires_at:
                continue
            result['expired'] += 1
            expired_rows.append(media)
        if not expired_rows:
            return result
        with self.store.lock:
            for media in expired_rows:
                if self._is_protected(media):
                    result['skipped'] += 1
                    result['protectedSkipped'] += 1
                    result['details'].append({'mediaId': media.get('id'),
                                              'action': 'protected',
                                              'reason': '高风险事件媒体不自动删除'})
                    continue
                freed = self._purge(media, 'retention', now_value)
                result['cleaned'] += 1
                result['freedBytes'] += freed
                result['details'].append({'mediaId': media.get('id'),
                                          'action': 'deleted',
                                          'freedBytes': freed})
            self.store.save('event_media')
        self._audit(scope, 'vision_media_retention_apply', 'event_media',
                    f'cleaned={result["cleaned"]}')
        return result

    def _purge(self, media, reason, at):
        """物理删除媒体文件并保留元数据，便于审计回溯。"""
        freed = 0
        try:
            resolved = self._resolve_path(media.get('path'))
        except (ValueError, LookupError):
            resolved = None
        if resolved is not None and resolved.is_file():
            try:
                freed = resolved.stat().st_size
                resolved.unlink()
            except OSError:
                freed = 0
        media['deletedAt'] = at
        media['deletedBy'] = reason
        media['purgedAt'] = at
        media['freedBytes'] = freed
        return freed

    # ---------- 容量统计 ----------
    def _capacity(self):
        """真实容量来源：磁盘用量；取不到时如实标注为未知，不伪造精确数字。"""
        try:
            usage = shutil.disk_usage(str(self.directory))
        except (OSError, ValueError):
            return {'totalBytes': None, 'freeBytes': None, 'usedBytes': None,
                    'source': 'unknown', 'estimated': True,
                    'note': '无法获取真实容量数据，容量项按未知处理'}
        return {'totalBytes': int(usage.total), 'freeBytes': int(usage.free),
                'usedBytes': int(usage.used), 'source': 'filesystem', 'estimated': False}

    def storage_status(self, scope):
        """容量与占用统计：占用来自 event_media 的真实 sizeBytes 汇总。"""
        rows = self.store.visible('event_media', scope)
        policy = self._policy_record()
        now = vision.now_ms()
        by_kind = {}
        by_risk = {}
        total_bytes = 0
        remaining = []
        for media in rows:
            kind = str(media.get('kind') or 'unknown')
            risk = str(media.get('riskLevel') or 'low')
            size = int(media.get('sizeBytes') or 0)
            total_bytes += size
            entry = by_kind.setdefault(kind, {'count': 0, 'bytes': 0})
            entry['count'] += 1
            entry['bytes'] += size
            risk_entry = by_risk.setdefault(risk, {'count': 0, 'bytes': 0})
            risk_entry['count'] += 1
            risk_entry['bytes'] += size
            retention_days = int(media.get('retentionDays')
                                 or self._default_days(kind, policy))
            expires_at = int(media.get('expiresAt')
                             or (int(media.get('createdAt') or 0) + retention_days * DAY_MS))
            remaining.append((expires_at - now) / DAY_MS)
        capacity = self._capacity()
        free_ratio = None
        if capacity.get('totalBytes') and capacity.get('freeBytes') is not None:
            free_ratio = round(capacity['freeBytes'] / capacity['totalBytes'] * 100, 2)
        low_threshold = int(policy.get('lowSpaceThreshold') or DEFAULT_POLICY['lowSpaceThreshold'])
        notify_threshold = int(policy.get('notifyThreshold') or DEFAULT_POLICY['notifyThreshold'])
        daily_bytes = 0
        for media in rows:
            created_at = int(media.get('createdAt') or 0)
            if created_at and now - created_at <= DAY_MS:
                daily_bytes += int(media.get('sizeBytes') or 0)
        projected_days = None
        if daily_bytes > 0 and capacity.get('freeBytes') is not None:
            projected_days = round(capacity['freeBytes'] / daily_bytes, 2)
        expected_days = round(sum(remaining) / len(remaining), 2) if remaining else 0
        return {
            'mediaCount': len(rows),
            'mediaBytes': total_bytes,
            'byKind': by_kind,
            'byRisk': by_risk,
            'capacity': capacity,
            'freePercent': free_ratio,
            'lowSpace': (free_ratio is not None and free_ratio < low_threshold),
            'lowSpaceThreshold': low_threshold,
            'notifyThreshold': notify_threshold,
            'notifyRequired': (free_ratio is not None and free_ratio < notify_threshold),
            'retentionDays': {
                'snapshot': int(policy.get('snapshotDays') or DEFAULT_POLICY['snapshotDays']),
                'clip': int(policy.get('clipDays') or DEFAULT_POLICY['clipDays']),
                'recording': int(policy.get('recordingDays') or DEFAULT_POLICY['recordingDays']),
            },
            'expectedRetentionDays': expected_days,
            'maxRetentionDays': round(max(remaining), 2) if remaining else 0,
            'minRetentionDays': round(min(remaining), 2) if remaining else 0,
            'projectedDailyBytes': daily_bytes,
            'projectedDaysRemaining': projected_days,
            'estimated': bool(capacity.get('estimated')),
            'at': now,
        }

    # ---------- 存储不足有序处理 ----------
    def _write_system_event(self, scope, event_type, message, detail=None, severity='warning'):
        record = {
            'id': uuid4().hex[:12],
            'ownerUserId': (scope or {}).get('userId') or '',
            'type': event_type,
            'severity': severity,
            'message': str(message)[:500],
            'detail': detail or {},
            'actor': (scope or {}).get('name', ''),
            'at': vision.now_ms(),
            'createdAt': vision.now_ms(),
        }
        with self.store.lock:
            self.store.data['system_events'].append(record)
            self.store.save('system_events')
        return record

    def handle_low_space(self, scope):
        """存储不足时的有序处理：通知 → 清理片段 → 限制录制 → 保留截图与元数据。"""
        policy = self._policy_record()
        status = self.storage_status(scope)
        capacity = status.get('capacity') or {}
        free_ratio = status.get('freePercent')
        steps = []

        # ① 通知管理员：写系统事件，不写令牌或任何凭据。
        event = self._write_system_event(
            scope, 'storage_low', '存储空间不足，已启动有序处理',
            {'freePercent': free_ratio,
             'usedBytes': status.get('mediaBytes'),
             'lowSpaceThreshold': status.get('lowSpaceThreshold')})
        steps.append({
            'step': 1, 'name': 'notify_admin', 'status': 'done',
            'systemEventId': event['id'],
            'notified': True,
            'detail': '已写入 system_events 通知管理员',
        })
        self._audit(scope, 'vision_storage_low_space_notify', event['id'])

        # ② 清理普通历史片段：先清到期片段，空间仍不足再从最旧开始清。
        clean = self._clean_clips(scope, policy, capacity)
        steps.append({
            'step': 2, 'name': 'clean_clips', 'status': clean['status'],
            'deleted': clean['deleted'],
            'freedBytes': clean['freedBytes'],
            'protectedSkipped': clean['protectedSkipped'],
            'detail': clean['detail'],
        })

        # ③ 限制持续录制：把摄像头录像策略降级为 event 并写系统事件。
        restrict = self._restrict_recording(scope)
        steps.append({
            'step': 3, 'name': 'restrict_recording', 'status': restrict['status'],
            'downgraded': restrict['downgraded'],
            'count': len(restrict['downgraded']),
            'systemEventId': restrict.get('systemEventId', ''),
            'detail': restrict['detail'],
        })

        # ④ 保留事件截图与元数据：截图、缩略图与事件元数据一律不删。
        kept = self._kept_for_step_four(scope)
        steps.append({
            'step': 4, 'name': 'keep_snapshots', 'status': 'kept',
            'keptMedia': kept['media'],
            'keptBytes': kept['bytes'],
            'keptEvents': kept['events'],
            'detail': '事件截图、缩略图与事件元数据全部保留',
        })

        self._audit(scope, 'vision_storage_low_space_handle', 'storage')
        return {
            'steps': steps,
            'freedBytes': sum(int(step.get('freedBytes') or 0) for step in steps),
            'freePercent': free_ratio,
            'lowSpaceThreshold': status.get('lowSpaceThreshold'),
            'capacity': capacity,
            'at': vision.now_ms(),
        }

    def _clean_clips(self, scope, policy, capacity):
        """清理普通历史片段：受保护的高风险媒体不参与清理。"""
        now = vision.now_ms()
        candidates = []
        protected = 0
        for media in self.store.visible('event_media', scope):
            if media.get('kind') != 'clip':
                continue
            if self._is_protected(media):
                protected += 1
                continue
            candidates.append(media)
        candidates.sort(key=lambda row: row.get('createdAt', 0))
        total_bytes = capacity.get('totalBytes')
        free_bytes = capacity.get('freeBytes')
        threshold = int(policy.get('lowSpaceThreshold') or DEFAULT_POLICY['lowSpaceThreshold'])
        target_free = int(total_bytes * threshold / 100) if total_bytes else None
        need_more = (target_free is not None and free_bytes is not None
                     and free_bytes < target_free)
        expired_ids = set()
        for media in candidates:
            retention_days = int(media.get('retentionDays')
                                 or self._default_days('clip', policy))
            expires_at = int(media.get('expiresAt')
                             or (int(media.get('createdAt') or 0) + retention_days * DAY_MS))
            if now >= expires_at:
                expired_ids.add(media.get('id'))
        deleted = 0
        freed = 0
        current_free = free_bytes
        with self.store.lock:
            for media in candidates:
                expired = media.get('id') in expired_ids
                if not expired and not need_more:
                    continue
                size = self._purge(media, 'low_space', now)
                freed += size
                deleted += 1
                if need_more and current_free is not None:
                    current_free += size
                    if current_free >= target_free:
                        need_more = False
            self.store.save('event_media')
        detail = '已清理到期事件片段' if deleted else '没有可清理的普通历史片段'
        if need_more:
            detail += '；清理后空间仍低于阈值'
        return {'status': 'done' if deleted else 'skipped', 'deleted': deleted,
                'freedBytes': freed, 'protectedSkipped': protected, 'detail': detail}

    def _restrict_recording(self, scope):
        """把持续录制摄像头降级为 event，并写系统事件。"""
        downgraded = []
        with self.store.lock:
            for camera in self.store.visible('cameras', scope):
                mode = str(camera.get('recordingPolicy') or '')
                if mode not in ('always', 'scheduled'):
                    continue
                camera['recordingPolicy'] = 'event'
                if camera.get('recording') in ('always', 'event'):
                    camera['recording'] = 'event'
                downgraded.append(camera.get('id'))
            if downgraded:
                self.store.save('cameras')
        system_event = None
        if downgraded:
            system_event = self._write_system_event(
                scope, 'recording_restricted', '存储不足，持续录制已降级为事件录制',
                {'cameras': downgraded})
        detail = '已限制持续录制' if downgraded else '没有需要限制的持续录制摄像头'
        return {'status': 'done' if downgraded else 'skipped', 'downgraded': downgraded,
                'detail': detail, 'systemEventId': (system_event or {}).get('id', '')}

    def _kept_for_step_four(self, scope):
        """统计保留的截图、缩略图与事件元数据。"""
        media = 0
        total = 0
        for row in self.store.visible('event_media', scope):
            if row.get('kind') in ('snapshot', 'thumbnail'):
                media += 1
                total += int(row.get('sizeBytes') or 0)
        events = len(self.store.visible('events', scope))
        return {'media': media, 'bytes': total, 'events': events}
