"""Authenticated, bounded MJPEG preview for operator-configured RTSP sources."""
import json
from pathlib import Path
import shutil
import subprocess
from threading import BoundedSemaphore, Lock, Timer
from time import monotonic, time
from urllib.parse import urlsplit

from flask import Response, jsonify


class CameraPreview:
    PROBE_CACHE_SECONDS = 20

    def __init__(self, directory):
        self.sources = Path(directory) / 'preview-sources.json'
        self.slots = BoundedSemaphore(2)
        self.probe_slots = BoundedSemaphore(2)
        self.probe_lock = Lock()
        self.probes_in_progress = set()
        self.probe_cache = {}

    def source(self, camera_id):
        try:
            sources = json.loads(self.sources.read_text(encoding='utf-8'))
            url = sources.get(camera_id) if isinstance(sources, dict) else None
            if not isinstance(url, str) or any(ord(char) < 32 for char in url):
                return None
            parsed = urlsplit(url)
            return url if parsed.scheme == 'rtsp' and parsed.hostname and not parsed.fragment else None
        except (OSError, ValueError):
            return None

    def health(self, camera_id, source):
        with self.probe_lock:
            cached = self.probe_cache.get(camera_id)
            fresh_source = cached and cached[0] == source
            if fresh_source and monotonic() < cached[1]:
                return cached[2]
            previous_frame = cached[2]['lastFrameAt'] if fresh_source else 0
            if camera_id in self.probes_in_progress or not self.probe_slots.acquire(blocking=False):
                return {'status': 'unknown', 'lastFrameAt': previous_frame}
            self.probes_in_progress.add(camera_id)

        try:
            status = self._probe_frame(source)
            sample = {
                'status': status,
                'lastFrameAt': int(time() * 1000) if status == 'online' else previous_frame,
            }
            with self.probe_lock:
                self.probe_cache[camera_id] = (source, monotonic() + self.PROBE_CACHE_SECONDS, sample)
            return sample
        finally:
            with self.probe_lock:
                self.probes_in_progress.remove(camera_id)
                self.probe_slots.release()

    def _probe_frame(self, source):
        ffmpeg = shutil.which('ffmpeg')
        if not ffmpeg:
            return 'unknown'
        try:
            result = subprocess.run(
                [ffmpeg, '-hide_banner', '-nostdin', '-loglevel', 'quiet',
                 '-rtsp_transport', 'tcp', '-timeout', '5000000', '-i', source,
                 '-map', '0:v:0', '-an', '-frames:v', '1', '-vf', 'scale=320:-2',
                 '-threads', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'],
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                timeout=9,
            )
        except subprocess.TimeoutExpired:
            return 'offline'
        except OSError:
            return 'unknown'
        frame = result.stdout
        if result.returncode == 0 and frame.startswith(b'\xff\xd8') and frame.endswith(b'\xff\xd9'):
            return 'online'
        return 'offline'

    def stream(self, source):
        ffmpeg = shutil.which('ffmpeg')
        if not ffmpeg:
            return jsonify(error='取流组件未安装。'), 503
        if not self.slots.acquire(blocking=False):
            return jsonify(error='预览通道正忙，请稍后重试。'), 503
        try:
            process = subprocess.Popen(
                [ffmpeg, '-hide_banner', '-nostdin', '-loglevel', 'quiet',
                 '-rtsp_transport', 'tcp', '-timeout', '5000000', '-i', source,
                 '-map', '0:v:0', '-an', '-vf', 'fps=8', '-threads', '1',
                 '-c:v', 'mjpeg', '-q:v', '6', '-f', 'mpjpeg', '-boundary_tag', 'frame', 'pipe:1'],
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            )
        except OSError:
            self.slots.release()
            return jsonify(error='取流组件暂时不可用。'), 503

        def terminate():
            if process.poll() is None:
                try:
                    process.kill()
                except ProcessLookupError:
                    pass

        first_frame_limit = Timer(10, terminate)
        session_limit = Timer(300, terminate)

        def close():
            first_frame_limit.cancel()
            session_limit.cancel()
            try:
                terminate()
                process.stdout.close()
                process.wait()
            finally:
                self.slots.release()

        first_frame_limit.start()
        try:
            first = process.stdout.read1(65536)
        except OSError:
            close()
            return jsonify(error='摄像头取流失败。'), 502
        first_frame_limit.cancel()
        if not first:
            close()
            return jsonify(error='未收到摄像头画面，请检查摄像头和网络。'), 502
        session_limit.start()

        def frames():
            yield first
            while chunk := process.stdout.read1(65536):
                yield chunk

        response = Response(frames(), content_type='multipart/x-mixed-replace; boundary=frame')
        response.headers['X-Accel-Buffering'] = 'no'
        response.headers['Cache-Control'] = 'no-store'
        response.call_on_close(close)
        return response
