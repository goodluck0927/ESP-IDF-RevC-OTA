"""Ninth-round optional module assembler."""
import logging
from pathlib import Path

LOGGER = logging.getLogger(__name__)


def register_round9_apis(app, runtime, platform, state_dir=None):
    directory = Path(state_dir) if state_dir else Path(app.config.get('REVC_STATE_DIR') or '.')
    modules = {}
    try:
        from platform9_api import register_platform9_api
        modules['platform'] = register_platform9_api(app, runtime, platform, directory / 'platform9')
    except Exception as error:
        LOGGER.error('第九轮平台层级模块注册失败：%s', error)
        app.extensions.setdefault('revc_round9_errors', {})['platform'] = str(error)
    app.extensions['revc_round9'] = modules
    return modules
