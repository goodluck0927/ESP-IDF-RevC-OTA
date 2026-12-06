"""第七轮能耗、温室策略、运维、空间与高级分析 API。

由 server.create_app 调用 register_operations_api(app, runtime, platform)。
本模块不自行建立会话：所有请求必须经过应用已有的登录/CSRF 闸门。
"""
from flask import jsonify, request

import accounts
from operations_store import OperationsStore, now_ms
from round7_api import plugin_enabled

PLUGIN_ID = 'operations'


def register_operations_api(app, runtime, platform, directory):
    # 同一个应用上重复注册会覆盖 Flask 端点映射；重复调用时直接复用已注册实例。
    existing = app.extensions.get('revc_operations')
    if existing is not None:
        return existing
    store = OperationsStore(directory)
    store.attach(platform, runtime)
    store.load()
    app.extensions['revc_operations'] = store

    def guard(permission):
        account = accounts.scope_of(current())
        from flask import current_app
        if not plugin_enabled(current_app, PLUGIN_ID):
            return None, (jsonify(error='「运营与维护」功能已被管理员停用。', code='FEATURE_DISABLED'), 403)
        if not accounts.can(current(), permission):
            platform.record_audit(account.get('name', ''), 'permission_denied', permission, 'denied', source=request.path)
            return None, (jsonify(error='无权执行该操作，请联系管理员开通权限。', code='FORBIDDEN'), 403)
        return account, None

    def current():
        from flask import current_app
        getter = current_app.extensions.get('revc_current_account')
        item = getter() if callable(getter) else None
        if not item:
            # create_app 的 before_request 已拒绝匿名 API；这里保留安全兜底。
            return {'id': '', 'name': '', 'role': '', 'permissions': []}
        return item

    def call(permission, task):
        if not current().get('id'):
            return jsonify(error='请重新登录', code='UNAUTHORIZED'), 401
        scope, denied = guard(permission)
        if denied:
            return denied
        try:
            result = task(scope)
            return jsonify(result) if isinstance(result, dict) else result
        except PermissionError as error:
            platform.record_audit(scope.get('name', ''), 'resource_access_denied', request.path, 'denied')
            return jsonify(error=str(error), code='FORBIDDEN'), 403
        except LookupError as error:
            return jsonify(error=str(error), code='NOT_FOUND'), 404
        except (ValueError, TypeError) as error:
            return jsonify(error=str(error), code='BAD_REQUEST'), 400

    def body():
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            raise ValueError('请求参数格式无效')
        return data

    @app.get('/api/r7/energy/profiles')
    def r7_energy_profiles():
        return call('device:read', store.energy_payload)

    @app.post('/api/r7/energy/profiles')
    def r7_create_energy_profile():
        return call('device:update', lambda scope: store.save_energy_profile(scope, body()))

    @app.patch('/api/r7/energy/profiles/<profile_id>')
    def r7_update_energy_profile(profile_id):
        return call('device:update', lambda scope: store.save_energy_profile(scope, body(), profile_id))

    @app.delete('/api/r7/energy/profiles/<profile_id>')
    def r7_delete_energy_profile(profile_id):
        return call('device:update', lambda scope: store.delete_energy_profile(scope, profile_id))

    @app.get('/api/r7/energy/summary')
    def r7_energy_summary():
        return call('device:read', lambda scope: store.energy_summary(scope, request.args.get('start', type=int), request.args.get('end', type=int)))

    @app.get('/api/r7/strategies')
    def r7_strategies():
        return call('rule:read', store.strategies_payload)

    @app.post('/api/r7/strategies')
    def r7_create_strategy():
        return call('rule:write', lambda scope: store.create_strategy(scope, body()))

    @app.patch('/api/r7/strategies/<strategy_id>')
    def r7_update_strategy(strategy_id):
        return call('rule:write', lambda scope: store.update_strategy(scope, strategy_id, body()))

    @app.post('/api/r7/strategies/<strategy_id>/publish')
    def r7_publish_strategy(strategy_id):
        return call('rule:write', lambda scope: store.publish_strategy(scope, strategy_id, body().get('confirmed') is True))

    @app.post('/api/r7/strategies/<strategy_id>/rollback')
    def r7_rollback_strategy(strategy_id):
        return call('rule:write', lambda scope: store.rollback_strategy(scope, strategy_id, body().get('version'), body().get('confirmed') is True))

    @app.post('/api/r7/strategies/<strategy_id>/simulate')
    def r7_simulate_strategy(strategy_id):
        return call('rule:write', lambda scope: store.simulate_strategy(scope, strategy_id))

    @app.get('/api/r7/strategies/<strategy_id>/conflicts')
    def r7_strategy_conflicts(strategy_id):
        return call('rule:write', lambda scope: store.conflicts(scope, strategy_id))

    @app.post('/api/r7/strategies/<strategy_id>/override')
    def r7_strategy_override(strategy_id):
        return call('rule:write', lambda scope: store.override_strategy(scope, strategy_id, body().get('enabled') is True))

    @app.delete('/api/r7/strategies/<strategy_id>')
    def r7_delete_strategy(strategy_id):
        return call('rule:write', lambda scope: store.delete_strategy(scope, strategy_id, body().get('confirmed') is True))

    @app.get('/api/r7/tickets')
    def r7_tickets():
        return call('alert:read', store.tickets_payload)

    @app.post('/api/r7/tickets')
    def r7_create_ticket():
        return call('alert:acknowledge', lambda scope: store.save_ticket(scope, body()))

    @app.patch('/api/r7/tickets/<ticket_id>')
    def r7_update_ticket(ticket_id):
        return call('alert:acknowledge', lambda scope: store.save_ticket(scope, body(), ticket_id))

    @app.delete('/api/r7/tickets/<ticket_id>')
    def r7_close_ticket(ticket_id):
        return call('alert:acknowledge', lambda scope: store.delete_ticket(scope, ticket_id, body().get('confirmed') is True))

    @app.get('/api/r7/calibrations')
    def r7_calibrations():
        return call('device:read', store.calibrations_payload)

    @app.post('/api/r7/calibrations')
    def r7_create_calibration():
        return call('device:update', lambda scope: store.add_calibration(scope, body()))

    @app.get('/api/r7/health')
    def r7_health():
        return call('device:read', store.health_payload)

    @app.get('/api/r7/map')
    def r7_map():
        return call('device:read', store.map_payload)

    @app.post('/api/r7/regions')
    def r7_create_region():
        return call('device:update', lambda scope: store.save_region(scope, body()))

    @app.patch('/api/r7/regions/<region_id>')
    def r7_update_region(region_id):
        return call('device:update', lambda scope: store.save_region(scope, body(), region_id))

    @app.get('/api/r7/dashboards')
    def r7_dashboards():
        return call('device:read', store.dashboards_payload)

    @app.post('/api/r7/dashboards')
    def r7_create_dashboard():
        return call('device:update', lambda scope: store.save_dashboard(scope, body()))

    @app.patch('/api/r7/dashboards/<dashboard_id>')
    def r7_update_dashboard(dashboard_id):
        return call('device:update', lambda scope: store.save_dashboard(scope, body(), dashboard_id))

    @app.get('/api/r7/analysis/advanced')
    def r7_advanced_analysis():
        return call('device:read', store.advanced_analysis)

    @app.get('/api/r7/overview')
    def r7_overview():
        def overview(scope):
            tickets = store.tickets_payload(scope)
            return {'now': now_ms(), 'energy': store.energy_summary(scope), 'tickets': tickets,
                    'health': store.health_payload(scope), 'strategies': store.strategies_payload(scope),
                    'analysis': store.advanced_analysis(scope)}
        return call('device:read', overview)

    return store
