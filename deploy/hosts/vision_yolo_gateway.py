"""Serve the pinned camera detector to the monitor backend over mutual TLS."""
import argparse
import hashlib
import json
import ssl
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

MAX_JPEG = 2 * 1024 * 1024


class Gateway(HTTPServer):
    allow_reuse_address = True

    def get_request(self):
        sock, address = super().get_request()
        sock.settimeout(4)
        try:
            if address[0] != self.peer:
                raise OSError('unexpected peer')
            return self.tls.wrap_socket(sock, server_side=True), address
        except OSError:
            sock.close()
            raise


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def reply(self, status, data):
        body = json.dumps(data, allow_nan=False).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path != '/predict':
            return self.reply(404, {'error': 'not_found'})
        lengths = self.headers.get_all('Content-Length', [])
        if (len(lengths) != 1 or not lengths[0].isascii() or not lengths[0].isdigit()
                or len(lengths[0]) > 7 or self.headers.get('Transfer-Encoding')
                or self.headers.get_content_type() != 'image/jpeg'):
            return self.reply(400, {'error': 'invalid_image_request'})
        length = int(lengths[0])
        if not 4 <= length <= MAX_JPEG:
            return self.reply(413, {'error': 'invalid_image_size'})
        try:
            frame = self.rfile.read(length)
            if len(frame) != length or not frame.startswith(b'\xff\xd8') or not frame.endswith(b'\xff\xd9'):
                return self.reply(400, {'error': 'invalid_jpeg'})
            status, result = self.server.predict(frame)
        except Exception as error:
            print('Request failed:', type(error).__name__, flush=True)
            status, result = 503, {'error': 'inference_failed'}
        self.reply(status, result)


def has_emitting_core(image, box):
    """Check for a saturated light core inside a detected downward-facing bulb."""
    height, width = image.shape[:2]
    left, top, right, bottom = (round(edge * scale) for edge, scale in zip(box, (width, height, width, height)))
    span = right - left
    if span < 12 or bottom - top < 20 or left < span // 2 or right + span // 2 > width:
        return False
    middle = (top + bottom) // 2
    margin = span // 10
    mask = (image[middle:bottom, left - span // 2:right + span // 2].min(axis=2) >= 248)
    flank = span // 2
    return bool(mask[:, flank + margin:flank + span - margin].mean() >= 0.60
                and mask[:, :flank].mean() <= 0.10 and mask[:, -flank:].mean() <= 0.10
                and (image[top:top + (bottom - top) // 3, left:right].min(axis=2) >= 248).mean() <= 0.20)


def main():
    parser = argparse.ArgumentParser()
    for option in ('bind', 'peer', 'cert', 'key', 'ca', 'weights', 'sha256'):
        parser.add_argument('--' + option, required=True)
    parser.add_argument('--port', type=int, default=8765)
    parser.add_argument('--imgsz', type=int, choices=(640, 1280), default=640)
    parser.add_argument('--verify-emission', action='store_true', help='Verify localized glowing cores for calibrated LED bulbs')
    args = parser.parse_args()
    with Path(args.weights).open('rb') as checkpoint:
        if hashlib.file_digest(checkpoint, 'sha256').hexdigest() != args.sha256:
            raise SystemExit('Checkpoint SHA-256 mismatch')
    import cv2
    import numpy as np
    import torch
    from ultralytics import YOLO

    if not torch.cuda.is_available():
        raise SystemExit('CUDA is unavailable')
    model = YOLO(args.weights)
    expected = ['bulb_on', 'bulb_off', 'bulb_occluded', 'person', 'dog', 'cat',
                'bulb', 'household_lamp', 'flame', 'object']
    if model.task != 'detect' or list(model.names.values()) != expected:
        raise SystemExit('Unexpected checkpoint task or classes')
    settings = dict(device=0, imgsz=args.imgsz, conf=0.25, max_det=100, verbose=False, save=False)
    model.predict(np.zeros((576, 704, 3), dtype=np.uint8), **settings)

    def predict(jpeg):
        image = cv2.imdecode(np.frombuffer(jpeg, dtype=np.uint8), cv2.IMREAD_COLOR)
        if image is None or image.shape[0] * image.shape[1] > 4_000_000:
            return 400, {'error': 'invalid_image'}
        result = model.predict(image, **settings)[0]
        height, width = result.orig_shape
        detections = []
        for coords, confidence, class_id in zip(result.boxes.xyxyn.tolist(),
                                                result.boxes.conf.tolist(), result.boxes.cls.tolist()):
            x1, y1, x2, y2 = (min(1.0, max(0.0, value)) for value in coords)
            label = result.names[int(class_id)]
            box = [x1, y1, x2, y2]
            detection = {'label': label, 'confidence': confidence, 'bbox': box}
            if args.verify_emission and label in ('bulb_on', 'bulb_off') and has_emitting_core(image, box):
                detection['emitting'] = True
            detections.append(detection)
        return 200, {'sha256': args.sha256, 'width': width, 'height': height,
                     'inputSize': args.imgsz, 'inferenceMs': round(result.speed['inference'], 1), 'detections': detections}

    with Gateway((args.bind, args.port), Handler) as server:
        server.peer = args.peer
        server.predict = predict
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.minimum_version = ssl.TLSVersion.TLSv1_2
        tls.load_cert_chain(args.cert, args.key)
        tls.load_verify_locations(cafile=args.ca)
        tls.verify_mode = ssl.CERT_REQUIRED
        server.tls = tls
        print('Pinned YOLO detector ready on CUDA', flush=True)
        server.serve_forever()


if __name__ == '__main__':
    main()
