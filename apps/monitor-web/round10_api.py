"""Optional tenth-round maturity module assembler."""
from pathlib import Path
import logging
import os

LOGGER = logging.getLogger(__name__)


def register_round10_apis(app, runtime, platform, state_dir=None):
    directory = Path(state_dir) if state_dir else Path(app.config.get('REVC_STATE_DIR') or '.')
    modules = {}
    app.extensions['revc_round10'] = modules
    factories = [
        ('observability', 'observability10_api', 'register_observability10_api'),
        ('recovery', 'maturity10_api', 'register_maturity10_recovery_api'),
        ('ai', 'ai_ops10_api', 'register_ai_ops10_api'),
    ]
    for name, module_name, factory_name in factories:
        try:
            module = __import__(module_name)
            factory = getattr(module, factory_name)
            if name == 'observability':
                modules[name] = factory(app, runtime, platform, directory / name,
                                        os.environ.get('REVC_CONSOLE_VERSION', 'dev'))
            else:
                modules[name] = factory(app, runtime, platform, directory / name)
        except Exception as error:
            LOGGER.error('第十轮模块 %s 注册失败：%s', name, error)
            app.extensions.setdefault('revc_round10_errors', {})[name] = str(error)
    app.extensions['revc_round10'] = modules
    return modules
