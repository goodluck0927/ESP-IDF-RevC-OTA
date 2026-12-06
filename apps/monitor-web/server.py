"""Serve the built monitor and its authenticated API on local loopback."""
from collections import deque
from functools import wraps
from pathlib import Path
from secrets import compare_digest, token_urlsafe
from threading import Lock
from uuid import uuid4
import hashlib
import base64
import hmac
import inspect
import json
import os
import re
import time

from flask import Flask, current_app, jsonify, make_response, request, send_from_directory
from werkzeug.security import check_password_hash, generate_password_hash
from werkzeug.serving import make_server

DIST = Path(__file__).resolve().parent / 'dist'
PROJECT = Path(__file__).resolve().parents[2]
PRIVATE = Path(os.environ.get(
    'CONSOLE_STATE_DIR',
    os.environ.get('STATE_DIRECTORY', PROJECT / '.dev' / 'monitor-web'),
))
if 'ACTUATOR_PROFILE_DIR' not in os.environ:
    deployed_state = os.environ.get('CONSOLE_STATE_DIR') or os.environ.get('STATE_DIRECTORY')
    os.environ['ACTUATOR_PROFILE_DIR'] = str(
        PRIVATE / 'actuators' if deployed_state else PROJECT / '.dev' / 'actuators'
    )

from runtime import ConsoleRuntime, SensorHistoryStore, read_profiles
from automation_control import AutomationControl, ControlModeConflict
from ota_proxy import OtaGateway, OtaProxyError
from platform_store import PlatformStore
import accounts
import security
from theme_preferences import ThemePreferences, THEMES, THEME_COLORS
from round7_api import register_round7_apis
from round8_api import register_round8_apis
from round9_api import register_round9_apis
from round10_api import register_round10_apis

COOKIE = 'revc_console'
TWO_FACTOR_COOKIE = 'revc_console_2fa'
TTL = 8 * 3600
# 构建版本号：发布时由打包脚本注入，便于线上确认用户使用的版本。
SERVER_VERSION = os.environ.get('REVC_CONSOLE_VERSION', '').strip() or 'dev'

RATE_LIMITS = {
    'login': (8, 60),
    'device_command': (6, 60),
    'rules': (12, 60),
    'scenes': (12, 60),
    'webhooks': (10, 60),
    'settings': (10, 60),
    'ota': (3, 60),
}

REQUEST_ID_RE = re.compile(r'^[A-Za-z0-9_-]{8,128}$')

_MISSING = object()


class RateLimitExceeded(Exception):
    """Raised when an endpoint budget is exhausted."""


class RateLimiter:
    def __init__(self, limit, window_seconds):
        self.limit = limit
        self.window = window_seconds
        self.events = deque()
        self.lock = Lock()

    def allow(self):
        now = time.monotonic()
        with self.lock:
            while self.events and self.events[0] <= now - self.window:
                self.events.popleft()
            if len(self.events) >= self.limit:
                return False
            self.events.append(now)
            return True


class LoginFailureLimiter:
    WINDOW_SECONDS = 60
    USERNAME_LIMIT = 8
    ADDRESS_LIMIT = 20
    GLOBAL_LIMIT = 40

    def __init__(self):
        self.events = deque(maxlen=self.GLOBAL_LIMIT)
        self.lock = Lock()

    def reserve(self, username, address):
        with self.lock:
            now = time.monotonic()
            while self.events and self.events[0][0] <= now - self.WINDOW_SECONDS:
                self.events.popleft()
            if len(self.events) >= self.GLOBAL_LIMIT:
                return None
            # All three budgets share the same window. Scanning at most 40 entries
            # also avoids retaining a separate bucket for each submitted name.
            username_count = sum(event[1] == username for event in self.events)
            address_count = sum(event[2] == address for event in self.events)
            if username_count >= self.USERNAME_LIMIT or address_count >= self.ADDRESS_LIMIT:
                return None
            # Reserve before checking the password so parallel requests cannot
            # pass the precheck together. The token distinguishes equal timestamps.
            attempt = (now, username, address, object())
            self.events.append(attempt)
            return attempt

    def release(self, attempt):
        with self.lock:
            # A slow request may finish after its reservation expires.
            if attempt in self.events:
                self.events.remove(attempt)


class RequestLedger:
    def __init__(self, max_entries=1024):
        self.max_entries = max_entries
        self.entries = {}
        self.lock = Lock()

    def result(self, request_id, task, precheck=None):
        """Return (value, replayed) for a request ID. Failed calls are not cached."""
        if not REQUEST_ID_RE.fullmatch(request_id or ''):
            if precheck is not None:
                precheck()
            return task(), False
        key = hashlib.sha256(request_id.encode('utf8')).hexdigest()
        with self.lock:
            cached = self.entries.get(key, _MISSING)
            if cached is not _MISSING:
                return cached, True
        if precheck is not None:
            precheck()
        value = task()
        with self.lock:
            self.entries[key] = value
            while len(self.entries) > self.max_entries:
                self.entries.pop(next(iter(self.entries)))
        return value, False


def sensitive_text(value):
    text = str(value)
    return re.sub(
        # 键名保留便于定位，凭据值整体替换；额外吞掉 Bearer/Basic 方案前缀，
        # 否则 "Authorization: Bearer abc.def" 只会遮住 Bearer，Token 仍会泄漏。
        r'((?:password|passwd|secret|token|authorization|api[_-]?key|credential|cookie|private[_-]?key)\s*[:=]\s*)(?:bearer|basic)?\s*[^\s,;&}]+',
        r'\1[REDACTED]',
        text,
        flags=re.IGNORECASE,
    )


def apply_replay_headers(response, replayed, request_id):
    """Expose idempotent replay state through headers so body contracts stay stable."""
    response.headers['X-Console-Replayed'] = 'true' if replayed else 'false'
    if request_id:
        response.headers['X-Console-Request-ID'] = request_id
    return response


def load_console_env(path=PROJECT / 'console.env'):
    try:
        lines = path.read_text(encoding='utf-8').splitlines()
    except OSError:
        return
    for line in lines:
        key, separator, value = line.strip().partition('=')
        if not separator or not re.fullmatch(r'[A-Z_][A-Z0-9_]*', key):
            continue
        os.environ.setdefault(key, value.strip())


def local_password(directory):
    directory.mkdir(exist_ok=True, parents=True)
    path = directory / 'admin.password'
    try:
        with open(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'w') as f:
            f.write(token_urlsafe(18) + '\n')
    except FileExistsError:
        pass
    password = path.read_text(encoding='utf-8').strip()
    if len(password) < 12:
        raise ValueError('Local console password must be at least 12 characters')
    return password


def trusted_forwarded_proto():
    if current_app.config['CONSOLE_TRUST_PROXY_HEADERS']:
        scheme = request.headers.get('X-Forwarded-Proto')
        if scheme in ('http', 'https'):
            return scheme
    return None


def request_origin():
    scheme = trusted_forwarded_proto() or request.scheme
    return f'{scheme}://{request.host}'


def secure_console_cookie():
    """会话 Cookie 的 Secure 属性：显式配置、直连 TLS 或受信代理上报 https 时自动开启。"""
    return bool(current_app.config['CONSOLE_COOKIE_SECURE']) or request.is_secure \
        or trusted_forwarded_proto() == 'https'


def create_app(runtime, password, ota=None, platform=None, state_dir=None):
    app = Flask(__name__, static_folder=None)
    trusted_hosts = [host.strip() for host in os.environ.get('CONSOLE_HOSTS', '127.0.0.1,localhost').split(',') if host.strip()]
    # 模型、现场照片与视频片段按资源类型分目录保存，上传统一限制为 64 MiB；
    # 具体接口仍会执行各自的格式和大小校验，不以此上限代替业务检查。
    app.config.update(
        MAX_CONTENT_LENGTH=64 * 1024 * 1024,
        TRUSTED_HOSTS=trusted_hosts,
        CONSOLE_TRUST_PROXY_HEADERS=os.environ.get('CONSOLE_TRUST_PROXY_HEADERS', '0') == '1',
        CONSOLE_COOKIE_SECURE=os.environ.get('CONSOLE_COOKIE_SECURE', '0') == '1',
    )
    password_hash = generate_password_hash(password)
    sessions = {}
    # 二因素挑战：口令校验通过后签发短期挑战，只有通过 TOTP 或恢复码才建立完整会话。
    two_factor_pending = {}
    login_failures = LoginFailureLimiter()
    guard = Lock()
    platform = platform or PlatformStore(PRIVATE / 'platform')
    platform.load()
    theme_preferences = ThemePreferences(platform.directory)
    # On first upgrade, leave an existing set of enabled relay rules in control.
    automation_control = AutomationControl(platform.directory, default=any(
        rule.get('enabled') for rule in getattr(runtime, 'rules', ())
    ))
    if isinstance(runtime, ConsoleRuntime):
        runtime.automation_control = automation_control
    rate_limiters = {name: RateLimiter(limit, window) for name, (limit, window) in RATE_LIMITS.items()}
    request_ledger = RequestLedger()
    # 内置管理员不落在用户表里，避免子用户篡改管理员记录。
    admin_account = dict(id='admin', name='admin', displayName='管理员', role='admin', permissions=[])

    def enforce_rate_limit(name):
        if not rate_limiters[name].allow():
            return jsonify(error='操作过于频繁，请稍后再试', code='RATE_LIMITED'), 429
        return None

    def rate_limit_guard(name):
        def guard():
            if not rate_limiters[name].allow():
                raise RateLimitExceeded(name)
        return guard

    def session():
        key = request.cookies.get(COOKIE, '')
        with guard:
            item = sessions.get(key)
            if item and item['expires'] > time.monotonic():
                return item
            sessions.pop(key, None)
        return None

    def current_account():
        """当前登录账户的权限视图；未登录时返回 None。"""
        item = session()
        if not item:
            return None
        return dict(id=item['userId'], name=item['name'], role=item['role'],
                    displayName=item.get('displayName') or item['name'],
                    permissions=list(item.get('permissions') or []))

    def scope():
        """当前请求的数据范围：管理员看全部，其余账户只看自己拥有的资源。"""
        return accounts.scope_of(current_account())

    def actor():
        """审计与操作记录里的操作者名称。"""
        item = session()
        return item['name'] if item else 'anonymous'

    def require_perm(permission):
        """服务端权限闸门；无权时返回 403 并记录越权尝试。"""
        account = current_account()
        if account is None:
            return jsonify(error='请重新登录'), 401
        if (permission in accounts.OTA_PERMISSIONS and not accounts.is_admin(account)
                or not accounts.can(account, permission)):
            label = accounts.PERMISSION_LABELS.get(permission, permission)
            platform.record_audit(account['name'], 'permission_denied', permission, 'denied',
                                  source=request.path)
            return jsonify(error=f'无权执行该操作：当前账户缺少「{label}」权限，请联系管理员开通。',
                           code='FORBIDDEN'), 403
        return None

    def device_denied(role):
        """设备不可见的统一提示，避免通过状态码探测他人设备是否存在。"""
        return jsonify(error='无权查看该设备：当前账户只能访问自己拥有的设备。', code='FORBIDDEN'), 403

    def scoped(method_name, *args):
        """按当前账户范围调用运行时方法；不支持范围参数的替身返回全量。"""
        method = getattr(runtime, method_name, None)
        if method is None:
            return None
        try:
            params = inspect.signature(method).parameters
        except (TypeError, ValueError):
            params = {}
        if 'scope' in params:
            return method(*args, scope=scope())
        return method(*args)

    def device_access(role):
        """设备访问闸门：返回 (是否允许, 错误响应)。"""
        account = current_account()
        if account is None:
            return False, (jsonify(error='请重新登录'), 401)
        if accounts.is_admin(account):
            return True, None
        getter = getattr(runtime, 'owner_of', None)
        owner = getter(role) if getter is not None else ''
        if owner and owner == account['id']:
            return True, None
        platform.record_audit(account['name'], 'device_access_denied', role, 'denied', source=request.path)
        return False, device_denied(role)

    def sensor_endpoint_scope(sensor_id):
        """采集端点可见性闸门：非管理员只能绑定自己可见（归属自己）的端点。"""
        account = current_account()
        if account is None:
            return False, (jsonify(error='请重新登录'), 401)
        if accounts.is_admin(account) or not sensor_id:
            return True, None
        getter = getattr(runtime, 'owner_of_sensor', None)
        owner = getter(sensor_id) if getter is not None else ''
        if owner and owner == account['id']:
            return True, None
        platform.record_audit(account['name'], 'sensor_endpoint_denied', sensor_id, 'denied',
                              source=request.path)
        return False, (jsonify(error='无权使用该采集端点：当前账户只能绑定自己可见的端点。', code='FORBIDDEN'), 403)

    def rule_access(rule):
        """规则访问闸门：非管理员只能操作自己创建的规则。"""
        account = current_account()
        if account is None:
            return False, (jsonify(error='请重新登录'), 401)
        if accounts.is_admin(account):
            return True, None
        if rule.get('ownerUserId') == account['id']:
            return True, None
        platform.record_audit(account['name'], 'rule_access_denied', rule.get('id', ''), 'denied',
                              source=request.path)
        return False, (jsonify(error='无权查看该规则：当前账户只能管理自己创建的规则。', code='FORBIDDEN'), 403)

    @app.before_request
    def require_user():
        unsafe = request.method in ('POST', 'PUT', 'PATCH', 'DELETE')
        upload = request.path == '/api/ota/releases' and request.method == 'POST'
        if request.path.startswith('/api/') and request.headers.get('Content-Type', '').lower().startswith('multipart/form-data'):
            upload = True
        if unsafe:
            # 写操作同时校验来源与内容类型，两者失败原因不同，需要分别提示，
            # 否则调用方只能看到笼统的「请求来源无效」，无法判断该补 Origin 还是 Content-Type。
            if request.headers.get('Origin') != request_origin():
                return jsonify(error='请求来源无效：写操作必须来自控制台页面，请刷新页面后重试。'), 403
            if not request.is_json and not upload:
                return jsonify(error='请求格式无效：写操作需要携带 Content-Type: application/json，请通过控制台接口调用。'), 403
        # 二因素校验接口尚未建立完整会话，用挑战 Cookie 单独鉴权。
        public_paths = ('/api/login', '/api/session', '/api/login/two-factor')
        if request.path.startswith('/api/') and request.path not in public_paths:
            item = session()
            if not item:
                return jsonify(error='请重新登录'), 401
            if unsafe and not compare_digest(item['csrf'].encode('ascii'), request.headers.get('X-Console-CSRF', '').encode('utf8')):
                return jsonify(error='页面凭证已失效，请刷新'), 403
            # 管理员重置密码后，子用户必须先改密才能继续写操作，避免旧口令长期有效。
            if item.get('mustChangePassword') and unsafe and request.path not in (
                    '/api/me/password', '/api/me/preferences', '/api/logout'):
                return jsonify(error='请先修改初始密码，再继续操作。', code='PASSWORD_CHANGE_REQUIRED'), 403
            # 现有管理员会话保留一次开通机会；开通前只允许读取、退出和两步验证设置。
            if (item.get('role') == 'admin' and not platform.admin_two_factor().get('enabled')
                    and unsafe and request.path not in (
                        '/api/me/two-factor', '/api/me/preferences', '/api/logout')):
                return jsonify(error='管理员需要先完成两步验证开通，再继续修改系统或控制设备。',
                               code='TWO_FACTOR_SETUP_REQUIRED'), 403
            key = request.cookies.get(COOKIE, '')
            with guard:
                if sessions.get(key) is item:
                    item['last_used'] = time.monotonic()

    @app.after_request
    def headers(response):
        response.headers['Cache-Control'] = 'no-store' if not request.path.startswith('/assets/') else 'public, max-age=31536000, immutable'
        request_id = request.headers.get('X-Console-Request-ID', '')
        if request_id:
            response.headers['X-Console-Request-ID'] = request_id
        if 'X-Console-Replayed' not in response.headers:
            response.headers['X-Console-Replayed'] = 'false'
        response.headers['X-Content-Type-Options'] = 'nosniff'
        response.headers['X-Frame-Options'] = 'DENY'
        response.headers['Referrer-Policy'] = 'no-referrer'
        response.headers['Permissions-Policy'] = 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=()'
        response.headers['Cross-Origin-Opener-Policy'] = 'same-origin'
        response.headers['Cross-Origin-Resource-Policy'] = 'same-origin'
        response.headers['Strict-Transport-Security'] = 'max-age=31536000'
        response.headers['Content-Security-Policy'] = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'"
        return response

    def public_session(item):
        if not item:
            return dict(user=None)
        return dict(user=item['name'], role=item['role'], userId=item['userId'],
                    displayName=item.get('displayName') or item['name'],
                    permissions=list(item.get('permissions') or []),
                    isAdmin=item['role'] == 'admin',
                    mustChangePassword=bool(item.get('mustChangePassword')),
                    twoFactorSetupRequired=(item['role'] == 'admin'
                                            and not platform.admin_two_factor().get('enabled')),
                    themePreference=theme_preferences.get(item['userId']),
                    wallboardDefaultTheme=platform.settings.get('wallboardTheme', 'wallboard'),
                    csrf=item['csrf'])

    @app.get('/api/session')
    def info():
        return jsonify(public_session(session()))

    @app.get('/api/me/preferences')
    def own_theme_preferences():
        return jsonify(theme_preferences.get(current_account()['id']))

    @app.put('/api/me/preferences')
    def save_own_theme_preferences():
        try:
            value = theme_preferences.put(current_account()['id'], request.get_json(silent=True))
        except (ValueError, OSError) as error:
            return jsonify(error=f'主题偏好未保存：{error}', code='INVALID_PREFERENCES'), 400
        return jsonify(value)

    @app.post('/api/login')
    def login():
        data = request.get_json(silent=True)
        if not isinstance(data, dict) or not all(isinstance(data.get(k), str) and 0 < len(data[k]) <= 256 for k in ('username','password')):
            return jsonify(error='请填写用户名和密码'), 400
        username = data['username'].strip()
        attempt = login_failures.reserve(username, request.remote_addr)
        if attempt is None:
            return jsonify(error='尝试次数过多，请稍后再试'), 429
        failed = False
        account = None
        source_user = None
        try:
            if username == 'admin':
                if not check_password_hash(password_hash, data['password']):
                    failed = True
                    return jsonify(error='用户名或密码不正确'), 401
                account = admin_account
            else:
                user = platform.find_user(username)
                if user is None:
                    failed = True
                    return jsonify(error='用户名或密码不正确'), 401
                if int(user.get('lockedUntil') or 0) > int(time.time() * 1000):
                    return jsonify(error='账户已临时锁定：连续登录失败次数过多，请 5 分钟后再试。', code='ACCOUNT_LOCKED'), 429
                if not user.get('active', True):
                    platform.record_audit(user['name'], 'login_blocked', user['name'], 'disabled')
                    return jsonify(error='账户已停用，请联系管理员。', code='ACCOUNT_DISABLED'), 403
                if not check_password_hash(user['passwordHash'], data['password']):
                    platform.note_login_failure(user)
                    failed = True
                    return jsonify(error='用户名或密码不正确'), 401
                platform.note_login_success(user)
                account = accounts.public_account(user)
                source_user = user
        finally:
            if not failed:
                login_failures.release(attempt)
        # 口令正确后检查二因素：未通过校验时只签发短期挑战，不建立完整会话。
        two_factor = two_factor_state(account, source_user)
        if two_factor.get('enabled'):
            with guard:
                challenge = token_urlsafe(24)
                two_factor_pending[challenge] = dict(
                    userId=account['id'], name=account['name'], role=account['role'],
                    displayName=account.get('displayName') or account['name'],
                    permissions=list(account.get('permissions') or []),
                    expires=attempt[0] + 300, secret=two_factor.get('secret', ''),
                    admin=account['role'] == 'admin',
                    mustChangePassword=bool(source_user and source_user.get('mustChangePassword')))
            response = make_response(jsonify(twoFactorRequired=True, message='请输入动态验证码完成登录。'))
            response.set_cookie(TWO_FACTOR_COOKIE, challenge, max_age=300, httponly=True,
                                samesite='Strict', path='/', secure=secure_console_cookie())
            return response
        response = create_session(account, source_user)
        return response

    def two_factor_state(account, source_user):
        """读取账户二因素状态；管理员状态独立存放，子用户读取用户表字段。"""
        if account['role'] == 'admin':
            state = platform.admin_two_factor()
            return {'enabled': bool(state.get('enabled')), 'secret': state.get('secret', '')}
        if source_user is None:
            return {'enabled': False, 'secret': ''}
        return {'enabled': bool(source_user.get('twoFactorEnabled')),
                'secret': source_user.get('twoFactorSecret', '')}

    def create_session(account, source_user):
        """为已通过校验的账户建立会话，返回带 Cookie 的响应。"""
        with guard:
            now = time.monotonic()
            sessions.pop(request.cookies.get(COOKIE), None)
            for key in [k for k, item in sessions.items() if item['expires'] <= now]:
                sessions.pop(key)
            if len(sessions) >= 64:
                oldest_key = min(sessions, key=lambda key: sessions[key]['last_used'])
                sessions.pop(oldest_key)
            key = token_urlsafe(32)
            item = dict(id=uuid4().hex[:12], expires=now + TTL, last_used=now, createdAt=int(time.time()),
                        csrf=token_urlsafe(24),
                        userId=account['id'], name=account['name'], role=account['role'],
                        displayName=account.get('displayName') or account['name'],
                        permissions=list(account.get('permissions') or []),
                        mustChangePassword=False)
            if source_user is not None:
                item['mustChangePassword'] = bool(source_user.get('mustChangePassword'))
            sessions[key] = item
        response = make_response(jsonify(public_session(item)))
        response.set_cookie(COOKIE, key, max_age=TTL, httponly=True, samesite='Strict',
                            path='/', secure=secure_console_cookie())
        return response

    @app.post('/api/login/two-factor')
    def login_two_factor():
        """校验动态验证码或一次性恢复码，通过后补齐完整会话。"""
        challenge = request.cookies.get(TWO_FACTOR_COOKIE, '')
        with guard:
            pending = two_factor_pending.get(challenge)
            if not pending or pending['expires'] <= time.monotonic():
                pending = None
        if pending is None:
            return jsonify(error='登录挑战已过期，请重新输入密码。', code='TWO_FACTOR_EXPIRED'), 401
        code = (request.get_json(silent=True) or {}).get('code', '')
        if not isinstance(code, str) or not code.strip():
            return jsonify(error='请输入动态验证码或恢复码。'), 400
        code = code.strip()
        accepted = security.verify_totp_once(pending.get('userId', '') or pending.get('name', ''),
                                             pending.get('secret', ''), code)
        if not accepted and pending.get('admin'):
            accepted = platform.consume_admin_recovery_code(code)
        if not accepted and not pending.get('admin'):
            user = platform.find_user(pending['name'])
            accepted = bool(user) and platform.consume_recovery_code(user, code)
        if not accepted:
            # 输错一次不立即作废挑战，但累计失败达到上限后强制重新输入口令。
            with guard:
                attempts = int(pending.get('attempts', 0)) + 1
                pending['attempts'] = attempts
                if attempts >= 5:
                    two_factor_pending.pop(challenge, None)
            platform.record_audit(pending['name'], 'two_factor_failed', pending['name'], 'denied')
            remaining = max(0, 5 - attempts)
            message = '验证码不正确，请重试。' if remaining else '验证码错误次数过多，请重新登录。'
            return jsonify(error=message, code='TWO_FACTOR_INVALID'), 401
        with guard:
            two_factor_pending.pop(challenge, None)
        account = dict(id=pending['userId'], name=pending['name'], role=pending['role'],
                       displayName=pending['displayName'], permissions=pending['permissions'])
        response = create_session(account, platform.find_user(pending['name'])
                                  if pending['role'] != 'admin' else None)
        response.delete_cookie(TWO_FACTOR_COOKIE, path='/', httponly=True, samesite='Strict',
                               secure=secure_console_cookie())
        platform.record_audit(pending['name'], 'two_factor_login', pending['name'], 'success')
        return response

    @app.post('/api/logout')
    def logout():
        with guard:
            sessions.pop(request.cookies.get(COOKIE), None)
        response = make_response(jsonify(ok=True))
        response.delete_cookie(COOKIE, path='/', httponly=True, samesite='Strict',
                               secure=secure_console_cookie())
        return response

    @app.get('/api/dashboard')
    def dashboard():
        return jsonify({**scoped('snapshot'), 'automationControlEnabled': automation_control.get()})

    @app.put('/api/automation-control')
    def set_automation_control():
        denied = require_perm('system:manage')
        if denied is not None:
            return denied
        data = request.get_json(silent=True)
        if not isinstance(data, dict) or type(data.get('enabled')) is not bool:
            return jsonify(error='请选择有效的自动化控制状态'), 400
        limited = enforce_rate_limit('settings')
        if limited is not None:
            return limited
        try:
            automation_control.set(data['enabled'])
        except ControlModeConflict as error:
            return jsonify(error=str(error), code=error.code), 409
        except OSError:
            return jsonify(error='保存控制方式失败，请重试', code='CONTROL_MODE_SAVE_FAILED'), 503
        platform.record_audit(actor(), 'automation_control_set', 'enabled' if data['enabled'] else 'disabled', 'success')
        return jsonify(enabled=data['enabled'])

    @app.get('/api/devices')
    def devices():
        try:
            return jsonify(scoped('devices_payload'))
        except RuntimeError as error:
            return jsonify(error=str(error)), 409

    @app.post('/api/devices')
    def create_device():
        denied = require_perm('device:create')
        if denied is not None:
            return denied
        account = current_account()
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return jsonify(error='设备登记参数无效'), 400
        # 子用户只能为自己登记设备，不允许把设备挂到他人名下。
        owner = account['id']
        if accounts.is_admin(account):
            requested = data.pop('ownerUserId', '')
            if requested:
                owner = requested
        else:
            data.pop('ownerUserId', None)
        try:
            return jsonify(runtime.add_device(data, owner_user_id=owner))
        except ValueError as error:
            return jsonify(error=str(error)), 400
        except RuntimeError as error:
            return jsonify(error=str(error)), 409
        platform.record_audit(account['name'], 'device_create', data.get('role', ''), 'success')

    @app.delete('/api/devices/<role>')
    def delete_device(role):
        denied = require_perm('device:delete')
        if denied is not None:
            return denied
        allowed, failure = device_access(role)
        if not allowed:
            return failure
        try:
            return jsonify(runtime.delete_device(role))
        except ValueError as error:
            return jsonify(error=str(error)), 404
        except RuntimeError as error:
            return jsonify(error=str(error)), 409

    @app.get('/api/rules')
    def list_rules():
        return jsonify(scoped('rules_payload'))

    @app.post('/api/rules')
    def create_rule():
        denied = require_perm('rule:write')
        if denied is not None:
            return denied
        account = current_account()
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return jsonify(error='规则参数无效'), 400
        sensor_id = (data or {}).get('sensorId') or ''
        if sensor_id is not None and not isinstance(sensor_id, str):
            # 非字符串的 sensorId 不能进入归属表查找：列表/字典是 unhashable，
            # 会让 owner_of_sensor 抛 TypeError 变成 500，必须在这里先按参数错误拒绝。
            return jsonify(error='采集端点无效：sensorId 需要为空或采集端点 ID 字符串'), 400
        if sensor_id:
            allowed, failure = sensor_endpoint_scope(sensor_id)
            if not allowed:
                return failure
        request_id = request.headers.get('X-Console-Request-ID', '')
        def apply_create():
            runtime.add_rule(data, owner_user_id=account['id'])
            return scoped('rules_payload')
        try:
            value, replayed = request_ledger.result(request_id, apply_create, precheck=rate_limit_guard('rules'))
        except RateLimitExceeded:
            return jsonify(error='操作过于频繁，请稍后再试', code='RATE_LIMITED'), 429
        except ValueError as error:
            return jsonify(error=str(error)), 400
        except RuntimeError as error:
            return jsonify(error=str(error)), 409
        platform.record_audit(account['name'], 'rule_create', (data or {}).get('target', ''), 'success')
        return apply_replay_headers(jsonify(value), replayed, request_id)

    @app.patch('/api/rules/<rule_id>')
    def set_rule(rule_id):
        denied = require_perm('rule:write')
        if denied is not None:
            return denied
        data = request.get_json(silent=True)
        if not isinstance(data, dict) or type(data.get('enabled')) is not bool:
            return jsonify(error='启用状态无效'), 400
        try:
            rule = runtime.find_rule(rule_id)
            if rule is None:
                return jsonify(error='规则不存在或不在您的权限范围内'), 404
            allowed, failure = rule_access(rule)
            if not allowed:
                return failure
            runtime.update_rule(rule_id, data['enabled'])
        except ValueError as error:
            return jsonify(error=str(error)), 404
        platform.record_audit(actor(), 'rule_update', rule_id, 'success')
        return jsonify(scoped('rules_payload'))

    @app.delete('/api/rules/<rule_id>')
    def delete_rule(rule_id):
        denied = require_perm('rule:write')
        if denied is not None:
            return denied
        try:
            rule = runtime.find_rule(rule_id)
            if rule is None:
                return jsonify(error='规则不存在或不在您的权限范围内'), 404
            allowed, failure = rule_access(rule)
            if not allowed:
                return failure
            runtime.delete_rule(rule_id)
        except ValueError as error:
            return jsonify(error=str(error)), 404
        platform.record_audit(actor(), 'rule_delete', rule_id, 'success')
        return jsonify(scoped('rules_payload'))

    @app.post('/api/devices/<role>/command')
    def command(role):
        denied = require_perm('device:control')
        if denied is not None:
            return denied
        allowed, failure = device_access(role)
        if not allowed:
            return failure
        data = request.get_json(silent=True)
        if (not isinstance(data, dict) or data.get('action') not in ('on','off')
                or (hasattr(runtime, 'profiles') and role not in runtime.profiles)):
            return jsonify(error='请选择设备与开关操作'), 400
        request_id = request.headers.get('X-Console-Request-ID', '')
        try:
            permit = automation_control.admit(automatic=False)
            command_options = {'permit': permit} if isinstance(runtime, ConsoleRuntime) else {}
            value, replayed = request_ledger.result(
                request_id,
                lambda: runtime.command(role, data['action'], **command_options),
                precheck=rate_limit_guard('device_command'),
            )
            return apply_replay_headers(jsonify(value), replayed, request_id)
        except ControlModeConflict as error:
            return jsonify(error=str(error), code=error.code), 409
        except RateLimitExceeded:
            return jsonify(error='操作过于频繁，请稍后再试', code='RATE_LIMITED'), 429
        except TimeoutError as error:
            code = getattr(error, 'code', 'DEVICE_ACK_TIMEOUT')
            return jsonify(error=str(error), code=code), 504
        except RuntimeError as error:
            return jsonify(error=str(error), code='DEVICE_CONFLICT'), 409
        except (ValueError, OSError, KeyError):
            return jsonify(error='设备档案不可用，请检查本机配置', code='DEVICE_PROFILE_UNAVAILABLE'), 409

    def ota_error(error):
        return jsonify(error=error.message, code=error.code), error.status

    @app.post('/api/ota/releases')
    def publish_ota():
        denied = require_perm('ota:execute')
        if denied is not None:
            return denied
        limited = enforce_rate_limit('ota')
        if limited is not None:
            return limited
        if ota is None:
            return jsonify(error='OTA backend is not configured', code='OTA_NOT_CONFIGURED'), 503
        if set(request.files) != {'manifest', 'image'}:
            return jsonify(error='manifest and app.bin are required', code='BAD_REQUEST'), 400
        try:
            return jsonify(ota.publish(request.files['manifest'], request.files['image']))
        except OtaProxyError as error:
            return ota_error(error)

    @app.post('/api/ota/releases/<release_id>/activate')
    def activate_ota(release_id):
        denied = require_perm('ota:execute')
        if denied is not None:
            return denied
        limited = enforce_rate_limit('ota')
        if limited is not None:
            return limited
        if ota is None:
            return jsonify(error='OTA backend is not configured', code='OTA_NOT_CONFIGURED'), 503
        try:
            return jsonify(ota.activate(release_id, request.get_json(silent=True)))
        except OtaProxyError as error:
            return ota_error(error)

    @app.get('/api/ota/activations/<activation_id>')
    def activation_ota(activation_id):
        denied = require_perm('ota:read')
        if denied is not None:
            return denied
        if ota is None:
            return jsonify(error='OTA backend is not configured', code='OTA_NOT_CONFIGURED'), 503
        try:
            return jsonify(ota.activation(activation_id))
        except OtaProxyError as error:
            return ota_error(error)

    @app.get('/api/ota/releases/<release_id>/reports')
    def reports_ota(release_id):
        denied = require_perm('ota:read')
        if denied is not None:
            return denied
        if ota is None:
            return jsonify(error='OTA backend is not configured', code='OTA_NOT_CONFIGURED'), 503
        try:
            device_ids = request.args.getlist('device_id')
            if len(device_ids) > 1:
                return jsonify(error='device_id must appear at most once', code='BAD_REQUEST'), 400
            return jsonify(ota.reports(release_id, device_id=device_ids[0]) if device_ids else ota.reports(release_id))
        except OtaProxyError as error:
            return ota_error(error)

    @app.get('/api/ota/active')
    def active_ota():
        denied = require_perm('ota:read')
        if denied is not None:
            return denied
        if ota is None:
            return jsonify(error='OTA backend is not configured', code='OTA_NOT_CONFIGURED'), 503
        try:
            return jsonify(ota.active({
                'chip': request.args.get('chip'),
                'board_id': request.args.get('board_id'),
                'partition_layout': request.args.get('partition_layout'),
            }))
        except OtaProxyError as error:
            return ota_error(error)

    # ---------- 第四轮：地图与通知中心 ----------
    @app.get('/api/map')
    def map_view():
        return jsonify(platform.map_payload(runtime, scope()))

    @app.get('/api/notifications')
    def notifications():
        return jsonify(platform.notifications_payload(scope()))

    @app.post('/api/notifications/<notification_id>/read')
    def read_notification(notification_id):
        try:
            item = platform.mark_notification(notification_id, True, scope=scope())
        except PermissionError as error:
            return jsonify(error=str(error), code='FORBIDDEN'), 403
        if item is None:
            return jsonify(error='通知不存在'), 404
        return jsonify(item)

    @app.post('/api/notifications/read-all')
    def read_all_notifications():
        platform.mark_all_notifications(scope())
        return jsonify(ok=True)

    # ---------- 第四轮：告警生命周期 ----------
    @app.get('/api/alerts')
    def alerts():
        return jsonify(platform.alerts_payload(scope()))

    @app.post('/api/alerts/<alert_id>/acknowledge')
    def acknowledge_alert(alert_id):
        denied = require_perm('alert:acknowledge')
        if denied is not None:
            return denied
        data = request.get_json(silent=True) or {}
        try:
            item = platform.update_alert(alert_id, status='acknowledged', note=data.get('note'),
                                         owner=data.get('owner'), due=data.get('due'), scope=scope())
        except PermissionError as error:
            return jsonify(error=str(error), code='FORBIDDEN'), 403
        except ValueError as error:
            return jsonify(error=str(error)), 400
        if item is None:
            return jsonify(error='告警不存在'), 404
        platform.record_audit(actor(), 'alert_acknowledge', alert_id, 'success')
        return jsonify(item)

    @app.post('/api/alerts/<alert_id>/status')
    def alert_status(alert_id):
        denied = require_perm('alert:acknowledge')
        if denied is not None:
            return denied
        data = request.get_json(silent=True) or {}
        try:
            item = platform.update_alert(alert_id, status=data.get('status'), scope=scope())
        except PermissionError as error:
            return jsonify(error=str(error), code='FORBIDDEN'), 403
        except ValueError as error:
            return jsonify(error=str(error)), 400
        if item is None:
            return jsonify(error='告警不存在'), 404
        platform.record_audit(actor(), 'alert_status', alert_id, item['status'])
        return jsonify(item)

    @app.post('/api/alerts/<alert_id>/notes')
    def alert_note(alert_id):
        denied = require_perm('alert:acknowledge')
        if denied is not None:
            return denied
        data = request.get_json(silent=True) or {}
        try:
            item = platform.update_alert(alert_id, note=data.get('note'), scope=scope())
        except PermissionError as error:
            return jsonify(error=str(error), code='FORBIDDEN'), 403
        except ValueError as error:
            return jsonify(error=str(error)), 400
        if item is None:
            return jsonify(error='告警不存在'), 404
        platform.record_audit(actor(), 'alert_note', alert_id, 'success')
        return jsonify(item)

    # ---------- 第四轮：场景自动化 ----------
    @app.get('/api/scenes')
    def scenes():
        return jsonify(platform.scenes_payload(scope()))

    @app.post('/api/scenes')
    def create_scene():
        denied = require_perm('rule:write')
        if denied is not None:
            return denied
        limited = enforce_rate_limit('scenes')
        if limited is not None:
            return limited
        account = current_account()
        try:
            scene = platform.add_scene(request.get_json(silent=True), owner_user_id=account['id'])
        except ValueError as error:
            return jsonify(error=str(error)), 400
        except RuntimeError as error:
            return jsonify(error=str(error)), 409
        platform.record_audit(account['name'], 'scene_create', scene['id'], 'success')
        return jsonify(scene)

    @app.patch('/api/scenes/<scene_id>')
    def set_scene(scene_id):
        denied = require_perm('rule:write')
        if denied is not None:
            return denied
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return jsonify(error='场景参数无效'), 400
        try:
            scene = platform.update_scene(scene_id, data, scope=scope())
        except PermissionError as error:
            return jsonify(error=str(error), code='FORBIDDEN'), 403
        if scene is None:
            return jsonify(error='场景不存在'), 404
        platform.record_audit(actor(), 'scene_update', scene_id, 'success')
        return jsonify(scene)

    @app.delete('/api/scenes/<scene_id>')
    def delete_scene(scene_id):
        denied = require_perm('rule:write')
        if denied is not None:
            return denied
        try:
            removed = platform.delete_scene(scene_id, scope=scope())
        except PermissionError as error:
            return jsonify(error=str(error), code='FORBIDDEN'), 403
        if not removed:
            return jsonify(error='场景不存在'), 404
        platform.record_audit(actor(), 'scene_delete', scene_id, 'success')
        return jsonify(ok=True)

    @app.post('/api/scenes/<scene_id>/test')
    def test_scene(scene_id):
        denied = require_perm('rule:read')
        if denied is not None:
            return denied
        try:
            run = platform.simulate_scene(scene_id, scope=scope())
        except PermissionError as error:
            return jsonify(error=str(error), code='FORBIDDEN'), 403
        except ValueError as error:
            return jsonify(error=str(error)), 404
        platform.record_audit(actor(), 'scene_test', scene_id, 'success')
        return jsonify(run)

    @app.get('/api/scenes/conflicts')
    def scene_conflicts():
        denied = require_perm('rule:read')
        if denied is not None:
            return denied
        return jsonify(items=platform.scene_conflicts(scope()))

    # ---------- 第四轮：用户、角色与审计 ----------
    def user_transaction(operation):
        @wraps(operation)
        def locked(*args, **kwargs):
            # Keep the target's permission level stable until a delegated write finishes.
            with platform.lock:
                return operation(*args, **kwargs)
        return locked

    def managed_user(account, user_id):
        target = next((user for user in platform.users if user['id'] == user_id), None)
        if target is None:
            return None, (jsonify(error='用户不存在'), 404)
        if not accounts.can_manage_user(account, target):
            return None, (jsonify(error='无权管理此账户', code='FORBIDDEN'), 403)
        return target, None

    def revoke_user_sessions(user_id):
        with guard:
            for key in [key for key, item in sessions.items() if item.get('userId') == user_id]:
                sessions.pop(key, None)
            for key in [key for key, item in two_factor_pending.items() if item.get('userId') == user_id]:
                two_factor_pending.pop(key, None)

    @app.get('/api/users')
    def users():
        account = current_account()
        if not any(accounts.can(account, permission) for permission in ('user:create', 'user:update', 'user:delete')):
            denied = require_perm('user:read')
            if denied is not None:
                return denied
        payload = platform.users_payload()
        payload['users'] = [dict(accounts.public_account(user), manageable=accounts.can_manage_user(account, user))
                            for user in payload['users']]
        payload['roles'] = [
            dict(id=role, label=label, permissions=sorted(accounts.role_base_permissions(role)),
                 grants=sorted(accounts.SUB_USER_GRANTS) if role == 'sub_user' else [])
            for role, label in accounts.ROLE_LABELS.items()
        ]
        payload['deviceCounts'] = device_counts_by_owner()
        payload['grants'] = [{'id': item, 'label': accounts.PERMISSION_LABELS.get(item, item)}
                             for item in accounts.SUB_USER_GRANTS]
        return jsonify(payload)

    @app.post('/api/users')
    @user_transaction
    def create_user():
        denied = require_perm('user:create')
        if denied is not None:
            return denied
        account = current_account()
        data = request.get_json(silent=True)
        if isinstance(data, dict) and not accounts.is_admin(account):
            if data.get('role') != 'sub_user' or data.get('permissions'):
                return jsonify(error='仅管理员可分配角色与权限', code='FORBIDDEN'), 403
            data = {**data, 'mustChangePassword': True}
        try:
            user = platform.add_user(data)
        except ValueError as error:
            return jsonify(error=str(error)), 400
        except RuntimeError as error:
            return jsonify(error=str(error)), 409
        platform.record_audit(account['name'], 'user_create', user['name'], 'success')
        return jsonify(user)

    @app.patch('/api/users/<user_id>')
    @user_transaction
    def set_user(user_id):
        denied = require_perm('user:update')
        if denied is not None:
            return denied
        account = current_account()
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return jsonify(error='用户参数无效'), 400
        _, denied = managed_user(account, user_id)
        if denied is not None:
            return denied
        if not accounts.is_admin(account) and ('role' in data or 'permissions' in data):
            return jsonify(error='仅管理员可分配角色与权限', code='FORBIDDEN'), 403
        editable = {'name', 'displayName', 'active', 'role', 'permissions', 'password', 'mustChangePassword'}
        data = {key: value for key, value in data.items() if key in editable}
        try:
            user = platform.update_user(user_id, data)
        except RuntimeError as error:
            return jsonify(error=str(error)), 409
        except ValueError as error:
            return jsonify(error=str(error)), 400
        if user is None:
            return jsonify(error='用户不存在'), 404
        if data.keys() & {'role', 'permissions', 'password', 'mustChangePassword', 'active', 'name'}:
            revoke_user_sessions(user_id)
        platform.record_audit(account['name'], 'user_update', user['name'], 'success')
        return jsonify(user)

    @app.delete('/api/users/<user_id>')
    @user_transaction
    def delete_user(user_id):
        denied = require_perm('user:delete')
        if denied is not None:
            return denied
        account = current_account()
        options = request.get_json(silent=True) or {}
        if not isinstance(options, dict):
            return jsonify(error='用户参数无效'), 400
        target, denied = managed_user(account, user_id)
        if denied is not None:
            return denied
        owned = runtime.devices_for_owner(user_id) if hasattr(runtime, 'devices_for_owner') else []
        handling = options.get('deviceHandling', 'unassign')
        if owned and handling not in ('transfer', 'unassign', 'delete'):
            return jsonify(error='请选择该用户设备的处理方式：转移、置为未归属或一并删除。'), 400
        if owned and handling != 'unassign' and not accounts.can(account, 'system:manage'):
            return jsonify(error='转移或删除归属设备需要系统设置权限', code='FORBIDDEN'), 403
        if handling == 'transfer':
            target_owner = options.get('transferTo')
            if not target_owner or not any(u['id'] == target_owner for u in platform.users):
                return jsonify(error='请选择接收设备的用户。'), 400
            for role in owned:
                runtime.assign_owner('devices', role, target_owner)
        elif handling == 'unassign':
            for role in owned:
                runtime.assign_owner('devices', role, '')
        elif handling == 'delete':
            for role in owned:
                try:
                    runtime.delete_device(role, soft=False)
                except (ValueError, RuntimeError):
                    continue
        # 账户删除后，其创建的规则与场景保留但停止执行，避免他人设备被意外接管。
        for rule in runtime.rules:
            if rule.get('ownerUserId') == user_id:
                rule['enabled'] = False
        runtime.save_rules()
        for scene in platform.scenes:
            if scene.get('ownerUserId') == user_id:
                scene['enabled'] = False
        platform.save_scenes()
        if not platform.delete_user(user_id):
            return jsonify(error='用户不存在'), 404
        revoke_user_sessions(user_id)
        platform.record_audit(account['name'], 'user_delete', target['name'],
                              f'success:{handling}')
        return jsonify(ok=True, deviceHandling=handling, devices=len(owned))

    @app.get('/api/audit')
    def audit():
        denied = require_perm('audit:read')
        if denied is not None:
            return denied
        return jsonify(items=list(platform.audit)[::-1], error=None)

    # ---------- 第六轮：多账户、归属与恢复窗口 ----------
    def device_counts_by_owner():
        """按归属统计设备数量，供管理员用户管理列表展示。"""
        counts = {}
        if hasattr(runtime, 'devices_for_owner'):
            for user in platform.users:
                counts[user['id']] = len(runtime.devices_for_owner(user['id']))
            counts['admin'] = 0
            for device in runtime.devices_payload().get('devices', []):
                owner = device.get('ownerUserId') or ''
                counts[owner] = counts.get(owner, 0) + 1
        return counts

    @app.post('/api/users/<user_id>/password')
    @user_transaction
    def reset_user_password(user_id):
        """管理员重置子用户口令：只保存哈希，且强制下次登录修改。"""
        denied = require_perm('user:update')
        if denied is not None:
            return denied
        account = current_account()
        data = request.get_json(silent=True) or {}
        password = data.get('password') if isinstance(data, dict) else None
        if not isinstance(password, str) or len(password) < 8:
            return jsonify(error='新密码至少 8 位'), 400
        target, denied = managed_user(account, user_id)
        if denied is not None:
            return denied
        platform.update_user(user_id, {'password': password, 'mustChangePassword': True})
        # 口令变更后强制该账户重新登录，旧会话立即失效。
        revoke_user_sessions(user_id)
        platform.record_audit(account['name'], 'user_password_reset', target['name'], 'success')
        return jsonify(ok=True)

    @app.post('/api/users/<user_id>/two-factor')
    @user_transaction
    def enable_user_two_factor(user_id):
        """管理员为子用户开通二因素；密钥与恢复码只回给管理员一次。"""
        denied = require_perm('user:update')
        if denied is not None:
            return denied
        account = current_account()
        target, denied = managed_user(account, user_id)
        if denied is not None:
            return denied
        result = platform.enable_two_factor(target)
        platform.record_audit(account['name'], 'user_two_factor_enable', target['name'], 'success')
        return jsonify(secret=result['secret'], recoveryCodes=result['recoveryCodes'],
                       uri=security.provisioning_uri(target['name'], result['secret']))

    @app.delete('/api/users/<user_id>/two-factor')
    @user_transaction
    def disable_user_two_factor(user_id):
        """管理员关闭子用户二因素，用于用户丢失验证器的恢复场景。"""
        denied = require_perm('user:update')
        if denied is not None:
            return denied
        account = current_account()
        target, denied = managed_user(account, user_id)
        if denied is not None:
            return denied
        platform.disable_two_factor(target)
        platform.record_audit(account['name'], 'user_two_factor_disable', target['name'], 'success')
        return jsonify(ok=True)
        return jsonify(ok=True)

    @app.post('/api/me/password')
    def change_own_password():
        """用户修改自己的密码；管理员口令不在此接口维护。"""
        account = current_account()
        if account is None:
            return jsonify(error='请重新登录'), 401
        data = request.get_json(silent=True) or {}
        if not isinstance(data, dict):
            return jsonify(error='密码参数无效'), 400
        current = data.get('currentPassword')
        password = data.get('password')
        if not isinstance(password, str) or len(password) < 8:
            return jsonify(error='新密码至少 8 位'), 400
        if account['role'] == 'admin':
            return jsonify(error='管理员口令由部署配置维护，请联系运维人员。', code='FORBIDDEN'), 403
        user = platform.find_user(account['name'])
        if user is None:
            return jsonify(error='用户不存在'), 404
        if not check_password_hash(user['passwordHash'], current or ''):
            platform.record_audit(account['name'], 'password_change_failed', account['name'], 'denied')
            return jsonify(error='当前密码不正确，请重新输入。'), 400
        platform.update_user(user['id'], {'password': password, 'mustChangePassword': False})
        user['mustChangePassword'] = False
        item = session()
        if item:
            item['mustChangePassword'] = False
            account = accounts.public_account(user)
            item['permissions'] = list(account.get('permissions') or [])
        platform.record_audit(account['name'], 'password_change', account['name'], 'success')
        return jsonify(ok=True)

    @app.get('/api/me/sessions')
    def own_sessions():
        """列出当前账户的登录会话，便于撤销其他设备上的会话。"""
        account = current_account()
        if account is None:
            return jsonify(error='请重新登录'), 401
        current_key = request.cookies.get(COOKIE, '')
        with guard:
            now = time.monotonic()
            wall_time = time.time()
            items = [dict(id=s['id'], name=s['name'], current=(key == current_key),
                          createdAt=s.get('createdAt', 0),
                          expiresAt=int(wall_time + s['expires'] - now))
                     for key, s in sessions.items()
                     if s.get('userId') == account['id'] and s['expires'] > now]
        return jsonify(items=items, error=None)

    @app.post('/api/me/sessions/revoke-others')
    def revoke_other_sessions():
        account = current_account()
        if account is None:
            return jsonify(error='请重新登录'), 401
        current_key = request.cookies.get(COOKIE, '')
        with guard:
            now = time.monotonic()
            others = [key for key, item in sessions.items()
                      if key != current_key and item.get('userId') == account['id']
                      and item['expires'] > now]
            for key in others:
                sessions.pop(key)
        platform.record_audit(account['name'], 'session_revoke_others', account['name'], 'success')
        return jsonify(ok=True, revoked=len(others))

    @app.get('/api/me/two-factor')
    def own_two_factor():
        """查询本账户二因素状态；只回显是否启用，不回显密钥。"""
        account = current_account()
        if account is None:
            return jsonify(error='请重新登录'), 401
        if account['role'] == 'admin':
            state = platform.admin_two_factor()
            return jsonify(enabled=bool(state.get('enabled')), setupPending=bool(state.get('pending')),
                           setupRequired=not state.get('enabled'))
        user = platform.find_user(account['name'])
        if user is None:
            return jsonify(error='用户不存在'), 404
        return jsonify(enabled=bool(user.get('twoFactorEnabled')),
                       setupPending=bool(user.get('twoFactorPendingSecret')), setupRequired=False)

    @app.post('/api/me/two-factor')
    def enable_own_two_factor():
        """自助开通：先返回一次密钥，再验证动态码，避免误开通后无法登录。"""
        account = current_account()
        if account is None:
            return jsonify(error='请重新登录'), 401
        user = None if account['role'] == 'admin' else platform.find_user(account['name'])
        if account['role'] != 'admin' and user is None:
            return jsonify(error='用户不存在'), 404
        data = request.get_json(silent=True) or {}
        code = data.get('code')
        try:
            if code is None:
                result = (platform.prepare_admin_two_factor() if account['role'] == 'admin'
                          else platform.prepare_two_factor(user))
                platform.record_audit(account['name'], 'two_factor_setup_prepare', account['name'], 'success')
                return jsonify(secret=result['secret'], recoveryCodes=result['recoveryCodes'],
                               uri=security.provisioning_uri(account['name'], result['secret']),
                               enabled=False, setupPending=True)
            accepted = (platform.confirm_admin_two_factor(code) if account['role'] == 'admin'
                        else platform.confirm_two_factor(user, code))
        except ValueError as error:
            return jsonify(error=str(error), code='TWO_FACTOR_SETUP_INVALID'), 400
        if not accepted:
            platform.record_audit(account['name'], 'two_factor_setup_denied', account['name'], 'denied')
            return jsonify(error='动态验证码不正确，请核对验证器时间后重试。',
                           code='TWO_FACTOR_INVALID'), 403
        item = session()
        if item:
            item['twoFactorSetupRequired'] = False
        platform.record_audit(account['name'], 'two_factor_enable', account['name'], 'success')
        return jsonify(ok=True, enabled=True, setupRequired=False)

    @app.delete('/api/me/two-factor')
    def disable_own_two_factor():
        """关闭二因素：需要先验证一次动态码，避免会话被劫持后直接降级。"""
        account = current_account()
        if account is None:
            return jsonify(error='请重新登录'), 401
        data = request.get_json(silent=True) or {}
        if data.get('cancel') is True:
            try:
                if account['role'] == 'admin':
                    platform.cancel_admin_two_factor_setup()
                else:
                    user = platform.find_user(account['name'])
                    if user is None:
                        return jsonify(error='用户不存在'), 404
                    platform.cancel_two_factor_setup(user)
            except ValueError as error:
                return jsonify(error=str(error), code='FORBIDDEN'), 403
            platform.record_audit(account['name'], 'two_factor_setup_cancel', account['name'], 'success')
            return jsonify(ok=True, enabled=False, setupPending=False)
        if account['role'] == 'admin':
            platform.record_audit(account['name'], 'two_factor_disable_denied', account['name'], 'denied')
            return jsonify(error='管理员两步验证必须保持开启；如需更换验证器，请由运维按恢复流程处理。',
                           code='ADMIN_TWO_FACTOR_REQUIRED'), 403
        user = platform.find_user(account['name'])
        if user is None:
            return jsonify(error='用户不存在'), 404
        secret = user.get('twoFactorSecret', '')
        if not secret or not security.verify_totp_once(account.get('id', '') or account.get('name', ''),
                                                       secret, data.get('code', '')):
            platform.record_audit(account['name'], 'two_factor_disable_denied', account['name'], 'denied')
            return jsonify(error='请输入正确的动态验证码后再关闭。'), 403
        if account['role'] == 'admin':
            platform.disable_admin_two_factor()
        else:
            platform.disable_two_factor(platform.find_user(account['name']))
        platform.record_audit(account['name'], 'two_factor_disable', account['name'], 'success')
        return jsonify(ok=True)

    @app.post('/api/me/sessions/<session_id>/revoke')
    def revoke_own_session(session_id):
        account = current_account()
        if account is None:
            return jsonify(error='请重新登录'), 401
        current_key = request.cookies.get(COOKIE, '')
        with guard:
            for key, s in list(sessions.items()):
                if s.get('userId') != account['id'] or s['id'] != session_id:
                    continue
                sessions.pop(key, None)
                platform.record_audit(account['name'], 'session_revoke', s['name'], 'success')
                return jsonify(ok=True)
        return jsonify(error='会话不存在或不属于当前账户'), 404

    @app.post('/api/devices/<role>/owner')
    def transfer_device(role):
        """管理员转移设备归属：设备可见性与控制权随之变更。"""
        denied = require_perm('system:manage')
        if denied is not None:
            return denied
        account = current_account()
        # 归属转移会同时移交可见性与控制权，必须由管理员本人执行；
        # system:manage 可被授予子用户，仅凭权限项不足以放行跨租户的写操作。
        if not accounts.is_admin(account):
            platform.record_audit(account['name'], 'permission_denied', 'system:manage', 'denied',
                                  source=request.path)
            return jsonify(error='设备归属转移仅管理员可执行，请联系管理员处理。', code='FORBIDDEN'), 403
        data = request.get_json(silent=True) or {}
        if not isinstance(data, dict):
            return jsonify(error='归属参数无效'), 400
        if role not in runtime.devices and role not in getattr(runtime, 'deleted_devices', {}):
            return jsonify(error='设备不存在'), 404
        target = data.get('ownerUserId')
        if target:
            if not any(u['id'] == target for u in platform.users):
                return jsonify(error='目标用户不存在'), 400
            previous = runtime.owner_of(role)
            runtime.assign_owner('devices', role, target)
            names = {u['id']: u['name'] for u in platform.users}
            platform.record_audit(account['name'], 'device_transfer', role,
                                  f'{previous or "未归属"}->{names.get(target, target)}')
            return jsonify(ok=True, ownerUserId=target, previousOwnerUserId=previous)
        previous = runtime.owner_of(role)
        runtime.assign_owner('devices', role, '')
        platform.record_audit(account['name'], 'device_transfer', role, f'{previous or "未归属"}->未归属')
        return jsonify(ok=True, ownerUserId='', previousOwnerUserId=previous)

    @app.get('/api/devices/deleted')
    def deleted_devices():
        """恢复窗口内的软删除设备，仅管理员可见。"""
        denied = require_perm('system:manage')
        if denied is not None:
            return denied
        getter = getattr(runtime, 'deleted_devices_payload', None)
        return jsonify(getter(scope()) if getter else dict(items=[], error=None))

    @app.post('/api/devices/<role>/restore')
    def restore_device(role):
        denied = require_perm('system:manage')
        if denied is not None:
            return denied
        account = current_account()
        try:
            payload = runtime.restore_device(role)
        except ValueError as error:
            return jsonify(error=str(error)), 404
        except RuntimeError as error:
            return jsonify(error=str(error)), 409
        platform.record_audit(account['name'], 'device_restore', role, 'success')
        return jsonify(payload)

    # ---------- 第四轮：Webhook ----------
    @app.get('/api/webhooks')
    def webhooks():
        denied = require_perm('system:manage')
        if denied is not None:
            return denied
        return jsonify(platform.webhooks_payload())

    @app.post('/api/webhooks')
    def create_webhook():
        denied = require_perm('system:manage')
        if denied is not None:
            return denied
        limited = enforce_rate_limit('webhooks')
        if limited is not None:
            return limited
        try:
            webhook = platform.add_webhook(request.get_json(silent=True))
        except ValueError as error:
            return jsonify(error=str(error)), 400
        platform.record_audit(actor(), 'webhook_create', webhook['id'], 'success')
        return jsonify(webhook)

    @app.patch('/api/webhooks/<webhook_id>')
    def set_webhook(webhook_id):
        denied = require_perm('system:manage')
        if denied is not None:
            return denied
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return jsonify(error='Webhook 参数无效'), 400
        webhook = platform.update_webhook(webhook_id, data)
        if webhook is None:
            return jsonify(error='Webhook 不存在'), 404
        platform.record_audit(actor(), 'webhook_update', webhook_id, 'success')
        return jsonify(webhook)

    @app.delete('/api/webhooks/<webhook_id>')
    def delete_webhook(webhook_id):
        denied = require_perm('system:manage')
        if denied is not None:
            return denied
        if not platform.delete_webhook(webhook_id):
            return jsonify(error='Webhook 不存在'), 404
        platform.record_audit(actor(), 'webhook_delete', webhook_id, 'success')
        return jsonify(ok=True)

    @app.post('/api/webhooks/<webhook_id>/test')
    def test_webhook(webhook_id):
        denied = require_perm('system:manage')
        if denied is not None:
            return denied
        limited = enforce_rate_limit('webhooks')
        if limited is not None:
            return limited
        try:
            delivery = platform.test_webhook(webhook_id)
        except ValueError as error:
            return jsonify(error=str(error)), 404
        return jsonify(delivery)

    # ---------- 第四轮：系统设置 ----------
    @app.get('/api/settings')
    def settings():
        denied = require_perm('system:manage')
        if denied is not None:
            return denied
        return jsonify(settings=platform.settings, error=None)

    @app.post('/api/settings')
    def update_settings():
        denied = require_perm('system:manage')
        if denied is not None:
            return denied
        limited = enforce_rate_limit('settings')
        if limited is not None:
            return limited
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return jsonify(error='设置参数无效'), 400
        if 'wallboardTheme' in data and data['wallboardTheme'] not in THEMES:
            return jsonify(error='大屏默认主题无效，请选择具体主题，不能设为跟随系统。'), 400
        with platform.lock:
            platform.settings.update({k: v for k, v in data.items() if k in platform.settings})
            platform.save_settings()
        platform.record_audit(actor(), 'settings_update', 'system', 'success')
        return jsonify(settings=platform.settings)

    # ---------- 第四轮：异常、健康度与报表 ----------
    @app.get('/api/anomalies')
    def anomalies():
        return jsonify(platform.anomalies_payload(runtime, scope()))

    # v1 compatibility only. Add health features to r7+ and keep inventory reads scoped in the store.
    @app.get('/api/health')
    def health():
        payload = dict(platform.health_payload(runtime, scope()))
        payload['version'] = SERVER_VERSION
        # 第七轮模块状态：不可用的模块只标记原因，不影响监控与设备控制。
        payload['round7'] = {
            'modules': sorted(app.extensions.get('revc_round7_modules', {}).keys()),
            'unavailable': dict(app.extensions.get('revc_round7_errors', {})),
        }
        return jsonify(payload)

    @app.get('/api/reports')
    def reports():
        denied = require_perm('report:export')
        if denied is not None:
            return denied
        return jsonify(platform.reports_payload(scope()))

    @app.post('/api/reports/schedule')
    def add_report_schedule():
        denied = require_perm('report:export')
        if denied is not None:
            return denied
        try:
            schedule = platform.add_report_schedule(request.get_json(silent=True),
                                                    owner_user_id=scope().get('userId', ''))
        except ValueError as error:
            return jsonify(error=str(error)), 400
        platform.record_audit(actor(), 'report_schedule', schedule['id'], 'success')
        return jsonify(schedule)

    @app.post('/api/reports/run')
    def run_report():
        denied = require_perm('report:export')
        if denied is not None:
            return denied
        try:
            run = platform.run_report(request.get_json(silent=True),
                                      owner_user_id=scope().get('userId', ''))
        except ValueError as error:
            return jsonify(error=str(error)), 400
        platform.record_audit(actor(), 'report_run', run['id'], 'success')
        return jsonify(run)

    @app.get('/')
    def index():
        return send_from_directory(DIST, 'index.html')

    @app.get('/sw.js')
    def service_worker():
        response = make_response(send_from_directory(DIST, 'sw.js'))
        response.headers['Cache-Control'] = 'no-store'
        response.headers['Service-Worker-Allowed'] = '/'
        return response

    @app.get('/manifest.webmanifest')
    def manifest():
        data = json.loads((DIST / 'manifest.webmanifest').read_text(encoding='utf-8'))
        theme = request.args.get('theme', 'light')
        color, background = THEME_COLORS.get(theme, THEME_COLORS['light'])
        data.update(theme_color=color, background_color=background)
        data['icons'] = [{**icon, 'src': f"/icon.svg?theme={theme}"} for icon in data.get('icons', [])]
        response = jsonify(data)
        response.headers['Content-Type'] = 'application/manifest+json'
        response.headers['Cache-Control'] = 'no-store'
        return response

    @app.get('/icon.svg')
    def icon():
        theme = request.args.get('theme', 'light')
        color, _ = THEME_COLORS.get(theme, THEME_COLORS['light'])
        source = (DIST / 'icon.svg').read_text(encoding='utf-8').replace('#29674f', color)
        response = make_response(source)
        response.headers['Content-Type'] = 'image/svg+xml'
        response.headers['Cache-Control'] = 'public, max-age=86400'
        return response

    @app.get('/assets/<path:name>')
    def assets(name):
        return send_from_directory(DIST / 'assets', name)

    @app.get('/theme-startup.js')
    def theme_startup():
        response = make_response(send_from_directory(DIST, 'theme-startup.js'))
        response.headers['Cache-Control'] = 'no-store'
        return response

    # 第七轮模块通过扩展读取当前账户，避免各自重复实现会话解析。
    app.extensions['revc_current_account'] = current_account
    app.extensions['revc_scope'] = scope
    register_round7_apis(app, runtime, platform, Path(state_dir) if state_dir else PRIVATE / 'r7')
    # 第八轮模块复用第七轮的视觉与现场作业存储，模块缺失时只影响自身入口。
    register_round8_apis(app, runtime, platform, Path(state_dir) if state_dir else PRIVATE / 'r8')
    register_round9_apis(app, runtime, platform, Path(state_dir) if state_dir else PRIVATE / 'r9')
    register_round10_apis(app, runtime, platform, Path(state_dir) if state_dir else PRIVATE / 'r10')

    return app


if __name__ == '__main__':
    load_console_env()
    if not (DIST / 'index.html').is_file():
        raise SystemExit('Build @revc/monitor-web before starting the console.')
    sensor_file = PRIVATE / 'sensors.json'
    runtime = ConsoleRuntime(read_profiles(), json.loads(sensor_file.read_text(encoding='utf-8-sig')) if sensor_file.exists() else None)
    runtime.load_devices(PRIVATE / 'devices.json')
    runtime.load_rules(PRIVATE / 'rules.json')
    runtime.history_store = SensorHistoryStore.from_env()
    ota = None
    if os.environ.get('OTA_BASE_URL'):
        ota = OtaGateway(
            os.environ['OTA_BASE_URL'],
            os.environ.get('OTA_SERVICE_TOKEN_FILE', ''),
            os.environ.get('OTA_CA_FILE'),
            int(os.environ.get('OTA_TIMEOUT_SECONDS', '30')),
        )
    app = create_app(runtime, local_password(PRIVATE), ota)
    server = make_server(os.environ.get('CONSOLE_BIND', '127.0.0.1'),
                         int(os.environ.get('CONSOLE_PORT', '5173')), app, threaded=True)
    if runtime.history_store is not None:
        runtime.history_store.start()
    runtime.start()
    try:
        server.serve_forever()
    finally:
        runtime.stopping.set()
        server.server_close()
