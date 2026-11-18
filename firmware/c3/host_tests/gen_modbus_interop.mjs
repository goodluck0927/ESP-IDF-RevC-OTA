import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createSimulator, fromHex } from '../../../tools/modbus-simulator/index.mjs';

const out = process.argv[2];
if (!out) throw new Error('usage: node gen_modbus_interop.mjs <generated-header>');

const vectors = JSON.parse(readFileSync(new URL('../../../tools/modbus-simulator/vectors.json', import.meta.url), 'utf8'));
const requests = { ...vectors.designRequests, ...vectors.requests };
const sim = createSimulator();
const lines = ['/* Generated synthetic RTU frames. Do not edit. */'];

function bytes(name, data) {
  const literals = Array.from(data, byte => '0x' + byte.toString(16).padStart(2, '0'));
  lines.push('static const uint8_t ' + name + '[] = { ' + literals.join(', ') + ' };');
}

function frame(name, port, requestKey, endpointId, options) {
  const request = fromHex(requests[requestKey]);
  const producer = options ? createSimulator({ endpoints: { [endpointId]: options } }) : sim;
  const result = producer.respond({ port, baudrate: vectors.baudrate, request });
  assert.equal(result.status, 'ok', name);
  assert.equal(result.synthetic, true, name);
  assert.equal(result.endpoint.id, endpointId, name);
  if (!options) bytes(name + '_req', request);
  bytes(name + '_rsp', result.response);
}

frame('light1', 'J9', 'light1Read', 'light-1');
frame('light1_range', 'J9', 'mtRange', 'light-1');
frame('light1_correction', 'J9', 'mtCorrection', 'light-1');
frame('light2', 'J9', 'light2Read', 'light-2');
frame('light2_range', 'J9', 'light2MtRange', 'light-2');
frame('light2_correction', 'J9', 'light2MtCorrection', 'light-2');
frame('co2', 'J11', 'co2Read', 'co2-1');
frame('air', 'J11', 'airRead', 'air-th');
frame('soil', 'J11', 'soilRead', 'soil-th');
frame('bad_crc', 'J9', 'light1Read', 'light-1', { fault: 'bad-crc' });
frame('short_frame', 'J9', 'light1Read', 'light-1', { fault: 'short' });
frame('exception', 'J9', 'light1Read', 'light-1', { fault: 'exception', exceptionCode: 4 });
frame('bad_rh', 'J11', 'airRead', 'air-th', { values: { humidityTenths: 3700 } });

writeFileSync(out, lines.join('\n') + '\n', 'utf8');
