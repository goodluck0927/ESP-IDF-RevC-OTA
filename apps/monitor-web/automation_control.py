"""Persistent, console-wide authority for relay commands."""
from contextlib import contextmanager
import json
from pathlib import Path
from threading import Lock


class ControlModeConflict(RuntimeError):
    def __init__(self, message, code):
        super().__init__(message)
        self.code = code


class AutomationControl:
    def __init__(self, directory, default=False):
        self.path = Path(directory) / 'automation-control.json'
        self.lock = Lock()
        self.in_flight = 0
        self.generation = 0
        try:
            value = json.loads(self.path.read_text(encoding='utf-8'))
        except FileNotFoundError:
            self.enabled = None
            try:
                self.set(default)
            except OSError:
                pass  # Pause both sources if the initial mode cannot be saved.
            return
        except (OSError, ValueError):
            value = None
        # An unreadable setting pauses both sources until a manager saves a mode.
        self.enabled = value if type(value) is bool else None

    def get(self):
        with self.lock:
            return self.enabled

    def set(self, enabled):
        if type(enabled) is not bool:
            raise ValueError('请选择有效的自动化控制状态')
        with self.lock:
            if self.in_flight and self.enabled is not enabled:
                raise ControlModeConflict('请等设备指令处理完毕后再切换控制方式', 'CONTROL_MODE_BUSY')
            if self.enabled is enabled and self.path.is_file():
                return
            self.path.parent.mkdir(parents=True, exist_ok=True)
            temporary = self.path.with_suffix('.json.tmp')
            temporary.write_text(json.dumps(enabled) + '\n', encoding='utf-8')
            temporary.replace(self.path)
            if self.enabled is not enabled:
                self.generation += 1
            self.enabled = enabled

    def automatic_generation(self):
        with self.lock:
            return self.generation if self.enabled is True else None

    @contextmanager
    def admit(self, *, automatic, generation=None):
        with self.lock:
            if self.enabled is None:
                raise ControlModeConflict('控制方式暂不可用，请由管理员保存控制设置', 'CONTROL_MODE_UNAVAILABLE')
            stale_sample = generation is not None and generation != self.generation
            if self.enabled is not automatic or stale_sample:
                raise ControlModeConflict('自动化控制已暂停' if automatic else '自动化控制已开启，请到自动化中心配置设备规则',
                                          'AUTOMATION_PAUSED' if automatic else 'AUTOMATION_CONTROL_ENABLED')
            self.in_flight += 1
        try:
            yield
        finally:
            with self.lock:
                self.in_flight -= 1
