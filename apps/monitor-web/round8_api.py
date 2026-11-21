"""第八轮模块装配。

把「视觉链路强化 / 推理工程化 / 事件可信度」「现场作业闭环」两组模块挂到
同一个 Flask 应用上。每个模块独立注册，某个模块加载失败只影响它自己的
功能入口，实时监控、设备控制与继电器控制仍然可用；失败原因写入日志，
便于线上定位。
"""
import logging
from pathlib import Path

LOGGER = logging.getLogger(__name__)


def _register(name, factory, app, *args):
    """注册一个可选模块；失败时记录原因而不是中断整个控制台启动。"""
    try:
        result = factory(app, *args)
    except Exception as error:  # pragma: no cover - 取决于模块是否可用
        LOGGER.error('第八轮模块 %s 注册失败：%s', name, error)
        app.extensions.setdefault('revc_round8_errors', {})[name] = str(error)
        return None
    app.extensions.setdefault('revc_round8_modules', {})[name] = result
    return result


def register_round8_apis(app, runtime, platform, state_dir=None):
    """注册全部第八轮模块，返回 {模块名: 实例或 None}。"""
    directory = Path(state_dir) if state_dir else Path(app.config.get('REVC_STATE_DIR') or '.')
    modules = {}

    try:
        from vision_api_r8 import register_vision_api_r8
    except ImportError as error:
        LOGGER.info('第八轮视觉智能增强模块不可用：%s', error)
        app.extensions.setdefault('revc_round8_errors', {})['vision'] = str(error)
    else:
        modules['vision'] = _register('vision', register_vision_api_r8, app,
                                      runtime, platform, directory / 'vision')

    try:
        from field_ops_r8 import register_field_ops_api_r8
    except ImportError as error:
        LOGGER.info('第八轮现场作业闭环模块不可用：%s', error)
        app.extensions.setdefault('revc_round8_errors', {})['fieldOps'] = str(error)
    else:
        modules['field_ops'] = _register('field_ops', register_field_ops_api_r8, app,
                                         runtime, platform, directory / 'field-ops')

    app.extensions['revc_round8'] = modules
    return modules
