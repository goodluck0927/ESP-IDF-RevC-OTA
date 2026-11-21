"""Register tenth-round observability APIs without affecting core monitoring."""
from flask import jsonify, request
import accounts
from observability10 import ObservabilityStore


def register_observability10_api(app, runtime, platform, state_dir, version=''):
    store = ObservabilityStore(state_dir, runtime, platform, app)
    app.config['REVC_VERSION'] = version

    @app.before_request
    def observe_start():
        if request.path.startswith('/api/'):
            request.environ['revc.observe.started'] = __import__('time').monotonic()

    @app.after_request
    def observe_finish(response):
        started = request.environ.get('revc.observe.started')
        if started is not None:
            store.record_request(request.path, request.method, response.status_code,
                                 (__import__('time').monotonic() - started) * 1000)
        return response

    def call(task):
        account = app.extensions.get('revc_current_account')()
        if not account:
            return jsonify(error='请重新登录', code='UNAUTHORIZED'), 401
        if not accounts.is_admin(account):
            return jsonify(error='仅组织管理员可查看全局运营指标', code='FORBIDDEN'), 403
        if not accounts.can(account, 'system:manage'):
            return jsonify(error='无权查看运营指标', code='FORBIDDEN'), 403
        try:
            return jsonify(task())
        except (ValueError, TypeError) as error:
            return jsonify(error=str(error), code='BAD_REQUEST'), 400

    @app.get('/api/r10/observability/overview')
    def r10_observability_overview():
        return call(store.overview)

    @app.get('/api/r10/observability/health')
    def r10_observability_health():
        return call(store.health)

    @app.get('/api/r10/observability/security')
    def r10_observability_security():
        return call(store.security_checks)

    @app.get('/api/r10/observability/lifecycle')
    def r10_observability_lifecycle():
        return call(store.lifecycle_policy)

    return store
