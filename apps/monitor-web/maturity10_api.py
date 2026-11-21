"""第十轮恢复编排的 Flask 接口；会话与 CSRF 继续由应用统一闸门负责。"""
from flask import jsonify, request
from pathlib import Path

import accounts
from maturity10 import MaturityRecoveryStore, RecoveryOperationError, RecoveryUnavailable


def register_maturity10_recovery_api(app, runtime, platform, state_dir):
    """Attach only R10 recovery routes, reusing a prior mainline registration."""
    existing = app.extensions.get('revc_round10', {}).get('recovery')
    if existing is not None:
        return existing
    governance = app.extensions.get('revc_governance')
    if governance is None:
        raise RuntimeError('R10 恢复模块需要已注册的 R7 governance')
    if not getattr(governance, 'backup_dir', None):
        raise RuntimeError('R7 governance 缺少备份目录，R10 恢复模块未注册')
    directory = Path(state_dir) / 'recovery'
    store = MaturityRecoveryStore(directory, governance, app)
    app.extensions.setdefault('revc_round10', {})['recovery'] = store

    def current_account():
        getter = app.extensions.get('revc_current_account')
        return getter() if callable(getter) else None

    def call(permission, operation, manage=False):
        account = current_account()
        if not account:
            return jsonify(error='请重新登录', code='UNAUTHORIZED'), 401
        if manage and not accounts.is_admin(account):
            return jsonify(error='仅管理员可执行恢复操作', code='FORBIDDEN'), 403
        if not accounts.can(account, permission):
            return jsonify(error='缺少 system:manage 权限', code='FORBIDDEN'), 403
        scope = accounts.scope_of(account)
        try:
            return jsonify(operation(scope, account))
        except RecoveryUnavailable as error:
            return jsonify(error=str(error), code='RECOVERY_HELPER_UNAVAILABLE',
                           status='unresolved', ok=False), 503
        except PermissionError as error:
            return jsonify(error=str(error), code='FORBIDDEN'), 403
        except LookupError as error:
            return jsonify(error=str(error), code='NOT_FOUND'), 404
        except (ValueError, TypeError) as error:
            return jsonify(error=str(error), code='BAD_REQUEST'), 400
        except RecoveryOperationError as error:
            return jsonify(error=str(error), code='RECOVERY_UNRESOLVED',
                           status='unresolved', ok=False), 503

    def body():
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            raise ValueError('请求参数必须是 JSON 对象')
        return data

    @app.get('/api/r10/recovery/overview')
    def recovery_overview():
        return call('system:manage', lambda scope, account: store.overview())

    @app.post('/api/r10/recovery/backups/verify')
    def verify_recovery_backup():
        return call('system:manage', lambda scope, account: store.verify_backup(
            scope, body().get('file'), body().get('password')), manage=True)

    @app.post('/api/r10/recovery/drills')
    def run_recovery_drill():
        def operation(scope, account):
            data = body()
            return store.run_drill(scope, data.get('file'), data.get('password'),
                                   data.get('confirmed'), data.get('scope', 'full'))
        return call('system:manage', operation, manage=True)

    @app.post('/api/r10/recovery/actions')
    def run_recovery_action():
        def operation(scope, account):
            data = body()
            return store.recover_action(scope, data.get('kind'), data.get('cameraId'),
                                        data.get('confirmed'), data.get('reason'))
        return call('system:manage', operation, manage=True)

    return store
