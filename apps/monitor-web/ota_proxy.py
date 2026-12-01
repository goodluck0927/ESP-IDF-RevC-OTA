"""Authenticated adapter from the local console to the OTA authority."""
from http.client import HTTPSConnection, HTTPConnection
from pathlib import Path
from urllib.parse import urlencode, urlsplit
import json
import logging
import mimetypes
import os
import re
import ssl
import uuid


MAX_IMAGE_BYTES = 2 * 1024 * 1024
MAX_MANIFEST_BYTES = 64 * 1024
RELEASE_ID = re.compile(r'^[a-z0-9][a-z0-9._-]{0,126}$')
IDENTITY = re.compile(r'^[a-z0-9][a-z0-9-]{0,47}$')
UUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
LAYOUTS = {'legacy-c3-4m-v1', 'revc-4m-v1'}


class OtaProxyError(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def _require_text(value, name, limit):
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise OtaProxyError(400, 'BAD_REQUEST', f'{name} is invalid')
    return value


def _validate_target(data, require_release=True):
    if not isinstance(data, dict):
        raise OtaProxyError(400, 'BAD_REQUEST', 'manifest must be a JSON object')
    fields = (('release_id', RELEASE_ID), ('board_id', IDENTITY)) if require_release else (('board_id', IDENTITY),)
    for key, pattern in fields:
        value = _require_text(data.get(key), key, 128)
        if not pattern.fullmatch(value) or '..' in value:
            raise OtaProxyError(400, 'BAD_REQUEST', f'{key} is invalid')
    if data.get('chip') != 'esp32c3':
        raise OtaProxyError(400, 'BAD_REQUEST', 'chip is invalid')
    if data.get('partition_layout') not in LAYOUTS:
        raise OtaProxyError(400, 'BAD_REQUEST', 'partition_layout is invalid')
    return data


def build_multipart(manifest_text, image_bytes, boundary=None):
    boundary = boundary or f'----revc-console-{uuid.uuid4().hex}'
    parts = [
        (
            b'--' + boundary.encode('ascii') + b'\r\n'
            b'Content-Disposition: form-data; name="manifest"\r\n\r\n'
            + manifest_text.encode('utf-8') + b'\r\n'
        ),
        (
            b'--' + boundary.encode('ascii') + b'\r\n'
            b'Content-Disposition: form-data; name="file"; filename="app.bin"\r\n'
            b'Content-Type: application/octet-stream\r\n\r\n'
            + image_bytes + b'\r\n'
        ),
        b'--' + boundary.encode('ascii') + b'--\r\n',
    ]
    return boundary, b''.join(parts)


class OtaGateway:
    def __init__(self, base_url, token_file, ca_file=None, timeout=30):
        parsed = urlsplit(base_url)
        if parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.path not in ('', '/') or parsed.query or parsed.fragment:
            raise ValueError('OTA_BASE_URL must be a plain HTTP(S) origin')
        if parsed.scheme == 'http':
            hostname = parsed.hostname.lower()
            if hostname not in ('localhost', '::1') and not hostname.startswith('127.'):
                raise ValueError('plain HTTP OTA is limited to loopback')
        self.base_url = parsed._replace(path='', query='', fragment='').geturl().rstrip('/')
        self.token_file = Path(token_file)
        self.ca_file = Path(ca_file) if ca_file else None
        self.timeout = timeout
        self.ssl_context = None
        if parsed.scheme == 'https':
            self.ssl_context = ssl.create_default_context(cafile=str(self.ca_file) if self.ca_file else None)
            if os.environ.get('OTA_TLS_X509_STRICT', '1') == '0':
                self.ssl_context.verify_flags &= ~ssl.VERIFY_X509_STRICT
                logging.getLogger(__name__).warning(
                    'OTA_TLS_X509_STRICT=0 disables strict X.509 checks for OTA HTTPS')
            else:
                self.ssl_context.verify_flags |= ssl.VERIFY_X509_STRICT

    @property
    def token(self):
        try:
            token = self.token_file.read_text(encoding='utf-8').strip()
        except OSError as error:
            raise OtaProxyError(503, 'OTA_CONFIG_ERROR', 'OTA credential file is unavailable') from error
        if not token or len(token) > 512 or any(character.isspace() for character in token):
            raise OtaProxyError(503, 'OTA_CONFIG_ERROR', 'OTA credential file is invalid')
        return token

    def request(self, method, path, *, query=None, body=None, content_type='application/json'):
        parsed = urlsplit(self.base_url)
        if parsed.scheme == 'https':
            connection = HTTPSConnection(parsed.hostname, parsed.port, timeout=self.timeout, context=self.ssl_context)
        else:
            connection = HTTPConnection(parsed.hostname, parsed.port, timeout=self.timeout)
        headers = {'X-Service-Token': self.token, 'Accept': 'application/json'}
        if body is not None:
            headers['Content-Type'] = content_type
            headers['Content-Length'] = str(len(body))
        full_path = path + ('?' + urlencode(query) if query else '')
        try:
            connection.request(method, full_path, body=body, headers=headers)
            response = connection.getresponse()
            raw = response.read(2 * 1024 * 1024 + 1)
        except (OSError, ssl.SSLError) as error:
            raise OtaProxyError(504, 'OTA_UPSTREAM_UNAVAILABLE', 'OTA service is unavailable') from error
        finally:
            connection.close()
        if len(raw) > 2 * 1024 * 1024:
            raise OtaProxyError(502, 'OTA_UPSTREAM_INVALID', 'OTA service response is too large')
        try:
            payload = json.loads(raw.decode('utf-8'))
        except (UnicodeError, json.JSONDecodeError) as error:
            raise OtaProxyError(502, 'OTA_UPSTREAM_INVALID', 'OTA service returned an invalid response') from error
        if not isinstance(payload, dict):
            raise OtaProxyError(502, 'OTA_UPSTREAM_INVALID', 'OTA service returned an invalid response')
        if response.status >= 400:
            error = payload.get('error') if isinstance(payload.get('error'), dict) else {}
            message = error.get('message') if isinstance(error.get('message'), str) else 'OTA request failed'
            code = error.get('code') if isinstance(error.get('code'), str) else 'OTA_REQUEST_FAILED'
            raise OtaProxyError(response.status, code, message)
        if 'data' not in payload:
            raise OtaProxyError(502, 'OTA_UPSTREAM_INVALID', 'OTA service response is missing data')
        return payload['data']

    def publish(self, manifest_file, image_file):
        manifest_file.seek(0)
        image_file.seek(0)
        manifest_text = manifest_file.read(MAX_MANIFEST_BYTES + 1)
        image_bytes = image_file.read(MAX_IMAGE_BYTES + 1)
        if len(manifest_text) > MAX_MANIFEST_BYTES:
            raise OtaProxyError(413, 'PAYLOAD_TOO_LARGE', 'manifest is too large')
        if not image_bytes or len(image_bytes) > MAX_IMAGE_BYTES:
            raise OtaProxyError(413, 'PAYLOAD_TOO_LARGE', 'app image is missing or too large')
        try:
            manifest = json.loads(manifest_text.decode('utf-8-sig'))
        except (UnicodeError, json.JSONDecodeError) as error:
            raise OtaProxyError(400, 'BAD_REQUEST', 'manifest is not valid JSON') from error
        _validate_target(manifest)
        boundary, body = build_multipart(manifest_text.decode('utf-8-sig'), image_bytes)
        return self.request(
            'POST', '/internal/v1/ota/releases', body=body,
            content_type=f'multipart/form-data; boundary={boundary}',
        )

    def activate(self, release_id, payload):
        if not isinstance(payload, dict) or not isinstance(payload.get('activation_id'), str) or not UUID_RE.fullmatch(payload['activation_id']):
            raise OtaProxyError(400, 'BAD_REQUEST', 'activation_id is invalid')
        if not RELEASE_ID.fullmatch(release_id) or '..' in release_id:
            raise OtaProxyError(400, 'BAD_REQUEST', 'release_id is invalid')
        body = json.dumps(payload, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
        return self.request('POST', f'/internal/v1/ota/releases/{release_id}/activate', body=body)

    def activation(self, activation_id):
        if not isinstance(activation_id, str) or not UUID_RE.fullmatch(activation_id):
            raise OtaProxyError(400, 'BAD_REQUEST', 'activation_id is invalid')
        return self.request('GET', f'/internal/v1/ota/activations/{activation_id}')

    def reports(self, release_id, device_id=None):
        if not RELEASE_ID.fullmatch(release_id) or '..' in release_id:
            raise OtaProxyError(400, 'BAD_REQUEST', 'release_id is invalid')
        if device_id is not None and not IDENTITY.fullmatch(device_id):
            raise OtaProxyError(400, 'BAD_REQUEST', 'device_id is invalid')
        query = {'device_id': device_id} if device_id is not None else None
        return self.request('GET', f'/internal/v1/ota/releases/{release_id}/reports', query=query)

    def active(self, target):
        data = _validate_target(target, require_release=False)
        return self.request('GET', '/internal/v1/ota/active', query={
            'chip': data['chip'],
            'board_id': data['board_id'],
            'partition_layout': data['partition_layout'],
            'artifact_type': 'application',
        })
