"""Ninth-round platform hierarchy API routes."""
from flask import jsonify, request

import accounts


def register_platform9_api(app, runtime, platform, state_dir):
    from platform9 import PlatformHierarchyStore

    store = PlatformHierarchyStore(state_dir, platform, runtime)
    store.load()

    def call(permission, task, manage=False):
        account = app.extensions.get('revc_current_account')()
        if account is None:
            return jsonify(error='请重新登录', code='UNAUTHORIZED'), 401
        if manage and not accounts.is_admin(account):
            return jsonify(error='仅组织管理员可执行该操作', code='FORBIDDEN'), 403
        if permission and not accounts.can(account, permission):
            return jsonify(error='无权执行该操作，请联系管理员开通权限', code='FORBIDDEN'), 403
        scope = accounts.scope_of(account)
        try:
            return jsonify(task(scope, account))
        except PermissionError as error:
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

    @app.get('/api/r9/platform/hierarchy')
    def hierarchy():
        return call('device:read', lambda scope, account: store.hierarchy_payload(scope))

    @app.post('/api/r9/platform/initialize')
    def initialize():
        return call('system:manage', lambda scope, account: store.initialize(scope, body()), manage=True)

    @app.post('/api/r9/platform/sites')
    def create_site():
        return call('system:manage', lambda scope, account: store.save_site(scope, body()), manage=True)

    @app.patch('/api/r9/platform/sites/<site_id>')
    def update_site(site_id):
        return call('system:manage', lambda scope, account: store.save_site(scope, body(), site_id))

    @app.post('/api/r9/platform/areas')
    def create_area():
        return call('system:manage', lambda scope, account: store.save_area(scope, body()))

    @app.patch('/api/r9/platform/areas/<area_id>')
    def update_area(area_id):
        return call('system:manage', lambda scope, account: store.save_area(scope, body(), area_id))

    @app.post('/api/r9/platform/grants')
    def create_grant():
        return call('system:manage', lambda scope, account: store.grant(scope, body()), manage=True)

    @app.delete('/api/r9/platform/grants/<grant_id>')
    def revoke_grant(grant_id):
        data = request.get_json(silent=True) or {}
        return call('system:manage', lambda scope, account: store.revoke_grant(scope, grant_id, data.get('confirmed') is True), manage=True)

    @app.get('/api/r9/platform/grants')
    def list_grants():
        user_id = request.args.get('userId', '')
        return call('device:read', lambda scope, account: store.grants_payload(scope, user_id))

    @app.post('/api/r9/platform/assets')
    def bind_asset():
        return call('device:update', lambda scope, account: store.bind_asset(scope, body()))

    @app.delete('/api/r9/platform/assets/<resource_kind>/<resource_id>')
    def unbind_asset(resource_kind, resource_id):
        return call('device:update', lambda scope, account: store.unbind_asset(
            scope, resource_kind, resource_id, body().get('confirmed') is True))

    @app.post('/api/r9/platform/migrate')
    def migrate():
        return call('system:manage', lambda scope, account: store.migrate_default_hierarchy(scope, body().get('confirmed') is True), manage=True)

    @app.get('/api/r9/platform/overview')
    def overview():
        return call('device:read', lambda scope, account: store.overview(scope))

    @app.get('/api/r9/platform/comparison')
    def comparison():
        raw = request.args.get('metrics')
        metrics = raw.split(',') if raw is not None else None
        return call('report:export', lambda scope, account: store.comparison(scope, metrics))

    app.extensions.setdefault('revc_round9_modules', {})['platform'] = store
    app.extensions.setdefault('revc_round9', {})['platform'] = store
    return store
