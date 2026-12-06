"""Optional local two-factor authentication, backup encryption and recovery codes.

The implementation uses only Python's standard library. TOTP secrets and
recovery-code hashes are never returned by account APIs or written to audit.
"""

import base64
import hashlib
import hmac
import json
import os
import secrets
import struct
import time
from pathlib import Path
from uuid import uuid4


def new_totp_secret():
    return base64.b32encode(secrets.token_bytes(20)).decode('ascii').rstrip('=')


def totp(secret, at=None):
    padded = str(secret).upper() + '=' * (-len(str(secret)) % 8)
    key = base64.b32decode(padded, casefold=True)
    counter = int((time.time() if at is None else at) // 30)
    digest = hmac.new(key, struct.pack('>Q', counter), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    value = struct.unpack('>I', digest[offset:offset + 4])[0] & 0x7FFFFFFF
    return f'{value % 1_000_000:06d}'


def verify_totp(secret, code, at=None):
    if not secret or not isinstance(code, str) or not code.isdigit() or len(code) != 6:
        return False
    timestamp = time.time() if at is None else at
    return any(hmac.compare_digest(totp(secret, timestamp + drift * 30), code) for drift in (-1, 0, 1))


def totp_step(secret, code, at=None):
    """返回验证码命中的时间步（drift -1/0/1 已折算），未命中返回 None。"""
    if not secret or not isinstance(code, str) or not code.isdigit() or len(code) != 6:
        return None
    timestamp = time.time() if at is None else at
    counter = int(timestamp // 30)
    for drift in (-1, 0, 1):
        if hmac.compare_digest(totp(secret, timestamp + drift * 30), code):
            return counter + drift
    return None


# 每个“账户+密钥”只保留最近一次接受的时间步：同一验证码在有效窗口内只能用一次。
# 以已登记的密钥为键的一部分：轮换密钥后旧密钥的时间步不约束新密钥。
_totp_used_steps = {}


def verify_totp_once(key, secret, code, at=None):
    """带重放保护的 TOTP 校验：同一账户同一密钥下旧时间步的验证码一律拒绝。"""
    step = totp_step(secret, code, at)
    if step is None:
        return False
    state_key = (str(key), str(secret))
    highest = _totp_used_steps.get(state_key)
    if highest is not None and step <= highest:
        return False
    _totp_used_steps[state_key] = step
    return True


def reset_totp_replay(key, secret):
    """清除指定账户与密钥的重放状态；仅供测试或显式重置场景调用，业务流程不应使用。"""
    _totp_used_steps.pop((str(key), str(secret)), None)


def provisioning_uri(username, secret):
    from urllib.parse import quote
    return f'otpauth://totp/{quote("智云物联空间")}:{quote(username)}?secret={secret}&issuer={quote("智云物联空间")}&algorithm=SHA1&digits=6&period=30'


def new_recovery_codes():
    return ['-'.join(secrets.token_hex(2).upper() for _ in range(3)) for _ in range(8)]


def hash_recovery(code):
    return hashlib.sha256(str(code).replace('-', '').strip().upper().encode('ascii')).hexdigest()


def consume_recovery(user, code):
    if not isinstance(code, str):
        return False
    digest = hash_recovery(code)
    hashes = user.get('recoveryCodeHashes') or []
    if digest not in hashes:
        return False
    user['recoveryCodeHashes'] = [value for value in hashes if value != digest]
    return True


def two_factor_enabled(user, role):
    return bool(user.get('twoFactorEnabled'))


def encrypt_backup(payload, password):
    """Authenticated local backup; password is used only for this operation."""
    if not isinstance(password, str) or len(password) < 12:
        raise ValueError('备份口令至少 12 位')
    salt = os.urandom(16)
    nonce = os.urandom(16)
    key = hashlib.pbkdf2_hmac('sha256', password.encode('utf8'), salt, 200_000)
    stream = bytearray()
    counter = 0
    while len(stream) < len(payload):
        stream.extend(hmac.new(key, nonce + struct.pack('>I', counter), hashlib.sha256).digest())
        counter += 1
    ciphertext = bytes(a ^ b for a, b in zip(payload, stream))
    tag = hmac.new(key, b'revc-backup-v1' + nonce + ciphertext, hashlib.sha256).digest()
    return base64.b64encode(json.dumps({'version': 1, 'salt': base64.b64encode(salt).decode(),
                                       'nonce': base64.b64encode(nonce).decode(),
                                       'ciphertext': base64.b64encode(ciphertext).decode(),
                                       'tag': base64.b64encode(tag).decode()}).encode('ascii'))


def decrypt_backup(data, password):
    try:
        document = json.loads(base64.b64decode(data))
        salt = base64.b64decode(document['salt'])
        nonce = base64.b64decode(document['nonce'])
        ciphertext = base64.b64decode(document['ciphertext'])
        expected = base64.b64decode(document['tag'])
        key = hashlib.pbkdf2_hmac('sha256', password.encode('utf8'), salt, 200_000)
        tag = hmac.new(key, b'revc-backup-v1' + nonce + ciphertext, hashlib.sha256).digest()
        if not hmac.compare_digest(tag, expected):
            raise ValueError('备份口令错误或文件已损坏')
        stream = bytearray()
        counter = 0
        while len(stream) < len(ciphertext):
            stream.extend(hmac.new(key, nonce + struct.pack('>I', counter), hashlib.sha256).digest())
            counter += 1
        return bytes(a ^ b for a, b in zip(ciphertext, stream))
    except (KeyError, ValueError, TypeError, json.JSONDecodeError) as error:
        raise ValueError('备份文件无效或口令错误') from error
