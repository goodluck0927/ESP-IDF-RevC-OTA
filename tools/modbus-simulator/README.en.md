# Modbus RTU Five-Endpoint Deterministic Simulator (M1-W2)

Languages: [中文](./README.md) | **English**

A zero-dependency Node ES module. Following Sections 4.3/5 of the
[Project Design](../../docs/project-design.en.md),
it simulates on the host the five Modbus RTU endpoints on the RevC gateway
J9/J11. Given an RTU request frame and explicit port/baud rate, it returns
simulated response bytes and **deterministic virtual-time delay metadata**. It
performs no serial I/O, networking, hardware access, real waiting, or register
writes.

Related documents: [Project Design](../../docs/project-design.en.md) · [Documentation Index](../../docs/README.md). The current version remains unchanged by the 2026-11-27 release. Its verification is synthetic frame-level regression only and does not replace real-device RS485 acceptance.

## Five-Endpoint Catalog (defaults, all 9600 8N1)

| id | Port | Baud | Address | Driver | Register window | Synthetic raw value (meaning) | First-byte delay |
| --- | --- | --- | --- | --- | --- | --- | --- |
| light-1 | J9 | 9600 | 1 | mt_light | FC03 0x000A×1 word; FC42 0x0044/0x0045 | 300 (range 0x31: driver-side ×10 = 3000 lx); correction 1200 | 5 ms |
| light-2 | J9 | 9600 | 3 | mt_light | Same as above | 3600 (range 0x30: =3600 lx); correction 650 | 9 ms |
| air-th | J11 | 9600 | 2 | tastek_th | FC03 0x0000×2 words | Humidity 610 (61.0 %RH), temperature 257 (25.7 °C) | 4 ms |
| co2-1 | J11 | 9600 | 1 | co2_u16_candidate | FC03 0x0000×1 word | 775 ppm | 16 ms |
| soil-th | J11 | 9600 | 4 | mt40_soil_candidate | FC03 0x0002×2 words | Moisture 450 (45.0 %), temperature −123 (−12.3 °C, int16 negative-temperature fixture) | 22 ms |

- The two light endpoints have independent parameters: one uses range 0x30 and
  the other 0x31, with corrections 1200 and 650 (both within 500–1500).
- The simulator returns **raw words only**. It never automatically applies the
  range multiplier and never multiplies the correction into the reading;
  conversion belongs to the driver's C codec.
- Frame format: zero-based wire register addresses, big-endian words, CRC low
  byte first (init 0xFFFF, polynomial 0xA001); 8N1 uses 10 bits per character.

Firmware integration tests can reuse the synthetic frames and virtual timing. Field checks cover wiring, on-wire timing, and value conversion separately. [Telemetry and data flow](../../docs/architecture.en.md#telemetry-and-storage)

## API

```js
import { createSimulator, fromHex, toHex } from './tools/modbus-simulator/index.mjs';

const sim = createSimulator();
const result = sim.respond({ port: 'J11', baudrate: 9600, request: fromHex('02 03 00 00 00 02 C4 38') });
if (result.status === 'ok') {
  console.log(toHex(result.response)); // '02 03 04 02 62 01 01 A9 05'
  console.log(result.delayMs, result.completeMs); // 4, 4 + 9*10*1000/9600
}
```

Fault injection and tuning:

```js
const sim = createSimulator({
  endpoints: {
    'co2-1':  { fault: 'silent' },                       // no response
    'light-1': { fault: 'bad-crc' },                     // corrupt response CRC low byte with XOR 0xFF
    'air-th':  { fault: 'short' },                       // remove the final 3 response bytes
    'soil-th': { fault: 'exception', exceptionCode: 4 }, // valid exception frame 04 (default), code 1..127
    'light-2': { timing: 'slow' },                       // 180 ms (bounded slow endpoint)
  },
});

const simLate = createSimulator({
  endpoints: {
    'co2-1': { timing: 'late' },                                    // 420 ms first byte: whole frame must exceed 300 ms deadline and be marked late
    'light-2': { timing: 250 },                                     // custom ms, clamped to 0..2000
    'air-th': { values: { humidityTenths: 3700 } },                 // 370.0 %RH guard-range fixture
    'soil-th': { values: { temperatureTenthsCelsius: -1050 } },     // -105.0 °C soil guard-range fixture
  },
});
```

`respond({ port, baudrate, request })` returns:

| Field | Meaning |
| --- | --- |
| `status` | `'ok'` (response bytes) or `'no-response'` (bus silence) |
| `reason` | `null`; silence reasons: `request-too-short`/`bad-request-crc`/`no-endpoint`/`unsupported-frame-length`/`silent-fault` |
| `response` | `Uint8Array` response frame or `null` |
| `delayMs` / `completeMs` | Deterministic virtual time: first-byte delay / first byte plus full-frame transmission (`bytes×10×1000/baud`); null on silence; no real wait |
| `slow` / `late` | `slow`: first-byte `delayMs ≥ 100 ms`; `late`: full-frame `completeMs > 300 ms` (Section 5.1 complete-response deadline; a frame whose first byte arrives before the deadline but whose full frame does not complete is still late; exactly equal is not late) |
| `boundedMaxMs` | Delay upper bound 2000 ms (configurable Section 5.1 limit) |
| `endpoint` | `{ id, driver }` or `null` (no endpoint matched) |
| `fault` / `timing` | Effective endpoint configuration for this call |
| `exception` | `{ functionCode, code }` or `null` (exception-frame metadata) |
| `echo` | `{ port, baudrate, address }` echoes request addressing |
| `synthetic` | Always `true`: synthetic-data marker; never represents real-device confirmation |

Additional exports: `crc16(bytes)`, `appendCrc(payload)`, `verifyCrc(frame)`,
`charTimeMs(baud)`, `fromHex(str)`, `toHex(bytes)`, `DEFAULT_ENDPOINTS`
(frozen catalog), and constants `DEFAULT_RESPONSE_TIMEOUT_MS=300`
(complete-response deadline), `MAX_FIRST_BYTE_MS=2000`,
`SLOW_FIRST_BYTE_MS=180`, `LATE_FIRST_BYTE_MS=420`, `SLOW_MARK_MS=100`, and
`BITS_PER_CHAR=10`.

`values` keys are driver-specific and strongly validated at configuration
time; invalid values throw:

- mt_light: `measurement`(0..65535, with 0xFFFF as the specified invalid
  marker), `range`(only 0x30/0x31), `correction`(500..1500)
- tastek_th: `humidityTenths`, `temperatureTenthsCelsius`(int16
  −32768..32767)
- co2_u16_candidate: `ppm`(0..65535)
- mt40_soil_candidate: `moistureTenths`, `temperatureTenthsCelsius`

## Behavioral Rules (Deterministic)

1. A request shorter than 4 bytes → `request-too-short`; bad CRC →
   `bad-request-crc`. Both are silent and produce no response bytes.
2. Select a device by `port + baudrate + address`. No match (wrong
   port/baud/address, unknown port such as J7, lowercase `j9`, or broadcast
   address 0) → silent `no-endpoint`. Device selection precedes length checks.
3. After a match, request length must be exactly 8 (the only valid length for
   FC03 and FC42 requests), otherwise silent `unsupported-frame-length`.
4. FC03 accepts only the exact frozen windows (start and word count must match
   exactly); anything else → exception 02. count 0 or >125 → exception 03.
5. FC42 is implemented only for mt_light. reg ∈ {0x0044, 0x0045} and count=1
   returns the parameter frame (`addr 42 regHi regLo valueHi valueLo crc`, no
   byte-count field). count≠1 → exception 03; other reg → exception 02;
   non-mt_light → exception 01.
6. Write functions (FC05/FC06 and other 8-byte frames) → exception 01 with no
   data field. Longer write frames such as FC10 are silent. The simulator has
   no mutable register state; repeated reads always return the same values.
7. `fault: 'exception'` takes precedence over protocol branches.
   `bad-crc`/`short` deterministically deform the completed frame.
8. Lateness is determined by the full frame: `late` is set only when
   `completeMs > 300 ms` (Section 5.1 complete-response deadline). `slow`
   remains based on first-byte `delayMs ≥ 100 ms`.
9. The same input always produces the same output: no random numbers, clock,
   or environment dependency.

## Wire Vectors and Independent Verification

- `vectors.json` freezes all expected frames. The 7 request vectors are copied
  byte-for-byte from Section 5.3 of the design document (independent wire
  vectors). Response frames are fixed complete byte sequences precomputed with
  the designed CRC, so tests compare fixed bytes instead of self-proving
  through the same implementation.
- `crc.test.mjs` independently cross-checks all fixture frames and 500
  deterministic sweep samples with a second CRC algorithm using MSB-first,
  reflected polynomial 0x8005. It also includes one public third-party vector
  (`01 04 02 FF FF B8 80`).
- `simulator.test.mjs` covers normal reads for all five endpoints, independent
  FC42 parameters for both light sensors without applying multipliers,
  channel isolation for address 1 on J9/J11, exception frames, bad CRC/short
  frames/wrong length/wrong port/wrong baud/write requests,
  silent/bad-crc/short/exception fault injection, slow/late delay metadata,
  repeated identical values, and negative-temperature/out-of-range fixture
  decoding including guard-range decisions, catalog and configuration
  validation.

## Limits and Red Lines

- All simulator output is **synthetic** (`synthetic: true`). It is only for
  repeatable host-side testing and must not replace real sensor acceptance or
  claim hardware confirmation. Candidate driver semantics for CO₂ and soil
  remain candidate until confirmed on hardware.
- It operates only at frame level: it does not decode physical quantities or
  enforce guard ranges (test decoding exists only for fixture assertions).
  Decoding and guard ranges belong to the C driver/codec (W2-C). Frame-level
  semantics are shown in the synthetic raw-value table above.
- No serial, network, external services, hardware access, or real sleeps. Delay is
  metadata interpreted by the caller on a virtual timeline.
- Only the five designed endpoints on J9/J11 @9600 8N1 are modeled. There is
  no scanning, address changing, or register writing.
- Zero npm dependencies and only Node built-ins. No package/lock manifests are
  added.

## Running Tests

```sh
node --test "tools/modbus-simulator/*.test.mjs"
```

Run from the repository root with Node.js 22.20.0 or later, as required by the project. All 22 tests passed locally on v26.2.0.

## License

Copyright (c) 2026 不知名网友. All rights reserved. [LICENSE](../../LICENSE).
