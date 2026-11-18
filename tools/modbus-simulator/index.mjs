export const BITS_PER_CHAR = 10;
export const DEFAULT_RESPONSE_TIMEOUT_MS = 300;
export const MAX_FIRST_BYTE_MS = 2000;
export const SLOW_MARK_MS = 100;
export const SLOW_FIRST_BYTE_MS = 180;
export const LATE_FIRST_BYTE_MS = 420;

export const FAULTS = ['none', 'silent', 'bad-crc', 'short', 'exception'];
export const TIMINGS = ['normal', 'slow', 'late'];

export const DEFAULT_ENDPOINTS = Object.freeze([
  Object.freeze({
    id: 'light-1',
    port: 'J9',
    baudrate: 9600,
    address: 1,
    driver: 'mt_light',
    turnaroundMs: 5,
    values: Object.freeze({ measurement: 300, range: 0x0031, correction: 1200 }),
  }),
  Object.freeze({
    id: 'light-2',
    port: 'J9',
    baudrate: 9600,
    address: 3,
    driver: 'mt_light',
    turnaroundMs: 9,
    values: Object.freeze({ measurement: 3600, range: 0x0030, correction: 650 }),
  }),
  Object.freeze({
    id: 'air-th',
    port: 'J11',
    baudrate: 9600,
    address: 2,
    driver: 'tastek_th',
    turnaroundMs: 4,
    values: Object.freeze({ humidityTenths: 610, temperatureTenthsCelsius: 257 }),
  }),
  Object.freeze({
    id: 'co2-1',
    port: 'J11',
    baudrate: 9600,
    address: 1,
    driver: 'co2_u16_candidate',
    turnaroundMs: 16,
    values: Object.freeze({ ppm: 775 }),
  }),
  Object.freeze({
    id: 'soil-th',
    port: 'J11',
    baudrate: 9600,
    address: 4,
    driver: 'mt40_soil_candidate',
    turnaroundMs: 22,
    values: Object.freeze({ moistureTenths: 450, temperatureTenthsCelsius: -123 }),
  }),
]);

const MT_RANGE_REG = 0x0045;
const MT_CORRECTION_REG = 0x0044;
const MT_MEASUREMENT_REG = 0x000a;
const READ_WINDOW_START = {
  mt_light: MT_MEASUREMENT_REG,
  tastek_th: 0x0000,
  co2_u16_candidate: 0x0000,
  mt40_soil_candidate: 0x0002,
};
const DEFAULT_FAULT_EXCEPTION_CODE = 0x04;

const valueRules = {
  mt_light: {
    measurement: (n) => Number.isInteger(n) && n >= 0 && n <= 0xffff,
    range: (n) => n === 0x30 || n === 0x31,
    correction: (n) => Number.isInteger(n) && n >= 500 && n <= 1500,
  },
  tastek_th: {
    humidityTenths: (n) => Number.isInteger(n) && n >= 0 && n <= 0xffff,
    temperatureTenthsCelsius: (n) => Number.isInteger(n) && n >= -32768 && n <= 32767,
  },
  co2_u16_candidate: {
    ppm: (n) => Number.isInteger(n) && n >= 0 && n <= 0xffff,
  },
  mt40_soil_candidate: {
    moistureTenths: (n) => Number.isInteger(n) && n >= 0 && n <= 0xffff,
    temperatureTenthsCelsius: (n) => Number.isInteger(n) && n >= -32768 && n <= 32767,
  },
};

export function crc16(bytes) {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1;
    }
  }
  return crc & 0xffff;
}

export function appendCrc(payload) {
  if (!(payload instanceof Uint8Array)) payload = Uint8Array.from(payload);
  const frame = new Uint8Array(payload.length + 2);
  frame.set(payload);
  const crc = crc16(payload);
  frame[payload.length] = crc & 0xff;
  frame[payload.length + 1] = (crc >> 8) & 0xff;
  return frame;
}

export function verifyCrc(frame) {
  if (!(frame instanceof Uint8Array)) frame = Uint8Array.from(frame);
  if (frame.length < 3) return false;
  const payload = frame.subarray(0, frame.length - 2);
  const wire = frame[frame.length - 2] | (frame[frame.length - 1] << 8);
  return crc16(payload) === wire;
}

export function charTimeMs(baudrate) {
  if (!Number.isFinite(baudrate) || baudrate <= 0) {
    throw new TypeError(`baudrate must be a positive finite number, got ${String(baudrate)}`);
  }
  return (BITS_PER_CHAR * 1000) / baudrate;
}

export function fromHex(text) {
  if (typeof text !== 'string') throw new TypeError('fromHex expects a string');
  const compact = text.replace(/\s+/g, '');
  if (compact.length === 0) return new Uint8Array(0);
  if (!/^[0-9a-fA-F]+$/.test(compact) || compact.length % 2 !== 0) {
    throw new Error(`invalid hex frame: ${text}`);
  }
  const out = new Uint8Array(compact.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(compact.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function toHex(bytes) {
  if (!(bytes instanceof Uint8Array)) bytes = Uint8Array.from(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function cloneEndpoint(endpoint) {
  return { ...endpoint, values: { ...endpoint.values }, fault: 'none', exceptionCode: DEFAULT_FAULT_EXCEPTION_CODE, timing: 'normal' };
}

function validateValues(driver, values) {
  if (values === undefined) return {};
  if (values === null || typeof values !== 'object' || Array.isArray(values)) {
    throw new TypeError(`values for a ${driver} endpoint must be an object`);
  }
  const rules = valueRules[driver];
  const checked = {};
  for (const [key, value] of Object.entries(values)) {
    const rule = rules[key];
    if (!rule) throw new Error(`unknown value key '${key}' for driver ${driver} (known: ${Object.keys(rules).join(', ')})`);
    if (!rule(value)) throw new Error(`invalid value '${key}': ${String(value)} for driver ${driver}`);
    checked[key] = value;
  }
  return checked;
}

function applyEndpointOptions(endpoint, options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError(`options for endpoint ${endpoint.id} must be an object`);
  }
  const known = ['fault', 'exceptionCode', 'timing', 'values'];
  for (const key of Object.keys(options)) {
    if (!known.includes(key)) throw new Error(`unknown option '${key}' for endpoint ${endpoint.id} (known: ${known.join(', ')})`);
  }
  if (options.fault !== undefined) {
    if (!FAULTS.includes(options.fault)) throw new Error(`invalid fault '${String(options.fault)}' (known: ${FAULTS.join(', ')})`);
    endpoint.fault = options.fault;
  }
  if (options.exceptionCode !== undefined) {
    if (!Number.isInteger(options.exceptionCode) || options.exceptionCode < 1 || options.exceptionCode > 127) {
      throw new Error(`exceptionCode must be an integer 1..127, got ${String(options.exceptionCode)}`);
    }
    endpoint.exceptionCode = options.exceptionCode;
  }
  if (options.timing !== undefined) {
    const timing = options.timing;
    const valid = TIMINGS.includes(timing) || (typeof timing === 'number' && Number.isFinite(timing));
    if (!valid) {
      throw new Error(`invalid timing '${String(timing)}' (known: ${TIMINGS.join(', ')} or a finite number 0..${MAX_FIRST_BYTE_MS})`);
    }
    endpoint.timing = timing;
  }
  endpoint.values = { ...endpoint.values, ...validateValues(endpoint.driver, options.values) };
}

function readWindow(endpoint) {
  const values = endpoint.values;
  switch (endpoint.driver) {
    case 'mt_light':
      return { start: MT_MEASUREMENT_REG, words: [values.measurement] };
    case 'tastek_th':
      return { start: READ_WINDOW_START.tastek_th, words: [values.humidityTenths, values.temperatureTenthsCelsius & 0xffff] };
    case 'co2_u16_candidate':
      return { start: READ_WINDOW_START.co2_u16_candidate, words: [values.ppm] };
    case 'mt40_soil_candidate':
      return { start: READ_WINDOW_START.mt40_soil_candidate, words: [values.moistureTenths, values.temperatureTenthsCelsius & 0xffff] };
    default:
      throw new Error(`unknown driver ${endpoint.driver}`);
  }
}

function dataResponse(address, words) {
  const payload = [address, 0x03, words.length * 2];
  for (const word of words) payload.push((word >> 8) & 0xff, word & 0xff);
  return appendCrc(payload);
}

function exceptionResponse(address, functionCode, code) {
  return appendCrc([address, functionCode | 0x80, code]);
}

function mtParamResponse(address, register, value) {
  return appendCrc([address, 0x42, (register >> 8) & 0xff, register & 0xff, (value >> 8) & 0xff, value & 0xff]);
}

function resolveFirstByteMs(endpoint) {
  if (endpoint.timing === 'slow') return SLOW_FIRST_BYTE_MS;
  if (endpoint.timing === 'late') return LATE_FIRST_BYTE_MS;
  if (typeof endpoint.timing === 'number') {
    if (!Number.isFinite(endpoint.timing)) throw new Error(`timing number must be finite, got ${String(endpoint.timing)}`);
    return Math.min(MAX_FIRST_BYTE_MS, Math.max(0, endpoint.timing));
  }
  return endpoint.turnaroundMs;
}

function noResponse(reason, context) {
  return {
    status: 'no-response',
    reason,
    response: null,
    delayMs: null,
    completeMs: null,
    slow: false,
    late: false,
    boundedMaxMs: MAX_FIRST_BYTE_MS,
    endpoint: context.endpoint,
    fault: context.fault,
    timing: context.timing,
    exception: null,
    synthetic: true,
    echo: context.echo,
  };
}

export function createSimulator(config = {}) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('config must be an object');
  }
  const knownTop = ['endpoints'];
  for (const key of Object.keys(config)) {
    if (!knownTop.includes(key)) throw new Error(`unknown config key '${key}' (known: ${knownTop.join(', ')})`);
  }
  const overrides = config.endpoints ?? {};
  if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new TypeError('config.endpoints must be an object keyed by endpoint id');
  }
  const endpoints = DEFAULT_ENDPOINTS.map(cloneEndpoint);
  for (const [id, options] of Object.entries(overrides)) {
    const endpoint = endpoints.find((candidate) => candidate.id === id);
    if (!endpoint) {
      throw new Error(`unknown endpoint id '${id}' (known: ${DEFAULT_ENDPOINTS.map((e) => e.id).join(', ')})`);
    }
    applyEndpointOptions(endpoint, options);
  }
  const endpointsSnapshot = deepFreeze(endpoints.map((endpoint) => ({ ...endpoint, values: Object.freeze({ ...endpoint.values }) })));

  function respond({ port, baudrate, request } = {}) {
    if (typeof port !== 'string' || port.length === 0) throw new TypeError('port must be a non-empty string like "J9" or "J11"');
    if (!Number.isInteger(baudrate) || baudrate <= 0) throw new TypeError(`baudrate must be a positive integer, got ${String(baudrate)}`);
    const frame = request instanceof Uint8Array ? request : Uint8Array.from(request ?? []);
    const echo = { port, baudrate, address: frame.length > 0 ? frame[0] : null };
    const base = { endpoint: null, fault: 'none', timing: 'normal', echo };
    if (frame.length < 4) return noResponse('request-too-short', base);
    if (!verifyCrc(frame)) return noResponse('bad-request-crc', base);
    const endpoint = endpoints.find(
      (candidate) => candidate.port === port && candidate.baudrate === baudrate && candidate.address === frame[0],
    );
    if (!endpoint) return noResponse('no-endpoint', base);
    const context = {
      endpoint: { id: endpoint.id, driver: endpoint.driver },
      fault: endpoint.fault,
      timing: endpoint.timing,
      echo,
    };
    if (frame.length !== 8) return noResponse('unsupported-frame-length', context);
    if (endpoint.fault === 'silent') return noResponse('silent-fault', context);

    const address = frame[0];
    const functionCode = frame[1];
    const start = (frame[2] << 8) | frame[3];
    const count = (frame[4] << 8) | frame[5];
    let response;
    let exception = null;

    if (endpoint.fault === 'exception') {
      exception = { functionCode, code: endpoint.exceptionCode };
      response = exceptionResponse(address, functionCode, endpoint.exceptionCode);
    } else if (functionCode === 0x03) {
      const window = readWindow(endpoint);
      if (count === 0 || count > 125) {
        exception = { functionCode, code: 0x03 };
        response = exceptionResponse(address, functionCode, 0x03);
      } else if (start === window.start && count === window.words.length) {
        response = dataResponse(address, window.words);
      } else {
        exception = { functionCode, code: 0x02 };
        response = exceptionResponse(address, functionCode, 0x02);
      }
    } else if (functionCode === 0x42) {
      if (endpoint.driver !== 'mt_light') {
        exception = { functionCode, code: 0x01 };
        response = exceptionResponse(address, functionCode, 0x01);
      } else if (count !== 1) {
        exception = { functionCode, code: 0x03 };
        response = exceptionResponse(address, functionCode, 0x03);
      } else if (start === MT_RANGE_REG || start === MT_CORRECTION_REG) {
        const value = start === MT_RANGE_REG ? endpoint.values.range : endpoint.values.correction;
        response = mtParamResponse(address, start, value);
      } else {
        exception = { functionCode, code: 0x02 };
        response = exceptionResponse(address, functionCode, 0x02);
      }
    } else {
      exception = { functionCode, code: 0x01 };
      response = exceptionResponse(address, functionCode, 0x01);
    }

    if (endpoint.fault === 'bad-crc') {
      const corrupted = response.slice();
      corrupted[corrupted.length - 2] ^= 0xff;
      response = corrupted;
    } else if (endpoint.fault === 'short') {
      response = response.slice(0, Math.max(0, response.length - 3));
    }

    const firstByteMs = resolveFirstByteMs(endpoint);
    const completeMs = firstByteMs + response.length * charTimeMs(baudrate);
    return {
      status: 'ok',
      reason: null,
      response,
      delayMs: firstByteMs,
      completeMs,
      slow: firstByteMs >= SLOW_MARK_MS,
      late: completeMs > DEFAULT_RESPONSE_TIMEOUT_MS,
      boundedMaxMs: MAX_FIRST_BYTE_MS,
      endpoint: context.endpoint,
      fault: context.fault,
      timing: context.timing,
      exception,
      synthetic: true,
      echo,
    };
  }

  return { respond, endpoints: endpointsSnapshot };
}
