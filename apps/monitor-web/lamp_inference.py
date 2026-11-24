"""Private RTSP sampling and lamp state for the monitor's authenticated API."""
import http.client
import json
import logging
import math
import os
from pathlib import Path
import re
import select
import ssl
import subprocess
import threading
import time
from urllib.parse import urlsplit

MAX_JPEG = 2 * 1024 * 1024
STALE_SECONDS = 5
STATES = {'bulb_on': 'on', 'bulb_off': 'off', 'bulb_occluded': 'unknown', 'bulb': 'unknown'}
LAMPS = ('lamp1', 'lamp2')


def coordinates(value):
    if (not isinstance(value, list) or len(value) != 4
            or not all(type(v) in (int, float) and math.isfinite(v) and 0 <= v <= 1 for v in value)
            or not (value[0] < value[2] and value[1] < value[3])):
        raise ValueError('invalid normalized rectangle')
    return value


def overlap(a, b):
    return max(0, min(a[2], b[2]) - max(a[0], b[0])) * max(0, min(a[3], b[3]) - max(a[1], b[1]))


def resolves_duplicate(best, other):
    # Different objects, occlusion, and close class scores all remain ambiguous.
    if ({best['label'], other['label']} != {'bulb_on', 'bulb_off'}
            or best['confidence'] < 0.5 or best['confidence'] - other['confidence'] < 0.15):
        return False
    a, b = best['bbox'], other['bbox']
    intersection = overlap(a, b)
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - intersection
    return intersection >= 0.85 * union


class LampTracker:
    def __init__(self, regions):
        self.regions = regions
        if not isinstance(regions, dict):
            raise ValueError('lamp regions must be an object')
        if regions and (set(regions) != set(LAMPS) or overlap(*(coordinates(regions[k]) for k in LAMPS))):
            raise ValueError('each lamp requires a separate region')
        self.reset()

    def reset(self):
        self.candidates = {}
        self.confirmed = {}

    def update(self, detections):
        rows, changed = [], []
        for key in LAMPS:
            region = self.regions.get(key)
            matches = [item for item in detections if region and item['label'] in STATES
                       and region[0] <= (item['bbox'][0] + item['bbox'][2]) / 2 <= region[2]
                       and region[1] <= (item['bbox'][1] + item['bbox'][3]) / 2 <= region[3]
                       and overlap(item['bbox'], region) >= (item['bbox'][2] - item['bbox'][0]) * (item['bbox'][3] - item['bbox'][1]) / 2]
            best = max(matches, key=lambda item: item['confidence'], default=None)
            labels = {STATES[item['label']] for item in matches if not resolves_duplicate(best, item)}
            observed = next(iter(labels)) if len(labels) == 1 else 'unknown'
            previous, count = self.candidates.get(key, ('unknown', 0))
            count = min(count + 1, 3) if observed == previous else 1
            self.candidates[key] = (observed, count)
            state = observed if count >= 3 else 'unknown'
            row = {'id': key, 'state': state, 'confidence': best['confidence'] if state != 'unknown' else None}
            if state == 'unknown' and region:
                if not matches:
                    row['reason'] = 'outside_region' if detections else 'no_detection'
                elif len(labels) > 1:
                    row['reason'] = 'conflicting_detections'
                elif observed != 'unknown':
                    row['reason'] = 'stabilizing'
                elif any(item['label'] == 'bulb_occluded' for item in matches):
                    row['reason'] = 'occluded'
                else:
                    row['reason'] = 'state_unclassified'
            rows.append(row)
            if state in ('on', 'off'):
                before = self.confirmed.get(key)
                if before is not None and before != state:
                    changed.append((row, best['bbox']))
                self.confirmed[key] = state
        return rows, changed


def jpeg_frames(source):
    command = ['ffmpeg', '-nostdin', '-loglevel', 'quiet', '-rtsp_transport', 'tcp',
               '-timeout', '5000000', '-i', source, '-map', '0:v:0', '-an', '-vf', 'fps=2',
               '-threads', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1']
    with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as child:
        buffer = bytearray()
        try:
            while select.select([child.stdout], [], [], 7)[0]:
                chunk = os.read(child.stdout.fileno(), 65536)
                if not chunk:
                    break
                buffer.extend(chunk)
                while True:
                    start = buffer.find(b'\xff\xd8')
                    if start < 0:
                        del buffer[:-1]
                        break
                    if start:
                        del buffer[:start]
                    end = buffer.find(b'\xff\xd9', 2)
                    if end < 0:
                        if len(buffer) > MAX_JPEG:
                            raise OSError('oversized frame')
                        break
                    end += 2
                    if end > MAX_JPEG:
                        raise OSError('oversized frame')
                    jpeg = bytes(buffer[:end])
                    del buffer[:end]
                    yield jpeg
        finally:
            if child.poll() is None:
                child.kill()


class LampInference:
    def __init__(self, directory, preview, store):
        self.directory = Path(directory)
        config = json.loads((self.directory / 'lamp-inference.json').read_text(encoding='utf-8'))
        self.camera_id = config['cameraId']
        self.input_size = config.get('inputSize')
        if 'inputSize' in config and (type(self.input_size) is not int or self.input_size not in (640, 1280)):
            raise ValueError('invalid inference input size')
        self.frame_size = config.get('frameSize')
        if 'frameSize' in config and (not isinstance(self.frame_size, list) or len(self.frame_size) != 2
                                     or any(type(v) is not int or not 1 <= v <= 8192 for v in self.frame_size)):
            raise ValueError('invalid calibration frame size')
        self.sha256 = config['sha256']
        if not re.fullmatch(r'[a-f0-9]{64}', self.sha256):
            raise ValueError('invalid checkpoint digest')
        endpoint = urlsplit(config['endpoint'])
        if (endpoint.scheme != 'https' or endpoint.path != '/predict' or not endpoint.hostname
                or endpoint.username or endpoint.password or endpoint.query or endpoint.fragment):
            raise ValueError('invalid private inference endpoint')
        self.address = (endpoint.hostname, endpoint.port or 443)
        self.tls = ssl.create_default_context(cafile=str(self.directory / 'lamp-inference-tls/ca.pem'))
        self.tls.load_cert_chain(self.directory / 'lamp-inference-tls/client.pem',
                                 self.directory / 'lamp-inference-tls/client.key')
        self.preview, self.store = preview, store
        self.tracker = LampTracker(config.get('regions') or {})
        self.lock = threading.Lock()
        self.latest, self.updated = {}, 0.0
        self.model_version = 'yolo11n-' + self.sha256[:12]
        self._publish('connecting')

    def _publish(self, status, **fields):
        with self.lock:
            self.latest = {'cameraId': self.camera_id, 'status': status, 'modelVersion': self.model_version,
                           'calibrated': bool(self.tracker.regions),
                           'lamps': [{'id': key, 'state': 'unknown', 'confidence': None} for key in LAMPS], **fields}
            self.updated = time.monotonic()

    def snapshot(self):
        with self.lock:
            status = self.latest
            if time.monotonic() - self.updated > STALE_SECONDS and status['status'] in ('live', 'uncalibrated'):
                return {**status, 'status': 'stale', 'lamps': [
                    {'id': key, 'state': 'unknown', 'confidence': None} for key in LAMPS]}
            return status.copy()

    def _predict(self, jpeg):
        conn = http.client.HTTPSConnection(*self.address, timeout=3, context=self.tls)
        try:
            conn.request('POST', '/predict', body=jpeg, headers={'Content-Type': 'image/jpeg'})
            response = conn.getresponse()
            if response.status != 200:
                raise OSError('detector unavailable')
            body = json.loads(response.read(65537))
        finally:
            conn.close()
        if not isinstance(body, dict) or body.get('sha256') != self.sha256:
            raise ValueError('unexpected model version')
        if self.input_size is not None and body.get('inputSize') != self.input_size:
            raise ValueError('unexpected inference input size')
        width, height = body['width'], body['height']
        if any(type(v) is not int or not 1 <= v <= 8192 for v in (width, height)):
            raise ValueError('invalid frame dimensions')
        detections = []
        for item in body['detections'][:100]:
            label, confidence = item['label'], item['confidence']
            if label in STATES and type(confidence) in (int, float) and 0.25 <= confidence <= 1:
                # Only the pinned detector supplies emitting evidence for a located LED bulb.
                if label == 'bulb_off' and item.get('emitting') is True:
                    label = 'bulb_on'
                detections.append({'label': label, 'confidence': confidence, 'bbox': coordinates(item['bbox'])})
        return width, height, detections

    def _get_model(self, camera):
        owner = camera.get('ownerUserId')
        with self.store.lock:
            model = next((m for m in self.store.data['models'] if m.get('externalCheckpoint') == self.sha256 and m.get('ownerUserId') == owner), None)
            if model:
                if self.input_size is not None and model.get('inputSize') != self.input_size:
                    model['inputSize'] = self.input_size
                    self.store.save('models')
                return model['id']
            model = self.store.add_model({'userId': owner, 'name': 'vision-engine'}, {
                'name': 'YOLO11n 灯泡检测', 'version': self.model_version,
                'classes': ['bulb_on', 'bulb_off', 'bulb_occluded', 'person', 'dog', 'cat',
                            'bulb', 'household_lamp', 'flame', 'object'],
                'inputSize': self.input_size or 640, 'device': 'gpu', 'confidenceThreshold': 0.25, 'intervalMs': 500,
            })
            raw = self.store.find_model_raw(model['id'])
            raw['externalCheckpoint'] = raw['checksum'] = self.sha256
            self.store.save('models')
            return model['id']

    def run(self):
        while True:
            self.tracker.reset()
            camera = self.store.find_camera_raw(self.camera_id)
            source = self.preview.source(self.camera_id) if camera and camera.get('enabled', True) else None
            if not source:
                self._publish('disabled' if camera and not camera.get('enabled', True) else 'no_source')
                time.sleep(3)
                continue
            try:
                self._run_stream(source)
            except (ValueError, TypeError, LookupError, OSError, http.client.HTTPException) as error:
                logging.getLogger(__name__).warning('Lamp pipeline retry: %s', type(error).__name__)
                self._publish('camera_unavailable')
            time.sleep(2)

    def _run_stream(self, source):
        model_id = None
        from contextlib import closing
        with closing(jpeg_frames(source)) as frames:
            for jpeg in frames:
                camera = self.store.find_camera_raw(self.camera_id)
                if not camera or not camera.get('enabled', True) or source != self.preview.source(self.camera_id):
                    self._publish('connecting')
                    break
                captured = time.monotonic()
                frame_at = time.time_ns() // 1_000_000
                try:
                    width, height, detections = self._predict(jpeg)
                except (ValueError, TypeError, KeyError, OSError, http.client.HTTPException):
                    if model_id is not None:
                        self.store.set_model_runtime_status(model_id, 'failed', '远端推理暂时不可用')
                    self._publish('inference_unavailable', frameAt=frame_at)
                    break
                if time.monotonic() - captured > 2:
                    self._publish('stale')
                    break
                if model_id is None:
                    model_id = self._get_model(camera)
                model = self.store.find_model_raw(model_id)
                if model is None or model.get('rolloutState') != 'active':
                    self.tracker.reset()
                    self._publish('disabled')
                    break
                if model.get('runtimeStatus') != 'ready':
                    self.store.set_model_runtime_status(model_id, 'ready')
                if self.frame_size is not None and [width, height] != self.frame_size:
                    self.tracker.reset()
                    self._publish('calibration_mismatch', frameAt=frame_at, calibrated=False)
                    continue
                rows, changes = self.tracker.update(detections)
                for row, box in changes:
                    x1, y1, x2, y2 = box
                    self.store.add_inference_event(self.camera_id, model_id, {
                        'category': 'led', 'ledState': row['state'], 'confidence': row['confidence'],
                        'bbox': {'x': x1 * width, 'y': y1 * height, 'w': (x2 - x1) * width, 'h': (y2 - y1) * height},
                        'regionId': row['id'], 'startedAt': frame_at, 'endedAt': frame_at,
                        'status': 'changed', 'ruleId': 'lamp-yolo', 'notes': '灯泡 1' if row['id'] == 'lamp1' else '灯泡 2',
                    }, verified_frame=True)
                self._publish('live' if self.tracker.regions else 'uncalibrated',
                              frameAt=frame_at, lamps=rows, detections=len(detections))
            else:
                self._publish('camera_unavailable')
