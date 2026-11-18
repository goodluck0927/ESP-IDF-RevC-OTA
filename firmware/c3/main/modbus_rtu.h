/*
 * modbus_rtu - portable read-only Modbus RTU codec (design §5.1/§5.3 of
 * 系统设计文档.md). Scope: FC03 read-holding-registers request/response,
 * the FC03 exception reply (function 0x83) and the HongRuan MT private
 * parameter read (function 0x42, registers 0x0044 correction / 0x0045
 * range). READ-ONLY: nothing here ever forms a write request.
 *
 * Portability contract: no ESP-IDF calls, no allocation, no serial I/O,
 * no network, no global mutable state. Every buffer is caller-owned and
 * bounded by an explicit capacity. On any rejection the outputs are left
 * untouched, so a corrupt frame can never yield valid-looking data.
 *
 * Wire format (§5.1): registers are zero-based on the wire (no 40001
 * numbering), each register big-endian, CRC16 init 0xFFFF / poly 0xA001
 * transmitted LOW BYTE FIRST. All M1 endpoints are 9600 8N1 (§4.3).
 *
 * LATE FRAMES ARE THE CALLER'S RESPONSIBILITY: a late or duplicated reply
 * from a previous transaction can be byte-for-byte identical to a fresh
 * valid reply (same address, same registers, same CRC) — late frames are
 * NOT detectable from the bytes alone. The caller must isolate replies
 * per bus channel and per transaction boundary (own RX line, flush/drain
 * before reuse, match the reply to the request just issued) before
 * calling modbus_parse_*(); frames that cannot be reliably attributed to
 * the current transaction are diagnostics, never valid samples (§5.1).
 *
 * Validation order in the parsers is fixed and documented per function:
 * null/short -> CRC -> address -> function -> length, so a corrupted
 * frame is never further decoded.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_MODBUS_RTU_H
#define FW_MODBUS_RTU_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ---- wire constants (design §5.1/§5.3) ---- */

#define MODBUS_FUNC_READ_HOLDING 0x03u /* FC03 read holding registers */
#define MODBUS_FUNC_MT_PARAM     0x42u /* HongRuan MT private param read */
#define MODBUS_FUNC_EXC_BIT      0x80u /* ORed into FC on exception */
#define MODBUS_EXC_READ_HOLDING  0x83u /* FC03 exception reply */
#define MODBUS_EXC_MT_PARAM      0xC2u /* FC42 exception reply (0x42|0x80) */

#define MODBUS_ADDR_MIN 1u   /* station addresses 1..247 (§4.3) */
#define MODBUS_ADDR_MAX 247u
#define MODBUS_FC03_MAX_REGS 125u /* protocol max count for one FC03 */

#define MODBUS_FC03_REQ_LEN     8u /* addr 03 sHi sLo cHi cLo crcLo crcHi */
#define MODBUS_FC03_RSP_BASE_LEN 5u /* addr 03 byteCount crcLo crcHi */
#define MODBUS_FC42_REQ_LEN     8u /* addr 42 rHi rLo 00 01 crcLo crcHi */
#define MODBUS_FC42_RSP_LEN     8u /* addr 42 rHi rLo vHi vLo crcLo crcHi */
#define MODBUS_EXC_RSP_LEN      5u /* addr (fc|0x80) excCode crcLo crcHi */

/* MT private read-only parameter registers; FC42 reads ONLY these two. */
#define MODBUS_MT_REG_CORRECTION 0x0044u /* correction, 500..1500 */
#define MODBUS_MT_REG_RANGE      0x0045u /* range code, 0x0030 or 0x0031 */
#define MODBUS_MT_RANGE_RAW_LX   0x0030u /* reading is raw lx */
#define MODBUS_MT_RANGE_RAW10_LX 0x0031u /* reading is raw*10 lx */
#define MODBUS_MT_CORRECTION_MIN 500u    /* inclusive bounds (§5.2) */
#define MODBUS_MT_CORRECTION_MAX 1500u

#define MODBUS_DEFAULT_BAUD      9600u  /* all M1 endpoints 9600 8N1 (§4.3) */
#define MODBUS_T35_US_ABOVE      1750u  /* inter-frame gap if baud > 19200 */
#define MODBUS_T35_BAUD_THRESH   19200u /* threshold for the fixed 1.75 ms gap */
#define MODBUS_RSP_TIMEOUT_DEFAULT_MS 300u /* initial complete-reply timeout */
#define MODBUS_RSP_TIMEOUT_MIN_MS     50u  /* configurable range (§5.1) */
#define MODBUS_RSP_TIMEOUT_MAX_MS     2000u

/* ---- results ---- */

typedef enum {
    MODBUS_OK = 0,
    MODBUS_ERR_NULL,   /* required pointer argument was NULL */
    MODBUS_ERR_ARGS,   /* bad argument value or output capacity */
    MODBUS_ERR_SHORT,  /* frame shorter than the smallest valid reply */
    MODBUS_ERR_CRC,    /* CRC16 mismatch */
    MODBUS_ERR_ADDRESS,/* slave address != expected */
    MODBUS_ERR_FUNCTION, /* function byte is neither expected FC nor its exception */
    MODBUS_ERR_LENGTH, /* byte count or total length inconsistent */
    MODBUS_ERR_ECHO,   /* FC42 echoed parameter register != expected */
    MODBUS_EXCEPTION,  /* VALID exception frame; code reported via
                        * out_exception_code, distinct from MODBUS_OK data */
} modbus_status_t;

/* Human-readable name of a result (never NULL; stable spelling). */
const char *modbus_status_str(modbus_status_t st);

/* ---- CRC16 ---- */

/* CRC16/MODBUS over len bytes: init 0xFFFF, poly 0xA001 (reflected),
 * no final XOR. On the wire: low byte first, then high byte. */
uint16_t modbus_crc16(const uint8_t *data, size_t len);

/* Inter-frame silent interval in microseconds (§5.1): ceil(3.5 char *
 * 10 bit / baud), i.e. ceil(35000000/baud) for baud <= 19200, fixed
 * 1750 us above. Returns 0 for baud == 0 or baud > 1000000 (invalid). */
uint32_t modbus_t35_us(uint32_t baud);

/* ---- request builders ---- */

/* Build an FC03 read-holding-registers request (8 bytes) into out (cap
 * >= MODBUS_FC03_REQ_LEN). start_reg/count are wire values (zero-based,
 * big-endian on the wire); count must be 1..MODBUS_FC03_MAX_REGS and
 * addr must be MODBUS_ADDR_MIN..MODBUS_ADDR_MAX. Writes *out_len = 8 on
 * success; otherwise out/out_len are untouched. */
modbus_status_t modbus_build_fc03_req(uint8_t *out, size_t cap,
                                      uint8_t addr, uint16_t start_reg,
                                      uint16_t count, size_t *out_len);

/* Build an MT FC42 private parameter read request (8 bytes, fixed count
 * 0x0001) into out (cap >= MODBUS_FC42_REQ_LEN). param_reg must be
 * MODBUS_MT_REG_CORRECTION or MODBUS_MT_REG_RANGE — nothing else is
 * ever read this way. */
modbus_status_t modbus_build_mt42_req(uint8_t *out, size_t cap,
                                      uint8_t addr, uint16_t param_reg,
                                      size_t *out_len);

/* ---- response parsers ---- */

/* Parse an FC03 reply for the transaction expecting expect_addr and
 * expect_count registers. regs is caller-owned with regs_cap >=
 * expect_count. On MODBUS_OK exactly expect_count big-endian registers
 * are written to regs[0..expect_count-1]. On MODBUS_EXCEPTION the reply
 * was a valid 0x83 exception frame: *out_exception_code carries the
 * device exception code and regs is NOT written. Any other result
 * leaves regs and *out_exception_code untouched. Frame must be the
 * complete reply with no trailing bytes (exact length is verified). */
modbus_status_t modbus_parse_fc03_rsp(const uint8_t *frame, size_t frame_len,
                                      uint8_t expect_addr,
                                      uint16_t expect_count,
                                      uint16_t *regs, size_t regs_cap,
                                      uint8_t *out_exception_code);

/* Parse an MT FC42 parameter reply for the transaction expecting
 * expect_addr and expect_reg (0x0044 or 0x0045). On MODBUS_OK the 16-bit
 * parameter value is written to *out_value (echoed register, exact 8-byte
 * length, address and CRC all verified first). On MODBUS_EXCEPTION (0xC2)
 * *out_exception_code carries the code and *out_value is NOT written. */
modbus_status_t modbus_parse_mt42_rsp(const uint8_t *frame, size_t frame_len,
                                      uint8_t expect_addr, uint16_t expect_reg,
                                      uint16_t *out_value,
                                      uint8_t *out_exception_code);

#ifdef __cplusplus
}
#endif

#endif /* FW_MODBUS_RTU_H */
