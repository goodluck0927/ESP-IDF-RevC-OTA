import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { crc16, appendCrc, verifyCrc, fromHex, toHex } from './index.mjs';

const vectors = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8'));

const DESIGN_DOC_SECTION_53 = {
  light1Read: '01 03 00 0A 00 01 A4 08',
  light2Read: '03 03 00 0A 00 01 A5 EA',
  co2Read: '01 03 00 00 00 01 84 0A',
  airRead: '02 03 00 00 00 02 C4 38',
  soilRead: '04 03 00 02 00 02 65 9E',
  mtRange: '01 42 00 45 00 01 A9 D0',
  mtCorrection: '01 42 00 44 00 01 F8 10',
};

function reflect(value, width) {
  let out = 0;
  for (let i = 0; i < width; i++) out = (out << 1) | ((value >>> i) & 1);
  return out & ((1 << width) - 1);
}

function crc16Independent(bytes) {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= reflect(byte, 8) << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return reflect(crc, 16);
}

function wireCrc(frame) {
  return frame[frame.length - 2] | (frame[frame.length - 1] << 8);
}

test('design doc request vectors pin crc16 against independent wire bytes', () => {
  for (const [key, designHex] of Object.entries(DESIGN_DOC_SECTION_53)) {
    assert.equal(vectors.designRequests[key], designHex, `fixture drifted from design doc vector ${key}`);
    const frame = fromHex(designHex);
    assert.equal(crc16(frame.subarray(0, -2)), wireCrc(frame), `crc16 mismatch on design vector ${key}`);
    assert.equal(crc16Independent(frame.subarray(0, -2)), wireCrc(frame), `independent crc mismatch on design vector ${key}`);
  }
});

test('known third-party Modbus frame agrees with both CRC paths', () => {
  const frame = fromHex('01 04 02 FF FF B8 80');
  assert.equal(crc16(frame.subarray(0, -2)), 0x80b8);
  assert.equal(crc16Independent(frame.subarray(0, -2)), 0x80b8);
});

test('every pinned fixture frame is CRC-valid under the independent algorithm', () => {
  const pinned = [
    ...Object.values(vectors.designRequests),
    ...Object.values(vectors.requests),
    ...Object.values(vectors.responses),
  ];
  assert.ok(pinned.length >= 25);
  for (const hexText of pinned) {
    const frame = fromHex(hexText);
    assert.equal(crc16Independent(frame.subarray(0, -2)), wireCrc(frame), `independent CRC rejects fixture frame ${hexText}`);
    assert.ok(verifyCrc(frame), `verifyCrc rejects fixture frame ${hexText}`);
  }
});

test('independent CRC agrees with implementation on a deterministic sweep', () => {
  let seed = 20261118;
  const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
  for (let round = 0; round < 500; round++) {
    const length = 1 + (next() % 24);
    const bytes = Uint8Array.from({ length }, () => next() & 0xff);
    assert.equal(crc16(bytes), crc16Independent(bytes));
  }
});

test('appendCrc and verifyCrc round-trip and reject single-bit corruption', () => {
  for (const hexText of Object.values(vectors.responses)) {
    const frame = fromHex(hexText);
    const payload = frame.subarray(0, -2);
    const rebuilt = appendCrc(payload);
    assert.equal(toHex(rebuilt), hexText);
    assert.ok(verifyCrc(rebuilt));
    for (let i = 0; i < frame.length; i++) {
      for (let bit = 0; bit < 8; bit++) {
        const corrupted = frame.slice();
        corrupted[i] ^= 1 << bit;
        assert.equal(verifyCrc(corrupted), false, `corrupted frame still verifies: i=${i} bit=${bit}`);
      }
    }
  }
});

test('verifyCrc rejects undersized frames', () => {
  assert.equal(verifyCrc(new Uint8Array(0)), false);
  assert.equal(verifyCrc(new Uint8Array([0x01])), false);
  assert.equal(verifyCrc(new Uint8Array([0x01, 0x03])), false);
});
