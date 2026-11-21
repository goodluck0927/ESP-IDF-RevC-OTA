"""第七轮模块装配。

把能耗/温室策略/运维工单、现场作业与视觉智能三个模块挂到同一个 Flask 应用上。
每个模块独立注册，某个模块加载失败只影响它自己的功能入口，
实时监控与设备控制仍然可用；失败原因写入日志，便于线上定位。
"""
import logging
from pathlib import Path

LOGGER = logging.getLogger(__name__)


def _register(name, factory, app, *args):
    """注册一个可选模块；失败时记录原因而不是中断整个控制台启动。"""
    try:
        result = factory(app, *args)
    except Exception as error:  # pragma: no cover - 取决于模块是否可用
        LOGGER.error('第七轮模块 %s 注册失败：%s', name, error)
        app.extensions.setdefault('revc_round7_errors', {})[name] = str(error)
        return None
    app.extensions.setdefault('revc_round7_modules', {})[name] = result
    return result


def plugin_enabled(app, plugin_id):
    """查询插件开关；治理模块尚未注册时默认放行。"""
    checker = app.extensions.get('revc_plugin_enabled')
    if checker is None:
        return True
    try:
        return bool(checker(plugin_id))
    except Exception:  # pragma: no cover - 开关异常不应阻断监控
        return True


def register_round7_apis(app, runtime, platform, state_dir=None):
    """注册全部第七轮模块，返回 {模块名: 实例或 None}。"""
    directory = Path(state_dir) if state_dir else Path(app.config.get('REVC_STATE_DIR') or '.')
    modules = {}

    from governance import register_governance_api
    governance = _register('governance', register_governance_api, app,
                           runtime, platform, directory / 'governance', directory)

    from operations_api import register_operations_api
    modules['operations'] = _register('operations', register_operations_api, app,
                                     runtime, platform, directory / 'operations')

    try:
        from field_ops import register_field_ops_api
    except ImportError as error:
        # 模块尚未提供或本机缺少可选依赖：降级为功能不可用，不影响监控与控制。
        LOGGER.info('现场作业模块不可用：%s', error)
        app.extensions.setdefault('revc_round7_errors', {})['field_ops'] = str(error)
    else:
        modules['field_ops'] = _register('field_ops', register_field_ops_api, app,
                                         runtime, platform, directory / 'field-ops')

    try:
        from vision import register_vision_api
    except ImportError as error:
        LOGGER.info('视觉智能模块不可用：%s', error)
        app.extensions.setdefault('revc_round7_errors', {})['vision'] = str(error)
    else:
        modules['vision'] = _register('vision', register_vision_api, app,
                                      runtime, platform, directory / 'vision')

    # 把模块可用性同步到治理插件表：不可用的插件在界面上直接说明原因。
    if governance is not None:
        errors = app.extensions.get('revc_round7_errors', {})
        governance.unavailable = {
            'vision': errors.get('vision', ''),
            'fieldOps': errors.get('field_ops', ''),
            'operations': errors.get('operations', ''),
        }

    app.extensions['revc_round7'] = modules
    return modules
