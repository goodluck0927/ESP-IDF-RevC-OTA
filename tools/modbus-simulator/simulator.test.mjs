import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createSimulator,
  DEFAULT_ENDPOINTS,
  appendCrc,
  verifyCrc,
  fromHex,
  toHex,
  MAX_FIRST_BYTE_MS,
  SLOW_FIRST_BYTE_MS,
  LATE_FIRST_BYTE_MS,
  DEFAULT_RESPONSE_TIMEOUT_MS,
} from './index.mjs';

const vectors = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8'));

const BAUD = 9600;
const TURNAROUND = {
  'light-1': 5,
  'light-2': 9,
  'air-th': 4,
  'co2-1': 16,
  'soil-th': 22,
};
const word = (frame, index) => (frame[index] << 8) | frame[index + 1];
const int16 = (value) => (value >= 0x8000 ? value - 0x10000 : value);
const completeMsFormula = (firstByteMs, frame) => firstByteMs + frame.length * (10 * 1000) / BAUD;

function expectNormalResult(result, endpointId, driver, expectedHex, turnaroundMs) {
  assert.equal(result.status, 'ok');
  assert.equal(result.reason, null);
  assert.equal(result.endpoint.id, endpointId);
  assert.equal(result.endpoint.driver, driver);
  assert.equal(result.exception, null);
  assert.equal(result.fault, 'none');
  assert.equal(result.timing, 'normal');
  assert.equal(result.synthetic, true);
  assert.equal(toHex(result.response), expectedHex);
  assert.ok(verifyCrc(result.response));
  assert.equal(result.delayMs, turnaroundMs);
  assert.ok(Math.abs(result.completeMs - completeMsFormula(turnaroundMs, result.response)) < 1e-9);
  assert.equal(result.slow, false);
  assert.equal(result.late, false);
  assert.equal(result.boundedMaxMs, MAX_FIRST_BYTE_MS);
}

test('five design endpoints answer with frozen fixture frames', () => {
  const sim = createSimulator();
  const cases = [
    ['light-1', 'J9', vectors.designRequests.light1Read, vectors.responses.light1Read, 'mt_light'],
    ['light-2', 'J9', vectors.designRequests.light2Read, vectors.responses.light2Read, 'mt_light'],
    ['air-th', 'J11', vectors.designRequests.airRead, vectors.responses.airRead, 'tastek_th'],
    ['co2-1', 'J11', vectors.designRequests.co2Read, vectors.responses.co2Read, 'co2_u16_candidate'],
    ['soil-th', 'J11', vectors.designRequests.soilRead, vectors.responses.soilRead, 'mt40_soil_candidate'],
  ];
  for (const [id, port, requestHex, responseHex, driver] of cases) {
    const result = sim.respond({ port, baudrate: BAUD, request: fromHex(requestHex) });
    expectNormalResult(result, id, driver, responseHex, TURNAROUND[id]);
    assert.deepEqual(result.echo, { port, baudrate: BAUD, address: fromHex(requestHex)[0] });
  }
});

test('MT FC42 range and correction are per endpoint and never scale the reading', () => {
  const sim = createSimulator();
  const range1 = sim.respond({ port: 'J9', baudrate: BAUD, request: fromHex(vectors.designRequests.mtRange) });
  const corr1 = sim.respond({ port: 'J9', baudrate: BAUD, request: fromHex(vectors.designRequests.mtCorrection) });
  const range2 = sim.respond({ port: 'J9', baudrate: BAUD, request: fromHex(vectors.requests.light2MtRange) });
  const corr2 = sim.respond({ port: 'J9', baudrate: BAUD, request: fromHex(vectors.requests.light2MtCorrection) });
  assert.equal(toHex(range1.response), vectors.responses.light1MtRange);
  assert.equal(toHex(corr1.response), vectors.responses.light1MtCorrection);
  assert.equal(toHex(range2.response), vectors.responses.light2MtRange);
  assert.equal(toHex(corr2.response), vectors.responses.light2MtCorrection);
  assert.equal(word(range1.response, 4), 0x0031);
  assert.equal(word(range2.response, 4), 0x0030);
  assert.equal(word(corr1.response, 4), 1200);
  assert.equal(word(corr2.response, 4), 650);
  assert.equal(range1.response[2], 0x00);
  assert.equal(range1.response[3], 0x45);
  assert.equal(corr1.response[3], 0x44);
  assert.notEqual(toHex(range1.response), toHex(range2.response));
  assert.notEqual(toHex(corr1.response), toHex(corr2.response));

  const read1 = sim.respond({ port: 'J9', baudrate: BAUD, request: fromHex(vectors.designRequests.light1Read) });
  const read2 = sim.respond({ port: 'J9', baudrate: BAUD, request: fromHex(vectors.designRequests.light2Read) });
  assert.equal(word(read1.response, 3), 300, 'light-1 raw reading must stay raw regardless of range 0x31');
  assert.equal(word(read2.response, 3), 3600, 'light-2 raw reading must stay raw regardless of range 0x30');
  assert.equal(word(read1.response, 3) * 10, 3000, 'lx scaling is the driver job, not the simulator');
  assert.notEqual(word(read1.response, 3), word(read2.response, 3));
});

test('address 1 on J9 and address 1 on J11 are isolated channels', () => {
  const sim = createSimulator();
  const co2Request = fromHex(vectors.designRequests.co2Read);
  const lightRequest = fromHex(vectors.designRequests.light1Read);

  const co2OnJ11 = sim.respond({ port: 'J11', baudrate: BAUD, request: co2Request });
  const co2OnJ9 = sim.respond({ port: 'J9', baudrate: BAUD, request: co2Request });
  assert.equal(co2OnJ11.status, 'ok');
  assert.equal(toHex(co2OnJ11.response), vectors.responses.co2Read);
  assert.equal(co2OnJ11.endpoint.id, 'co2-1');
  assert.equal(co2OnJ9.status, 'ok');
  assert.equal(co2OnJ9.endpoint.id, 'light-1');
  assert.equal(co2OnJ9.exception.code, 0x02, 'J9 address 1 is an mt_light device and has no 0x0000 window');
  assert.equal(toHex(co2OnJ9.response), vectors.responses.exceptionFc03Light1);
  assert.notEqual(toHex(co2OnJ11.response), toHex(co2OnJ9.response));

  const lightOnJ9 = sim.respond({ port: 'J9', baudrate: BAUD, request: lightRequest });
  const lightOnJ11 = sim.respond({ port: 'J11', baudrate: BAUD, request: lightRequest });
  assert.equal(lightOnJ9.status, 'ok');
  assert.equal(toHex(lightOnJ9.response), vectors.responses.light1Read);
  assert.equal(lightOnJ11.endpoint.id, 'co2-1');
  assert.equal(lightOnJ11.exception.code, 0x02, 'J11 address 1 is the CO2 candidate and has no 0x000A window');
  assert.equal(toHex(lightOnJ11.response), vectors.responses.exceptionFc03Co2);
  assert.notEqual(toHex(lightOnJ9.response), toHex(lightOnJ11.response));
});

test('unknown port, baudrate or address stays silent', () => {
  const sim = createSimulator();
  const cases = [
    ['J7', BAUD, vectors.designRequests.light1Read],
    ['j9', BAUD, vectors.designRequests.light1Read],
    ['J9', 4800, vectors.designRequests.light1Read],
    ['J11', 19200, vectors.designRequests.airRead],
    ['J9', BAUD, vectors.designRequests.airRead],
    ['J11', BAUD, vectors.designRequests.light2Read],
    ['J11', BAUD, toHex(appendCrc(fromHex('05 03 00 00 00 01')))],
    ['J9', BAUD, toHex(appendCrc(fromHex('00 03 00 0A 00 01')))],
  ];
  for (const [port, baud, requestHex] of cases) {
    const result = sim.respond({ port, baudrate: baud, request: fromHex(requestHex) });
    assert.equal(result.status, 'no-response', `${port}@${baud} ${requestHex}`);
    assert.equal(result.reason, 'no-endpoint');
    assert.equal(result.response, null);
    assert.equal(result.delayMs, null);
    assert.equal(result.completeMs, null);
    assert.equal(result.endpoint, null);
    assert.equal(result.exception, null);
  }
});

test('invalid requests never produce response bytes', () => {
  const sim = createSimulator();
  const badCrcLo = fromHex('01 03 00 0A 00 01 A4 09');
  const staleCrc = fromHex(vectors.designRequests.airRead).slice();
  staleCrc[3] = 0x01;
  const cases = [
    ['J9', badCrcLo, 'bad-request-crc'],
    ['J11', staleCrc, 'bad-request-crc'],
    ['J9', fromHex('01 03 00'), 'request-too-short'],
    ['J11', new Uint8Array(0), 'request-too-short'],
    ['J11', appendCrc(fromHex('02 03')), 'unsupported-frame-length'],
    ['J11', fromHex(vectors.requests.fc10WriteAir), 'unsupported-frame-length'],
    ['J9', fromHex(vectors.requests.fc10WriteAir), 'no-endpoint'],
  ];
  for (const [port, request, reason] of cases) {
    const result = sim.respond({ port, baudrate: BAUD, request });
    assert.equal(result.status, 'no-response', `${port} ${toHex(request)}`);
    assert.equal(result.reason, reason, `${port} ${toHex(request)}`);
    assert.equal(result.response, null, `${port} ${toHex(request)}`);
  }
});

test('writes are refused with exception 01 and never mutate readings', () => {
  const sim = createSimulator();
  const before = sim.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.designRequests.airRead) });
  assert.equal(toHex(before.response), vectors.responses.airRead);

  const fc06 = sim.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.requests.fc06WriteAir) });
  assert.equal(fc06.status, 'ok');
  assert.deepEqual(fc06.exception, { functionCode: 0x06, code: 0x01 });
  assert.equal(toHex(fc06.response), vectors.responses.exceptionFc06Air);
  assert.equal(fc06.response[1], 0x86);
  assert.equal(fc06.response[2], 0x01);

  const fc05 = sim.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.requests.fc05WriteAir) });
  assert.equal(toHex(fc05.response), vectors.responses.exceptionFc05Air);
  assert.equal(fc05.exception.code, 0x01);

  const fc10 = sim.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.requests.fc10WriteAir) });
  assert.equal(fc10.status, 'no-response');
  assert.equal(fc10.reason, 'unsupported-frame-length');

  const after = sim.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.designRequests.airRead) });
  assert.equal(toHex(after.response), vectors.responses.airRead);
  assert.deepEqual(after.response, before.response);
});

test('out-of-map reads produce valid Modbus exception frames', () => {
  const sim = createSimulator();
  const soilCount1 = sim.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.requests.soilReadCount1) });
  assert.equal(toHex(soilCount1.response), vectors.responses.exceptionFc03SoilCount1);
  assert.deepEqual(soilCount1.exception, { functionCode: 0x03, code: 0x02 });

  const count0 = sim.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.requests.fc03Count0Air) });
  assert.equal(toHex(count0.response), vectors.responses.exceptionFc03Count0Air);
  assert.deepEqual(count0.exception, { functionCode: 0x03, code: 0x03 });

  const fc42Count2 = sim.respond({ port: 'J9', baudrate: BAUD, request: fromHex(vectors.requests.fc42Count2Light1) });
  assert.equal(toHex(fc42Count2.response), vectors.responses.exceptionFc42Count2Light1);
  assert.deepEqual(fc42Count2.exception, { functionCode: 0x42, code: 0x03 });

  const fc42Unknown = sim.respond({ port: 'J9', baudrate: BAUD, request: fromHex(vectors.requests.fc42UnknownRegisterLight1) });
  assert.equal(toHex(fc42Unknown.response), vectors.responses.exceptionFc42UnknownRegisterLight1);
  assert.deepEqual(fc42Unknown.exception, { functionCode: 0x42, code: 0x02 });

  const fc42OnAir = sim.respond({ port: 'J11', baudrate: BAUD, request: appendCrc(fromHex('02 42 00 45 00 01')) });
  assert.equal(toHex(fc42OnAir.response), vectors.responses.exceptionFc42Air);
  assert.deepEqual(fc42OnAir.exception, { functionCode: 0x42, code: 0x01 });

  for (const result of [soilCount1, count0, fc42Count2, fc42Unknown, fc42OnAir]) {
    assert.equal(result.status, 'ok');
    assert.equal(result.response.length, 5);
    assert.ok(verifyCrc(result.response));
    assert.equal(result.response[1] & 0x80, 0x80);
  }
});

test('fault injection: silent, bad-crc, short, exception', () => {
  const sim = createSimulator({
    endpoints: {
      'co2-1': { fault: 'silent' },
      'light-1': { fault: 'bad-crc' },
      'air-th': { fault: 'short' },
      'soil-th': { fault: 'exception', exceptionCode: 0x04 },
    },
  });

  const silent = sim.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.designRequests.co2Read) });
  assert.equal(silent.status, 'no-response');
  assert.equal(silent.reason, 'silent-fault');
  assert.equal(silent.response, null);
  assert.equal(silent.delayMs, null);
  assert.equal(silent.fault, 'silent');

  const badCrc = sim.respond({ port: 'J9', baudrate: BAUD, request: fromHex(vectors.designRequests.light1Read) });
  const expected = fromHex(vectors.responses.light1Read).slice();
  expected[expected.length - 2] ^= 0xff;
  assert.equal(toHex(badCrc.response), toHex(expected));
  assert.equal(verifyCrc(badCrc.response), false);
  assert.equal(badCrc.delayMs, TURNAROUND['light-1']);
  assert.equal(badCrc.fault, 'bad-crc');

  const short = sim.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.designRequests.airRead) });
  assert.equal(short.response.length, fromHex(vectors.responses.airRead).length - 3);
  assert.equal(toHex(short.response), '02 03 04 02 62 01');
  assert.equal(verifyCrc(short.response), false);
  assert.equal(short.fault, 'short');

  const exc = sim.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.designRequests.soilRead) });
  assert.equal(toHex(exc.response), vectors.responses.exceptionSlaveFailureSoil);
  assert.deepEqual(exc.exception, { functionCode: 0x03, code: 0x04 });
  assert.ok(verifyCrc(exc.response));
  assert.equal(exc.delayMs, TURNAROUND['soil-th']);

  const untouched = sim.respond({ port: 'J9', baudrate: BAUD, request: fromHex(vectors.designRequests.light2Read) });
  assert.equal(toHex(untouched.response), vectors.responses.light2Read);
});

test('timing metadata is deterministic, bounded and flagged', () => {
  const sim = createSimulator({
    endpoints: {
      'soil-th': { timing: 'slow' },
      'co2-1': { timing: 'late' },
      'air-th': { timing: 250 },
    },
  });
  const soil = sim.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.designRequests.soilRead) });
  assert.equal(soil.delayMs, SLOW_FIRST_BYTE_MS);
  assert.equal(soil.slow, true);
  assert.equal(soil.late, false);
  assert.ok(soil.delayMs < DEFAULT_RESPONSE_TIMEOUT_MS);
  assert.ok(Math.abs(soil.completeMs - completeMsFormula(SLOW_FIRST_BYTE_MS, soil.response)) < 1e-9);

  const co2 = sim.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.designRequests.co2Read) });
  assert.equal(co2.delayMs, LATE_FIRST_BYTE_MS);
  assert.equal(co2.slow, true);
  assert.equal(co2.late, true);
  assert.ok(co2.delayMs > DEFAULT_RESPONSE_TIMEOUT_MS, 'late fixture must exceed the 300 ms default timeout');
  assert.ok(co2.delayMs <= co2.boundedMaxMs);
  assert.equal(toHex(co2.response), vectors.responses.co2Read, 'timing changes delay metadata only, not bytes');

  const air = sim.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.designRequests.airRead) });
  assert.equal(air.delayMs, 250);
  assert.equal(air.slow, true);

  const clamped = createSimulator({ endpoints: { 'light-2': { timing: 99999 } } });
  const light2 = clamped.respond({ port: 'J9', baudrate: BAUD, request: fromHex(vectors.designRequests.light2Read) });
  assert.equal(light2.delayMs, MAX_FIRST_BYTE_MS);

  const zero = createSimulator({ endpoints: { 'light-2': { timing: -50 } } });
  assert.equal(zero.respond({ port: 'J9', baudrate: BAUD, request: fromHex(vectors.designRequests.light2Read) }).delayMs, 0);

  const fast = sim.respond({ port: 'J9', baudrate: BAUD, request: fromHex(vectors.designRequests.light1Read) });
  assert.equal(fast.delayMs, TURNAROUND['light-1']);
  assert.equal(fast.slow, false);
  assert.equal(fast.late, false);
});

test('late flag follows the 300 ms full-response deadline, not the first byte', () => {
  const straddle = createSimulator({ endpoints: { 'light-1': { timing: 295 } } });
  const result = straddle.respond({ port: 'J9', baudrate: BAUD, request: fromHex(vectors.designRequests.light1Read) });
  assert.equal(result.delayMs, 295);
  assert.ok(result.delayMs < DEFAULT_RESPONSE_TIMEOUT_MS, 'first byte still before the 300 ms deadline');
  assert.ok(Math.abs(result.completeMs - 302.2916666666667) < 1e-9);
  assert.ok(result.completeMs > DEFAULT_RESPONSE_TIMEOUT_MS, 'frame completion must land after the 300 ms deadline');
  assert.equal(result.late, true, 'first byte 295 ms with completion 302.29 ms must count as late');
  assert.equal(result.slow, true);

  const exact = createSimulator({ endpoints: { 'air-th': { timing: 290.625 } } });
  const exactResult = exact.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.designRequests.airRead) });
  assert.equal(exactResult.delayMs, 290.625);
  assert.equal(exactResult.completeMs, 300, '9-byte air frame at 290.625 ms first byte completes exactly at the deadline');
  assert.equal(exactResult.late, false, 'completion exactly at the 300 ms deadline is not late');
  assert.equal(exactResult.slow, true);

  const below = createSimulator({ endpoints: { 'air-th': { timing: 290 } } });
  const belowResult = below.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.designRequests.airRead) });
  assert.ok(Math.abs(belowResult.completeMs - 299.375) < 1e-9);
  assert.equal(belowResult.late, false);

  const firstBytePast = createSimulator({ endpoints: { 'co2-1': { timing: LATE_FIRST_BYTE_MS } } });
  const past = firstBytePast.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.designRequests.co2Read) });
  assert.ok(past.delayMs > DEFAULT_RESPONSE_TIMEOUT_MS);
  assert.ok(past.completeMs > DEFAULT_RESPONSE_TIMEOUT_MS);
  assert.equal(past.late, true);
});

test('identical requests return identical results every time', () => {
  const simA = createSimulator();
  const simB = createSimulator();
  const request = fromHex(vectors.designRequests.airRead);
  const first = simA.respond({ port: 'J11', baudrate: BAUD, request });
  for (let i = 0; i < 3; i++) {
    const repeat = simA.respond({ port: 'J11', baudrate: BAUD, request });
    assert.deepEqual(repeat, first);
  }
  assert.deepEqual(simB.respond({ port: 'J11', baudrate: BAUD, request }), first);
});

test('soil fixture carries a deterministic negative temperature', () => {
  const sim = createSimulator();
  const result = sim.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.designRequests.soilRead) });
  const moisture = word(result.response, 3);
  const temperature = int16(word(result.response, 5));
  assert.equal(moisture, 450);
  assert.equal(moisture / 10, 45.0);
  assert.equal(temperature, -123);
  assert.equal(temperature / 10, -12.3);
  assert.ok(temperature / 10 >= -40 && temperature / 10 <= 80, 'synthetic negative temperature stays inside the protection range');
  assert.equal(result.synthetic, true, 'simulator data must be distinguishable from hardware confirmation');
});

test('out-of-range humidity fixture decodes beyond the protection range', () => {
  const sim = createSimulator({ endpoints: { 'air-th': { values: { humidityTenths: 3700 } } } });
  const result = sim.respond({ port: 'J11', baudrate: BAUD, request: fromHex(vectors.designRequests.airRead) });
  assert.equal(toHex(result.response), vectors.responses.airReadOutOfRange);
  const humidity = word(result.response, 3);
  assert.equal(humidity, 3700);
  assert.ok(humidity / 10 > 100, '370.0 %RH exceeds the 0-100 %RH protection range and must be marked invalid by drivers');
  assert.equal(int16(word(result.response, 5)), 257);
  assert.equal(result.synthetic, true);
});

test('default catalog matches the design endpoint plan', () => {
  assert.equal(DEFAULT_ENDPOINTS.length, 5);
  const keys = DEFAULT_ENDPOINTS.map((e) => `${e.port}/${e.baudrate}/${e.address}`);
  assert.equal(new Set(keys).size, 5);
  assert.deepEqual(keys.sort(), ['J11/9600/1', 'J11/9600/2', 'J11/9600/4', 'J9/9600/1', 'J9/9600/3']);
  const lights = DEFAULT_ENDPOINTS.filter((e) => e.driver === 'mt_light');
  assert.equal(lights.length, 2);
  assert.deepEqual(lights.map((e) => e.values.range).sort(), [0x0030, 0x0031]);
  for (const light of lights) {
    assert.ok(light.values.correction >= 500 && light.values.correction <= 1500);
  }
  assert.notEqual(lights[0].values.correction, lights[1].values.correction);
  const sim = createSimulator();
  assert.equal(sim.endpoints.length, 5);
  assert.deepEqual(
    sim.endpoints.map((e) => e.id).sort(),
    ['air-th', 'co2-1', 'light-1', 'light-2', 'soil-th'],
  );
});

test('configuration is validated eagerly', () => {
  assert.throws(() => createSimulator({ endpoints: { 'light-9': { fault: 'silent' } } }), /unknown endpoint id/);
  assert.throws(() => createSimulator({ endpoints: { 'light-1': { fault: 'explode' } } }), /invalid fault/);
  assert.throws(() => createSimulator({ endpoints: { 'light-1': { timing: 'whenever' } } }), /invalid timing/);
  assert.throws(() => createSimulator({ endpoints: { 'light-1': { timing: Number.NaN } } }), /invalid timing/);
  assert.throws(() => createSimulator({ endpoints: { 'light-1': { exceptionCode: 0 } } }), /exceptionCode/);
  assert.throws(() => createSimulator({ endpoints: { 'light-1': { values: { range: 0x0032 } } } }), /invalid value/);
  assert.throws(() => createSimulator({ endpoints: { 'light-1': { values: { correction: 499 } } } }), /invalid value/);
  assert.throws(() => createSimulator({ endpoints: { 'light-1': { values: { correction: 1501 } } } }), /invalid value/);
  assert.throws(() => createSimulator({ endpoints: { 'co2-1': { values: { ppm: 70000 } } } }), /invalid value/);
  assert.throws(() => createSimulator({ endpoints: { 'air-th': { values: { humidityTenths: 12.5 } } } }), /invalid value/);
  assert.throws(() => createSimulator({ endpoints: { 'soil-th': { values: { moisture: 10 } } } }), /unknown value key/);
  assert.throws(() => createSimulator({ endpoints: { 'soil-th': { surprise: 1 } } }), /unknown option/);
  assert.throws(() => createSimulator({ nope: true }), /unknown config key/);
});

test('respond validates its arguments', () => {
  const sim = createSimulator();
  assert.throws(() => sim.respond({ baudrate: BAUD, request: fromHex('01 03 00 0A 00 01 A4 08') }), /port/);
  assert.throws(() => sim.respond({ port: 'J9', baudrate: 0, request: new Uint8Array(0) }), /baudrate/);
  assert.throws(() => sim.respond({ port: 'J9', baudrate: 9600.5, request: new Uint8Array(0) }), /baudrate/);
  assert.equal(sim.respond({ port: 'J9', baudrate: BAUD }).status, 'no-response');
});
