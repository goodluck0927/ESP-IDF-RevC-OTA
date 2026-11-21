"""第七轮：现场作业（扫码定位、现场照片、巡检任务）。

本模块只依赖标准库，便于在局域网本机服务上直接运行，不引入任何二进制依赖。
数据落在本机状态目录：

    field-qr.json           二维码档案（设备、摄像头、区域、巡检点）
    field-photos.json       现场照片与备注元数据
    field-plans.json        巡检计划
    field-inspections.json  巡检任务与巡检项
    field-scans.json        扫码记录（含离线补传）
    field-signing.key       二维码签名密钥（仅本机保存，不出现在任何接口返回里）
    photos/                 照片与缩略图文件

服务端接入契约（由 server.py 注册路由，权限沿用 accounts 中的既有权限项）：

    GET    /api/field-ops/qr                     列出二维码 -> list_qr(scope)
    POST   /api/field-ops/qr                     创建二维码 -> create_qr(payload, scope)
    DELETE /api/field-ops/qr/<id>                删除二维码 -> delete_qr(id, scope)
    GET    /api/field-ops/qr/<id>.svg            二维码图形 -> qr_svg_for(id, scope)
    GET    /api/field-ops/scans                  扫码记录 -> list_scans(scope)
    POST   /api/field-ops/scan                   扫码解析并记录 -> resolve_scan(..., scope)
    POST   /api/field-ops/scans/batch            离线扫码补传 -> sync_scans(scope, items)
    GET    /api/field-ops/photos                 现场照片列表 -> list_photos(scope, filters)
    POST   /api/field-ops/photos                 上传现场照片 -> add_photo(payload, scope)
    DELETE /api/field-ops/photos/<id>            软删除照片 -> delete_photo(id, scope)
    GET    /api/field-ops/photos/<id>/file       读取原图 -> photo_bytes(id, scope)
    GET    /api/field-ops/photos/<id>/thumb      读取缩略图 -> photo_bytes(id, scope, thumb=True)
    GET    /api/field-ops/inspection/plans       巡检计划 -> list_plans(scope)
    POST   /api/field-ops/inspection/plans       新建巡检计划 -> create_plan(payload, scope)
    DELETE /api/field-ops/inspection/plans/<id>  删除巡检计划 -> delete_plan(id, scope)
    GET    /api/field-ops/inspection/tasks       巡检任务 -> list_tasks(scope, filters)
    POST   /api/field-ops/inspection/tasks       生成巡检任务 -> create_task(payload, scope)
    GET    /api/field-ops/inspection/tasks/<id>  任务详情 -> get_task(id, scope)
    POST   /api/field-ops/inspection/tasks/<id>/state   状态流转 -> update_task_state(id, action, scope)
    POST   /api/field-ops/inspection/tasks/<id>/items/<item> 更新巡检项 -> update_item(...)
    GET    /api/field-ops/inspection/tasks/<id>/export.csv  导出 -> export_csv(id, scope)
    GET    /api/field-ops/inspection/tasks/<id>/export.pdf  导出 -> export_pdf(id, scope)

所有读取与写入都以 accounts.scope_of 产生的范围描述过滤：
管理员可见全部，子用户只能访问自己名下或明确授权的资源。
路由层建议使用 accounts 既有权限项：现场作业写操作与扫码使用 field:manage，
巡检报表导出使用 report:export，读取使用 device:read。
越权访问统一抛 PermissionError（映射为 403 与「无权访问」文案），
输入可纠正的问题抛 ValueError（映射为 400）。

二维码内容与离线补传均带 HMAC-SHA256 签名：签名密钥只保存在本机，
不通过任何接口返回；子用户不能通过二维码或 clientId 推断他人资源。
扫码 payload 形如 field-ops://<kind>/<target>?q=<qrId>&s=<签名>。
"""

from pathlib import Path
from uuid import uuid4
import base64
import binascii
import csv
import hashlib
import hmac
import html
import io
import json
import os
import threading
import time
from urllib.parse import urlsplit, parse_qs, unquote

import accounts

# ---------------------------------------------------------------- 常量 ----

QR_TARGET_KINDS = ('device', 'camera', 'region', 'inspection_point')
QR_LABEL_LIMIT = 64

PHOTO_RELATED_TYPES = ('device', 'alert', 'visual_event', 'work_order',
                        'inspection_task', 'inspection_item')
PHOTO_CONTENT_TYPES = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
}
PHOTO_MAX_BYTES = 8 * 1024 * 1024
PHOTO_TAGS_LIMIT = 12

INSPECTION_ITEM_KINDS = ('device_status', 'sensor_reading', 'led_switch',
                         'fire_safety', 'photo', 'note', 'qr_signin')
INSPECTION_ITEM_STATUSES = ('pending', 'ok', 'abnormal', 'missing_photo',
                             'out_of_range', 'skipped')
INSPECTION_TASK_STATUSES = ('pending', 'in_progress', 'paused', 'done',
                             'overdue', 'cancelled')
INSPECTION_TASK_ACTIONS = ('start', 'pause', 'resume', 'complete', 'cancel')
INSPECTION_MAX_ITEMS = 64


def now_ms():
    """毫秒时间戳，与既有模块保持同一口径。"""
    return int(time.time() * 1000)


class NotFound(LookupError):
    """资源不存在；接口层映射为 404，与越权（403）区分开。"""


def _clean_text(value, limit):
    """裁剪文本并去掉首尾空白；非字符串一律按空处理。"""
    if not isinstance(value, str):
        return ''
    return value.strip()[:limit]


def _as_list(value, limit):
    """把输入规整成字符串列表，去重并限量。"""
    if not isinstance(value, (list, tuple, set)):
        return []
    result = []
    for item in value:
        text = _clean_text(item, 120)
        if text and text not in result:
            result.append(text)
        if len(result) >= limit:
            break
    return result


def _new_id():
    """资源主键：12 位随机十六进制，与既有模块的 id 口径一致。"""
    return uuid4().hex[:12]


def _optional_text(value, limit):
    """可空文本：传 None 表示不修改，传字符串表示要裁剪后的值。"""
    if value is None:
        return None
    return _clean_text(value, limit)


def _deepcopy(value):
    """返回给调用方的数据统一拷贝，避免外部改动直接落到内存态。"""
    return json.loads(json.dumps(value, ensure_ascii=False))


def _public(record):
    """对外视图：删除文件名等本机内部字段。"""
    item = {key: value for key, value in record.items()
            if key not in ('fileName', 'thumbName', 'signature')}
    return _deepcopy(item)


def _xml_attr(value):
    """转义 XML 属性内容：设备标签是用户输入，直接拼进 aria-label 会破坏 SVG。"""
    return html.escape(str(value or ''), quote=True)


def _photo_signature(kind, data):
    """按魔数校验真实文件格式，防止只靠 Content-Type 声明伪造。"""
    if kind == 'image/jpeg':
        return data.startswith(b'\xff\xd8\xff')
    if kind == 'image/png':
        return data.startswith(b'\x89PNG\r\n\x1a\n')
    if kind == 'image/webp':
        return data[:4] == b'RIFF' and data[8:12] == b'WEBP'
    return False


# ------------------------------------------------------- QR 编码实现 ----
#
# 二维码图形必须能被现场手机直接扫出，因此这里内置一个最小可用的
# QR 编码器（字节模式、纠错等级 M、版本 1~10），不引入任何外部依赖。

_GF_EXP = [0] * 512
_GF_LOG = [0] * 256


def _init_gf_tables():
    value = 1
    for index in range(255):
        _GF_EXP[index] = value
        _GF_LOG[value] = index
        value <<= 1
        if value & 0x100:
            value ^= 0x11D
    for index in range(255, 512):
        _GF_EXP[index] = _GF_EXP[index - 255]


_init_gf_tables()


def _gf_mul(left, right):
    if left == 0 or right == 0:
        return 0
    return _GF_EXP[_GF_LOG[left] + _GF_LOG[right]]


def _poly_multiply(left, right):
    result = [0] * (len(left) + len(right) - 1)
    for index, coefficient in enumerate(left):
        if coefficient == 0:
            continue
        for position, value in enumerate(right):
            result[index + position] ^= _gf_mul(coefficient, value)
    return result


def _rs_generator(degree):
    generator = [1]
    for index in range(degree):
        generator = _poly_multiply(generator, [1, _GF_EXP[index]])
    return generator


def _rs_ecc(data, ec_count):
    """按生成多项式做多项式除法，得到纠错码字。"""
    generator = _rs_generator(ec_count)
    remainder = [0] * ec_count
    for byte in data:
        factor = byte ^ remainder[0]
        remainder = remainder[1:] + [0]
        for index in range(ec_count):
            remainder[index] ^= _gf_mul(generator[index + 1], factor)
    return remainder


# 版本号 -> (总码字数, 纠错等级 M 的纠错码字/块, 块结构)
_QR_BLOCKS = {
    1: (26, 10, [(1, 16)]),
    2: (44, 16, [(1, 28)]),
    3: (70, 26, [(1, 44)]),
    4: (100, 18, [(2, 32)]),
    5: (134, 24, [(2, 43)]),
    6: (172, 16, [(4, 27)]),
    7: (196, 18, [(4, 31)]),
    8: (242, 22, [(2, 38), (2, 39)]),
    9: (292, 22, [(3, 36), (2, 37)]),
    10: (346, 26, [(4, 43), (1, 44)]),
}

_QR_ALIGNMENT = {
    1: [],
    2: [6, 18],
    3: [6, 22],
    4: [6, 26],
    5: [6, 30],
    6: [6, 34],
    7: [6, 22, 38],
    8: [6, 24, 42],
    9: [6, 26, 46],
    10: [6, 28, 50],
}

_QR_EC_LEVEL_M = 0  # 格式信息里的纠错等级位
_QR_MASK_FUNCTIONS = (
    lambda row, col: (row + col) % 2 == 0,
    lambda row, col: row % 2 == 0,
    lambda row, col: col % 3 == 0,
    lambda row, col: (row + col) % 3 == 0,
    lambda row, col: (row // 2 + col // 3) % 2 == 0,
    lambda row, col: (row * col) % 2 + (row * col) % 3 == 0,
    lambda row, col: ((row * col) % 2 + (row * col) % 3) % 2 == 0,
    lambda row, col: ((row + col) % 2 + (row * col) % 3) % 2 == 0,
)


def _qr_data_capacity(version):
    _, _, groups = _QR_BLOCKS[version]
    return sum(count * size for count, size in groups)


def _qr_encode_data(text, version):
    """把文本编码成数据码字（字节模式）。"""
    payload = text.encode('utf-8')
    bits = []
    bits.extend([0, 1, 0, 0])  # 字节模式
    count_bits = 8 if version <= 9 else 16
    for index in range(count_bits - 1, -1, -1):
        bits.append((len(payload) >> index) & 1)
    for byte in payload:
        for index in range(7, -1, -1):
            bits.append((byte >> index) & 1)
    capacity = _qr_data_capacity(version) * 8
    if len(bits) > capacity:
        raise ValueError('二维码内容超出该版本容量')
    bits.extend([0] * min(4, capacity - len(bits)))
    while len(bits) % 8:
        bits.append(0)
    codewords = []
    for index in range(0, len(bits), 8):
        value = 0
        for bit in bits[index:index + 8]:
            value = (value << 1) | bit
        codewords.append(value)
    pad = [0xEC, 0x11]
    position = 0
    while len(codewords) < _qr_data_capacity(version):
        codewords.append(pad[position % 2])
        position += 1
    return codewords


def _qr_interleave(codewords, version):
    """按版本与纠错等级切块，并按标准顺序交织数据码字与纠错码字。"""
    _, ec_per_block, groups = _QR_BLOCKS[version]
    blocks = []
    index = 0
    for count, size in groups:
        for _ in range(count):
            blocks.append(codewords[index:index + size])
            index += size
    ecc_blocks = [_rs_ecc(block, ec_per_block) for block in blocks]
    result = []
    longest = max(len(block) for block in blocks)
    for position in range(longest):
        for block in blocks:
            if position < len(block):
                result.append(block[position])
    longest_ecc = max(len(block) for block in ecc_blocks)
    for position in range(longest_ecc):
        for block in ecc_blocks:
            if position < len(block):
                result.append(block[position])
    return result


def _qr_new_matrix(version):
    size = 17 + 4 * version
    return [[False] * size for _ in range(size)]


def _qr_place_function_patterns(matrix, version):
    size = len(matrix)

    def place_finder(row, col):
        for r in range(-1, 8):
            for c in range(-1, 8):
                target_row = row + r
                target_col = col + c
                if not (0 <= target_row < size and 0 <= target_col < size):
                    continue
                inside = 0 <= r <= 6 and 0 <= c <= 6
                if not inside:
                    matrix[target_row][target_col] = False
                else:
                    edge = r in (0, 6) or c in (0, 6)
                    core = 2 <= r <= 4 and 2 <= c <= 4
                    matrix[target_row][target_col] = edge or core

    place_finder(0, 0)
    place_finder(0, size - 7)
    place_finder(size - 7, 0)

    for index in range(8, size - 8):
        matrix[6][index] = index % 2 == 0
        matrix[index][6] = index % 2 == 0

    centers = _QR_ALIGNMENT[version]
    for row in centers:
        for col in centers:
            if (row <= 8 and col <= 8) or (row <= 8 and col >= size - 9) or (row >= size - 9 and col <= 8):
                continue
            for r in range(-2, 3):
                for c in range(-2, 3):
                    matrix[row + r][col + c] = max(abs(r), abs(c)) != 1

    matrix[size - 8][8] = True  # 固定的暗模块
    return matrix


def _qr_reserved(version):
    """返回 (行, 列) 是否为功能区（不可放置数据码字）。"""
    size = 17 + 4 * version
    reserved = [[False] * size for _ in range(size)]
    for row in range(size):
        for col in range(size):
            if row == 6 or col == 6:
                reserved[row][col] = True
    for row, col in ((0, 0), (0, size - 7), (size - 7, 0)):
        for r in range(-1, 8):
            for c in range(-1, 8):
                target_row, target_col = row + r, col + c
                if 0 <= target_row < size and 0 <= target_col < size:
                    reserved[target_row][target_col] = True
    centers = _QR_ALIGNMENT[version]
    for row in centers:
        for col in centers:
            if (row <= 8 and col <= 8) or (row <= 8 and col >= size - 9) or (row >= size - 9 and col <= 8):
                continue
            for r in range(-2, 3):
                for c in range(-2, 3):
                    reserved[row + r][col + c] = True
    for index in range(9):
        reserved[8][index] = True
        reserved[index][8] = True
    # 格式信息的第二份副本：右上角横带与左下角竖带
    for index in range(size - 8, size):
        reserved[8][index] = True
    for index in range(size - 7, size):
        reserved[index][8] = True
    reserved[size - 8][8] = True
    if version >= 7:
        for index in range(6):
            for offset in range(3):
                reserved[index][size - 11 + offset] = True
                reserved[size - 11 + offset][index] = True
    return reserved


def _qr_place_data(matrix, reserved, codewords):
    size = len(matrix)
    bits = []
    for codeword in codewords:
        for index in range(7, -1, -1):
            bits.append((codeword >> index) & 1)
    index = 0
    upward = True
    col = size - 1
    while col > 0:
        if col == 6:
            col -= 1
        rows = range(size - 1, -1, -1) if upward else range(size)
        for row in rows:
            for offset in range(2):
                current = col - offset
                if reserved[row][current]:
                    continue
                matrix[row][current] = bits[index] == 1 if index < len(bits) else False
                index += 1
        upward = not upward
        col -= 2
    return matrix


def _qr_apply_mask(matrix, reserved, mask):
    size = len(matrix)
    result = [row[:] for row in matrix]
    for row in range(size):
        for col in range(size):
            if reserved[row][col]:
                continue
            if _QR_MASK_FUNCTIONS[mask](row, col):
                result[row][col] = not result[row][col]
    return result


def _qr_line_penalty(line):
    score = 0
    run = 1
    for index in range(1, len(line)):
        if line[index] == line[index - 1]:
            run += 1
        else:
            if run >= 5:
                score += 3 + (run - 5)
            run = 1
    if run >= 5:
        score += 3 + (run - 5)
    return score


def _qr_pattern_count(line, pattern):
    count = 0
    size = len(line)
    for index in range(size - len(pattern) + 1):
        if line[index:index + len(pattern)] == pattern:
            count += 1
    return 40 * count


def _qr_penalty(matrix):
    size = len(matrix)
    score = 0
    for row in matrix:
        score += _qr_line_penalty(row)
    for index in range(size):
        score += _qr_line_penalty([matrix[row][index] for row in range(size)])
    for row in range(size - 1):
        for col in range(size - 1):
            block = (matrix[row][col], matrix[row][col + 1],
                     matrix[row + 1][col], matrix[row + 1][col + 1])
            if all(block) or not any(block):
                score += 3
    pattern = [True, False, True, True, True, False, True, False, False, False, False]
    reverse = list(reversed(pattern))
    for row in matrix:
        score += _qr_pattern_count(row, pattern)
        score += _qr_pattern_count(row, reverse)
    for index in range(size):
        column = [matrix[row][index] for row in range(size)]
        score += _qr_pattern_count(column, pattern)
        score += _qr_pattern_count(column, reverse)
    dark = sum(1 for row in matrix for cell in row if cell)
    ratio = dark * 100 // (size * size)
    score += (abs(ratio - 50) // 5) * 10
    return score


def _qr_format_bits(mask):
    data = (_QR_EC_LEVEL_M << 3) | mask
    value = data << 10
    generator = 0b10100110111
    for index in range(4, -1, -1):
        if value & (1 << (index + 10)):
            value ^= generator << index
    return ((data << 10) | value) ^ 0b101010000010010


def _qr_version_bits(version):
    value = version << 12
    generator = 0b1111100100101
    for index in range(5, -1, -1):
        if value & (1 << (index + 12)):
            value ^= generator << index
    return (version << 12) | value


def _qr_place_format(matrix, mask):
    size = len(matrix)
    bits = _qr_format_bits(mask)
    for index in range(15):
        bit = bool((bits >> index) & 1)
        if index < 6:
            matrix[index][8] = bit
        elif index == 6:
            matrix[7][8] = bit
        elif index == 7:
            matrix[8][8] = bit
        elif index == 8:
            matrix[8][7] = bit
        else:
            matrix[8][14 - index] = bit
    for index in range(8):
        matrix[8][size - 1 - index] = bool((bits >> index) & 1)
    for index in range(8, 15):
        matrix[size - 15 + index][8] = bool((bits >> index) & 1)
    matrix[size - 8][8] = True


def _qr_place_version(matrix, version):
    if version < 7:
        return
    size = len(matrix)
    bits = _qr_version_bits(version)
    for index in range(18):
        bit = bool((bits >> index) & 1)
        row = index // 3
        col = index % 3
        matrix[row][size - 11 + col] = bit
        matrix[size - 11 + col][row] = bit


def qr_matrix(text):
    """把文本编码成二维码矩阵；返回 list[list[bool]]。"""
    payload = text if isinstance(text, str) else str(text)
    version = None
    for candidate in range(1, 11):
        needed = len(payload.encode('utf-8'))
        count_bits = 8 if candidate <= 9 else 16
        # 4 位模式指示 + 长度指示 + 每字节 8 位
        if 4 + count_bits + needed * 8 <= _qr_data_capacity(candidate) * 8:
            version = candidate
            break
    if version is None:
        raise ValueError('二维码内容过长，无法编码')
    codewords = _qr_encode_data(payload, version)
    interleaved = _qr_interleave(codewords, version)
    reserved = _qr_reserved(version)
    base = _qr_new_matrix(version)
    _qr_place_function_patterns(base, version)
    _qr_place_data(base, reserved, interleaved)
    best = None
    for mask in range(8):
        candidate = _qr_apply_mask(base, reserved, mask)
        _qr_place_format(candidate, mask)
        _qr_place_version(candidate, version)
        score = _qr_penalty(candidate)
        if best is None or score < best[0]:
            best = (score, candidate)
    return best[1]


def qr_svg(text, module_size=8, quiet=4, title=''):
    """把二维码渲染成矢量 SVG 字符串；现场可直接打印或嵌入页面。"""
    matrix = qr_matrix(text)
    size = len(matrix)
    edge = (size + quiet * 2) * module_size
    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{edge}" height="{edge}" '
        f'viewBox="0 0 {edge} {edge}" shape-rendering="crispEdges" role="img" '
        f'aria-label="{_xml_attr(_clean_text(title, 80) or "设备定位二维码")}">',
        f'<rect width="{edge}" height="{edge}" fill="#ffffff"/>',
        '<path fill="#10261d" d="',
    ]
    for row, line in enumerate(matrix):
        for col, cell in enumerate(line):
            if not cell:
                continue
            x = (col + quiet) * module_size
            y = (row + quiet) * module_size
            parts.append(f'M{x} {y}h{module_size}v{module_size}h-{module_size}z')
    parts.append('"/></svg>')
    return ''.join(parts)


# --------------------------------------------------------- 现场照片 ----


def _photo_extension(content_type, filename):
    if content_type in PHOTO_CONTENT_TYPES:
        return PHOTO_CONTENT_TYPES[content_type]
    suffix = Path(filename or '').suffix.lower()
    for mime, extension in PHOTO_CONTENT_TYPES.items():
        if suffix == extension:
            return extension
    return ''


def _photo_thumbnail(data):
    """生成缩略图；缺少 Pillow 时返回 None，由调用方回退到原图。"""
    try:
        from PIL import Image
    except Exception:
        return None
    try:
        with Image.open(io.BytesIO(data)) as image:
            image = image.convert('RGB')
            image.thumbnail((320, 320))
            buffer = io.BytesIO()
            image.save(buffer, format='JPEG', quality=72)
            return buffer.getvalue()
    except Exception:
        return None


# --------------------------------------------------------- 巡检导出 ----

INSPECTION_CSV_HEADER = ['巡检项ID', '巡检项', '类型', '目标', '期望', '实测',
                         '状态', '备注', '照片数', '检查人', '检查时间']


def _inspection_rows(task):
    rows = []
    for item in task.get('items', []):
        rows.append([
            item.get('id', ''),
            item.get('label', ''),
            item.get('kind', ''),
            item.get('target', ''),
            item.get('expected', ''),
            item.get('value', ''),
            item.get('status', ''),
            item.get('note', ''),
            len(item.get('photos', [])),
            item.get('checkedBy', ''),
            item.get('checkedAt', ''),
        ])
    return rows


def _pdf_text_hex(text):
    """把文本编码成 UTF-16BE 的 PDF 十六进制串，配合中文 CID 字体使用。"""
    data = b'\xfe\xff' + text.encode('utf-16-be', 'replace')
    return '<' + binascii.hexlify(data).decode('ascii') + '>'


def build_pdf(lines, title='巡检报告'):
    """生成结构合法的多页 PDF；中文使用标准 CJK 字体替代。"""
    pages = []
    per_page = 46
    if not lines:
        lines = ['']
    for start in range(0, len(lines), per_page):
        pages.append(lines[start:start + per_page])

    page_ids = [4 + index * 2 for index in range(len(pages))]
    content_ids = [page_id + 1 for page_id in page_ids]

    objects = {}
    kids = ' '.join(f'{page_id} 0 R' for page_id in page_ids)
    objects[1] = '<< /Type /Catalog /Pages 2 0 R >>'
    objects[2] = f'<< /Type /Pages /Kids [{kids}] /Count {len(page_ids)} >>'
    objects[3] = ('<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light '
                  '/Encoding /UniGB-UCS2-H /DescendantFonts [6 0 R] >>')
    objects[6] = ('<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light '
                  '/CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> '
                  '/FontDescriptor 7 0 R /DW 1000 >>')
    objects[7] = ('<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 '
                  '/FontBBox [-25 -254 1000 880] /ItalicAngle 0 /Ascent 880 '
                  '/Descent -254 /CapHeight 880 /StemV 58 >>')

    for index, page_lines in enumerate(pages):
        stream_parts = ['BT', '/F1 11 Tf', '14 TL', '48 792 Td']
        for line_index, line in enumerate(page_lines):
            if line_index:
                stream_parts.append('T*')
            stream_parts.append(f'{_pdf_text_hex(line)} Tj')
        stream_parts.append('ET')
        stream = '\n'.join(stream_parts).encode('utf-8')
        objects[page_ids[index]] = (
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] '
            '/Resources << /Font << /F1 3 0 R >> >> '
            f'/Contents {content_ids[index]} 0 R >>')
        objects[content_ids[index]] = (
            f'<< /Length {len(stream)} >>\nstream\n'.encode('latin-1')
            + stream + b'\nendstream')

    out = io.BytesIO()
    out.write(b'%PDF-1.4\n%\xe2\xe3\xcf\xd3\n')
    offsets = {}
    for number in sorted(objects):
        offsets[number] = out.tell()
        body = objects[number]
        if isinstance(body, str):
            body = body.encode('latin-1')
        out.write(f'{number} 0 obj\n'.encode('latin-1'))
        out.write(body)
        out.write(b'\nendobj\n')
    xref_position = out.tell()
    max_number = max(objects) + 1
    out.write(f'xref\n0 {max_number}\n'.encode('latin-1'))
    out.write(b'0000000000 65535 f \n')
    for number in range(1, max_number):
        out.write(f'{offsets.get(number, 0):010d} 00000 n \n'.encode('latin-1'))
    out.write(f'trailer\n<< /Size {max_number} /Root 1 0 R >>\n'.encode('latin-1'))
    out.write(f'startxref\n{xref_position}\n%%EOF\n'.encode('latin-1'))
    return out.getvalue()


# ------------------------------------------------------- 现场作业存储 ----

class FieldOpsStore:
    """本机现场作业状态：二维码、扫码记录、照片、巡检计划与任务。

    所有公开方法都接收 accounts.scope_of 产生的 scope；归属缺失或越权
    一律按无权访问处理，不会因为资源 id 可猜测就泄露他人数据。
    """

    def __init__(self, directory, audit=None):
        self.directory = Path(directory)
        self.audit = audit
        self.lock = threading.RLock()
        self.qr_codes = []
        self.scans = []
        self.photos = []
        self.plans = []
        self.tasks = []
        self.max_scans = 2000
        self.max_tasks = 500
        self._signing_key = b''

    # ---------- 持久化 ----------
    def path(self, name):
        return self.directory / name

    def read_json(self, name, default):
        try:
            return json.loads(self.path(name).read_text(encoding='utf-8'))
        except (OSError, ValueError):
            return default

    def write_json(self, name, value):
        """原子写入：先写临时文件再替换，避免中途断电留下半个文件。"""
        try:
            self.directory.mkdir(parents=True, exist_ok=True)
            target = self.path(name)
            temporary = target.with_name(target.name + '.tmp')
            temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n',
                                 encoding='utf-8')
            temporary.replace(target)
            return None
        except OSError as error:
            return f'文件保存失败：{error}'

    def load(self):
        with self.lock:
            self.qr_codes = self.read_json('field-qr.json', [])
            self.photos = self.read_json('field-photos.json', [])
            self.plans = self.read_json('field-plans.json', [])
            self.tasks = self.read_json('field-inspections.json', [])
            self.scans = self.read_json('field-scans.json', [])
            self._signing_key = self._load_signing_key()

    def _load_signing_key(self):
        """签名密钥只落本机文件，任何接口都不返回它。"""
        target = self.path('field-signing.key')
        try:
            existing = target.read_bytes()
            if len(existing) >= 32:
                return existing
        except OSError:
            pass
        key = os.urandom(32)
        try:
            self.directory.mkdir(parents=True, exist_ok=True)
            target.write_bytes(key)
        except OSError:
            pass
        return key

    @property
    def signing_key(self):
        if not self._signing_key:
            self._signing_key = self._load_signing_key()
        return self._signing_key

    def _record(self, scope, action, target, result='ok', detail=''):
        if callable(self.audit):
            try:
                self.audit(scope.get('name') or scope.get('userId') or 'system',
                           action, target, result, source='field_ops', detail=detail)
            except Exception:
                # 审计失败不应阻断现场作业主流程。
                pass

    # ---------- 归属与查询 ----------
    def _visible(self, scope, record):
        return accounts.owns(scope, record.get('ownerUserId'))

    def _scope_list(self, scope, records, **filters):
        items = [item for item in records if self._visible(scope, item)]
        for key, value in filters.items():
            if value in (None, '', 'all'):
                continue
            items = [item for item in items if item.get(key) == value]
        return items

    def _get_scoped(self, scope, records, record_id, label):
        """找不到与无权访问分开返回，避免把他人资源暴露成「不存在」。"""
        for item in records:
            if item.get('id') == record_id:
                if not self._visible(scope, item):
                    raise PermissionError(f'无权访问该{label}')
                return item
        return None

    # ---------- 二维码 ----------
    def sign(self, qr_id, owner_user_id):
        message = f'{qr_id}|{owner_user_id}'.encode('utf-8')
        return hmac.new(self.signing_key, message, hashlib.sha256).hexdigest()[:24]

    def unsign(self, qr_id, owner_user_id, signature):
        expected = self.sign(qr_id, owner_user_id)
        return hmac.compare_digest(expected, str(signature or ''))

    def qr_payload(self, record):
        """二维码载荷自带归属签名，扫码时即可校验真伪与归属。"""
        signature = self.sign(record['id'], record['ownerUserId'])
        return (f"field-ops://{record['kind']}/{record['target']}"
                f"?q={record['id']}&s={signature}")

    def create_qr(self, payload, scope):
        payload = payload or {}
        kind = _clean_text(payload.get('kind'), 32)
        target = _clean_text(payload.get('target'), 120)
        label = _clean_text(payload.get('label'), QR_LABEL_LIMIT)
        if kind not in QR_TARGET_KINDS:
            raise ValueError('二维码类型无效：仅支持设备、摄像头、区域与巡检点')
        if not target:
            raise ValueError('二维码目标不能为空')
        owner = scope.get('userId') or ''
        if not owner:
            raise PermissionError('无法确定二维码归属账户')
        with self.lock:
            record = dict(
                id=_new_id(), kind=kind, target=target,
                label=label or target,
                region=_clean_text(payload.get('region'), 80),
                site=_clean_text(payload.get('site'), 80),
                note=_clean_text(payload.get('note'), 200),
                ownerUserId=owner,
                createdBy=scope.get('name') or owner,
                createdAt=now_ms(), scanCount=0, lastScanAt=None,
            )
            self.qr_codes.append(record)
            self.write_json('field-qr.json', self.qr_codes)
            result = _public(record)
            result['payload'] = self.qr_payload(record)
            result['svg'] = qr_svg(result['payload'], title=record['label'])
            self._record(scope, 'field.qr.create', record['id'], detail=f'{kind}:{target}')
            return result

    def list_qr(self, scope, kind=None, region=None, limit=200):
        with self.lock:
            items = self._scope_list(scope, self.qr_codes, kind=kind, region=region)
            items = sorted(items, key=lambda item: item.get('createdAt') or 0, reverse=True)
            result = []
            for item in items[:max(1, min(int(limit or 200), 500))]:
                view = _public(item)
                view['payload'] = self.qr_payload(item)
                result.append(view)
            return dict(items=result, total=len(items), error=None)

    def qr_svg_for(self, qr_id, scope):
        with self.lock:
            record = self._get_scoped(scope, self.qr_codes, qr_id, '二维码')
            if record is None:
                raise NotFound('二维码不存在')
            return qr_svg(self.qr_payload(record), title=record.get('label') or '')

    def delete_qr(self, qr_id, scope):
        with self.lock:
            record = self._get_scoped(scope, self.qr_codes, qr_id, '二维码')
            if record is None:
                raise NotFound('二维码不存在')
            self.qr_codes = [item for item in self.qr_codes if item['id'] != qr_id]
            self.write_json('field-qr.json', self.qr_codes)
            self._record(scope, 'field.qr.delete', qr_id)
            return dict(id=qr_id, deleted=True)

    def resolve_scan(self, payload, scope, client_id='', recorded=True):
        """解析扫码载荷：校验签名、归属，并留下操作者与时间。"""
        payload = _clean_text(payload, 2048)
        if not payload:
            raise ValueError('扫码内容为空')
        record = None
        direct_target = ''
        if payload.startswith('field-ops://'):
            parsed = urlsplit(payload)
            query = parse_qs(parsed.query)
            qr_id = _clean_text((query.get('q') or [''])[0], 40)
            signature = _clean_text((query.get('s') or [''])[0], 64)
            direct_target = unquote(parsed.path.lstrip('/'))
            for item in self.qr_codes:
                if item.get('id') == qr_id:
                    record = item
                    break
            if record is not None and not self.unsign(record['id'], record['ownerUserId'], signature):
                raise PermissionError('二维码签名无效，可能已被伪造')
        else:
            direct_target = payload.rsplit('/', 1)[-1].split('?', 1)[0]
        if record is None:
            # 允许直接扫目标 id：同样要走归属校验，不能绕过隔离。
            for item in self.qr_codes:
                if item.get('target') == direct_target:
                    if not self._visible(scope, item):
                        raise PermissionError('无权访问该二维码目标')
                    record = item
                    break
        if record is None:
            raise ValueError('未找到对应的设备或巡检点，请先创建二维码')
        if not self._visible(scope, record):
            raise PermissionError('无权访问该设备或巡检点')
        with self.lock:
            record['scanCount'] = int(record.get('scanCount') or 0) + 1
            record['lastScanAt'] = now_ms()
            self.write_json('field-qr.json', self.qr_codes)
            entry = self.record_scan(scope, record, client_id=client_id,
                                     offline=False) if recorded else None
            self._record(scope, 'field.scan', record['id'], detail=record['kind'])
            result = _public(record)
            result['scan'] = entry
            return result

    def record_scan(self, scope, record, client_id='', offline=False, scanned_at=None):
        entry = dict(
            id=_new_id(), qrId=record['id'], kind=record['kind'],
            target=record['target'], label=record.get('label') or '',
            ownerUserId=record['ownerUserId'],
            scannedBy=scope.get('name') or scope.get('userId') or '',
            scannedAt=int(scanned_at or now_ms()),
            clientId=_clean_text(client_id, 80),
            offline=bool(offline),
        )
        with self.lock:
            self.scans.append(entry)
            if len(self.scans) > self.max_scans:
                self.scans = self.scans[-self.max_scans:]
            self.write_json('field-scans.json', self.scans)
            return _public(entry)

    def sync_scans(self, scope, items, limit=100):
        """离线扫码补传：clientId 幂等，重复上报不会重复计数。"""
        if not isinstance(items, (list, tuple)):
            raise ValueError('补传数据格式无效')
        accepted, duplicated, rejected = [], [], []
        known = {(item.get('clientId'), item.get('qrId')) for item in self.scans
                 if item.get('clientId')}
        for item in list(items)[:max(1, min(int(limit or 100), 200))]:
            if not isinstance(item, dict):
                rejected.append(dict(reason='格式无效'))
                continue
            client_id = _clean_text(item.get('clientId'), 80)
            if not client_id:
                rejected.append(dict(reason='缺少 clientId'))
                continue
            try:
                result = self.resolve_scan(item.get('payload'), scope,
                                           client_id=client_id, recorded=False)
                qr_id = result['id']
                if (client_id, qr_id) in known:
                    duplicated.append(client_id)
                    continue
                entry = self.record_scan(scope, result, client_id=client_id,
                                         offline=True, scanned_at=item.get('scannedAt'))
                known.add((client_id, qr_id))
                accepted.append(entry)
            except (ValueError, PermissionError) as error:
                rejected.append(dict(clientId=client_id, reason=str(error)))
        self._record(scope, 'field.scan.sync', f'{len(accepted)} 条')
        return dict(accepted=accepted, duplicated=duplicated, rejected=rejected,
                    total=len(accepted))

    def list_scans(self, scope, qr_id=None, target=None, limit=100):
        with self.lock:
            items = self._scope_list(scope, self.scans, qrId=qr_id, target=target)
            items = sorted(items, key=lambda item: item.get('scannedAt') or 0, reverse=True)
            return dict(items=[_public(item) for item in items[:max(1, min(int(limit or 100), 500))]],
                        error=None)

    # ---------- 现场照片 ----------
    def add_photo(self, payload, scope):
        payload = payload or {}
        related_type = _clean_text(payload.get('relatedType'), 40)
        related_id = _clean_text(payload.get('relatedId'), 120)
        content_type = _clean_text(payload.get('contentType'), 60).lower()
        filename = _clean_text(payload.get('filename'), 160)
        raw = payload.get('data') or ''
        if related_type not in PHOTO_RELATED_TYPES:
            raise ValueError('照片关联对象类型无效')
        if not related_id:
            raise ValueError('照片必须关联设备、告警、工单或巡检项')
        extension = _photo_extension(content_type, filename)
        if not extension:
            raise ValueError('仅支持 JPEG、PNG、WebP 格式的现场照片')
        content_type = next((mime for mime, suffix in PHOTO_CONTENT_TYPES.items()
                             if suffix == extension), content_type)
        try:
            data = base64.b64decode(raw, validate=True)
        except (ValueError, binascii.Error):
            raise ValueError('照片内容不是有效的 Base64 数据')
        if not data:
            raise ValueError('照片内容为空')
        if len(data) > PHOTO_MAX_BYTES:
            raise ValueError(f'照片不能超过 {PHOTO_MAX_BYTES // 1024 // 1024}MB，请压缩后再上传')
        if not _photo_signature(content_type, data):
            raise ValueError('照片内容与声明的格式不一致')
        owner = scope.get('userId') or ''
        if not owner:
            raise PermissionError('无法确定照片归属账户')
        # 关联巡检项时校验归属：他人巡检项不能被挂上自己的照片。
        if related_type in ('inspection_task', 'inspection_item'):
            task = self._find_task_for_related(related_type, related_id)
            if task is not None and not self._visible(scope, task):
                raise PermissionError('无权访问该巡检任务')
        photo_id = _new_id()
        photo_dir = self.path('photos')
        try:
            photo_dir.mkdir(parents=True, exist_ok=True)
            (photo_dir / f'{photo_id}{extension}').write_bytes(data)
        except OSError as error:
            raise ValueError(f'照片保存失败：{error}')
        thumb = _photo_thumbnail(data)
        thumb_name = ''
        if thumb:
            thumb_name = f'{photo_id}-thumb.jpg'
            try:
                (photo_dir / thumb_name).write_bytes(thumb)
            except OSError:
                thumb_name = ''
        with self.lock:
            record = dict(
                id=photo_id, relatedType=related_type, relatedId=related_id,
                filename=filename or f'{photo_id}{extension}',
                contentType=content_type, size=len(data),
                sha256=hashlib.sha256(data).hexdigest(),
                note=_clean_text(payload.get('note'), 500),
                tags=_as_list(payload.get('tags'), PHOTO_TAGS_LIMIT),
                location=_clean_text(payload.get('location'), 160),
                gps=_clean_text(payload.get('gps'), 80),
                region=_clean_text(payload.get('region'), 80),
                capturedAt=int(payload.get('capturedAt') or now_ms()),
                ownerUserId=owner,
                uploadedBy=scope.get('name') or owner,
                createdAt=now_ms(), deleted=False, deletedAt=None,
                fileName=f'{photo_id}{extension}', thumbName=thumb_name,
                hasThumb=bool(thumb_name),
            )
            self.photos.append(record)
            self.write_json('field-photos.json', self.photos)
            self._record(scope, 'field.photo.upload', photo_id,
                         detail=f'{related_type}:{related_id}')
            return _public(record)

    def list_photos(self, scope, related_type=None, related_id=None,
                    include_deleted=False, limit=200):
        with self.lock:
            items = self._scope_list(scope, self.photos,
                                     relatedType=related_type, relatedId=related_id)
            if not include_deleted:
                items = [item for item in items if not item.get('deleted')]
            items = sorted(items, key=lambda item: item.get('createdAt') or 0, reverse=True)
            return dict(items=[_public(item) for item in items[:max(1, min(int(limit or 200), 500))]],
                        total=len(items), error=None)

    def get_photo(self, photo_id, scope, include_deleted=False):
        with self.lock:
            record = self._get_scoped(scope, self.photos, photo_id, '现场照片')
            if record is None:
                raise NotFound('现场照片不存在')
            if record.get('deleted') and not include_deleted:
                raise NotFound('现场照片已删除')
            return record

    def photo_bytes(self, photo_id, scope, thumb=False):
        """读取图片字节；归属校验在这里完成，文件路径不暴露给前端。"""
        record = self.get_photo(photo_id, scope)
        name = record.get('thumbName') if thumb else ''
        if not name:
            name = record['fileName']
        try:
            data = (self.path('photos') / name).read_bytes()
        except OSError:
            raise NotFound('照片文件已丢失，请重新上传')
        mime = 'image/jpeg' if (thumb and record.get('thumbName')) else record['contentType']
        return data, mime, record['filename']

    def delete_photo(self, photo_id, scope):
        """软删除：保留元数据与文件，审计可回溯；物理清理由维护任务决定。"""
        with self.lock:
            record = self.get_photo(photo_id, scope)
            record['deleted'] = True
            record['deletedAt'] = now_ms()
            self.write_json('field-photos.json', self.photos)
            self._record(scope, 'field.photo.delete', photo_id)
            return dict(id=photo_id, deleted=True, deletedAt=record['deletedAt'])

    # ---------- 巡检计划 ----------
    def create_plan(self, payload, scope):
        payload = payload or {}
        name = _clean_text(payload.get('name'), 80)
        if not name:
            raise ValueError('巡检计划名称不能为空')
        period = _clean_text(payload.get('period'), 32) or 'daily'
        if period not in ('daily', 'weekly', 'monthly', 'once'):
            raise ValueError('巡检周期无效：仅支持 daily、weekly、monthly、once')
        owner = scope.get('userId') or ''
        if not owner:
            raise PermissionError('无法确定巡检计划归属账户')
        with self.lock:
            record = dict(
                id=_new_id(), name=name,
                region=_clean_text(payload.get('region'), 80),
                site=_clean_text(payload.get('site'), 80),
                targetKind=_clean_text(payload.get('targetKind'), 32) or 'device',
                targets=_as_list(payload.get('targets'), 64),
                period=period,
                assignee=_clean_text(payload.get('assignee'), 80),
                dueOffsetMinutes=max(0, min(int(payload.get('dueOffsetMinutes') or 480), 10080)),
                enabled=bool(payload.get('enabled', True)),
                ownerUserId=owner, createdBy=scope.get('name') or owner,
                createdAt=now_ms(),
                items=self._clean_items(payload.get('items')),
            )
            if not record['items']:
                raise ValueError('巡检计划至少需要一个巡检项')
            self.plans.append(record)
            self.write_json('field-plans.json', self.plans)
            self._record(scope, 'field.plan.create', record['id'], detail=name)
            return _public(record)

    def _clean_items(self, items):
        if not isinstance(items, (list, tuple)):
            raise ValueError('巡检项格式无效')
        if not items:
            return []
        if len(items) > INSPECTION_MAX_ITEMS:
            raise ValueError(f'巡检项最多 {INSPECTION_MAX_ITEMS} 个')
        result = []
        for item in items:
            if not isinstance(item, dict):
                raise ValueError('巡检项格式无效')
            kind = _clean_text(item.get('kind'), 32) or 'device_status'
            if kind not in INSPECTION_ITEM_KINDS:
                raise ValueError(f'巡检项类型无效：{kind}')
            label = _clean_text(item.get('label'), 120)
            if not label:
                raise ValueError('巡检项名称不能为空')
            result.append(dict(
                id=_new_id(), kind=kind, label=label,
                target=_clean_text(item.get('target'), 120),
                expected=_clean_text(item.get('expected'), 160),
                requirePhoto=bool(item.get('requirePhoto', kind == 'photo')),
                status='pending', value='', note='', photos=[],
                checkedBy='', checkedAt=None,
            ))
        return result

    def list_plans(self, scope, region=None, limit=100):
        with self.lock:
            items = self._scope_list(scope, self.plans, region=region)
            items = sorted(items, key=lambda item: item.get('createdAt') or 0, reverse=True)
            return dict(items=[_public(item) for item in items[:max(1, min(int(limit or 100), 200))]],
                        total=len(items), error=None)

    def delete_plan(self, plan_id, scope):
        with self.lock:
            record = self._get_scoped(scope, self.plans, plan_id, '巡检计划')
            if record is None:
                raise NotFound('巡检计划不存在')
            self.plans = [item for item in self.plans if item['id'] != plan_id]
            self.write_json('field-plans.json', self.plans)
            self._record(scope, 'field.plan.delete', plan_id)
            return dict(id=plan_id, deleted=True)

    # ---------- 巡检任务 ----------
    def create_task(self, payload, scope):
        payload = payload or {}
        owner = scope.get('userId') or ''
        if not owner:
            raise PermissionError('无法确定巡检任务归属账户')
        with self.lock:
            plan = None
            plan_id = _clean_text(payload.get('planId'), 40)
            if plan_id:
                plan = self._get_scoped(scope, self.plans, plan_id, '巡检计划')
                if plan is None:
                    raise NotFound('巡检计划不存在')
                if not plan.get('enabled', True):
                    raise ValueError('巡检计划已停用，不能生成新任务')
            if plan is not None:
                name = plan['name']
                items = _deepcopy(plan['items'])
                # 巡检项必须重新编号：否则同一计划生成的多张任务共享巡检项 id，
                # 按巡检项 id 找任务与挂照片都会命中错误的那一张。
                for item in items:
                    item['id'] = _new_id()
                    item['photos'] = []
                    item['status'] = 'pending'
                    item['value'] = ''
                    item['note'] = ''
                    item['checkedBy'] = ''
                    item['checkedAt'] = None
                region, site = plan.get('region') or '', plan.get('site') or ''
                assignee = plan.get('assignee') or ''
                targets = list(plan.get('targets') or [])
                target_kind = plan.get('targetKind') or 'device'
            else:
                name = _clean_text(payload.get('name'), 80)
                if not name:
                    raise ValueError('巡检任务名称不能为空')
                items = self._clean_items(payload.get('items'))
                if not items:
                    raise ValueError('巡检任务至少需要一个巡检项')
                region = _clean_text(payload.get('region'), 80)
                site = _clean_text(payload.get('site'), 80)
                assignee = _clean_text(payload.get('assignee'), 80)
                targets = _as_list(payload.get('targets'), 64)
                target_kind = _clean_text(payload.get('targetKind'), 32) or 'device'
            due_at = payload.get('dueAt')
            try:
                due_at = int(due_at) if due_at else now_ms() + 8 * 3600 * 1000
            except (TypeError, ValueError):
                raise ValueError('截止时间格式无效')
            record = dict(
                id=_new_id(), planId=plan_id, name=name, region=region, site=site,
                targets=targets, targetKind=target_kind,
                routeId=_clean_text(payload.get('routeId'), 40),
                assignee=assignee, status='pending',
                ownerUserId=owner, createdBy=scope.get('name') or owner,
                createdAt=now_ms(), dueAt=due_at,
                startedAt=None, completedAt=None, cancelledAt=None,
                items=items, history=[],
            )
            record['history'].append(dict(at=now_ms(), action='create',
                                          by=record['createdBy'], status='pending'))
            self.tasks.append(record)
            if len(self.tasks) > self.max_tasks:
                self.tasks = self.tasks[-self.max_tasks:]
            self.write_json('field-inspections.json', self.tasks)
            self._record(scope, 'field.task.create', record['id'], detail=name)
            return _public(record)

    def _find_task_for_related(self, related_type, related_id):
        for task in self.tasks:
            if related_type == 'inspection_task' and task['id'] == related_id:
                return task
            if related_type == 'inspection_item':
                for item in task.get('items', []):
                    if item['id'] == related_id:
                        return task
        return None

    def list_tasks(self, scope, status=None, region=None, assignee=None, limit=100):
        with self.lock:
            self.mark_overdue(scope)
            items = self._scope_list(scope, self.tasks, status=status,
                                     region=region, assignee=assignee)
            items = sorted(items, key=lambda item: item.get('createdAt') or 0, reverse=True)
            return dict(items=[_public(item) for item in items[:max(1, min(int(limit or 100), 200))]],
                        total=len(items), error=None)

    def get_task(self, task_id, scope):
        with self.lock:
            record = self._get_scoped(scope, self.tasks, task_id, '巡检任务')
            if record is None:
                raise NotFound('巡检任务不存在')
            return _public(record)

    def update_task_state(self, task_id, action, scope, note=''):
        """状态机：只允许 pending->in_progress->paused/done/cancelled 等合法流转。"""
        if action not in INSPECTION_TASK_ACTIONS:
            raise ValueError(f'巡检任务动作无效：{action}')
        with self.lock:
            task = self._get_scoped(scope, self.tasks, task_id, '巡检任务')
            if task is None:
                raise NotFound('巡检任务不存在')
            status = task['status']
            actor = scope.get('name') or scope.get('userId') or ''
            if status in ('done', 'cancelled'):
                raise ValueError('巡检任务已结束，不能再次变更状态')
            if action == 'start':
                if status != 'pending':
                    raise ValueError(f'当前状态为 {status}，只有待处理任务可以开始')
                task['status'] = 'in_progress'
                task['startedAt'] = now_ms()
            elif action == 'pause':
                if status != 'in_progress':
                    raise ValueError('只有进行中的任务可以暂停')
                task['status'] = 'paused'
            elif action == 'resume':
                if status != 'paused':
                    raise ValueError('只有已暂停的任务可以继续')
                task['status'] = 'in_progress'
            elif action == 'cancel':
                task['status'] = 'cancelled'
                task['cancelledAt'] = now_ms()
            elif action == 'complete':
                if status not in ('in_progress', 'paused', 'pending'):
                    raise ValueError(f'当前状态为 {status}，不能完成任务')
                blockers = [item['label'] for item in task['items']
                            if item.get('status') == 'pending']
                if blockers:
                    raise ValueError('仍有巡检项未完成：' + '、'.join(blockers[:5]))
                task['status'] = 'done'
                task['completedAt'] = now_ms()
            task['history'].append(dict(at=now_ms(), action=action, by=actor,
                                        status=task['status'],
                                        note=_clean_text(note, 200)))
            self.write_json('field-inspections.json', self.tasks)
            self._record(scope, f'field.task.{action}', task_id, detail=task['status'])
            return _public(task)

    def update_item(self, task_id, item_id, payload, scope):
        """更新巡检项：缺照片自动标记 missing_photo，超限单独标记。"""
        payload = payload or {}
        with self.lock:
            task = self._get_scoped(scope, self.tasks, task_id, '巡检任务')
            if task is None:
                raise NotFound('巡检任务不存在')
            if task['status'] in ('done', 'cancelled'):
                raise ValueError('巡检任务已结束，不能再修改巡检项')
            item = next((entry for entry in task['items'] if entry['id'] == item_id), None)
            if item is None:
                raise NotFound('巡检项不存在')
            status = _clean_text(payload.get('status'), 32)
            if status and status not in INSPECTION_ITEM_STATUSES:
                raise ValueError(f'巡检项状态无效：{status}')
            for key, limit in (('value', 160), ('note', 500)):
                value = _optional_text(payload.get(key), limit)
                if value is not None:
                    item[key] = value
            photos = _as_list(payload.get('photos'), 12)
            if 'photos' in payload:
                for photo_id in photos:
                    self.get_photo(photo_id, scope)
                item['photos'] = photos
            if status:
                item['status'] = status
            elif item['status'] == 'pending' and (item.get('value') or item.get('note')):
                item['status'] = 'ok'
            if item.get('requirePhoto') and not item.get('photos') \
                    and item['status'] not in ('pending', 'skipped'):
                item['status'] = 'missing_photo'
            item['checkedBy'] = scope.get('name') or scope.get('userId') or ''
            item['checkedAt'] = now_ms()
            self.write_json('field-inspections.json', self.tasks)
            self._record(scope, 'field.item.update', f'{task_id}/{item_id}',
                         detail=item['status'])
            return _public(item)

    def task_progress(self, task_id, scope):
        task = self.get_task(task_id, scope)
        items = task.get('items', [])
        counts = {}
        for item in items:
            counts[item['status']] = counts.get(item['status'], 0) + 1
        done = sum(count for status, count in counts.items() if status != 'pending')
        return dict(id=task_id, status=task['status'], total=len(items),
                    checked=done, pending=counts.get('pending', 0),
                    abnormal=counts.get('abnormal', 0),
                    missingPhoto=counts.get('missing_photo', 0),
                    outOfRange=counts.get('out_of_range', 0),
                    counts=counts)

    def mark_overdue(self, scope=None):
        """到期未完成的任务标记为 overdue；幂等，不改变历史与巡检项。"""
        changed = False
        moment = now_ms()
        with self.lock:
            for task in self.tasks:
                if task.get('status') in ('done', 'cancelled', 'overdue'):
                    continue
                if task.get('dueAt') and task['dueAt'] < moment:
                    task['status'] = 'overdue'
                    task['history'].append(dict(at=moment, action='overdue',
                                                by='system', status='overdue'))
                    changed = True
            if changed:
                self.write_json('field-inspections.json', self.tasks)
        return changed

    # ---------- 巡检导出 ----------
    def export_csv(self, task_id, scope):
        task = self.get_task(task_id, scope)
        progress = self.task_progress(task_id, scope)
        buffer = io.StringIO()
        writer = csv.writer(buffer)
        writer.writerow(['巡检任务', task['name'], '区域', task.get('region') or '',
                         '负责人', task.get('assignee') or ''])
        writer.writerow(['任务状态', task['status'], '巡检项', progress['total'],
                         '已完成', progress['checked'], '异常', progress['abnormal']])
        writer.writerow([])
        writer.writerow(INSPECTION_CSV_HEADER)
        writer.writerows(_inspection_rows(task))
        self._record(scope, 'field.task.export_csv', task_id)
        # 带 BOM，Excel 直接打开不会把中文读成乱码。
        return ('﻿' + buffer.getvalue()).encode('utf-8')

    def export_pdf(self, task_id, scope):
        task = self.get_task(task_id, scope)
        progress = self.task_progress(task_id, scope)
        lines = [
            f"巡检任务：{task['name']}",
            f"区域/站点：{task.get('region') or '-'} / {task.get('site') or '-'}",
            f"负责人：{task.get('assignee') or '-'}    任务状态：{task['status']}",
            f"巡检项 {progress['total']} 项，已完成 {progress['checked']} 项，"
            f"异常 {progress['abnormal']} 项，缺照片 {progress['missingPhoto']} 项",
            f"数据范围：{task.get('ownerUserId') or '-'}    "
            f"导出时间：{time.strftime('%Y-%m-%d %H:%M:%S', time.localtime())}",
            '',
            '巡检项明细：',
        ]
        for item in task.get('items', []):
            lines.append(f"[{item['status']}] {item['label']} | 类型 {item['kind']} | "
                         f"期望 {item.get('expected') or '-'} | 实测 {item.get('value') or '-'} | "
                         f"照片 {len(item.get('photos') or [])} 张")
            if item.get('note'):
                lines.append(f"    备注：{item['note']}")
        if task.get('history'):
            lines.append('')
            lines.append('任务流转记录：')
            for entry in task['history'][-20:]:
                lines.append(f"    {entry.get('action')} -> {entry.get('status')} "
                             f"by {entry.get('by') or '-'}")
        self._record(scope, 'field.task.export_pdf', task_id)
        return build_pdf(lines, title=task['name'])


# ------------------------------------------------------------ HTTP 接入 ----

def register_field_ops_api(app, runtime, platform, directory):
    """把现场作业挂到已有 Flask 应用；会话与 CSRF 由 create_app 的闸门负责。

    权限沿用 accounts 既有权限项，不新增权限：
      读取   device:read      创建/上传/扫码/状态流转 field:manage
      导出   report:export    删除   field:manage
    """
    from flask import jsonify, request, Response

    existing = app.extensions.get('revc_field_ops')
    if existing is not None:
        return existing
    store = FieldOpsStore(directory, audit=getattr(platform, 'record_audit', None))
    store.load()
    app.extensions['revc_field_ops'] = store

    def current():
        from flask import current_app
        getter = current_app.extensions.get('revc_current_account')
        item = getter() if callable(getter) else None
        return item or {'id': '', 'name': '', 'role': '', 'permissions': []}

    def call(permission, task):
        if not current().get('id'):
            return jsonify(error='请重新登录', code='UNAUTHORIZED'), 401
        account = current()
        if not accounts.can(account, permission):
            platform.record_audit(account.get('name', ''), 'permission_denied', permission,
                                  'denied', source=request.path)
            label = accounts.PERMISSION_LABELS.get(permission, permission)
            return jsonify(error=f'无权执行该操作：当前账户缺少「{label}」权限，请联系管理员开通。',
                           code='FORBIDDEN'), 403
        scope = accounts.scope_of(account)
        try:
            result = task(scope)
            return jsonify(result) if isinstance(result, dict) else result
        except PermissionError as error:
            platform.record_audit(scope.get('name', ''), 'field_access_denied', request.path,
                                  'denied')
            return jsonify(error=str(error), code='FORBIDDEN'), 403
        except LookupError as error:
            return jsonify(error=str(error), code='NOT_FOUND'), 404
        except (ValueError, TypeError) as error:
            return jsonify(error=str(error), code='BAD_REQUEST'), 400

    def body():
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            raise ValueError('请求参数格式无效')
        return data

    def arg_int(name, default=None, low=1, high=500):
        raw = request.args.get(name)
        if raw in (None, ''):
            return default
        try:
            return max(low, min(int(raw), high))
        except (TypeError, ValueError):
            raise ValueError(f'查询参数 {name} 无效')

    # ---------- 二维码 ----------
    @app.get('/api/field-ops/qr')
    def field_qr_list():
        return call('device:read', lambda scope: store.list_qr(
            scope, kind=request.args.get('kind'), region=request.args.get('region'),
            limit=arg_int('limit', 200)))

    @app.post('/api/field-ops/qr')
    def field_qr_create():
        return call('field:manage', lambda scope: store.create_qr(body(), scope))

    @app.delete('/api/field-ops/qr/<qr_id>')
    def field_qr_delete(qr_id):
        return call('field:manage', lambda scope: store.delete_qr(qr_id, scope))

    @app.get('/api/field-ops/qr/<qr_id>.svg')
    def field_qr_svg(qr_id):
        def render(scope):
            svg = store.qr_svg_for(qr_id, scope)
            return Response(svg, mimetype='image/svg+xml',
                            headers={'Content-Disposition': f'inline; filename=qr-{qr_id}.svg'})
        return call('device:read', render)

    # ---------- 扫码定位 ----------
    @app.post('/api/field-ops/scan')
    def field_scan():
        data = body()
        return call('field:manage', lambda scope: store.resolve_scan(
            data.get('payload') or data.get('text') or data.get('content'),
            scope, client_id=data.get('clientId') or ''))

    @app.post('/api/field-ops/scans/batch')
    def field_scan_batch():
        return call('field:manage', lambda scope: store.sync_scans(
            scope, body().get('items'), limit=arg_int('limit', 100, 1, 200)))

    @app.get('/api/field-ops/scans')
    def field_scans():
        return call('device:read', lambda scope: store.list_scans(
            scope, qr_id=request.args.get('qrId'), target=request.args.get('target'),
            limit=arg_int('limit', 100)))

    # ---------- 现场照片 ----------
    @app.get('/api/field-ops/photos')
    def field_photos():
        return call('device:read', lambda scope: store.list_photos(
            scope, related_type=request.args.get('relatedType'),
            related_id=request.args.get('relatedId'),
            include_deleted=request.args.get('includeDeleted') == '1' and
            accounts.is_admin(current()),
            limit=arg_int('limit', 200)))

    @app.post('/api/field-ops/photos')
    def field_photo_upload():
        return call('field:manage', lambda scope: store.add_photo(body(), scope))

    @app.delete('/api/field-ops/photos/<photo_id>')
    def field_photo_delete(photo_id):
        return call('field:manage', lambda scope: store.delete_photo(photo_id, scope))

    def _file_response(photo_id, thumb):
        def read(scope):
            data, mime, filename = store.photo_bytes(photo_id, scope, thumb=thumb)
            return Response(data, mimetype=mime,
                            headers={'Content-Disposition': f'inline; filename="{filename}"',
                                     'Cache-Control': 'private, no-store'})
        return call('device:read', read)

    @app.get('/api/field-ops/photos/<photo_id>/file')
    def field_photo_file(photo_id):
        return _file_response(photo_id, False)

    @app.get('/api/field-ops/photos/<photo_id>/thumb')
    def field_photo_thumb(photo_id):
        return _file_response(photo_id, True)

    # ---------- 巡检计划 ----------
    @app.get('/api/field-ops/inspection/plans')
    def field_plans():
        return call('device:read', lambda scope: store.list_plans(
            scope, region=request.args.get('region'), limit=arg_int('limit', 100, 1, 200)))

    @app.post('/api/field-ops/inspection/plans')
    def field_plan_create():
        return call('field:manage', lambda scope: store.create_plan(body(), scope))

    @app.delete('/api/field-ops/inspection/plans/<plan_id>')
    def field_plan_delete(plan_id):
        return call('field:manage', lambda scope: store.delete_plan(plan_id, scope))

    # ---------- 巡检任务 ----------
    @app.get('/api/field-ops/inspection/tasks')
    def field_tasks():
        return call('device:read', lambda scope: store.list_tasks(
            scope, status=request.args.get('status'), region=request.args.get('region'),
            assignee=request.args.get('assignee'), limit=arg_int('limit', 100, 1, 200)))

    @app.post('/api/field-ops/inspection/tasks')
    def field_task_create():
        return call('field:manage', lambda scope: store.create_task(body(), scope))

    @app.get('/api/field-ops/inspection/tasks/<task_id>')
    def field_task_detail(task_id):
        def detail(scope):
            task = store.get_task(task_id, scope)
            task['progress'] = store.task_progress(task_id, scope)
            return task
        return call('device:read', detail)

    @app.post('/api/field-ops/inspection/tasks/<task_id>/state')
    def field_task_state(task_id):
        data = body()
        return call('field:manage', lambda scope: store.update_task_state(
            task_id, data.get('action'), scope, note=data.get('note') or ''))

    @app.post('/api/field-ops/inspection/tasks/<task_id>/items/<item_id>')
    def field_item_update(task_id, item_id):
        return call('field:manage', lambda scope: store.update_item(
            task_id, item_id, body(), scope))

    @app.get('/api/field-ops/inspection/tasks/<task_id>/export.csv')
    def field_task_csv(task_id):
        def export(scope):
            data = store.export_csv(task_id, scope)
            return Response(data, mimetype='text/csv; charset=utf-8',
                            headers={'Content-Disposition':
                                     f'attachment; filename=inspection-{task_id}.csv'})
        return call('report:export', export)

    @app.get('/api/field-ops/inspection/tasks/<task_id>/export.pdf')
    def field_task_pdf(task_id):
        def export(scope):
            data = store.export_pdf(task_id, scope)
            return Response(data, mimetype='application/pdf',
                            headers={'Content-Disposition':
                                     f'inline; filename=inspection-{task_id}.pdf'})
        return call('report:export', export)

    return store
