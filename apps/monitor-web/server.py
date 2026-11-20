"""Serve the built monitor and its authenticated API on local loopback."""
from collections import deque
from pathlib import Path
from secrets import compare_digest, token_urlsafe
from threading import Lock
import json
import os
import re
import time

from flask import Flask, jsonify, make_response, request, send_from_directory
from werkzeug.security import check_password_hash, generate_password_hash
from werkzeug.serving import make_server
from runtime import ConsoleRuntime, PROJECT, read_profiles
from ota_proxy import OtaGateway, OtaProxyError

DIST = Path(__file__).resolve().parent / 'dist'
PRIVATE = PROJECT / '.dev' / 'monitor-web'
COOKIE = 'revc_console'
TTL = 8 * 3600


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


def request_origin():
    scheme = request.headers.get('X-Forwarded-Proto', request.scheme)
    if scheme not in ('http', 'https'):
        scheme = request.scheme
    return f'{scheme}://{request.host}'


def create_app(runtime, password, ota=None):
    app = Flask(__name__, static_folder=None)
    trusted_hosts = [host.strip() for host in os.environ.get('CONSOLE_HOSTS', '127.0.0.1,localhost').split(',') if host.strip()]
    app.config.update(MAX_CONTENT_LENGTH=5 * 1024 * 1024, TRUSTED_HOSTS=trusted_hosts)
    password_hash = generate_password_hash(password)
    sessions = {}
    failures = deque(maxlen=8)
    guard = Lock()

    def session():
        key = request.cookies.get(COOKIE, '')
        with guard:
            item = sessions.get(key)
            if item and item['expires'] > time.monotonic():
                return item
            sessions.pop(key, None)
        return None

    @app.before_request
    def require_user():
        unsafe = request.method in ('POST', 'PUT', 'PATCH', 'DELETE')
        upload = request.path == '/api/ota/releases' and request.method == 'POST'
        if unsafe:
            if request.headers.get('Origin') != request_origin() or (not request.is_json and not upload):
                return jsonify(error='请求来源无效'), 403
        if request.path.startswith('/api/') and request.path not in ('/api/login', '/api/session'):
            item = session()
            if not item:
                return jsonify(error='请重新登录'), 401
            if unsafe and not compare_digest(item['csrf'].encode('ascii'), request.headers.get('X-Console-CSRF', '').encode('utf8')):
                return jsonify(error='页面凭证已失效，请刷新'), 403

    @app.after_request
    def headers(response):
        response.headers['Cache-Control'] = 'no-store' if not request.path.startswith('/assets/') else 'public, max-age=31536000, immutable'
        response.headers['X-Content-Type-Options'] = 'nosniff'
        response.headers['Referrer-Policy'] = 'no-referrer'
        response.headers['Content-Security-Policy'] = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'"
        return response

    def public_session(item):
        return dict(user='admin', csrf=item['csrf']) if item else dict(user=None)

    @app.get('/api/session')
    def info():
        return jsonify(public_session(session()))

    @app.post('/api/login')
    def login():
        data = request.get_json(silent=True)
        if not isinstance(data, dict) or not all(isinstance(data.get(k), str) and 0 < len(data[k]) <= 256 for k in ('username','password')):
            return jsonify(error='请填写用户名和密码'), 400
        with guard:
            now = time.monotonic()
            while failures and failures[0] <= now-60:
                failures.popleft()
            if len(failures) >= 8:
                return jsonify(error='尝试次数过多，请稍后再试'), 429
            if not check_password_hash(password_hash, data['password']) or data['username'] != 'admin':
                failures.append(now)
                return jsonify(error='用户名或密码不正确'), 401
            failures.clear()
            sessions.pop(request.cookies.get(COOKIE), None)
            for key in [k for k,s in sessions.items() if s['expires'] <= now]:
                sessions.pop(key)
            if len(sessions) >= 64:
                sessions.pop(next(iter(sessions)))
            key = token_urlsafe(32)
            item = dict(expires=now+TTL, csrf=token_urlsafe(24))
            sessions[key] = item
        response = make_response(jsonify(public_session(item)))
        response.set_cookie(COOKIE, key, max_age=TTL, httponly=True, samesite='Strict', path='/')
        return response

    @app.post('/api/logout')
    def logout():
        with guard:
            sessions.pop(request.cookies.get(COOKIE), None)
        response = make_response(jsonify(ok=True))
        response.delete_cookie(COOKIE, path='/', httponly=True, samesite='Strict')
        return response

    @app.get('/api/dashboard')
    def dashboard():
        return jsonify(runtime.snapshot())

    @app.get('/api/rules')
    def list_rules():
        return jsonify(runtime.rules_payload())

    @app.post('/api/rules')
    def create_rule():
        data = request.get_json(silent=True)
        try:
            runtime.add_rule(data)
            return jsonify(runtime.rules_payload())
        except ValueError as error:
            return jsonify(error=str(error)), 400
        except RuntimeError as error:
            return jsonify(error=str(error)), 409

    @app.patch('/api/rules/<rule_id>')
    def set_rule(rule_id):
        data = request.get_json(silent=True)
        if not isinstance(data, dict) or type(data.get('enabled')) is not bool:
            return jsonify(error='启用状态无效'), 400
        try:
            runtime.update_rule(rule_id, data['enabled'])
        except ValueError as error:
            return jsonify(error=str(error)), 404
        return jsonify(runtime.rules_payload())

    @app.delete('/api/rules/<rule_id>')
    def delete_rule(rule_id):
        try:
            runtime.delete_rule(rule_id)
        except ValueError as error:
            return jsonify(error=str(error)), 404
        return jsonify(runtime.rules_payload())

    @app.post('/api/devices/<role>/command')
    def command(role):
        data = request.get_json(silent=True)
        if not isinstance(data, dict) or data.get('action') not in ('on','off') or role not in ('lamp1','lamp2','fan'):
            return jsonify(error='请选择设备与开关操作'), 400
        try:
            return jsonify(runtime.command(role, data['action']))
        except TimeoutError as error:
            return jsonify(error=str(error)), 504
        except RuntimeError as error:
            return jsonify(error=str(error)), 409
        except (ValueError, OSError, KeyError):
            return jsonify(error='设备档案不可用，请检查本机配置'), 409

    def ota_error(error):
        return jsonify(error=error.message, code=error.code), error.status

    @app.post('/api/ota/releases')
    def publish_ota():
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
        if ota is None:
            return jsonify(error='OTA backend is not configured', code='OTA_NOT_CONFIGURED'), 503
        try:
            return jsonify(ota.activate(release_id, request.get_json(silent=True)))
        except OtaProxyError as error:
            return ota_error(error)

    @app.get('/api/ota/activations/<activation_id>')
    def activation_ota(activation_id):
        if ota is None:
            return jsonify(error='OTA backend is not configured', code='OTA_NOT_CONFIGURED'), 503
        try:
            return jsonify(ota.activation(activation_id))
        except OtaProxyError as error:
            return ota_error(error)

    @app.get('/api/ota/releases/<release_id>/reports')
    def reports_ota(release_id):
        if ota is None:
            return jsonify(error='OTA backend is not configured', code='OTA_NOT_CONFIGURED'), 503
        try:
            return jsonify(ota.reports(release_id))
        except OtaProxyError as error:
            return ota_error(error)

    @app.get('/api/ota/active')
    def active_ota():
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

    @app.get('/')
    def index():
        return send_from_directory(DIST, 'index.html')

    @app.get('/assets/<path:name>')
    def assets(name):
        return send_from_directory(DIST / 'assets', name)

    return app


if __name__ == '__main__':
    load_console_env()
    if not (DIST / 'index.html').is_file():
        raise SystemExit('Build @revc/monitor-web before starting the console.')
    sensor_file = PRIVATE / 'sensors.json'
    runtime = ConsoleRuntime(read_profiles(), json.loads(sensor_file.read_text(encoding='utf-8-sig')) if sensor_file.exists() else None)
    runtime.load_rules(PRIVATE / 'rules.json')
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
    runtime.start()
    try:
        server.serve_forever()
    finally:
        runtime.stopping.set()
        server.server_close()
