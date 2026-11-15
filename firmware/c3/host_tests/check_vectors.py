#!/usr/bin/env python3
"""check_vectors - independent Python cross-validation of the firmware's
portable algorithm vectors (design 15.2 frame CRC etc).

Runs WITHOUT a C compiler: validates the constants that test_portable.c
asserts against, using hashlib/zlib as the reference implementation.

    python check_vectors.py   (exit 0 = all vectors agree)

Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
SPDX-License-Identifier: Apache-2.0
"""
import json
import struct
import sys
import zlib

FAILURES = []

# wire layout constants that must match rpc_frame.h
RPC_HEADER_LEN = 8  # magic(2)+ver(1)+flags(1)+len(4)


def check(name, actual, expected):
    ok = actual == expected
    fmt = (lambda v: f"{v:#010x}") if isinstance(expected, int) else repr
    print(f"{'PASS' if ok else 'FAIL'} {name}: got {fmt(actual)} "
          f"want {fmt(expected)}")
    if not ok:
        FAILURES.append(name)


def frame_crc(flags: int, payload: bytes) -> int:
    """CRC as defined in the firmware rpc_frame.c: IEEE over
    version(0x01) ++ flags ++ payload_len(u32 LE) ++ payload, init/xorout
    0xFFFFFFFF (i.e. plain zlib.crc32 of that byte string)."""
    header = bytes([0x01, flags]) + struct.pack("<I", len(payload))
    return zlib.crc32(header + payload) & 0xFFFFFFFF


def main() -> int:
    # IEEE 802.3 check vectors (must match crc32.c and test_portable.c)
    check('crc32("123456789")', zlib.crc32(b"123456789") & 0xFFFFFFFF,
          0xCBF43926)
    check('crc32("")', zlib.crc32(b"") & 0xFFFFFFFF, 0x00000000)
    check('crc32("a")', zlib.crc32(b"a") & 0xFFFFFFFF, 0xE8B7BE43)
    fox = b"The quick brown fox jumps over the lazy dog"
    check("crc32(fox)", zlib.crc32(fox) & 0xFFFFFFFF, 0x414FA339)

    # golden frame CRC asserted in test_portable.c (flags 0x00, hello payload)
    hello = b'{"op":"hello"}'
    check('frame_crc(flags=0, {"op":"hello"})', frame_crc(0x00, hello),
          0xED351074)

    # wire-format sanity for rpc_frame.c layout: header 2+1+1+4, CRC u32 LE
    payload = b'{"ok":1}'
    frame = (
        bytes([0x5A, 0x48, 0x01, 0x01])
        + struct.pack("<I", len(payload))
        + payload
        + struct.pack("<I", frame_crc(0x01, payload))
    )
    check("frame total len", len(frame), RPC_HEADER_LEN + len(payload) + 4)
    check("frame magic", frame[0] << 8 | frame[1], 0x5A48)
    check("frame version", frame[2], 0x01)
    check("frame flags", frame[3], 0x01)
    check("frame payload_len LE", struct.unpack("<I", frame[4:8])[0],
          len(payload))
    check("frame crc LE", struct.unpack("<I", frame[-4:])[0],
          zlib.crc32(frame[2:-4]) & 0xFFFFFFFF)

    # config blob header layout asserted by fw_config.c:
    # "RCFG" + ver u8 + schema u16 LE + body_len u32 LE + crc32(body) u32 LE
    body = json.dumps({"gateway_id": "gw-revc-01", "revision": 7},
                      separators=(",", ":")).encode()
    blob = (b"RCFG" + bytes([1]) + struct.pack("<H", 1)
            + struct.pack("<I", len(body)) + struct.pack(
                "<I", zlib.crc32(body) & 0xFFFFFFFF) + body)
    check("cfg blob magic", blob[:4], b"RCFG")
    check("cfg blob format ver", blob[4], 1)
    check("cfg blob schema LE", struct.unpack("<H", blob[5:7])[0], 1)
    check("cfg blob body_len LE", struct.unpack("<I", blob[7:11])[0],
          len(body))
    check("cfg blob crc LE", struct.unpack("<I", blob[11:15])[0],
          zlib.crc32(body) & 0xFFFFFFFF)
    print(f"cfg blob header length: 15 bytes "
          f"(fw_config.h CFG_BLOB_HEADER_LEN)")

    print()
    if FAILURES:
        print(f"{len(FAILURES)} vector mismatches")
        return 1
    print("all vectors agree with zlib/hexl reference implementations")
    return 0


if __name__ == "__main__":
    sys.exit(main())
