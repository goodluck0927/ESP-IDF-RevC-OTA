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

    def admit(self, *, automatic, generation=None):
        with self.lock:
            if self.enabled is None:
                raise ControlModeConflict('控制方式暂不可用，请由管理员保存控制设置', 'CONTROL_MODE_UNAVAILABLE')
            stale_sample = generation is not None and generation != self.generation
            if self.enabled is not automatic or stale_sample:
                raise ControlModeConflict('自动化控制已暂停' if automatic else '自动化控制已开启，请到自动化中心配置设备规则',
                                          'AUTOMATION_PAUSED' if automatic else 'AUTOMATION_CONTROL_ENABLED')
            return CommandPermit(self, self.generation)


class CommandPermit:
    def __init__(self, control, generation):
        self.control = control
        self.generation = generation

    def check(self):
        with self.publishing():
            pass

    @contextmanager
    def publishing(self):
        # Only the handoff to MQTT is serialized with a mode change. Broker and
        # device acknowledgments must never hold this lock.
        with self.control.lock:
            if self.generation != self.control.generation:
                raise ControlModeConflict('控制方式已切换，已停止等待旧指令，请查看设备回报',
                                          'CONTROL_MODE_CHANGED')
            yield
