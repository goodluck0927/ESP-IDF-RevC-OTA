"""第十一轮：按账户隔离的界面偏好，不保存凭据或浏览器标识。"""
import json
from pathlib import Path
from threading import RLock

THEMES = ('light', 'dark', 'contrast', 'outdoor', 'wallboard', 'compact', 'vision')
THEME_COLORS = {
    'light': ('#29674f', '#f5f6f4'),
    'dark': ('#69b995', '#151c1b'),
    'contrast': ('#004f2d', '#ffffff'),
    'outdoor': ('#005b38', '#ffffff'),
    'wallboard': ('#78d7ab', '#101917'),
    'compact': ('#285e49', '#f2f5f3'),
    'vision': ('#74cfa5', '#111817'),
}
DEFAULT = {'theme': 'system', 'wallboardIntervalSeconds': 30}


def validate(patch):
    if not isinstance(patch, dict):
        raise ValueError('主题偏好必须是对象')
    unknown = set(patch) - {'theme', 'wallboardIntervalSeconds', 'request_id'}
    if unknown:
        raise ValueError('主题偏好包含不支持的字段')
    if 'theme' in patch and patch['theme'] not in (*THEMES, 'system'):
        raise ValueError('主题无效，请选择系统提供的主题')
    if 'wallboardIntervalSeconds' in patch:
        interval = patch['wallboardIntervalSeconds']
        if isinstance(interval, bool) or not isinstance(interval, int) or not 10 <= interval <= 300:
            raise ValueError('大屏轮播间隔必须是 10 至 300 秒的整数')
    return {key: patch[key] for key in ('theme', 'wallboardIntervalSeconds') if key in patch}


class ThemePreferences:
    def __init__(self, directory):
        self.path = Path(directory) / 'theme-preferences.json'
        self.lock = RLock()

    def get(self, user_id):
        with self.lock:
            try:
                data = json.loads(self.path.read_text(encoding='utf-8'))
            except (OSError, ValueError):
                data = {}
            saved = data.get(user_id) if isinstance(data, dict) else None
            try:
                return {**DEFAULT, **validate(saved or {})}
            except ValueError:
                return dict(DEFAULT)

    def put(self, user_id, patch):
        changes = validate(patch)
        if not isinstance(user_id, str) or not user_id:
            raise ValueError('无法确定偏好所属账户')
        with self.lock:
            try:
                data = json.loads(self.path.read_text(encoding='utf-8'))
                if not isinstance(data, dict):
                    data = {}
            except (OSError, ValueError):
                data = {}
            value = {**self.get(user_id), **changes}
            data[user_id] = value
            self.path.parent.mkdir(parents=True, exist_ok=True)
            temporary = self.path.with_suffix('.json.tmp')
            temporary.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
            temporary.replace(self.path)
            return value
